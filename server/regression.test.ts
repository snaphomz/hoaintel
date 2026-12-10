// Offline checks. Nothing here calls a model or touches the network.
import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage } from "node:http";

import { accessPolicy } from "./access.js";
import { documentPages, formatCoverage, packetCoverage, pageCoverage } from "./coverage.js";
import { classify } from "./extract.js";
import {
  acquireLease,
  createState,
  markCompleted,
  readCard,
  readState,
  shouldProcess,
  updateState,
  writeCard,
} from "./job-state.js";
import { Conflict, MemoryStore } from "./store.js";
import { S3Emitter, reviewKey } from "./s3-emitter.js";
import { shouldSkip } from "./lambda-worker.js";
import { chooseReviewPages } from "./review-images.js";
import type { JobState } from "./job-state.js";
import { KeyScanner, citationStatus, firstJsonObject, verify } from "./deep.js";
import { normalizePoint, PointScanner, salvageCut } from "./quick.js";
import { lineRects, locateQuote } from "./snippet.js";
import { mapBounded, safeName, truncateMiddle, withRetry } from "./util.js";
import type { DocumentSource, PageSource, ReviewReport } from "./types.js";

const request = (headers: Record<string, string>): IncomingMessage =>
  ({ headers }) as unknown as IncomingMessage;

test("page coverage keeps native text and names every gap", () => {
  const pages = documentPages(
    [
      { page: 1, text: "An assessment is due.", chars: 18 },
      { page: 2, text: "", chars: 0 },
      { page: 3, text: "", chars: 0 },
    ],
    new Map([[2, "Insurance certificate, read from the page image."]]),
  );

  assert.equal(pages[0]?.text, "An assessment is due.", "a short page keeps its own text");
  assert.equal(pages[0]?.route, "native");
  assert.deepEqual(pages[0]?.flags, ["sparse_text_only"]);
  assert.equal(pages[1]?.route, "ocr");
  assert.equal(pages[1]?.nativeText, "");
  assert.equal(pages[2]?.route, "empty");

  assert.deepEqual(pageCoverage(pages), {
    pages_total: 3,
    pages_read: 2,
    unread_pages: [3],
    sparse_pages: [1],
    failed_pages: [],
    not_attempted_pages: [],
  });
});

test("a page with both a text layer and a transcription keeps the layer for checks", () => {
  const pages = documentPages(
    [{ page: 4, text: "Recorded 1979.", chars: 14 }],
    new Map([[4, "Recorded 1979, transcribed."]]),
  );
  assert.equal(pages[0]?.route, "ocr");
  assert.equal(pages[0]?.nativeText, "Recorded 1979.");
  assert.match(pages[0]?.text ?? "", /Page image transcription:/);
});

test("packet coverage marks a packet partial and reports exclusions", () => {
  const coverage = packetCoverage([
    { name: "rules.pdf", coverage: { pages_total: 10, pages_read: 10, unread_pages: [], sparse_pages: [] }, document: {} },
    { name: "missing.pdf", error: "Upload failed" },
  ]);
  assert.equal(coverage.partial, true);
  assert.equal(coverage.documents[0]?.error, null);
  assert.equal(coverage.documents[1]?.error, "Upload failed");
  assert.match(formatCoverage(coverage), /missing\.pdf: excluded \(Upload failed\)/);
});

test("a scanned document is read from its middle, in page order", () => {
  const pages = Array.from({ length: 100 }, (_, index) => ({ page: index + 1, text: "", chars: 0 }));
  const plan = classify(pages, { ocrPages: 10, mixedVisionPages: 0 });

  assert.equal(plan.mode, "vision");
  assert.deepEqual(
    plan.visionPages.map((page) => page.page),
    [46, 47, 48, 49, 50, 51, 52, 53, 54, 55],
    "every page carries the same text, so the middle tenth is chosen, not pages 1-10",
  );
});

test("a mixed document sends no page images unless asked", () => {
  const pages = [
    { page: 1, text: "An assessment is due.", chars: 18 },
    { page: 2, text: "x".repeat(400), chars: 400 },
    { page: 3, text: "", chars: 0 },
  ];

  assert.deepEqual(classify(pages, { ocrPages: 10, mixedVisionPages: 0 }).visionPages, [], "nothing to OCR by default");
  assert.deepEqual(
    classify(pages, { ocrPages: 10, mixedVisionPages: 2 }).visionPages.map((page) => page.page),
    [1, 3],
    "the two sparse pages, in page order",
  );
});

