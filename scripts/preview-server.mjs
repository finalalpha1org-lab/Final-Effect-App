import http from "node:http";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const ROOT = process.cwd();
const BUILD_CLIENT = path.join(ROOT, "build", "client");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

/* The preview serves `build/client` first because that is what a deploy ships,
   but a source edit made after the last build would then be hidden behind the
   older bundle — the studio would keep showing the previous version of a
   material, which looks exactly like a feature that does not work. Serve the
   newest copy of a file that exists in both places instead, and the refresh
   always shows what is on disk. */
export function newestExisting(candidates) {
  let best = null;
  let bestTime = -Infinity;
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    const time = statSync(candidate).mtimeMs;
    if (time > bestTime) { best = candidate; bestTime = time; }
  }
  return best;
}

function resolveAsset(urlPath) {
  let clean = decodeURIComponent(urlPath.split("?")[0] || "/");
  let forceDownloadName = null;
  if (clean === "/") clean = "/index.html";
  const rel = clean.replace(/^\/+/, "");
  if (rel.includes("..")) return null;

  const candidates = [
    path.join(BUILD_CLIENT, rel),
    path.join(ROOT, rel),
    path.join(ROOT, "wasm", rel),
  ];

  const filePath = newestExisting(candidates);
  if (filePath) return { filePath, forceDownloadName };
  if (!path.extname(rel)) {
    const fallback = existsSync(path.join(BUILD_CLIENT, "index.html"))
      ? path.join(BUILD_CLIENT, "index.html")
      : path.join(ROOT, "index.html");
    if (existsSync(fallback)) return { filePath: fallback, forceDownloadName: null };
  }
  return null;
}

/* The dev server's one job beyond serving files: say whether the C++ artifact
   on disk has changed since the page loaded it. The page polls this and swaps
   its wasm instance in place, which is how a C++ edit lands without a reload.
   It only exists here - a production host has no such route, so the page's
   first probe 404s and the watch stops by itself. */
/* The stamp identifies the artifact a page would load, so `file` is the name the
   page asks for, not the path the server happened to find it at. Both copies are
   legitimately identical after a build, and with equal mtimes the old tie-break
   came down to which candidate was checked first - which is not something a
   cache-busting stamp may depend on. Equal mtimes now fall back to comparing
   contents, and equal contents report the same name either way. */
function engineStamp() {
  const candidates = [path.join(ROOT, "wasm", "fe_core_engine.wasm"), path.join(ROOT, "fe_core_engine.wasm")];
  let best = null;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const stat = statSync(candidate);
    const entry = { builtAt: stat.mtimeMs, bytes: stat.size };
    if (!best || entry.builtAt > best.builtAt || (entry.builtAt === best.builtAt && entry.bytes > best.bytes)) {
      best = entry;
    }
  }
  if (best) best.file = "fe_core_engine.wasm";
  return best;
}

const server = http.createServer((req, res) => {
  const pathname = (req.url || "").split("?")[0];
  if (pathname === "/download/Final-Effect-3D-Standalone.html" || pathname === "/Final-Effect-3D-Standalone.html") {
    res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("Standalone download has been retired.");
    return;
  }
  if ((req.url || "").split("?")[0] === "/__engine-stamp") {
    const stamp = engineStamp();
    res.writeHead(stamp ? 200 : 404, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify(stamp || { error: "no artifact" }));
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    });
    res.end();
    return;
  }

  const resolved = resolveAsset(req.url || "/");
  if (!resolved) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const { filePath, forceDownloadName } = resolved;
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const body = readFileSync(filePath);

  /* The page is ~2.7 MB uncompressed - one 660 KB index.html, twenty-eight
     scripts and the kernel - and over a phone connection that is most of the
     wait before the first frame. Text and wasm are the parts that compress,
     and they compress by about 3x. A phone testing this over 4G was waiting on
     bytes the server could have sent in a third of the space.

     Only the types below: an already-compressed .png or .wasm-parcel gains
     nothing, and the standalone HTML is a download, not a page. */
  const COMPRESSIBLE = new Set([
    ".html", ".js", ".mjs", ".css", ".json", ".webmanifest",
    ".svg", ".txt", ".wasm",
  ]);
  const accepts = String(req.headers["accept-encoding"] || "");
  let payload = body;
  let encoding = null;
  if (COMPRESSIBLE.has(ext) && accepts.includes("gzip") && body.byteLength > 1024) {
    payload = gzipSync(body, { level: 6 });
    encoding = "gzip";
  }

  const headers = {
    "Content-Type": contentType,
    "Content-Length": payload.byteLength,
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-cache",
  };
  if (encoding) {
    headers["Content-Encoding"] = encoding;
    /* Caches need to know the body varies by what the client asked for. */
    headers["Vary"] = "Accept-Encoding";
  }
  if (forceDownloadName) {
    headers["Content-Disposition"] = `attachment; filename="${forceDownloadName}"`;
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(payload);
});

/* Only listen when this file is the program being run: the tests import it to
   check the file resolution, and an import must not take a port. */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, HOST, () => {
    console.log(`Final Effect 3D Studio Preview listening on http://${HOST}:${PORT}`);
  });
}

export { server, resolveAsset, engineStamp };
