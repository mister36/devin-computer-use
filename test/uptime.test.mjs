import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createHelperWatchdog,
  createProbePing,
  enforceNeverLock,
  ensureKeepAwakeAgent,
  KEEPAWAKE_LABEL,
  keepAwakePlist,
} from "../src/uptime.mjs";

const noop = () => {};

test("probe ping uses its own no-launch connection and always closes it", async () => {
  const instances = [];
  class FakeClient {
    constructor(opts) {
      instances.push({ opts, closed: false, calls: [], fail: false });
      this.me = instances.at(-1);
    }
    async request(method, params, opts) {
      this.me.calls.push([method, opts]);
      if (this.me.fail) throw new Error("timeout");
    }
    close() {
      this.me.closed = true;
    }
  }
  const ping = createProbePing({ socketPath: "/tmp/probe.sock", ClientClass: FakeClient });
  await ping();
  assert.equal(instances.length, 1);
  assert.equal(instances[0].opts.launch, false);
  assert.equal(instances[0].opts.socketPath, "/tmp/probe.sock");
  assert.deepEqual(instances[0].calls, [["list_apps", { timeout: 10_000 }]]);
  assert.equal(instances[0].closed, true);
  // Even a failed ping must not leak the probe connection.
  class FailingClient {
    constructor(opts) {
      instances.push({ opts, closed: false, calls: [] });
      this.me = instances.at(-1);
    }
    async request() {
      throw new Error("timeout");
    }
    close() {
      this.me.closed = true;
    }
  }
  const ping2 = createProbePing({ socketPath: "/tmp/probe.sock", ClientClass: FailingClient });
  await assert.rejects(ping2);
  assert.equal(instances[1].closed, true);
});

test("keepAwakePlist runs caffeinate -dims under KeepAlive", () => {
  const xml = keepAwakePlist();
  assert.match(xml, /<string>\/usr\/bin\/caffeinate<\/string>/);
  assert.match(xml, /<string>-dims<\/string>/);
  assert.match(xml, new RegExp(`<string>${KEEPAWAKE_LABEL}</string>`));
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
});

test("enforceNeverLock writes never-lock prefs and attempts pmset", async () => {
  const calls = [];
  const applied = await enforceNeverLock({
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.deepEqual(calls[0], ["defaults", "write", "com.apple.screensaver", "askForPassword", "-bool", "false"]);
  assert.deepEqual(calls[1], ["defaults", "write", "com.apple.screensaver", "askForPasswordDelay", "-int", "0"]);
  assert.deepEqual(calls[2], ["defaults", "-currentHost", "write", "com.apple.screensaver", "idleTime", "-int", "0"]);
  assert.deepEqual(calls[3], ["sudo", "-n", "pmset", "-a", "sleep", "0", "displaysleep", "0", "autorestart", "1"]);
  assert.equal(applied.length, 4);
});

test("enforceNeverLock swallows per-step failures", async () => {
  const applied = await enforceNeverLock({
    exec: async (cmd) => {
      if (cmd === "sudo") throw new Error("sudo: a password is required");
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.equal(applied.length, 3);
});

test("enforceNeverLock is a no-op off macOS", async () => {
  const applied = await enforceNeverLock({
    exec: async () => {
      throw new Error("must not run");
    },
    platform: "linux",
    log: noop,
  });
  assert.deepEqual(applied, []);
});

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dcu-uptime-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const plistPath = (home) => path.join(home, "Library", "LaunchAgents", `${KEEPAWAKE_LABEL}.plist`);

test("ensureKeepAwakeAgent installs the plist and bootstraps it when missing", async (t) => {
  const home = tempHome(t);
  const calls = [];
  const status = await ensureKeepAwakeAgent({
    home,
    uid: 501,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.equal(status, "reinstalled");
  assert.equal(fs.readFileSync(plistPath(home), "utf8"), keepAwakePlist());
  assert.deepEqual(calls.at(-1), ["launchctl", "bootstrap", "gui/501", plistPath(home)]);
});

test("ensureKeepAwakeAgent leaves an installed+loaded agent alone", async (t) => {
  const home = tempHome(t);
  fs.mkdirSync(path.dirname(plistPath(home)), { recursive: true });
  fs.writeFileSync(plistPath(home), keepAwakePlist());
  const calls = [];
  const status = await ensureKeepAwakeAgent({
    home,
    uid: 501,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.equal(status, "loaded");
  assert.deepEqual(calls, [["launchctl", "print", `gui/501/${KEEPAWAKE_LABEL}`]]);
});

test("ensureKeepAwakeAgent bootstraps again when the agent is not loaded", async (t) => {
  const home = tempHome(t);
  fs.mkdirSync(path.dirname(plistPath(home)), { recursive: true });
  fs.writeFileSync(plistPath(home), keepAwakePlist());
  const calls = [];
  const status = await ensureKeepAwakeAgent({
    home,
    uid: 501,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "print") throw new Error("Could not find service");
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.equal(status, "reloaded");
  assert.deepEqual(calls.at(-1), ["launchctl", "bootstrap", "gui/501", plistPath(home)]);
});

test("ensureKeepAwakeAgent is a no-op off macOS", async () => {
  const status = await ensureKeepAwakeAgent({
    exec: async () => {
      throw new Error("must not run");
    },
    platform: "linux",
    log: noop,
  });
  assert.equal(status, "skipped");
});

test("watchdog restarts the helper after consecutive ping failures", async () => {
  let restarts = 0;
  let clock = 1_000_000;
  const watchdog = createHelperWatchdog({
    ping: async () => {
      throw new Error("timeout");
    },
    restart: async () => {
      restarts += 1;
    },
    failuresBeforeRestart: 2,
    cooldownMs: 1000,
    now: () => clock,
    log: noop,
  });
  assert.equal(await watchdog.tick(), "degraded");
  assert.equal(await watchdog.tick(), "restarted");
  assert.equal(restarts, 1);
  // Failures reset after a restart, so it takes two more to act again...
  assert.equal(await watchdog.tick(), "degraded");
  // ...and the restart is suppressed inside the cooldown window.
  assert.equal(await watchdog.tick(), "cooldown");
  assert.equal(restarts, 1);
  // Once the cooldown expires the helper is still wedged, so the very next
  // failure restarts it again immediately.
  clock += 1001;
  assert.equal(await watchdog.tick(), "restarted");
  assert.equal(restarts, 2);
});

test("watchdog resets the failure count on a successful ping", async () => {
  let restarts = 0;
  let fail = true;
  const watchdog = createHelperWatchdog({
    ping: async () => {
      if (fail) throw new Error("timeout");
    },
    restart: async () => {
      restarts += 1;
    },
    failuresBeforeRestart: 2,
    now: () => 0,
    log: noop,
  });
  assert.equal(await watchdog.tick(), "degraded");
  fail = false;
  assert.equal(await watchdog.tick(), "ok");
  fail = true;
  assert.equal(await watchdog.tick(), "degraded");
  assert.equal(restarts, 0);
});

test("watchdog survives a failing restart", async () => {
  const watchdog = createHelperWatchdog({
    ping: async () => {
      throw new Error("timeout");
    },
    restart: async () => {
      throw new Error("open failed");
    },
    failuresBeforeRestart: 1,
    now: () => 0,
    log: noop,
  });
  assert.equal(await watchdog.tick(), "restart-failed");
});
