import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { createFileTools } from "../src/file-tools.mjs";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    + "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const tool = (tools, name) => tools.find((t) => t.name === name);

async function makeFixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "dcu-file-tools-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const outside = path.join(base, "outside");
  const timeline = path.join(home, "timeline");
  const nested = path.join(timeline, "2026");
  const ssh = path.join(home, ".ssh");
  await mkdir(nested, { recursive: true });
  await mkdir(ssh, { recursive: true });
  await mkdir(outside, { recursive: true });

  await writeFile(path.join(timeline, "notes.txt"), "hello world\n", "utf8");
  await writeFile(path.join(timeline, "photo.png"), TINY_PNG);
  await writeFile(path.join(timeline, "noext"), TINY_PNG);
  await writeFile(path.join(timeline, ".hidden"), "secret-ish", "utf8");
  await writeFile(path.join(timeline, "..double-dot.txt"), "double dot", "utf8");
  await writeFile(path.join(timeline, "empty.txt"), "", "utf8");
  await writeFile(path.join(timeline, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0xfd]));
  await writeFile(path.join(nested, "jan.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  await writeFile(path.join(ssh, "id_rsa"), "PRIVATE KEY", "utf8");
  await writeFile(path.join(outside, "secret.txt"), "do not read", "utf8");
  await symlink(path.join(outside, "secret.txt"), path.join(timeline, "escape.txt"));
  await symlink(path.join(timeline, "notes.txt"), path.join(timeline, "link-notes.txt"));

  return { base, home, outside, timeline, nested, ssh };
}

test("list_files lists entries sorted, skips dotfiles and escaping symlinks by default", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });
  const result = await tool(tools, "list_files").handler({ path: "~/timeline" });
  assert.equal(result.isError, undefined);
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.truncated, false);
  const names = parsed.entries.map((entry) => entry.name);
  assert.deepEqual(names, ["2026", "blob.bin", "empty.txt", "link-notes.txt", "noext", "notes.txt", "photo.png"]);
  const linkEntry = parsed.entries.find((entry) => entry.name === "link-notes.txt");
  assert.equal(linkEntry.type, "symlink");
  assert.equal(linkEntry.targetType, "file");
  assert.equal(linkEntry.size, 12);

  const withHidden = await tool(tools, "list_files").handler({ path: timeline, includeHidden: true });
  const hiddenNames = JSON.parse(withHidden.content[0].text).entries.map((entry) => entry.name);
  assert.ok(hiddenNames.includes(".hidden"));
  assert.ok(hiddenNames.includes("..double-dot.txt"));
  assert.ok(!hiddenNames.includes("escape.txt"));

  const doubleDotRead = await tool(tools, "read_file").handler({ path: path.join(timeline, "..double-dot.txt") });
  assert.equal(doubleDotRead.isError, undefined);
  assert.equal(JSON.parse(doubleDotRead.content[0].text).content, "double dot");
});

test("list_files supports recursive traversal and maxEntries truncation", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });
  const full = await tool(tools, "list_files").handler({ path: timeline, recursive: true });
  const fullNames = JSON.parse(full.content[0].text).entries.map((entry) => entry.name);
  assert.ok(fullNames.includes(path.join("2026", "jan.jpg")));

  const capped = await tool(tools, "list_files").handler({ path: timeline, recursive: true, maxEntries: 3 });
  const cappedParsed = JSON.parse(capped.content[0].text);
  assert.equal(cappedParsed.entries.length, 3);
  assert.equal(cappedParsed.truncated, true);
});

test("read_file returns utf8 text for text files and handles empty files", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });

  const textRes = await tool(tools, "read_file").handler({ path: "~/timeline/notes.txt" });
  assert.equal(textRes.isError, undefined);
  const parsed = JSON.parse(textRes.content[0].text);
  assert.equal(parsed.encoding, "utf8");
  assert.equal(parsed.mimeType, "text/plain");
  assert.equal(parsed.size, 12);
  assert.equal(parsed.bytesRead, 12);
  assert.equal(parsed.eof, true);
  assert.equal(parsed.content, "hello world\n");

  const emptyRes = await tool(tools, "read_file").handler({ path: path.join(timeline, "empty.txt") });
  const emptyParsed = JSON.parse(emptyRes.content[0].text);
  assert.equal(emptyParsed.size, 0);
  assert.equal(emptyParsed.bytesRead, 0);
  assert.equal(emptyParsed.eof, true);
  assert.equal(emptyParsed.content, "");

  const spacedPath = path.join(timeline, "trailing ");
  await writeFile(spacedPath, "spaced", "utf8");
  const spacedRes = await tool(tools, "read_file").handler({ path: spacedPath });
  assert.equal(spacedRes.isError, undefined);
  assert.equal(JSON.parse(spacedRes.content[0].text).content, "spaced");
});

