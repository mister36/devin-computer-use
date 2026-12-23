import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  clearExtensionReloadPending,
  extensionReloadNeeded,
  hasPendingExtensionReload,
  installNeeded,
  markExtensionReloadPending,
  requestExtensionReload,
} from "../src/http-server.mjs";

function tempRepo(t, { lockfile = "{\"lockfileVersion\":3}", stamp = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcu-deploy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (lockfile !== null) {
    fs.writeFileSync(path.join(dir, "package-lock.json"), lockfile);
  }
  if (stamp !== null) {
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.writeFileSync(path.join(dir, "node_modules", ".dcu-install-stamp"), `${stamp}\n`);
  }
  return dir;
}

const hashOf = (content) => createHash("sha256").update(content).digest("hex");

test("installNeeded passes through `updated` when there is no lockfile", (t) => {
  const dir = tempRepo(t, { lockfile: null });
  assert.equal(installNeeded({ repoDir: dir, updated: true }), true);
  assert.equal(installNeeded({ repoDir: dir, updated: false }), false);
});

test("installNeeded installs on a fresh clone even when HEAD is unchanged", (t) => {
  const dir = tempRepo(t);
  assert.equal(installNeeded({ repoDir: dir, updated: false }), true);
});

test("installNeeded skips when the stamp matches the lockfile", (t) => {
  const dir = tempRepo(t, { stamp: hashOf("{\"lockfileVersion\":3}") });
  assert.equal(installNeeded({ repoDir: dir, updated: false }), false);
});

test("installNeeded reinstalls when the stamp is stale (failed previous npm ci)", (t) => {
  const dir = tempRepo(t, { stamp: hashOf("older-lockfile") });
  assert.equal(installNeeded({ repoDir: dir, updated: false }), true);
});

test("installNeeded installs when HEAD changed even with a matching stamp", (t) => {
  const dir = tempRepo(t, { stamp: hashOf("{\"lockfileVersion\":3}") });
  assert.equal(installNeeded({ repoDir: dir, updated: true }), true);
});

test("extensionReloadNeeded detects extension and browser-bridge file changes", () => {
  assert.equal(extensionReloadNeeded(["extension/controller.mjs"]), true);
  assert.equal(extensionReloadNeeded(["extension/background.mjs"]), true);
  assert.equal(extensionReloadNeeded(["src/browser-host.mjs"]), true);
  assert.equal(extensionReloadNeeded(["src/browser-protocol.mjs"]), true);
  assert.equal(extensionReloadNeeded(["src/tools.mjs", "README.md"]), false);
  assert.equal(extensionReloadNeeded([]), false);
  assert.equal(extensionReloadNeeded(null), false);
});

test("requestExtensionReload sends extension_reload and returns structured result", async () => {
  const calls = [];
  const okClient = {
    request: async (method, params, opts) => {
      calls.push({ method, params, opts });
      return { reloading: true };
    },
  };
  const ok = await requestExtensionReload(okClient, { timeoutMs: 1234 });
  assert.deepEqual(ok, { reloaded: true });
  assert.deepEqual(calls, [{ method: "extension_reload", params: {}, opts: { timeout: 1234 } }]);

  const failClient = {
    request: async () => {
      throw new Error("browser_unavailable");
    },
  };
  const fail = await requestExtensionReload(failClient);
  assert.deepEqual(fail, { reloaded: false, error: "browser_unavailable" });
});

test("pending extension reload marker persists across failed deploys and clears on success", (t) => {
  const dir = tempRepo(t);
  fs.mkdirSync(path.join(dir, ".git"));
  assert.equal(hasPendingExtensionReload(dir), false);
  markExtensionReloadPending(dir);
  assert.equal(hasPendingExtensionReload(dir), true);
  clearExtensionReloadPending(dir);
  assert.equal(hasPendingExtensionReload(dir), false);
});
