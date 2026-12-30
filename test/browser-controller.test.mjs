import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { BrowserController, BrowserTaskError, pageFillField } from "../extension/controller.mjs";

const SESSION_A = randomUUID();
const SESSION_B = randomUUID();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pngBase64(width, height) {
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(4),
    Buffer.from("IHDR"),
    Buffer.alloc(8),
    Buffer.alloc(16),
  ]);
  bytes.writeUInt32BE(Math.max(1, Math.round(width)), 16);
  bytes.writeUInt32BE(Math.max(1, Math.round(height)), 20);
  return bytes.toString("base64");
}

function jpegBase64(width, height) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(Math.max(1, Math.round(height)), 5);
  sof0.writeUInt16BE(Math.max(1, Math.round(width)), 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0,
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]).toString("base64");
}

function fakeChrome({
  viewport = { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 800 },
  deviceFactor = 1,
  windows = [{ id: 1, type: "normal", incognito: false }],
} = {}) {
  let nextTabId = 100;
  let nextGroupId = 7;
  const tabs = new Map();
  const groups = new Map();
  const attached = new Set();
  const sent = [];
  const listeners = {
    tabsRemoved: [],
    tabsUpdated: [],
    debugEvent: [],
    debugDetach: [],
  };
  const chrome = {
    runtime: { id: "extid", getURL: (p) => `chrome-extension://extid/${p}`, lastError: null },
    windows: {
      getAll: async (query) => windows.filter((w) => !query?.windowTypes || query.windowTypes.includes(w.type)),
    },
    tabs: {
      create: async ({ url, active, windowId }) => {
        if (!windows.some((w) => w.id === windowId && w.type === "normal")) {
          throw new Error("No window");
        }
        const tab = { id: nextTabId++, url, title: "", active, groupId: -1, windowId };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      get: async (id) => {
        const tab = tabs.get(id);
        if (!tab) {
          throw new Error("No tab with id.");
        }
        return { ...tab };
      },
      group: async ({ tabIds, groupId }) => {
        const gid = groupId ?? nextGroupId++;
        if (!groups.has(gid)) {
          groups.set(gid, { id: gid, title: "", color: "", windowId: tabs.get(tabIds[0]).windowId });
        }
        for (const id of tabIds) {
          const tab = tabs.get(id);
          if (tab.windowId !== groups.get(gid).windowId) {
            throw new Error("Tabs must share the group's window");
          }
          tab.groupId = gid;
        }
        return gid;
      },
      remove: async (ids) => {
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const tab = tabs.get(id);
          if (!tab) {
            throw new Error(`No tab with id: ${id}.`);
          }
          tabs.delete(id);
          const gid = tab.groupId;
          if (gid >= 0 && ![...tabs.values()].some((candidate) => candidate.groupId === gid)) {
            groups.delete(gid);
          }
          listeners.tabsRemoved.forEach((fn) => fn(id));
        }
      },
      onRemoved: { addListener: (fn) => listeners.tabsRemoved.push(fn) },
      onUpdated: { addListener: (fn) => listeners.tabsUpdated.push(fn) },
    },
    tabGroups: {
      update: async (id, props) => Object.assign(groups.get(id), props),
      get: async (id) => {
        const group = groups.get(id);
        if (!group) {
          throw new Error("No group");
        }
        return { ...group };
      },
    },
    debugger: {
      attach: async (target) => {
        attached.add(target.tabId);
      },
      detach: async (target) => {
        attached.delete(target.tabId);
      },
      sendCommand: async (target, method, params) => {
        sent.push({ tabId: target.tabId, method, params });
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: viewport };
        }
        if (method === "Page.captureScreenshot") {
          const w = params.clip.width * params.clip.scale * deviceFactor;
          const h = params.clip.height * params.clip.scale * deviceFactor;
          return {
            data: params.format === "jpeg" ? jpegBase64(w, h) : pngBase64(w, h),
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Page" } },
              { nodeId: "2", role: { value: "button" }, name: { value: "OK" } },
            ],
          };
        }
        if (method === "Page.navigate") {
          tabs.get(target.tabId).url = params.url;
          tabs.get(target.tabId).loaderId = `loader-${params.url}`;
          return { frameId: "root", loaderId: tabs.get(target.tabId).loaderId };
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: { frame: { id: "root", loaderId: tabs.get(target.tabId).loaderId || "l0" } },
          };
        }
        return {};
      },
      onDetach: { addListener: (fn) => listeners.debugDetach.push(fn) },
      onEvent: { addListener: (fn) => listeners.debugEvent.push(fn) },
    },
  };
  return {
    chrome,
    tabs,
    groups,
    attached,
    sent,
    windows,
    emit: {
      removed: (tabId) => listeners.tabsRemoved.forEach((fn) => fn(tabId)),
      updated: (tabId, changeInfo, tab) => listeners.tabsUpdated.forEach((fn) => fn(tabId, changeInfo, tab)),
      detach: (tabId) => listeners.debugDetach.forEach((fn) => fn({ tabId })),
      frameNavigated: (tabId, url) => listeners.debugEvent.forEach((fn) => fn(
        { tabId },
        "Page.frameNavigated",
        { frame: { url, parentId: undefined } },
      )),
      sameDocNavigated: (tabId, url) => listeners.debugEvent.forEach((fn) => fn(
        { tabId },
        "Page.navigatedWithinDocument",
        { frame: { id: "root" }, url },
      )),
    },
  };
}

function setup(options) {
  const fx = fakeChrome(options);
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  return { controller, fx };
}

async function activeTask(controller, sessionId = SESSION_A, title = "shop") {
  const started = await controller.request(sessionId, "browser_start_task", {
    title,
    url: "https://example.com/",
  });
  await controller.approve(started.taskId);
  const status = await controller.request(sessionId, "browser_task_status", { taskId: started.taskId });
  return { taskId: started.taskId, tabId: status.tabs[0].tabId, status };
}

async function rejects(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof BrowserTaskError);
    if (code instanceof RegExp) {
      assert.match(error.code, code);
    } else {
      assert.equal(error.code, code, error.message);
    }
    return true;
  });
}

test("start_task is pending and creates no tabs until approved", async () => {
  const { controller, fx } = setup();
  const result = await controller.request(SESSION_A, "browser_start_task", {
    title: "shop",
    url: "https://example.com/",
  });
  assert.equal(result.status, "pending");
  assert.match(result.message, /Approve this task/);
  assert.equal(fx.tabs.size, 0);
  assert.equal(fx.sent.length, 0);
  const status = await controller.request(SESSION_A, "browser_task_status", { taskId: result.taskId });
  assert.equal(status.status, "pending");
});

