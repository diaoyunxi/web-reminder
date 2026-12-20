// Background service worker for UI Change Detector
/**
 * @constant {number} Chrome storage 配额上限 (bytes)
 * chrome.storage.local 默认 10MB，启用 unlimitedStorage 后无限制
 */
const STORAGE_QUOTA_BYTES = 10 * 1024 * 1024; // 10MB
let notificationSettings = {
  enabled: true,
  sound: true,
  requireInteraction: false
};

let stats = {
  totalChanges: 0,
  lastChangeTime: null
};

// Load settings from storage on worker startup.
// Service Worker 被事件唤醒时会重新执行本文件；storage 读取是异步的，
// 若不等待它完成就处理消息，会使用上面那份默认值（enabled: true），
// 即使用户已关闭通知也会发出一条。
// 启动读取期间若已收到 onChanged（popup 刚改过设置/统计），说明内存里的值比
// 稍后返回的旧快照更新：记录脏标记，回调里跳过对应字段，避免回滚新值。
const startupDirty = { notificationSettings: false, stats: false };
let startupSettled = false;

const settingsReady = new Promise((resolve) => {
  const settle = () => {
    if (startupSettled) return;
    startupSettled = true;
    resolve();
  };
  try {
    chrome.storage.local.get(['notificationSettings', 'stats'], (result) => {
      try {
        // 读取失败时 result 可能为 undefined，且 chrome.runtime.lastError 被置位；
        // 此时必须仍然 settle，否则等待 settingsReady 的消息处理器永远不响应。
        const data = result || {};
        if (!startupDirty.notificationSettings && data.notificationSettings) {
          notificationSettings = { ...notificationSettings, ...data.notificationSettings };
        }
        if (!startupDirty.stats && data.stats) {
          stats = { ...stats, ...data.stats };
        }
        console.debug('UI Change Detector: Settings loaded', notificationSettings);
      } catch (e) {
        console.debug('UI Change Detector: Settings read callback failed:', e);
      } finally {
        settle();
      }
    });
  } catch (e) {
    console.debug('UI Change Detector: Settings read failed:', e);
    settle();
  }
});

// Listen for storage changes (e.g., from popup)
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local') {
    if (changes.notificationSettings) {
      startupDirty.notificationSettings = true;
      notificationSettings = { ...notificationSettings, ...changes.notificationSettings.newValue };
      console.debug('UI Change Detector: Settings updated', notificationSettings);
    }
    if (changes.stats) {
      startupDirty.stats = true;
      stats = { ...stats, ...changes.stats.newValue };
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'UI_CHANGE_DETECTED') {
    // Await async handleUIChange before responding to ensure the notification
    // is actually created before the caller receives confirmation.
    handleUIChange(message.payload, sender)
      .then(() => sendResponse({ received: true }))
      .catch((err) => {
        console.error('handleUIChange failed:', err);
        sendResponse({ received: false, error: String(err) });
      });
    return true; // Keep message channel open for async response
  } else if (message.type === 'TEST_NOTIFICATION') {
    // Await async sendTestNotification before responding so the popup
    // knows whether the test notification was actually delivered.
    sendTestNotification()
      .then(() => sendResponse({ received: true }))
      .catch((err) => {
        console.error('sendTestNotification failed:', err);
        sendResponse({ received: false, error: String(err) });
      });
    return true; // Keep message channel open for async response
  } else if (message.type === 'GET_STATS') {
    // Return current stats to popup (after the startup read completes)
    settingsReady.then(() => sendResponse({ stats }));
    return true;
  }
  // No return true needed for synchronous sendResponse paths
});

// stats 的 read-modify-write 必须串行化：Service Worker 的事件循环里，两条
// 并发消息会各自 await 到同一份旧值，先后写回后丢掉一次增量。
let statsQueue = Promise.resolve();

function updateStats() {
  statsQueue = statsQueue.catch(() => {}).then(async () => {
    try {
      const stored = await chrome.storage.local.get('stats');
      if (stored.stats) {
        stats = { ...stats, ...stored.stats };
      }
    } catch (e) { console.debug("Failed to load stats:", e); }
    stats.totalChanges++;
    stats.lastChangeTime = new Date().toISOString();
    await chrome.storage.local.set({ stats });
    // Broadcast stats update to popup
    chrome.runtime.sendMessage({ type: 'STATS_UPDATED', stats }).catch(() => {});
    return stats;
  });
  return statsQueue;
}

// notificationTabs 与 stats 一样是 read-modify-write：多条通知并发时，
// 两次调用会读到同一份旧 map，后写回的覆盖先写回的，导致点击其中一条
// 通知时找不到对应 tab 信息。用队列串行化。
let notifMapQueue = Promise.resolve();
const MAP_OP_TIMEOUT_MS = 3000;

