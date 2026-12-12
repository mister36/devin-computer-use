#!/usr/bin/env node
// Read-only benchmark against a deployed computer-use MCP endpoint. Run it
// before and after a deploy and compare the two JSON files:
//
//   MCP_URL=https://mac.example/mcp MCP_AUTH="Bearer …" \
//     node bench/remote.mjs --out before.json
//   node bench/remote.mjs --compare before.json after.json
//
// It only observes desktop apps (no clicks or typing) and drives one new
// background tab on a public page; it never touches existing tabs.

import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};

function fmt(value) {
  return typeof value === "number" ? Math.round(value).toLocaleString("en-US") : String(value ?? "n/a");
}

function compare(beforePath, afterPath) {
  const before = JSON.parse(readFileSync(beforePath, "utf8"));
  const after = JSON.parse(readFileSync(afterPath, "utf8"));
  console.log("| metric | before | after | change |");
  console.log("|---|---|---|---|");
  for (const key of Object.keys({ ...before.metrics, ...after.metrics })) {
    const a = before.metrics[key];
    const b = after.metrics[key];
    let change = "";
    if (typeof a === "number" && typeof b === "number" && a > 0) {
      const ratio = b / a;
      change = b === 0 ? "to 0" : ratio < 1 ? `${(1 / ratio).toFixed(1)}x lower` : ratio > 1 ? `${ratio.toFixed(1)}x higher` : "same";
    }
    console.log(`| ${key} | ${fmt(a)} | ${fmt(b)} | ${change} |`);
  }
}

if (args[0] === "--compare") {
  compare(args[1], args[2]);
  process.exit(0);
}

const url = process.env.MCP_URL || "https://mac.achebe.me/mcp";
const rawAuth = process.env.MCP_AUTH || "";
const auth = !rawAuth || /^bearer /i.test(rawAuth) ? rawAuth : `Bearer ${rawAuth}`;
{
  const target = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if (auth && target.protocol !== "https:" && !local) {
    console.error("Refusing to send MCP_AUTH over plain http to a remote host.");
    process.exit(1);
  }
}
const feedUrl = flag("--feed-url", "https://news.ycombinator.com/");
const apps = flag("--apps", "Google Chrome,Finder").split(",");
const scrolls = Number(flag("--scrolls", "5"));
const parallel = Number(flag("--parallel", "6"));
const skipBrowser = args.includes("--no-browser");