test("setAutoApprove(true) starts new tasks active without the pending step", async () => {
  const { controller, fx } = setup();
  const pending = await controller.request(SESSION_A, "browser_start_task", {
    title: "first", url: "https://example.com/",
  });
  assert.equal(pending.status, "pending");
  controller.setAutoApprove(true);
  const started = await controller.request(SESSION_A, "browser_start_task", {
    title: "shop", url: "https://example.com/",
  });
  assert.equal(started.status, "active");
  assert.equal(started.tabs.length, 1);
  assert.equal(started.tabs[0].url, "https://example.com/");
  const tab = fx.tabs.get(started.tabs[0].tabId);
  assert.ok(fx.groups.has(tab.groupId));
  assert.ok(fx.attached.has(started.tabs[0].tabId));
  const earlier = controller.listTasks().find((task) => task.taskId === pending.taskId);
  assert.equal(earlier.status, "pending");
});

test("auto-approve reports setup failures as a failed task", async () => {
  const fx = fakeChrome();
  fx.chrome.tabs.create = async () => {
    throw new Error("no window");
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  controller.setAutoApprove(true);
  const result = await controller.request(SESSION_A, "browser_start_task", {
    title: "t", url: "https://example.com/",
  });
  assert.equal(result.status, "failed");
  assert.match(result.error, /no window/i);
  assert.equal(controller.listTasks()[0].status, "failed");
});

test("approve creates a background tab in a named group and attaches the debugger", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const tab = fx.tabs.get(tabId);
  assert.equal(tab.active, false);
  assert.equal(tab.url, "https://example.com/");
  assert.equal(tab.windowId, 1);
  const group = fx.groups.get(tab.groupId);
  assert.equal(group.title, "Devin — shop");
  assert.equal(group.color, "blue");
  assert.ok(fx.attached.has(tabId));
  assert.ok(fx.sent.some((c) => c.method === "Page.enable" && c.tabId === tabId));
  const status = await controller.request(SESSION_A, "browser_task_status", { taskId });
  assert.equal(status.status, "active");
});

test("approve fails clearly when no normal window exists", async () => {
  const { controller, fx } = setup({ windows: [{ id: 9, type: "popup", incognito: false }] });
  const started = await controller.request(SESSION_A, "browser_start_task", {
    title: "t", url: "https://example.com",
  });
  const summary = await controller.approve(started.taskId);
  assert.equal(summary.status, "failed");
  assert.match(summary.error, /no.*window|no_window/i);
  assert.equal(fx.tabs.size, 0);
});

test("state returns screenshot, tree and observation pinned to the task tab", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  assert.equal(state.url, "https://example.com/");
  assert.equal(state.viewport.width, 1000);
  assert.equal(state.screenshot.width, 1000);
  assert.equal(state.screenshot.height, 800);
  assert.equal(state.screenshot.scale, 1);
  assert.equal(state.screenshot.scaleY, 1);
  assert.equal(state.tree[0].role, "RootWebArea");
  assert.ok(UUID_RE.test(state.observationId));
  const shots = fx.sent.filter((c) => c.method === "Page.captureScreenshot");
  assert.equal(shots.length, 1);
  assert.equal(shots[0].tabId, tabId);
  assert.equal(shots[0].params.fromSurface, true);
  assert.equal(shots[0].params.captureBeyondViewport, false);
  assert.ok(fx.sent.every((c) => c.method !== "Page.bringToFront"));
});

test("click maps screenshot pixels to CSS via the measured scale", async () => {
  const { controller, fx } = setup({
    viewport: { pageX: 0, pageY: 0, clientWidth: 2560, clientHeight: 800 },
  });
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  assert.equal(state.viewport.scale, 0.5);
  assert.equal(state.screenshot.width, 1280);
  await controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 100, y: 50,
  });
  const presses = fx.sent.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(presses[0].params.type, "mousePressed");
  assert.equal(presses[0].params.x, 200);
  assert.equal(presses[0].params.y, 100);
  assert.equal(presses[1].params.type, "mouseReleased");
});

test("retina captures trigger one recapture and keep mapping consistent", async () => {
  const { controller, fx } = setup({ deviceFactor: 2 });
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  const shots = fx.sent.filter((c) => c.method === "Page.captureScreenshot");
  assert.equal(shots.length, 2);
  assert.ok(Math.max(state.screenshot.width, state.screenshot.height) <= 1281);
  assert.equal(state.screenshot.scale, state.screenshot.width / state.viewport.width);
  const state2 = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state2.observationId, x: 10, y: 10,
  });
  const presses = fx.sent.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(presses[0].params.x, 10 / state2.screenshot.scale);
});

test("input requires a fresh matching observation; navigation invalidates it", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  fx.emit.frameNavigated(tabId, "https://example.com/next");
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 10, y: 10,
  }), "stale_observation");
  const fresh = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await controller.request(SESSION_A, "browser_type_text", {
    taskId, tabId, observationId: fresh.observationId, text: "hi",
  });
  await rejects(controller.request(SESSION_A, "browser_type_text", {
    taskId, tabId, observationId: fresh.observationId, text: "again",
  }), "stale_observation");
});

test("same-document navigation events invalidate the observation", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  fx.emit.sameDocNavigated(tabId, "https://example.com/#section");
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 10, y: 10,
  }), "stale_observation");
});

test("url drift reported by tabs.get invalidates without an event", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  fx.tabs.get(tabId).url = "https://example.com/hijacked";
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 10, y: 10,
  }), "stale_observation");
});

test("navigation between guard and input sends no commands", async () => {
  const fx = fakeChrome();
  let intercepted = false;
  const originalGet = fx.chrome.tabs.get;
  fx.chrome.tabs.get = async (id) => {
    const info = await originalGet(id);
    if (intercepted) {
      info.url = "https://evil.example/";
    }
    return info;
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  intercepted = true;
  const before = fx.sent.filter((c) => c.method.startsWith("Input.")).length;
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 10, y: 10,
  }), /stale_observation|invalid_url/);
  const after = fx.sent.filter((c) => c.method.startsWith("Input.")).length;
  assert.equal(after - before, 0);
});

test("browser_navigate validates the URL and returns fresh state", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_navigate", {
    taskId, tabId, url: "https://example.org/page",
  });
  assert.equal(state.url, "https://example.org/page");
  assert.ok(fx.sent.some((c) => c.method === "Page.navigate" && c.params.url === "https://example.org/page"));
  await rejects(controller.request(SESSION_A, "browser_navigate", {
    taskId, tabId, url: "javascript:alert(1)",
  }), "invalid_url");
});

