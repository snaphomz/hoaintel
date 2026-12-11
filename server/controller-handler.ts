// The controller, as Lambda sees it.
//
// `createController()` speaks Node's `IncomingMessage`/`ServerResponse` — that is what the tests drive
// and what the local server runs. API Gateway speaks JSON. This file is the adapter between the two,
// and it is deliberately the only place that knows either shape.
//
// Nothing here renders a page, reads a PDF or calls a model: the controller's dependencies are a
// signed upload, a signed download, an invoke, and the built SPA.
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

import { config } from "./config.js";
import { createController, type ControllerDeps, type UploadDescriptor } from "./controller.js";
import { S3Store, s3Client } from "./store.js";

/** The subset of the API Gateway HTTP API (payload format 2.0) event this file reads. */
export interface HttpEvent {
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string } };
}

export interface HttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** The content type for a static asset. Exported so the upload script and the server agree. */
export const contentType = (path: string): string =>
  TYPES[path.slice(path.lastIndexOf("."))] ?? "application/octet-stream";

/** Every AWS client is built the same way, so an emulator is one environment variable (§13.1). */
function lambdaClient(): LambdaClient {
  const endpoint = process.env.AWS_ENDPOINT_URL;
  return new LambdaClient({
    region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1",
    ...(endpoint ? { endpoint } : {}),
  });
}

/** The real dependencies. Built once per cold start; the controller itself is stateless. */
export function liveDeps(store = new S3Store()): ControllerDeps {
  const s3 = s3Client();
  const bucket = config.s3Bucket;

  return {
    store,
    ...(process.env.HOAINTEL_DEMO_MODE === "1" ? { demo: { uploadsPerHour: 12, reviewsPerHour: 4 } } : {}),
    async signUpload(key: string, size: number): Promise<UploadDescriptor> {
      const { url, fields } = await createPresignedPost(s3, {
        Bucket: bucket,
        Key: key,
        // The seal step still checks the first five bytes, so this only has to keep an oversized or
        // wrong-typed body from arriving — not to prove the content is a PDF.
        Conditions: [
          ["content-length-range", 1, size],
          ["eq", "$Content-Type", "application/pdf"],
        ],
        Fields: { "Content-Type": "application/pdf" },
        Expires: 900,
      });
      return { key, url, fields };
    },

    async signDownload(key: string, filename?: string): Promise<string> {
      return getSignedUrl(
        s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(filename ? { ResponseContentDisposition: `attachment; filename="${filename}"` } : {}),
        }),
        { expiresIn: 300 },
      );
    },

    async invoke(jobId: string, userId: string): Promise<void> {
      const arn = process.env.WORKER_ARN;
      if (!arn) throw new Error("WORKER_ARN is not set");
      await lambdaClient().send(
        new InvokeCommand({
          FunctionName: arn,
          // Asynchronous: the seal returns 202 and the worker runs for up to 27 minutes.
          InvocationType: "Event",
          Payload: Buffer.from(JSON.stringify({ jobId, userId })),
        }),
      );
    },

    async readAsset(path: string) {
      if (process.env.HOAINTEL_DEMO_MODE === "1") return null;
      const found = await store.getBytes(`_static${path === "/" ? "/index.html" : path}`);
      return found ? { bytes: found, type: contentType(path) } : null;
    },
  };
}

let built: ReturnType<typeof createController> | null = null;

export async function handler(event: HttpEvent): Promise<HttpResult> {
  built ??= createController(liveDeps());
  return handle(event, built);
}

/** Run a controller against one API Gateway event. Exported so a test can drive the adapter itself. */
export function handle(event: HttpEvent, controller: ReturnType<typeof createController>): Promise<HttpResult> {
  const body = event.body
    ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8")
    : undefined;

  // The request Node's HTTP server would have handed the controller.
  const req = Object.assign(new EventEmitter(), {
    method: event.requestContext?.http?.method ?? "GET",
    url: `${event.rawPath ?? "/"}${event.rawQueryString ? `?${event.rawQueryString}` : ""}`,
    headers: lowerCase(event.headers ?? {}),
  }) as unknown as IncomingMessage;
  (req as any)[Symbol.asyncIterator] = async function* () {
    if (body?.length) yield body;
  };

  return new Promise<HttpResult>((resolve) => {
    let status = 200;
    let settled = false;
    const headers: Record<string, string> = {};
    const chunks: Buffer[] = [];
    const push = (chunk: string | Uint8Array) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));

    const settle = (code: number, extra: Record<string, string>): void => {
      if (settled) return;
      settled = true;
      Object.assign(headers, extra);
      const data = Buffer.concat(chunks);
      // The SPA is text and the API is JSON; only a static asset could be otherwise, and base64
      // costs the browser one decode.
      const text = isText(headers["content-type"]);
      resolve({
        statusCode: code || status,
        headers,
        body: text ? data.toString("utf8") : data.toString("base64"),
        isBase64Encoded: !text,
      });
    };

    // A `ServerResponse` in everything the controller touches: headers, a status, and a body.
    const res = Object.assign(new EventEmitter(), {
      setHeader(name: string, value: string | number) {
        headers[name.toLowerCase()] = String(value);
      },
      writeHead(code: number, head?: Record<string, string | number>) {
        status = code;
        for (const [name, value] of Object.entries(head ?? {})) headers[name.toLowerCase()] = String(value);
      },
      write(chunk: string | Uint8Array) {
        push(chunk);
        return true;
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) push(chunk);
        settle(status, {});
      },
    }) as unknown as ServerResponse;

    void controller(req, res).catch((error: unknown) => {
      // A throw here means the controller itself broke. The detail goes to the log and never to the
      // client: a stack trace names the bucket.
      console.error(JSON.stringify({ at: "controller", error: String(error) }));
      // The body goes in before the status, because the status decides how it is encoded.
      push(Buffer.from(JSON.stringify({ error: "Internal error" })));
      settle(500, { "content-type": "application/json; charset=utf-8" });
    });
  });
}

const isText = (type: string | undefined): boolean =>
  !type || /^(text\/|application\/(json|javascript|xml))/.test(type);

function lowerCase(headers: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined) out[name.toLowerCase()] = value;
  return out;
}
