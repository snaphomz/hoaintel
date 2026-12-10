// The OCR stage: what it skips, what it records, and what a failure is allowed to be.
//
// These tests deliberately avoid the network and poppler. The two properties that matter most are
// provable without either: a page that already finished is never sent again, and a page that cannot be
// read becomes a recorded gap rather than an exception.
import assert from "node:assert/strict";
import test from "node:test";

import { documentPages, pageCoverage } from "./coverage.js";
import { emptyRecord, failedOf, notAttemptedOf, runOcr, transcriptsOf, unfence } from "./ocr.js";

const record = (pages: number[], failed: number[] = []) => ({
  ...emptyRecord(),
  pages: pages.map((page) => ({ page, text: `transcribed page ${page}` })),
  failed: failed.map((page) => ({ page, reason: "earlier run" })),
});

test("a page that already finished is never sent again", async () => {
  // No key, no PDF on disk: if the stage tried to read anything, this would throw instead of returning.
  const result = await runOcr({
    apiKey: undefined,
    useGateway: false,
    model: "gpt-4o-mini",
    path: "/nonexistent.pdf",
    name: "scan.pdf",
    pages: [3],
    existing: record([3]),
  });

  assert.deepEqual(result.pages.map(({ page }) => page), [3]);
  assert.equal(result.pages[0]?.text, "transcribed page 3");
  assert.deepEqual(result.failed, []);
});

test("a page that cannot be read is recorded, and the stage continues", async () => {
  // Page 3 is done; page 4 has no key, so its read fails. The run must return, not throw.
  const result = await runOcr({
    apiKey: undefined,
    useGateway: false,
    model: "gpt-4o-mini",
    path: "/nonexistent.pdf",
    name: "scan.pdf",
    pages: [3, 4],
    existing: record([3]),
  });

  assert.deepEqual(result.pages.map(({ page }) => page), [3], "the finished page is kept as it was");
  assert.deepEqual(result.failed.map(({ page }) => page), [4]);
  assert.match(result.failed[0]?.reason ?? "", /required for OCR/);
  assert.equal(result.pages[0]?.text, "transcribed page 3", "a failure elsewhere does not disturb it");
});

test("a page that failed on an earlier run is retried on the next one", async () => {
  const result = await runOcr({
    apiKey: undefined,
    useGateway: false,
    model: "gpt-4o-mini",
    path: "/nonexistent.pdf",
    name: "scan.pdf",
    pages: [5],
    existing: record([], [5]),
  });

  // It is attempted again — and fails again here for want of a key, which is the proof it was retried.
  assert.deepEqual(result.failed.map(({ page }) => page), [5]);
  assert.match(result.failed[0]?.reason ?? "", /required for OCR/);
});

test("the record's three accessors read what coverage needs", () => {
  const found = { ...record([2, 3], [7]), notAttempted: [9] };
  assert.deepEqual([...transcriptsOf(found).keys()], [2, 3]);
  assert.equal(transcriptsOf(found).get(3), "transcribed page 3");
  assert.deepEqual(failedOf(found), [7]);
  assert.deepEqual(notAttemptedOf(found), [9]);
  assert.deepEqual(transcriptsOf(null).size, 0, "no record is an empty record");
});

test("an unreadable page is a named gap, not a lost document", () => {
  const pages = documentPages(
    [
      { page: 1, text: "The assessment is $325 per month.", chars: 33 },
      { page: 2, text: "", chars: 0 },
      { page: 3, text: "", chars: 0 },
      { page: 4, text: "", chars: 0 },
    ],
    new Map([[2, "Transcribed from the scan."]]),
    { failed: [3], notAttempted: [4] },
  );

  assert.equal(pages[1]?.route, "ocr");
  assert.deepEqual(pages[2]?.flags, ["ocr_failed"], "a page that would not transcribe says so");
  assert.deepEqual(pages[3]?.flags, ["ocr_not_attempted"], "a page the allowance never reached says that instead");

  const coverage = pageCoverage(pages);
  assert.deepEqual(coverage.failed_pages, [3]);
  assert.deepEqual(coverage.not_attempted_pages, [4]);
  assert.deepEqual(coverage.unread_pages, [3, 4]);
  assert.equal(coverage.pages_read, 2, "the native page and the transcribed page were both read");
  assert.equal(pages.length, 4, "every page survives — the document is not discarded");
});

test("a document whose pages were all transcribed has nothing left for the review to image", () => {
  const pages = documentPages(
    [
      { page: 1, text: "", chars: 0 },
      { page: 2, text: "", chars: 0 },
    ],
    new Map([
      [1, "Page one, transcribed."],
      [2, "Page two, transcribed."],
    ]),
  );

  assert.deepEqual(pages.map((page) => page.route), ["ocr", "ocr"]);
  assert.deepEqual(pages.map((page) => page.flags), [[], []], "no gap flags: both pages were read");
  assert.equal(pageCoverage(pages).pages_read, 2);
});

test("a transcription that came back inside a code fence is unwrapped", () => {
  // Observed on the first real scanned page: the model fenced its answer despite the prompt.
  assert.equal(unfence("```\nArticle IV. Assessments.\n```"), "Article IV. Assessments.");
  assert.equal(unfence("```text\n$18,000 per unit\n```"), "$18,000 per unit");
  assert.equal(unfence("Article IV. Assessments."), "Article IV. Assessments.");
  assert.equal(unfence("``` is not a fence at the start alone"), "``` is not a fence at the start alone");
});