test("navigation errors surface as navigation_failed, timeouts as page_loading", async () => {
  const fx = fakeChrome();
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  const original = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.navigate") {
      return { frameId: "root", errorText: "net::ERR_NAME_NOT_RESOLVED" };
    }
    return original(target, method, params);
  };
  await rejects(controller.request(SESSION_A, "browser_navigate", {
    taskId, tabId, url: "https://missing.example",
  }), "navigation_failed");

  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.navigate") {
      return { frameId: "root", loaderId: "never" };
    }
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "root", loaderId: "old" } } };
    }
    return original(target, method, params);
  };
  let ticks = 0;
  const controller2 = new BrowserController(fx.chrome, { sleep: async () => {
    ticks += 1;
  } });
  const started2 = await controller2.request(SESSION_B, "browser_start_task", {
    title: "t2", url: "https://example.com",
  });
  await controller2.approve(started2.taskId);
  const status2 = await controller2.request(SESSION_B, "browser_task_status", { taskId: started2.taskId });
  await rejects(controller2.request(SESSION_B, "browser_navigate", {
    taskId: started2.taskId, tabId: status2.tabs[0].tabId, url: "https://slow.example",
  }), "page_loading");
  assert.ok(ticks >= 50);
});

test("rejects unsupported schemes and credential URLs at start", async () => {
  const { controller } = setup();
  for (const url of [
    "chrome://settings",
    "file:///etc/passwd",
    "data:text/html,hi",
    "devtools://x",
    "ws://x",
    "https://user:pw@example.com/",
  ]) {
    await rejects(controller.request(SESSION_A, "browser_start_task", { title: "t", url }), "invalid_url");
  }
  await rejects(
    controller.request(SESSION_A, "browser_start_task", { title: "t", url: "not a url" }),
    "invalid_url",
  );
});

test("unknown methods and malformed params fail at the boundary", async () => {
  const { controller } = setup();
  await rejects(
    controller.request(SESSION_A, "Runtime.evaluate", { expression: "1" }),
    "unknown_method",
  );
  await rejects(
    controller.request(SESSION_A, "browser_task_status", { taskId: "nope" }),
    "invalid_params",
  );
  await rejects(
    controller.request(SESSION_A, "browser_start_task", null),
    "invalid_params",
  );
  await rejects(
    controller.request("not-a-uuid", "browser_task_status", { taskId: randomUUID() }),
    "invalid_session",
  );
});

test("tasks and tabs are scoped to their own session", async () => {
  const { controller } = setup();
  const { taskId, tabId } = await activeTask(controller, SESSION_A);
  await rejects(
    controller.request(SESSION_B, "browser_task_status", { taskId }),
    "not_found",
  );
  await rejects(
    controller.request(SESSION_B, "browser_state", { taskId, tabId }),
    "not_found",
  );
});

test("foreign tabs in the same group are rejected; closed tabs are revoked", async () => {
  const { controller, fx } = setup();
  const { taskId } = await activeTask(controller);
  const foreign = await fx.chrome.tabs.create({ url: "https://user.example", active: false, windowId: 1 });
  await fx.chrome.tabs.group({ tabIds: [foreign.id], groupId: 7 });
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId: foreign.id }),
    /tab_revoked|not_found/,
  );
  const { taskId: task2, tabId } = await activeTask(controller, SESSION_A, "second");
  fx.tabs.delete(tabId);
  fx.emit.removed(tabId);
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId: task2, tabId }),
    /tab_revoked|tab_closed/,
  );
});

test("a tab moved out of the group is detached, revoked, and stays revoked", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  fx.tabs.get(tabId).groupId = -1;
  fx.emit.updated(tabId, {}, { groupId: -1 });
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId }),
    "tab_revoked",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fx.attached.has(tabId), false);
  fx.tabs.get(tabId).groupId = 7;
  fx.emit.updated(tabId, {}, { groupId: 7 });
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId }),
    "tab_revoked",
  );
});

test("ungrouped events during open_tab setup do not revoke the tab", async () => {
  const fx = fakeChrome();
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId } = await activeTask(controller);
  const originalGroup = fx.chrome.tabs.group;
  fx.chrome.tabs.group = async (args) => {
    const gid = await originalGroup(args);
    for (const id of args.tabIds) {
      listenersFire(fx, id);
    }
    return gid;
  };
  function listenersFire(fixture, tabId) {
    fixture.emit.updated(tabId, {}, { groupId: -1 });
  }
  const result = await controller.request(SESSION_A, "browser_open_tab", {
    taskId, url: "https://example.com/two",
  });
  assert.equal(result.tabs.length, 2);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId: result.tabId });
  assert.ok(state.observationId);
});

test("debugger detach permanently revokes the tab and never reattaches", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  fx.attached.delete(tabId);
  fx.emit.detach(tabId);
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId }),
    "tab_revoked",
  );
  assert.equal(fx.attached.has(tabId), false);
});

test("pending task cannot be driven before approval", async () => {
  const { controller } = setup();
  const started = await controller.request(SESSION_A, "browser_start_task", {
    title: "t", url: "https://example.com",
  });
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId: started.taskId, tabId: 1 }),
    "task_pending",
  );
});

test("open_tab creates the tab in the task group's window", async () => {
  const { controller, fx } = setup({
    windows: [
      { id: 1, type: "normal", incognito: false },
      { id: 2, type: "normal", incognito: false },
    ],
  });
  const { taskId, tabId } = await activeTask(controller);
  fx.windows.splice(0, 1);
  fx.tabs.get(tabId).windowId = 2;
  fx.groups.get(7).windowId = 2;
  const result = await controller.request(SESSION_A, "browser_open_tab", {
    taskId, url: "https://example.com/two",
  });
  const tab = fx.tabs.get(result.tabId);
  assert.equal(tab.windowId, 2);
  assert.equal(tab.active, false);
  assert.equal(tab.groupId, result.groupId);
  assert.equal(result.tabs.length, 2);
  assert.ok(fx.attached.has(result.tabId));
});

test("a tab that starts pendingUrl commits before grouping and attach", async () => {
  const fx = fakeChrome();
  let commits = 0;
  const originalCreate = fx.chrome.tabs.create;
  fx.chrome.tabs.create = async (args) => {
    const tab = await originalCreate(args);
    const stored = fx.tabs.get(tab.id);
    stored.url = "";
    stored.pendingUrl = args.url;
    return { ...stored };
  };
  const originalGet = fx.chrome.tabs.get;
  fx.chrome.tabs.get = async (id) => {
    const info = await originalGet(id);
    const stored = fx.tabs.get(id);
    if (stored.pendingUrl) {
      commits += 1;
      if (commits > 2) {
        stored.url = stored.pendingUrl;
        delete stored.pendingUrl;
      }
      info.url = stored.url;
      info.pendingUrl = stored.pendingUrl;
    }
    return info;
  };
  let slept = 0;
  const controller = new BrowserController(fx.chrome, {
    sleep: async () => {
      slept += 1;
    },
  });
  const started = await controller.request(SESSION_A, "browser_start_task", {
    title: "t", url: "https://example.com/",
  });
  const summary = await controller.approve(started.taskId);
  assert.equal(summary.status, "active");
  assert.equal(fx.groups.size, 1);
  assert.ok(slept >= 2);
});

