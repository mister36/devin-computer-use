#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { BrowserClient, defaultBrowserSocketPath } from "./browser-client.mjs";
import { createBrowserTools } from "./browser-tools.mjs";
import { HelperClient, defaultSocketPath } from "./helper-client.mjs";
import { createTools } from "./tools.mjs";
import { startUptimeHardening } from "./uptime.mjs";

const host = process.env.MCP_HOST || "127.0.0.1";
const port = Number(process.env.MCP_PORT || 18801);
const authToken = (process.env.MCP_AUTH_TOKEN || "").trim();
const allowedHosts = new Set(
  (process.env.MCP_ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);

const socketPath = process.env.DEVIN_COMPUTER_USE_SOCKET || defaultSocketPath();
const browserSocketPath = process.env.DEVIN_BROWSER_SOCKET || defaultBrowserSocketPath();

const client = new HelperClient({ socketPath });
const browserClient = new BrowserClient({ socketPath: browserSocketPath });
const allTools = [...createTools(client), ...createBrowserTools(browserClient)];

function createMcpServer() {
  const server = new McpServer({
    name: "computer-use",
    version: "0.1.0",
  });
  for (const tool of allTools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      (params) => tool.handler(params ?? {}),
    );
  }
  return server;
}

function checkBearer(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(authToken);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

function checkHost(req) {
  if (allowedHosts.size === 0) return true;
  const rawHost = (req.headers.host || "").toLowerCase().split(":")[0];
  return rawHost === "127.0.0.1" || rawHost === "localhost" || allowedHosts.has(rawHost);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function restartHelperApp() {
  const helperApp = path.join(os.homedir(), "Applications", "Devin Computer Use.app");
  try {
    client.close();
  } catch {
    // ignore
  }
  try {
    await execFileAsync("/usr/bin/pkill", ["-9", "-f", "Devin Computer Use.app/Contents/MacOS/"]);
  } catch {
    // process may not be running
  }
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // socket may not exist
  }
  await new Promise((r) => setTimeout(r, 800));
  await execFileAsync("/usr/bin/open", ["-a", helperApp]);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) {
      await new Promise((r) => setTimeout(r, 400));
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return fs.existsSync(socketPath);
}

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const userLocalBin = path.join(os.homedir(), ".local", "bin");
const deployEnv = {
  ...process.env,
  PATH: `${userLocalBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ""}`,
};
let deployInFlight = false;

// npm ci wipes node_modules on every run, so the stamp file can only exist
// after a completed install. A missing or stale stamp means dependencies do
// not match the lockfile even when HEAD is unchanged — e.g. a retry after a
// failed npm ci, which a HEAD comparison alone would wrongly skip.
function lockfileHash(repoDir, fsImpl = fs) {
  return createHash("sha256").update(fsImpl.readFileSync(path.join(repoDir, "package-lock.json"))).digest("hex");
}

const installStampPath = (repoDir) => path.join(repoDir, "node_modules", ".dcu-install-stamp");

export function installNeeded({ repoDir, updated, fsImpl = fs } = {}) {
  let lockHash;
  try {
    lockHash = lockfileHash(repoDir, fsImpl);
  } catch {
    // No lockfile: fall back to HEAD-change-only behavior.
    return updated;
  }
  let stamp = null;
  try {
    stamp = fsImpl.readFileSync(installStampPath(repoDir), "utf8").trim();
  } catch {
    // never installed, or npm ci wiped node_modules before failing
  }
  return updated || stamp !== lockHash;
}

const EXTENSION_RELOAD_FILES = new Set([
  "src/browser-host.mjs",
  "src/browser-protocol.mjs",
]);

const extensionReloadPendingPath = (dir) => path.join(dir, ".git", "dcu-extension-reload-pending");

export function markExtensionReloadPending(dir, fsImpl = fs) {
  try {
    fsImpl.writeFileSync(extensionReloadPendingPath(dir), `${Date.now()}\n`);
  } catch (err) {
    console.error(`deploy: could not write extension reload marker: ${err.message}`);
  }
}

export function hasPendingExtensionReload(dir, fsImpl = fs) {
  try {
    return fsImpl.existsSync(extensionReloadPendingPath(dir));
  } catch {
    return false;
  }
}

export function clearExtensionReloadPending(dir, fsImpl = fs) {
  try {
    fsImpl.rmSync(extensionReloadPendingPath(dir), { force: true });
  } catch {
    // ignore
  }
}

export function extensionReloadNeeded(changedFiles) {
  if (!Array.isArray(changedFiles)) {
    return false;
  }
  return changedFiles.some((file) => (
    typeof file === "string"
    && (file.startsWith("extension/") || EXTENSION_RELOAD_FILES.has(file))
  ));
}

export async function requestExtensionReload(clientImpl = browserClient, { timeoutMs = 5000 } = {}) {
  try {
    await clientImpl.request("extension_reload", {}, { timeout: timeoutMs });
    return { reloaded: true };
  } catch (err) {
    return { reloaded: false, error: err?.message || String(err) };
  }
}

async function deployFromOriginMain({ reloadExtension = false } = {}) {
  if (deployInFlight) {
    const err = new Error("Deploy already in progress");
    err.statusCode = 409;
    throw err;
  }
  deployInFlight = true;
  try {
    const git = (args) => execFileAsync("/usr/bin/git", args, { cwd: repoDir, env: deployEnv, timeout: 60000 });
    const previousHead = (await git(["rev-parse", "HEAD"])).stdout.trim();
    await git(["fetch", "origin", "main"]);
    await git(["reset", "--hard", "origin/main"]);
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    const updated = head !== previousHead;
    let changedFiles = [];
    if (updated) {
      try {
        const diff = await git(["diff", "--name-only", previousHead, head]);
        changedFiles = diff.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      } catch (err) {
        console.error(`deploy: could not inspect changed files: ${err.message}`);
      }
      if (extensionReloadNeeded(changedFiles)) {
        markExtensionReloadPending(repoDir);
      }
    }
    if (installNeeded({ repoDir, updated })) {
      await execFileAsync("npm", ["ci"], { cwd: repoDir, env: deployEnv, timeout: 120000 });
      try {
        fs.writeFileSync(installStampPath(repoDir), `${lockfileHash(repoDir)}\n`);
      } catch (err) {
        console.error(`deploy: could not write install stamp: ${err.message}`);
      }
    }
    const shouldReloadExtension = reloadExtension
      || extensionReloadNeeded(changedFiles)
      || hasPendingExtensionReload(repoDir);
    const result = { ok: true, previousHead, head, updated, extensionReloaded: false, restarting: true };
    if (shouldReloadExtension) {
      const ext = await requestExtensionReload(browserClient);
      result.extensionReloaded = ext.reloaded;
      if (ext.reloaded) {
        clearExtensionReloadPending(repoDir);
      } else if (ext.error) {
        result.extensionReloadError = ext.error;
      }
    }
    return result;
  } finally {
    deployInFlight = false;
  }
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

    if (!checkHost(req)) {
      res.writeHead(421, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid Host header" }));
      return;
    }

    if (url.pathname === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, tools: allTools.length }));
      return;
    }

    if (url.pathname === "/restart-helper" && req.method === "POST") {
      if (!checkBearer(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const socketReady = await restartHelperApp();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, restarted: true, socketReady }));
      return;
    }

    if (url.pathname === "/reload-extension" && req.method === "POST") {
      if (!checkBearer(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const ext = await requestExtensionReload(browserClient);
      if (ext.reloaded) {
        clearExtensionReloadPending(repoDir);
      }
      res.writeHead(ext.reloaded ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify(
        ext.reloaded
          ? { ok: true, reloading: true }
          : { ok: false, reloading: false, error: ext.error || "Extension reload failed" },
      ));
      return;
    }

    if (url.pathname === "/deploy" && req.method === "POST") {
      if (!checkBearer(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      try {
        const forceReload = url.searchParams.get("reloadExtension") === "1"
          || url.searchParams.get("reloadExtension") === "true";
        const result = await deployFromOriginMain({ reloadExtension: forceReload });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
        setTimeout(() => shutdown(), 250);
      } catch (err) {
        const code = err?.statusCode || 500;
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || "Deploy failed" }));
      }
      return;
    }

    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    if (!checkBearer(req)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const server = createMcpServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed in stateless mode" }));
      return;
    }

    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
  } catch (err) {
    console.error("request error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  }
});

let hardening = { stop: () => {} };

const shutdown = () => {
  hardening.stop();
  httpServer.close(() => {
    client.close();
    browserClient.close();
    process.exit(0);
  });
};

// Compare realpaths: when the checkout sits behind a symlinked path, argv[1]
// keeps the symlinked spelling while import.meta.url is canonicalized, and a
// naive string compare would never start the server.
const isMain = (() => {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  if (authToken.length < 32) {
    console.error("MCP_AUTH_TOKEN must be set (>= 32 chars)");
    process.exit(1);
  }
  // Listen first: hardening must never delay or take down the MCP endpoint.
  // It runs async and logs each step, so a hung or failing enforcement step
  // shows up in the launchd log while computer use stays up.
  httpServer.listen(port, host, () => {
    console.log(`devin-computer-use HTTP MCP listening on http://${host}:${port}/mcp (${allTools.length} tools)`);
  });
  void (async () => {
    try {
      hardening = await startUptimeHardening({
        client,
        restartHelper: restartHelperApp,
      });
    } catch (error) {
      console.error(`uptime: hardening failed: ${error.message}`);
    }
  })();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
