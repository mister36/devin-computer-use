import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createHelperWatchdog,
  createProbePing,
  enforceNeverLock,
  ensureKeepAwakeAgent,
  ensureMcpWatchdogAgent,
  KEEPAWAKE_LABEL,
  keepAwakePlist,
  MCP_WATCHDOG_LABEL,
  mcpWatchdogPlist,
} from "../src/uptime.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const noop = () => {};

test("probe ping reuses one dedicated no-launch connection it never closes", async () => {
  const instances = [];
  class FakeClient {
    constructor(opts) {
      instances.push({ opts, calls: [], closed: false });
      this.me = instances.at(-1);
    }
    async request(method, params, opts) {
      this.me.calls.push([method, opts]);
    }
    close() {
      this.me.closed = true;
    }
  }
  const ping = createProbePing({ socketPath: "/tmp/probe.sock", ClientClass: FakeClient });
  await ping();
  await ping();
  assert.equal(instances.length, 1);
  assert.equal(instances[0].opts.launch, false);
  assert.equal(instances[0].opts.socketPath, "/tmp/probe.sock");
  assert.deepEqual(instances[0].calls, [["list_apps", { timeout: 10_000 }], ["list_apps", { timeout: 10_000 }]]);
  // Closing mid-request would let a late helper reply SIGPIPE-kill the helper.
  assert.equal(instances[0].closed, false);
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

const watchdogPlistPath = (home) => path.join(home, "Library", "LaunchAgents", `${MCP_WATCHDOG_LABEL}.plist`);

test("mcpWatchdogPlist runs scripts/mcp-watchdog.sh under KeepAlive", () => {
  const xml = mcpWatchdogPlist({ home: "/Users/test", repoDir: "/Users/test/repos/devin-computer-use" });
  assert.match(xml, new RegExp(`<string>${MCP_WATCHDOG_LABEL}</string>`));
  assert.match(xml, /<string>\/bin\/bash<\/string>/);
  assert.match(xml, /<string>\/Users\/test\/repos\/devin-computer-use\/scripts\/mcp-watchdog\.sh<\/string>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /ai\.devin\.computer-use-watchdog\.out\.log/);
});

test("ensureMcpWatchdogAgent installs the plist, creates logs dir, and bootstraps when missing", async (t) => {
  const home = tempHome(t);
  const repoDir = path.join(home, "repos", "devin-computer-use");
  const calls = [];
  const status = await ensureMcpWatchdogAgent({
    home,
    repoDir,
    uid: 501,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.equal(status, "reinstalled");
  assert.equal(fs.readFileSync(watchdogPlistPath(home), "utf8"), mcpWatchdogPlist({ home, repoDir }));
  assert.equal(fs.existsSync(path.join(home, "Library", "Logs", "devin-computer-use")), true);
  assert.deepEqual(calls.at(-1), ["launchctl", "bootstrap", "gui/501", watchdogPlistPath(home)]);
});

test("ensureMcpWatchdogAgent leaves an installed+loaded agent alone", async (t) => {
  const home = tempHome(t);
  const repoDir = path.join(home, "repos", "devin-computer-use");
  fs.mkdirSync(path.dirname(watchdogPlistPath(home)), { recursive: true });
  fs.writeFileSync(watchdogPlistPath(home), mcpWatchdogPlist({ home, repoDir }));
  const calls = [];
  const status = await ensureMcpWatchdogAgent({
    home,
    repoDir,
    uid: 501,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: "" };
    },
    platform: "darwin",
    log: noop,
  });
  assert.equal(status, "loaded");
  assert.deepEqual(calls, [["launchctl", "print", `gui/501/${MCP_WATCHDOG_LABEL}`]]);
});

test("ensureMcpWatchdogAgent reloads when not loaded and is a no-op off macOS", async (t) => {
  const home = tempHome(t);
  const repoDir = path.join(home, "repos", "devin-computer-use");
  fs.mkdirSync(path.dirname(watchdogPlistPath(home)), { recursive: true });
  fs.writeFileSync(watchdogPlistPath(home), mcpWatchdogPlist({ home, repoDir }));
  const calls = [];
  const status = await ensureMcpWatchdogAgent({
    home,
    repoDir,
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
  assert.deepEqual(calls.at(-1), ["launchctl", "bootstrap", "gui/501", watchdogPlistPath(home)]);

  const linuxStatus = await ensureMcpWatchdogAgent({
    exec: async () => {
      throw new Error("must not run");
    },
    platform: "linux",
    log: noop,
  });
  assert.equal(linuxStatus, "skipped");
});

function setupFakeWatchdogBins(t, { curlScript, launchctlScript }) {
  const dir = tempHome(t);
  const curlBin = path.join(dir, "fake-curl");
  const launchctlBin = path.join(dir, "fake-launchctl");
  const logFile = path.join(dir, "launchctl.log");
  fs.writeFileSync(curlBin, `#!/bin/bash\n${curlScript}\n`, { mode: 0o755 });
  fs.writeFileSync(launchctlBin, `#!/bin/bash\necho "$*" >> "${logFile}"\n${launchctlScript}\n`, { mode: 0o755 });
  return { dir, curlBin, launchctlBin, logFile };
}

test("mcp-watchdog.sh kickstarts after threshold consecutive failures and honors cooldown", (t) => {
  const { dir, curlBin, launchctlBin, logFile } = setupFakeWatchdogBins(t, {
    curlScript: "exit 7",
    launchctlScript: "exit 0",
  });
  const out = execFileSync("/bin/bash", [path.join(repoRoot, "scripts", "mcp-watchdog.sh")], {
    env: {
      ...process.env,
      HOME: dir,
      WATCHDOG_CURL_BIN: curlBin,
      WATCHDOG_LAUNCHCTL_BIN: launchctlBin,
      WATCHDOG_UID: "501",
      WATCHDOG_INTERVAL_SECS: "0",
      WATCHDOG_FAILURE_THRESHOLD: "4",
      WATCHDOG_COOLDOWN_SECS: "120",
      WATCHDOG_MAX_TICKS: "8",
    },
    encoding: "utf8",
  });
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.deepEqual(calls, ["kickstart -k gui/501/ai.devin.computer-use-mcp"]);
  assert.match(out, /kickstarted gui\/501\/ai\.devin\.computer-use-mcp/);
  assert.match(out, /skipping kickstart \(in 120s cooldown\)/);
});

test("mcp-watchdog.sh resets failure count on recovery without kickstarting", (t) => {
  const dir = tempHome(t);
  const counterFile = path.join(dir, "count");
  const { curlBin, launchctlBin, logFile } = setupFakeWatchdogBins(t, {
    curlScript: `n=$(cat "${counterFile}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counterFile}"; [ "$n" -eq 3 ] && exit 0 || exit 7`,
    launchctlScript: "exit 0",
  });
  const out = execFileSync("/bin/bash", [path.join(repoRoot, "scripts", "mcp-watchdog.sh")], {
    env: {
      ...process.env,
      HOME: dir,
      WATCHDOG_CURL_BIN: curlBin,
      WATCHDOG_LAUNCHCTL_BIN: launchctlBin,
      WATCHDOG_UID: "501",
      WATCHDOG_INTERVAL_SECS: "0",
      WATCHDOG_FAILURE_THRESHOLD: "4",
      WATCHDOG_MAX_TICKS: "5",
    },
    encoding: "utf8",
  });
  assert.equal(fs.existsSync(logFile), false);
  assert.match(out, /healthz recovered after 2 failure\(s\)/);
});

test("mcp-watchdog.sh falls back to bootstrap when kickstart fails and plist exists", (t) => {
  const { dir, curlBin, launchctlBin, logFile } = setupFakeWatchdogBins(t, {
    curlScript: "exit 7",
    launchctlScript: '[ "$1" = "kickstart" ] && exit 113 || exit 0',
  });
  const plist = path.join(dir, "Library", "LaunchAgents", "ai.devin.computer-use-mcp.plist");
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, "<plist/>");
  const out = execFileSync("/bin/bash", [path.join(repoRoot, "scripts", "mcp-watchdog.sh")], {
    env: {
      ...process.env,
      HOME: dir,
      WATCHDOG_CURL_BIN: curlBin,
      WATCHDOG_LAUNCHCTL_BIN: launchctlBin,
      WATCHDOG_UID: "501",
      WATCHDOG_INTERVAL_SECS: "0",
      WATCHDOG_FAILURE_THRESHOLD: "2",
      WATCHDOG_MAX_TICKS: "2",
    },
    encoding: "utf8",
  });
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.deepEqual(calls, [
    "kickstart -k gui/501/ai.devin.computer-use-mcp",
    `bootstrap gui/501 ${plist}`,
  ]);
  assert.match(out, /bootstrapped gui\/501\/ai\.devin\.computer-use-mcp/);
});

test("mcp-watchdog.sh loads MCP_HOST and MCP_PORT from env file", (t) => {
  const dir = tempHome(t);
  const envDir = path.join(dir, ".config", "devin-computer-use");
  fs.mkdirSync(envDir, { recursive: true });
  fs.writeFileSync(path.join(envDir, "env"), "MCP_HOST=127.0.0.2\nMCP_PORT=19999\n");
  const curlLog = path.join(dir, "curl.log");
  const { curlBin, launchctlBin } = setupFakeWatchdogBins(t, {
    curlScript: `echo "$*" >> "${curlLog}"\nexit 0`,
    launchctlScript: "exit 0",
  });
  execFileSync("/bin/bash", [path.join(repoRoot, "scripts", "mcp-watchdog.sh")], {
    env: {
      ...process.env,
      HOME: dir,
      WATCHDOG_CURL_BIN: curlBin,
      WATCHDOG_LAUNCHCTL_BIN: launchctlBin,
      WATCHDOG_UID: "501",
      WATCHDOG_INTERVAL_SECS: "0",
      WATCHDOG_MAX_TICKS: "1",
    },
    encoding: "utf8",
  });
  assert.match(fs.readFileSync(curlLog, "utf8"), /http:\/\/127\.0\.0\.2:19999\/healthz/);
});

test("mcp-watchdog.sh brackets IPv6 MCP_HOST and tolerates unset vars in env file", (t) => {
  const dir = tempHome(t);
  const envDir = path.join(dir, ".config", "devin-computer-use");
  fs.mkdirSync(envDir, { recursive: true });
  fs.writeFileSync(
    path.join(envDir, "env"),
    'EXTRA_VAR="$UNSET_WATCHDOG_TEST_VAR"\nMCP_HOST=::1\nMCP_PORT=19998\n',
  );
  const curlLog = path.join(dir, "curl.log");
  const { curlBin, launchctlBin } = setupFakeWatchdogBins(t, {
    curlScript: `echo "$*" >> "${curlLog}"\nexit 0`,
    launchctlScript: "exit 0",
  });
  execFileSync("/bin/bash", [path.join(repoRoot, "scripts", "mcp-watchdog.sh")], {
    env: {
      ...process.env,
      HOME: dir,
      WATCHDOG_CURL_BIN: curlBin,
      WATCHDOG_LAUNCHCTL_BIN: launchctlBin,
      WATCHDOG_UID: "501",
      WATCHDOG_INTERVAL_SECS: "0",
      WATCHDOG_MAX_TICKS: "1",
    },
    encoding: "utf8",
  });
  assert.match(fs.readFileSync(curlLog, "utf8"), /http:\/\/\[::1\]:19998\/healthz/);
});