test("stop during tab create never groups or attaches", async () => {
  const fx = fakeChrome();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const originalCreate = fx.chrome.tabs.create;
  fx.chrome.tabs.create = async (args) => {
    await gate;
    return originalCreate(args);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const started = await controller.request(SESSION_A, "browser_start_task", {
    title: "t", url: "https://example.com",
  });
  const approving = controller.approve(started.taskId);
  await new Promise((resolve) => setImmediate(resolve));
  await controller.stop(started.taskId);
  release();
  const summary = await approving;
  assert.equal(summary.status, "stopped");
  assert.equal(fx.groups.size, 0);
  assert.equal(fx.attached.size, 0);
});

test("queued requests cannot run after stopAll marks the session ended", async () => {
  const { controller } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const slow = controller.request(SESSION_A, "browser_state", { taskId, tabId });
  const queued = controller.request(SESSION_A, "browser_start_task", {
    title: "late", url: "https://example.com",
  });
  const state2 = controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await controller.stopAll();
  await rejects(slow, "session_ended");
  await rejects(queued, "session_ended");
  await rejects(state2, "session_ended");
  assert.equal(controller.listTasks().every((task) => task.status !== "pending"), true);
});

test("end_task detaches the debugger but leaves tabs and the group open", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const result = await controller.request(SESSION_A, "browser_end_task", { taskId });
  assert.equal(result.status, "stopped");
  assert.equal(fx.attached.has(tabId), false);
  assert.ok(fx.tabs.has(tabId));
  assert.equal(fx.tabs.get(tabId).groupId, result.groupId);
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId }),
    "task_stopped",
  );
});

test("stop during setup cannot resurrect a task", async () => {
  const fx = fakeChrome();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const originalAttach = fx.chrome.debugger.attach;
  fx.chrome.debugger.attach = async (target) => {
    await gate;
    return originalAttach(target);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const started = await controller.request(SESSION_A, "browser_start_task", {
    title: "t", url: "https://example.com",
  });
  const approving = controller.approve(started.taskId);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = controller.stop(started.taskId);
  release();
  await approving;
  await stopping;
  const status = await controller.request(SESSION_A, "browser_task_status", { taskId: started.taskId });
  assert.equal(status.status, "stopped");
  for (const tabId of fx.attached) {
    assert.fail(`tab ${tabId} still attached`);
  }
});

test("endSession revokes queued work for that session", async () => {
  const { controller } = setup();
  const { taskId, tabId } = await activeTask(controller);
  await controller.endSession(SESSION_A);
  await rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId }),
    "session_ended",
  );
  await rejects(
    controller.request(SESSION_A, "browser_start_task", { title: "t", url: "https://x.example" }),
    "session_ended",
  );
});

test("pending limit is 20 per session", async () => {
  const { controller } = setup();
  for (let i = 0; i < 20; i += 1) {
    await controller.request(SESSION_A, "browser_start_task", {
      title: `t${i}`, url: "https://example.com",
    });
  }
  await rejects(
    controller.request(SESSION_A, "browser_start_task", { title: "t21", url: "https://example.com" }),
    "pending_limit",
  );
});

test("type/key/scroll send only Input commands and validate params", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await controller.request(SESSION_A, "browser_press_key", {
    taskId, tabId, observationId: state.observationId, key: "Enter",
  });
  const keys = fx.sent.filter((c) => c.method === "Input.dispatchKeyEvent");
  assert.equal(keys[0].params.windowsVirtualKeyCode, 13);
  assert.equal(keys[0].params.text, "\r");
  assert.ok(!("nativeVirtualKeyCode" in keys[0].params));
  const s2 = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  for (const key of ["F5", "constructor", "toString", "hasOwnProperty"]) {
    await rejects(controller.request(SESSION_A, "browser_press_key", {
      taskId, tabId, observationId: s2.observationId, key,
    }), "invalid_params");
  }
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: s2.observationId, x: -1, y: 0,
  }), "invalid_params");
  const sEdge = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: sEdge.observationId, x: sEdge.screenshot.width, y: 0,
  }), "invalid_params");
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: randomUUID(), x: 5, y: 0,
  }), "stale_observation");
  const s2b = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await controller.request(SESSION_A, "browser_scroll", {
    taskId, tabId, observationId: s2b.observationId, x: 10, y: 10, deltaX: 0, deltaY: 300,
  });
  const wheel = fx.sent.find((c) => c.params?.type === "mouseWheel");
  assert.equal(wheel.params.deltaY, 300);
  const s3 = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await controller.request(SESSION_A, "browser_type_text", {
    taskId, tabId, observationId: s3.observationId, text: "hello",
  });
  assert.ok(fx.sent.some((c) => c.method === "Input.insertText" && c.params.text === "hello"));
});

test("navigation between mousePressed and mouseReleased skips the release", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    const result = await originalSend(target, method, params);
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      fx.emit.frameNavigated(target.tabId, "https://example.com/new-doc");
    }
    return result;
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 10, y: 10,
  }), "stale_observation");
  const mouse = fx.sent.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(mouse.length, 1);
  assert.equal(mouse[0].params.type, "mousePressed");
});

test("a failed observation cannot be reused for input", async () => {
  const fx = fakeChrome();
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  const good = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.captureScreenshot") {
      throw new Error("capture failed");
    }
    return originalSend(target, method, params);
  };
  await assert.rejects(
    controller.request(SESSION_A, "browser_state", { taskId, tabId }),
    /capture failed/,
  );
  await rejects(controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: good.observationId, x: 1, y: 1,
  }), "stale_observation");
});

test("open_tab fails closed when the task group is gone", async () => {
  const { controller, fx } = setup();
  const { taskId } = await activeTask(controller);
  fx.groups.delete(7);
  await rejects(controller.request(SESSION_A, "browser_open_tab", {
    taskId, url: "https://example.com/more",
  }), "group_closed");
  assert.equal(fx.tabs.size, 1);
});

test("group mutated during a deferred attach revokes, detaches, and skips Page.enable", async () => {
  const fx = fakeChrome();
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId } = await activeTask(controller);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const originalAttach = fx.chrome.debugger.attach;
  fx.chrome.debugger.attach = async (target) => {
    await gate;
    return originalAttach(target);
  };
  const opening = controller.request(SESSION_A, "browser_open_tab", {
    taskId, url: "https://example.com/two",
  });
  let newTab;
  for (let i = 0; i < 50 && !newTab; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    newTab = [...fx.tabs.values()].find((t) => t.url === "https://example.com/two");
  }
  newTab.groupId = -1;
  release();
  await rejects(opening, /tab_revoked|task_stopped|grouping_failed/);
  assert.equal(fx.attached.has(newTab.id), false);
  assert.ok(!fx.sent.some((c) => c.method === "Page.enable" && c.tabId === newTab.id));
});

