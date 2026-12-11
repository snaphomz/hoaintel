// Which pages the packet review still has to read as images.
//
// Since the OCR stage (section 4.3) the review receives text by default, so this is a **fallback**, not
// a plan: it fires only for pages whose text is still insufficient — pages the OCR could not read,
// pages its allowance never reached, and sparse native pages with no transcription. A page the OCR
// transcribed is never re-read as a picture; that would pay twice and turn an honest
// `ocr_unconfirmed` into a weaker `image_unconfirmed`.
//
// The ceiling survives at 40 pages per document and 80 per packet, dealt round-robin. Round-robin is
// the load-bearing part: filling in manifest order would let the first two scans take the whole
// allowance and leave the rest of the packet unread.
import { MIN_TEXT_CHARS } from "./constants.js";

/** Below this many non-space characters a page is a candidate to be read as an image. */
export const REVIEW_IMAGES_PER_DOCUMENT = 40;
export const REVIEW_IMAGES_PER_PACKET = 80;

export interface ReviewPageCandidate {
  filename: string;
  page: number;
  /** Non-space characters on the page. */
  chars: number;
  /** True when the page has no usable text, so an image is the only way to read it. */
  unread: boolean;
}

export interface ReviewPageChoice {
  filename: string;
  page: number;
}

export interface PageLike {
  page: number;
  text: string;
  flags?: readonly string[];
}

/**
 * The candidates of one document, best first: least text, then nearest the middle.
 *
 * A page with almost no text is the one that most needs reading; when two tie — every page of a scan —
 * the middle of the document wins, because a cover sheet, a table of contents and the signature block
 * sit at the ends.
 */
export function candidatesOf(filename: string, pages: readonly PageLike[]): ReviewPageCandidate[] {
  const centre = (pages.length + 1) / 2;
  return pages
    .map((page) => ({
      filename,
      page: page.page,
      chars: page.text.replace(/\s/g, "").length,
      // A sparse page with native text is readable enough to stand; a page with none is not.
      unread: page.text.trim() === "" || (page.flags ?? []).includes("sparse_text_only"),
    }))
    .filter((candidate) => candidate.unread && candidate.chars < MIN_TEXT_CHARS)
    .sort(
      (a, b) =>
        a.chars - b.chars ||
        Math.abs(a.page - centre) - Math.abs(b.page - centre) ||
        a.page - b.page,
    );
}

/**
 * Deal the candidates round-robin: each document takes one more page per pass, until every candidate
 * is used, every document reaches its own cap, or the packet reaches its.
 */
export function chooseReviewPages(
  documents: readonly { filename: string; pages: readonly PageLike[] }[],
  {
    perDocument = REVIEW_IMAGES_PER_DOCUMENT,
    perPacket = REVIEW_IMAGES_PER_PACKET,
  }: { perDocument?: number; perPacket?: number } = {},
): ReviewPageChoice[] {
  const queues = documents.map((document) => candidatesOf(document.filename, document.pages).slice(0, perDocument));
  const taken = new Map<string, number>();
  const chosen: ReviewPageChoice[] = [];

  for (let pass = 0; chosen.length < perPacket; pass++) {
    let dealtThisPass = 0;
    for (const queue of queues) {
      if (chosen.length >= perPacket) break;
      const candidate = queue[pass];
      if (!candidate) continue;
      const used = taken.get(candidate.filename) ?? 0;
      if (used >= perDocument) continue;
      taken.set(candidate.filename, used + 1);
      chosen.push({ filename: candidate.filename, page: candidate.page });
      dealtThisPass++;
    }
    if (!dealtThisPass) break;
  }

  return chosen;
}