test("read_file returns MCP image block for supported images (including magic-byte detection)", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });

  for (const filename of ["photo.png", "noext"]) {
    const res = await tool(tools, "read_file").handler({ path: path.join(timeline, filename) });
    assert.equal(res.isError, undefined);
    assert.equal(res.content.length, 2);
    const meta = JSON.parse(res.content[0].text);
    assert.equal(meta.encoding, "image");
    assert.equal(meta.mimeType, "image/png");
    assert.equal(meta.size, TINY_PNG.length);
    assert.equal(meta.eof, true);
    assert.equal(res.content[1].type, "image");
    assert.equal(res.content[1].mimeType, "image/png");
    assert.deepEqual(Buffer.from(res.content[1].data, "base64"), TINY_PNG);
  }
});

test("read_file returns base64 for binary files and supports chunked downloads via offset/maxBytes", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });

  const binRes = await tool(tools, "read_file").handler({ path: path.join(timeline, "blob.bin") });
  const binParsed = JSON.parse(binRes.content[0].text);
  assert.equal(binParsed.encoding, "base64");
  assert.equal(binParsed.mimeType, "application/octet-stream");
  assert.deepEqual(Buffer.from(binParsed.data, "base64"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0xfd]));

  const chunks = [];
  let offset = 0;
  for (;;) {
    const res = await tool(tools, "read_file").handler({
      path: path.join(timeline, "photo.png"),
      encoding: "base64",
      offset,
      maxBytes: 20,
    });
    assert.equal(res.isError, undefined);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.encoding, "base64");
    chunks.push(Buffer.from(parsed.data, "base64"));
    offset += parsed.bytesRead;
    if (parsed.eof) {
      break;
    }
  }
  assert.deepEqual(Buffer.concat(chunks), TINY_PNG);

  const bplistBytes = Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0x00, 0xff, 0xfe]);
  const plistPath = path.join(timeline, "prefs.plist");
  await writeFile(plistPath, bplistBytes);
  const plistRes = await tool(tools, "read_file").handler({ path: plistPath });
  const plistParsed = JSON.parse(plistRes.content[0].text);
  assert.equal(plistParsed.encoding, "base64");
  assert.equal(plistParsed.mimeType, "application/x-plist");
  assert.deepEqual(Buffer.from(plistParsed.data, "base64"), bplistBytes);

  const utf8Path = path.join(timeline, "cafe.txt");
  await writeFile(utf8Path, "café", "utf8");
  const splitRes = await tool(tools, "read_file").handler({ path: utf8Path, offset: 0, maxBytes: 4 });
  const splitParsed = JSON.parse(splitRes.content[0].text);
  assert.equal(splitParsed.encoding, "base64");
  assert.equal(splitParsed.eof, false);
  const restRes = await tool(tools, "read_file").handler({ path: utf8Path, offset: 4, maxBytes: 4 });
  const restParsed = JSON.parse(restRes.content[0].text);
  assert.equal(restParsed.encoding, "base64");
  assert.equal(restParsed.eof, true);
  const reassembled = Buffer.concat([
    Buffer.from(splitParsed.data, "base64"),
    Buffer.from(restParsed.data, "base64"),
  ]);
  assert.equal(reassembled.toString("utf8"), "café");
});

test("read_file rejects truncated or non-image files when encoding is image", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });

  const truncated = await tool(tools, "read_file").handler({
    path: path.join(timeline, "photo.png"),
    encoding: "image",
    maxBytes: 10,
  });
  assert.equal(truncated.isError, true);
  assert.match(truncated.content[0].text, /^image_truncated:/);

  const nonImage = await tool(tools, "read_file").handler({
    path: path.join(timeline, "notes.txt"),
    encoding: "image",
  });
  assert.equal(nonImage.isError, true);
  assert.match(nonImage.content[0].text, /^unsupported_image_type:/);
});

