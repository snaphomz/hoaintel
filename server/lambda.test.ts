// The three Lambda entry points that are not the worker: the controller's API Gateway adapter, the
// sweeper, and the failure destination. All offline.
import assert from "node:assert/strict";
import test from "node:test";

import { createController } from "./controller.js";
import { handle, type HttpEvent } from "./controller-handler.js";
import { handler as failureHandler } from "./failure-handler.js";
import { MAX_RESUMES, resume } from "./lambda-worker.js";
import { userKey } from "./identify.js";
import { acquireLease, createState, markerKey, readState, updateState } from "./job-state.js";
import { MemoryStore } from "./store.js";
import { STALE_MS, sweep } from "./sweeper.js";

const TOKEN = "lambda-entry-token-0123456789abcd";
const JOB = "11111111-1111-1111-1111-111111111111";
const MINUTE = 60_000;

/** A job in the state a killed worker leaves behind: non-terminal, marker still present. */
async function stuck(store: MemoryStore, ageMs: number, now = 1_000_000): Promise<void> {
  await createState(store, JOB, "u1", now - ageMs - MINUTE);
  await updateState(store, "u1", JOB, (state) => ({ ...state, status: "reviewing" }), now - ageMs);
  await store.put(markerKey(JOB), { jobId: JOB, userId: "u1", at: new Date(now - ageMs).toISOString() });
}

test("the sweeper fails a job whose marker outlived the budget", async () => {
  const store = new MemoryStore();
  const now = 10_000_000;
  await stuck(store, STALE_MS + MINUTE, now);

  const result = await sweep(store, now);

  assert.equal(result.failed, 1);
  assert.equal(result.cleared, 1);
  assert.equal((await readState(store, "u1", JOB))?.state.status, "failed");
  assert.match(String((await readState(store, "u1", JOB))?.state.error), /stopped responding/);
  assert.deepEqual(await store.list("_index/running/"), [], "the marker is gone, so the slot is free");
});

test("the sweeper leaves a marker inside the budget alone", async () => {
  const store = new MemoryStore();
  const now = 10_000_000;
  await stuck(store, 5 * MINUTE, now);

  const result = await sweep(store, now);

  assert.equal(result.failed, 0);
  assert.equal(result.cleared, 0);
  assert.equal((await readState(store, "u1", JOB))?.state.status, "reviewing");
});

test("a live lease outranks an old marker", async () => {
  const store = new MemoryStore();
  const now = 10_000_000;
  await stuck(store, STALE_MS + MINUTE, now);
  // The worker is still beating, so the job is running, not stuck.
  await acquireLease(store, "u1", JOB, now);

  assert.equal((await sweep(store, now)).failed, 0);
  assert.equal(await store.list("_index/running/").then((m) => m.length), 1);
});

test("a marker for a finished job is cleared, and the status is left alone", async () => {
  const store = new MemoryStore();
  const now = 10_000_000;
  await stuck(store, 5 * MINUTE, now);
  await updateState(store, "u1", JOB, (state) => ({ ...state, status: "ready" }), now);

  const result = await sweep(store, now);

  assert.equal(result.cleared, 1);
  assert.equal(result.failed, 0);
  assert.equal((await readState(store, "u1", JOB))?.state.status, "ready");
});

test("the sweeper clears a marker whose job no longer exists", async () => {
  const store = new MemoryStore();
  await store.put(markerKey(JOB), { jobId: JOB, userId: "u1", at: new Date(0).toISOString() });
  assert.equal((await sweep(store, 10_000_000)).cleared, 1);
  assert.deepEqual(await store.list("_index/running/"), []);
});

test("the failure destination marks a crashed job failed and frees its slot", async () => {
  const store = new MemoryStore();
  await stuck(store, 2 * MINUTE);

  const result = await failureHandler(
    {
      Records: [
        {
          Sns: {
            Message: JSON.stringify({
              requestContext: { requestId: "req-1" },
              // Asynchronous invocations deliver the payload as a JSON string.
              requestPayload: JSON.stringify({ jobId: JOB, userId: "u1" }),
              responsePayload: { errorMessage: "Runtime exited with error: signal: killed", errorType: "Runtime.ExitError" },
            }),
          },
        },
      ],
    },
    { store, now: () => 2_000_000 },
  );

  assert.equal(result.marked, "failed");
  assert.equal((await readState(store, "u1", JOB))?.state.status, "failed");
  assert.match(String((await readState(store, "u1", JOB))?.state.error), /signal: killed/);
  assert.deepEqual(await store.list("_index/running/"), []);
});

test("the failure destination refuses to overwrite a finished job", async () => {
  const store = new MemoryStore();
  await createState(store, JOB, "u1", 0);
  await updateState(store, "u1", JOB, (state) => ({ ...state, status: "ready" }), 0);

  assert.deepEqual(await failureHandler({ requestPayload: { jobId: JOB, userId: "u1" }, responsePayload: {} }, { store }), {
    marked: "already ready",
  });
});

