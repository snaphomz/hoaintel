// A fetch-shaped POST over node:https (or node:http for a local endpoint), IPv4 only.
//
// Node's built-in fetch (undici) times out to api.openai.com and api.anthropic.com
// from this machine while curl and node:https connect in under a second. This keeps
// the surface the callers use: ok, status, text(), and a web ReadableStream as `body`.
// It also carries an AbortSignal, so a document deadline cancels the request instead
// of abandoning it.
import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";

export interface PostJsonOptions {
  headers?: Record<string, string>;
  body: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PostResponse {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
}

export function postJson(
  url: string,
  { headers = {}, body, timeoutMs = 120_000, signal }: PostJsonOptions,
): Promise<PostResponse> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, "utf8");
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const plain = target.protocol === "http:";
    const transport = plain ? http : https;

    const request = transport.request(
      {
        protocol: target.protocol,
        host: target.hostname,
        port: target.port || (plain ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method: "POST",
        family: 4,
        signal: requestSignal,
        headers: { ...headers, "content-length": payload.length },
      },
      (incoming: IncomingMessage) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            incoming.on("data", (chunk: Buffer) => {
              controller.enqueue(new Uint8Array(chunk));
              if ((controller.desiredSize ?? 1) <= 0) incoming.pause();
            });
            incoming.on("end", () => controller.close());
            incoming.on("error", (error) => controller.error(error));
          },
          pull() {
            incoming.resume();
          },
          cancel() {
            incoming.destroy();
          },
        });

        resolve({
          ok: (incoming.statusCode ?? 0) >= 200 && (incoming.statusCode ?? 0) < 300,
          status: incoming.statusCode ?? 0,
          body: stream,
          async text() {
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(Buffer.from(chunk));
            return Buffer.concat(chunks).toString("utf8");
          },
        });
      },
    );

    request.on("error", (error) => {
      const failure = requestSignal.aborted ? requestSignal.reason : error;
      const message = failure instanceof Error ? failure.message : String(failure);
      reject(
        Object.assign(new Error(`Network request failed: ${message}`), {
          cause: failure,
          retryable: !signal?.aborted,
        }),
      );
    });
    request.end(payload);
  });
}
