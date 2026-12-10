// The worker's Lambda entry point. Three responsibilities live here and nowhere else: the
// idempotency guard, the lease, and cleaning /tmp. The pipeline below knows nothing about Lambda.
import { mkdir, rm } from "node:fs/promises";

import { acquireLease, readState, type JobState } from "./job-state.js";
import { S3Emitter } from "./s3-emitter.js";
import { S3Store, type ObjectStore } from "./store.js";
import { clearMarker, runJob, writeMarker } from "./run-job.js";

/** Lambda kills at 1,800 s with no warning. Stop sooner and say why. */
export const BUDGET_MS = 1_650_000;
const HEARTBEAT_MS = 30_000;

export interface WorkerEvent {
  jobId: string;
  userId: string;
}

export interface WorkerDeps {
  store?: ObjectStore;
  now?: () => number;
  budgetMs?: number;
  heartbeatMs?: number;
}

/**
 * Should this invocation do nothing?
 *
 * A job is in flight only while its lease is live. Treating every `running` job as in flight is the
 * bug this function exists to avoid: a worker killed at the ceiling leaves `status = running` with an
 * expired lease, and a retry would then be refused — the exact case the lease is meant to recover.
 */
export function shouldSkip(state: JobState | null, now: number): string | null {
  if (!state) return "no such job";
  if (state.status === "ready" || state.status === "failed") return `already ${state.status}`;
  if (state.status === "running" && (state.leaseUntil ?? 0) > now) return "another writer holds the lease";
  return null;
}

export async function handler(
  event: WorkerEvent,
  deps: WorkerDeps = {},
): Promise<{ skipped?: string; ok?: boolean; ms?: number; ranOutOfTime?: boolean }> {
  const started = (deps.now ?? Date.now)();
  const budget = deps.budgetMs ?? BUDGET_MS;
  const deadline = started + budget;
  const store = deps.store ?? new S3Store();

  const current = await readState(store, event.userId, event.jobId);
  const skip = shouldSkip(current?.state ?? null, started);
  if (skip) return { skipped: skip };

  const lease = await acquireLease(store, event.userId, event.jobId);
  if (!lease) return { skipped: "another writer holds the lease" };

  const dir = `/tmp/runs/${event.jobId}`;
  const emitter = new S3Emitter(store, event.userId, event.jobId);
  let lostLease = false;

  await mkdir(dir, { recursive: true });
  await writeMarker(store, { jobId: event.jobId, userId: event.userId, at: new Date(started).toISOString(), leaseId: lease.id });

  const beat = setInterval(() => {
    void lease
      .renew()
      .then((ok) => {
        if (!ok) lostLease = true;
      })
      .catch(() => {
        // A failed heartbeat is not proof the lease is gone; the next renew decides.
      });
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  beat.unref?.();

  try {
    if (lostLease) return { skipped: "lost the lease" };
    const result = await runJob({
      jobId: event.jobId,
      userId: event.userId,
      store,
      emitter,
      dir,
      deadline,
      now: deps.now,
    });
    return { ok: !result.ranOutOfTime, ms: (deps.now ?? Date.now)() - started, ranOutOfTime: result.ranOutOfTime };
  } finally {
    clearInterval(beat);
    // Even a failed run cleans up: /tmp survives between invocations on a warm environment, and
    // another user's disclosure documents must never be sitting in it.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await clearMarker(store, event.jobId).catch(() => {});
    await lease.release().catch(() => {});
  }
}