async function connect() {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: auth ? { Authorization: auth } : {} },
  });
  const client = new Client({ name: "dcu-remote-bench", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function sizeOf(result) {
  let text = 0;
  let image = 0;
  for (const block of result?.content ?? []) {
    text += block.text?.length ?? 0;
    image += block.data?.length ?? 0;
  }
  return { text, image };
}

async function timed(client, name, toolArgs) {
  const started = performance.now();
  let result;
  let error = null;
  try {
    result = await client.callTool({ name, arguments: toolArgs }, undefined, { timeout: 120_000 });
    if (result.isError) {
      error = result.content?.[0]?.text ?? "error";
    }
  } catch (caught) {
    error = caught.message;
  }
  return { ms: performance.now() - started, result, error, ...sizeOf(result) };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const textOf = (run) => run.result?.content?.find((block) => block.type === "text")?.text ?? "";
const slug = (app) => app.toLowerCase().replace(/[^a-z]+/g, "_");

const metrics = {};
const notes = [];
const client = await connect();
const toolNames = new Set((await client.listTools()).tools.map((tool) => tool.name));

// 1. Desktop observation: time and payload of a full get_app_state.
for (const app of apps) {
  const key = slug(app);
  const noShot = [];
  for (let i = 0; i < 3; i += 1) {
    noShot.push(await timed(client, "get_app_state", { app, fullTree: true, screenshot: false }));
  }
  const failed = noShot.find((run) => run.error);
  if (failed) {
    notes.push(`${app}: ${failed.error}`);
    continue;
  }
  const lines = textOf(noShot[0]).split("\n");
  metrics[`${key}.tree_ms`] = median(noShot.map((run) => run.ms));
  metrics[`${key}.tree_chars`] = noShot[0].text;
  metrics[`${key}.tree_elements`] = lines.filter((line) => /^\s*\[\d+\]/.test(line)).length;
  metrics[`${key}.menu_lines`] = lines.filter((line) => /^\s*\[\d+\] menu(item)?\b/.test(line)).length;
  const shot = await timed(client, "get_app_state", { app, fullTree: true });
  metrics[`${key}.tree_plus_screenshot_ms`] = shot.ms;
  metrics[`${key}.screenshot_base64_chars`] = shot.image;
}

// 2. Contention: overlapping observations from separate MCP sessions.
{
  const clients = await Promise.all(Array.from({ length: parallel }, () => connect()));
  const started = performance.now();
  const runs = await Promise.all(clients.map((each, index) => timed(
    each, "get_app_state", { app: apps[index % apps.length], fullTree: true },
  )));
  metrics["contention.calls"] = parallel;
  metrics["contention.wall_ms"] = performance.now() - started;
  metrics["contention.slowest_call_ms"] = Math.max(...runs.map((run) => run.ms));
  metrics["contention.errors"] = runs.filter((run) => run.error).length;
  for (const run of runs.filter((each) => each.error)) {
    notes.push(`contention: ${run.error}`);
  }
  await Promise.all(clients.map((each) => each.close().catch(() => {})));
}

// 3. Browser: read a feed page. The screenshot + scroll loop is what a model
// does today; browser_extract (when deployed) replaces it with one call.
async function browser() {
  const start = await timed(client, "browser_start_task", { title: "Benchmark (read-only)", url: feedUrl });
  if (start.error) {
    notes.push(`browser_start_task: ${start.error}`);
    return;
  }
  let task = JSON.parse(textOf(start));
  if (task.status === "pending") {
    console.error("Approve the \"Benchmark (read-only)\" task in the Devin Browser Tasks extension (waiting 60 s)…");
    for (let i = 0; i < 30 && task.status === "pending"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const status = await timed(client, "browser_task_status", { taskId: task.taskId });
      task = status.error ? task : JSON.parse(textOf(status));
    }
  }
  if (task.status !== "active") {
    notes.push(`browser task is ${task.status}; the browser section was skipped.`);
    await timed(client, "browser_end_task", { taskId: task.taskId });
    return;
  }
  const taskId = task.taskId;
  const tabId = task.tabs[0].tabId;
  metrics["browser.start_task_ms"] = start.ms;
  try {
    let loopMs = 0;
    let loopChars = 0;
    let calls = 1;
    let state = await timed(client, "browser_state", { taskId, tabId });
    if (state.error) {
      notes.push(`browser_state: ${state.error}`);
      return;
    }
    loopMs += state.ms;
    loopChars += state.text + state.image;
    for (let i = 0; i < scrolls; i += 1) {
      const observationId = JSON.parse(textOf(state)).observationId;
      state = await timed(client, "browser_scroll", {
        taskId, tabId, observationId, x: 400, y: 400, deltaX: 0, deltaY: 700,
      });
      if (state.error) {
        notes.push(`browser_scroll: ${state.error}`);
        break;
      }
      calls += 1;
      loopMs += state.ms;
      loopChars += state.text + state.image;
    }
    metrics["browser.screenshot_loop_calls"] = calls;
    metrics["browser.screenshot_loop_ms"] = loopMs;
    metrics["browser.screenshot_loop_chars"] = loopChars;

    if (toolNames.has("browser_extract")) {
      // Use a fresh tab: the loop above left its page scrolled to the bottom,
      // and an extract that starts there does no scrolling of its own.
      const fresh = await timed(client, "browser_open_tab", { taskId, url: feedUrl });
      const freshTab = fresh.error ? null : JSON.parse(textOf(fresh)).tabId;
      if (freshTab !== null) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      const extract = freshTab === null
        ? fresh
        : await timed(client, "browser_extract", { taskId, tabId: freshTab, scrolls });
      if (extract.error) {
        notes.push(`browser_extract: ${extract.error}`);
      } else {
        const parsed = JSON.parse(textOf(extract));
        metrics["browser.extract_calls"] = 1;
        metrics["browser.extract_ms"] = extract.ms;
        metrics["browser.extract_chars"] = extract.text;
        metrics["browser.extract_items"] = parsed.items?.length ?? 0;
        metrics["browser.extract_scrolls"] = parsed.scrolls ?? 0;
      }
    } else {
      notes.push("browser_extract is not deployed yet.");
    }

    // Multi-tab: observe two tabs of the task at once while a third call waits.
    const second = await timed(client, "browser_open_tab", { taskId, url: "https://example.com/" });
    if (second.error) {
      notes.push(`browser_open_tab: ${second.error}`);
      return;
    }
    const secondTab = JSON.parse(textOf(second)).tabId;
    const started = performance.now();
    const runs = await Promise.all([
      timed(client, "browser_navigate", { taskId, tabId, url: feedUrl }),
      timed(client, "browser_state", { taskId, tabId: secondTab }),
      timed(client, "browser_state", { taskId, tabId: secondTab }),
      timed(client, "browser_state", { taskId, tabId: secondTab }),
    ]);
    metrics["browser.multitab_calls"] = runs.length;
    metrics["browser.multitab_wall_ms"] = performance.now() - started;
    metrics["browser.multitab_second_tab_first_result_ms"] = Math.min(...runs.slice(1).map((run) => run.ms));
    metrics["browser.multitab_errors"] = runs.filter((run) => run.error).length;
    for (const run of runs.filter((each) => each.error)) {
      notes.push(`multitab: ${run.error}`);
    }
  } finally {
    await timed(client, "browser_end_task", { taskId, closeTabs: true });
  }
}

if (!skipBrowser) {
  await browser();
}
await client.close().catch(() => {});

const report = { url, at: new Date().toISOString(), feedUrl, apps, metrics, notes };
const out = flag("--out", null);
if (out) {
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
}
console.log("| metric | value |");
console.log("|---|---|");
for (const [key, value] of Object.entries(metrics)) {
  console.log(`| ${key} | ${fmt(value)} |`);
}
for (const note of notes) {
  console.log(`note: ${note}`);
}
