/** Domain types shared by the server. The web app keeps its own copy in web/src/types.ts. */

export type PageRoute = "native" | "vision" | "empty";

/** One page of one document, as the review sees it. */
export interface PageSource {
  page: number;
  /** Native text, plus any image transcription appended under its own heading. */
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

export type CitationStatus = "matched" | "image_unconfirmed" | "not_matched" | "missing";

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
  /** Dropped before the result leaves the server: the text is only needed for citation checks. */
  page_texts?: PageText[];
  mode: "text" | "vision";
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
  imageUnconfirmed: number;
  total: number;
}

export interface CitationReport {
  items: CitationItem[];
  visionItems: VisionCitation[];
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
