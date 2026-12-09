// HOAIntel progressive demo — one local process, no cloud services.
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { classify, extractPageTexts, MIN_TEXT_CHARS, pdfInfo } from "./lib/extract.mjs";
import { runQuick } from "./lib/quick.mjs";
import { runDeep, verify } from "./lib/deep.mjs";
import { renderBuyerPdf, writeRunDirectory } from "./lib/export.mjs";
import { deliver, validAddress } from "./lib/email.mjs";
import { pageSvg, renderWholePage } from "./lib/snippet.mjs";
import { loadEnv, round, safeName, sseFrame } from "./lib/util.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, "public");

const HOST = process.env.HOST ?? "127.0.0.1";
const argPort = process.argv[2] ? Number(process.argv[2]) : undefined;
const PORT = Number(process.env.PORT ?? argPort ?? 8099);
const MAX_FILE = 12 * 1024 * 1024;
const MAX_FILES = 8;
const DOC_TIMEOUT_MS = Number(process.env.DOC_TIMEOUT_MS ?? 45_000);
const MIXED_VISION_PAGES = Number(process.env.MIXED_VISION_PAGES ?? 0);
const MAX_VISION_PAGES = Number(process.env.MAX_VISION_PAGES ?? 10);

const jobs = new Map();

await loadEnv(process.env.HOAINTEL_ENV_FILE ?? join(HERE, ".env"));

const RUNS = process.env.HOAINTEL_RUNS_DIR ? resolve(process.env.HOAINTEL_RUNS_DIR) : join(HERE, "runs");
const provider = process.env.AI_PROVIDER || (process.env.FREEAIAPI_KEY?.trim() ? "freeaiapi" : "direct");
if (provider !== "direct" && provider !== "freeaiapi") throw new Error("AI_PROVIDER must be direct or freeaiapi");
const useGateway = provider === "freeaiapi";
const gatewayKey = process.env.FREEAIAPI_KEY?.trim();
const quickModel = process.env.QUICK_MODEL ?? (useGateway ? "openai/gpt-6.2-sol" : "gpt-4o-mini");
const deepModel = useGateway ? "anthropic/claude-haiku-5.5" : process.env.DEEP_MODEL ?? "claude-sonnet-5-5";
const apiKey = {
  openai: () => useGateway ? gatewayKey : process.env.OPENAI_API_KEY ?? process.env.HOAINTEL_OPENAI_API_KEY,
  anthropic: () => useGateway ? gatewayKey : process.env.ANTHROPIC_API_KEY ?? process.env.HOAINTEL_API_KEY,
};

