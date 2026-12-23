import { BrowserController, BrowserTaskError } from "./controller.mjs";

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;
const RECONNECT_ALARM = "devin-browser-reconnect";
const RECONNECT_ALARM_MINUTES = 0.5;
const STABLE_CONNECTION_MS = 5_000;
const RELOAD_REPLY_FLUSH_MS = 50;
const RELOAD_GRACE_MS = 150;

export function registerBackground(
  chromeApi,
  controller = new BrowserController(chromeApi),
  {
    autoConnectDefault = true,
    reconnectBaseMs = RECONNECT_BASE_MS,
    reconnectMaxMs = RECONNECT_MAX_MS,
    stableConnectionMs = STABLE_CONNECTION_MS,
    reloadReplyFlushMs = RELOAD_REPLY_FLUSH_MS,
    reloadGraceMs = RELOAD_GRACE_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {},
) {
  let port = null;
  let lastError = null;
  let autoConnect = autoConnectDefault;
  let autoConnectOverridden = false;
  let reloading = false;
  let reconnectTimer = null;
  let stableTimer = null;
  let reconnectDelayMs = reconnectBaseMs;

  const settingsReady = chromeApi.storage.local.get(["autoApprove", "autoConnect"]).then(
    (s) => {
      controller.setAutoApprove(s?.autoApprove === true);
      if (!autoConnectOverridden && typeof s?.autoConnect === "boolean") {
        autoConnect = s.autoConnect;
      }
    },
    () => {},
  );

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeoutFn(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      chromeApi.alarms?.clear?.(RECONNECT_ALARM);
    } catch {
    }
  }

  function clearStableTimer() {
    if (stableTimer !== null) {
      clearTimeoutFn(stableTimer);
      stableTimer = null;
    }
  }

  function scheduleReconnect() {
    if (!autoConnect || reloading || port || reconnectTimer !== null) {
      return;
    }
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, reconnectMaxMs);
    try {
      chromeApi.alarms?.create?.(RECONNECT_ALARM, {
        delayInMinutes: Math.max(RECONNECT_ALARM_MINUTES, delay / 60_000),
      });
    } catch {
    }
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      if (autoConnect && !reloading && !port && !connect()) {
        scheduleReconnect();
      }
    }, delay);
    reconnectTimer?.unref?.();
  }

  function ensureConnected() {
    if (!autoConnect || reloading || port) {
      return;
    }
    if (!connect()) {
      scheduleReconnect();
    }
  }

  function updateBadge() {
    const tasks = controller.listTasks();
    const pending = tasks.filter((task) => task.status === "pending").length;
    const active = tasks.some((task) => task.status === "active" || task.status === "starting");
    chromeApi.action.setBadgeBackgroundColor({ color: pending ? "#d97706" : "#2563eb" });
    chromeApi.action.setBadgeText({ text: pending ? String(pending) : (active ? "●" : "") });
  }

  function dropPort(target) {
    if (target !== port) {
      try {
        target?.disconnect();
      } catch {
      }
      return;
    }
    port = null;
    clearStableTimer();
    try {
      target?.disconnect();
    } catch {
    }
    controller.stopAll().finally(updateBadge);
  }

  function post(target, message) {
    if (target !== port) {
      return;
    }
    try {
      target.postMessage(message);
    } catch {
      dropPort(target);
    }
  }

  function onNativeMessage(target, message) {
    if (!message || typeof message !== "object" || target !== port) {
      return;
    }
    reconnectDelayMs = reconnectBaseMs;
    if (message.method === "session_end" && typeof message.sessionId === "string") {
      settingsReady.then(() => controller.endSession(message.sessionId)).finally(updateBadge);
      return;
    }
    if (typeof message.id !== "string" || typeof message.method !== "string") {
      return;
    }
    if (message.method === "extension_reload") {
      reloading = true;
      clearReconnectTimer();
      post(target, { id: message.id, result: { reloading: true } });
      const flushTimer = setTimeoutFn(() => {
        dropPort(target);
        const graceTimer = setTimeoutFn(() => {
          chromeApi.runtime.reload?.();
        }, reloadGraceMs);
        graceTimer?.unref?.();
      }, reloadReplyFlushMs);
      flushTimer?.unref?.();
      return;
    }
    settingsReady
      .then(() => controller.request(message.sessionId, message.method, message.params ?? {}))
      .then(
        (result) => post(target, { id: message.id, result }),
        (error) => post(target, {
          id: message.id,
          error: { code: error.code || "error", message: error.message || String(error) },
        }),
      )
      .finally(updateBadge);
  }

  function onNativeDisconnect(target) {
    const error = chromeApi.runtime.lastError?.message;
    if (target !== port) {
      return;
    }
    lastError = error || "The native host disconnected.";
    port = null;
    clearStableTimer();
    controller.stopAll().finally(updateBadge);
    if (autoConnect && !reloading) {
      scheduleReconnect();
    }
  }

  function connect() {
    if (port) {
      return true;
    }
    clearReconnectTimer();
    lastError = null;
    let opened;
    try {
      opened = chromeApi.runtime.connectNative("ai.devin.browser");
    } catch (error) {
      lastError = error.message;
      return false;
    }
    port = opened;
    clearStableTimer();
    stableTimer = setTimeoutFn(() => {
      stableTimer = null;
      if (port === opened) {
        reconnectDelayMs = reconnectBaseMs;
      }
    }, stableConnectionMs);
    stableTimer?.unref?.();
    opened.onMessage.addListener((message) => onNativeMessage(opened, message));
    opened.onDisconnect.addListener(() => onNativeDisconnect(opened));
    return true;
  }

  function disconnect() {
    clearReconnectTimer();
    clearStableTimer();
    const current = port;
    port = null;
    controller.stopAll().finally(updateBadge);
    try {
      current?.disconnect();
    } catch {
    }
  }

  function isPopupSender(sender) {
    return sender.id === chromeApi.runtime.id
      && sender.url === chromeApi.runtime.getURL("popup.html")
      && !sender.tab;
  }

  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string" || !isPopupSender(sender)) {
      return false;
    }
    const respond = (work) => {
      Promise.resolve(work).then(
        (result) => sendResponse({ ok: true, result: result ?? null }),
        (error) => sendResponse({
          ok: false,
          error: { code: error.code || "error", message: error.message || String(error) },
        }),
      );
      return true;
    };
    const requirePort = () => {
      if (!port) {
        throw new BrowserTaskError("browser_unavailable", "Press Connect first; the native host is not connected.");
      }
    };
    switch (message.type) {
      case "connect":
        return respond((async () => {
          autoConnect = true;
          autoConnectOverridden = true;
          reconnectDelayMs = reconnectBaseMs;
          clearReconnectTimer();
          await chromeApi.storage.local.set({ autoConnect: true }).catch(() => {});
          return { connected: connect(), lastError };
        })());
      case "disconnect":
        return respond((async () => {
          autoConnect = false;
          autoConnectOverridden = true;
          clearReconnectTimer();
          await chromeApi.storage.local.set({ autoConnect: false }).catch(() => {});
          disconnect();
          return { connected: false };
        })());
      case "approve":
        return respond((async () => {
          requirePort();
          const summary = await controller.approve(message.taskId);
          updateBadge();
          return summary;
        })());
      case "deny":
      case "stop":
        return respond((async () => {
          requirePort();
          const summary = await controller.stop(message.taskId);
          updateBadge();
          return summary;
        })());
      case "set_auto_approve":
        return respond((async () => {
          if (typeof message.enabled !== "boolean") {
            throw new BrowserTaskError("invalid_params", "enabled must be a boolean.");
          }
          await chromeApi.storage.local.set({ autoApprove: message.enabled });
          controller.setAutoApprove(message.enabled);
          return { autoApprove: message.enabled };
        })());
      case "status":
        return respond(settingsReady.then(() => ({
          connected: Boolean(port),
          lastError,
          tasks: controller.listTasks(),
          autoApprove: controller.autoApprove,
          autoConnect,
        })));
      default:
        return respond(Promise.reject(
          new BrowserTaskError("unknown_message", `Unknown popup message "${message.type}".`),
        ));
    }
  });

  chromeApi.runtime.onStartup?.addListener(() => {
    void settingsReady.then(ensureConnected);
  });
  chromeApi.runtime.onInstalled?.addListener(() => {
    void settingsReady.then(ensureConnected);
  });
  chromeApi.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm?.name === RECONNECT_ALARM) {
      void settingsReady.then(ensureConnected);
    }
  });

  updateBadge();
  void settingsReady.then(ensureConnected);
  return { controller, connect, disconnect };
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  registerBackground(chrome);
}
