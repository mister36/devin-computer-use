import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { installNeeded } from "../src/http-server.mjs";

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
