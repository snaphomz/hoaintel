/** Domain types shared by the server. The web app keeps its own copy in web/src/types.ts. */

/** How a page's text arrived. An image the review was shown is a flag on the page, not a route. */
export type PageRoute = "native" | "ocr" | "empty";

/** One page of one document, as the review sees it. */
export interface PageSource {
  page: number;
  /** Native text, plus any OCR transcription appended under its own heading. */
  text: string;
  route: PageRoute;
  flags: string[];
  /** The PDF's own text layer for this page. Quotation checks run against this, never against a transcription. */
  nativeText: string;
  /** True when the packet review was shown this page as an image, so its quotes cannot be verified. */
  imageRead?: boolean;
}

export interface ExtractedPage {
  page: number;
  text: string;
  chars: number;
}

export interface PageCoverage {
  pages_total: number;
  pages_read: number;
  unread_pages: number[];
  sparse_pages: number[];
  /** Pages the OCR stage tried and could not read. A broken page, not a budget decision. */
  failed_pages?: number[];
  /** Pages the OCR allowance did not reach. A budget decision, not a broken page. */
  not_attempted_pages?: number[];
}

export interface DocumentCoverage extends PageCoverage {
  filename: string;
  error: string | null;
}

export interface PacketCoverage {
  partial: boolean;
  documents: DocumentCoverage[];
}

export interface DocumentSource {
  filename: string;
  pages: PageSource[];
}

export type CitationStatus =
  | "matched"
  | "ocr_unconfirmed"
  | "image_unconfirmed"
  | "not_matched"
  | "missing";

export type Severity = "high" | "medium" | "low" | "none";

export interface Figure {
  label: string;
  value: string;
  basis: string;
  page: number | null;
}

export interface Point {
  title: string;
  summary: string;
  details: string;
  is_red_flag: boolean;
  severity: Severity;
  category: string;
  page: number | null;
  quote: string;
  next_step: string;
  figures: Figure[];
  /** Filled in after the quick pass, once the page text is available to compare against. */
  citation?: CitationStatus;
}

export interface QuickResult {
  title: string;
  document_type: string;
  association: string;
  period: string;
  coverage: { note: string } & Partial<PageCoverage>;
  points: Point[];
  /** How the document was read: `text` when every page carried its own text, `vision` when any page
   *  needed transcription. The name is kept so a stored card keeps its shape. */
  mode: "text" | "vision";
  /** Pages that were transcribed from an image by the OCR stage. */
  vision_pages: number[];
}

export interface PageText {
  page: number;
  text: string;
}

export interface CitationItem {
  filename: string;
  page: number;
  quote: string;
  confirmed: boolean;
}

export interface VisionCitation {
  filename: string;
  page: number;
  quote: string;
  route: PageRoute;
}

export interface FindingCitationSummary {
  title: string;
  matched: number;
  ocrUnconfirmed: number;
  imageUnconfirmed: number;
  total: number;
}

export interface CitationReport {
  items: CitationItem[];
  visionItems: VisionCitation[];
  /** Quotes carried only by a transcription: the page was read, but not by its own text layer. */
  ocrItems: VisionCitation[];
  ocrUnconfirmed: number;
  confirmed: number;
  total: number;
  findings: FindingCitationSummary[];
}

export interface Usage {
  input: number;
  output: number;
}

export type DocStatus =
  | "awaiting"
  | "uploading"
  | "queued"
  | "extracting"
  | "vision"
  | "analyzing"
  | "ready"
  | "error";

export type ExportStatus = "rendering" | "ready" | "error";

export interface ExportState {
  status: ExportStatus;
  path?: string;
  error?: string;
}

export type DeepStatus = "idle" | "running" | "ready" | "error";

export interface DeepState {
  status: DeepStatus;
  report?: ReviewReport;
  citations?: CitationReport;
  usage?: Usage;
  ms?: number;
  coverage?: PacketCoverage;
  error?: string;
  export?: ExportState;
}

/** The model's report. Only the fields the exporter and the UI read are typed. */
export interface ReviewReport {
  association?: Record<string, unknown>;
  packet?: { assessment?: string } & Record<string, unknown>;
  documents_reviewed?: unknown[];
  key_figures?: unknown[];
  buyer_rules?: unknown[];
  findings: unknown[];
  missing_evidence?: unknown[];
  conflicts?: unknown[];
  legal_conflicts?: unknown[];
  checks_not_applicable?: unknown[];
  limitations?: unknown[];
  [key: string]: unknown;
}
