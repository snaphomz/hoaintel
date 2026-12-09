// The quick pass: one cheap model call per document, streamed, and turned into
// points the browser can render as they close.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { markPages, renderPagePng } from "./extract.mjs";
import { mapBounded, truncateMiddle } from "./util.mjs";
import { postJson } from "./http.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = join(HERE, "..", "prompts", "quick.md");

const MAX_TEXT = Number(process.env.QUICK_MAX_CHARS ?? 80_000);
const VISION_CONCURRENCY = 3;
const CATEGORIES = new Set(["money", "reserves", "condition", "insurance", "use", "governance", "exposure"]);
const SEVERITIES = new Set(["high", "medium", "low", "none"]);

let promptCache;
const prompt = async () => (promptCache ??= await readFile(PROMPT_PATH, "utf8"));

const str = (value) => (typeof value === "string" ? value.trim() : "");

function normalizeFigures(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((figure) => ({
      label: str(figure?.label),
      value: str(figure?.value),
      basis: str(figure?.basis) || "other",
      page: Number.isFinite(Number(figure?.page)) ? Number(figure.page) : null,
    }))
    .filter((figure) => figure.label && figure.value);
}

export function normalizePoint(raw) {
  if (!raw || typeof raw !== "object") return null;
  const title = str(raw.title);
  const summary = str(raw.summary);
  if (!title && !summary) return null;
  const page = Number(raw.page);
  const category = str(raw.category).toLowerCase();
  const severity = str(raw.severity).toLowerCase();
  const quote = str(raw.quote);
  return {
    title,
    summary,
    details: str(raw.details),
    is_red_flag: raw.is_red_flag === true,
    severity: SEVERITIES.has(severity) ? severity : raw.is_red_flag === true ? "medium" : "none",
    category: CATEGORIES.has(category) ? category : "governance",
    page: Number.isFinite(page) && page > 0 ? Math.trunc(page) : null,
    quote,
    next_step: str(raw.next_step),
    figures: normalizeFigures(raw.figures),
    quoted: Boolean(quote && Number.isFinite(page) && page > 0),
  };
}

/**
 * Walks the streaming buffer and returns every `points[]` object that has
 * closed. Re-scans from the array start each time: buffers are a few KB, and
 * correctness beats cleverness here.
 */
export class PointScanner {
  constructor() {
    this.buffer = "";
    this.emitted = 0;
  }

  push(chunk) {
    this.buffer += chunk;
    return this.drain();
  }

  drain() {
    const found = [];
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
        break;
      }
    }
    return found;
  }
}

async function postStream({ apiKey, useGateway, payload, onDelta, onUsage }) {
  const response = await postJson(useGateway ? "https://api.freeaiapikey.com/v1/chat/completions" : "https://api.openai.com/v1/chat/completions", {
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(payload),
    timeoutMs: Number(process.env.QUICK_TIMEOUT_MS ?? 120_000),
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 400);
    const error = new Error(`${useGateway ? "FreeAIAPI" : "OpenAI"} HTTP ${response.status}: ${body}`);
    error.retryable = response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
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
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = event.choices?.[0]?.delta?.content;
      if (delta) onDelta(delta);
      if (event.usage) onUsage?.(event.usage);
    }
  }
}

async function withRetry(operation, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!error?.retryable || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
    }
  }
}

/**
 * @param {object} options
 * @param {string} options.apiKey
 * @param {{index:number,name:string,path:string}} options.file
 * @param {{mode:string,textPages:any[],visionPages:any[]}} options.plan
 * @param {(event:{status:string,detail?:string}) => void} options.onStage
 * @param {(point:object,index:number) => void} options.onPoint
 */
export async function runQuick({ apiKey, useGateway, model, file, plan, onStage, onPoint }) {
  if (!apiKey) throw new Error(`${useGateway ? "FREEAIAPI_KEY" : "OPENAI_API_KEY"} is required for quick review`);
  const system = await prompt();
  const allPages = [...plan.textPages, ...plan.visionPages].sort((a, b) => a.page - b.page);
  const body = plan.textPages.length
    ? truncateMiddle(markPages(plan.textPages), MAX_TEXT)
    : { text: "", truncated: false };

  const usage = { input: 0, output: 0 };
  const images = [];

  if (plan.visionPages.length) {
    onStage({ status: "vision", detail: `reading ${plan.visionPages.length} page image${plan.visionPages.length === 1 ? "" : "s"}` });
    const rendered = await mapBounded(plan.visionPages, VISION_CONCURRENCY, async (page) => ({
      page: page.page,
      png: await renderPagePng(file.path, page.page),
    }));
    for (const { page, png } of rendered) {
      images.push({ page, url: `data:image/png;base64,${png.toString("base64")}` });
    }
  }

  const header = [
    `FILE: ${file.name}`,
    `PAGES: ${allPages.length}`,
    plan.visionPages.length
      ? `Read from page images: ${plan.visionPages.map((p) => p.page).join(", ")}. Every other page is text below.`
      : "The whole document arrived as text.",
    "",
  ].join("\n");

  const content = [{ type: "text", text: header + body.text }];
  for (const image of images) {
    content.push({ type: "text", text: `--- page ${image.page} (image) ---` });
    content.push({ type: "image_url", image_url: { url: image.url, detail: "high" } });
  }

  onStage({ status: "analyzing", detail: "flagging what the document discloses" });

  const payload = {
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
    scanner.buffer = "";
    scanner.emitted = 0;
    await postStream({
      apiKey,
      useGateway,
      payload,
      onDelta: (delta) => {
        full += delta;
        for (const { index, point } of scanner.push(delta)) onPoint(point, index);
      },
      onUsage: (reported) => {
        usage.input = reported.prompt_tokens ?? usage.input;
        usage.output = reported.completion_tokens ?? usage.output;
      },
    });
  });

  let parsed;
  try {
    parsed = JSON.parse(full.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error("The quick pass did not return valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.points)) {
    throw new Error("The quick pass returned no points array");
  }

  const points = parsed.points.map(normalizePoint).filter(Boolean);
  const pageTexts = Array.isArray(parsed.page_texts)
    ? parsed.page_texts
        .map((entry) => ({ page: Number(entry?.page), text: str(entry?.text) }))
        .filter((entry) => Number.isFinite(entry.page) && entry.page > 0)
    : [];

  return {
    result: {
      title: str(parsed.title) || file.name,
      document_type: str(parsed.document_type) || "other",
      association: str(parsed.association),
      period: str(parsed.period),
      coverage: {
        pages_read: Number(parsed.coverage?.pages_read) || allPages.length - plan.skippedPages.length,
        pages_total: Number(parsed.coverage?.pages_total) || allPages.length,
        note: [str(parsed.coverage?.note), plan.note].filter(Boolean).join(" "),
      },
      points,
      page_texts: pageTexts,
      mode: plan.mode,
      vision_pages: plan.visionPages.map((page) => page.page),
      skipped_pages: plan.skippedPages.map((page) => page.page),
    },
    usage,
  };
}

