// The OCR stage: one page image in, that page's text out.
//
// It exists as a stage of its own because a single call asked to transcribe *and* analyse returned
// points and no transcription on a real disclosure packet, and the document was then discarded even
// though it had been read. Transcription now has its own prompt, its own model call, its own retry and
// its own checkpoint, and no other stage can be blamed for its failures.
//
// What this module does not do: summarise, judge, score, or decide what matters. It reads the page.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { config, ROOT } from "./config.js";
import { renderPagePng } from "./extract.js";
import { postJson } from "./http.js";
import type { ExtractedPage, Usage } from "./types.js";
import { withRetry } from "./util.js";

/** One page, read. */
export interface OcrPage {
  page: number;
  text: string;
  ms?: number;
}

/** One page that would not read, and why — a gap the buyer is told about. */
export interface OcrFailure {
  page: number;
  reason: string;
}

/** The checkpoint: written after every page settles, so a resume never repeats a finished page. */
export interface OcrRecord {
  pages: OcrPage[];
  failed: OcrFailure[];
  /** Pages the allowance never reached. A budget decision, unlike `failed`. */
  notAttempted: number[];
  usage?: Usage;
  model: string;
  dpi: number;
  detail: string;
}

export function emptyRecord(): OcrRecord {
  return {
    pages: [],
    failed: [],
    notAttempted: [],
    usage: { input: 0, output: 0 },
    model: config.quickModel,
    dpi: config.pageDpi,
    detail: config.ocrImageDetail,
  };
}

export const transcriptsOf = (record: OcrRecord | null | undefined): Map<number, string> =>
  new Map((record?.pages ?? []).map((page) => [page.page, page.text]));

export const failedOf = (record: OcrRecord | null | undefined): number[] =>
  (record?.failed ?? []).map(({ page }) => page);

export const notAttemptedOf = (record: OcrRecord | null | undefined): number[] => record?.notAttempted ?? [];

/** The transcribed pages as text, so a transcription can be judged like a native text layer. */
export const recordsOf = (record: OcrRecord | null | undefined): ExtractedPage[] =>
  (record?.pages ?? []).map(({ page, text }) => ({ page, text, chars: text.replace(/\s/g, "").length }));

/** Read once per invocation; the prompt is the same for every page of every document. */
let cached: string | null = null;
async function transcriptionPrompt(): Promise<string> {
  cached ??= await readFile(join(ROOT, "prompts", "ocr.md"), "utf8");
  return cached;
}

export interface OcrOptions {
  apiKey: string | undefined;
  useGateway: boolean;
  model: string;
  /** The PDF on disk. Pages are rendered from it one at a time. */
  path: string;
  name: string;
  /** Pages to transcribe, in page order. Pages already in `existing` are skipped. */
  pages: readonly number[];
  /** What a previous run left. A page that finished is never sent twice. */
  existing?: OcrRecord | null;
  signal?: AbortSignal;
  onStage?: (detail: string) => void;
  /** Called after each page settles, with the whole record. Serialised; never concurrent. */
  onProgress?: (record: OcrRecord) => Promise<void>;
}

const retryable = (error: unknown): boolean => (error as { retryable?: boolean }).retryable === true;

/**
 * Read every requested page, bounded, and return the checkpoint.
 *
 * A page that fails after its retries is recorded and the run continues: one bad page is a gap in one
 * document, not a reason to lose the document.
 */
