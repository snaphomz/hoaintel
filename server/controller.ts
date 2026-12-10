// The controller: authentication, routing, job management and lightweight storage. It never runs a
// model, never reads a PDF and never renders a page — a page is signed, not made.
//
// Every route builds its key from the verified `userId`. A job that belongs to someone else answers
// 404, not 403, because a 403 confirms that the id exists.
import { randomUUID, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { config } from "./config.js";
import { identify } from "./identify.js";
import { createState, manifestKey, readCard, readState, updateState } from "./job-state.js";
import type { ObjectStore } from "./store.js";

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

    const identity = await identify(deps.store, req.headers);
    if (!identity) return json(res, 401, { error: "Authentication required" });
    const { userId } = identity;

    // POST /api/uploads
    if (req.method === "POST" && path === "/api/uploads") {
      const body = JSON.parse((await readBody(req, 64 * 1024)) || "{}") as {
        files?: { name?: unknown; size?: unknown }[];
      };
      const files = Array.isArray(body.files) ? body.files : [];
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

      const jobId = randomUUID();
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
        const key = `${userId}/jobs/${jobId}/inputs/document-${String(file.index).padStart(2, "0")}.pdf`;
        uploads.push(await deps.signUpload(key, file.size));
      }
      return json(res, 201, { jobId, uploads });
    }

    const job = /^\/api\/jobs\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (!job) return json(res, 404, { error: "Not found" });
    const jobId = job[1] as string;
    const rest = job[2] ?? "";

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
        const key = `${userId}/jobs/${jobId}/inputs/document-${String(file.index).padStart(2, "0")}.pdf`;
        const bytes = await deps.store.getBytes(key);
        if (!bytes || Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") missing.push(file.index);
      }

      await updateState(deps.store, userId, jobId, (state) => ({
        ...state,
        status: "queued",
        sealedAt: new Date(now()).toISOString(),
        ...(missing.length ? { error: `Not uploaded: ${missing.join(", ")}` } : {}),
      }));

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
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        etag,
        "cache-control": "no-store",
      });
      return void res.end(JSON.stringify(found.state));
    }

    if (req.method === "GET" && rest === "cards") {
      const cards = [];
      for (const index of found.state.completed) {
        const card = await readCard(deps.store, userId, jobId, index);
        if (card) cards.push({ index, status: card.status });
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
      const review = await deps.store.get(`${userId}/jobs/${jobId}/review/review.json`);
      if (!review) return json(res, 404, { error: "The review is not ready" });
      return json(res, 200, review.value);
    }

    if (req.method === "GET" && rest === "report") {
      const url2 = await deps.signDownload(`${userId}/jobs/${jobId}/exports/final-report.pdf`);
      res.writeHead(302, { location: url2 });
      return void res.end();
    }

    // A page the review never cited was never rendered; the controller does not render on demand.
    if (req.method === "GET" && /^document\/\d+\/page\/\d+$/.test(rest)) {
      return json(res, 404, { error: "This page was not rendered" });
    }

    return json(res, 404, { error: "Not found" });
  };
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
