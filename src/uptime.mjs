// Uptime hardening for the always-on Mac mini: keep the machine unlocked and
// awake, and restart the helper app when it wedges. Everything here is
// idempotent and best-effort — the MCP server must keep serving even when a
// step fails (e.g. no passwordless sudo for pmset).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { HelperClient } from "./helper-client.mjs";

const execFileAsync = promisify(execFile);
const defaultRepoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const KEEPAWAKE_LABEL = "ai.devin.computer-use-keepawake";
export const MCP_WATCHDOG_LABEL = "ai.devin.computer-use-watchdog";
export const REENFORCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const WATCHDOG_INTERVAL_MS = 60 * 1000;
export const WATCHDOG_FAILURES_BEFORE_RESTART = 3;
export const WATCHDOG_RESTART_COOLDOWN_MS = 10 * 60 * 1000;

// caffeinate assertions: -d display awake, -i no idle sleep, -m disk awake,
// -s system awake on AC. Runs as a LaunchAgent so it survives MCP restarts.
export function keepAwakePlist({ label = KEEPAWAKE_LABEL } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-dims</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
`;
}

// Never require a password after screensaver/display-off, and never start the
// screensaver. Without these the machine locks itself on inactivity and every
// computer-use action fails until someone physically unlocks it.
export async function enforceNeverLock({
  exec = execFileAsync,
  platform = os.platform(),
  log = () => {},
} = {}) {
  if (platform !== "darwin") {
    return [];
  }
  const applied = [];
  const steps = [
    ["defaults", ["write", "com.apple.screensaver", "askForPassword", "-bool", "false"]],
    ["defaults", ["write", "com.apple.screensaver", "askForPasswordDelay", "-int", "0"]],
    ["defaults", ["-currentHost", "write", "com.apple.screensaver", "idleTime", "-int", "0"]],
    // Persist across caffeinate/LaunchAgent outages; skipped without
    // passwordless sudo. autorestart reboots after power failure.
    ["sudo", ["-n", "pmset", "-a", "sleep", "0", "displaysleep", "0", "autorestart", "1"]],
  ];
  for (const [cmd, args] of steps) {
    try {
      await exec(cmd, args, { timeout: 15_000 });
      applied.push([cmd, ...args].join(" "));
    } catch (error) {
      log(`uptime: skipped \`${[cmd, ...args].join(" ")}\`: ${error.message}`);
    }
  }
  if (applied.length) {
    log(`uptime: enforced never-lock settings (${applied.length}/${steps.length} steps)`);
  }
  return applied;
}

// Install and load the caffeinate LaunchAgent, rewriting and reloading it when
// the on-disk plist drifts from what we expect.
export async function ensureKeepAwakeAgent({
  home = os.homedir(),
  uid = typeof process.getuid === "function" ? process.getuid() : 0,
  exec = execFileAsync,
  fsImpl = fs,
  platform = os.platform(),
  log = () => {},
} = {}) {
  if (platform !== "darwin") {
    return "skipped";
  }
  const plistPath = path.join(home, "Library", "LaunchAgents", `${KEEPAWAKE_LABEL}.plist`);
  const desired = keepAwakePlist();
  const domain = `gui/${uid}`;
  const service = `${domain}/${KEEPAWAKE_LABEL}`;

  let existing = null;
  try {
    existing = fsImpl.readFileSync(plistPath, "utf8");
  } catch {
    // not installed yet
  }

  if (existing !== desired) {
    fsImpl.mkdirSync(path.dirname(plistPath), { recursive: true });
    fsImpl.writeFileSync(plistPath, desired);
    try {
      await exec("launchctl", ["bootout", service], { timeout: 15_000 });
    } catch {
      // not loaded yet
    }
    await exec("launchctl", ["bootstrap", domain, plistPath], { timeout: 15_000 });
    log(`uptime: installed and loaded ${KEEPAWAKE_LABEL}`);
    return "reinstalled";
  }

  try {
    await exec("launchctl", ["print", service], { timeout: 15_000 });
    return "loaded";
  } catch {
    await exec("launchctl", ["bootstrap", domain, plistPath], { timeout: 15_000 });
    log(`uptime: reloaded ${KEEPAWAKE_LABEL}`);
    return "reloaded";
  }
}

// External launchd watchdog that polls http://127.0.0.1:18801/healthz and
// kickstarts ai.devin.computer-use-mcp if it stops responding for ~60s.
export function mcpWatchdogPlist({
  home = os.homedir(),
  repoDir = defaultRepoDir,
  label = MCP_WATCHDOG_LABEL,
} = {}) {
  const scriptPath = path.join(repoDir, "scripts", "mcp-watchdog.sh");
  const logsDir = path.join(home, "Library", "Logs", "devin-computer-use");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${scriptPath}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${path.join(logsDir, `${label}.out.log`)}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logsDir, `${label}.err.log`)}</string>
