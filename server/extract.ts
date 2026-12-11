// Native PDF text, plus page images for pages that have none of their own.
// No OCR stage: a page without text is read by the vision model as part of the
// quick pass, using the same call that writes the points.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { MIN_TEXT_CHARS } from "./constants.js";
import type { ExtractedPage } from "./types.js";

const MAX_BUFFER = 64 * 1024 * 1024;
const EXEC_TIMEOUT = 60_000;

const run = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; timeout: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export interface PdfInfo {
  pages: number;
  title: string;
}

export async function pdfInfo(path: string, signal?: AbortSignal): Promise<PdfInfo> {
  const { stdout } = await run("pdfinfo", [path], { maxBuffer: MAX_BUFFER, timeout: EXEC_TIMEOUT, signal });
  const pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1] ?? 0);
  const title = /^Title:\s+(.+)$/m.exec(stdout)?.[1]?.trim() ?? "";
  if (!Number.isInteger(pages) || pages < 1) throw new Error("PDF has no readable pages");
  return { pages, title };
}

/** Page texts, 1-based by array index. `-layout` keeps table columns aligned. */
export async function extractPageTexts(
  path: string,
  count: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const { stdout } = await run("pdftotext", ["-layout", "-enc", "UTF-8", path, "-"], {
    maxBuffer: MAX_BUFFER,
    timeout: EXEC_TIMEOUT,
    signal,
  });
  const parts = stdout.split("\f");
  return Array.from({ length: count }, (_, index) =>
    (parts[index] ?? "").replace(/\r\n?/g, "\n").trim(),
  );
}

/** One page as a grayscale PNG buffer, at PAGE_DPI. */
export async function renderPagePng(path: string, page: number, signal?: AbortSignal): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "hoaintel-page-"));
  const prefix = join(directory, "page");
  try {
    await run(
      "pdftoppm",
      [
        "-png",
        "-singlefile",
        "-r",
        String(config.pageDpi),
        "-gray",
        "-f",
        String(page),
        "-l",
        String(page),
        path,
        prefix,
      ],
      { maxBuffer: MAX_BUFFER, timeout: EXEC_TIMEOUT, signal },
    );
    return await readFile(`${prefix}.png`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export interface ClassifiedPlan {
  mode: "text" | "vision";
  /** Pages that carry some native text. Every one of them is kept. */
  textPages: ExtractedPage[];
  /** Pages too sparse to trust, least text first, capped. */
  visionPages: ExtractedPage[];
}

/**
 * Split a document into pages to send as text and pages to read as images.
 *
 * Nothing is skipped as "blank": a page with a little text keeps that text, and is
 * also offered to the vision model if its document looks mostly scanned.
 */
export function classify(
  pages: readonly ExtractedPage[],
  { mixedVisionPages = config.mixedVisionPages, maxVisionPages = config.maxVisionPages } = {},
): ClassifiedPlan {
  const textPages = pages.filter((page) => page.chars > 0);
  const sparsePages = pages.filter((page) => page.chars < MIN_TEXT_CHARS);
  const mostlyScanned = sparsePages.length === pages.length;
  const chosen = sparsePages
    .slice()
    .sort((a, b) => a.chars - b.chars)
    .slice(0, mostlyScanned ? maxVisionPages : mixedVisionPages);
  return {
    mode: textPages.length ? "text" : "vision",
    textPages,
    visionPages: chosen,
  };
}

/** Text with page markers, which the quick pass cites against. */
export function markPages(pages: readonly { page: number; text: string }[]): string {
  return pages.map((page) => `--- page ${page.page} ---\n${page.text}`).join("\n\n");
}