// ---------------------------------------------------------------- transport

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Upload is larger than the limit");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const contentType = (path) =>
  ({ ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" })[extname(path)] ??
  "application/octet-stream";

// -------------------------------------------------------------------- events

function emit(job, event, data) {
  const frame = sseFrame(event, data);
  for (const client of job.clients) {
    try {
      client.write(frame);
    } catch {
      job.clients.delete(client);
    }
  }
}

const publicFile = (file) => ({
  index: file.index,
  name: file.name,
  size: file.size,
  status: file.status,
  error: file.error ?? null,
});

function snapshot(job, res) {
  res.write(sseFrame("job", { id: job.id, files: job.files.map(publicFile), quickModel, deepModel }));
  for (const file of job.files) {
    res.write(sseFrame("doc", { index: file.index, status: file.status, detail: file.detail }));
    if (file.status === "ready") {
      res.write(
        sseFrame("doc:ready", { index: file.index, result: file.result, timings: file.timings, coverage: file.coverage }),
      );
    }
    if (file.status === "error") res.write(sseFrame("doc:error", { index: file.index, message: file.error }));
  }
  const deep = job.deep;
  if (deep.status === "running") {
    res.write(sseFrame("deep", { status: "started" }));
    for (const section of job.sections) res.write(sseFrame("deep:section", { section }));
  } else if (deep.status === "ready" || deep.status === "done") {
    if (deep.citations) {
      res.write(
        sseFrame("deep:ready", {
          report: deep.report,
          citations: {
            confirmed: deep.citations.confirmed,
            total: deep.citations.total,
            items: deep.citations.items,
            visionItems: deep.citations.visionItems,
          },
          usage: deep.usage,
          ms: deep.ms,
        }),
      );
    }
    if (deep.status === "done") res.write(sseFrame("done", { pdf: `/api/jobs/${job.id}/report.pdf`, exportMs: deep.exportMs }));
  } else if (deep.status === "error") {
    res.write(sseFrame("deep:error", { message: deep.error }));
  } else if (deep.status === "skipped") {
    res.write(sseFrame("deep:error", { message: deep.reason }));
  }
}

// ------------------------------------------------------------------ pipeline

function setStatus(job, file, status, detail) {
  if (file.abandoned) return;
  file.status = status;
  file.detail = detail;
  emit(job, "doc", { index: file.index, status, detail });
}

async function processOne(job, file) {
  const started = performance.now();
  const timings = {};
  try {
    setStatus(job, file, "extracting", "reading the text layer");

    const extractStart = performance.now();
    const info = await pdfInfo(file.path);
    const texts = await extractPageTexts(file.path, info.pages);
    const pages = texts.map((text, index) => ({
      page: index + 1,
      text,
      chars: text.replace(/\s/g, "").length,
    }));
    timings.extractMs = round(performance.now() - extractStart);

    const plan = classify(pages, { mixedVisionPages: MIXED_VISION_PAGES, maxVisionPages: MAX_VISION_PAGES });
    setStatus(job, file, "reading", plan.mode === "vision" ? "no text layer; reading page images" : "");

    const quickStart = performance.now();
    const { result, usage } = await runQuick({
      apiKey: job.apiKeyOverride ?? apiKey.openai(),
      useGateway,
      model: quickModel,
      file,
      plan,
      onStage: ({ status, detail }) => setStatus(job, file, status, detail),
      onPoint: (point, index) => emit(job, "doc:point", { index: file.index, pointIndex: index, point }),
    });
    timings.quickMs = round(performance.now() - quickStart);

    // Page numbers are a fact about the file, so they come from pdfinfo, not the model.
    result.coverage.pages_total = pages.length;
    result.coverage.pages_read = pages.length - plan.skippedPages.length;

    const visionText = new Map(result.page_texts.map((entry) => [entry.page, entry.text]));
    const visionPages = new Set(result.vision_pages);
    const skipped = new Set(result.skipped_pages);
    const deepPages = pages.map((page) => {
      if (page.chars >= MIN_TEXT_CHARS) {
        return { page: page.page, route: "native", text: page.text, flags: [] };
      }
      if (visionPages.has(page.page)) {
        const text = visionText.get(page.page) ?? "";
        return {
          page: page.page,
          route: text ? "vision" : "empty",
          text,
          flags: text ? ["vision_read"] : ["no_text"],
        };
      }
      if (page.text && !skipped.has(page.page)) {
        return { page: page.page, route: "native", text: page.text, flags: ["short_text"] };
      }
      return { page: page.page, route: "empty", text: "", flags: ["no_text"] };
    });

    file.document = { filename: file.name, pages: deepPages };
    file.result = result;
    file.coverage = result.coverage;
    file.timings = { ...timings, totalMs: round(performance.now() - started) };
    file.usage = usage;
    if (file.abandoned) return;
    setStatus(job, file, "ready", "");
    emit(job, "doc:ready", {
      index: file.index,
      result,
      timings: file.timings,
      coverage: result.coverage,
      usage,
    });
  } catch (error) {
    timings.totalMs = round(performance.now() - started);
    file.timings = timings;
    file.error = error?.message ?? "The document could not be read";
    emit(job, "doc:error", { index: file.index, message: file.error });
    file.status = "error";
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function pump(job) {
  if (job.pumping) return;
  job.pumping = true;
  try {
    for (;;) {
      const next = job.files.find((file) => file.status === "queued");
      if (!next) break;
      await withTimeout(
        processOne(job, next),
        DOC_TIMEOUT_MS,
        `This document passed the ${Math.round(DOC_TIMEOUT_MS / 1000)} second budget before it finished`,
      ).catch((error) => {
        // The call may still be in flight; ignore anything it reports later.
        next.abandoned = true;
        next.status = "error";
        next.error = error?.message ?? "Document timed out";
        emit(job, "doc:error", { index: next.index, message: next.error });
      });
    }
    const awaiting = job.files.some((file) => file.status === "awaiting");
    const allDone = job.files.every((file) => file.status === "ready" || file.status === "error");
    if (allDone && !awaiting) await startDeep(job);
  } finally {
    job.pumping = false;
  }
}

async function startDeep(job) {
  if (job.deep.status !== "idle") return;
  const ready = job.files.filter((file) => file.status === "ready" && file.document);
  if (!ready.length) {
    job.deep = { status: "skipped", reason: "No document could be read, so there is nothing to review." };
    emit(job, "deep:error", { message: job.deep.reason });
    return;
  }
  if (!apiKey.anthropic()) {
    job.deep = { status: "error", error: `${useGateway ? "FREEAIAPI_KEY" : "ANTHROPIC_API_KEY"} is not set, so the deep review cannot run.` };
    emit(job, "deep:error", { message: job.deep.error });
    return;
  }

  job.deep = { status: "running" };
  job.sections = [];
  emit(job, "deep", { status: "started" });
  const started = performance.now();

  try {
    const documents = ready.map((file) => file.document);
    const quickResults = ready.map((file) => ({ name: file.name, result: file.result }));
    const deepIsOpenAI = deepModel.startsWith("gpt-") || deepModel.startsWith("openai/");
    const { report, usage } = await runDeep({
      apiKey: deepIsOpenAI ? apiKey.openai() : apiKey.anthropic(),
      useGateway,
      model: deepModel,
      documents,
      quickResults,
      onSection: (section) => {
        job.sections.push(section);
        emit(job, "deep:section", { section });
      },
    });
    const citations = verify(report, documents);
    const ms = round(performance.now() - started);

    job.deep = { status: "ready", report, citations, usage, ms };
    emit(job, "deep:ready", {
      report,
      citations: {
        confirmed: citations.confirmed,
        total: citations.total,
        items: citations.items,
        visionItems: citations.visionItems,
      },
      usage,
      ms,
    });

    await render(job, { report, documents, citations, quickResults, usage, ms });
  } catch (error) {
    job.deep = { status: "error", error: error?.message ?? "The deep review failed", ms: round(performance.now() - started) };
    console.error(`deep review failed after ${(job.deep.ms / 1000).toFixed(1)}s: ${job.deep.error}`);
    emit(job, "deep:error", { message: job.deep.error });
  }
}

async function render(job, { report, documents, citations, quickResults, usage, ms }) {
  const runDirectory = join(job.directory, "export");
  try {
    await writeRunDirectory({
      directory: runDirectory,
      report,
      documents,
      citations: citations.items,
      metrics: {
        timings: { deepMs: ms },
        usage,
        citationsSummary: {
          confirmed: citations.confirmed,
          total: citations.total,
          visionRead: citations.visionItems.length,
        },
      },
      quickResults,
    });
    const output = join(job.directory, "report.pdf");
    const rendered = await renderBuyerPdf({ runDirectory, output });
    job.deep = { ...job.deep, status: "done", exportMs: rendered.stdout || "rendered", pdf: output };
    emit(job, "done", { pdf: `/api/jobs/${job.id}/report.pdf`, exportMs: rendered.stdout });
  } catch (error) {
    // The review itself succeeded; only the PDF did not. Say which.
    job.deep = { ...job.deep, status: "ready", pdfError: error.message };
    emit(job, "deep:error", { message: error.message, partial: true });
  }
}

// ------------------------------------------------------------------- routes

function jobOr404(res, id) {
  const job = jobs.get(id);
  if (!job) sendJson(res, 404, { error: "Unknown job" });
  return job;
}

async function handle(req, res, url) {
  const { pathname } = url;

  if (req.method === "GET" && pathname === "/health") return sendJson(res, 200, { ok: true });

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    return serveStatic(res, join(PUBLIC, "index.html"));
  }
  if (req.method === "GET" && /^\/(app\.js|style\.css)$/.test(pathname)) {
    return serveStatic(res, join(PUBLIC, pathname.slice(1)));
  }

  if (req.method === "POST" && pathname === "/api/jobs") {
    const body = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
    const files = Array.isArray(body.files) ? body.files : [];
    if (!files.length || files.length > MAX_FILES) return sendJson(res, 400, { error: `Upload 1–${MAX_FILES} PDF files` });
    if (files.some((file) => !file?.name || !Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_FILE)) {
      return sendJson(res, 400, { error: `Each PDF must be under ${Math.round(MAX_FILE / 1024 / 1024)} MiB` });
    }
    if (new Set(files.map((file) => file.name)).size !== files.length) {
      return sendJson(res, 400, { error: "Duplicate filenames" });
    }
    if (files.some((file) => /[\u0000-\u001F]/.test(String(file.name)))) {
      return sendJson(res, 400, { error: "A filename contains control characters" });
    }
    const id = randomUUID();
    const directory = join(RUNS, id);
    await mkdir(join(directory, "input"), { recursive: true });
    const job = {
      id,
      directory,
      createdAt: Date.now(),
      sealed: false,
      pumping: false,
      clients: new Set(),
      sections: [],
      deep: { status: "idle" },
      apiKeyOverride: body.options?.failOpenai ? "sk-invalid-for-test" : undefined,
      files: files.map((file, index) => ({
        index,
        // The name is cited in the report, so it stays exactly as the buyer sent it.
        // Only the copy on disk is sanitised.
        name: file.name,
        size: file.size,
        status: "awaiting",
        path: null,
        result: null,
        document: null,
        timings: {},
        error: null,
        detail: "",
      })),
    };
    jobs.set(id, job);
    return sendJson(res, 202, { id });
  }

  const fileRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/file\/(\d+)$/.exec(pathname);
  if (req.method === "PUT" && fileRoute) {
    const job = jobs.get(fileRoute[1]);
    if (!job) return sendJson(res, 404, { error: "Unknown job" });
    const file = job.files[Number(fileRoute[2])];
    if (!file) return sendJson(res, 404, { error: "Unknown file index" });
    if (file.status !== "awaiting") return sendJson(res, 409, { error: "This file was already uploaded" });

    const bytes = await readBody(req, MAX_FILE + 1024);
    if (bytes.length < 5 || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
      return sendJson(res, 400, { error: "That file is not a PDF" });
    }
    const path = join(job.directory, "input", `${String(file.index).padStart(2, "0")}-${safeName(file.name)}`);
    await writeFile(path, bytes);
    file.path = path;
    file.size = bytes.length;
    file.status = "queued";
    emit(job, "doc", { index: file.index, status: "queued" });
    setTimeout(() => pump(job).catch((error) => console.error("pump failed", error)), 0);
    return sendJson(res, 204, {});
  }

  const sealRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/seal$/.exec(pathname);
  if (req.method === "POST" && sealRoute) {
    const job = jobOr404(res, sealRoute[1]);
    if (!job) return;
    job.sealed = true;
    for (const file of job.files) {
      if (file.status === "awaiting") {
        file.status = "error";
        file.error = "This file was never uploaded";
        emit(job, "doc:error", { index: file.index, message: file.error });
      }
    }
    setTimeout(() => pump(job).catch((error) => console.error("pump failed", error)), 0);
    return sendJson(res, 200, { ok: true });
  }

  const eventsRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/events$/.exec(pathname);
  if (req.method === "GET" && eventsRoute) {
    const job = jobOr404(res, eventsRoute[1]);
    if (!job) return;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");
    job.clients.add(res);
    snapshot(job, res);
    req.on("close", () => job.clients.delete(res));
    return undefined;
  }

  const reportRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/report\.pdf$/.exec(pathname);
  if (req.method === "GET" && reportRoute) {
    const job = jobOr404(res, reportRoute[1]);
    if (!job) return;
    const pdf = join(job.directory, "report.pdf");
    try {
      await access(pdf);
    } catch {
      return sendJson(res, 404, { error: "The report is not ready" });
    }
    const info = await stat(pdf);
    res.writeHead(200, {
      "content-type": "application/pdf",
      "content-length": info.size,
      "content-disposition": 'inline; filename="hoaintel-review.pdf"',
    });
    return createReadStream(pdf).pipe(res);
  }

  const analysisRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/analysis\.json$/.exec(pathname);
  if (req.method === "GET" && analysisRoute) {
    const job = jobOr404(res, analysisRoute[1]);
    if (!job) return;
    if (!job.deep?.report) return sendJson(res, 404, { error: "The review is not ready" });
    return sendJson(res, 200, { report: job.deep.report, citations: job.deep.citations, files: job.files.map(publicFile) });
  }

  // The citation's page, as printed, with the passage marked.
  const snippetRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/document\/(\d+)\/point\/(\d+)\/page\.svg$/.exec(pathname);
  if (req.method === "GET" && snippetRoute) {
    const job = jobOr404(res, snippetRoute[1]);
    if (!job) return;
    const file = job.files[Number(snippetRoute[2])];
    if (!file || file.status !== "ready" || !file.result) return sendJson(res, 404, { error: "That document is not ready" });
    const point = file.result.points[Number(snippetRoute[3])];
    if (!point) return sendJson(res, 404, { error: "Unknown point" });
    if (!point.page) return sendJson(res, 404, { error: "This point does not cite a page" });
    const page = Math.min(Math.max(1, Math.trunc(point.page)), file.result.coverage.pages_total || point.page);
    try {
      const svg = await pageSvg({
        path: file.path,
        page,
        quote: point.quote ?? "",
        cacheDirectory: join(job.directory, "pages"),
      });
      res.writeHead(200, {
        "content-type": "image/svg+xml; charset=utf-8",
        "content-length": Buffer.byteLength(svg),
        "cache-control": "private, max-age=3600",
      });
      return res.end(svg);
    } catch (error) {
      return sendJson(res, 502, { error: `The page could not be rendered: ${error.message}` });
    }
  }

  const pageImageRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/document\/(\d+)\/page\/(\d+)$/.exec(pathname);
  if (req.method === "GET" && pageImageRoute) {
    const job = jobOr404(res, pageImageRoute[1]);
    if (!job) return;
    const file = job.files[Number(pageImageRoute[2])];
    if (!file || !file.path) return sendJson(res, 404, { error: "Unknown document" });
    const page = Math.max(1, Number(pageImageRoute[3]));
    const directory = join(job.directory, "snippets");
    await mkdir(directory, { recursive: true });
    const cached = join(directory, `page-${file.index}-${page}.png`);
    let png;
    try {
      png = await readFile(cached);
    } catch {
      png = await renderWholePage(file.path, page);
      await writeFile(cached, png);
    }
    res.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "private, max-age=3600" });
    return res.end(png);
  }

  const retryRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/deep\/retry$/.exec(pathname);
  if (req.method === "POST" && retryRoute) {
    const job = jobOr404(res, retryRoute[1]);
    if (!job) return;
    if (job.deep.status === "running") return sendJson(res, 409, { error: "The deep review is already running" });
    job.deep = { status: "idle" };
    job.sections = [];
    setTimeout(() => startDeep(job).catch((error) => console.error("deep retry failed", error)), 0);
    return sendJson(res, 202, { ok: true });
  }

  const emailRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/email$/.exec(pathname);
  if (req.method === "POST" && emailRoute) {
    const job = jobOr404(res, emailRoute[1]);
    if (!job) return;
    const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
    if (!validAddress(body.to)) return sendJson(res, 400, { error: "Enter a valid email address" });
    const pdf = join(job.directory, "report.pdf");
    try {
      await access(pdf);
    } catch {
      return sendJson(res, 409, { error: "The report is not ready yet" });
    }
    const files = job.files.filter((file) => file.status === "ready").length;
    const outcome = await deliver({
      directory: job.directory,
      to: body.to.trim(),
      subject: `HOAIntel review — ${files} document${files === 1 ? "" : "s"}`,
      body: [
        "Your HOAIntel review is attached.",
        "",
        `Documents read: ${files}`,
        `Report: /api/jobs/${job.id}/report.pdf`,
        "",
        "This reads the documents and cannot inspect the property. It is not legal advice.",
      ].join("\n"),
      pdfPath: pdf,
      filename: "hoaintel-review.pdf",
    });
    return sendJson(res, 200, outcome);
  }

  return sendJson(res, 404, { error: "Not found" });
}

async function serveStatic(res, path) {
  const resolved = normalize(path);
  if (!resolved.startsWith(PUBLIC)) return sendJson(res, 403, { error: "Forbidden" });
  try {
    const data = await readFile(resolved);
    res.writeHead(200, { "content-type": contentType(resolved), "content-length": data.length });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? `${HOST}:${PORT}`}`);
  handle(req, res, url).catch((error) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status = error?.status ?? 500;
    sendJson(res, status, { error: error?.message ?? "Internal error" });
  });
});

setInterval(() => {
  for (const job of jobs.values()) {
    for (const client of job.clients) {
      try {
        client.write(": ping\n\n");
      } catch {
        job.clients.delete(client);
      }
    }
  }
}, 15_000).unref();

server.listen(PORT, HOST, () => {
  console.log(`HOAIntel demo http://${HOST}:${PORT}`);
  console.log(`  quick pass   ${quickModel}`);
  console.log(`  deep pass    ${deepModel}`);
  console.log(`  runs         ${RUNS}`);
  console.log(`  provider     ${provider}`);
  if (useGateway) {
    console.log(`  gateway key  ${gatewayKey ? "set" : "MISSING"}`);
  } else {
    console.log(`  openai key   ${apiKey.openai() ? "set" : "MISSING"}`);
    console.log(`  anthropic    ${apiKey.anthropic() ? "set" : "MISSING"}`);
  }
});
