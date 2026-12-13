import { constants as fsConstants, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { z } from "zod";

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_BYTES_CAP = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_MAX_ENTRIES = 200;
const MAX_ENTRIES_CAP = 1000;

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const EXTENSION_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".svg", "image/svg+xml"],
  [".bmp", "image/bmp"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
  [".pdf", "application/pdf"],
  [".json", "application/json"],
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".csv", "text/csv"],
  [".tsv", "text/tab-separated-values"],
  [".html", "text/html"],
  [".htm", "text/html"],
  [".css", "text/css"],
  [".xml", "application/xml"],
  [".yaml", "text/yaml"],
  [".yml", "text/yaml"],
  [".toml", "text/plain"],
  [".ini", "text/plain"],
  [".log", "text/plain"],
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".cjs", "text/javascript"],
  [".ts", "text/typescript"],
  [".tsx", "text/typescript"],
  [".jsx", "text/javascript"],
  [".py", "text/x-python"],
  [".sh", "text/x-shellscript"],
  [".zsh", "text/x-shellscript"],
  [".bash", "text/x-shellscript"],
  [".swift", "text/x-swift"],
  [".plist", "application/xml"],
  [".zip", "application/zip"],
  [".gz", "application/gzip"],
  [".tar", "application/x-tar"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/mp4"],
]);

const DEFAULT_DENIED_HOME_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".netrc",
  ".npmrc",
  ".config/gh",
  "Library/Keychains",
  "Library/Cookies",
];

function textResult(text, extra = {}) {
  return { content: [{ type: "text", text }], ...extra };
}

function errorResult(code, message) {
  return textResult(`${code}: ${message}`, { isError: true });
}

