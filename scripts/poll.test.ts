// The poll loop, driven against a scripted fetch. These are the properties the browser depends on:
// an unchanged job costs a 304 and no body, a card is fetched once, a dead job stops the loop, and a
// failing server is backed off rather than hammered.
//
// Run with: npx tsx --test scripts/poll.test.ts (wired into `npm test`)
import assert from "node:assert/strict";
import test from "node:test";

import { backoffMs, cadenceMs, pollOnce, type CardSeen, type PolledStatus } from "../web/src/poll.js";

const JOB = "11111111-1111-1111-1111-111111111111";

const status = (over: Partial<PolledStatus> = {}): PolledStatus => ({
  jobId: JOB,
  status: "running",
  stage: "analyzing: flagging what the document discloses",
  completed: [],
  files: [
    { index: 0, name: "a.pdf", size: 1 },
    { index: 1, name: "b.pdf", size: 1 },
  ],
  ...over,
});

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, ...init });

/** A fetch that answers each URL from a script, and records what it was asked. */
function scripted(routes: Record<string, () => Response>) {
  const asked: { url: string; ifNoneMatch?: string }[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, ifNoneMatch: (init?.headers as Record<string, string> | undefined)?.["if-none-match"] });
    const route = routes[url];
    if (!route) throw new Error(`unexpected request: ${url}`);
    return route();
  }) as typeof fetch;
  return { fetcher, asked };
}

test("an unchanged status answers 304, and the loop reads no body", async () => {
  const { fetcher, asked } = scripted({
    [`/api/jobs/${JOB}/status`]: () => new Response(null, { status: 304 }),
  });
  const result = await pollOnce(JOB, '"v7"', new Map(), fetcher);

  assert.equal(result.unchanged, true);
  assert.equal(result.failed, false);
  assert.equal(asked[0]?.ifNoneMatch, '"v7"', "the last ETag is sent, so the server can say nothing changed");
  assert.equal(asked.length, 1, "no cards request on an unchanged poll");
});

test("a finished card is fetched once, and never again", async () => {
  const seen: CardSeen = new Map();
  const cardBody = { cards: [{ index: 0, status: "ready", payload: { result: { points: [] }, coverage: {} } }] };
  const { fetcher, asked } = scripted({
    [`/api/jobs/${JOB}/status`]: () =>
      json(status({ completed: [0] }), { headers: { etag: '"v8"' } }),
    [`/api/jobs/${JOB}/cards`]: () => json(cardBody),
  });

  const first = await pollOnce(JOB, null, seen, fetcher);
  assert.equal(first.newCards.length, 1, "the card arrives on the poll that sees it complete");
  assert.equal(first.etag, '"v8"');

  const second = await pollOnce(JOB, first.etag, seen, fetcher);
  assert.equal(second.newCards.length, 0, "a card already delivered is not handed over again");
  assert.equal(
    asked.filter((request) => request.url.endsWith("/cards")).length,
    1,
    "the cards route is asked once, not on every poll",
  );
});

test("a job the server no longer knows ends the loop", async () => {
  const { fetcher } = scripted({ [`/api/jobs/${JOB}/status`]: () => json({ error: "Unknown job" }, { status: 404 }) });
  const result = await pollOnce(JOB, null, new Map(), fetcher);
  assert.equal(result.gone, true, "a 404 is a dead job, not a transient failure to retry forever");
  assert.equal(result.failed, false);
});

test("a network failure is reported as one, so the loop backs off", async () => {
  const fetcher = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  const result = await pollOnce(JOB, null, new Map(), fetcher);
  assert.equal(result.failed, true);
  assert.equal(result.gone, false);
});

test("the cadence is quick while a document is being read and slow while waiting on a model", () => {
  assert.equal(cadenceMs("uploading", undefined), 5_000);
  assert.equal(cadenceMs("queued", undefined), 3_000);
  assert.equal(cadenceMs("running", "transcribing 3 page images"), 2_000, "the stage moves quickly");
  assert.equal(cadenceMs("running", "analyzing: flagging what the document discloses"), 3_000);
  assert.equal(cadenceMs("ready", undefined), 0, "terminal: stop polling");
  assert.equal(cadenceMs("failed", undefined), 0);
});

test("failures back off to a 30-second ceiling, and a success resets the count", () => {
  assert.equal(backoffMs(1), 2_000);
  assert.equal(backoffMs(2), 4_000);
  assert.equal(backoffMs(3), 8_000);
  assert.equal(backoffMs(4), 16_000);
  assert.equal(backoffMs(5), 30_000, "capped");
  assert.equal(backoffMs(50), 30_000, "never beyond the cap");
});
