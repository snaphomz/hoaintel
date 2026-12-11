// Delivers pipeline progress as server-sent events.
import type { ServerResponse } from "node:http";
import type { DocStatus, Point } from "./types.js";
import { sseFrame } from "./util.js";

/** Frames are buffered by Node; only a viewer this far behind is genuinely dead. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

export interface Emitter {
  // --- viewers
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

  expired(): void {
    const frame = sseFrame("expired", {});
    for (const client of this.clients) {
      client.end(frame);
    }
    this.clients.clear();
  }
}
