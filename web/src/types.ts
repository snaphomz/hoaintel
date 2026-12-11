// What the browser receives from the server. Mirrors server/types.ts for the fields the UI reads.

export type DocStatus =
  | "awaiting"
  | "uploading"
  | "queued"
  | "extracting"
  | "vision"
  | "analyzing"
  | "ready"
  | "error";

export type CitationStatus =
  | "matched"
  | "ocr_unconfirmed"
  | "image_unconfirmed"
  | "not_matched"
  | "missing";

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
  severity: "high" | "medium" | "low" | "none";
  category: string;
  page: number | null;
  quote: string;
  next_step: string;
  figures: Figure[];
  citation?: CitationStatus;
}

export interface PageCoverage {
  pages_total: number;
  pages_read: number;
  unread_pages: number[];
  sparse_pages: number[];
  note?: string;
}

export interface QuickResult {
  title: string;
  document_type: string;
  association: string;
  period: string;
  coverage: PageCoverage;
  points: Point[];
  mode: "text" | "vision";
  vision_pages: number[];
}

export interface DocumentCoverage extends PageCoverage {
  filename: string;
  error: string | null;
}

export interface PacketCoverage {
  partial: boolean;
  documents: DocumentCoverage[];
}

export interface CitationItem {
  filename: string;
  page: number;
  quote: string;
  confirmed: boolean;
}

export interface FindingSummary {
  title: string;
  matched: number;
  ocrUnconfirmed?: number;
  imageUnconfirmed: number;
  total: number;
}

export interface CitationReport {
  items: CitationItem[];
  visionItems: { filename: string; page: number; quote: string }[];
  /** Quotes read off a scan by the OCR stage: matched, but not against the PDF's own text. */
  ocrUnconfirmed?: number;
  confirmed: number;
  total: number;
  findings: FindingSummary[];
}

export interface UiFile {
  index: number;
  name: string;
  size: number;
  status: DocStatus;
  detail?: string;
  error?: string | null;
  includedInReview?: boolean;
  livePoints: Point[];
  result?: QuickResult;
  coverage?: PageCoverage;
}

export interface ExportState {
  status: "rendering" | "ready" | "error";
  error?: string;
  pdf?: string | null;
}

export interface UiDeep {
  status: "idle" | "running" | "ready" | "error";
  sections: string[];
  citations?: CitationReport;
  coverage?: PacketCoverage;
  error?: string;
  export?: ExportState;
}

export interface Selection {
  fileIndex: number;
  pointIndex: number;
  page: number;
}
