// The controller, driven through its real handler with an in-memory store. No network, no AWS.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createController } from "./controller.js";
import { userKey } from "./identify.js";
import { acquireLease, createState, markerKey, statusKey } from "./job-state.js";
import { MemoryStore } from "./store.js";

const TOKEN = "phase4-token-for-tests-0123456789";
const OTHER = "another-token-for-tests-9876543210";

interface Reply {
  status: number;
  body: any;
  headers: Record<string, string>;
}

function harness(store: MemoryStore, demo?: { uploadsPerHour: number; reviewsPerHour: number }) {
  const invoked: { jobId: string; userId: string }[] = [];
  const controller = createController({
    store,
    demo,
    signUpload: async (key, size) => ({ key, url: `https://s3.example/${key}`, fields: { "content-length-range": `0-${size}` } }),
    signDownload: async (key) => `https://s3.example/${key}?signed`,
    invoke: async (jobId, userId) => void invoked.push({ jobId, userId }),
    readAsset: async (path) => ({ bytes: new TextEncoder().encode(`<html>${path}</html>`), type: "text/html" }),
    now: () => 1_000_000,
  });

  function call(
    method: string,
    url: string,
    { body = "", token, ifNoneMatch, jobAccess }: {
      body?: string; token?: string | null; ifNoneMatch?: string; jobAccess?: string;
    } = {},
  ): Promise<Reply> {
    return new Promise((resolve) => {
      const headers: Record<string, string> = {};
      if (token !== null) headers.authorization = `Bearer ${token ?? TOKEN}`;
      if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;
      if (jobAccess) headers["x-job-access"] = jobAccess;
      const req: any = Object.assign(new EventEmitter(), { method, url, headers });
      req[Symbol.asyncIterator] = async function* () {
        if (body) yield Buffer.from(body);
      };
      const res: any = Object.assign(new EventEmitter(), {
        status: 0,
        headers: {} as Record<string, string>,
        chunks: [] as string[],
        setHeader(name: string, value: string) {
          this.headers[name.toLowerCase()] = value;
        },
        writeHead(status: number, head?: Record<string, string>) {
          this.status = status;
          for (const [name, value] of Object.entries(head ?? {})) this.headers[name.toLowerCase()] = String(value);
        },
        write(chunk: string) {
          this.chunks.push(String(chunk));
        },
        end(chunk?: unknown) {
          if (chunk !== undefined) this.chunks.push(String(chunk));
          const text = this.chunks.join("");
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // not JSON; keep the text
          }
          resolve({ status: this.status, body: parsed, headers: this.headers });
        },
      });
      void controller(req, res);
    });
  }

  return { call, invoked };
}

async function seeded() {
  const store = new MemoryStore();
  await store.put(userKey(TOKEN), { userId: "u1" });
  await store.put(userKey(OTHER), { userId: "u2" });
  return { store, ...harness(store) };
}

const upload = (count: number) =>
  JSON.stringify({ files: Array.from({ length: count }, (_, index) => ({ name: `document-${index}.pdf`, size: 1000 })) });

test("demo credentials are job-scoped and the hourly budget is shared across controllers", async () => {
  const store = new MemoryStore();
  const limits = { uploadsPerHour: 2, reviewsPerHour: 1 };
  const first = harness(store, limits);
  const second = harness(store, limits);
  const create = { body: upload(1), token: null };
  const [one, two, three] = await Promise.all([
    first.call("POST", "/api/uploads", create),
    second.call("POST", "/api/uploads", create),
    first.call("POST", "/api/uploads", create),
  ]);
  const created = [one, two, three].filter((result) => result.status === 201);
  assert.deepEqual([one, two, three].map((result) => result.status).sort(), [201, 201, 429]);
  const [a, b] = created.map((result) => result.body);
  const opts = (jobAccess: string) => ({ jobAccess, token: null });
  assert.equal((await first.call("GET", `/api/jobs/${a.jobId}/status`, opts(b.jobAccess))).status, 404);
  assert.equal((await first.call("GET", `/api/jobs/${a.jobId}/status`, opts(a.jobAccess))).status, 200);
  assert.equal((await first.call("POST", `/api/jobs/${a.jobId}/seal`, opts(a.jobAccess))).status, 400);
  for (const job of [a, b]) {
    await store.putBytes(job.uploads[0].key, Buffer.from("%PDF-1.4"), "application/pdf");
  }
  const sealed = await Promise.all([
    first.call("POST", `/api/jobs/${a.jobId}/seal`, opts(a.jobAccess)),
    second.call("POST", `/api/jobs/${b.jobId}/seal`, opts(b.jobAccess)),
  ]);
  assert.deepEqual(sealed.map((result) => result.status).sort(), [202, 429]);
  assert.equal(first.invoked.length + second.invoked.length, 1);
  assert.equal((await first.call("POST", `/api/jobs/${a.jobId}/deep/retry`, opts(a.jobAccess))).status, 403);
});

test("a request without a token is refused, and a request with an unknown token too", async () => {
  const { call } = await seeded();
  assert.equal((await call("POST", "/api/uploads", { body: upload(1), token: null })).status, 401);
  assert.equal((await call("POST", "/api/uploads", { body: upload(1), token: "unknown-token-0123456789" })).status, 401);
});

