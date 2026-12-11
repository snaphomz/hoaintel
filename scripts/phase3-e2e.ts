// Hosted browser flow with the real controller and worker, Floci's S3 and a stub model.
//
// Nothing here reaches a real model: the stub answers both provider shapes and records what it was
// sent, so "the review received the images" is an assertion about bytes that left the process.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";
import { dense, pdf, reserve } from "./smoke-pdf.js";

if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(process.env.AWS_ENDPOINT_URL ?? "")) {
  throw new Error("Set AWS_ENDPOINT_URL to a local S3 emulator.");
}

// ---------------------------------------------------------------- fixtures

const native = pdf([{ text: dense }, { text: reserve }]);

const scanned = pdf([{ drawOnly: true }, { drawOnly: true }, { drawOnly: true }]);

// ------------------------------------------------------------ stub model

const captured: { path: string; body: Record<string, unknown> }[] = [];

const points = JSON.stringify({
  title: "Disclosure",
  document_type: "other",
  coverage: { note: "" },
  page_texts: [],
  points: [
    {
      title: "Special assessment",
      summary: "An $18,000 per unit assessment is disclosed.",
      details: "Payable in three installments.",
      is_red_flag: true,
      severity: "high",
      category: "money",
      page: 1,
      quote: "Special assessment: $18,000 per unit, payable in three installments.",
      next_step: "Ask for the collection schedule and any delinquency list.",
      figures: [{ label: "Special assessment", value: "$18,000", basis: "disclosed", page: 1 }],
    },
  ],
});

const report = JSON.stringify({
  association: "Fixture HOA",
  packet: { assessment: "A small fixture packet." },
  documents_reviewed: [],
  key_figures: [],
  buyer_rules: [],
  findings: [
    {
      rule_id: "r1",
      rule_title: "Special assessment",
      status: "fail",
      severity: "high",
      why_it_matters: "Money owed.",
      means: "The buyer pays it.",
      does_not_establish: "Whether it has been paid.",
      evidence: [
        { filename: "native.pdf", page: 1, quote: "Special assessment: $18,000 per unit, payable in three installments." },
        { filename: "scanned.pdf", page: 2, quote: "The reserve study was not provided in this packet." },
      ],
      calculation: "",
      next_action: "Ask for the payment schedule.",
      classification: "informational",
      requirement_type: "due_diligence",
    },
  ],
  missing_evidence: [],
  conflicts: [],
  checks_not_applicable: [],
  legal_conflicts: [],
  limitations: [],
});