test("enforces allowed roots, blocks symlink escapes and default denied home subpaths", async (t) => {
  const { home, outside, timeline, ssh } = await makeFixture(t);

  const defaultTools = createFileTools({ homeDir: home });
  const sshRead = await tool(defaultTools, "read_file").handler({ path: path.join(ssh, "id_rsa") });
  assert.equal(sshRead.isError, true);
  assert.match(sshRead.content[0].text, /^path_not_allowed:/);

  const sshList = await tool(defaultTools, "list_files").handler({ path: ssh });
  assert.equal(sshList.isError, true);
  assert.match(sshList.content[0].text, /^path_not_allowed:/);

  const homeList = await tool(defaultTools, "list_files").handler({ path: home, includeHidden: true });
  const homeNames = JSON.parse(homeList.content[0].text).entries.map((entry) => entry.name);
  assert.ok(!homeNames.includes(".ssh"));

  const sshMissing = await tool(defaultTools, "read_file").handler({ path: path.join(ssh, "does-not-exist") });
  assert.equal(sshMissing.isError, true);
  assert.match(sshMissing.content[0].text, /^path_not_allowed:/);

  const scopedTools = createFileTools({ allowedRoots: [home], homeDir: home });
  const outsideRead = await tool(scopedTools, "read_file").handler({ path: path.join(outside, "secret.txt") });
  assert.equal(outsideRead.isError, true);
  assert.match(outsideRead.content[0].text, /^path_not_allowed:/);

  const outsideMissing = await tool(scopedTools, "read_file").handler({ path: path.join(outside, "missing.txt") });
  assert.equal(outsideMissing.isError, true);
  assert.match(outsideMissing.content[0].text, /^path_not_allowed:/);

  const escapeRead = await tool(scopedTools, "read_file").handler({ path: path.join(timeline, "escape.txt") });
  assert.equal(escapeRead.isError, true);
  assert.match(escapeRead.content[0].text, /^path_not_allowed:/);

  const subDir = path.join(home, "sub");
  const deepDir = path.join(subDir, "deep");
  await mkdir(deepDir, { recursive: true });
  await writeFile(path.join(subDir, "target.txt"), "from-sub", "utf8");
  await writeFile(path.join(timeline, "target.txt"), "from-timeline", "utf8");
  await symlink(deepDir, path.join(timeline, "link-deep"));
  const viaSymlinkParent = await tool(scopedTools, "read_file").handler({
    path: `${path.join(timeline, "link-deep")}/../target.txt`,
  });
  assert.equal(viaSymlinkParent.isError, undefined);
  assert.equal(JSON.parse(viaSymlinkParent.content[0].text).content, "from-sub");

  const symlinkHome = path.join(path.dirname(home), "home-link");
  await symlink(home, symlinkHome);
  const symlinkHomeTools = createFileTools({ homeDir: symlinkHome });
  const viaSymlinkHome = await tool(symlinkHomeTools, "read_file").handler({
    path: path.join(symlinkHome, "timeline", "notes.txt"),
  });
  assert.equal(viaSymlinkHome.isError, undefined);
  assert.equal(JSON.parse(viaSymlinkHome.content[0].text).content, "hello world\n");
});

test("returns clear errors for relative, missing, or wrong-type paths", async (t) => {
  const { home, timeline } = await makeFixture(t);
  const tools = createFileTools({ allowedRoots: [home], homeDir: home });

  const rel = await tool(tools, "read_file").handler({ path: "relative/file.txt" });
  assert.equal(rel.isError, true);
  assert.match(rel.content[0].text, /^invalid_path:/);

  const missing = await tool(tools, "read_file").handler({ path: path.join(timeline, "nope.txt") });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /^not_found:/);

  const dirAsFile = await tool(tools, "read_file").handler({ path: timeline });
  assert.equal(dirAsFile.isError, true);
  assert.match(dirAsFile.content[0].text, /^not_a_file:/);

  const fileAsDir = await tool(tools, "list_files").handler({ path: path.join(timeline, "notes.txt") });
  assert.equal(fileAsDir.isError, true);
  assert.match(fileAsDir.content[0].text, /^not_a_directory:/);
});

test("honors DEVIN_COMPUTER_USE_FILE_ROOTS env var", async (t) => {
  const { outside, timeline } = await makeFixture(t);
  const previous = process.env.DEVIN_COMPUTER_USE_FILE_ROOTS;
  process.env.DEVIN_COMPUTER_USE_FILE_ROOTS = outside;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.DEVIN_COMPUTER_USE_FILE_ROOTS;
    } else {
      process.env.DEVIN_COMPUTER_USE_FILE_ROOTS = previous;
    }
  });

  const tools = createFileTools();
  const allowed = await tool(tools, "read_file").handler({ path: path.join(outside, "secret.txt") });
  assert.equal(allowed.isError, undefined);
  assert.equal(JSON.parse(allowed.content[0].text).content, "do not read");

  const denied = await tool(tools, "read_file").handler({ path: path.join(timeline, "notes.txt") });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /^path_not_allowed:/);
});
