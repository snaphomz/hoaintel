// The document queue and the packet review. One process, one job at a time within a
// job, and a review that starts only once every file has finished or failed.
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

import { config, apiKeys, deepKey } from "./config.js";
import { documentPages, packetCoverage, pageCoverage } from "./coverage.js";
import { citationStatus, runDeep, verify } from "./deep.js";
import { classify, extractPageTexts, pdfInfo } from "./extract.js";
import { renderBuyerPdf, writeRunDirectory } from "./exporter.js";
import { runQuick } from "./quick.js";
import { round, safeName, sseFrame } from "./util.js";
import type {
  DeepState,
  DocStatus,
  DocumentSource,
  ExtractedPage,
  PacketCoverage,
  PageCoverage,
  QuickResult,
  Usage,
} from "./types.js";

export interface JobFile {
  index: number;
  name: string;
  size: number;
  status: DocStatus;
  path: string | null;
  result?: QuickResult;
  document?: DocumentSource | null;
  coverage?: PageCoverage;
  timings: { totalMs?: number };
  error?: string | null;
  detail?: string;
  usage?: Usage;
}

export interface Job {
  id: string;
  directory: string;
  owner: string;
  active: boolean;
  expiresAt: number;
  inFlight: number;
  retries: number;
  sealed: boolean;
  pumping: boolean;
  clients: Set<ServerResponse>;
  sections: string[];
  deep: DeepState;
  files: JobFile[];
  apiKeyOverride?: string;
  emailSending?: boolean;
  emailAttempts?: number;
}

export const jobs = new Map<string, Job>();
let pageReads = 0;

export const JOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function activeCount(): number {
  return [...jobs.values()].filter((job) => job.active).length;
}

export function claimPageRead(): boolean {
  if (pageReads >= config.maxPageReads) return false;
  pageReads++;
  return true;
}

export function releasePageRead(): void {
  pageReads--;
}

// ------------------------------------------------------------------- events

/** Frames are buffered by Node; only a client this far behind is genuinely dead. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

export function emit(job: Job, event: string, data: unknown): void {
  const frame = sseFrame(event, data);
  for (const client of job.clients) {
    try {
      // Writing through backpressure matters: `deep:ready` is one large frame, and
      // destroying a client that has not drained it yet loses the whole review.
      client.write(frame);
      if (client.writableLength > MAX_BUFFERED_BYTES) client.destroy();
    } catch {
      job.clients.delete(client);
    }
  }
}

export interface PublicFile {
  index: number;
  name: string;
  size: number;
  status: DocStatus;
  error: string | null;
}

export const publicFile = (file: JobFile): PublicFile => ({
  index: file.index,
  name: file.name,
  size: file.size,
  status: file.status,
  error: file.error ?? null,
});

function deepPayload(deep: DeepState): Record<string, unknown> {
  return {
    report: deep.report,
    citations: deep.citations,
    usage: deep.usage,
    ms: deep.ms,
    coverage: deep.coverage,
  };
}

export function exportPayload(job: Job): Record<string, unknown> {
  const state = job.deep.export ?? { status: "rendering" as const };
  return {
    status: state.status,
    error: state.error,
    pdf: state.status === "ready" ? `/api/jobs/${job.id}/report.pdf` : null,
  };
}

/** Replays everything a reconnecting browser needs. */
export function snapshot(job: Job, res: ServerResponse): void {
  res.write(sseFrame("job", { id: job.id, files: job.files.map(publicFile), quickModel: config.quickModel, deepModel: config.deepModel }));
  for (const file of job.files) {
    res.write(sseFrame("doc", { index: file.index, status: file.status, detail: file.detail }));
    if (file.status === "ready") {
      res.write(
        sseFrame("doc:ready", {
          index: file.index,
          result: file.result,
          timings: file.timings,
          coverage: file.coverage,
        }),
      );
    }
    if (file.status === "error") {
      res.write(
        sseFrame("doc:error", {
          index: file.index,
          message: file.error,
          coverage: file.coverage,
          includedInReview: Boolean(file.document),
        }),
      );
    }
  }
  const deep = job.deep;
  if (deep.status === "running") {
    res.write(sseFrame("deep", { status: "started" }));
    for (const section of job.sections) res.write(sseFrame("deep:section", { section }));
  } else if (deep.status === "ready") {
    res.write(sseFrame("deep:ready", deepPayload(deep)));
    res.write(sseFrame("export", exportPayload(job)));
    if (deep.export?.status === "ready") res.write(sseFrame("done", exportPayload(job)));
  } else if (deep.status === "error") {
    res.write(sseFrame("deep:error", { message: deep.error, coverage: deep.coverage }));
  }
}

