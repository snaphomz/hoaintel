// What the pipeline could and could not read. Coverage is stated to the user, given to
// the deep pass, and printed on the first page of the buyer PDF — it is never inferred
// from a model's own claim about what it read.
import { MIN_TEXT_CHARS } from "./constants.js";
import type {
  DocumentCoverage,
  ExtractedPage,
  PacketCoverage,
  PageCoverage,
  PageSource,
} from "./types.js";

/** What the OCR stage did with each page, so the reason a page has no text survives into coverage. */
export interface OcrOutcome {
  failed?: readonly number[];
  notAttempted?: readonly number[];
}

/**
 * Native text is always kept. A page transcribed from its image carries both: the
 * transcription for the review, and the original text layer for quotation checks.
 */
export function documentPages(
  pages: readonly ExtractedPage[],
  transcripts: ReadonlyMap<number, string> = new Map(),
  ocr: OcrOutcome = {},
): PageSource[] {
  const failed = new Set(ocr.failed ?? []);
  const notAttempted = new Set(ocr.notAttempted ?? []);

  return pages.map(({ page, text: nativeText, chars }) => {
    const transcript = transcripts.get(page);
    const route = transcript ? "ocr" : nativeText ? "native" : "empty";
    const flags: string[] = [];
    if (!transcript) {
      if (failed.has(page)) flags.push("ocr_failed");
      else if (notAttempted.has(page)) flags.push("ocr_not_attempted");
      if (!nativeText && chars < MIN_TEXT_CHARS && !failed.has(page) && !notAttempted.has(page)) {
        flags.push("no_readable_text");
      } else if (nativeText && chars < MIN_TEXT_CHARS) {
        flags.push("sparse_text_only");
      }
    }
    const text =
      transcript && nativeText
        ? `Native text:\n${nativeText}\n\nPage image transcription:\n${transcript}`
        : transcript || nativeText;
    return { page, text, route, flags, nativeText };
  });
}

export function pageCoverage(pages: readonly PageSource[]): PageCoverage {
  const flagged = (flag: string): number[] =>
    pages.filter((page) => page.flags.includes(flag)).map(({ page }) => page);

  return {
    pages_total: pages.length,
    // A page read as an image has no text and is still read; that is what imageRead records.
    pages_read: pages.filter((page) => page.text || page.imageRead).length,
    unread_pages: pages.filter((page) => !page.text && !page.imageRead).map(({ page }) => page),
    sparse_pages: flagged("sparse_text_only"),
    failed_pages: flagged("ocr_failed"),
    not_attempted_pages: flagged("ocr_not_attempted"),
  };
}

export interface CoverageFile {
  name: string;
  coverage?: PageCoverage;
  document?: unknown;
  error?: string | null;
}

const EMPTY: PageCoverage = { pages_total: 0, pages_read: 0, unread_pages: [], sparse_pages: [] };

export function packetCoverage(files: readonly CoverageFile[]): PacketCoverage {
  const documents: DocumentCoverage[] = files.map((file) => ({
    filename: file.name,
    ...(file.coverage ?? EMPTY),
    error: file.document ? null : file.error || "No readable pages",
  }));
  return {
    partial: documents.some(
      (doc) => doc.error !== null || doc.unread_pages.length > 0 || doc.sparse_pages.length > 0,
    ),
    documents,
  };
}

/** Plain text for the deep prompt. */
export function formatCoverage(coverage: PacketCoverage): string {
  return coverage.documents
    .map((doc) => {
      if (doc.error) return `${doc.filename}: excluded (${doc.error})`;
      const parts = [`${doc.filename}: ${doc.pages_read}/${doc.pages_total} pages with readable text`];
      if (doc.unread_pages.length) parts.push(`Unread pages: ${doc.unread_pages.join(", ")}`);
      if (doc.sparse_pages.length) {
        parts.push(`Sparse text only, image not confirmed: ${doc.sparse_pages.join(", ")}`);
      }
      if (doc.failed_pages?.length) {
        parts.push(`Pages that would not transcribe: ${doc.failed_pages.join(", ")}`);
      }
      if (doc.not_attempted_pages?.length) {
        parts.push(`Pages past the OCR allowance, never attempted: ${doc.not_attempted_pages.join(", ")}`);
      }
      return parts.join(". ");
    })
    .join("\n");
}