test("an upload creates the job, the manifest and one signed POST per file", async () => {
  const { call, store } = await seeded();
  const reply = await call("POST", "/api/uploads", { body: upload(2) });

  assert.equal(reply.status, 201);
  assert.equal(reply.body.uploads.length, 2);
  assert.match(reply.body.uploads[0].key, /^jobs\/u1\/[a-f0-9-]{36}\/inputs\/document-00\.pdf$/);
  assert.ok(await store.get(`jobs/u1/${reply.body.jobId}/manifest.json`), "the manifest is written");
  assert.equal((await store.get<{ status: string }>(statusKey("u1", reply.body.jobId)))?.value.status, "uploading");
});

test("the upload is capped, and the cap answers 429 instead of queueing", async () => {
  const { call, store } = await seeded();
  for (const id of ["a", "b", "c"]) await store.put(markerKey(id), { jobId: id });
  assert.equal((await call("POST", "/api/uploads", { body: upload(1) })).status, 429);
});

test("seal reports the files that never arrived and still starts the worker", async () => {
  const { call, store, invoked } = await seeded();
  const { body } = await call("POST", "/api/uploads", { body: upload(2) });

  const sealed = await call("POST", `/api/jobs/${body.jobId}/seal`);
  assert.equal(sealed.status, 202);
  assert.deepEqual(sealed.body.missing, [0, 1], "neither file was uploaded");
  assert.equal(invoked.length, 1);
  assert.equal((await store.get<{ status: string }>(statusKey("u1", body.jobId)))?.value.status, "queued");
});

test("seal refuses a file that is not a PDF", async () => {
  const { call, store } = await seeded();
  const { body } = await call("POST", "/api/uploads", { body: upload(1) });
  await store.putBytes(`jobs/u1/${body.jobId}/inputs/document-00.pdf`, new TextEncoder().encode("<html>nope</html>"), "application/pdf");

  const sealed = await call("POST", `/api/jobs/${body.jobId}/seal`);
  assert.deepEqual(sealed.body.missing, [0], "the five-byte check rejects it");
});

test("status carries an ETag and answers 304 when nothing changed", async () => {
  const { call } = await seeded();
  const { body } = await call("POST", "/api/uploads", { body: upload(1) });

  const first = await call("GET", `/api/jobs/${body.jobId}/status`);
  assert.equal(first.status, 200);
  const etag = first.headers.etag;
  assert.ok(etag, "an ETag is returned");

  const unchanged = await call("GET", `/api/jobs/${body.jobId}/status`, { ifNoneMatch: etag });
  assert.equal(unchanged.status, 304, "a poll that changed nothing costs no body");

  const stale = await call("GET", `/api/jobs/${body.jobId}/status`, { ifNoneMatch: '"stale"' });
  assert.equal(stale.status, 200, "a stale ETag gets the state");
});

test("another user's job is a 404, not a 403", async () => {
  const { call } = await seeded();
  const { body } = await call("POST", "/api/uploads", { body: upload(1) });

  const stranger = await call("GET", `/api/jobs/${body.jobId}/status`, { token: OTHER });
  assert.equal(stranger.status, 404);

  const unknown = await call("GET", "/api/jobs/00000000-0000-0000-0000-000000000000/status");
  assert.equal(unknown.status, 404, "an id that does not exist looks the same");
});

test("cards, the review and the report are served from the store", async () => {
  const { call, store } = await seeded();
  const { body } = await call("POST", "/api/uploads", { body: upload(1) });
  const jobId = body.jobId;

  assert.equal((await call("GET", `/api/jobs/${jobId}/cards/0`)).status, 404, "no card yet");
  assert.equal((await call("GET", `/api/jobs/${jobId}/review`)).status, 404, "no review yet");

  await store.put(`jobs/u1/${jobId}/cards/document-00.json`, { index: 0, status: "ready", payload: {} });
  await store.put(`jobs/u1/${jobId}/review/review.json`, { findings: [] });
  await store.putBytes(`jobs/u1/${jobId}/exports/final-report.pdf`, new TextEncoder().encode("%PDF-1.4"), "application/pdf");

  assert.equal((await call("GET", `/api/jobs/${jobId}/cards/0`)).status, 200);
  assert.equal((await call("GET", `/api/jobs/${jobId}/review`)).status, 200);

  const report = await call("GET", `/api/jobs/${jobId}/report`);
  assert.equal(report.status, 302);
  assert.match(report.headers.location ?? "", /signed$/);
});

test("the controller never renders a page", async () => {
  const { call } = await seeded();
  const { body } = await call("POST", "/api/uploads", { body: upload(1) });
  const page = await call("GET", `/api/jobs/${body.jobId}/document/0/page/3`);
  assert.equal(page.status, 404);
  assert.match(String(page.body.error), /not rendered/);
});

test("the SPA is served publicly, and the API is not", async () => {
  const { call } = await seeded();
  const shell = await call("GET", "/", { token: null });
  assert.equal(shell.status, 200);

  const api = await call("GET", "/api/jobs/x/status", { token: null });
  assert.equal(api.status, 401);
});

test("a leased job still answers reads while the worker holds it", async () => {
  const store = new MemoryStore();
  await store.put(userKey(TOKEN), { userId: "u1" });
  await createState(store, "11111111-1111-1111-1111-111111111111", "u1", 1);
  await acquireLease(store, "u1", "11111111-1111-1111-1111-111111111111", 1_000);
  const { call } = harness(store);

  const status = await call("GET", "/api/jobs/11111111-1111-1111-1111-111111111111/status");
  assert.equal(status.status, 200);
  assert.equal(status.body.status, "running");
  assert.ok(status.body.leaseId, "the lease is visible, which is how a stuck job is diagnosable");
});
