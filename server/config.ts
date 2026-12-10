// One place for every environment-derived value. Imported once, after .env is read,
// so no module can capture a default before the real value exists.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The project root, found by walking up to the folder that holds prompts/ and export/. */
function findRoot(start: string): string {
  let dir = start;
  for (let depth = 0; depth < 6; depth++) {
    if (existsSync(join(dir, "prompts")) && existsSync(join(dir, "export"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));

/** Minimal .env reader: KEY=value, # comments, optional quotes. Never overwrites the real environment. */
export function loadEnv(file: string): void {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnv(process.env.HOAINTEL_ENV_FILE ? resolve(process.env.HOAINTEL_ENV_FILE) : join(ROOT, ".env"));

function limit(name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}

const envPort = process.env.PORT === undefined ? undefined : Number(process.env.PORT);
const argPort = process.argv[2] === undefined ? undefined : Number(process.argv[2]);
const port =
  envPort !== undefined && Number.isSafeInteger(envPort) && envPort > 0
    ? envPort
    : argPort !== undefined && Number.isSafeInteger(argPort) && argPort > 0
      ? argPort
      : 8099;

const provider = process.env.AI_PROVIDER || "direct";
if (provider !== "direct" && provider !== "freeaiapi") {
  throw new Error("AI_PROVIDER must be direct or freeaiapi");
}
const useGateway = provider === "freeaiapi";
const gatewayKey = process.env.FREEAIAPI_KEY?.trim();

export const config = {
  root: ROOT,
  host: process.env.HOST ?? "127.0.0.1",
  port,
  provider,
  useGateway,
  // A test sets HOAINTEL_TEST_MODEL_BASE to point both providers at a local stub. The
  // ambient ANTHROPIC_BASE_URL and OPENAI_BASE_URL are deliberately ignored, so a shell
  // variable can never redirect a real run.
  openaiBase: process.env.HOAINTEL_TEST_MODEL_BASE
    ? `${process.env.HOAINTEL_TEST_MODEL_BASE}/v1`
    : useGateway
      ? "https://api.freeaiapikey.com/v1"
      : "https://api.openai.com/v1",
  anthropicBase: process.env.HOAINTEL_TEST_MODEL_BASE
    ? `${process.env.HOAINTEL_TEST_MODEL_BASE}/v1`
    : useGateway
      ? "https://api.freeaiapikey.com/v1"
      : "https://api.anthropic.com/v1",

  webDir: join(ROOT, "dist", "web"),
  promptsDir: join(ROOT, "prompts"),
  exportDir: join(ROOT, "export"),
  runsDir: process.env.HOAINTEL_RUNS_DIR ? resolve(process.env.HOAINTEL_RUNS_DIR) : join(ROOT, "runs"),
  /** The S3 bucket holding job state. Only read by the deployed paths; unset locally. */
  s3Bucket: process.env.S3_BUCKET ?? "hoaintel",

  maxFile: 12 * 1024 * 1024,
  maxFiles: 8,
  maxPages: limit("MAX_PAGES_PER_FILE", 400),
  // Extraction, four OCR waves and the analysis. §6 of the design carries the arithmetic: 45 s was
  // one fast call and is not a document any more.
  docTimeoutMs: limit("DOC_TIMEOUT_MS", 300_000, 1, 3_600_000),
  mixedVisionPages: limit("MIXED_VISION_PAGES", 0, 0, 30),
  /** Pages OCR may transcribe per document. Bounds both image spend and the worker's time budget. */
  ocrPagesPerDocument: limit("OCR_PAGES_PER_DOCUMENT", 10, 0, 30),
  ocrConcurrency: limit("OCR_CONCURRENCY", 3, 1, 10),
  // Measured on a dense scanned page: about 50 s at detail high. 30 s failed a legible page.
  ocrTimeoutMs: limit("OCR_TIMEOUT_MS", 90_000, 1_000, 300_000),
  ocrRetries: limit("OCR_RETRIES", 1, 0, 3),
  ocrMaxTokens: limit("OCR_MAX_TOKENS", 4_000, 256, 16_000),
  /** Pages the packet review may read as images, per document and across the packet. */
  deepVisionPages: limit("DEEP_VISION_PAGES", 40, 0, 400),
  deepVisionPagesTotal: limit("DEEP_VISION_PAGES_TOTAL", 80, 0, 800),
  quickMaxChars: limit("QUICK_MAX_CHARS", 80_000),
  quickTimeoutMs: limit("QUICK_TIMEOUT_MS", 120_000),
  deepMaxChars: limit("DEEP_MAX_CHARS", 800_000),
  deepMaxTokens: limit("DEEP_MAX_TOKENS", 25_000),
  // Well inside the 840 s worker budget: a deep call that outlived it would be killed without
  // a checkpoint, which is the one failure the design cannot resume from.
  deepTimeoutMs: limit("DEEP_TIMEOUT_MS", 600_000, 60_000, 3_600_000),
  pageDpi: limit("PAGE_DPI", 140, 36, 600),
  /** How much of a page image the model is asked to look at. `high` measured 25,515 tokens, `low` 2,847. */
  ocrImageDetail: detailOf(process.env.OCR_IMAGE_DETAIL),
  pageViewDpi: limit("PAGE_VIEW_DPI", 120, 36, 600),

  maxActiveJobs: limit("MAX_ACTIVE_JOBS", 3),
  maxRetainedJobs: limit("MAX_RETAINED_JOBS", 50),
  jobTtlMs: limit("HOAINTEL_RETENTION_HOURS", 24, 1, 720) * 3_600_000,
  uploadTtlMs: 15 * 60_000,
  maxRetries: 3,
  maxEventClients: 3,
  maxPageReads: 4,

  quickModel: process.env.QUICK_MODEL ?? (useGateway ? "openai/gpt-6.2-sol" : "gpt-4o-mini"),
  deepModel: useGateway ? "anthropic/claude-haiku-5.5" : (process.env.DEEP_MODEL ?? "claude-sonnet-5-5"),
};

/** Only the two values the provider understands. */
function detailOf(raw: string | undefined): "high" | "low" | "auto" {
  const value = (raw ?? "high").trim().toLowerCase();
  if (value !== "high" && value !== "low" && value !== "auto") {
    throw new Error("OCR_IMAGE_DETAIL must be high, low or auto");
  }
  return value;
}

export const apiKeys = {
  openai: (): string | undefined =>
    useGateway ? gatewayKey : (process.env.OPENAI_API_KEY ?? process.env.HOAINTEL_OPENAI_API_KEY),
  anthropic: (): string | undefined =>
    useGateway ? gatewayKey : (process.env.ANTHROPIC_API_KEY ?? process.env.HOAINTEL_API_KEY),
};

/** The deep pass may run on either provider, so it picks the key that matches its model. */
export const deepKey = (): string | undefined =>
  /^(gpt-|openai\/)/.test(config.deepModel) ? apiKeys.openai() : apiKeys.anthropic();