// ----------------------------------------------------------------- pipeline

function setStatus(job: Job, file: JobFile, status: DocStatus, detail?: string): void {
  file.status = status;
  file.detail = detail;
  emit(job, "doc", { index: file.index, status, detail });
}

function storeDocument(file: JobFile, pages: ReturnType<typeof documentPages>): void {
  file.coverage = pageCoverage(pages);
  file.document = pages.some((page) => page.text) ? { filename: file.name, pages } : null;
}

function failDocument(job: Job, file: JobFile, message: string): void {
  file.status = "error";
  file.error = message;
  emit(job, "doc:error", {
    index: file.index,
    message,
    coverage: file.coverage,
    includedInReview: Boolean(file.document),
  });
}

async function processOne(job: Job, file: JobFile): Promise<void> {
  const started = performance.now();
  const signal = AbortSignal.timeout(config.docTimeoutMs);
  let quickStarted = false;

  try {
    setStatus(job, file, "extracting", "reading the text layer");
    const info = await pdfInfo(file.path as string, signal);
    if (info.pages > config.maxPages) {
      file.coverage = { pages_total: info.pages, pages_read: 0, unread_pages: [], sparse_pages: [] };
      failDocument(job, file, `The PDF exceeds the ${config.maxPages}-page limit.`);
      return;
    }

    const texts = await extractPageTexts(file.path as string, info.pages, signal);
    const pages: ExtractedPage[] = texts.map((text, index) => ({
      page: index + 1,
      text,
      chars: text.replace(/\s/g, "").length,
    }));
    storeDocument(file, documentPages(pages));

    const plan = classify(pages);
    const visionPages = plan.visionPages;

    const { result, usage } = await runQuick({
      apiKey: job.apiKeyOverride ?? apiKeys.openai(),
      useGateway: config.useGateway,
      model: config.quickModel,
      file: { index: file.index, name: file.name, path: file.path as string },
      plan: {
        mode: plan.mode,
        textPages: documentPages(pages).filter((page) => page.text),
        totalPages: pages.length,
        visionPages,
      },
      signal,
      onStage: ({ status, detail }) => {
        quickStarted = true;
        setStatus(job, file, status, detail);
      },
      onPoint: (point, index) => emit(job, "doc:point", { index: file.index, pointIndex: index, point }),
    });
    signal.throwIfAborted();

    const sentImages = new Set(visionPages.map(({ page }) => page));
    const vision = new Map(
      (result.page_texts ?? [])
        .filter(({ page }) => sentImages.has(page))
        .map(({ page, text }) => [page, text]),
    );
    const sources = documentPages(pages, vision);
    storeDocument(file, sources);
    if (!file.document) {
      failDocument(job, file, "No readable text could be recovered.");
      return;
    }

    result.coverage = { ...result.coverage, ...file.coverage };
    result.points = result.points.map((point) => ({
      ...point,
      citation: citationStatus(point, sources[(point.page ?? 0) - 1]),
    }));

    // The source text stays on the server and is available through the page viewer.
    delete result.page_texts;
    file.result = result;
    file.usage = usage;
    file.timings = { totalMs: round(performance.now() - started) };
    setStatus(job, file, "ready", "");
    emit(job, "doc:ready", {
      index: file.index,
      result,
      timings: file.timings,
      coverage: file.coverage,
      usage,
    });
  } catch {
    const message = signal.aborted
      ? "This document reached its processing deadline."
      : file.document || quickStarted
        ? "The quick review could not be completed."
        : "The PDF could not be read.";
    failDocument(job, file, message);
  }
}

async function pump(job: Job): Promise<void> {
  if (job.pumping) return;
  job.pumping = true;
  try {
    for (;;) {
      const next = job.files.find((file) => file.status === "queued");
      if (!next) break;
      await processOne(job, next);
    }
    if (job.sealed && job.files.every((file) => file.status === "ready" || file.status === "error")) {
      await startDeep(job);
      finishJob(job);
    }
  } finally {
    job.pumping = false;
  }
}

