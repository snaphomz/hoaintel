// The sweeper: the backstop for the failure modes the failure destination cannot see (§7.5).
//
// A marker in `_index/running/` is the worker saying "I am alive on this job". The worker deletes it at
// a terminal state, so a marker that outlives the budget means one of two things: the invocation never
// ran, or it died before its handler could write anything. Either way the job would otherwise sit at
// `queued` forever with no explanation.
//
// Nothing else writes or deletes these markers, and no lifecycle rule touches them (§3.3) — that is
// the whole reason this file exists.
import { readState, updateState, markerKey, type JobState } from "./job-state.js";
import { S3Store, type ObjectStore } from "./store.js";

/**
 * The worker stops at 840 s and Lambda kills it at 900 s. The heartbeat rewrites the marker every
 * 30 s, so a marker this old belongs to an invocation that is gone.
 */
export const STALE_MS = 1_020_000;

export interface Marker {
  jobId: string;
  userId: string;
  /** ISO timestamp of the last heartbeat. */
  at?: string;
  stage?: string;
  leaseId?: string;
}

export interface SweepResult {
  examined: number;
  /** Markers removed because the job was terminal, gone, or just declared dead. */
  cleared: number;
  /** Jobs this run moved to `failed`. */
  failed: number;
}

const terminal = (state: JobState): boolean => state.status === "ready" || state.status === "failed";

/**
 * One pass. Exported separately so it can be run by hand or by a test without a Lambda event.
 */
export async function sweep(store: ObjectStore, now = Date.now()): Promise<SweepResult> {
  const markers = await store.list("_index/running/");
  const result: SweepResult = { examined: markers.length, cleared: 0, failed: 0 };

  for (const { key } of markers) {
    const found = await store.get<Marker>(key);
    if (!found) continue;
    const marker = found.value;
    if (typeof marker?.jobId !== "string" || typeof marker?.userId !== "string") {
      // A marker we cannot attribute is worse than no marker: it holds a concurrency slot forever.
      await store.delete(key);
      result.cleared++;
      continue;
    }

    const current = await readState(store, marker.userId, marker.jobId);

    // No state at all: the job expired out from under its marker.
    if (!current || terminal(current.state)) {
      await store.delete(markerKey(marker.jobId));
      result.cleared++;
      continue;
    }

    // A live lease means the worker is still working, whatever the marker's age says.
    if ((current.state.leaseUntil ?? 0) > now) continue;

    const at = marker.at ? Date.parse(marker.at) : Number.NaN;
    const age = now - at;
    // An unreadable heartbeat is treated as stale: leaving it would strand the job and one of the
    // five concurrency slots with it.
    if (Number.isFinite(age) && age < STALE_MS) continue;

    try {
      await updateState(store, marker.userId, marker.jobId, (state) => {
        if (terminal(state)) return state;
        return { ...state, status: "failed", error: "This review stopped responding." };
      }, now);
      result.failed++;
    } catch (error) {
      // A 412 means someone else moved the job; the next sweep re-reads it. Do not delete the
      // marker on an unproven write — that would strand the job silently.
      console.error(JSON.stringify({ at: "sweeper", jobId: marker.jobId, error: String(error) }));
      continue;
    }
    await store.delete(markerKey(marker.jobId));
    result.cleared++;
  }

  return result;
}

export interface SweeperDeps {
  store?: ObjectStore;
  now?: () => number;
}

export async function handler(_event: unknown = {}, deps: SweeperDeps = {}): Promise<SweepResult> {
  const result = await sweep(deps.store ?? new S3Store(), (deps.now ?? Date.now)());
  console.log(JSON.stringify({ at: "sweeper", ...result }));
  return result;
}