// 单个 storage 请求若永久挂起，不能让它成为后续所有映射写入的前置依赖。
function withMapTimeout(promise) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(
      () => reject(new Error('notificationTabs storage 操作超时')), MAP_OP_TIMEOUT_MS)),
  ]);
}

function storeNotificationTab(notificationId, tabId, url) {
  const op = notifMapQueue.catch(() => {}).then(async () => {
    const read = await withMapTimeout(chrome.storage.local.get('notificationTabs'));
    const notifMap = (read && read.notificationTabs) || {};
    notifMap[notificationId] = { tabId: tabId || null, url: url || null };
    // 限制存储条目数，防止无限增长（保留最近 20 条）
    const keys = Object.keys(notifMap);
    if (keys.length > 20) {
      keys.slice(0, keys.length - 20).forEach(k => delete notifMap[k]);
    }
    await withMapTimeout(chrome.storage.local.set({ notificationTabs: notifMap }));
  });
  // 超时/失败只结束本次操作，队列链继续可用；不把失败的 promise 暴露为全局未处理拒绝
  notifMapQueue = op.catch((e) => { console.debug('storeNotificationTab failed:', e); });
  return notifMapQueue;
}

// 点击通知时的清理同样是 notificationTabs 的 read-modify-write：若与
// storeNotificationTab 并发，点击读到的旧 map 被写回会抹掉另一条通知刚写入的
// 映射条目，导致点击该通知时找不到 tab 信息。复用同一队列串行化。
async function takeNotificationTab(notificationId) {
  let entry = null;
  const op = notifMapQueue.catch(() => {}).then(async () => {
    const read = await withMapTimeout(chrome.storage.local.get('notificationTabs'));
    const notifMap = (read && read.notificationTabs) || {};
    entry = notifMap[notificationId] || null;
    if (entry) {
      delete notifMap[notificationId];
      await withMapTimeout(chrome.storage.local.set({ notificationTabs: notifMap }));
    }
  });
  notifMapQueue = op.catch((e) => { console.debug('takeNotificationTab failed:', e); });
  await notifMapQueue;
  return entry;
}

// 通知里携带的 url 会写入 storage.local，并在点击时交给 chrome.tabs.create。
// 消息中的 url 不一定来自真实标签页，必须限定为 http/https。
function isSafeTabUrl(url) {
  if (!url) return false;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch (e) {
    return false;
  }
}

async function handleUIChange(notificationData, sender) {
  await settingsReady;
  if (!notificationSettings.enabled) {
    console.debug('Notifications disabled');
    return;
  }

  await updateStats();

  const title = notificationData.title || 'UI Change Detected';
  const message = notificationData.message || 'A change has been detected on the page.';
  // 优先使用 sender.tab.id（来自 content script 消息通道），
  // 回退到 notificationData.tabId（由调用方显式传入）
  const tabId = (sender && sender.tab && sender.tab.id) || notificationData.tabId;
  const url = (sender && sender.tab && sender.tab.url) || notificationData.url;

  const notificationOptions = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: title,
    message: message,
    silent: !notificationSettings.sound,
    requireInteraction: notificationSettings.requireInteraction
  };

  try {
    const notificationId = await chrome.notifications.create('', notificationOptions);

    // Store per-notification tab info for click handling (keyed by notificationId)
    if (tabId || url) {
      await storeNotificationTab(notificationId, tabId, url);
    }

    console.debug('Notification sent:', notificationId);
  } catch (error) {
    console.error('Failed to send notification:', error);
  }
}

async function sendTestNotification() {
  await settingsReady;
  const notificationOptions = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Test Notification',
    message: 'This is a test notification from Web UI Change Detector',
    silent: !notificationSettings.sound,
    requireInteraction: notificationSettings.requireInteraction
  };

  const notificationId = await chrome.notifications.create('', notificationOptions);
  console.debug('Test notification sent:', notificationId);
}

// Handle notification click - look up the specific tab for this notification
chrome.notifications.onClicked.addListener(async (notificationId) => {
  // 与映射写入共用队列，避免清理时覆盖并发写入的其它通知记录
  const entry = await takeNotificationTab(notificationId);

  const tabId = entry && entry.tabId;
  const url = entry && entry.url;

  if (tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      await chrome.tabs.update(tabId, { active: true });
      if (tab.windowId) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
    } catch (error) {
      console.error('Failed to activate tab:', error);
      if (isSafeTabUrl(url)) {
        chrome.tabs.create({ url: url });
      }
    }
  } else if (isSafeTabUrl(url)) {
    chrome.tabs.create({ url: url });
  }
  
  chrome.notifications.clear(notificationId);
});