test("a job is created once, and a duplicate create is refused", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1");
  await assert.rejects(() => createState(store, "job-1", "u1"), Conflict, "the second create is refused");
  const found = await readState(store, "u1", "job-1");
  assert.equal(found?.state.status, "uploading");
  assert.deepEqual(found?.state.completed, []);
});

test("an update whose ETag went stale is refused, not merged", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1");
  const stale = await readState(store, "u1", "job-1");
  await updateState(store, "u1", "job-1", (state) => ({ ...state, status: "queued" }));

  // A writer holding the old ETag must not win.
  await assert.rejects(
    () => store.put("jobs/u1/job-1/status.json", { ...stale!.state, status: "failed" }, { ifMatch: stale!.etag }),
    Conflict,
  );
  const now = await readState(store, "u1", "job-1");
  assert.equal(now?.state.status, "queued", "the refused write did not land");
});

test("only one writer holds the lease, and an expired one can be adopted", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1", 1_000);

  const first = await acquireLease(store, "u1", "job-1", 1_000);
  assert.ok(first, "the first writer takes it");
  assert.equal(await acquireLease(store, "u1", "job-1", 2_000), null, "a live lease refuses a second writer");

  // 90 s later the first writer is presumed dead.
  const adopted = await acquireLease(store, "u1", "job-1", 1_000 + 90_001);
  assert.ok(adopted, "an expired lease is adoptable");
  assert.equal(await first!.renew(), false, "the displaced writer learns it lost");

  await adopted!.release();
  const after = await readState(store, "u1", "job-1");
  assert.equal(after?.state.leaseId, undefined, "release clears the lease");
});

test("a finished card is skipped and a failed one is retried", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1");

  assert.equal(await shouldProcess(store, "u1", "job-1", 0), true, "no card yet");
  await writeCard(store, "u1", "job-1", { index: 0, status: "ready", payload: { points: [] } });
  assert.equal(await shouldProcess(store, "u1", "job-1", 0), false, "a ready card is a checkpoint");

  await writeCard(store, "u1", "job-1", { index: 1, status: "error", payload: { message: "429" } });
  assert.equal(await shouldProcess(store, "u1", "job-1", 1), true, "a failed card is retried");

  // A card is written once: a retry cannot rewrite what was published.
  await writeCard(store, "u1", "job-1", { index: 0, status: "error", payload: { message: "late" } });
  assert.equal((await readCard(store, "u1", "job-1", 0))?.status, "ready");
});

test("completed documents are recorded once each, in order", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1");
  await markCompleted(store, "u1", "job-1", 2);
  await markCompleted(store, "u1", "job-1", 0);
  await markCompleted(store, "u1", "job-1", 2);
  assert.deepEqual((await readState(store, "u1", "job-1"))?.state.completed, [0, 2]);
});

test("a response cut off after its points array is salvaged into a whole card", () => {
  // The model stopped after the array closed: only the final brace is missing.
  const text = '{"title":"Budget","document_type":"budget","coverage":{"note":""},"page_texts":[],"points":[{"title":"Dues","summary":"$485 monthly."}]';
  const scanner = new PointScanner();
  const emitted = scanner.push(text);

  assert.equal(emitted.length, 1, "the closed point still arrives");
  assert.equal(typeof scanner.arrayEnd, "number", "the array's closing bracket is recorded");

  const parsed = salvageCut(text, scanner.arrayEnd);
  assert.equal(parsed?.title, "Budget", "everything before the array survives");
  assert.equal((parsed?.points as unknown[]).length, 1);
});

test("a response cut off inside the array is not salvaged", () => {
  const text = '{"title":"Budget","points":[{"title":"Dues","summary":"$485 monthly."}';
  const scanner = new PointScanner();
  scanner.push(text);
  assert.equal(scanner.arrayEnd, null, "no closing bracket, so no card");
  assert.equal(salvageCut(text, scanner.arrayEnd), null);
});

test("the retry helper retries only what is marked retryable", async () => {
  let calls = 0;
  const flaky = async (): Promise<string> => {
    calls++;
    if (calls < 3) throw Object.assign(new Error("429"), { retryable: true });
    return "ok";
  };
  assert.equal(await withRetry(flaky), "ok");
  assert.equal(calls, 3);

  let permanent = 0;
  const fatal = async (): Promise<string> => {
    permanent++;
    throw new Error("400");
  };
  await assert.rejects(() => withRetry(fatal), /400/);
  assert.equal(permanent, 1, "a non-retryable failure is raised at once");
});