const stub = createServer((req: IncomingMessage, res: ServerResponse) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      parsed = { raw: body.slice(0, 200) };
    }
    captured.push({ path: req.url ?? "", body: parsed });

    if ((req.url ?? "").endsWith("/messages")) {
      const events = [
        { type: "message_start", message: { usage: { input_tokens: 100 } } },
        { type: "content_block_delta", delta: { type: "text_delta", text: report } },
        { type: "message_delta", usage: { output_tokens: 50 }, delta: { stop_reason: "end_turn" } },
        { type: "message_stop" },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
      return;
    }

    // OCR takes a single page and returns JSON. The packet review consumes the transcription.
    if (parsed.stream !== true && JSON.stringify(parsed).includes("image_url")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "The reserve study was not provided in this packet." } }] }));
      return;
    }
    const chunk = {
      choices: [{ delta: { content: points }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
});

const serve = process.env.HOAINTEL_SMOKE_SERVE === "1";
const liveModels = serve && process.env.HOAINTEL_LIVE_LLM === "true";
if (!liveModels) await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubAddress = stub.address();

Object.assign(process.env, {
  AI_PROVIDER: "direct",
  ...(liveModels ? { HOAINTEL_TEST_MODEL_BASE: "" } : {
    OPENAI_API_KEY: "fixture",
    ANTHROPIC_API_KEY: "fixture",
    HOAINTEL_TEST_MODEL_BASE: `http://127.0.0.1:${typeof stubAddress === "object" ? stubAddress?.port : ""}`,
  }),
  QUICK_MODEL: "gpt-4o-mini",
  DEEP_MODEL: "claude-haiku-5-5",
  DEEP_MAX_TOKENS: "25000",
  MIXED_VISION_PAGES: "0",
  HOAINTEL_DEMO_MODE: "1",
  AWS_ACCESS_KEY_ID: "test",
  AWS_SECRET_ACCESS_KEY: "test",
  S3_BUCKET: `hoaintel-smoke-${Date.now()}`,
  AWS_REGION: "us-east-1",
});

// ------------------------------------------------------------------ setup

const { CreateBucketCommand, PutBucketCorsCommand } = await import("@aws-sdk/client-s3");
const { markerKey, readState } = await import("../server/job-state.js");
const { S3Store, s3Client } = await import("../server/store.js");
const { handler } = await import("../server/lambda-worker.js");
const { createController } = await import("../server/controller.js");
const { handle, liveDeps } = await import("../server/controller-handler.js");
if (liveModels) {
  const { apiKeys } = await import("../server/config.js");
  if (!apiKeys.openai()?.trim() || !apiKeys.anthropic()?.trim()) {
    throw new Error("Live preview requires OPENAI_API_KEY and ANTHROPIC_API_KEY.");
  }
}

const bucket = process.env.S3_BUCKET as string;
const client = s3Client();
await client.send(new CreateBucketCommand({ Bucket: bucket }));
const origin = "http://127.0.0.1:4173";
await client.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: { CORSRules: [{
  AllowedOrigins: [origin], AllowedMethods: ["POST", "GET", "HEAD"], AllowedHeaders: ["*"],
}] } }));
const store = new S3Store(bucket);
let jobId = "";
let userId = "";
let work: ReturnType<typeof handler> | undefined;
const controller = createController({
  ...liveDeps(store),
  async invoke(id, owner) {
    if (serve) {
      void handler({ jobId: id, userId: owner }, { store }).catch((error) => {
        console.error("Local worker failed:", error);
      });
      return;
    }
    jobId = id;
    userId = owner;
    work = handler({ jobId, userId }, { store });
  },
});
const api = createServer(async (req, res) => {
  // Emulate API Gateway's HTTP v2 event and managed CORS; the controller and signer are real.
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, if-none-match, x-job-access");
  res.setHeader("access-control-expose-headers", "etag");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const url = new URL(req.url ?? "/", origin);
  const headers = Object.fromEntries(Object.entries(req.headers).map(([key, value]) =>
    [key, Array.isArray(value) ? value.join(",") : value]));
  const result = await handle({
    rawPath: url.pathname, rawQueryString: url.search.slice(1), headers,
    requestContext: { http: { method: req.method } }, body: Buffer.concat(chunks).toString(),
  }, controller);
  res.writeHead(result.statusCode, result.headers);
  res.end(Buffer.from(result.body, result.isBase64Encoded ? "base64" : "utf8"));
});
await new Promise<void>((resolve) => api.listen(8097, "127.0.0.1", resolve));
const frontend = await preview({ preview: { host: "127.0.0.1", port: 4173, strictPort: true } });
if (serve) {
  console.log(`HOAIntel demo preview: ${origin} (local S3 and ${liveModels ? "live OpenAI and Anthropic" : "model fixtures"})`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await frontend.close();
  api.close();
  if (stub.listening) stub.close();
  process.exit(0);
}
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ acceptDownloads: true });
  await page.goto(origin);
  await page.locator('input[type="file"]').setInputFiles([
    { name: "native.pdf", mimeType: "application/pdf", buffer: native },
    { name: "scanned.pdf", mimeType: "application/pdf", buffer: scanned },
  ]);
  const downloadButton = page.getByRole("button", { name: "Download the report" });
  await downloadButton.waitFor({ timeout: 60_000 });
  const statusPath = `http://127.0.0.1:8097/api/jobs/${jobId}/status`;
  assert.equal((await fetch(statusPath)).status, 401);
  assert.equal((await fetch(statusPath, { headers: { "x-job-access": "x".repeat(43) } })).status, 404);
  await page.reload();
  await downloadButton.waitFor();
  const png = page.waitForResponse((response) => response.url().includes("/pages/") && response.url().includes(".png"));
  await page.locator(".card summary").filter({ hasText: "Special assessment" }).first().click();
  assert.equal((await png).status(), 200);
  const frame = page.locator("object.page-frame");
  await frame.waitFor();
  await page.waitForFunction(`Boolean(document.querySelector("object")?.contentDocument?.querySelector('rect[fill-opacity]'))`);
  const fullSize = await page.getByRole("link", { name: "Open full size" }).getAttribute("href");
  assert.ok(fullSize);
  assert.match((await fetch(fullSize)).headers.get("content-type") ?? "", /image\/png/);
  const downloaded = page.waitForEvent("download");
  await downloadButton.click();
  assert.equal(await (await downloaded).failure(), null);
  console.log("PASS  Browser uploaded directly, polled, rendered highlighted evidence and downloaded the report");
} finally {
  await browser.close();
  await frontend.close();
  api.close();
  stub.close();
}
const base = `jobs/${userId}/${jobId}`;

// ------------------------------------------------------------------- run

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`PASS  ${name.padEnd(62)} ${detail}`);
    pass++;
  } else {
    console.log(`FAIL  ${name.padEnd(62)} ${detail}`);
    fail++;
  }
}

const result = await work;
const finalState = await readState(store, userId, jobId);

