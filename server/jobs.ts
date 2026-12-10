// The document queue and the packet review. One process, one job at a time within a
// job, and a review that starts only once every file has finished or failed.
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { Emitter } from "./emitter.js";

import { config, apiKeys, deepKey } from "./config.js";
import { VISION_CONCURRENCY } from "./constants.js";
import { chooseReviewPages } from "./review-images.js";
import type { ReviewImage } from "./deep.js";
import { documentPages, packetCoverage, pageCoverage } from "./coverage.js";
import { citationStatus, runDeep, verify } from "./deep.js";
import { classify, extractPageTexts, pdfInfo, renderPagePng } from "./extract.js";
import { renderBuyerPdf, writeRunDirectory } from "./exporter.js";
import { runQuick } from "./quick.js";
import { mapBounded, round, safeName, sseFrame, withRetry } from "./util.js";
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
  emitter: Emitter;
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
  job.emitter.doc(file.index, status, detail);
}

function storeDocument(file: JobFile, pages: ReturnType<typeof documentPages>): void {
  file.coverage = pageCoverage(pages);
  file.document = pages.some((page) => page.text) ? { filename: file.name, pages } : null;
}

export function failDocument(job: Job, file: JobFile, message: string): void {
  file.status = "error";
  file.error = message;
  job.emitter.docFailed({
    index: file.index,
    message,
    coverage: file.coverage,
    includedInReview: Boolean(file.document),
  });
}

export async function processOne(job: Job, file: JobFile): Promise<void> {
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
      onPoint: (point, index) => job.emitter.point(file.index, index, point),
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
    job.emitter.card(file.index, {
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

export async function pump(job: Job): Promise<void> {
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
    job.emitter.reviewFailed({ message, coverage });
    return;
  }

  job.deep = { status: "running" };
  job.sections = [];
  job.emitter.reviewStarted();
  const started = performance.now();
  const quickResults = job.files.map((file) => ({ name: file.name, result: file.result }));

  // The review is the record, so it reads the scanned pages the card could not: up to 40 per
  // document and 80 per packet, dealt round-robin so one large scan cannot take the whole allowance.
  // A render failure is not fatal — the review proceeds with whatever pages it has.
  const paths = new Map(
    job.files.filter((file) => file.document && file.path).map((file) => [file.name, file.path as string]),
  );
  const chosenPages = chooseReviewPages(documents, {
    perDocument: config.deepVisionPages,
    perPacket: config.deepVisionPagesTotal,
  });
  const images: ReviewImage[] = [];
  if (chosenPages.length) {
    const rendered = await mapBounded(chosenPages, VISION_CONCURRENCY, async (choice) => {
      const path = paths.get(choice.filename);
      if (!path) return null;
      try {
        return { filename: choice.filename, page: choice.page, png: await renderPagePng(path, choice.page) };
      } catch {
        return null;
      }
    }).catch(() => []);
    for (const image of rendered) if (image) images.push(image);
  }

  try {
    const { report, usage } = await withRetry(async () => runDeep({
      apiKey: key,
      model: config.deepModel,
      documents,
      quickResults,
      coverage,
      images,
      onSection: (section) => {
        job.sections.push(section);
        job.emitter.section(section);
      },
    }), { attempts: 3 });

    // Mark every page the review saw as an image before verifying. Without this the pages carry
    // route `empty` from extraction, the text-layer test fails, and every quotation from them would
    // be recorded as a failed citation rather than an unconfirmed one.
    for (const image of images) {
      const document = documents.find((entry) => entry.filename === image.filename);
      const page = document?.pages.find((entry) => entry.page === image.page);
      if (page) page.imageRead = true;
    }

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
    job.emitter.review(deepPayload(job.deep));
    await render(job);
  } catch {
    const message = "The packet review could not be completed. You can retry it.";
    job.deep = { status: "error", error: message, coverage };
    job.emitter.reviewFailed({ message, coverage });
  }
}

export async function render(job: Job): Promise<void> {
  const review = job.deep;
  review.export = { status: "rendering" };
  job.emitter.exportState(exportPayload(job));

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
  job.emitter.exportState(exportPayload(job));
  if (review.export.status === "ready") job.emitter.done(exportPayload(job));
}

export function schedulePump(job: Job): void {
  if (!job.active) return;
  void pump(job).catch(() => {
    finishJob(job);
    const message = "The job could not be processed.";
    const coverage: PacketCoverage = packetCoverage(job.files);
    job.deep = { status: "error", error: message, coverage };
    job.emitter.reviewFailed({ message, coverage });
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
    job.emitter.expired();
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
