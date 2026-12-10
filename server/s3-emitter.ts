// The worker's Emitter: it turns pipeline progress into S3 objects instead of SSE frames.
//
// Two rules shape it. Progress calls are synchronous and cheap, because a point every few hundred
// milliseconds would otherwise mean thousands of PUTs; and nothing may rely on a timer, because a
// Lambda execution environment is frozen between invocations. So status is buffered and written only
// when the pipeline flushes at a checkpoint it already has, while cards and the review — the things a
// later stage or a poll actually reads — are written as they are produced.
import type { DocStatus, Point } from "./types.js";
import type { Emitter } from "./emitter.js";
import type { ObjectStore } from "./store.js";
import { readState, updateState, writeCard, type JobStatus } from "./job-state.js";

export const reviewKey = (userId: string, jobId: string): string => `jobs/${userId}/${jobId}/review/review.json`;

interface Buffered {
  status?: JobStatus;
  stage?: string;
  error?: string;
}

export class S3Emitter implements Emitter {
  private buffer: Buffered = {};
  private chain: Promise<void> = Promise.resolve();
  private failures: unknown[] = [];

  constructor(
    private readonly store: ObjectStore,
    private readonly userId: string,
    private readonly jobId: string,
  ) {}

  /** Serialises writes so two cards cannot race each other on the same object. */
  private queue(work: () => Promise<void>): void {
    this.chain = this.chain.then(work).catch((error) => {
      this.failures.push(error);
    });
  }

  // ------------------------------------------------------------- viewers
  // A job in the worker has no connection. These exist only to satisfy the interface.
  attach(): void {}
  detach(): void {}
  viewers(): number {
    return 0;
  }
  ping(): void {}

  // ------------------------------------------------------------ progress
  doc(_index: number, status: DocStatus, detail?: string): void {
    // A document's own status is not the job's: any document progress means the job is running.
    this.buffer.status = "running";
    this.buffer.stage = detail ? `${status}: ${detail}` : status;
  }

  /** The card is the unit a poll can read; individual points are not stored. */
  point(_index: number, _pointIndex: number, _point: Point): void {}

  card(index: number, payload: unknown): void {
    this.queue(async () => {
      await writeCard(this.store, this.userId, this.jobId, { index, status: "ready", payload });
      const found = await readState(this.store, this.userId, this.jobId);
      if (!found) return;
      const completed = found.state.completed.includes(index)
        ? found.state.completed
        : [...found.state.completed, index].sort((a, b) => a - b);
      await updateState(this.store, this.userId, this.jobId, (state) => ({ ...state, completed }));
    });
  }

  docFailed(payload: unknown): void {
    const index = (payload as { index?: number })?.index ?? -1;
    this.queue(async () => {
      await writeCard(this.store, this.userId, this.jobId, { index, status: "error", payload });
    });
  }

  // ------------------------------------------------------- packet review
  reviewStarted(): void {
    this.buffer.status = "reviewing";
    this.buffer.stage = "reviewing";
  }

  section(name: string): void {
    this.buffer.stage = `reviewing: ${name}`;
  }

  review(payload: unknown): void {
    this.queue(async () => {
      await this.store.put(reviewKey(this.userId, this.jobId), payload);
    });
  }

  reviewFailed(payload: unknown): void {
    this.buffer.error = (payload as { message?: string })?.message ?? "the review failed";
    this.buffer.status = "failed";
  }

  // -------------------------------------------------------------- export
  exportState(): void {
    this.buffer.status = "exporting";
    this.buffer.stage = "exporting";
  }

  done(): void {
    this.buffer.status = "ready";
    this.buffer.stage = "ready";
  }

  expired(): void {}

  // ----------------------------------------------------------- durability
  /**
   * Writes the buffered status and waits for the queued object writes. Called at checkpoints the
   * pipeline already has — after a document, at a stage change, before the review, after the export.
   */
  async flush(): Promise<void> {
    await this.chain;
    if (this.failures.length) {
      const first = this.failures[0];
      this.failures = [];
      throw first;
    }

    const { status, stage, error } = this.buffer;
    this.buffer = {};
    if (!status && !stage && !error) return;

    await updateState(this.store, this.userId, this.jobId, (state) => ({
      ...state,
      ...(status ? { status } : {}),
      ...(stage ? { stage } : {}),
      ...(error ? { error } : {}),
    }));
  }
}
