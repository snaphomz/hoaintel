// HOAIntel progressive document review — one process, no cloud services.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { accessPolicy, isDemoLanding, type AccessPolicy } from "./access.js";
import { apiKeys, config } from "./config.js";
import { deliver, validAddress } from "./email.js";
import {
  activeCount,
  claimPageRead,
  createJobDirectory,
  emit,
  expireRuns,
  failDocument,
  finishJob,
  jobs,
  publicFile,
  render,
  releasePageRead,
  schedulePump,
  snapshot,
  startDeep,
  writeUpload,
  type Job,
  type JobFile,
} from "./jobs.js";
import { pageSvg, renderWholePage } from "./snippet.js";

// ---------------------------------------------------------------- transport

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (status === 204) {
    res.writeHead(status);
    res.end();
    return;
  }
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) {
      throw Object.assign(new Error("Upload is larger than the limit"), { status: 413 });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const contentType = (path: string): string => TYPES[extname(path)] ?? "application/octet-stream";

// ------------------------------------------------------------------- routes

function jobOr404(res: ServerResponse, id: string, owner: string): Job | undefined {
  const job = jobs.get(id);
  if (job?.owner === owner) return job;
  sendJson(res, 404, { error: "Unknown job" });
  return undefined;
}

async function servePage(
  res: ServerResponse,
  job: Job,
  type: string,
  renderPage: () => Promise<string | Buffer>,
): Promise<void> {
  if (!claimPageRead()) {
    sendJson(res, 429, { error: "Page rendering is busy. Try again shortly." });
    return;
  }
  job.inFlight++;
  try {
    const page = await renderPage();
    res.writeHead(200, {
      "content-type": type,
      "content-length": Buffer.byteLength(page),
      "cache-control": "private, max-age=3600",
    });
    res.end(page);
  } catch {
    sendJson(res, 502, { error: "The source page could not be rendered" });
  } finally {
    job.inFlight--;
    releasePageRead();
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  owner: string,
  policy: AccessPolicy,
  takeDemoReview: () => boolean,
): Promise<void> {
  const { pathname } = url;
  const maxActiveJobs = policy.demo ? Math.min(config.maxActiveJobs, 2) : config.maxActiveJobs;

  if (req.method === "POST" && pathname === "/api/jobs") {
    const body = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}") as {
      files?: unknown;
      options?: { failOpenai?: boolean };
    };
    const files = Array.isArray(body?.files)
      ? (body.files as { name?: unknown; size?: unknown }[])
      : [];
    if (!files.length || files.length > config.maxFiles) {
      return sendJson(res, 400, { error: `Upload 1–${config.maxFiles} PDF files` });
    }
    if (
      files.some(
        (file) =>
          typeof file?.name !== "string" ||
          !file.name.trim() ||
          file.name.length > 240 ||
          !Number.isSafeInteger(file.size) ||
          (file.size as number) <= 0 ||
          (file.size as number) > config.maxFile,
      )
    ) {
      return sendJson(res, 400, { error: `Each PDF must be under ${Math.round(config.maxFile / 1024 / 1024)} MiB` });
    }
    const names = files.map((file) => file.name as string);
    if (new Set(names).size !== names.length) return sendJson(res, 400, { error: "Duplicate filenames" });
    if (names.some((name) => /[\u0000-\u001F]/.test(name))) {
      return sendJson(res, 400, { error: "A filename contains control characters" });
    }
    if (activeCount() >= maxActiveJobs || jobs.size >= config.maxRetainedJobs) {
      return sendJson(res, 429, { error: "Review capacity is full. Try again later." });
    }
    if (policy.demo && !takeDemoReview()) {
      return sendJson(res, 429, { error: "The demo review limit has been reached. Try again later." });
    }

    const id = randomUUID();
    const directory = join(config.runsDir, id);
    const job: Job = {
      id,
      directory,
      owner,
      active: true,
      expiresAt: Date.now() + config.uploadTtlMs,
      inFlight: 0,
      retries: 0,
      sealed: false,
      pumping: false,
      clients: new Set(),
      sections: [],
      deep: { status: "idle" },
      apiKeyOverride: !policy.restricted && body.options?.failOpenai ? "sk-invalid-for-test" : undefined,
      files: files.map((file, index) => ({
        index,
        // The name is cited in the report, so it stays exactly as the buyer sent it.
        // Only the copy on disk is sanitised.
        name: file.name as string,
        size: file.size as number,
        status: "awaiting",
        path: null,
        timings: {},
      })),
    };
    jobs.set(id, job);
    try {
      await createJobDirectory(job);
    } catch (error) {
      jobs.delete(id);
      throw error;
    }
    return sendJson(res, 202, { id });
  }

  const fileRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/file\/(\d+)$/.exec(pathname);
  if (req.method === "PUT" && fileRoute) {
    const job = jobOr404(res, fileRoute[1] as string, owner);
    if (!job) return;
    const file = job.files[Number(fileRoute[2])] as JobFile | undefined;
    if (!file) return sendJson(res, 404, { error: "Unknown file index" });
    if (job.sealed || file.status !== "awaiting") return sendJson(res, 409, { error: "This upload is closed" });

    file.status = "uploading";
    job.inFlight++;
    try {
      const bytes = await readBody(req, file.size);
      if (bytes.length !== file.size || bytes.length < 5 || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
        failDocument(job, file, "The upload did not match the declared PDF.");
        return sendJson(res, 400, { error: file.error });
      }
      file.path = await writeUpload(job, file, bytes);
      file.status = "queued";
      job.expiresAt = Date.now() + config.uploadTtlMs;
      emit(job, "doc", { index: file.index, status: "queued" });
      return sendJson(res, 204, {});
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      failDocument(
        job,
        file,
        status === 413 ? "The upload is larger than declared." : "The upload did not complete.",
      );
      return sendJson(res, status, { error: file.error });
    } finally {
      job.inFlight--;
      schedulePump(job);
    }
  }

  const sealRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/seal$/.exec(pathname);
  if (req.method === "POST" && sealRoute) {
    const job = jobOr404(res, sealRoute[1] as string, owner);
    if (!job) return;
    if (job.sealed) return sendJson(res, 200, { ok: true });
    job.sealed = true;
    for (const file of job.files) {
      if (file.status === "awaiting") {
        file.status = "error";
        file.error = "This file was never uploaded.";
        emit(job, "doc:error", {
          index: file.index,
          message: file.error,
          coverage: file.coverage,
          includedInReview: false,
        });
      }
    }
    schedulePump(job);
    return sendJson(res, 200, { ok: true });
  }

  const eventsRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/events$/.exec(pathname);
  if (req.method === "GET" && eventsRoute) {
    const job = jobOr404(res, eventsRoute[1] as string, owner);
    if (!job) return;
    if (job.clients.size >= config.maxEventClients) {
      return sendJson(res, 429, { error: "Too many viewers for this job" });
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");
    job.clients.add(res);
    snapshot(job, res);
    res.on("close", () => job.clients.delete(res));
    return;
  }

  const reportRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/report\.pdf$/.exec(pathname);
  if (req.method === "GET" && reportRoute) {
    const job = jobOr404(res, reportRoute[1] as string, owner);
    if (!job) return;
    const pdf = job.deep.export?.path;
    if (!pdf) return sendJson(res, 404, { error: "The report is not ready" });
    const info = await stat(pdf).catch(() => null);
    if (!info) return sendJson(res, 404, { error: "The report is unavailable" });
    res.writeHead(200, {
      "content-type": "application/pdf",
      "content-length": info.size,
      "content-disposition": 'inline; filename="hoaintel-review.pdf"',
    });
    const stream = createReadStream(pdf);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
    return;
  }

  const analysisRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/analysis\.json$/.exec(pathname);
  if (req.method === "GET" && analysisRoute) {
    const job = jobOr404(res, analysisRoute[1] as string, owner);
    if (!job) return;
    if (!job.deep.report) return sendJson(res, 404, { error: "The review is not ready" });
    return sendJson(res, 200, {
      report: job.deep.report,
      citations: job.deep.citations,
      coverage: job.deep.coverage,
      files: job.files.map(publicFile),
    });
  }

  // The citation's page, as printed, with the passage marked.
  const snippetRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/document\/(\d+)\/point\/(\d+)\/page\.svg$/.exec(pathname);
  if (req.method === "GET" && snippetRoute) {
    const job = jobOr404(res, snippetRoute[1] as string, owner);
    if (!job) return;
    const file = job.files[Number(snippetRoute[2])];
    if (!file || file.status !== "ready" || !file.result) {
      return sendJson(res, 404, { error: "That document is not ready" });
    }
    const point = file.result.points[Number(snippetRoute[3])];
    if (!point) return sendJson(res, 404, { error: "Unknown point" });
    if (!point.page) return sendJson(res, 404, { error: "This point does not cite a page" });
    if (point.page > (file.coverage?.pages_total ?? 0)) {
      return sendJson(res, 404, { error: "The cited page does not exist" });
    }
    return servePage(res, job, "image/svg+xml; charset=utf-8", () =>
      pageSvg({
        path: file.path as string,
        page: point.page as number,
        // The highlight is a locator, not a claim: the fuzzy matcher finds the passage on the
        // page even when the quotation check could not confirm the exact string, and the point
        // itself says whether the source was confirmed.
        quote: point.quote && point.quote.length <= 1200 ? point.quote : "",
        cacheDirectory: join(job.directory, "pages"),
      }),
    );
  }

  const pageImageRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/document\/(\d+)\/page\/(\d+)$/.exec(pathname);
  if (req.method === "GET" && pageImageRoute) {
    const job = jobOr404(res, pageImageRoute[1] as string, owner);
    if (!job) return;
    const file = job.files[Number(pageImageRoute[2])];
    const page = Number(pageImageRoute[3]);
    if (
      !file?.path ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > config.maxPages ||
      page > (file.coverage?.pages_total ?? 0)
    ) {
      return sendJson(res, 404, { error: "Unknown source page" });
    }
    return servePage(res, job, "image/png", () => renderWholePage(file.path as string, page));
  }

  const retryRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/deep\/retry$/.exec(pathname);
  if (req.method === "POST" && retryRoute) {
    const job = jobOr404(res, retryRoute[1] as string, owner);
    if (!job) return;
    const retryPdf = job.deep.export?.status === "error";
    const retryAnalysis = job.deep.status === "error" && job.files.some((file) => file.document);
    if (job.active || (!retryPdf && !retryAnalysis)) {
      return sendJson(res, 409, { error: "This review cannot be retried now" });
    }
    if (activeCount() >= maxActiveJobs || job.retries >= config.maxRetries) {
      return sendJson(res, 429, { error: "Retry capacity is unavailable" });
    }
    if (policy.demo && !retryPdf && !takeDemoReview()) {
      return sendJson(res, 429, { error: "The demo review limit has been reached. Try again later." });
    }
    job.retries++;
    job.active = true;
    if (retryAnalysis) job.deep = { status: "idle" };
    const attempt = retryPdf ? render(job) : startDeep(job);
    void attempt.finally(() => finishJob(job));
    return sendJson(res, 202, { ok: true });
  }

  const emailRoute = /^\/api\/jobs\/([a-f0-9-]{36})\/email$/.exec(pathname);
  if (req.method === "POST" && emailRoute) {
    const job = jobOr404(res, emailRoute[1] as string, owner);
    if (!job) return;
    if (policy.demo) return sendJson(res, 403, { error: "Email delivery is disabled in the demo." });
    const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}") as { to?: unknown };
    if (!validAddress(body?.to)) return sendJson(res, 400, { error: "Enter a valid email address" });
    const pdf = job.deep.export?.path;
    if (!pdf) return sendJson(res, 409, { error: "The report is not ready yet" });
    const ready = job.files.filter((file) => file.document).length;
    if (job.emailSending || (job.emailAttempts ?? 0) >= 3) {
      return sendJson(res, 429, { error: "Email delivery limit reached" });
    }
    job.emailAttempts = (job.emailAttempts ?? 0) + 1;
    job.emailSending = true;
    job.inFlight++;
    const outcome = await deliver({
      directory: job.directory,
      to: body.to.trim(),
      subject: `HOAIntel review — ${ready} document${ready === 1 ? "" : "s"}`,
      body: [
        "Your HOAIntel review is attached.",
        "",
        `Documents read: ${ready}`,
        `Report: /api/jobs/${job.id}/report.pdf`,
        "",
        "This reads the documents and cannot inspect the property. It is not legal advice.",
      ].join("\n"),
      pdfPath: pdf,
      filename: "hoaintel-review.pdf",
    }).finally(() => {
      job.emailSending = false;
      job.inFlight--;
    });
    return sendJson(res, 200, { delivered: outcome.delivered, reason: outcome.reason });
  }

  return sendJson(res, 404, { error: "Not found" });
}