test("browser_extract collects deduplicated items across scrolls without a screenshot", async () => {
  const fx = fakeChrome();
  const pages = [
    { title: "Feed", items: [{ text: "one", links: [{ href: "https://x.example/1" }] }, { text: "two" }], text: "", scrollY: 0, atEnd: false, viewportHeight: 700 },
    { title: "Feed", items: [{ text: "two" }, { text: "three" }], text: "", scrollY: 700, atEnd: true, viewportHeight: 700 },
  ];
  const originalSend = fx.chrome.debugger.sendCommand;
  let extracts = 0;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("pageExtractor")) {
      fx.sent.push({ tabId: target.tabId, method, params });
      return { result: { value: pages[extracts++] } };
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  fx.sent.length = 0;
  const result = await controller.request(SESSION_A, "browser_extract", { taskId, tabId, scrolls: 5 });
  assert.deepEqual(result.items.map((item) => item.text), ["one", "two", "three"]);
  assert.equal(result.scrolls, 1);
  assert.equal(result.atEnd, true);
  assert.equal(result.text, undefined);
  const methods = fx.sent.map((entry) => entry.method);
  assert.ok(!methods.includes("Page.captureScreenshot"));
  assert.ok(!methods.includes("Accessibility.getFullAXTree"));
  assert.ok(fx.sent.some((entry) => entry.params?.expression?.includes("pageScroll")));
  await rejects(controller.request(SESSION_A, "browser_extract", { taskId, tabId, scrolls: 99 }), "invalid_params");
  await rejects(controller.request(SESSION_B, "browser_extract", { taskId, tabId }), "not_found");
});

test("a slow call on one tab does not block another tab", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let slowTab = null;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (target.tabId === slowTab && method === "Page.getLayoutMetrics") {
      await gate;
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  const second = await controller.request(SESSION_A, "browser_open_tab", { taskId, url: "https://example.com/two" });
  slowTab = tabId;
  let slowDone = false;
  const slow = controller.request(SESSION_A, "browser_state", { taskId, tabId }).then((state) => {
    slowDone = true;
    return state;
  });
  const fast = await controller.request(SESSION_A, "browser_state", { taskId, tabId: second.tabId });
  assert.equal(fast.tabId, second.tabId);
  const status = await controller.request(SESSION_A, "browser_task_status", { taskId });
  assert.equal(status.status, "active");
  assert.equal(slowDone, false);
  release();
  assert.equal((await slow).tabId, tabId);
});

test("calls on the same tab stay ordered and overflow fails fast with busy", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let hold = false;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (hold && method === "Page.getLayoutMetrics") {
      await gate;
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  hold = true;
  const queued = Array.from({ length: 16 }, () => controller.request(SESSION_A, "browser_state", { taskId, tabId }));
  await rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId }), "busy");
  release();
  const states = await Promise.all(queued);
  assert.equal(new Set(states.map((state) => state.observationId)).size, 16);
  const after = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  assert.equal(after.tabId, tabId);
});

test("a wheel event Chrome never acknowledges falls back to a page scroll", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseWheel") {
      return new Promise(() => {});
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {}, wheelAckMs: 10 });
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  const scrolled = await controller.request(SESSION_A, "browser_scroll", {
    taskId, tabId, observationId: state.observationId, x: 10, y: 10, deltaX: 0, deltaY: 300,
  });
  assert.ok(scrolled.observationId);
  const fallback = fx.sent.find((entry) => entry.method === "Runtime.evaluate");
  assert.match(fallback.params.expression, /pageScroll/);
  assert.match(fallback.params.expression, /\(10,10,0,300\)$/);
});

test("a debugger command that hangs fails with command_timeout and keeps the task", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  let hang = false;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (hang && method === "Accessibility.getFullAXTree") {
      return new Promise(() => {});
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {}, commandTimeoutMs: 10 });
  const { taskId, tabId } = await activeTask(controller);
  hang = true;
  await rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId }), "command_timeout");
  hang = false;
  const state = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  assert.equal(state.tabId, tabId);
});

test("a call that waited too long in its tab queue fails with busy and never runs", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let hold = false;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (hold && method === "Page.getLayoutMetrics") {
      hold = false;
      await gate;
    }
    return originalSend(target, method, params);
  };
  let clock = 0;
  const controller = new BrowserController(fx.chrome, { sleep: async () => {}, now: () => clock, maxQueueWaitMs: 100 });
  const { taskId, tabId } = await activeTask(controller);
  hold = true;
  const first = controller.request(SESSION_A, "browser_state", { taskId, tabId });
  const late = rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId }), "busy");
  await new Promise((resolve) => setImmediate(resolve));
  clock = 500;
  release();
  assert.equal((await first).tabId, tabId);
  await late;
  const after = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  assert.equal(after.tabId, tabId);
});

test("900p JPEG screenshot option caps at 900px, handles retina recapture, and maps click coordinates", async () => {
  const { controller, fx } = setup({
    viewport: { pageX: 0, pageY: 0, clientWidth: 1600, clientHeight: 1000 },
    deviceFactor: 2,
  });
  const { taskId, tabId } = await activeTask(controller);
  const state = await controller.request(SESSION_A, "browser_state", {
    taskId, tabId, format: "jpeg",
  });
  assert.equal(state.screenshot.format, "jpeg");
  assert.equal(state.screenshot.mimeType, "image/jpeg");
  assert.ok(state.screenshot.data);
  assert.equal(state.screenshot.png, undefined);
  assert.ok(Math.max(state.screenshot.width, state.screenshot.height) <= 901);
  assert.equal(state.screenshot.width, 900);
  const shots = fx.sent.filter((c) => c.method === "Page.captureScreenshot");
  assert.equal(shots.length, 2);
  assert.equal(shots[0].params.format, "jpeg");
  assert.equal(shots[0].params.quality, 80);

  fx.sent.length = 0;
  const afterClick = await controller.request(SESSION_A, "browser_click", {
    taskId, tabId, observationId: state.observationId, x: 450, y: 200, format: "jpeg", quality: 65, maxEdge: 640,
  });
  const press = fx.sent.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed");
  assert.ok(Math.abs(press.params.x - 450 / state.screenshot.scale) < 1e-6);
  assert.ok(Math.abs(press.params.y - 200 / state.screenshot.scaleY) < 1e-6);
  assert.equal(afterClick.screenshot.format, "jpeg");
  assert.ok(Math.max(afterClick.screenshot.width, afterClick.screenshot.height) <= 641);
  const nextShot = fx.sent.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(nextShot.params.quality, 65);

  await rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId, format: "webp" }), "invalid_params");
  await rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId, format: "jpeg", quality: 101 }), "invalid_params");
  await rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId, maxEdge: 100 }), "invalid_params");
});

