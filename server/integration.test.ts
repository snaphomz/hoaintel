// Drives the real request handler end to end with a stub model. Nothing here reaches
// the network: the model URLs point at a local HTTP server that answers with canned
// streams, and the exporter is replaced by a script that copies a fixture.
//
// The modules under test are imported dynamically, because config reads the
// environment once at import time and the test has to set it first.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

function fixturePdf(): Buffer {
  const lines = Array(8).fill("General information about the association.").map((line) => `(${line}) Tj 0 -16 Td`);
  const contents = [
    `BT /F1 12 Tf 50 720 Td ${lines.join(" ")} ET`,
    "BT /F1 12 Tf 50 720 Td (Special assessment: $18,000 per unit.) Tj ET",
  ];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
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
  text += "xref\n0 7\n0000000000 65535 f \n";
  text += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(`${text}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

/** An HTTP server that answers like the two model providers. */
async function stubModels(): Promise<{ server: Server; port: number; paths: string[] }> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    const body = req.url?.endsWith("completions")
      ? [
          {
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    points: [
                      { title: "Special assessment", page: 2, quote: "Special assessment: $18,000 per unit." },
                      { title: "Missing page", page: 999, quote: "This fixture has only two pages." },
                    ],
                  }),
                },
                finish_reason: "stop",
              },
            ],
          },
        ]
      : [
          { type: "content_block_delta", delta: { type: "text_delta", text: '{"findings":[]}' } },
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
          { type: "message_stop" },
        ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(body.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stub did not bind");
  return { server, port: address.port, paths };
}

async function until(check: () => unknown, label: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(15);
  }
  assert.fail(`Expected ${label} did not arrive`);
}

test("upload, ownership, partial review, replay and an isolated export retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hoaintel-integration-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const expired = join(root, "00000000-0000-0000-0000-000000000000");
  await mkdir(expired);
  await utimes(expired, new Date(0), new Date(0));

  const pdf = fixturePdf();
  await writeFile(join(root, "fixture.pdf"), pdf);

  // The exporter is a script that fails until the flag file exists, so the first
  // render fails and the retry can be observed.
  // execFile gives the script argv[1..]: the exporter path, the run directory,
  // "--output", then the output path — so the destination is $4.
  const exporter = join(root, "exporter");
  await writeFile(
    exporter,
    ["#!/bin/sh", 'base="$(dirname "$0")"', 'test -f "$base/enable-export" || exit 1', 'cp "$base/fixture.pdf" "$4"'].join("\n") + "\n",
    { mode: 0o700 },
  );

  const models = await stubModels();
  t.after(() => new Promise<void>((resolve) => models.server.close(() => resolve())));

  const secret = "synthetic-proxy-secret-for-test-only";
  Object.assign(process.env, {
    HOST: "0.0.0.0",
    HOAINTEL_RUNS_DIR: root,
    HOAINTEL_PYTHON: exporter,
    HOAINTEL_PROXY_SECRET: secret,
    HOAINTEL_PUBLIC_ORIGIN: "https://example.test",
    HOAINTEL_ENV_FILE: join(root, "unused.env"),
    AI_PROVIDER: "direct",
    OPENAI_API_KEY: "fixture",
    ANTHROPIC_API_KEY: "fixture",
    HOAINTEL_TEST_MODEL_BASE: `http://127.0.0.1:${models.port}`,
    QUICK_MODEL: "gpt-4o-mini",
    DEEP_MODEL: "claude-haiku-5-5",
    MIXED_VISION_PAGES: "0",
  });

  const { createHandler } = await import("./index.js");
  const { accessPolicy } = await import("./access.js");
  const { jobs, expireRuns } = await import("./jobs.js");
  const handler = createHandler(accessPolicy(process.env.HOST as string));

  interface Invocation {
    status: number;
    // The body is whatever the route wrote: parsed JSON, a string, or a Buffer.
    body: any;
  }

  function call(
    method: string,
    url: string,
    { body = Buffer.alloc(0), owner = "buyer-a", stream = false }: { body?: Uint8Array; owner?: string; stream?: boolean } = {},
  ): Promise<any> {
    return new Promise((resolve) => {
      const headers = owner ? { "x-hoaintel-user": owner, "x-hoaintel-proxy-secret": secret } : {};
      const req: any = Object.assign(new EventEmitter(), {
        method,
        url,
        headers: { host: "example.test", ...headers },
      });
      req[Symbol.asyncIterator] = async function* () {
        yield body;
      };
      const res: any = Object.assign(new EventEmitter(), {
        frames: [] as string[],
        headersSent: false,
        writableLength: 0,
        writableNeedDrain: false,
        status: 0,
        contentType: undefined as string | undefined,
        setHeader() {},
        writeHead(status: number, headers?: Record<string, string>) {
          this.status = status;
          this.headersSent = true;
          this.contentType = headers?.["content-type"];
        },
        write(frame: string) {
          this.frames.push(frame);
          return true;
        },
        destroy() {},
        end(value?: unknown) {
          const isJson = this.contentType?.startsWith("application/json");
          const parsed = isJson && value ? JSON.parse(String(value)) : (value ?? this.frames.join(""));
          resolve({ status: this.status, body: parsed } satisfies Invocation);
        },
      });
      handler(req, res);
      if (stream) resolve({ frames: res.frames, close: () => res.emit("close") });
    });
  }

  // A stale directory is swept once the store has a job of its own.
  const created = (await call("POST", "/api/jobs", {
    body: Buffer.from(
      JSON.stringify({
        files: [
          { name: "mixed.pdf", size: pdf.length },
          { name: "wrong.pdf", size: 10 },
          { name: "missing.pdf", size: 10 },
        ],
      }),
    ),
  })) as { status: number; body: { id: string } };
  assert.equal(created.status, 202);

  const base = `/api/jobs/${created.body.id}`;
  await expireRuns();
  assert.equal((await call("GET", "/", { owner: "" })).status, 401, "a request without the proxy secret is refused");
  assert.equal((await call("GET", `${base}/analysis.json`, { owner: "buyer-b" })).status, 404, "another owner sees nothing");

  const stream = (await call("GET", `${base}/events`, { stream: true })) as { frames: string[]; close: () => void };
  assert.equal(
    (await call("PUT", `${base}/file/1`, { body: Buffer.from("short") })).status,
    400,
    "a body that does not match the declared size is refused",
  );
  assert.equal((await call("PUT", `${base}/file/0`, { body: pdf })).status, 204);
  assert.equal((await call("POST", `${base}/seal`)).status, 200);

  const exportError = (frame: string): boolean => frame.startsWith("event: export") && frame.includes('"status":"error"');
  await until(() => stream.frames.some(exportError), "the export failure");
  assert.equal(stream.frames.filter((frame) => frame.startsWith("event: doc:error")).length, 2, "both broken files are reported");

  const replay = (await call("GET", `${base}/events`, { stream: true })) as { frames: string[]; close: () => void };
  assert.ok(replay.frames.some((frame) => frame.startsWith("event: deep:ready")), "a reopened job replays its review");
  assert.ok(replay.frames.some(exportError), "a reopened job replays the export failure");
  assert.equal((await call("GET", `${base}/report.pdf`)).status, 404);

  assert.equal((await call("GET", `${base}/document/0/point/1/page.svg`)).status, 404, "a page that does not exist");
  const source = (await call("GET", `${base}/document/0/point/0/page.svg`)) as { status: number; body: string };
  assert.equal(source.status, 200);
  assert.match(source.body, /<title>Page 2<\/title>/);

  const review = (await call("GET", `${base}/analysis.json`)) as {
    body: { coverage: { partial: boolean; documents: { error: string | null; pages_read: number }[] } };
  };
  assert.equal(review.body.coverage.partial, true);
  assert.equal(review.body.coverage.documents[0]?.pages_read, 2);
  assert.match(String(review.body.coverage.documents[2]?.error), /never uploaded/);

  const callsBeforeRetry = models.paths.length;
  await writeFile(join(root, "enable-export"), "");
  assert.equal((await call("POST", `${base}/deep/retry`)).status, 202);
  await until(() => replay.frames.some((frame) => frame.startsWith("event: done")), "the retried export").catch(
    (error: Error) => {
      const exports = replay.frames.filter((frame) => frame.startsWith("event: export"));
      throw new Error(`${error.message}. Export frames: ${exports.join(" | ")}`);
    },
  );
  assert.equal((await call("GET", `${base}/report.pdf`)).status, 200);
  assert.equal(models.paths.length, callsBeforeRetry, "retrying the PDF must not call a model");

  stream.close();
  replay.close();
  for (const id of jobs.keys()) jobs.delete(id);

  const renderOrigin = "https://fixture.onrender.com";
  const demo = createServer(createHandler(accessPolicy("0.0.0.0", {
    HOAINTEL_DEMO_MODE: "render",
    RENDER: "true",
    RENDER_SERVICE_TYPE: "web",
    RENDER_EXTERNAL_URL: renderOrigin,
  })));
  await new Promise<void>((resolve) => demo.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => demo.close(() => resolve())));
  const address = demo.address();
  assert.ok(address && typeof address !== "string");
  const demoUrl = `http://127.0.0.1:${address.port}`;
  const first = await fetch(demoUrl, { headers: { "sec-fetch-site": "cross-site" } });
  const second = await fetch(demoUrl);
  const getCookie = (response: Response) => {
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie ?? "", /^__Host-hoaintel-demo=.*; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
    return cookie!.split(";")[0]!;
  };
  const firstCookie = getCookie(first);
  const secondCookie = getCookie(second);
  assert.notEqual(firstCookie, secondCookie);
  const createReview = (cookie: string, origin = renderOrigin) => fetch(`${demoUrl}/api/jobs`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ files: [{ name: "demo.pdf", size: pdf.length }] }),
  });
  assert.equal((await createReview(firstCookie, "https://invalid.example")).status, 401);
  const createdReview = await createReview(firstCookie);
  assert.equal(createdReview.status, 202);
  const { id } = await createdReview.json() as { id: string };
  const demoReport = `${demoUrl}/api/jobs/${id}`;
  assert.equal((await fetch(`${demoReport}/analysis.json`, { headers: { cookie: secondCookie } })).status, 404);
  assert.equal((await fetch(`${demoReport}/email`, { method: "POST", headers: { cookie: firstCookie } })).status, 403);
  const demoHeaders = { cookie: firstCookie, origin: renderOrigin };
  assert.equal((await fetch(`${demoReport}/file/0`, {
    method: "PUT", headers: demoHeaders, body: Uint8Array.from(pdf),
  })).status, 204);
  assert.equal((await fetch(`${demoReport}/seal`, { method: "POST", headers: demoHeaders })).status, 200);
  await until(() => jobs.get(id)?.deep.export?.status === "ready", "the demo PDF export");
  assert.equal((await fetch(`${demoReport}/report.pdf`, { headers: { cookie: firstCookie } })).status, 200);
  assert.equal((await fetch(`${demoReport}/report.pdf`, { headers: { cookie: secondCookie } })).status, 404);
  jobs.delete(id);
  for (let index = 0; index < 3; index++) {
    const next = await createReview(secondCookie);
    assert.equal(next.status, 202);
    jobs.delete((await next.json() as { id: string }).id);
  }
  assert.equal((await createReview(firstCookie)).status, 429, "browser sessions share the hourly quota");
});