async function serveStatic(res: ServerResponse, path: string, demo: boolean): Promise<void> {
  const resolved = normalize(path);
  const webDir = resolve(config.webDir);
  if (resolved !== webDir && !resolved.startsWith(webDir + sep)) {
    return sendJson(res, 403, { error: "Forbidden" });
  }
  try {
    const file = await readFile(resolved);
    const data = demo && resolved === join(webDir, "index.html")
      ? Buffer.from(file.toString("utf8").replace("<html", '<html data-hoaintel-demo="true"'))
      : file;
    res.writeHead(200, { "content-type": contentType(resolved), "content-length": data.length });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

// -------------------------------------------------------------------- server

async function serveWeb(req: IncomingMessage, res: ServerResponse, url: URL, demo: boolean): Promise<boolean> {
  if (req.method !== "GET" || url.pathname.startsWith("/api/")) return false;
  const candidate = resolve(join(config.webDir, normalize(url.pathname)));
  try {
    const info = await stat(candidate);
    if (info.isFile()) {
      await serveStatic(res, candidate, demo);
      return true;
    }
  } catch {
    // Fall through to the app shell.
  }
  await serveStatic(res, join(config.webDir, "index.html"), demo);
  return true;
}

/** The request handler, without a socket. Exported so a test can drive it directly. */
export function createHandler(policy: AccessPolicy): (req: IncomingMessage, res: ServerResponse) => void {
  let quotaHour = -1;
  let reviewStarts = 0;
  const takeDemoReview = (): boolean => {
    const hour = Math.floor(Date.now() / 3_600_000);
    if (hour !== quotaHour) {
      quotaHour = hour;
      reviewStarts = 0;
    }
    if (reviewStarts >= 4) return false;
    reviewStarts++;
    return true;
  };
  return (req, res) => {
  void (async () => {
    if (req.method === "GET" && req.url === "/health") return sendJson(res, 200, { ok: true });

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
    } catch {
      return sendJson(res, 400, { error: "Invalid request" });
    }

    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");

    let owner = policy.requestOwner(req, url);
    const acceptableOrigin = !req.headers.origin;
    if (!owner && policy.demo && acceptableOrigin && isDemoLanding(req, url)) {
      const session = policy.demo.issue();
      owner = session.owner;
      res.setHeader("set-cookie", session.cookie);
    }
    if (!owner) return sendJson(res, 401, { error: "Authentication required" });

    if (await serveWeb(req, res, url, Boolean(policy.demo))) return;
    await handle(req, res, url, owner, policy, takeDemoReview);
  })().catch((error: { headersSent?: boolean; status?: number; message?: string } & Error) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof SyntaxError) return sendJson(res, 400, { error: "Invalid JSON" });
    const status = error.status ?? 500;
    return sendJson(res, status, { error: status === 500 ? "Internal error" : error.message });
  });
  };
}