const scan = (filename: string, pages: number) => ({
  filename,
  pages: Array.from({ length: pages }, (_, index) => ({ page: index + 1, text: "" })),
});

test("a scan is reviewed from its middle, capped per document", () => {
  const chosen = chooseReviewPages([scan("minutes.pdf", 100)]);
  assert.equal(chosen.length, 40, "40 pages per document");
  assert.equal(chosen[0]?.page, 50, "the middle is dealt first");
  assert.deepEqual(
    chosen.map((entry) => entry.page).sort((a, b) => a - b),
    Array.from({ length: 40 }, (_, index) => 31 + index),
    "pages 31–70",
  );
});

test("two scans get the full allowance each", () => {
  const chosen = chooseReviewPages([scan("a.pdf", 100), scan("b.pdf", 100)]);
  const perFile = (name: string) => chosen.filter((entry) => entry.filename === name).length;
  assert.equal(perFile("a.pdf"), 40);
  assert.equal(perFile("b.pdf"), 40);
});

test("six scans share the packet allowance instead of starving the later ones", () => {
  const documents = ["a", "b", "c", "d", "e", "f"].map((name) => scan(`${name}.pdf`, 60));
  const chosen = chooseReviewPages(documents);
  const counts = documents.map((document) => chosen.filter((entry) => entry.filename === document.filename).length);
  assert.equal(chosen.length, 80, "the packet ceiling holds");
  assert.deepEqual(counts, [14, 14, 13, 13, 13, 13], "dealt round-robin, not in manifest order");
});

test("a few scanned pages in a text packet still reach the review", () => {
  const mixed = {
    filename: "reserve.pdf",
    pages: [
      { page: 1, text: "x".repeat(400), flags: [] },
      { page: 2, text: "", flags: ["no_readable_text"] },
      { page: 3, text: "x".repeat(400), flags: [] },
      // Sparse, but it does carry text, and the flag is what says the text is not enough.
      { page: 4, text: "short", flags: ["sparse_text_only"] },
    ],
  };
  const chosen = chooseReviewPages([mixed]);
  assert.deepEqual(chosen.map((entry) => entry.page).sort((a, b) => a - b), [2, 4], "the two pages with no usable text");

  // A page the OCR transcribed is never a candidate: re-reading it would pay twice and weaken the
  // citation status it already earned.
  const read = {
    filename: "reserve.pdf",
    pages: [
      { page: 1, text: "x".repeat(400), flags: [] },
      { page: 2, text: "Transcribed from the scan.", flags: [] },
    ],
  };
  assert.deepEqual(chooseReviewPages([read]), [], "a transcribed page needs no fallback image");
});

test("a page read by the review as an image cannot confirm its own quotations", () => {
  const page = { page: 7, text: "", route: "empty" as const, flags: [], nativeText: "", imageRead: true };
  assert.equal(citationStatus({ page: 7, quote: "A special assessment of $18,000 is due." }, page), "image_unconfirmed");

  const transcribed = { page: 7, text: "A special assessment of $18,000 is due.", route: "ocr" as const, flags: [], nativeText: "" };
  assert.equal(
    citationStatus({ page: 7, quote: "A special assessment of $18,000 is due." }, transcribed),
    "ocr_unconfirmed",
    "a transcription is real evidence and is still not the PDF's own text",
  );

  const checked = { page: 7, text: "Anything", route: "native" as const, flags: [], nativeText: "A special assessment of $18,000 is due.", imageRead: true };
  assert.equal(citationStatus({ page: 7, quote: "A special assessment of $18,000 is due." }, checked), "matched", "a real text layer still wins");
});

test("citation status distinguishes a match, a miss, an image and a short quote", () => {
  const native: PageSource = {
    page: 7,
    text: "The monthly assessment is $325.",
    route: "native",
    flags: [],
    nativeText: "The monthly assessment is $325.",
  };
  const vision: PageSource = { page: 8, text: "", route: "empty", flags: [], nativeText: "", imageRead: true };

  assert.equal(citationStatus({ quote: "monthly assessment is $325", page: 7 }, native), "matched");
  assert.equal(citationStatus({ quote: "a different sentence entirely", page: 7 }, native), "not_matched");
  assert.equal(citationStatus({ quote: "a sentence from an image", page: 8 }, vision), "image_unconfirmed");
  assert.equal(citationStatus({ quote: "short", page: 7 }, native), "missing");
  assert.equal(citationStatus({ quote: "the monthly assessment is $325", page: 99 }, undefined), "missing");
});

