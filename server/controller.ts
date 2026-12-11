// The controller: authentication, routing, job management and lightweight storage. It never runs a
// model, never reads a PDF and never renders a page — a page is signed, not made.
//
// Every route builds its key from the verified `userId`. A job that belongs to someone else answers
// 404, not 403, because a 403 confirms that the id exists.
import { randomUUID, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { config } from "./config.js";
import { identify } from "./identify.js";
import {
  createState,
  manifestKey,
  pagePngKey,
  pageWordsKey,
  readCard,
  readState,
  statusKey,
  updateState,
} from "./job-state.js";
import { lineRects, locateQuote, type Word } from "./snippet.js";
import { Conflict, type ObjectStore } from "./store.js";

export interface UploadDescriptor {
  key: string;
  url: string;
  fields: Record<string, string>;
}

export interface ControllerDeps {
  store: ObjectStore;
  /** Presigned POST for one input object. */
  signUpload(key: string, size: number): Promise<UploadDescriptor>;
  /** Presigned GET for the report. */
  signDownload(key: string, filename?: string): Promise<string>;
  /** Start the worker. Injected so the controller can be tested without Lambda. */
  invoke(jobId: string, userId: string): Promise<void>;
  /** The built SPA, or null when this deployment has none. */
  readAsset?(path: string): Promise<{ bytes: Uint8Array; type: string } | null>;
  now?(): number;
  demo?: { uploadsPerHour: number; reviewsPerHour: number };
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
};

const JOB_ID = /^[a-f0-9-]{36}$/;

export function createController(deps: ControllerDeps) {
  const now = deps.now ?? Date.now;

  /** The job's state, but only if it belongs to this user. */
  async function owned(userId: string, jobId: string) {
    if (!JOB_ID.test(jobId)) return null;
    const found = await readState(deps.store, userId, jobId);
    return found && found.state.userId === userId ? found : null;
  }

  async function runningCount(): Promise<number> {
    return (await deps.store.list("_index/running/")).length;
  }

  // Conditional writes make the public budget shared across all controller instances.
  async function takeDemoSlot(kind: "uploads" | "reviews", limit: number): Promise<boolean> {
    const hour = Math.floor(now() / 3_600_000);
    for (let slot = 0; slot < limit; slot++) {
      try {
        await deps.store.put(`jobs/_demo_limits/${kind}/${hour}/${slot}.json`, {}, { ifNoneMatch: "*" });
        return true;
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
      }
    }
    return false;
  }

  return async function controller(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (path === "/health") return json(res, 200, { ok: true });

    // The SPA is served from the bucket; in v1 the controller is the only origin.
    if (req.method === "GET" && !path.startsWith("/api/")) {
      const asset = await deps.readAsset?.(path === "/" ? "/index.html" : path);
      if (!asset) return json(res, 404, { error: "Not found" });
      res.writeHead(200, { "content-type": asset.type, "content-length": asset.bytes.length });
      return void res.end(asset.bytes);
    }

    const create = req.method === "POST" && path === "/api/uploads";
    const job = /^\/api\/jobs\/([^/]+)(?:\/(.*))?$/.exec(path);
    const jobId = create ? randomUUID() : job?.[1];
    const identity = await identify(deps.store, req.headers, deps.demo && jobId ? { jobId, create } : undefined);
    if (!identity) return json(res, 401, { error: "Authentication required" });
    if (!jobId || !JOB_ID.test(jobId)) return json(res, 404, { error: "Not found" });
    const { userId } = identity;

    // POST /api/uploads
    if (create) {
      const raw = await readBody(req, 64 * 1024).catch(() => null);
      if (raw === null) return json(res, 413, { error: "Body too large" });
      let body: {
        files?: { name?: unknown; size?: unknown }[];
      };
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return json(res, 400, { error: "Invalid JSON" });
      }
      const files = Array.isArray(body?.files) ? body.files : [];
      if (!files.length || files.length > config.maxFiles) {
        return json(res, 400, { error: `Upload 1–${config.maxFiles} PDF files` });
      }
      const bad = files.some(
        (file) =>
          typeof file?.name !== "string" ||
          !file.name.trim() ||
          file.name.length > 240 ||
          !Number.isSafeInteger(file.size) ||
          (file.size as number) <= 0 ||
          (file.size as number) > config.maxFile,
      );
      if (bad) return json(res, 400, { error: `Each PDF must be under ${Math.round(config.maxFile / 1048576)} MiB` });

      // A visible cap beats Lambda throttling an asynchronous invocation for six hours.
      if ((await runningCount()) >= config.maxActiveJobs) {
        return json(res, 429, { error: "There are already reviews in progress. Try again in a minute." });
      }

      if (deps.demo && !(await takeDemoSlot("uploads", deps.demo.uploadsPerHour))) {
        return json(res, 429, { error: "The demo upload limit has been reached. Try again later." });
      }
      try {
        await createState(deps.store, jobId, userId, now());
      } catch {
        return json(res, 409, { error: "That upload already exists" });
      }
      const manifest = {
        jobId,
        files: files.map((file, index) => ({ index, name: file.name as string, size: file.size as number })),
      };
      await deps.store.put(manifestKey(userId, jobId), manifest);

      const uploads: UploadDescriptor[] = [];
      for (const file of manifest.files) {
        const key = `jobs/${userId}/${jobId}/inputs/document-${String(file.index).padStart(2, "0")}.pdf`;
        uploads.push(await deps.signUpload(key, file.size));
      }
      res.setHeader("cache-control", "no-store");
      return json(res, 201, { jobId, uploads, ...(identity.jobAccess ? { jobAccess: identity.jobAccess } : {}) });
    }

    const rest = job?.[2] ?? "";

    // POST /api/jobs/{id}/seal
    if (req.method === "POST" && rest === "seal") {
      const found = await owned(userId, jobId);
      if (!found) return json(res, 404, { error: "Unknown job" });
      if (found.state.status !== "uploading") return json(res, 200, { ok: true, already: true });

      // The signature constrains size and type; only content is left to check, and five bytes is
      // enough to know it is a PDF.
      const manifest = await deps.store.get<{ files: { index: number; name: string }[] }>(manifestKey(userId, jobId));
      const missing: number[] = [];
      for (const file of manifest?.value.files ?? []) {
        const key = `jobs/${userId}/${jobId}/inputs/document-${String(file.index).padStart(2, "0")}.pdf`;
        const bytes = await deps.store.getBytes(key);
        if (!bytes || Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") missing.push(file.index);
      }

      if (deps.demo && missing.length === manifest?.value.files.length) {
        return json(res, 400, { error: "Upload at least one valid PDF before sealing." });
      }
      if (deps.demo && ((await runningCount()) >= config.maxActiveJobs ||
          !(await takeDemoSlot("reviews", deps.demo.reviewsPerHour)))) {
        return json(res, 429, { error: "The demo review limit has been reached. Try again later." });
      }
      try {
        const sealedAt = new Date(now()).toISOString();
        await deps.store.put(statusKey(userId, jobId), {
          ...found.state,
          status: "queued",
          sealedAt,
          updatedAt: sealedAt,
          ...(missing.length ? { error: `Not uploaded: ${missing.join(", ")}` } : {}),
        }, { ifMatch: found.etag });
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
        return json(res, 409, { error: "The job changed while sealing. Reload to check its status." });
      }

      try {
        await deps.invoke(jobId, userId);
      } catch {
        await updateState(deps.store, userId, jobId, (state) => ({
          ...state,
          status: "failed",
          error: "The review could not be started",
        }));
        return json(res, 503, { error: "The review could not be started" });
      }
      return json(res, 202, { ok: true, missing });
    }

    // Everything below reads a job that must exist and belong to this user.
    const found = await owned(userId, jobId);
    if (!found) return json(res, 404, { error: "Unknown job" });

    if (req.method === "GET" && rest === "status") {
      const etag = found.etag;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag });
        return void res.end();
      }
      // The manifest rides along so the browser can draw the file list from the first poll, before any
      // card exists. It is small and written once, so it costs nothing to include.
      const manifest = await deps.store.get<{ files: { index: number; name: string; size: number }[] }>(
        manifestKey(userId, jobId),
      );
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        etag,
        "cache-control": "no-store",
      });
      // Once the job is ready, say whether the report exists, so the browser only offers the download
      // for a PDF that is really there. One HEAD per poll, and polling stops at ready.
      const report =
        found.state.status === "ready"
          ? await deps.store.exists(`jobs/${userId}/${jobId}/exports/final-report.pdf`)
          : undefined;
      return void res.end(
        JSON.stringify({
          ...found.state,
          files: manifest?.value.files ?? [],
          ...(report === undefined ? {} : { report }),
        }),
      );
    }

    // Every finished card in one response. A poll then costs one request, not one per document, and
    // a card is immutable once written, so the whole list can be read without a conditional fetch.
    if (req.method === "GET" && rest === "cards") {
      const cards = [];
      for (const index of found.state.completed) {
        const card = await readCard(deps.store, userId, jobId, index);
        if (card) cards.push({ index, status: card.status, payload: card.payload });
      }
      return json(res, 200, { cards });
    }

    const one = /^cards\/(\d+)$/.exec(rest);
    if (req.method === "GET" && one) {
      const card = await readCard(deps.store, userId, jobId, Number(one[1]));
      if (!card) return json(res, 404, { error: "That card is not ready" });
      return json(res, 200, card);
    }

    if (req.method === "GET" && rest === "review") {
      const review = await deps.store.get(`jobs/${userId}/${jobId}/review/review.json`);
      if (!review) return json(res, 404, { error: "The review is not ready" });
      return json(res, 200, review.value);
    }

    if (req.method === "GET" && rest === "report") {
      const key = `jobs/${userId}/${jobId}/exports/final-report.pdf`;
      if (deps.demo && !(await deps.store.exists(key))) return json(res, 404, { error: "Report unavailable" });
      const url2 = await deps.signDownload(key, deps.demo ? "hoaintel-review.pdf" : undefined);
      if (deps.demo) {
        res.setHeader("cache-control", "no-store");
        return json(res, 200, { url: url2 });
      }
      res.writeHead(302, { location: url2 });
      return void res.end();
    }

    // POST /api/jobs/{id}/deep/retry — run the review again, or only the PDF if the review exists.
    // The worker decides which, from what is already in the bucket, so a retry never repeats a model
    // call whose result is on disk.
    if (req.method === "POST" && rest === "deep/retry") {
      if (deps.demo) return json(res, 403, { error: "Retries are disabled in the public demo." });
      const live = found.state.status === "running" && (found.state.leaseUntil ?? 0) > now();
      if (live) return json(res, 409, { error: "The review is still running." });
      try {
        await updateState(deps.store, userId, jobId, (state) => {
          const { error: _error, ...rest } = state;
          return { ...rest, status: "queued", stage: "queued" };
        }, now());
        await deps.invoke(jobId, userId);
      } catch {
        return json(res, 503, { error: "The retry could not be started" });
      }
      return json(res, 202, { ok: true });
    }

    const pageRoute = /^document\/(\d+)\/page\/(\d+)$/.exec(rest);
    if (req.method === "GET" && pageRoute) {
      // The worker renders the pages something cited; the controller signs the one that exists and
      // does no rendering of its own (§5.4).
      const key = pagePngKey(userId, jobId, Number(pageRoute[1]), Number(pageRoute[2]));
      if (!(await deps.store.exists(key))) return json(res, 404, { error: "This page was not rendered" });
      const location = await deps.signDownload(key);
      if (deps.demo) {
        res.setHeader("cache-control", "no-store");
        return json(res, 200, { url: location });
      }
      res.writeHead(302, { location });
      return void res.end();
    }

    const pointRoute = /^document\/(\d+)\/point\/(\d+)\/page\.svg$/.exec(rest);
    if (req.method === "GET" && pointRoute) {
      const index = Number(pointRoute[1]);
      const pointIndex = Number(pointRoute[2]);
      const card = await readCard(deps.store, userId, jobId, index);
      const point = (card?.payload as { result?: { points?: { page?: unknown; quote?: unknown }[] } })?.result
        ?.points?.[pointIndex];
      const page = Number(point?.page);
      const quote = typeof point?.quote === "string" ? point.quote : "";
      if (!Number.isSafeInteger(page) || page < 1) return json(res, 404, { error: "This point has no page" });

      const pngKey = pagePngKey(userId, jobId, index, page);
      const words = await deps.store.get<{ width: number; height: number; words: Word[] }>(
        pageWordsKey(userId, jobId, index, page),
      );
      if (!(await deps.store.exists(pngKey)) || !words) {
        return json(res, 404, { error: "This page was not rendered" });
      }

      const found = quote ? locateQuote(words.value.words, quote) : null;
      const rects = found ? lineRects(found.matches) : [];
      const svg = highlightSvg({
        page,
        width: words.value.width,
        height: words.value.height,
        image: await deps.signDownload(pngKey),
        rects,
      });
      res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" });
      return void res.end(svg);
    }

    // A page the review never cited was never rendered; the controller does not render on demand.
    if (req.method === "GET" && /^document\/\d+\/page\/\d+$/.test(rest)) {
      return json(res, 404, { error: "This page was not rendered" });
    }

    return json(res, 404, { error: "Not found" });
  };
}

