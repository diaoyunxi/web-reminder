/**
 * 审查回归用例：node --test tests/regression.test.mjs
 * mock chrome API 模拟 MV3 Service Worker 唤醒与并发消息，无需真实浏览器。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CODE = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

function boot(store, { delayGet = 0, failStartupGet = false, stallMapGets = 0 } = {}) {
  const notifications = [];
  const tabGets = [];
  const tabUpdates = [];
  const L = {};
  let mapGetCalls = 0;
  const chrome = {
    runtime: {
      onMessage: { addListener: (f) => (L.onMessage = f) },
      sendMessage: () => Promise.resolve(),
      lastError: undefined,
    },
    storage: {
      local: {
        get(keys, cb) {
          // 真实 chrome.storage.local.get 返回结构化克隆的副本，读到的对象与
          // 存储里的不是同一份；mock 若直接给引用，read-modify-write 的覆盖
          // 竞态会被掩盖（删除会就地生效）。
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) if (k in store) out[k] = structuredClone(store[k]);
          if (typeof cb === "function") {
            if (failStartupGet) {
              chrome.runtime.lastError = { message: "read failed" };
              cb(undefined);
            } else if (delayGet) setTimeout(() => cb(out), delayGet);
            else cb(out);
            return undefined;
          }
          const key = Array.isArray(keys) ? keys[0] : keys;
          if (key === "notificationTabs" && stallMapGets > 0 && mapGetCalls++ < stallMapGets) {
            return new Promise(() => {}); // 永不 settle
          }
          if (key === "notificationTabs" && delayGet) {
            return new Promise((res) => setTimeout(() => res(out), delayGet));
          }
          return Promise.resolve(out);
        },
        set(obj, cb) { Object.assign(store, structuredClone(obj)); if (cb) cb(); return Promise.resolve(); },
      },
      onChanged: { addListener: (f) => (L.onChanged = f) },
    },
    notifications: {
      create: (_id, opts) => {
        const nid = "notif-" + (notifications.length + 1);
        notifications.push({ nid, opts });
        return Promise.resolve(nid);
      },
      onClicked: { addListener: (f) => (L.onClicked = f) },
      clear: () => {},
    },
    tabs: {
      get: (id) => { tabGets.push(id); return Promise.resolve({ windowId: 1 }); },
      update: (id) => { tabUpdates.push(id); return Promise.resolve(); },
      create: () => {},
    },
    windows: { update: () => Promise.resolve() },
  };
  const ctx = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, Date, Promise });
  vm.runInContext(CODE, ctx, { filename: "background.js" });
  return {
    chrome, store, notifications, L, tabGets, tabUpdates,
    change: (payload = {}) => L.onMessage(
      { type: "UI_CHANGE_DETECTED", payload },
      { tab: { id: 3, url: "https://example.com" } }, () => {}),
    changed: (changes) => L.onChanged(changes, "local"),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("并发通知不会互相覆盖 notificationTabs 条目", async () => {
  const store = { notificationSettings: { enabled: true }, stats: { totalChanges: 0 } };
  const env = boot(store, { delayGet: 30 });
  env.change();
  env.change();
  await wait(200);
  assert.deepEqual(Object.keys(store.notificationTabs || {}).sort(), ["notif-1", "notif-2"]);
  // 只检查 notificationId 会漏掉映射到错误 tab 的情况
  for (const [nid, entry] of Object.entries(store.notificationTabs)) {
    assert.equal(entry.tabId, 3, `${nid} 应映射到 tabId=3`);
    assert.equal(entry.url, "https://example.com", `${nid} 应带正确的 url`);
  }
});

test("worker 唤醒后配置未加载完成时不会误发通知", async () => {
  const store = { notificationSettings: { enabled: false }, stats: { totalChanges: 0 } };
  const env = boot(store, { delayGet: 80 });
  env.change();
  await wait(200);
  assert.equal(env.notifications.length, 0);
});

test("GET_STATS 在启动读取完成后返回真实统计", async () => {
  const store = { notificationSettings: { enabled: true }, stats: { totalChanges: 42 } };
  const env = boot(store, { delayGet: 50 });
  const got = await new Promise((resolve) => {
    env.L.onMessage({ type: "GET_STATS" }, {}, resolve);
  });
  assert.equal(got.stats.totalChanges, 42);
});

test("点击通知可找到 tab 并激活", async () => {
  const store = { notificationSettings: { enabled: true }, stats: { totalChanges: 0 } };
  const env = boot(store);
  env.change();
  await wait(40);
  await env.L.onClicked(env.notifications[0].nid);
  assert.deepEqual(env.tabGets, [3], "tabs.get 必须用存储的 tabId");
  assert.deepEqual(env.tabUpdates, [3], "tabs.update 必须用存储的 tabId");
  assert.equal(store.notificationTabs[env.notifications[0].nid], undefined);
});

test("启动读取期间的新设置不会被旧快照回滚", async () => {
  const store = { notificationSettings: { enabled: false }, stats: { totalChanges: 7 } };
  const env = boot(store, { delayGet: 60 });
  env.changed({
    notificationSettings: { newValue: { enabled: true }, oldValue: { enabled: false } },
    stats: { newValue: { totalChanges: 99 }, oldValue: { totalChanges: 7 } },
  });
  await wait(150);
  const got = await new Promise((resolve) => {
    env.L.onMessage({ type: "GET_STATS" }, {}, resolve);
  });
  assert.equal(got.stats.totalChanges, 99, "较新的 stats 不能被启动快照覆盖");
  env.change();
  await wait(60);
  assert.equal(env.notifications.length, 1, "较新的 enabled=true 不能被启动快照回滚");
});

test("启动读取失败时 settingsReady 仍会结束", async () => {
  const store = {};
  const env = boot(store, { failStartupGet: true });
  const got = await Promise.race([
    new Promise((resolve) => env.L.onMessage({ type: "GET_STATS" }, {}, resolve)),
    wait(300).then(() => "TIMEOUT"),
  ]);
  assert.notEqual(got, "TIMEOUT", "读取失败不能让消息处理器永久等待");
  env.change();
  await wait(60);
  assert.equal(env.notifications.length, 1, "失败后仍可用默认值处理消息");
});

test("点击通知清理不会覆盖并发写入的其它通知映射", async () => {
  const store = { notificationSettings: { enabled: true }, stats: { totalChanges: 0 } };
  const env = boot(store, { delayGet: 40 });
  env.change();
  env.change();
  await wait(100); // 启动读取完成、两次映射写入已排队且正在等延迟读
  await env.L.onClicked("notif-1");
  await wait(200);
  assert.equal(store.notificationTabs["notif-1"], undefined, "被点击的记录应清理");
  assert.ok(store.notificationTabs["notif-2"], "并发写入的 notif-2 不能被清理操作覆盖");
  assert.equal(store.notificationTabs["notif-2"].tabId, 3);
});

test("单个挂起的映射读不会阻塞后续映射写入", async () => {
  const store = { notificationSettings: { enabled: true }, stats: { totalChanges: 0 } };
  const env = boot(store, { stallMapGets: 1 });
  env.change(); // 第一次 storeNotificationTab 的读永不 settle
  await wait(3300); // 等 MAP_OP_TIMEOUT_MS 超时恢复队列
  env.change(); // 后续写入必须仍能落盘
  await wait(100);
  assert.ok(store.notificationTabs && store.notificationTabs["notif-2"],
    "超时不应让后续 notificationTabs 写入永久失效");
});
