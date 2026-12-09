// Page text, and page images for documents with no text layer.
// Vision-on-demand: a page is only read by a model when it has no text of its own.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
const EXEC_TIMEOUT = 60_000;
const DPI = Number(process.env.PAGE_DPI ?? 140);

/** A page under this many non-space characters counts as having no text layer. */
export const MIN_TEXT_CHARS = 200;

function exec(command, args) {
  return run(command, args, { maxBuffer: MAX_BUFFER, timeout: EXEC_TIMEOUT });
}

export async function pdfInfo(path) {
  const { stdout } = await exec("pdfinfo", [path]);
  const pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1] ?? 0);
  const title = /^Title:\s+(.+)$/m.exec(stdout)?.[1]?.trim() ?? "";
  if (!Number.isInteger(pages) || pages < 1) throw new Error("PDF has no readable pages");
  return { pages, title };
}

/** Page texts, 1-based by array index. `-layout` keeps table columns aligned. */
export async function extractPageTexts(path, count) {
  const { stdout } = await exec("pdftotext", ["-layout", "-enc", "UTF-8", path, "-"]);
  const parts = stdout.split("\f");
  return Array.from({ length: count }, (_, index) => (parts[index] ?? "").replace(/\r\n?/g, "\n").trim());
}

/** One page as a grayscale PNG buffer. */
export async function renderPagePng(path, page) {
  const dir = await mkdtemp(join(tmpdir(), "hoaintel-page-"));
  const prefix = join(dir, "page");
  try {
    await exec("pdftoppm", [
      "-png", "-singlefile", "-r", String(DPI), "-gray",
      "-f", String(page), "-l", String(page), path, prefix,
    ]);
    return await readFile(`${prefix}.png`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Split a document into text pages and vision pages.
 *
 * A document with a usable text layer is read from text, and its blank pages are
 * skipped rather than sent to a model — on the benchmark packet that is 6 pages,
 * and sending them would buy nothing.
 *
 * A document with no text layer at all is read from page images, capped so one
 * long scan cannot eat the whole queue.
 */
export function classify(pages, { mixedVisionPages = 0, maxVisionPages = 10 } = {}) {
  const textPages = pages.filter((page) => page.chars >= MIN_TEXT_CHARS);
  const blankPages = pages.filter((page) => page.chars < MIN_TEXT_CHARS);
  const hasTextLayer = textPages.length > 0;

  if (!hasTextLayer) {
    const chosen = blankPages.slice(0, maxVisionPages);
    return {
      mode: "vision",
      textPages,
      visionPages: chosen,
      skippedPages: blankPages.slice(maxVisionPages),
      note: "",
    };
  }

  const chosen = blankPages.slice(0, Math.max(0, mixedVisionPages));
  return {
    mode: "text",
    textPages,
    visionPages: chosen,
    skippedPages: blankPages.slice(chosen.length),
    note: "",
  };
}

/** Text with page markers, which the quick pass cites against. */
export function markPages(pages) {
  return pages
    .map((page) => `--- page ${page.page} ---\n${page.text}`)
    .join("\n\n");
}