test("invalid JPEG screenshot payload fails with screenshot_invalid", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.captureScreenshot") {
      return { data: Buffer.from("not-a-jpeg").toString("base64") };
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  await rejects(controller.request(SESSION_A, "browser_state", { taskId, tabId, format: "jpeg" }), "screenshot_invalid");
});

test("browser_close_tab closes a task tab headlessly and refuses tabs moved out of the group", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const opened = await controller.request(SESSION_A, "browser_open_tab", { taskId, url: "https://example.com/2" });
  const secondTabId = opened.tabId;
  assert.equal(fx.tabs.size, 2);

  const closed = await controller.request(SESSION_A, "browser_close_tab", { taskId, tabId: secondTabId });
  assert.equal(closed.closedTabId, secondTabId);
  assert.equal(fx.tabs.has(secondTabId), false);
  assert.equal(fx.attached.has(secondTabId), false);
  assert.deepEqual(closed.tabs.map((t) => t.tabId), [tabId]);

  // Refuses to close a tab dragged out of the Devin task group.
  const third = await controller.request(SESSION_A, "browser_open_tab", { taskId, url: "https://example.com/3" });
  fx.tabs.get(third.tabId).groupId = -1;
  await rejects(controller.request(SESSION_A, "browser_close_tab", { taskId, tabId: third.tabId }), "tab_revoked");
  assert.equal(fx.tabs.has(third.tabId), true);

  // Refuses to close a tab dragged out of the Devin task group during debugger.detach.
  const fourth = await controller.request(SESSION_A, "browser_open_tab", { taskId, url: "https://example.com/4" });
  await controller.request(SESSION_A, "browser_state", { taskId, tabId: fourth.tabId });
  const origDetach = fx.chrome.debugger.detach;
  fx.chrome.debugger.detach = async (target) => {
    if (target.tabId === fourth.tabId) {
      fx.tabs.get(fourth.tabId).groupId = -1;
    }
    return origDetach(target);
  };
  await rejects(controller.request(SESSION_A, "browser_close_tab", { taskId, tabId: fourth.tabId }), "tab_revoked");
  fx.chrome.debugger.detach = origDetach;
  assert.equal(fx.tabs.has(fourth.tabId), true);

  // Closing the last tab in the group removes the empty group too.
  const last = await controller.request(SESSION_A, "browser_close_tab", { taskId, tabId });
  assert.equal(last.closedTabId, tabId);
  assert.equal(fx.tabs.has(tabId), false);
  assert.equal(fx.groups.size, 0);
});

test("browser_end_task with closeTabs:true closes grouped task tabs and skips moved tabs", async () => {
  const { controller, fx } = setup();
  const { taskId, tabId } = await activeTask(controller);
  const second = await controller.request(SESSION_A, "browser_open_tab", { taskId, url: "https://example.com/2" });
  const moved = await controller.request(SESSION_A, "browser_open_tab", { taskId, url: "https://example.com/moved" });
  fx.tabs.get(moved.tabId).groupId = -1;

  const result = await controller.request(SESSION_A, "browser_end_task", { taskId, closeTabs: true });
  assert.equal(result.status, "stopped");
  assert.deepEqual(result.closedTabs.sort((a, b) => a - b), [tabId, second.tabId].sort((a, b) => a - b));
  assert.equal(fx.tabs.has(tabId), false);
  assert.equal(fx.tabs.has(second.tabId), false);
  assert.equal(fx.tabs.has(moved.tabId), true);
  assert.equal(fx.attached.size, 0);
  assert.equal(fx.groups.size, 0);
});

test("browser_batch executes actions in order with configurable human-like jitter", async () => {
  const fx = fakeChrome();
  const sleeps = [];
  const controller = new BrowserController(fx.chrome, {
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
  });
  const { taskId, tabId } = await activeTask(controller);
  const initial = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  sleeps.length = 0;
  fx.sent.length = 0;

  const result = await controller.request(SESSION_A, "browser_batch", {
    taskId,
    tabId,
    observationId: initial.observationId,
    minDelayMs: 100,
    maxDelayMs: 200,
    format: "jpeg",
    actions: [
      { type: "click", x: 100, y: 120 },
      { type: "type_text", text: "hello" },
      { type: "wait", ms: 250 },
      { type: "press_key", key: "Enter" },
      { type: "scroll", x: 200, y: 200, deltaX: 0, deltaY: 300 },
    ],
  });

  assert.equal(result.completedSteps, 5);
  assert.equal(result.screenshot.format, "jpeg");
  assert.ok(result.observationId);
  // Jitter between click->type_text (150ms), explicit wait (250ms, no extra jitter around wait),
  // jitter between press_key->scroll (150ms), then settle (100ms).
  assert.deepEqual(sleeps, [150, 250, 150, 100]);

  const inputMethods = fx.sent
    .filter((c) => c.method.startsWith("Input."))
    .map((c) => `${c.method}:${c.params.type ?? c.params.text}`);
  assert.deepEqual(inputMethods, [
    "Input.dispatchMouseEvent:mousePressed",
    "Input.dispatchMouseEvent:mouseReleased",
    "Input.insertText:hello",
    "Input.dispatchKeyEvent:keyDown",
    "Input.dispatchKeyEvent:keyUp",
    "Input.dispatchMouseEvent:mouseWheel",
  ]);
  // Only one screenshot + AX tree capture at the end of the whole batch.
  assert.equal(fx.sent.filter((c) => c.method === "Page.captureScreenshot").length, 1);
  assert.equal(fx.sent.filter((c) => c.method === "Accessibility.getFullAXTree").length, 1);
});