test("verify counts citations and reports them per finding", () => {
  const documents: DocumentSource[] = [
    {
      filename: "sample.pdf",
      pages: [
        { page: 1, text: "An assessment is due.", route: "native", flags: [], nativeText: "An assessment is due." },
        { page: 2, text: "Insurance certificate found by image.", route: "ocr", flags: [], nativeText: "" },
      ],
    },
  ];
  const report = {
    findings: [
      { rule_title: "No evidence", evidence: [] },
      {
        rule_title: "Two sources",
        evidence: [
          { filename: "sample.pdf", page: 1, quote: "An assessment is due." },
          { filename: "sample.pdf", page: 2, quote: "Insurance certificate found by image." },
        ],
      },
    ],
  } as unknown as ReviewReport;

  const citations = verify(report, documents);
  assert.equal(citations.findings[0]?.total, 0);
  assert.equal(citations.findings[1]?.total, 2);
  assert.equal(citations.findings[1]?.matched, 1);
  assert.equal(citations.findings[1]?.ocrUnconfirmed, 1, "read by the OCR stage, not by the text layer");
  assert.equal(citations.findings[1]?.imageUnconfirmed, 0);
  assert.equal(citations.confirmed, 1);
  assert.equal(citations.ocrUnconfirmed, 1);
  assert.equal(citations.ocrItems.length, 1);
  assert.equal(citations.visionItems.length, 0, "nothing here was left to an image");
});

test("the key scanner follows top-level keys across chunks", () => {
  const scanner = new KeyScanner();
  scanner.push('{"association": {"name": "Canyon Creek"}, "findings": [{"a": 1}], "lim');
  const keys = scanner.push('itations": [], "packet": {}}');
  assert.deepEqual(keys, ["association", "findings", "limitations", "packet"]);
});

test("firstJsonObject ignores a wrapped or fenced report", () => {
  assert.equal(firstJsonObject('Here you go:\n```json\n{"a": {"b": 1}}\n```'), '{"a": {"b": 1}}');
  assert.equal(firstJsonObject("no object here"), null);
});

test("the quote locator lands a wrapped passage and its line rectangles", () => {
  const line = "the monthly assessment is three hundred and twenty five dollars".split(" ");
  const words = line.map((text, index) => ({
    x: index * 30,
    y: index < 5 ? 100 : 116,
    x2: index * 30 + 28,
    y2: index < 5 ? 110 : 126,
    text,
  }));

  const found = locateQuote(words, "monthly assessment is three hundred and twenty five dollars");
  assert.ok(found, "a passage that wraps across lines is still found");
  assert.equal(found?.matchedWords, 9);
  assert.equal(lineRects(found?.matches ?? []).length, 2);

  assert.equal(locateQuote(words, "the monthly"), null, "two words are not evidence of a passage");
});

test("normalizePoint fills safe defaults and rejects an empty point", () => {
  assert.equal(normalizePoint({}), null);
  const point = normalizePoint({
    title: "Special assessment",
    summary: "A one-off charge.",
    page: 4,
    quote: "Special assessment: $18,000 per unit.",
    is_red_flag: true,
    category: "nonsense",
    severity: "nonsense",
  });
  assert.equal(point?.category, "governance");
  assert.equal(point?.severity, "medium");
  assert.equal(point?.page, 4);
  assert.equal(normalizePoint({ title: "x", summary: "y", page: 2.5 })?.page, null);
});

test("the point scanner emits only closed objects", () => {
  const scanner = new PointScanner();
  const early = scanner.push('{"points": [{"title": "One", "summary": "first"}, {"title": "Tw');
  assert.equal(early.length, 1);
  assert.equal(early[0]?.point.title, "One");

  const late = scanner.push('o", "summary": "second"}]}');
  assert.equal(late.length, 1);
  assert.equal(late[0]?.index, 1);
  assert.equal(late[0]?.point.title, "Two");
});

