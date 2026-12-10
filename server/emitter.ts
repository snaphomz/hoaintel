// The one place the pipeline reports progress. Today there is a single implementation, backed by
// an SSE connection; the Lambda worker will add one that writes status and cards to S3, and the
// tests add one that records calls. The pipeline calls these methods and never touches a socket.
import type { ServerResponse } from "node:http";
import type { DocStatus, Point } from "./types.js";
import { sseFrame } from "./util.js";

/** Frames are buffered by Node; only a viewer this far behind is genuinely dead. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

export interface Emitter {
  // --- viewers (SSE only; the S3 sink has none)
  attach(res: ServerResponse): void;
  detach(res: ServerResponse): void;
  viewers(): number;
  ping(): void;

  // --- per-document progress
  doc(index: number, status: DocStatus, detail?: string): void;
  point(index: number, pointIndex: number, point: Point): void;
  /** The card is complete. `payload` carries result, timings, coverage and usage. */
  card(index: number, payload: unknown): void;
  /** A document failed. `payload` carries index, message, coverage and includedInReview. */
  docFailed(payload: unknown): void;

  // --- packet review
  reviewStarted(): void;
  section(name: string): void;
  review(payload: unknown): void;
  reviewFailed(payload: unknown): void;

  // --- export
  exportState(payload: unknown): void;
  done(payload: unknown): void;

  // --- retention
  expired(): void;

  /**
   * Persists whatever the sink buffered. Called at checkpoints the pipeline already has — after a
   * document, at a stage change — never per event. A no-op for SSE, where every call has already
   * written its frame; the S3 sink needs it because a Lambda freezes with no timers.
   */
  flush(): Promise<void>;
}

/** Frames for every connected browser. Behaviour identical to the `emit()` it replaces. */
export class SseEmitter implements Emitter {
  private clients = new Set<ServerResponse>();

  private send(event: string, data: unknown): void {
    const frame = sseFrame(event, data);
    for (const client of this.clients) {
      try {
        // Writing through backpressure matters: `deep:ready` is one large frame, and destroying a
        // client that has not drained it yet loses the whole review.
        client.write(frame);
        if (client.writableLength > MAX_BUFFERED_BYTES) client.destroy();
      } catch {
        this.clients.delete(client);
      }
    }
  }

  attach(res: ServerResponse): void {
    this.clients.add(res);
  }

  detach(res: ServerResponse): void {
    this.clients.delete(res);
  }

  viewers(): number {
    return this.clients.size;
  }

  ping(): void {
    for (const client of this.clients) {
      try {
        client.write(": ping\n\n");
      } catch {
        this.clients.delete(client);
      }
    }
  }

  doc(index: number, status: DocStatus, detail?: string): void {
    this.send("doc", { index, status, detail });
  }

  point(index: number, pointIndex: number, point: Point): void {
    this.send("doc:point", { index, pointIndex, point });
  }

  card(index: number, payload: unknown): void {
    this.send("doc:ready", { index, ...(payload as Record<string, unknown>) });
  }

  docFailed(payload: unknown): void {
    this.send("doc:error", payload);
  }

  reviewStarted(): void {
    this.send("deep", { status: "started" });
  }

  section(name: string): void {
    this.send("deep:section", { section: name });
  }

  review(payload: unknown): void {
    this.send("deep:ready", payload);
  }

  reviewFailed(payload: unknown): void {
    this.send("deep:error", payload);
  }

  exportState(payload: unknown): void {
    this.send("export", payload);
  }

  done(payload: unknown): void {
    this.send("done", payload);
  }

  async flush(): Promise<void> {
    // Every frame was written when it was produced.
  }

  expired(): void {
    const frame = sseFrame("expired", {});
    for (const client of this.clients) {
      client.end(frame);
    }
    this.clients.clear();
  }
}

/** Test double: records what the pipeline reported, in order. */
export class RecordingEmitter implements Emitter {
  readonly events: { call: string; args: unknown[] }[] = [];

  private record(call: string, ...args: unknown[]): void {
    this.events.push({ call, args });
  }

  attach(): void {}
  detach(): void {}
  viewers(): number {
    return 0;
  }
  ping(): void {}

  doc(index: number, status: DocStatus, detail?: string): void {
    this.record("doc", index, status, detail);
  }
  point(index: number, pointIndex: number, point: Point): void {
    this.record("point", index, pointIndex, point);
  }
  card(index: number, payload: unknown): void {
    this.record("card", index, payload);
  }
  docFailed(payload: unknown): void {
    this.record("docFailed", payload);
  }
  reviewStarted(): void {
    this.record("reviewStarted");
  }
  section(name: string): void {
    this.record("section", name);
  }
  review(payload: unknown): void {
    this.record("review", payload);
  }
  reviewFailed(payload: unknown): void {
    this.record("reviewFailed", payload);
  }
  exportState(payload: unknown): void {
    this.record("exportState", payload);
  }
  done(payload: unknown): void {
    this.record("done", payload);
  }
  expired(): void {
    this.record("expired");
  }
  async flush(): Promise<void> {
    this.record("flush");
  }
}