/**
 * One page with its passage marked.
 *
 * The page picture is referenced by a signed URL rather than embedded: the SVG stays a few hundred
 * bytes, and the controller never moves an image through Lambda. An `<object>` loading an SVG document
 * fetches its `<image>` itself, so no CORS is involved.
 */
export function highlightSvg(options: {
  page: number;
  width: number;
  height: number;
  image: string;
  rects: { x: number; y: number; x2: number; y2: number }[];
}): string {
  const escape = (value: string): string =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const marks = options.rects
    .map(
      (rect) =>
        `<rect x="${(rect.x - 1).toFixed(2)}" y="${(rect.y - 1).toFixed(2)}" width="${(rect.x2 - rect.x + 2).toFixed(2)}" height="${(rect.y2 - rect.y + 2).toFixed(2)}" fill="#f6c945" fill-opacity="0.42" rx="1.5"/>`,
    )
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${options.width}" height="${options.height}" viewBox="0 0 ${options.width} ${options.height}">
<title>Page ${escape(String(options.page))}</title>
<rect width="${options.width}" height="${options.height}" fill="#ffffff"/>
<image x="0" y="0" width="${options.width}" height="${options.height}" xlink:href="${escape(options.image)}"/>
${marks}
</svg>`;
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw Object.assign(new Error("Body too large"), { status: 413 });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The token-hash helper is exported for the operator script that issues a token. */
export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");