test("browser_batch supports observe:false, zero jitter, validation, and stops on mid-batch navigation", async () => {
  const fx = fakeChrome();
  const sleeps = [];
  const controller = new BrowserController(fx.chrome, {
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const { taskId, tabId } = await activeTask(controller);
  const s1 = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  sleeps.length = 0;
  fx.sent.length = 0;

  const noObs = await controller.request(SESSION_A, "browser_batch", {
    taskId,
    tabId,
    observationId: s1.observationId,
    minDelayMs: 0,
    maxDelayMs: 0,
    observe: false,
    actions: [
      { type: "click", x: 10, y: 10 },
      { type: "type_text", text: "fast" },
    ],
  });
  assert.equal(noObs.completedSteps, 2);
  assert.equal(noObs.screenshot, undefined);
  assert.deepEqual(sleeps, []);
  assert.equal(fx.sent.filter((c) => c.method === "Page.captureScreenshot").length, 0);

  // Mid-batch navigation fails closed before running subsequent steps.
  const s2 = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    const out = await originalSend(target, method, params);
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      fx.emit.frameNavigated(tabId, "https://example.com/next");
    }
    return out;
  };
  await rejects(controller.request(SESSION_A, "browser_batch", {
    taskId,
    tabId,
    observationId: s2.observationId,
    actions: [
      { type: "click", x: 10, y: 10 },
      { type: "type_text", text: "should-not-run" },
    ],
  }), "stale_observation");
  assert.ok(!fx.sent.some((c) => c.method === "Input.insertText" && c.params.text === "should-not-run"));

  // Validation errors reject up front.
  const s3 = await controller.request(SESSION_A, "browser_state", { taskId, tabId });
  await rejects(controller.request(SESSION_A, "browser_batch", {
    taskId, tabId, observationId: s3.observationId, actions: [],
  }), "invalid_params");
  await rejects(controller.request(SESSION_A, "browser_batch", {
    taskId, tabId, observationId: s3.observationId, minDelayMs: 300, maxDelayMs: 100,
    actions: [{ type: "type_text", text: "x" }],
  }), "invalid_params");
  await rejects(controller.request(SESSION_A, "browser_batch", {
    taskId, tabId, observationId: s3.observationId,
    actions: [{ type: "wait", ms: 4000 }, { type: "wait", ms: 4000 }, { type: "wait", ms: 4000 }],
  }), "invalid_params");
  await rejects(controller.request(SESSION_A, "browser_batch", {
    taskId, tabId, observationId: s3.observationId, minDelayMs: 2000, maxDelayMs: 2000,
    actions: Array.from({ length: 7 }, () => ({ type: "press_key", key: "Tab" })),
  }), "invalid_params");
});

test("browser_form_fill fills fields with jitter, supports submit and observe:false, and surfaces field_not_found", async () => {
  const fx = fakeChrome();
  const sleeps = [];
  const originalSend = fx.chrome.debugger.sendCommand;
  const fillSpecs = [];
  let failMissing = false;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("pageFillField")) {
      fx.sent.push({ tabId: target.tabId, method, params });
      if (failMissing) {
        return { result: { value: { ok: false, error: "field_not_found", target: "#nope" } } };
      }
      fillSpecs.push(params.expression);
      return { result: { value: { ok: true, tag: "INPUT", type: "text", name: "email" } } };
    }
    if (method === "Runtime.evaluate" && params.expression.includes("pageClickSelector")) {
      fx.sent.push({ tabId: target.tabId, method, params });
      return { result: { value: { ok: true, tag: "BUTTON" } } };
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, {
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0.25,
  });
  const { taskId, tabId } = await activeTask(controller);
  sleeps.length = 0;
  fx.sent.length = 0;

  const filled = await controller.request(SESSION_A, "browser_form_fill", {
    taskId,
    tabId,
    minDelayMs: 80,
    maxDelayMs: 120,
    submitSelector: "button[type=submit]",
    format: "jpeg",
    fields: [
      { label: "Email", value: "adam@example.com" },
      { name: "agree", value: true },
    ],
  });
  assert.equal(filled.filled.length, 2);
  assert.equal(filled.submitted, true);
  assert.equal(filled.screenshot.format, "jpeg");
  assert.equal(fillSpecs.length, 2);
  // Jitter between field 0->1 (90ms), jitter before submitSelector click (90ms), then settle (100ms).
  assert.deepEqual(sleeps, [90, 90, 100]);
  assert.ok(fx.sent.some((c) => c.method === "Runtime.evaluate" && c.params.expression.includes("pageClickSelector")));

  // submit: true dispatches Enter key when observe: false skips screenshot.
  fx.sent.length = 0;
  const submitted = await controller.request(SESSION_A, "browser_form_fill", {
    taskId,
    tabId,
    submit: true,
    observe: false,
    minDelayMs: 0,
    maxDelayMs: 0,
    fields: [{ selector: "#q", value: "devin" }],
  });
  assert.equal(submitted.submitted, true);
  assert.equal(submitted.screenshot, undefined);
  assert.ok(fx.sent.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"));

  await rejects(controller.request(SESSION_A, "browser_form_fill", {
    taskId, tabId, minDelayMs: 2000, maxDelayMs: 2000,
    fields: Array.from({ length: 7 }, (_, i) => ({ selector: `#f${i}`, value: "x" })),
  }), "invalid_params");

  failMissing = true;
  await rejects(controller.request(SESSION_A, "browser_form_fill", {
    taskId, tabId, fields: [{ selector: "#nope", value: "x" }],
  }), "field_not_found");
  await rejects(controller.request(SESSION_A, "browser_form_fill", {
    taskId, tabId, fields: [{ value: "no-target" }],
  }), "invalid_params");
});

test("pageFillField locates and updates input, select, checkbox, and contenteditable controls", () => {
  const events = [];
  const makeEl = (props) => ({
    events: [],
    focus() { this.focused = true; },
    scrollIntoView() {},
    getAttribute(attr) { return this.attrs?.[attr] ?? null; },
    dispatchEvent(evt) { events.push(`${this.id}:${evt.type}`); },
    ...props,
  });
  const email = makeEl({ id: "email", tagName: "INPUT", type: "email", value: "old", attrs: { "aria-label": "Email Address", name: "email" } });
  const role = makeEl({
    id: "role",
    tagName: "SELECT",
    value: "user",
    options: [{ value: "user", textContent: "User" }, { value: "admin", textContent: "Administrator" }],
    attrs: { name: "role" },
  });
  const hiddenAgree = makeEl({ id: "agree-hidden", tagName: "INPUT", type: "hidden", value: "0", attrs: { name: "agree" } });
  const agree = makeEl({
    id: "agree",
    tagName: "INPUT",
    type: "checkbox",
    checked: false,
    attrs: { name: "agree" },
    click() { this.checked = !this.checked; events.push("agree:click"); },
  });
  const appended = [];
  const bio = makeEl({
    id: "bio",
    tagName: "DIV",
    isContentEditable: true,
    textContent: "hi",
    attrs: { contenteditable: "true" },
    appendChild(node) { appended.push(node); this.textContent += node.data; },
  });
  const radio = makeEl({
    id: "plan-pro",
    tagName: "INPUT",
    type: "radio",
    checked: true,
    attrs: { name: "plan" },
    click() { events.push("radio:click"); },
  });
  const all = [email, role, hiddenAgree, agree, bio, radio];
  const prevDoc = globalThis.document;
  globalThis.document = {
    createTextNode: (data) => ({ nodeType: 3, data }),
    querySelector: (sel) => {
      if (sel === "#bio") return bio;
      if (sel === "#plan-pro") return radio;
      if (sel === '[name="role"]') return role;
      if (sel === '[name="agree"]') return hiddenAgree;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[name="role"]') return [role];
      if (sel === '[name="agree"]') return [hiddenAgree, agree];
      return all.filter((c) => c.type !== "hidden");
    },
  };
  try {
    assert.equal(pageFillField({ label: "email address", value: "new@example.com" }).ok, true);
    assert.equal(email.value, "new@example.com");
    assert.equal(pageFillField({ name: "role", value: "administrator" }).ok, true);
    assert.equal(role.value, "admin");
    assert.equal(pageFillField({ name: "agree", value: true }).ok, true);
    assert.equal(agree.checked, true);
    assert.equal(hiddenAgree.value, "0");
    assert.equal(pageFillField({ selector: "#bio", value: " there", clear: false }).ok, true);
    assert.equal(bio.textContent, "hi there");
    assert.equal(appended.length, 1);
    assert.equal(appended[0].data, " there");
    assert.equal(pageFillField({ selector: "#plan-pro", value: false }).error, "radio_cannot_uncheck");
    assert.ok(!events.includes("radio:click"));
    assert.equal(pageFillField({ selector: "#missing", value: "x" }).error, "field_not_found");
    assert.ok(events.includes("email:input"));
    assert.ok(events.includes("role:change"));
    assert.ok(events.includes("agree:click"));
  } finally {
    globalThis.document = prevDoc;
  }
});

