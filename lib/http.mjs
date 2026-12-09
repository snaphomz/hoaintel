// A fetch-shaped POST over node:https, IPv4 only.
//
// Node's built-in fetch (undici) timed out to api.openai.com and api.anthropic.com
// from this machine, while curl and node:https both connected in under a second.
// This returns the same surface the callers already use: ok, status, text(), and
// a web ReadableStream as `body`, so the streaming parsers are unchanged.
import https from "node:https";

export function postJson(url, { headers = {}, body, timeoutMs = 120_000 }) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, "utf8");
    const request = https.request(
      {
        protocol: target.protocol,
        host: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        family: 4,
        headers: {
          ...headers,
          "content-length": payload.length,
        },
      },
      (incoming) => {
        const stream = new ReadableStream({
          start(controller) {
            incoming.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk)));
            incoming.on("end", () => controller.close());
            incoming.on("error", (error) => controller.error(error));
          },
          cancel() {
            incoming.destroy();
          },
        });
        const response = {
          ok: incoming.statusCode >= 200 && incoming.statusCode < 300,
          status: incoming.statusCode,
          body: stream,
          async text() {
            const chunks = [];
            for await (const chunk of incoming) chunks.push(chunk);
            return Buffer.concat(chunks).toString("utf8");
          },
        };
        resolve(response);
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy(Object.assign(new Error(`The request did not finish within ${Math.round(timeoutMs / 1000)} seconds`), { code: "ETIMEDOUT" }));
    });
    request.on("error", (error) => reject(Object.assign(new Error(`Network request failed: ${error.message}`), { code: error.code, retryable: true })));
    request.end(payload);
  });
}