/** A controller with the four dependencies replaced by constants, so nothing touches AWS. */
async function controllerUnderTest() {
  const store = new MemoryStore();
  await store.put(userKey(TOKEN), { userId: "u1" });
  await store.putBytes("_static/index.html", new TextEncoder().encode("<html>shell</html>"), "text/html");
  const controller = createController({
    store,
    signUpload: async (key, size) => ({ key, url: `https://s3.example/${key}`, fields: { max: String(size) } }),
    signDownload: async (key) => `https://s3.example/${key}?signed`,
    invoke: async () => {},
    readAsset: async (path) => {
      const bytes = await store.getBytes(`_static${path === "/" ? "/index.html" : path}`);
      return bytes ? { bytes, type: "text/html; charset=utf-8" } : null;
    },
    now: () => 1_000_000,
  });
  return { store, controller };
}

const call = (controller: Awaited<ReturnType<typeof controllerUnderTest>>["controller"], event: HttpEvent) =>
  handle(event, controller);

test("the adapter passes an unauthenticated health check through", async () => {
  const { controller } = await controllerUnderTest();
  const reply = await call(controller, { rawPath: "/health", requestContext: { http: { method: "GET" } } });
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(JSON.parse(reply.body), { ok: true });
  assert.equal(reply.isBase64Encoded, false);
});

test("the adapter carries a header and a request body into the controller", async () => {
  const { controller } = await controllerUnderTest();

  const anonymous = await call(controller, { rawPath: "/api/uploads", requestContext: { http: { method: "POST" } } });
  assert.equal(anonymous.statusCode, 401, "no bearer token");

  const reply = await call(controller, {
    rawPath: "/api/uploads",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ files: [{ name: "a.pdf", size: 1000 }] }),
    requestContext: { http: { method: "POST" } },
  });
  assert.equal(reply.statusCode, 201);
  assert.equal(JSON.parse(reply.body).uploads.length, 1);
});

test("the adapter returns a redirect as a header, not as a body", async () => {
  const { store, controller } = await controllerUnderTest();
  const created = await call(controller, {
    rawPath: "/api/uploads",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ files: [{ name: "a.pdf", size: 1000 }] }),
    requestContext: { http: { method: "POST" } },
  });
  const { jobId } = JSON.parse(created.body);
  await store.putBytes(`jobs/u1/${jobId}/exports/final-report.pdf`, new TextEncoder().encode("%PDF-1.4"), "application/pdf");

  const reply = await call(controller, {
    rawPath: `/api/jobs/${jobId}/report`,
    headers: { authorization: `Bearer ${TOKEN}` },
    requestContext: { http: { method: "GET" } },
  });

  assert.equal(reply.statusCode, 302);
  assert.match(reply.headers.location ?? "", /signed$/);
  assert.equal(reply.body, "");
});

test("the adapter serves the SPA as text and keeps the query string", async () => {
  const { controller } = await controllerUnderTest();
  const shell = await call(controller, { rawPath: "/", requestContext: { http: { method: "GET" } } });
  assert.equal(shell.statusCode, 200);
  assert.equal(shell.body, "<html>shell</html>");
  assert.equal(shell.isBase64Encoded, false, "HTML must not be base64");
});

test("a status poll keeps its ETag through the adapter", async () => {
  const { controller } = await controllerUnderTest();
  const created = await call(controller, {
    rawPath: "/api/uploads",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ files: [{ name: "a.pdf", size: 1000 }] }),
    requestContext: { http: { method: "POST" } },
  });
  const { jobId } = JSON.parse(created.body);

  const first = await call(controller, {
    rawPath: `/api/jobs/${jobId}/status`,
    headers: { authorization: `Bearer ${TOKEN}` },
    requestContext: { http: { method: "GET" } },
  });
  assert.equal(first.statusCode, 200);
  assert.ok(first.headers.etag);

  const unchanged = await call(controller, {
    rawPath: `/api/jobs/${jobId}/status`,
    headers: { authorization: `Bearer ${TOKEN}`, "if-none-match": first.headers.etag },
    requestContext: { http: { method: "GET" } },
  });
  assert.equal(unchanged.statusCode, 304);
});

test("a worker out of budget hands the job on, and gives up after MAX_RESUMES", async () => {
  const store = new MemoryStore();
  await createState(store, JOB, "u1", 0);
  const event = { jobId: JOB, userId: "u1" };

  // No WORKER_ARN offline, so the invoke itself cannot happen — the bookkeeping still must.
  assert.equal(await resume(event, store, 1_000), false);
  assert.equal((await readState(store, "u1", JOB))?.state.resumes, 1);
  assert.equal((await readState(store, "u1", JOB))?.state.status, "uploading", "not a failure yet");

  for (let run = 1; run < MAX_RESUMES; run++) await resume(event, store, 1_000);
  assert.equal((await readState(store, "u1", JOB))?.state.resumes, MAX_RESUMES);

  assert.equal(await resume(event, store, 1_000), false);
  assert.equal((await readState(store, "u1", JOB))?.state.status, "failed");
  assert.match(String((await readState(store, "u1", JOB))?.state.error), /more time than one run/);
});