test("browser_navigate_and_extract navigates and extracts in one call without screenshot or AX tree", async () => {
  const fx = fakeChrome();
  const sleeps = [];
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("pageExtractor")) {
      fx.sent.push({ tabId: target.tabId, method, params });
      return {
        result: {
          value: {
            title: "News",
            items: [{ text: "headline one", links: [{ href: "https://news.example/1" }] }],
            text: "",
            scrollY: 0,
            atEnd: true,
            viewportHeight: 700,
          },
        },
      };
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, {
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const { taskId, tabId } = await activeTask(controller);
  fx.sent.length = 0;
  sleeps.length = 0;

  const result = await controller.request(SESSION_A, "browser_navigate_and_extract", {
    taskId,
    tabId,
    url: "https://news.example/feed",
    settleMs: 250,
  });
  assert.equal(result.url, "https://news.example/feed");
  assert.equal(result.title, "News");
  assert.deepEqual(result.items.map((i) => i.text), ["headline one"]);
  assert.deepEqual(sleeps, [250]);
  const methods = fx.sent.map((c) => c.method);
  assert.ok(methods.includes("Page.navigate"));
  assert.ok(!methods.includes("Page.captureScreenshot"));
  assert.ok(!methods.includes("Accessibility.getFullAXTree"));

  await rejects(controller.request(SESSION_A, "browser_navigate_and_extract", {
    taskId, tabId, url: "file:///etc/passwd",
  }), "invalid_url");
  await rejects(controller.request(SESSION_A, "browser_navigate_and_extract", {
    taskId, tabId, url: "https://news.example/feed", settleMs: 99_999,
  }), "invalid_params");
});

test("browser_form_fill attaches local files to file inputs via DOM.setFileInputFiles", async () => {
  const fx = fakeChrome();
  const originalSend = fx.chrome.debugger.sendCommand;
  fx.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("pageFillField")) {
      fx.sent.push({ tabId: target.tabId, method, params });
      return {
        result: {
          value: {
            ok: true,
            needsFileInput: true,
            fileToken: "devin-file-abc123",
            filePath: "/tmp/chart.png",
            tag: "INPUT",
            type: "file",
            name: "media",
          },
        },
      };
    }
    if (method === "Runtime.evaluate" && params.expression.includes("pageClearFileTarget")) {
      fx.sent.push({ tabId: target.tabId, method, params });
      return { result: { value: undefined } };
    }
    if (method === "DOM.getDocument") {
      fx.sent.push({ tabId: target.tabId, method, params });
      return { root: { nodeId: 1 } };
    }
    if (method === "DOM.querySelector") {
      fx.sent.push({ tabId: target.tabId, method, params });
      return { nodeId: 42 };
    }
    if (method === "DOM.setFileInputFiles") {
      fx.sent.push({ tabId: target.tabId, method, params });
      return {};
    }
    return originalSend(target, method, params);
  };
  const controller = new BrowserController(fx.chrome, { sleep: async () => {} });
  const { taskId, tabId } = await activeTask(controller);
  fx.sent.length = 0;

  const result = await controller.request(SESSION_A, "browser_form_fill", {
    taskId,
    tabId,
    observe: false,
    minDelayMs: 0,
    maxDelayMs: 0,
    fields: [{ selector: 'input[type="file"]', value: "/tmp/chart.png" }],
  });
  assert.deepEqual(result.filled, [{ target: 'input[type="file"]', tag: "INPUT", type: "file", name: "media" }]);
  const queryCall = fx.sent.find((c) => c.method === "DOM.querySelector");
  assert.deepEqual(queryCall?.params, { nodeId: 1, selector: '[data-devin-file-target="devin-file-abc123"]' });
  const setFilesCall = fx.sent.find((c) => c.method === "DOM.setFileInputFiles");
  assert.deepEqual(setFilesCall?.params, { nodeId: 42, files: ["/tmp/chart.png"] });
  assert.ok(fx.sent.some((c) => c.method === "Runtime.evaluate" && c.params.expression.includes("pageClearFileTarget")));
});

test("pageFillField marks file inputs for CDP upload and rejects relative paths", () => {
  const attrs = { name: "media" };
  const fileInput = {
    tagName: "INPUT",
    type: "file",
    focus() {},
    scrollIntoView() {},
    getAttribute(attr) { return attrs[attr] ?? null; },
    setAttribute(attr, val) { attrs[attr] = val; },
  };
  const prevDocument = globalThis.document;
  globalThis.document = {
    querySelector(sel) { return sel === 'input[type="file"]' ? fileInput : null; },
  };
  try {
    const ok = pageFillField({ selector: 'input[type="file"]', value: "/tmp/chart.png" });
    assert.equal(ok.ok, true);
    assert.equal(ok.needsFileInput, true);
    assert.equal(ok.filePath, "/tmp/chart.png");
    assert.equal(ok.type, "file");
    assert.equal(attrs["data-devin-file-target"], ok.fileToken);

    const bad = pageFillField({ selector: 'input[type="file"]', value: "relative/chart.png" });
    assert.deepEqual(bad, { ok: false, error: "invalid_file_path", target: 'input[type="file"]' });
  } finally {
    globalThis.document = prevDocument;
  }
});