// ---------------------------------------------------------------- lifecycle

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1] as string).href;

if (isMain) {
  const policy = accessPolicy(config.host);
  const server = createServer(createHandler(policy));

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

  setInterval(() => {
    void expireRuns().catch(() => console.error("Could not expire stored jobs"));
  }, 60_000).unref();

  await mkdir(config.runsDir, { recursive: true }).catch(() => {});
  await expireRuns();

  server.listen(config.port, config.host, () => {
    console.log(`HOAIntel demo http://${config.host}:${config.port}`);
    console.log(`  quick pass   ${config.quickModel}`);
    console.log(`  deep pass    ${config.deepModel}`);
    console.log(`  access       ${policy.demo ? "anonymous demo sessions" : policy.restricted ? "authenticated reverse proxy" : "local browser"}`);
    console.log(`  provider     ${config.provider}`);
    console.log(`  runs         ${config.runsDir}`);
    if (config.useGateway) {
      console.log(`  gateway key  ${process.env.FREEAIAPI_KEY ? "set" : "MISSING"}`);
    } else {
      console.log(`  openai key   ${apiKeys.openai() ? "set" : "MISSING"}`);
      console.log(`  anthropic    ${apiKeys.anthropic() ? "set" : "MISSING"}`);
    }
  });
}
