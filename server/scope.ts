// Is this a community-association document?
//
// The pipeline reads whatever PDF it is given, and a resume reads just like a disclosure packet until a
// model has already been paid to say so. This check runs on the text poppler produced, before the first
// page image is rendered and before the first model call, so a file that is not an association record
// costs nothing and is refused with a reason.
//
// Nothing here decides on behalf of the model. It answers one question — does this text carry the
// vocabulary an association's governing documents are built from? — and `classify` keeps the gate open
// when the text is too thin to answer it (a scan), which is the one case the vision path must still see.
//
// Calibrated against the 24-document California corpus (CC&Rs, bylaws, rules, architectural guidelines,
// election rules, articles) and against real non-HOA files: every corpus document scores at least two
// signals and 5 hits; a resume, an agent profile, a pest report, a repair list, a code project and a
// 942-page textbook all score zero. See `scope.test.ts`.
import type { ExtractedPage } from "./types.js";

/**
 * Vocabulary that only an association's own documents use. Any one of these is enough: a page saying
 * "homeowners association" or "declarant" is speaking for an association.
 */
const OWN_GOVERNANCE: readonly RegExp[] = [
  /\bhome\s*owners?['’]?\s+association\b/i,
  /\bhomeowners['’]?\s+association\b/i,
  /\bcommunity\s+(?:services\s+)?association\b/i,
  /\bproperty\s+owners['’]?\s+association\b/i,
  /\bowners['’]?\s+association\b/i,
  /\bH\.?O\.?A\.?\b/,
  /\bdeclaration\s+of\s+(?:restrictions|covenants|trust)\b/i,
  /\bCC\s*&\s*Rs?\b|\bCCRs?\b/,
  /\bdeclarant\b/i,
  /\bby[- ]?laws?\b/i,
];

/**
 * Ordinary words an association and a lease both use. Two are needed, because one is a coincidence.
 * `assessment` deliberately matches the bare word: it is the association's word for its own dues, and
 * it is what a scanned cover sheet or an errata page has left once the rest is thin.
 */
const SHARED_HOUSEKEEPING: readonly RegExp[] = [
  /\bcommon\s+areas?\b/i,
  /\bboard\s+of\s+directors\b/i,
  /\bassessments?\b/i,
  /\breserve\s+(?:study|fund|account|analysis|component)\b/i,
  /\barchitectural\s+(?:review|committee|standards?|approval|control)\b/i,
  /\brules\s+(?:and|&)\s+regulations?\b/i,
  /\bcovenants?\b/i,
  /\brestrictions?\b/i,
  /\bmaster\s+polic(?:y|ies)\b|\binsurance\s+certificate\b/i,
  /\bdelinquen(?:t|cy|cies)\b/i,
];

export interface ScopeReading {
  /** The document looks like an association record. */
  association: boolean;
  /** How many distinctive signals it carried. Zero with a readable body is a refusal. */
  signals: number;
  /**
   * How many *kinds* of shared vocabulary it used. Occurrences are deliberately not counted: a 942-page
   * textbook uses "restrictions" three times in half a million words, and that is a coincidence, not a
   * governing document. Two kinds is a subject; one is a word.
   */
  kinds: number;
  /** Total matched hits, kept so a marginal reading is visible in a test failure. */
  hits: number;
  /** Text was too thin to judge: a scan, or a cover sheet of a scanned packet. */
  tooThinToTell: boolean;
  /** Non-space characters the PDF's own text layer carried. */
  chars: number;
}

/** Below this, the words on the page cannot be judged, and the document is not refused. */
export const MIN_JUDGEABLE_CHARS = 200;

const hitsOf = (text: string, patterns: readonly RegExp[]): number =>
  patterns.reduce((total, pattern) => total + (text.match(new RegExp(pattern.source, "gi")) ?? []).length, 0);

/** Read the text alone. Kept free of config and I/O so the rule is testable on its own. */
export function readScope(pages: readonly ExtractedPage[]): ScopeReading {
  const text = pages.map((page) => page.text).join("\n");
  const chars = text.replace(/\s/g, "").length;
  const signals = OWN_GOVERNANCE.filter((pattern) => pattern.test(text)).length;
  const kinds = SHARED_HOUSEKEEPING.filter((pattern) => pattern.test(text)).length;
  return {
    association: signals > 0 || kinds >= 2,
    signals,
    kinds,
    hits: hitsOf(text, OWN_GOVERNANCE) + hitsOf(text, SHARED_HOUSEKEEPING),
    tooThinToTell: chars < MIN_JUDGEABLE_CHARS,
    chars,
  };
}

/**
 * Should this be refused? Either the document names an association or its governance in its own words,
 * or it uses two different kinds of association vocabulary. Thin text is never refused on the strength
 * of its silence.
 */
export function judge(reading: ScopeReading): boolean {
  if (reading.tooThinToTell) return true;
  return reading.association;
}

export type ScopeStatus =
  | "association"
  | "refused"
  /** A scan: the text layer cannot say, so the image-reading stage judges it from a page. */
  | "unknown";

/**
 * Does a transcription read like an association record?
 *
 * A transcription is thinner than a text layer — models drop the running header that carries the
 * association's name, and a scanned page can be a signature block — so requiring two kinds of
 * vocabulary, or naming an association, would refuse a real governing page. Two distinct kinds of
 * shared vocabulary still pass.
 */
export function judgeTranscription(pages: readonly ExtractedPage[]): boolean {
  const reading = readScope(pages);
  // Nothing at all is not evidence: a page that failed to transcribe must never refuse a real scanned
  // packet, and refusing on silence is exactly how a scan gets lost.
  if (reading.chars === 0) return true;
  // Too few words to judge. A signature block or a sparse transcribing model is weak evidence, and the
  // cost of keeping an irrelevant page is far below the cost of refusing a real disclosure.
  if (reading.tooThinToTell) return true;
  // Enough text to judge, and it does not speak like an association: that is the refusal.
  if (reading.signals > 0 || reading.kinds >= 2) return true;
  // One kind, used repeatedly, is a page about that subject. A stray mention is not.
  return reading.kinds === 1 && reading.hits >= 3;
}

/** What to call a file that was refused, kept to one sentence the card can show. */
export function refusalReason(reading: ScopeReading): string {
  const opening = "This file does not look like a homeowners association disclosure.";
  return reading.chars === 0
    ? `${opening} It has no text layer and could not be read.`
    : `${opening} The text carries none of the governing vocabulary an association's documents use.`;
}
