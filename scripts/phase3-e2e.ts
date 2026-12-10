// Phase 3 end to end: the real worker handler, Floci's S3, a stub model, two PDFs.
//
//   AWS_ENDPOINT_URL=http://localhost:4566 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
//   npx tsx scripts/phase3-e2e.ts
//
// Nothing here reaches a real model: the stub answers both provider shapes and records what it was
// sent, so "the review received the images" is an assertion about bytes that left the process.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

// ---------------------------------------------------------------- fixtures

function pdf(pages: { text?: string; drawOnly?: boolean }[]): Buffer {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const contents = pages.map((page) => {
    if (page.drawOnly) {
      // No text operators at all: this page has no text layer, like a scan.
      return "0.2 g 40 40 100 100 re f";
    }
    // Several short lines, not one long one: pdftotext clips a single line that runs off the page.
    const words = (page.text ?? "").split(" ");
    const lines: string[] = [];
    for (let index = 0; index < words.length; index += 7) lines.push(words.slice(index, index + 7).join(" "));
    return `BT /F1 12 Tf 50 720 Td ${lines.map((line) => `(${line}) Tj 0 -16 Td`).join(" ")} ET`;
  });
  for (const [index, stream] of contents.entries()) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const position = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return position;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  text += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(`${text}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

const dense =
  "Special assessment: $18,000 per unit, payable in three installments. " +
  "The board may levy the assessment without a vote of the membership under section 5.2 of the " +
  "declaration, subject to the notice requirements described in the bylaws. The association shall " +
  "give at least thirty days written notice before the first installment becomes due and payable.";
const reserve =
  "Reserve fund balance is $240,000 against a fully funded target of $1,100,000. The most recent " +
  "reserve study recommends an annual contribution that the current budget does not fund in full, " +
  "which the board acknowledged in the minutes of the annual meeting and in the budget narrative " +
  "circulated to all owners of record before the fiscal year began.";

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

    // A real model transcribes the pages it was shown. The transcriptions are kept short on
    // purpose, so those pages stay sparse and the review still reads them as images.
    const sawImages = JSON.stringify(parsed).includes("image_url");
    const payloadText = sawImages
      ? JSON.stringify({ ...(JSON.parse(points) as object), page_texts: [
          { page: 1, text: "Illegible scan." },
          { page: 2, text: "Illegible scan." },
          { page: 3, text: "Illegible scan." },
        ] })
      : points;
    const chunk = {
      choices: [{ delta: { content: payloadText }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
});

await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubPort = (stub.address() as { port: number }).port;

Object.assign(process.env, {
  AI_PROVIDER: "direct",
  OPENAI_API_KEY: "fixture",
  ANTHROPIC_API_KEY: "fixture",
  HOAINTEL_TEST_MODEL_BASE: `http://127.0.0.1:${stubPort}`,
  QUICK_MODEL: "gpt-4o-mini",
  DEEP_MODEL: "claude-haiku-5-5",
  DEEP_MAX_TOKENS: "25000",
  MIXED_VISION_PAGES: "0",
  S3_BUCKET: process.env.S3_BUCKET ?? "hoaintel-phase3",
  AWS_REGION: "us-east-1",
});

// ------------------------------------------------------------------ setup

const { CreateBucketCommand, HeadBucketCommand } = await import("@aws-sdk/client-s3");
const { createState, updateState, markerKey, readState } = await import("../server/job-state.js");
const { S3Store, s3Client } = await import("../server/store.js");
const { handler } = await import("../server/lambda-worker.js");

const bucket = process.env.S3_BUCKET as string;
const client = s3Client();
try {
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
} catch {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
}

const jobId = `e2e-${Date.now().toString(36)}`;
const userId = "u_e2e";
const store = new S3Store(bucket);
const base = `jobs/${userId}/${jobId}`;

const files = [
  { index: 0, name: "native.pdf", size: native.length },
  { index: 1, name: "scanned.pdf", size: scanned.length },
];

await createState(store, jobId, userId);
await store.put(`${base}/manifest.json`, { jobId, files });
await store.putBytes(`${base}/inputs/document-00.pdf`, native, "application/pdf");
await store.putBytes(`${base}/inputs/document-01.pdf`, scanned, "application/pdf");
await updateState(store, userId, jobId, (state) => ({ ...state, status: "queued", sealedAt: new Date().toISOString() }));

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

const result = await handler({ jobId, userId }, { now: Date.now });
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

check("the handler ran and acquired the lease", result.ok === true, JSON.stringify(result));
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
const labels = deepContent.filter((block) => block.type === "text").map((block) => String(block.text));
const scannedImages = labels.filter((text) => text.includes("scanned.pdf") && text.includes("(image)")).length;
const nativeImages = labels.filter((text) => text.includes("native.pdf") && text.includes("(image)")).length;
check("the review received the scanned pages as images", scannedImages === 3, `${scannedImages} scanned image(s)`);
check("a text page is not sent as an image", nativeImages === 0, `${nativeImages} native image(s)`);
check("each image is labelled with its document and page", /scanned\.pdf page \d+ \(image\)/.test(deepText));

const citations = (review?.value as { citations?: { items: unknown[]; visionItems: unknown[] } } | undefined)?.citations;
check("a quote from an image page is unconfirmed, not failed", (citations?.visionItems.length ?? 0) >= 1 && (citations?.items.length ?? 0) === 1, JSON.stringify({ items: citations?.items.length, vision: citations?.visionItems.length }));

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
const parsed = await run("../stream-demo/.venv/bin/python", [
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
