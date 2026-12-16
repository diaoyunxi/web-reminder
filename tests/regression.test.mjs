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

function boot(store, { delayGet = 0 } = {}) {
  const notifications = [];
  const L = {};
  const chrome = {
    runtime: {
      onMessage: { addListener: (f) => (L.onMessage = f) },
      sendMessage: () => Promise.resolve(),
      lastError: undefined,
    },
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) if (k in store) out[k] = store[k];
          if (typeof cb === "function") {
            if (delayGet) setTimeout(() => cb(out), delayGet);
            else cb(out);
            return undefined;
          }
          const key = Array.isArray(keys) ? keys[0] : keys;
          if (key === "notificationTabs" && delayGet) {
            return new Promise((res) => setTimeout(() => res(out), delayGet));
          }
          return Promise.resolve(out);
        },
        set(obj, cb) { Object.assign(store, obj); if (cb) cb(); return Promise.resolve(); },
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
      get: () => Promise.resolve({ windowId: 1 }),
      update: () => Promise.resolve(),
      create: () => {},
    },
    windows: { update: () => Promise.resolve() },
  };
  const ctx = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, Date, Promise });
  vm.runInContext(CODE, ctx, { filename: "background.js" });
  return {
    chrome, store, notifications, L,
    change: (payload = {}) => L.onMessage(
      { type: "UI_CHANGE_DETECTED", payload },
      { tab: { id: 3, url: "https://example.com" } }, () => {}),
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
  let activated = 0;
  env.chrome.tabs.update = () => { activated++; return Promise.resolve(); };
  env.change();
  await wait(40);
  await env.L.onClicked(env.notifications[0].nid);
  assert.equal(activated, 1);
  assert.equal(store.notificationTabs[env.notifications[0].nid], undefined);
});
