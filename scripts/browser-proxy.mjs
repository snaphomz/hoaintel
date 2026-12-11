#!/usr/bin/env node
// A local front door for the deployed stack, so the app can be driven in a real browser.
//
// The browser cannot talk to the Floci API Gateway directly: the endpoint is a name that routes by Host
// header, and the API requires a bearer token the page has no way to obtain. This server is the
// smallest thing that solves both — it serves the built SPA from dist/web, forwards `/api/*` to the
// deployed controller with the token attached, and forwards `/s3/*` to the storage endpoint so a
// presigned URL works from the page's own origin.
//
// The S3 forwarding is a local necessity, not a design choice: Chrome refuses a request from the page
// to a private address (`ERR_BLOCKED_BY_ORB`), and the controller's presigned URLs carry the
// emulator's docker-bridge name. In production those URLs point at S3 itself and need no help.
//
// It is a development tool. Nothing in the application knows it exists, and it is not part of any
// deployment.
//
//   HOAINTEL_API_URL=http://…execute-api.us-east-1.localhost:4566 \
//   HOAINTEL_S3_ORIGIN=http://172.17.0.1:4566 \
//   HOAINTEL_TOKEN=<token> node scripts/browser-proxy.mjs [port]
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

/** Local settings, kept out of git: HOAINTEL_API_URL and HOAINTEL_TOKEN. The environment wins. */
function localEnv() {
  try {
    for (const line of readFileSync(".env.browser", "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!(key in process.env)) process.env[key] = trimmed.slice(eq + 1).trim();
    }
  } catch {
    // No file: rely on the environment.
  }
}
localEnv();

if (!process.env.HOAINTEL_API_URL) {
  console.error("HOAINTEL_API_URL is required (or put it in .env.browser).");
  process.exit(1);
}
const apiUrl = new URL(process.env.HOAINTEL_API_URL);
const s3Origin = process.env.HOAINTEL_S3_ORIGIN ? new URL(process.env.HOAINTEL_S3_ORIGIN) : null;
const token = process.env.HOAINTEL_TOKEN ?? "";
const port = Number(process.argv[2] ?? process.env.PORT ?? 8098);
const web = resolve("dist", "web");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

/** Hop-by-hop headers are the proxy's business, not the request's. */
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-authorization", "proxy-authenticate", "te", "trailer"]);

/** An absolute signed URL becomes a path on this proxy, so the page sees one origin. */
function rewriteLocation(value) {
  if (!s3Origin || typeof value !== "string") return value;
  const origin = `${s3Origin.protocol}//${s3Origin.host}`;
  return value.startsWith(origin) ? `/s3${value.slice(origin.length)}` : value;
}

function forwardTo(target, path, req, res) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (!HOP.has(lower) && lower !== "host") headers[name] = value;
  }
  // The token a browser user would carry. Injected here because this page has no way to obtain one.
  if (token) headers.authorization = `Bearer ${token}`;
  // The API Gateway routes on its own name; S3's signature covers the storage endpoint's name. Either
  // way the Host header is what the socket to Floci must carry.
  headers.host = target.host;

  const upstream = request(
    {
      host: "127.0.0.1",
      port: Number(target.port || 4566),
      family: 4,
      method: req.method,
      path,
      headers,
    },
    (answer) => {
      const out = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (HOP.has(name.toLowerCase())) continue;
        out[name] = name.toLowerCase() === "location" ? rewriteLocation(value) : value;
      }

      // An SVG document names the page image by a signed URL, so the body needs the same rewrite.
      if (String(answer.headers["content-type"] ?? "").startsWith("image/svg+xml") && s3Origin) {
        const chunks = [];
        answer.on("data", (chunk) => chunks.push(chunk));
        answer.on("end", () => {
          const origin = `${s3Origin.protocol}//${s3Origin.host}`;
          const body = Buffer.concat(chunks).toString("utf8").split(origin).join("");
          delete out["content-length"];
          res.writeHead(answer.statusCode ?? 502, out);
          res.end(body.replace(/\/(hoaintel-)/g, "/s3/$1"));
        });
        return;
      }

      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
    },
  );
  upstream.on("error", (error) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `proxy: ${error.message}` }));
  });
  req.pipe(upstream);
}

function serveStatic(req, res) {
  const path = (req.url ?? "/").split("?")[0];
  const candidate = normalize(join(web, path === "/" ? "/index.html" : path));
  if (!candidate.startsWith(web)) {
    res.writeHead(403);
    return res.end();
  }
  const file = existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(web, "index.html");
  if (!existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("dist/web is missing: run npm run build:web first");
  }
  res.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  createReadStream(file).pipe(res);
}

createServer((req, res) => {
  const url = req.url ?? "";
  if (url.startsWith("/api/")) return forwardTo(apiUrl, url, req, res);
  // A rewritten signed URL: its path is the object key and its query is the signature, both intact.
  if (url.startsWith("/s3/") && s3Origin) return forwardTo(s3Origin, url.slice(3), req, res);
  return serveStatic(req, res);
}).listen(port, "127.0.0.1", () => {
  console.log(
    `browser proxy on http://127.0.0.1:${port} -> api ${apiUrl.host}${s3Origin ? `, s3 ${s3Origin.host}` : ""}${token ? ", token attached" : ", no token"}`,
  );
});
