// The quick pass: one cheap model call per document, streamed, turned into points the
// browser can render as they close.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { VISION_CONCURRENCY } from "./constants.js";
import { markPages, renderPagePng } from "./extract.js";
import { postJson } from "./http.js";
import { mapBounded, truncateMiddle, withRetry } from "./util.js";
import type { ExtractedPage, Figure, PageSource, PageText, Point, QuickResult, Severity, Usage } from "./types.js";

const CATEGORIES = new Set(["money", "reserves", "condition", "insurance", "use", "governance", "exposure"]);
const SEVERITIES = new Set(["high", "medium", "low", "none"]);

let promptCache: string | undefined;
const prompt = async (): Promise<string> =>
  (promptCache ??= await readFile(join(config.promptsDir, "quick.md"), "utf8"));

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function normalizeFigures(raw: unknown): Figure[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((figure: unknown) => {
      const entry = (figure ?? {}) as Record<string, unknown>;
      return {
        label: str(entry.label),
        value: str(entry.value),
        basis: str(entry.basis) || "other",
        page: Number.isFinite(Number(entry.page)) ? Number(entry.page) : null,
      };
    })
    .filter((figure) => figure.label && figure.value);
}

export function normalizePoint(raw: unknown): Point | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const title = str(value.title);
  const summary = str(value.summary);
  if (!title && !summary) return null;
  const page = Number(value.page);
  const category = str(value.category).toLowerCase();
  const severity = str(value.severity).toLowerCase();
  const quote = str(value.quote);
  const flagged = value.is_red_flag === true;
  return {
    title,
    summary,
    details: str(value.details),
    is_red_flag: flagged,
    severity: (SEVERITIES.has(severity) ? severity : flagged ? "medium" : "none") as Severity,
    category: CATEGORIES.has(category) ? category : "governance",
    page: Number.isSafeInteger(page) && page > 0 ? page : null,
    quote,
    next_step: str(value.next_step),
    figures: normalizeFigures(value.figures),
  };
}

export interface ScannedPoint {
  index: number;
  point: Point;
}

/**
 * Walks the streaming buffer and returns every `points[]` object that has closed.
 * Re-scans from the array start each time: buffers are a few KB, and correctness
 * beats cleverness here.
 */
export class PointScanner {
  buffer = "";
  emitted = 0;
  /** Where the `]` that closed the points array sits in `buffer`, once it has closed. */
  arrayEnd: number | null = null;

  reset(): void {
    this.buffer = "";
    this.emitted = 0;
    this.arrayEnd = null;
  }

  push(chunk: string): ScannedPoint[] {
    this.buffer += chunk;
    return this.drain();
  }

  private drain(): ScannedPoint[] {
    const found: ScannedPoint[] = [];
    const key = /"points"\s*:\s*\[/.exec(this.buffer);
    if (!key) return found;
    const start = key.index + key[0].length;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let objectStart = -1;
    let index = 0;

    for (let position = start; position < this.buffer.length; position++) {
      const char = this.buffer[position];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === "{") {
        if (depth === 0) objectStart = position;
        depth++;
      } else if (char === "}") {
        depth--;
        if (depth === 0 && objectStart >= 0) {
          const slice = this.buffer.slice(objectStart, position + 1);
          try {
            const point = normalizePoint(JSON.parse(slice));
            index++;
            if (point && index > this.emitted) {
              this.emitted = index;
              found.push({ index: index - 1, point });
            }
          } catch {
            // A half-written object that happened to balance: skip it, keep going.
          }
          objectStart = -1;
        }
      } else if (char === "]" && depth === 0) {
        this.arrayEnd = position;
        break;
      }
    }
    return found;
  }
}

/**
 * Parse a response cut off after its points array closed. Everything a card needs — title, type,
 * coverage, page_texts — has already arrived by the time the `]` appears, so the card is whole.
 */