export async function runOcr(options: OcrOptions): Promise<OcrRecord> {
  const record: OcrRecord = options.existing
    ? { ...options.existing, usage: { ...(options.existing.usage ?? { input: 0, output: 0 }) } }
    : emptyRecord();
  record.model = options.model;
  record.dpi = config.pageDpi;
  record.detail = config.ocrImageDetail;

  const done = new Set(record.pages.map(({ page }) => page));
  // A page that failed on an earlier run is retried here: a transient model error must not be
  // permanent for a page, exactly as a failed card is not permanent for a document.
  const todo = options.pages.filter((page) => !done.has(page));
  if (!todo.length) return record;

  options.onStage?.(todo.length === 1 ? "transcribing 1 page image" : `transcribing ${todo.length} page images`);

  // Writes are chained so a snapshot can never overwrite a newer one.
  let writing: Promise<void> = Promise.resolve();
  const persist = (): Promise<void> => {
    const snapshot: OcrRecord = {
      ...record,
      pages: [...record.pages],
      failed: [...record.failed],
      usage: { ...(record.usage ?? { input: 0, output: 0 }) },
    };
    writing = writing.then(() => options.onProgress?.(snapshot)).catch(() => {});
    return writing;
  };

  const queue = [...todo];
  const width = Math.max(1, Math.min(config.ocrConcurrency, queue.length));

  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let page = queue.shift(); page !== undefined; page = queue.shift()) {
        const started = Date.now();
        // A retried page replaces its own earlier verdict; it must not accumulate failures.
        record.failed = record.failed.filter((failure) => failure.page !== page);
        try {
          const { text, usage } = await withRetry(() => readPage(page), {
            signal: options.signal,
            // The first attempt plus OCR_RETRIES. A page is a small, self-contained request, so a
            // retry costs a page rather than the document.
            attempts: 1 + config.ocrRetries,
            retryable,
          });
          record.pages.push({ page, text, ms: Date.now() - started });
          if (record.usage) {
            record.usage.input += usage.input;
            record.usage.output += usage.output;
          }
          options.onStage?.(`transcribed page ${page}`);
        } catch (error) {
          if (options.signal?.aborted) throw error;
          record.failed.push({ page, reason: reasonOf(error) });
          options.onStage?.(`page ${page} could not be transcribed`);
        }
        await persist();
      }
    }),
  );

  record.pages.sort((a, b) => a.page - b.page);
  record.failed.sort((a, b) => a.page - b.page);
  await persist();
  return record;

  /** One page, one request. Throws a `retryable` error when the provider asked for a retry. */
  async function readPage(page: number): Promise<{ text: string; usage: Usage }> {
    const apiKey = options.apiKey;
    if (!apiKey) throw new Error(`${options.useGateway ? "FREEAIAPI_KEY" : "OPENAI_API_KEY"} is required for OCR`);
    const png = await renderPagePng(options.path, page, options.signal);
    const url = `data:image/png;base64,${png.toString("base64")}`;

    const response = await postJson(`${config.openaiBase}/chat/completions`, {
      headers: {
        "content-type": "application/json",
        // The gateway and the direct API both take the key as a bearer token, as the quick pass does.
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: options.model,
        ...(options.useGateway ? {} : { temperature: 0 }),
        max_tokens: config.ocrMaxTokens,
        messages: [
          { role: "system", content: await transcriptionPrompt() },
          {
            role: "user",
            content: [
              { type: "text", text: `Transcribe page ${page} of ${options.name}.` },
              { type: "image_url", image_url: { url, detail: record.detail } },
            ],
          },
        ],
      }),
      timeoutMs: config.ocrTimeoutMs,
      signal: options.signal,
    });

    const body = await response.text();
    if (!response.ok) {
      throw Object.assign(new Error(`OCR HTTP ${response.status}`), {
        retryable: response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500,
      });
    }
    const parsed = JSON.parse(body) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = unfence((parsed.choices?.[0]?.message?.content ?? "").trim());
    if (!text) throw Object.assign(new Error("the model returned no transcription"), { retryable: true });
    return {
      text,
      usage: { input: parsed.usage?.prompt_tokens ?? 0, output: parsed.usage?.completion_tokens ?? 0 },
    };
  }
}

/**
 * Models wrap a transcription in a Markdown code fence even when told not to — observed on the first
 * real scanned page. Removing it is cheaper than arguing with the prompt, and the fence is never part
 * of the document.
 */
export function unfence(text: string): string {
  const wrapped = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(text);
  return (wrapped?.[1] ?? text).trim();
}

const reasonOf = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
};