</dict>
</plist>
`;
}

// Install and load the MCP HTTP server watchdog LaunchAgent, rewriting and
// reloading it whenever the on-disk plist drifts.
export async function ensureMcpWatchdogAgent({
  home = os.homedir(),
  repoDir = defaultRepoDir,
  uid = typeof process.getuid === "function" ? process.getuid() : 0,
  exec = execFileAsync,
  fsImpl = fs,
  platform = os.platform(),
  log = () => {},
} = {}) {
  if (platform !== "darwin") {
    return "skipped";
  }
  const plistPath = path.join(home, "Library", "LaunchAgents", `${MCP_WATCHDOG_LABEL}.plist`);
  const logsDir = path.join(home, "Library", "Logs", "devin-computer-use");
  const desired = mcpWatchdogPlist({ home, repoDir });
  const domain = `gui/${uid}`;
  const service = `${domain}/${MCP_WATCHDOG_LABEL}`;

  let existing = null;
  try {
    existing = fsImpl.readFileSync(plistPath, "utf8");
  } catch {
    // not installed yet
  }

  if (existing !== desired) {
    fsImpl.mkdirSync(path.dirname(plistPath), { recursive: true });
    fsImpl.mkdirSync(logsDir, { recursive: true });
    fsImpl.writeFileSync(plistPath, desired);
    try {
      await exec("launchctl", ["bootout", service], { timeout: 15_000 });
    } catch {
      // not loaded yet
    }
    await exec("launchctl", ["bootstrap", domain, plistPath], { timeout: 15_000 });
    log(`uptime: installed and loaded ${MCP_WATCHDOG_LABEL}`);
    return "reinstalled";
  }

  try {
    await exec("launchctl", ["print", service], { timeout: 15_000 });
    return "loaded";
  } catch {
    fsImpl.mkdirSync(logsDir, { recursive: true });
    await exec("launchctl", ["bootstrap", domain, plistPath], { timeout: 15_000 });
    log(`uptime: reloaded ${MCP_WATCHDOG_LABEL}`);
    return "reloaded";
  }
}

// The helper serves each socket connection on its own thread but handles
// requests serially per connection, and an app-approval prompt blocks that
// connection until a human answers. Probing on the MCP server's shared
// connection would then time out behind the prompt and the watchdog would
// kill the helper mid-approval — so the ping uses its own persistent
// connection (launch: false; the watchdog owns relaunching). It is never
// closed mid-request: the helper doesn't set SO_NOSIGPIPE, so a late reply
// sent to a closed probe socket would SIGPIPE-kill the helper process.
// Timed-out requests stay queued on the probe connection; three in a row is
// still exactly the wedged-helper signal the watchdog acts on.
export function createProbePing({ socketPath, timeoutMs = 10_000, ClientClass = HelperClient } = {}) {
  const probe = new ClientClass({ socketPath, launch: false });
  return () => probe.request("list_apps", {}, { timeout: timeoutMs });
}

// Ping the helper on an interval; after enough consecutive failures, restart
// the helper app (same path as POST /restart-helper), at most once per
// cooldown window. `tick` is exported for tests; `start` wires the timer.
export function createHelperWatchdog({
  ping,
  restart,
  failuresBeforeRestart = WATCHDOG_FAILURES_BEFORE_RESTART,
  cooldownMs = WATCHDOG_RESTART_COOLDOWN_MS,
  now = Date.now,
  log = () => {},
}) {
  let consecutiveFailures = 0;
  let lastRestartAt = 0;

  const tick = async () => {
    try {
      await ping();
      consecutiveFailures = 0;
      return "ok";
    } catch (error) {
      consecutiveFailures += 1;
      log(`uptime: helper ping failed (${consecutiveFailures}/${failuresBeforeRestart}): ${error.message}`);
      if (consecutiveFailures < failuresBeforeRestart) {
        return "degraded";
      }
      const at = now();
      if (lastRestartAt && at - lastRestartAt < cooldownMs) {
        return "cooldown";
      }
      lastRestartAt = at;
      try {
        await restart();
        log("uptime: restarted unresponsive helper");
        consecutiveFailures = 0;
        return "restarted";
      } catch (restartError) {
        log(`uptime: helper restart failed: ${restartError.message}`);
        return "restart-failed";
      }
    }
  };

  const start = ({ intervalMs = WATCHDOG_INTERVAL_MS } = {}) => {
    const timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  };

  return { tick, start };
}

// Entry point called once by the HTTP server at startup. No-op off macOS.
export async function startUptimeHardening({
  client,
  restartHelper,
  exec = execFileAsync,
  home = os.homedir(),
  platform = os.platform(),
  log = console.log,
  reenforceIntervalMs = REENFORCE_INTERVAL_MS,
  watchdogIntervalMs = WATCHDOG_INTERVAL_MS,
} = {}) {
  if (platform !== "darwin") {
    return { stop: () => {} };
  }

  const runOnce = async () => {
    try {
      log("uptime: enforcing never-lock settings");
      await enforceNeverLock({ exec, platform, log });
      log("uptime: ensuring keep-awake agent");
      await ensureKeepAwakeAgent({ exec, home, platform, log });
      log("uptime: ensuring MCP watchdog agent");
      await ensureMcpWatchdogAgent({ exec, home, platform, log });
      log("uptime: enforcement pass complete");
    } catch (error) {
      log(`uptime: enforcement error: ${error.message}`);
    }
  };
  await runOnce();
  const reenforce = setInterval(() => {
    void runOnce();
  }, reenforceIntervalMs);
  reenforce.unref?.();

  const watchdog = createHelperWatchdog({
    ping: createProbePing({ socketPath: client.socketPath }),
    restart: restartHelper,
    log,
  });
  const stopWatchdog = watchdog.start({ intervalMs: watchdogIntervalMs });

  return {
    stop: () => {
      clearInterval(reenforce);
      stopWatchdog();
    },
  };
}