export function finishJob(job: Job): void {
  job.active = false;
  job.expiresAt = Date.now() + config.jobTtlMs;
}

export async function startDeep(job: Job): Promise<void> {
  if (job.deep.status !== "idle") return;
  const documents = job.files.flatMap((file) => (file.document ? [file.document] : []));
  const coverage = packetCoverage(job.files);
  const key = deepKey();
  if (!documents.length || !key) {
    const message = documents.length
      ? "No API key is configured for the deep-review provider."
      : "No document could be read.";
    job.deep = { status: "error", error: message, coverage };
    emit(job, "deep:error", { message, coverage });
    return;
  }

  job.deep = { status: "running" };
  job.sections = [];
  emit(job, "deep", { status: "started" });
  const started = performance.now();
  const quickResults = job.files.map((file) => ({ name: file.name, result: file.result }));

  try {
    const { report, usage } = await runDeep({
      apiKey: key,
      useGateway: config.useGateway,
      model: config.deepModel,
      documents,
      quickResults,
      coverage,
      onSection: (section) => {
        job.sections.push(section);
        emit(job, "deep:section", { section });
      },
    });
    const citations = verify(report, documents);

    job.deep = {
      status: "ready",
      report,
      citations,
      usage,
      coverage,
      ms: round(performance.now() - started),
      export: { status: "rendering" },
    };
    emit(job, "deep:ready", deepPayload(job.deep));
    await render(job);
  } catch {
    const message = "The packet review could not be completed. You can retry it.";
    job.deep = { status: "error", error: message, coverage };
    emit(job, "deep:error", { message, coverage });
  }
}

export async function render(job: Job): Promise<void> {
  const review = job.deep;
  review.export = { status: "rendering" };
  emit(job, "export", exportPayload(job));

  const attempt = join(job.directory, "exports", randomUUID());
  const output = join(attempt, "report.pdf");
  try {
    await writeRunDirectory({
      directory: attempt,
      report: review.report!,
      documents: job.files.flatMap((file) => (file.document ? [file.document] : [])),
      citations: review.citations?.items ?? [],
      metrics: { coverage: review.coverage },
      quickResults: job.files.map((file) => ({ name: file.name, result: file.result })),
    });
    await renderBuyerPdf({ runDirectory: attempt, output });
    review.export = { status: "ready", path: output };
  } catch {
    await rm(attempt, { recursive: true, force: true }).catch(() => {});
    review.export = { status: "error", error: "The review is ready, but the PDF could not be rendered." };
  }
  emit(job, "export", exportPayload(job));
  if (review.export.status === "ready") emit(job, "done", exportPayload(job));
}

export function schedulePump(job: Job): void {
  if (!job.active) return;
  void pump(job).catch(() => {
    finishJob(job);
    const message = "The job could not be processed.";
    const coverage: PacketCoverage = packetCoverage(job.files);
    job.deep = { status: "error", error: message, coverage };
    emit(job, "deep:error", { message, coverage });
  });
}

export async function createJobDirectory(job: Job): Promise<void> {
  await mkdir(join(job.directory, "input"), { recursive: true, mode: 0o700 });
}

export async function writeUpload(job: Job, file: JobFile, bytes: Buffer): Promise<string> {
  const filename = String(file.index).padStart(2, "0") + "-" + safeName(file.name);
  const path = join(job.directory, "input", filename);
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  return path;
}

export async function expireRuns(): Promise<void> {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.pumping || job.inFlight || (job.active && job.sealed) || job.expiresAt > now) continue;
    for (const client of job.clients) {
      client.end(sseFrame("expired", {}));
    }
    jobs.delete(job.id);
    await rm(job.directory, { recursive: true, force: true }).catch(() => {});
  }

  const names = await readdir(config.runsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [] as string[];
  });
  for (const id of names) {
    if (!JOB_ID.test(id) || jobs.has(id)) continue;
    const directory = join(config.runsDir, id);
    const info = await stat(directory).catch(() => null);
    if (info?.isDirectory() && info.mtimeMs <= now - config.jobTtlMs) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export { pageCoverage, packetCoverage };
