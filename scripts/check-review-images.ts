// Does a page image actually reach the model, and does a quote from it come back unconfirmed?
//
//   npx tsx scripts/check-review-images.ts
//
// A local HTTP server stands in for the provider and records the request body, so the assertion is
// about what left the process, not about what a function returned.
import { createServer } from "node:http";

const captured: Record<string, unknown>[] = [];

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    try {
      captured.push(JSON.parse(body) as Record<string, unknown>);
    } catch {
      captured.push({ raw: body.slice(0, 200) });
    }
    // A minimal but valid streamed report, with a quote taken from the scanned page.
    const report = JSON.stringify({
      findings: [
        {
          rule_id: "r1",
          rule_title: "Reserve shortfall",
          evidence: [{ filename: "minutes.pdf", page: 7, quote: "The reserve fund is underfunded by $40,000." }],
        },
      ],
    });
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: report } },
      { type: "message_delta", usage: { output_tokens: 20 }, delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

Object.assign(process.env, {
  AI_PROVIDER: "direct",
  ANTHROPIC_API_KEY: "fixture",
  HOAINTEL_TEST_MODEL_BASE: `http://127.0.0.1:${port}`,
  DEEP_MODEL: "claude-haiku-5-5",
  DEEP_MAX_CHARS: "800000",
});

const { runDeep, verify } = await import("../server/deep.js");

// A one-page scan: no text layer, so it is exactly the page the review now reads as an image.
const page = { page: 7, text: "", route: "empty" as const, flags: [], nativeText: "", imageRead: false };
const documents = [{ filename: "minutes.pdf", pages: [page] }];

// 1x1 PNG, enough to prove the bytes travel.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const { report } = await runDeep({
  apiKey: "fixture",
  model: "claude-haiku-5-5",
  documents,
  quickResults: [{ name: "minutes.pdf", result: null }],
  coverage: { partial: true, documents: [{ filename: "minutes.pdf", pages_total: 1, pages_read: 0, unread_pages: [7], sparse_pages: [], error: null }] },
  onSection: () => {},
  images: [{ filename: "minutes.pdf", page: 7, png }],
});

const body = captured[0] as { messages?: { content?: { type?: string }[] }[] } | undefined;
const content = body?.messages?.[0]?.content ?? [];
const types = content.map((block) => block.type);
const hasLabel = JSON.stringify(content).includes("minutes.pdf page 7 (image)");
const hasImage = types.includes("image");

// Mark the page the way startDeep does, then check the verdict.
page.imageRead = true;
const citations = verify(report as never, documents);
const verdict = citations.items[0]?.confirmed;

console.log(`request blocks: ${types.join(", ")}`);
console.log(`image block present:        ${hasImage ? "PASS" : "FAIL"}`);
console.log(`page label present:         ${hasLabel ? "PASS" : "FAIL"}`);
console.log(`quote not called a failure: ${citations.items.length === 0 && citations.visionItems.length === 1 ? "PASS" : "FAIL"}`);
console.log(`  unconfirmed=${citations.visionItems.length} items=${citations.items.length} confirmed=${verdict ?? "n/a"}`);

server.close();
process.exit(hasImage && hasLabel ? 0 : 1);
