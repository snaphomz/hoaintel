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

/**
 * Native text is always kept. A page transcribed from its image carries both: the
 * transcription for the review, and the original text layer for quotation checks.
 */
export function documentPages(
  pages: readonly ExtractedPage[],
  vision: ReadonlyMap<number, string> = new Map(),
): PageSource[] {
  return pages.map(({ page, text: nativeText, chars }) => {
    const transcript = vision.get(page);
    const route = transcript ? "vision" : nativeText ? "native" : "empty";
    const flags: string[] = [];
    if (!transcript && chars < MIN_TEXT_CHARS) {
      flags.push(nativeText ? "sparse_text_only" : "no_readable_text");
    }
    const text =
      transcript && nativeText
        ? `Native text:\n${nativeText}\n\nPage image transcription:\n${transcript}`
        : transcript || nativeText;
    return { page, text, route, flags, nativeText };
  });
}

export function pageCoverage(pages: readonly PageSource[]): PageCoverage {
  return {
    pages_total: pages.length,
    pages_read: pages.filter((page) => page.text).length,
    unread_pages: pages.filter((page) => !page.text).map(({ page }) => page),
    sparse_pages: pages.filter((page) => page.flags.includes("sparse_text_only")).map(({ page }) => page),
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
      return parts.join(". ");
    })
    .join("\n");
}
