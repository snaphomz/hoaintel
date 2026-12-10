// Acceptance run. Uploads the benchmark packet against a live server and checks the
// things this demo exists to prove. Needs real credentials and the real exporter.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const BASE = process.env.POC_URL ?? "http://127.0.0.1:8099";
const CORPUS = process.env.PDF_CORPUS_DIR;
const BAD_KEY = process.argv.includes("--bad-key");

if (!CORPUS) {
  console.error("Set PDF_CORPUS_DIR to the folder holding the six benchmark PDFs.");
  process.exit(2);
}

const PACKET = [
  "12635_Annual Budget Report (Required Civil Code Sec. 4525).pdf",
  "12637_Bylaws (Required Civil Code Sec. 4525).pdf",
  "12638_CC&Rs (Required Civil Code Sec. 4525).pdf",
  "12640_Operating Rules (Required Civil Code Sec. 4525).pdf",
  "Certificate of Insurance.pdf",
  "CPA_Audit-2022.pdf",
];

interface Frame {
  event: string;
  // Events carry different shapes; each check names the fields it reads.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
  at: number;
}

const failures: string[] = [];
const check = (ok: boolean, label: string, detail = ""): void => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
  if (!ok) failures.push(label);
};
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

async function main(): Promise<void> {
  const files = await Promise.all(
    PACKET.map(async (name) => {
      const path = join(CORPUS as string, name);
      return { name: basename(path), bytes: await readFile(path) };
    }),
  );

  const started = Date.now();
  const created = (await fetch(`${BASE}/api/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      files: files.map((file) => ({ name: file.name, size: file.bytes.length })),
      options: BAD_KEY ? { failOpenai: true } : undefined,
    }),
  }).then((response) => response.json())) as { id?: string; error?: string };

  if (!created.id) throw new Error(`Job was refused: ${created.error}`);
  const jobId = created.id;

  const events: Frame[] = [];
  const reader = (async () => {
    const response = await fetch(`${BASE}/api/jobs/${jobId}/events`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const event = /^event: (.+)$/m.exec(frame)?.[1];
        const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (!event || !data) continue;
        events.push({ event, payload: JSON.parse(data), at: Date.now() });
      }
    }
  })();

  const uploadTimes: number[] = [];
  for (let index = 0; index < files.length; index++) {
    const response = await fetch(`${BASE}/api/jobs/${jobId}/file/${index}`, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: files[index]?.bytes as Buffer,
    });
    if (!response.ok) throw new Error(`Upload ${index} failed: ${await response.text()}`);
    uploadTimes[index] = Date.now();
  }
  await fetch(`${BASE}/api/jobs/${jobId}/seal`, { method: "POST" });

  const deadline = Date.now() + 6 * 60_000;
  while (Date.now() < deadline) {
    const terminal = events.some(
      ({ event, payload }) =>
        event === "done" || event === "deep:error" || (event === "export" && payload.status === "error"),
    );
    if (terminal || (BAD_KEY && events.some(({ event }) => event === "deep:ready"))) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  reader.catch(() => {});

  // ------------------------------------------------------------- assertions

  const docReady = events.filter((event) => event.event === "doc:ready");
  const order = docReady.map((event) => event.payload.index as number);
  const docErrors = events.filter((event) => event.event === "doc:error");

  if (BAD_KEY) {
    check(docReady.length === 0 && docErrors.length === 6, "failed OpenAI key marks every document failed", `${docErrors.length} errors`);
    check(docErrors.every(({ payload }) => payload.includedInReview), "quick failures preserve source text");
    check(events.some(({ event }) => event === "deep:ready"), "packet review still finishes with its configured provider");
    console.log(`\n${failures.length ? `${failures.length} check(s) failed` : "all checks passed"} (failure-mode run)`);
    process.exit(failures.length ? 1 : 0);
  }

  check(docReady.length === 6, "six documents finished", `${docReady.length} of 6`);
  check(order.join(",") === "0,1,2,3,4,5", "documents finished in upload order", order.join(","));

  // Time from when the document started processing, not from upload: a sequential
  // queue makes every later document wait for the ones before it.
  const processStart = new Map<number, number>();
  for (const event of events) {
    if (event.event === "doc" && event.payload.status === "extracting" && !processStart.has(event.payload.index)) {
      processStart.set(event.payload.index, event.at);
    }
  }
  const perDoc = docReady.map(
    (event) => event.at - (processStart.get(event.payload.index) ?? uploadTimes[event.payload.index] ?? event.at),
  );
  check(
    perDoc.every((ms) => ms <= 45_000),
    "every document inside its 45 second processing budget",
    perDoc.map(seconds).join(", "),
  );

  const firstCard = docReady[0]?.at;
  check(Boolean(firstCard) && (firstCard as number) - started <= 25_000, "first card within 25 seconds", seconds((firstCard ?? started) - started));

  const points = docReady.flatMap((event) => event.payload.result.points as { page: number | null; quote: string; title: string; summary: string; is_red_flag: boolean }[]);
  const withSource = points.filter((point) => point.page && point.quote);
  const withShape = points.filter((point) => point.title && point.summary);
  check(withShape.length === points.length, "every point has a title and a summary", `${withShape.length}/${points.length}`);
  check(
    withSource.length / Math.max(1, points.length) >= 0.8,
    "at least 80% of points cite a page and a verbatim quote",
    `${withSource.length}/${points.length}`,
  );
  const flagged = points.filter((point) => point.is_red_flag);
  check(flagged.length > 0, "the packet produced at least one flag", `${flagged.length} flags`);

  const streamed = new Map<number, number>();
  for (const event of events.filter((item) => item.event === "doc:point")) {
    streamed.set(event.payload.index, (streamed.get(event.payload.index) ?? 0) + 1);
  }
  check(
    [...streamed.values()].some((count) => count >= 2),
    "at least one card filled point by point",
    JSON.stringify(Object.fromEntries(streamed)),
  );

  const deepReady = events.find((event) => event.event === "deep:ready");
  const lastDoc = Math.max(...docReady.map((event) => event.at), 0);
  check(Boolean(deepReady), "the deep review completed", deepReady ? seconds(deepReady.at - lastDoc) : "missing");
  if (deepReady) {
    check(deepReady.at - lastDoc <= 150_000, "deep review inside 150 seconds of the last card", seconds(deepReady.at - lastDoc));
    check(
      deepReady.payload.report.findings.length >= 15,
      "report carries at least 15 findings",
      `${deepReady.payload.report.findings.length}`,
    );
    const { confirmed, total, visionItems } = deepReady.payload.citations;
    check(total > 0 && confirmed / total >= 0.7, "at least 70% of quotations verified", `${confirmed}/${total}`);
    if (visionItems?.length) console.log(`      ${visionItems.length} quote(s) came from pages read as images`);
  }

  const done = events.find((event) => event.event === "done");
  check(Boolean(done), "the buyer PDF rendered");
  if (done) {
    const pdf = Buffer.from(await (await fetch(`${BASE}${done.payload.pdf}`)).arrayBuffer());
    const dir = await mkdtemp(join(tmpdir(), "hoaintel-smoke-"));
    const path = join(dir, "report.pdf");
    await writeFile(path, pdf);
    const { stdout } = await run("pdfinfo", [path]);
    const pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1] ?? 0);
    check(pages > 0 && pages <= 10, "the report has one to ten pages", `${pages} pages, ${pdf.length.toLocaleString()} bytes`);
  }

  const total = (events.find((event) => event.event === "deep:ready")?.at ?? Date.now()) - started;
  check(total <= 240_000, "whole run under four minutes", seconds(total));

  console.log(
    `\n${failures.length ? `${failures.length} check(s) failed` : "all checks passed"}  ·  job ${jobId}  ·  ${seconds(total)} end to end`,
  );
  process.exit(failures.length ? 1 : 0);
}

main().catch((error: Error) => {
  console.error(`\nSmoke run failed: ${error.message}`);
  process.exit(1);
});