const cards = [];
for (const index of [0, 1]) cards.push(await store.get(`${base}/cards/document-${String(index).padStart(2, "0")}.json`));
const extracted = [];
for (const index of [0, 1]) extracted.push(await store.get(`${base}/extracted/document-${String(index).padStart(2, "0")}.json`));
const review = await store.get(`${base}/review/review.json`);
const pdfBytes = await store.getBytes(`${base}/exports/final-report.pdf`);
const marker = await store.get(markerKey(jobId));

const deepCalls = captured.filter((entry) => entry.path.endsWith("/messages"));
const deepContent = (deepCalls[0]?.body.messages as { content: { type: string; text?: string }[] }[] | undefined)?.[0]?.content ?? [];
const deepText = JSON.stringify(deepContent);

// ------------------------------------------------------------- assertions

check("the handler ran and acquired the lease", result?.ok === true, JSON.stringify(result));
check("the job reached ready", finalState?.state.status === "ready", String(finalState?.state.status));
check("both documents are marked complete", JSON.stringify(finalState?.state.completed) === "[0,1]", JSON.stringify(finalState?.state.completed));

const nativePages = (extracted[0]?.value as { pages: { text: string; nativeText: string }[] })?.pages ?? [];
const scannedPages = (extracted[1]?.value as { pages: { text: string; nativeText: string }[] })?.pages ?? [];
check("poppler extracted the native document", nativePages.some((page) => page.text.includes("$18,000")), `${nativePages.length} pages`);
check("the scanned pages carry no native text layer", scannedPages.every((page) => page.nativeText === ""), `${scannedPages.length} pages`);

check("both cards are in S3", cards.every((card) => card !== null));
check("a card carries its points", Array.isArray((cards[0]?.value as { payload?: { result?: { points?: unknown[] } } })?.payload?.result?.points));

const scannedCard = cards[1]?.value as
  | { payload?: { coverage?: { pages_total?: number }; result?: { mode?: string; vision_pages?: number[] } } }
  | undefined;
check(
  "the scanned card was read as images",
  scannedCard?.payload?.result?.mode === "vision" && scannedCard?.payload?.result?.vision_pages?.length === 3,
  JSON.stringify({ mode: scannedCard?.payload?.result?.mode, vision: scannedCard?.payload?.result?.vision_pages, total: scannedCard?.payload?.coverage?.pages_total }),
);

check("the review reached the model", deepCalls.length >= 1, `${deepCalls.length} call(s)`);
check("the review received the native text", deepText.includes("$18,000") && deepText.includes("native.pdf"));
check("the deep review received the OCR transcription", deepText.includes("The reserve study was not provided in this packet."));
check("already transcribed and native pages are not sent as images", !deepContent.some((block) => block.type === "image"));

const citations = (review?.value as { citations?: { items: unknown[]; ocrItems: unknown[] } } | undefined)?.citations;
check("native and OCR citations are classified separately",
  citations?.ocrItems.length === 1 && citations.items.length === 1,
  JSON.stringify({ items: citations?.items.length, ocr: citations?.ocrItems.length }));

check("python produced a PDF", Boolean(pdfBytes && pdfBytes.length > 800), `${pdfBytes?.length ?? 0} bytes`);
check("the PDF is a valid file", Buffer.from(pdfBytes ?? []).subarray(0, 5).toString("latin1") === "%PDF-");

// Not just a header: parse it with the same library the exporter uses.
const { execFile } = await import("node:child_process");
const { promisify } = await import("node:util");
const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const run = promisify(execFile);
const dir = await mkdtemp(join(tmpdir(), "e2e-pdf-"));
await writeFile(join(dir, "report.pdf"), Buffer.from(pdfBytes ?? []));
const parsed = await run(process.env.HOAINTEL_PYTHON ?? ".venv/bin/python", [
  "-c",
  "from pypdf import PdfReader; import sys; r=PdfReader(sys.argv[1]); print(len(r.pages))",
  join(dir, "report.pdf"),
]).then((out) => out.stdout.trim(), (error) => `error: ${error.message}`.slice(0, 80));
await rm(dir, { recursive: true, force: true });
check("the PDF parses and has pages", /^[1-9]\d*$/.test(parsed), `${parsed} page(s)`);

check("the running marker was deleted", marker === null);
const { access } = await import("node:fs/promises");
const dirGone = await access(`/tmp/runs/${jobId}`).then(() => false, () => true);
check("/tmp was cleaned up", dirGone);

// --------------------------------------------------------- second invoke

const before = captured.length;
const again = await handler({ jobId, userId }, { now: Date.now });
check("re-invoking a ready job is a no-op", again.skipped === "already ready", String(again.skipped));
check("re-invoking calls no model", captured.length === before, `${captured.length - before} new call(s)`);

console.log(`\n${pass} passed, ${fail} failed`);
stub.close();
process.exit(fail === 0 ? 0 : 1);