export function salvageCut(text: string, arrayEnd: number | null): Record<string, unknown> | null {
  if (arrayEnd === null || arrayEnd < 0 || arrayEnd >= text.length) return null;
  const prefix = text.slice(0, arrayEnd + 1).replace(/^```(?:json)?\s*/, "");
  try {
    const parsed: unknown = JSON.parse(`${prefix}}`);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface StreamOptions {
  apiKey: string;
  useGateway: boolean;
  payload: Record<string, unknown>;
  onDelta: (delta: string) => void;
  onUsage?: (usage: { prompt_tokens?: number; completion_tokens?: number }) => void;
  signal?: AbortSignal;
}

async function postStream({ apiKey, useGateway, payload, onDelta, onUsage, signal }: StreamOptions): Promise<string | undefined> {
  const response = await postJson(
    `${config.openaiBase}/chat/completions`,
    {
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      timeoutMs: config.quickTimeoutMs,
      signal,
    },
  );
  if (!response.ok) {
    const body = (await response.text()).slice(0, 400);
    const error = Object.assign(
      new Error(`${useGateway ? "FreeAIAPI" : "OpenAI"} HTTP ${response.status}: ${body}`),
      { retryable: response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500 },
    );
    throw error;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let finish: string | undefined;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (data === "[DONE]") continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (event.error) throw new Error("The quick-review stream failed");
      const choice = (event.choices as Array<Record<string, unknown>> | undefined)?.[0];
      finish = (choice?.finish_reason as string | undefined) ?? finish;
      const delta = (choice?.delta as { content?: string } | undefined)?.content;
      if (delta) onDelta(delta);
      if (event.usage) onUsage?.(event.usage as { prompt_tokens?: number; completion_tokens?: number });
    }
  }
  return finish;
}

export interface QuickPlan {
  mode: "text" | "vision";
  textPages: PageSource[];
  visionPages: ExtractedPage[];
  totalPages: number;
}

export interface QuickOptions {
  apiKey: string | undefined;
  useGateway: boolean;
  model: string;
  file: { index: number; name: string; path: string };
  plan: QuickPlan;
  onStage: (event: { status: "analyzing" | "vision"; detail?: string }) => void;
  /** Optional: only an SSE reader wants each point the moment it closes. The worker does not. */
  onPoint?: (point: Point, index: number) => void;
  signal?: AbortSignal;
}

export async function runQuick({
  apiKey,
  useGateway,
  model,
  file,
  plan,
  onStage,
  onPoint,
  signal,
}: QuickOptions): Promise<{ result: QuickResult; usage: Usage }> {
  if (!apiKey) throw new Error(`${useGateway ? "FREEAIAPI_KEY" : "OPENAI_API_KEY"} is required for quick review`);
  const system = await prompt();
  const body = plan.textPages.length
    ? truncateMiddle(markPages(plan.textPages), config.quickMaxChars)
    : { text: "", truncated: false };

  const usage: Usage = { input: 0, output: 0 };
  const images: { page: number; url: string }[] = [];

  if (plan.visionPages.length) {
    onStage({
      status: "vision",
      detail: `reading ${plan.visionPages.length} page image${plan.visionPages.length === 1 ? "" : "s"}`,
    });
    const rendered = await mapBounded(plan.visionPages, VISION_CONCURRENCY, async (page) => ({
      page: page.page,
      png: await renderPagePng(file.path, page.page, signal),
    }));
    for (const { page, png } of rendered) {
      images.push({ page, url: `data:image/png;base64,${png.toString("base64")}` });
    }
  }

  const header = [
    `FILE: ${file.name}`,
    `SOURCE PAGES: ${plan.totalPages}. Pages without provided content may be unreadable.`,
    plan.visionPages.length
      ? `Read from page images: ${plan.visionPages.map((page) => page.page).join(", ")}. Available text is below.`
      : "Available page text is below.",
    "",
  ].join("\n");

  const content: Array<Record<string, unknown>> = [{ type: "text", text: header + body.text }];
  for (const image of images) {
    content.push({ type: "text", text: `--- page ${image.page} (image) ---` });
    content.push({ type: "image_url", image_url: { url: image.url, detail: "high" } });
  }

  onStage({ status: "analyzing", detail: "flagging what the document discloses" });

  const payload: Record<string, unknown> = {
    model,
    ...(useGateway ? {} : { temperature: 0 }),
    max_tokens: 4096,
    stream: true,
    stream_options: { include_usage: true },
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content },
    ],
  };

  const scanner = new PointScanner();
  let full = "";

  await withRetry(async () => {
    full = "";
    scanner.reset();
    await postStream({
      apiKey,
      useGateway,
      payload,
      signal,
      onDelta: (delta) => {
        full += delta;
        if (!signal?.aborted) {
          for (const { index, point } of scanner.push(delta)) onPoint?.(point, index);
        }
      },
      onUsage: (reported) => {
        usage.input = reported.prompt_tokens ?? usage.input;
        usage.output = reported.completion_tokens ?? usage.output;
      },
    });
  }, { signal });

  // `points` is the last member of the schema, so a response whose array closed is complete even
  // when the closing brace never arrived. That bracket is the only durable product the scanner has
  // under the worker, where there is no socket to feed.
  if (scanner.arrayEnd === null) throw new Error("The quick review did not complete");

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(full.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")) as Record<string, unknown>;
  } catch {
    parsed = salvageCut(full, scanner.arrayEnd);
  }
  if (!parsed) throw new Error("The quick pass did not return valid JSON");
  if (!Array.isArray(parsed.points)) throw new Error("The quick pass returned no points array");

  const points = (parsed.points as unknown[]).map(normalizePoint).filter((point): point is Point => point !== null);

  const pageTexts: PageText[] = Array.isArray(parsed.page_texts)
    ? (parsed.page_texts as unknown[])
        .map((entry) => {
          const page = Number((entry as Record<string, unknown>)?.page);
          return { page, text: str((entry as Record<string, unknown>)?.text) };
        })
        .filter((entry) => Number.isSafeInteger(entry.page) && entry.page > 0)
    : [];

  const coverage = (parsed.coverage ?? {}) as { note?: unknown };

  return {
    result: {
      title: str(parsed.title) || file.name,
      document_type: str(parsed.document_type) || "other",
      association: str(parsed.association),
      period: str(parsed.period),
      coverage: {
        note: [
          body.truncated
            ? "The quick review omitted the middle of the extracted text. The packet review uses the full available text."
            : "",
          str(coverage.note),
        ]
          .filter(Boolean)
          .join(" "),
      },
      points,
      page_texts: pageTexts,
      mode: plan.mode,
      vision_pages: plan.visionPages.map((page) => page.page),
    },
    usage,
  };
}
