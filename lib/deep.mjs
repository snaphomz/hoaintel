// The deep pass: one Claude call over the whole packet, plus the citation check
// that makes the result worth trusting.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { postJson } from "./http.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RULES_PATH = join(HERE, "..", "prompts", "hoa-rules.md");
const INSTRUCTIONS_PATH = join(HERE, "..", "prompts", "analysis-instructions.md");

const maxChars = () => Number(process.env.DEEP_MAX_CHARS ?? 800_000);
const maxTokens = () => Number(process.env.DEEP_MAX_TOKENS ?? 25_000);

const cache = new Map();
async function load(path) {
  if (!cache.has(path)) cache.set(path, await readFile(path, "utf8"));
  return cache.get(path);
}

/** Exactly the page-text framing the Cloudflare pipeline used. */
export function asText(document) {
  return [
    `DOCUMENT: ${document.filename}\nPAGES: ${document.pages.length}`,
    ...document.pages.map((page) => [
      `<!-- page:${page.page} route:${page.route} -->`,
      ...(page.flags?.length ? [`<!-- FLAGS: ${page.flags.join(", ")} -->`] : []),
      page.text || "[no readable text on this page]",
    ].join("\n")),
  ].join("\n\n");
}

/** The quick pass, compressed to a hint. Never a substitute for page text. */
export function digest(quickResults) {
  const lines = [
    "QUICK-READ DIGEST — orientation only",
    "These are the first-pass flags from a cheap model reading the same pages. They may point you at a",
    "page. They may not replace the page text above. Verify every item against the quoting rules you",
    "were given: if the text above does not support an item, drop it. If you find something the digest",
    "missed, report it.",
    "",
  ];
  for (const entry of quickResults) {
    const result = entry?.result;
    if (!result) {
      lines.push(`${entry.name} · not read`);
      lines.push("");
      continue;
    }
    lines.push(
      `${entry.name} · ${result.document_type} · ${result.coverage.pages_read}/${result.coverage.pages_total} pages read`,
    );
    for (const point of result.points ?? []) {
      const flag = point.is_red_flag ? point.severity || "medium" : "none";
      const quote = point.quote ? ` — quote: "${point.quote.slice(0, 160)}"` : "";
      lines.push(`  - [${flag}|${point.category}] p.${point.page ?? "?"} ${point.title}: ${point.summary}${quote}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Tracks the top-level keys of a JSON object as its tokens arrive. A key that
 * has appeared means the previous section has closed, which is the only
 * progress signal that is not invented.
 *
 * State is carried across chunks: rescanning a window of the buffer would
 * restart at depth 0 and mistake nested keys for sections.
 */
export class KeyScanner {
  constructor() {
    this.depth = 0;
    this.mode = "normal";
    this.escaped = false;
    this.lastNonSpace = "";
    this.keys = [];
    this.keyBuffer = "";
    this.capturing = false;
    this.pendingKey = null;
  }

  push(chunk) {
    for (const char of chunk) this.step(char);
    return this.keys;
  }

  step(char) {
    if (this.mode === "string") {
      if (this.escaped) {
        if (this.capturing) this.keyBuffer += char;
        this.escaped = false;
        return;
      }
      if (char === "\\") {
        this.escaped = true;
        return;
      }
      if (char === '"') {
        this.lastNonSpace = '"';
        if (this.capturing && this.depth === 1) {
          this.pendingKey = this.keyBuffer;
          this.mode = "colon";
        } else {
          this.mode = "normal";
        }
        this.capturing = false;
        return;
      }
      if (this.capturing) this.keyBuffer += char;
      return;
    }

    if (this.mode === "colon") {
      if (/\s/.test(char)) return;
      if (char === ":") {
        if (this.pendingKey && !this.keys.includes(this.pendingKey)) this.keys.push(this.pendingKey);
        this.pendingKey = null;
        this.mode = "normal";
        return;
      }
      this.pendingKey = null;
      this.mode = "normal";
      return this.step(char);
    }

    if (char === '"') {
      this.mode = "string";
      this.escaped = false;
      this.capturing = this.depth === 1 && (this.lastNonSpace === "{" || this.lastNonSpace === ",");
      this.keyBuffer = "";
      return;
    }
    if (char === "{" || char === "[") this.depth++;
    else if (char === "}" || char === "]") this.depth--;
    if (!/\s/.test(char)) this.lastNonSpace = char;
  }
}

/**
 * The first complete JSON object in a string. Models sometimes wrap the report
 * in a sentence or a fence; the object itself is what the schema describes.
 */
export function firstJsonObject(text) {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

const normalizeCitation = (text) => text.normalize("NFKC").replace(/\s+/g, " ").trim();

/**
 * Every {filename, page, quote} in the report, checked against the page it
 * cites. Vision-read pages have no text layer to check against, so they are
 * reported separately instead of being scored as failures.
 */
export function verify(report, documents) {
  const index = documents.map((document) => ({
    filename: document.filename,
    pages: new Map(document.pages.map((page) => [page.page, page])),
  }));
  const byName = new Map(index.map((entry) => [entry.filename, entry.pages]));

  const items = [];
  const visionItems = [];

  function visit(value) {
    if (!value || typeof value !== "object") return;
    const candidate = value;
    if (
      typeof candidate.filename === "string" &&
      Number.isInteger(candidate.page) &&
      typeof candidate.quote === "string" &&
      candidate.quote.trim()
    ) {
      const page = byName.get(candidate.filename)?.get(candidate.page);
      const record = { filename: candidate.filename, page: candidate.page, quote: candidate.quote };
      if (page && page.route === "native") {
        items.push({ ...record, confirmed: normalizeCitation(page.text ?? "").includes(normalizeCitation(record.quote)) });
      } else if (page && page.route === "vision") {
        visionItems.push({ ...record, route: page.route });
      } else {
        // No such page, or a page with no readable text: nothing supports this quote.
        items.push({ ...record, confirmed: false });
      }
    }
    for (const child of Object.values(candidate)) visit(child);
  }
  visit(report);

  const confirmed = items.filter((item) => item.confirmed).length;
  return { items, visionItems, confirmed, total: items.length };
}

async function post(url, headers, payload, timeoutMs) {
  const response = await postJson(url, {
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
    timeoutMs,
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 400);
    const provider = url.includes("openai") || url.includes("chat/completions") ? "OpenAI" : url.includes("freeaiapikey") ? "FreeAIAPI" : "Claude";
    const error = new Error(`${provider} HTTP ${response.status}: ${body}`);
    error.retryable = response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
    throw error;
  }
  return response;
}

/**
 * @param {object} options
 * @param {string} options.apiKey
 * @param {{filename:string,pages:any[]}[]} options.documents
 * @param {{name:string,result:any}[]} options.quickResults
 * @param {(section:string) => void} options.onSection
 * @param {(text:string) => void} [options.onText]
 */
export async function runDeep({ apiKey, useGateway, model, documents, quickResults, onSection }) {
  const chars = documents.reduce(
    (total, document) => total + document.pages.reduce((sum, page) => sum + (page.text?.length ?? 0), 0),
    0,
  );
  if (chars > maxChars()) {
    throw new Error(`The extracted packet is ${chars.toLocaleString()} characters, over the ${maxChars().toLocaleString()} analysis budget`);
  }

  const rules = await load(RULES_PATH);
  const template = await load(INSTRUCTIONS_PATH);
  const instruction = template
    .replace("__ANALYSIS_DATE__", new Date().toISOString().slice(0, 10))
    .replace("__DOCUMENT_LIST__", () =>
      documents.map((document, index) => `${index + 1}. filename="${document.filename}" — ${document.pages.length} pages`).join("\n"),
    );

  const blocks = [
    ...documents.map((document) => asText(document)),
    digest(quickResults),
    instruction,
  ].map((text) => ({ type: "text", text }));

  let text = "";
  let stopped = false;
  let stopReason;
  let inputTokens = 0;
  let outputTokens = 0;
  const seen = new Set();
  const keys = new KeyScanner();

  const timeoutMs = Number(process.env.DEEP_TIMEOUT_MS ?? 360_000);
  const openai = model.startsWith("gpt-") || model.startsWith("openai/");
  const response = openai
    ? await post(
        useGateway ? "https://api.freeaiapikey.com/v1/chat/completions" : "https://api.openai.com/v1/chat/completions",
        { authorization: `Bearer ${apiKey}` },
        {
          model,
          temperature: 0,
          // gpt-4o-mini accepts at most 16,384 completion tokens.
          max_tokens: Math.min(maxTokens(), 16_384),
          stream: true,
          stream_options: { include_usage: true },
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: rules },
            { role: "user", content: blocks.map((block) => ({ type: "text", text: block.text })) },
          ],
        },
        timeoutMs,
      )
    : await post(
        useGateway ? "https://api.freeaiapikey.com/v1/messages" : "https://api.anthropic.com/v1/messages",
        {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        {
          model,
          max_tokens: maxTokens(),
          stream: true,
          output_config: { effort: "low" },
          system: rules,
          messages: [{ role: "user", content: blocks }],
        },
        timeoutMs,
      );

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
      const raw = line.slice(6).trim();
      if (raw === "[DONE]") continue;
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        continue;
      }
      if (openai) {
        const delta = event.choices?.[0]?.delta?.content;
        if (delta) {
          text += delta;
          for (const key of keys.push(delta)) {
            if (seen.has(key)) continue;
            seen.add(key);
            onSection(key);
          }
        }
        if (event.usage) {
          inputTokens = event.usage.prompt_tokens ?? inputTokens;
          outputTokens = event.usage.completion_tokens ?? outputTokens;
        }
        const finish = event.choices?.[0]?.finish_reason;
        if (finish) {
          stopped = true;
          stopReason = finish === "stop" ? "end_turn" : finish;
        }
        continue;
      }
      if (event.type === "error") throw new Error(`Claude stream error: ${event.error?.message ?? "unknown"}`);
      if (event.type === "message_start") inputTokens += event.message?.usage?.input_tokens ?? 0;
      if (event.type === "message_delta") {
        outputTokens += event.usage?.output_tokens ?? 0;
        stopReason = event.delta?.stop_reason ?? stopReason;
      }
      if (event.type === "message_stop") stopped = true;
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
        text += event.delta.text;
        for (const key of keys.push(event.delta.text)) {
          if (seen.has(key)) continue;
          seen.add(key);
          onSection(key);
        }
      }
    }
  }

  if (!stopped) throw new Error("The report stream ended early");
  if (stopReason !== "end_turn") throw new Error(`Incomplete report (${stopReason ?? "no stop reason"})`);

  let report;
  const body = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    report = JSON.parse(body);
  } catch {
    const object = firstJsonObject(body);
    if (!object) {
      throw new Error(
        `The report stream ended without a complete JSON object (${text.length.toLocaleString()} characters, stop reason ${stopReason}). It began: ${body.slice(0, 160)}`,
      );
    }
    try {
      report = JSON.parse(object);
    } catch (error) {
      throw new Error(`The report JSON could not be parsed: ${error.message}. It began: ${object.slice(0, 160)}`);
    }
  }
  if (!report || typeof report !== "object" || !Array.isArray(report.findings)) {
    throw new Error("The report is missing its findings");
  }

  return { report, usage: { input: inputTokens, output: outputTokens } };
}

