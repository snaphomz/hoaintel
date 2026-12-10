// The worker's Lambda entry point. Three responsibilities live here and nowhere else: the
// idempotency guard, the lease, and cleaning /tmp. The pipeline below knows nothing about Lambda.
import { mkdir, rm } from "node:fs/promises";

import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";

import { acquireLease, readState, updateState, type JobState } from "./job-state.js";
import { loadModelKeys } from "./keys.js";
import { S3Emitter } from "./s3-emitter.js";
import { S3Store, type ObjectStore } from "./store.js";
import { clearMarker, runJob, writeMarker } from "./run-job.js";

/**
 * Lambda kills the invocation with no warning, and the ceiling is **900 s** — 15 minutes, not the
 * 1,800 s an earlier draft of the design assumed. Stop 60 s short and say why, so the checkpoint is
 * written and the cleanup runs instead of being cut off mid-flight.
 */
export const BUDGET_MS = 840_000;
const HEARTBEAT_MS = 30_000;

/** How many times one job may hand itself another invocation before it is called too big. */
export const MAX_RESUMES = 3;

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
): Promise<{ skipped?: string; ok?: boolean; ms?: number; ranOutOfTime?: boolean; resumed?: boolean }> {
  const started = (deps.now ?? Date.now)();
  const budget = deps.budgetMs ?? BUDGET_MS;
  const deadline = started + budget;
  const store = deps.store ?? new S3Store();
  // Before anything is paid for: the keys are in SSM, not in the environment the deploy wrote.
  await loadModelKeys();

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
        // The marker is what the sweeper reads, so it carries the heartbeat too — otherwise a job
        // that is alive for twenty minutes looks dead from the moment it started (§7.5).
        return writeMarker(store, {
          jobId: event.jobId,
          userId: event.userId,
          at: new Date().toISOString(),
          stage: "running",
          leaseId: lease.id,
        });
      })
      .catch(() => {
        // A failed heartbeat is not proof the lease is gone; the next renew decides.
      });
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  beat.unref?.();

  let ranOutOfTime = false;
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
    ranOutOfTime = result.ranOutOfTime;
  } finally {
    clearInterval(beat);
    // Even a failed run cleans up: /tmp survives between invocations on a warm environment, and
    // another user's disclosure documents must never be sitting in it.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await clearMarker(store, event.jobId).catch(() => {});
    await lease.release().catch(() => {});
  }

  const ms = (deps.now ?? Date.now)() - started;
  if (!ranOutOfTime) return { ok: true, ms, ranOutOfTime: false };

  // Out of budget is not a failure: every finished card is already in S3, so the work continues in
  // a fresh invocation that resumes at the first document without one. The lease was released and
  // the marker cleared above, so the successor cannot mistake this run for a live writer.
  const resumed = await resume(event, store, (deps.now ?? Date.now)());
  return { ok: false, ms, ranOutOfTime: true, resumed };
}

/**
 * Ask for another invocation, or give up when one job has already had its share.
 *
 * The count lives in `status.json` rather than in memory, because the whole point is that the
 * invocation holding it may be gone. A job that needs more than `MAX_RESUMES` + 1 runs is not slow,
 * it is too big for the packet limit, and saying so is better than looping.
 */
export async function resume(event: WorkerEvent, store: S3Store | ObjectStore, now: number): Promise<boolean> {
  let allowed = false;
  await updateState(
    store,
    event.userId,
    event.jobId,
    (state) => {
      const used = state.resumes ?? 0;
      if (used >= MAX_RESUMES) {
        return { ...state, status: "failed", error: "This review needs more time than one run allows." };
      }
      allowed = true;
      return { ...state, resumes: used + 1 };
    },
    now,
  );
  if (!allowed) return false;

  const arn = process.env.WORKER_ARN ?? process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!arn) return false;
  const endpoint = process.env.AWS_ENDPOINT_URL;
  await new LambdaClient({
    region: process.env.AWS_REGION ?? "us-east-1",
    ...(endpoint ? { endpoint } : {}),
  }).send(
    new InvokeCommand({
      FunctionName: arn,
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify(event)),
    }),
  );
  return true;
}