test("the access policy refuses an open non-loopback listener", () => {
  assert.throws(() => accessPolicy("0.0.0.0", {}), /non-loopback/);

  const open = accessPolicy("127.0.0.1", {});
  assert.equal(open.requestOwner(request({}), new URL("http://127.0.0.1:8099/api/jobs")), "local");
  assert.equal(open.requestOwner(request({}), new URL("http://192.168.1.9:8099/")), null);
});

test("the access policy requires the secret and a well-formed origin", () => {
  assert.throws(() => accessPolicy("0.0.0.0", { HOAINTEL_PROXY_SECRET: "short" }), /at least 32/);

  const secret = "s".repeat(40);
  const policy = accessPolicy("0.0.0.0", {
    HOAINTEL_PROXY_SECRET: secret,
    HOAINTEL_PUBLIC_ORIGIN: "https://review.example.com",
  });
  const url = new URL("https://review.example.com/api/jobs");

  assert.equal(
    policy.requestOwner(request({ "x-hoaintel-user": "buyer-a", "x-hoaintel-proxy-secret": secret }), url),
    "buyer-a",
  );
  assert.equal(
    policy.requestOwner(request({ "x-hoaintel-user": "buyer-a", "x-hoaintel-proxy-secret": "wrong" }), url),
    null,
  );
  assert.equal(
    policy.requestOwner(request({ "x-hoaintel-proxy-secret": secret, origin: "https://evil.test" }), url),
    null,
  );
});

test("helpers keep their contracts", async () => {
  assert.deepEqual(safeName("../../etc/passwd"), ".._.._etc_passwd");
  assert.equal(safeName(""), "document.pdf");

  const short = truncateMiddle("abcdef", 10);
  assert.equal(short.text, "abcdef");
  assert.equal(short.truncated, false);

  const long = truncateMiddle("abcdefghij", 8, "..");
  assert.equal(long.truncated, true);
  assert.equal(long.text, "abc..hij");

  const order = await mapBounded([5, 1, 3], 2, async (value) => {
    await new Promise((resolve) => setTimeout(resolve, value));
    return value * 2;
  });
  assert.deepEqual(order, [10, 2, 6]);
});

test("the S3 emitter checkpoints a card and reports the job as running", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1");
  const emitter = new S3Emitter(store, "u1", "job-1");

  emitter.doc(0, "analyzing", "flagging what the document discloses");
  emitter.card(0, { result: { points: [] }, coverage: { pages_total: 4, pages_read: 4 } });
  await emitter.flush();

  const card = await readCard(store, "u1", "job-1", 0);
  assert.equal(card?.status, "ready", "the card is durable without another flush");

  const state = await readState(store, "u1", "job-1");
  assert.equal(state?.state.status, "running");
  assert.match(String(state?.state.stage), /analyzing/);
  assert.deepEqual(state?.state.completed, [0], "a written card marks the document complete");
});

test("the S3 emitter writes the review and nothing per point", async () => {
  const store = new MemoryStore();
  await createState(store, "job-1", "u1");
  const emitter = new S3Emitter(store, "u1", "job-1");

  emitter.point(0, 0, { title: "x" } as never);
  await emitter.flush();
  assert.equal(await store.get("jobs/u1/job-1/cards/document-00.json"), null, "a point writes nothing");

  emitter.reviewStarted();
  emitter.section("findings");
  await emitter.flush();
  assert.match(String((await readState(store, "u1", "job-1"))?.state.stage), /reviewing: findings/);

  emitter.review({ findings: [] });
  await emitter.flush();
  assert.deepEqual((await store.get<{ findings: unknown[] }>(reviewKey("u1", "job-1")))?.value.findings, []);
});

test("the guard treats a running job as in flight only while its lease is live", () => {
  const base: JobState = { jobId: "j", userId: "u", createdAt: "", updatedAt: "", completed: [], status: "queued" };

  assert.equal(shouldSkip(base, 1_000), null, "a queued job runs");
  assert.equal(shouldSkip({ ...base, status: "ready" }, 1_000), "already ready");
  assert.equal(shouldSkip({ ...base, status: "failed" }, 1_000), "already failed");
  assert.equal(shouldSkip(null, 1_000), "no such job");

  const live: JobState = { ...base, status: "running", leaseId: "x", leaseUntil: 2_000 };
  assert.equal(shouldSkip(live, 1_000), "another writer holds the lease");

  // The case that matters: a worker killed at the ceiling leaves `running` with an expired lease,
  // and a retry must be allowed to adopt the job.
  assert.equal(shouldSkip(live, 2_001), null, "an expired lease is adoptable");
});