function expandHome(inputPath, homeDir) {
  if (inputPath === "~") {
    return homeDir;
  }
  if (inputPath.startsWith("~/")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function resolveCanonicalSync(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isWithin(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function detectMimeFromMagic(buffer) {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return "image/png";
  }
  if (buffer.length >= 3
    && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") {
      return "image/gif";
    }
  }
  if (buffer.length >= 12
    && buffer.subarray(0, 4).toString("ascii") === "RIFF"
    && buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "%PDF") {
    return "application/pdf";
  }
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString("ascii") === "bplist") {
    return "application/x-plist";
  }
  return null;
}

function detectMimeType(filePath, buffer) {
  const magic = detectMimeFromMagic(buffer);
  if (magic) {
    return magic;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (EXTENSION_MIME_TYPES.has(ext)) {
    return EXTENSION_MIME_TYPES.get(ext);
  }
  return isLikelyUtf8Text(buffer) ? "text/plain" : "application/octet-stream";
}

function isLikelyUtf8Text(buffer) {
  if (buffer.length === 0) {
    return true;
  }
  if (buffer.includes(0)) {
    return false;
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    decoder.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function parseConfiguredRoots(raw, homeDir) {
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => expandHome(entry, homeDir));
}

function buildDefaultRoots(homeDir) {
  return [os.tmpdir(), "/tmp", "/private/tmp", homeDir].filter(Boolean);
}

export function createFileTools({
  allowedRoots,
  homeDir = os.homedir(),
  deniedHomeSubpaths = DEFAULT_DENIED_HOME_SUBPATHS,
  defaultMaxBytes = DEFAULT_MAX_BYTES,
  maxBytesCap = MAX_BYTES_CAP,
} = {}) {
  const rawHome = path.resolve(homeDir);
  const canonicalHome = resolveCanonicalSync(homeDir);
  const envRoots = process.env.DEVIN_COMPUTER_USE_FILE_ROOTS;
  const hasExplicitRoots = Array.isArray(allowedRoots) || Boolean(envRoots && envRoots.trim());
  const rawRootInputs = Array.isArray(allowedRoots)
    ? allowedRoots.map((entry) => expandHome(entry, canonicalHome))
    : (envRoots && envRoots.trim()
      ? parseConfiguredRoots(envRoots, canonicalHome)
      : buildDefaultRoots(canonicalHome));

  const roots = [...new Set(rawRootInputs.map((entry) => resolveCanonicalSync(entry)))];
  const lexicalRoots = [...new Set([
    ...rawRootInputs.map((entry) => path.resolve(entry)),
    ...roots,
  ])];

  const deniedPaths = hasExplicitRoots
    ? []
    : [...new Set(deniedHomeSubpaths.map((sub) => resolveCanonicalSync(path.join(canonicalHome, sub))))];
  const lexicalDeniedPaths = hasExplicitRoots
    ? []
    : [...new Set([
      ...deniedHomeSubpaths.map((sub) => path.resolve(path.join(rawHome, sub))),
      ...deniedHomeSubpaths.map((sub) => path.resolve(path.join(canonicalHome, sub))),
      ...deniedPaths,
    ])];

  function isPathAllowed(canonicalPath) {
    if (!roots.some((root) => isWithin(root, canonicalPath))) {
      return false;
    }
    if (deniedPaths.some((denied) => isWithin(denied, canonicalPath))) {
      return false;
    }
    return true;
  }

  function isLexicalPathAllowed(normalizedPath) {
    if (!lexicalRoots.some((root) => isWithin(root, normalizedPath))) {
      return false;
    }
    if (lexicalDeniedPaths.some((denied) => isWithin(denied, normalizedPath))) {
      return false;
    }
    return true;
  }

  async function resolveAllowedPath(rawPath) {
    const expanded = expandHome(rawPath, canonicalHome);
    if (!path.isAbsolute(expanded)) {
      return { error: errorResult("invalid_path", "Path must be absolute or start with ~/") };
    }
    const normalized = path.resolve(expanded);
    if (!isLexicalPathAllowed(normalized)) {
      return { error: errorResult("path_not_allowed", `Access denied for path: ${rawPath}`) };
    }
    let canonical;
    try {
      canonical = await realpath(normalized);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { error: errorResult("not_found", `Path not found: ${rawPath}`) };
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { error: errorResult("permission_denied", `Permission denied: ${rawPath}`) };
      }
      return { error: errorResult("fs_error", error.message) };
    }
    if (!isPathAllowed(canonical)) {
      return { error: errorResult("path_not_allowed", `Access denied for path: ${rawPath}`) };
    }
    return { path: canonical };
  }

  async function listDirectory({ path: rawPath, recursive = false, maxEntries = DEFAULT_MAX_ENTRIES, includeHidden = false }) {
    const resolved = await resolveAllowedPath(rawPath);
    if (resolved.error) {
      return resolved.error;
    }
    let rootStat;
    try {
      rootStat = await stat(resolved.path);
    } catch (error) {
      return errorResult("fs_error", error.message);
    }
    if (!rootStat.isDirectory()) {
      return errorResult("not_a_directory", `Not a directory: ${rawPath}`);
    }

    const limit = Math.min(Math.max(maxEntries, 1), MAX_ENTRIES_CAP);
    const entries = [];
    let truncated = false;

    const walk = async (dirPath) => {
      let dirents;
      try {
        dirents = await readdir(dirPath, { withFileTypes: true });
      } catch (error) {
        if (dirPath === resolved.path) {
          throw error;
        }
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (!includeHidden && dirent.name.startsWith(".")) {
          continue;
        }
        const fullPath = path.join(dirPath, dirent.name);
        if (!isPathAllowed(fullPath)) {
          continue;
        }

        let entry;
        if (dirent.isSymbolicLink()) {
          let targetPath;
          try {
            targetPath = await realpath(fullPath);
          } catch {
            continue;
          }
          if (!isPathAllowed(targetPath)) {
            continue;
          }
          let targetStat;
          try {
            targetStat = await stat(targetPath);
          } catch {
            continue;
          }
          entry = {
            name: path.relative(resolved.path, fullPath),
            path: fullPath,
            type: "symlink",
            targetType: targetStat.isFile() ? "file" : targetStat.isDirectory() ? "directory" : "other",
            ...(targetStat.isFile() ? { size: targetStat.size } : {}),
            modifiedAt: targetStat.mtime.toISOString(),
          };
        } else {
          let st;
          try {
            st = await lstat(fullPath);
          } catch {
            continue;
          }
          const type = st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
          entry = {
            name: path.relative(resolved.path, fullPath),
            path: fullPath,
            type,
            ...(type === "file" ? { size: st.size } : {}),
            modifiedAt: st.mtime.toISOString(),
          };
        }

        if (entries.length >= limit) {
          truncated = true;
          return;
        }
        entries.push(entry);

        if (recursive && entry.type === "directory") {
          await walk(fullPath);
          if (truncated) {
            return;
          }
        }
      }
    };

    try {
      await walk(resolved.path);
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return errorResult("permission_denied", `Permission denied: ${rawPath}`);
      }
      return errorResult("fs_error", error.message);
    }

    return textResult(JSON.stringify({
      path: resolved.path,
      entries,
      truncated,
    }, null, 2));
  }

  async function readLocalFile({
    path: rawPath,
    encoding = "auto",
    offset = 0,
    maxBytes = defaultMaxBytes,
  }) {
    const resolved = await resolveAllowedPath(rawPath);
    if (resolved.error) {
      return resolved.error;
    }

    const cappedMax = Math.min(Math.max(maxBytes, 1), maxBytesCap);
    const openFlags = fsConstants.O_RDONLY
      | (fsConstants.O_NOFOLLOW ?? 0)
      | (fsConstants.O_NONBLOCK ?? 0);
    let handle;
    try {
      handle = await open(resolved.path, openFlags);
      const st = await handle.stat();
      if (!st.isFile()) {
        return errorResult("not_a_file", `Not a regular file: ${rawPath}`);
      }
      const [recheckPath, recheckStat] = await Promise.all([
        realpath(resolved.path),
        lstat(resolved.path),
      ]);
      if (
        recheckPath !== resolved.path
        || !isPathAllowed(recheckPath)
        || recheckStat.dev !== st.dev
        || recheckStat.ino !== st.ino
      ) {
        return errorResult("path_not_allowed", `Path changed during read: ${rawPath}`);
      }
      const size = st.size;
      const start = Math.min(Math.max(offset, 0), size);
      const toRead = Math.min(cappedMax, size - start);
      const buffer = Buffer.allocUnsafe(toRead);
      let bytesRead = 0;
      while (bytesRead < toRead) {
        const chunk = await handle.read(buffer, bytesRead, toRead - bytesRead, start + bytesRead);
        if (chunk.bytesRead === 0) {
          break;
        }
        bytesRead += chunk.bytesRead;
      }
      const slice = bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
      const eof = start + bytesRead >= size;
      const mimeType = detectMimeType(resolved.path, slice);
      const isSupportedImage = IMAGE_MIME_TYPES.has(mimeType);

      if (encoding === "image") {
        if (!isSupportedImage) {
          return errorResult(
            "unsupported_image_type",
            `File has mime type ${mimeType}, not a supported MCP image (png, jpeg, webp, gif). Use encoding "base64" instead.`,
          );
        }
        if (start !== 0 || !eof) {
          return errorResult(
            "image_truncated",
            `File is ${size} bytes; raise maxBytes (up to ${maxBytesCap}) or use encoding "base64" with offset to download in chunks.`,
          );
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                path: resolved.path,
                size,
                offset: 0,
                bytesRead,
                eof: true,
                mimeType,
                encoding: "image",
              }),
            },
            {
              type: "image",
              data: slice.toString("base64"),
              mimeType,
            },
          ],
        };
      }

      if (encoding === "auto" && isSupportedImage && start === 0 && eof) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                path: resolved.path,
                size,
                offset: 0,
                bytesRead,
                eof: true,
                mimeType,
                encoding: "image",
              }),
            },
            {
              type: "image",
              data: slice.toString("base64"),
              mimeType,
            },
          ],
        };
      }

      const useUtf8 = encoding === "utf8"
        || (encoding === "auto" && isLikelyUtf8Text(slice));

      if (useUtf8) {
        return textResult(JSON.stringify({
          path: resolved.path,
          size,
          offset: start,
          bytesRead,
          eof,
          mimeType,
          encoding: "utf8",
          content: slice.toString("utf8"),
        }));
      }

      return textResult(JSON.stringify({
        path: resolved.path,
        size,
        offset: start,
        bytesRead,
        eof,
        mimeType,
        encoding: "base64",
        data: slice.toString("base64"),
      }));
    } catch (error) {
      if (error?.code === "ELOOP") {
        return errorResult("path_not_allowed", `Path changed during read: ${rawPath}`);
      }
      if (error?.code === "EISDIR") {
        return errorResult("not_a_file", `Not a regular file: ${rawPath}`);
      }
      if (error?.code === "ENOENT") {
        return errorResult("not_found", `Path not found: ${rawPath}`);
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return errorResult("permission_denied", `Permission denied: ${rawPath}`);
      }
      return errorResult("fs_error", error.message);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return [
    {
      name: "list_files",
      description: "List files and subdirectories in a local directory on the host machine "
        + "(absolute path or ~/...). Returns names, paths, types, sizes and modification times.",
      inputSchema: {
        path: z.string().min(1).describe("Directory path on the host (absolute path or ~/...)."),
        recursive: z.boolean().optional().describe("Recurse into subdirectories (default false)."),
        maxEntries: z.number().int().min(1).max(MAX_ENTRIES_CAP).optional()
          .describe(`Maximum entries to return (default ${DEFAULT_MAX_ENTRIES}, max ${MAX_ENTRIES_CAP}).`),
        includeHidden: z.boolean().optional().describe("Include dotfiles and dot-directories (default false)."),
      },
      handler: listDirectory,
    },
    {
      name: "read_file",
      description: "Read a local file on the host machine (absolute path or ~/...). "
        + "Returns an MCP image block for supported images (png, jpeg, webp, gif) in auto/image mode, "
        + "UTF-8 text for text files, or base64 for binary files and chunked downloads via offset/maxBytes.",
      inputSchema: {
        path: z.string().min(1).describe("File path on the host (absolute path or ~/...)."),
        encoding: z.enum(["auto", "utf8", "base64", "image"]).optional()
          .describe("Output encoding (default auto: image block for full png/jpeg/webp/gif, utf8 for text, base64 for binary or partial reads)."),
        offset: z.number().int().min(0).optional().describe("Byte offset to start reading from (default 0)."),
        maxBytes: z.number().int().min(1).max(maxBytesCap).optional()
          .describe(`Maximum bytes to read (default ${defaultMaxBytes}, max ${maxBytesCap}).`),
      },
      handler: readLocalFile,
    },
  ];
}
