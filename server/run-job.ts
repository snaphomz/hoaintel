// One worker invocation: read the job from S3, run the pipeline, write the results back.
//
// The pipeline itself is unchanged — it still runs through `pump()` and `processOne()` — because it
// already does the work correctly and is already tested. What changes is where its inputs come from
// and where its output goes: files are downloaded into /tmp, cards are written by the S3 emitter, and
// the finished PDF is uploaded at the end.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { jobs, processOne, pump, type DocumentDeps, type Job, type JobFile } from "./jobs.js";
import {
  manifestKey,
  readCard,
  readOcr,
  readState,
  shouldProcess,
  writeExtracted,
  writeOcr,
  markerKey,
} from "./job-state.js";
import type { OcrRecord } from "./ocr.js";
import type { ObjectStore } from "./store.js";
import type { Emitter } from "./emitter.js";

export interface ManifestFile {
  index: number;
  name: string;
  size: number;
}

export interface Manifest {
  jobId: string;
  files: ManifestFile[];
}

export interface RunJobOptions {
  jobId: string;
  userId: string;
  store: ObjectStore;
  emitter: Emitter;
  /** Where the pipeline may write. Always `/tmp/runs/{jobId}` in the worker. */
  dir: string;
  /** Epoch ms. The pipeline checks it between stages and between documents. */
  deadline: number;
  now?: () => number;
}

export interface RunJobResult {
  documents: number;
  skipped: number;
  ranOutOfTime: boolean;
}

/** Read the manifest, or fail loudly: a job without one was never sealed. */
export async function readManifest(store: ObjectStore, userId: string, jobId: string): Promise<Manifest | null> {
  const found = await store.get<Manifest>(manifestKey(userId, jobId));
  return found?.value ?? null;
}

function buildJob(options: RunJobOptions, manifest: Manifest): Job {
  const files: JobFile[] = manifest.files.map((file) => ({
    index: file.index,
    name: file.name,
    size: file.size,
    status: "queued",
    path: null,
    timings: {},
  }));

  return {
    id: options.jobId,
    directory: options.dir,
    owner: options.userId,
    active: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
    inFlight: 0,
    retries: 0,
    sealed: true,
    pumping: false,
    emitter: options.emitter,
    sections: [],
    deep: { status: "idle" },
    files,
  };
}

/**
 * A document whose card is already `ready` is restored from that card rather than recomputed, so a
 * retry never pays for a document twice. A card that failed is left `queued` and runs again.
 */
async function restoreOrQueue(options: RunJobOptions, job: Job): Promise<number> {
  let skipped = 0;
  for (const file of job.files) {
    if (await shouldProcess(options.store, options.userId, options.jobId, file.index)) continue;
    const card = await readCard(options.store, options.userId, options.jobId, file.index);
    if (card?.status !== "ready") continue;
    const payload = card.payload as { result?: JobFile["result"]; coverage?: JobFile["coverage"] };
    file.result = payload?.result;
    file.coverage = payload?.coverage;
    file.status = "ready";
    skipped++;
  }
  return skipped;
}

async function downloadInputs(options: RunJobOptions, job: Job): Promise<void> {
  await mkdir(join(options.dir, "input"), { recursive: true });
  for (const file of job.files) {
    if (file.status === "ready") continue;
    const key = `jobs/${options.userId}/${options.jobId}/inputs/document-${String(file.index).padStart(2, "0")}.pdf`;
    const bytes = await options.store.getBytes(key);
    if (!bytes) {
      file.status = "error";
      file.error = "This file was never uploaded.";
      await options.emitter.docFailed({
        index: file.index,
        message: file.error,
        coverage: file.coverage,
        includedInReview: false,
      });
      continue;
    }
    const path = join(options.dir, "input", `${String(file.index).padStart(2, "0")}-${file.name.replace(/[^\w.\-() ]+/g, "_")}`);
    await writeFile(path, bytes, { mode: 0o600 });
    file.path = path;
  }
}

/**
 * Run one job. Returns when the pipeline has finished or the budget has run out; either way every
 * object it produced is already in S3, so a later invocation resumes from the checkpoints.
 */
export async function runJob(options: RunJobOptions): Promise<RunJobResult> {
  const now = options.now ?? Date.now;
  const state = await readState(options.store, options.userId, options.jobId);
  if (!state) throw new Error("no such job");
  const manifest = await readManifest(options.store, options.userId, options.jobId);
  if (!manifest) throw new Error("this job has no manifest, so it was never sealed");

  const job = buildJob(options, manifest);
  jobs.set(options.jobId, job);
  try {
    const skipped = await restoreOrQueue(options, job);
    await downloadInputs(options, job);

    let documents = 0;
    for (const file of job.files) {
      if (now() > options.deadline) {
        await options.emitter.flush();
        return { documents, skipped, ranOutOfTime: true };
      }
      if (file.status !== "queued") continue;
      documents++;
      await processDocument(options, job, file);
      await options.emitter.flush();
    }

    await pump(job);
    await options.emitter.flush();
    await uploadReport(options, job);
    return { documents, skipped, ranOutOfTime: false };
  } finally {
    jobs.delete(options.jobId);
  }
}

/**
 * The OCR checkpoint, bound to one document. Passed into the pipeline so the pipeline itself never
 * learns about S3 — the local server runs it with no store at all.
 */
function ocrDeps(options: RunJobOptions, file: JobFile): DocumentDeps {
  return {
    ocr: {
      read: () => readOcr<OcrRecord>(options.store, options.userId, options.jobId, file.index),
      write: (record) => writeOcr(options.store, options.userId, options.jobId, file.index, record),
    },
  };
}

/** One document, with its card written by the emitter and its input removed afterwards. */
async function processDocument(options: RunJobOptions, job: Job, file: JobFile): Promise<void> {
  await processOne(job, file, ocrDeps(options, file));
  // The page text is durable before any model is paid for, which is why a failed quick pass still
  // feeds the review.
  await writeExtracted(options.store, options.userId, options.jobId, file.index, file.document?.pages ?? []);
  if (file.status === "ready" && file.result) {
    await options.emitter.card(file.index, {
      result: file.result,
      timings: file.timings,
      coverage: file.coverage,
      usage: file.usage,
    });
  }
  // The input stays until the whole run ends: the packet review renders scanned pages from it. The
  // handler deletes /tmp/runs/{jobId} in a finally, so nothing survives the invocation.
}

async function uploadReport(options: RunJobOptions, job: Job): Promise<void> {
  const path = job.deep.export?.path;
  if (!path) return;
  const bytes = await readFile(path);
  await options.store.putBytes(`jobs/${options.userId}/${options.jobId}/exports/final-report.pdf`, bytes, "application/pdf");
}

/** Write the concurrency marker the sweeper lists, and delete it at the end. */
export async function writeMarker(store: ObjectStore, marker: Record<string, unknown>): Promise<void> {
  await store.put(markerKey(String(marker.jobId)), marker);
}

export async function clearMarker(store: ObjectStore, jobId: string): Promise<void> {
  await store.delete(markerKey(jobId));
}

