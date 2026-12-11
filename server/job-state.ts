// The job's durable state: one small JSON object per job, updated only under a conditional write.
//
// Two rules make this correct without a database:
//   - a job is created once, with If-None-Match: *, so a duplicate create is refused by the store;
//   - every update carries the ETag it read, so a second writer is refused instead of silently
//     overwriting. The 412 is the safety net the whole design leans on.
//
// The lease sits on top: If-Match proves nobody wrote between my read and my write, but it does not
// stop a second invocation starting after the first stalled. A lease makes ownership explicit.
import type { ObjectStore } from "./store.js";
import { Conflict } from "./store.js";

export type JobStatus = "uploading" | "queued" | "running" | "reviewing" | "exporting" | "ready" | "failed";

export interface JobState {
  jobId: string;
  userId: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  sealedAt?: string;
  /** The stage the worker is in, for the poll endpoint. */
  stage?: string;
  /** Document indexes whose card is finished. */
  completed: number[];
  error?: string;
  leaseId?: string;
  leaseUntil?: number;
  /** How many times this job has handed itself another invocation. Bounded by MAX_RESUMES. */
  resumes?: number;
}

export const LEASE_TTL_MS = 90_000;

const pad = (index: number): string => String(index).padStart(2, "0");

export const statusKey = (userId: string, jobId: string): string => `jobs/${userId}/${jobId}/status.json`;
export const manifestKey = (userId: string, jobId: string): string => `jobs/${userId}/${jobId}/manifest.json`;
export const inputKey = (userId: string, jobId: string, index: number): string =>
  `jobs/${userId}/${jobId}/inputs/document-${pad(index)}.pdf`;
export const extractedKey = (userId: string, jobId: string, index: number): string =>
  `jobs/${userId}/${jobId}/extracted/document-${pad(index)}.json`;
/** The OCR checkpoint. Written after every page, so a failed analysis never repeats a transcription. */
export const ocrKey = (userId: string, jobId: string, index: number): string =>
  `jobs/${userId}/${jobId}/ocr/document-${pad(index)}.json`;
export const cardKey = (userId: string, jobId: string, index: number): string =>
  `jobs/${userId}/${jobId}/cards/document-${pad(index)}.json`;
export const markerKey = (jobId: string): string => `_index/running/${jobId}.json`;

// ---------------------------------------------------------------- evidence
//
// The viewer shows a cited page with the passage marked. Rendering it needs poppler, so the worker
// does that once and leaves the two artifacts a light renderer needs: the page picture and its word
// boxes. The controller only assembles them (section 5.4). Stored only for pages a point or a finding
// cites, which is why the count stays small.
export const pagePngKey = (userId: string, jobId: string, index: number, page: number): string =>
  `jobs/${userId}/${jobId}/pages/document-${pad(index)}/${page}.png`;
export const pageWordsKey = (userId: string, jobId: string, index: number, page: number): string =>
  `jobs/${userId}/${jobId}/pages/document-${pad(index)}/${page}.json`;

export interface CardRecord {
  index: number;
  status: "ready" | "error";
  /** Everything the browser needs, as the SSE `doc:ready` / `doc:error` payload. */
  payload: unknown;
}

/** Create the job. Throws Conflict when it already exists. */
export async function createState(store: ObjectStore, jobId: string, userId: string, now = Date.now()): Promise<JobState> {
  const at = new Date(now).toISOString();
  const state: JobState = { jobId, userId, status: "uploading", createdAt: at, updatedAt: at, completed: [] };
  await store.put(statusKey(userId, jobId), state, { ifNoneMatch: "*" });
  return state;
}

export async function readState(store: ObjectStore, userId: string, jobId: string): Promise<{ state: JobState; etag: string } | null> {
  const found = await store.get<JobState>(statusKey(userId, jobId));
  return found ? { state: found.value, etag: found.etag } : null;
}

/**
 * Read, change, write under the ETag just read. One retry, because a lost race is expected during a
 * heartbeat and the second attempt usually sees a stable object.
 */
export async function updateState(
  store: ObjectStore,
  userId: string,
  jobId: string,
  change: (state: JobState) => JobState,
  now = Date.now(),
): Promise<{ state: JobState; etag: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await readState(store, userId, jobId);
    if (!current) throw new Conflict("no such job");
    const next = change(structuredClone(current.state));
    next.updatedAt = new Date(now).toISOString();
    try {
      const etag = await store.put(statusKey(userId, jobId), next, { ifMatch: current.etag });
      return { state: next, etag };
    } catch (error) {
      if (!(error instanceof Conflict) || attempt === 1) throw error;
    }
  }
  throw new Conflict("the job changed twice while updating");
}

export async function markCompleted(
  store: ObjectStore,
  userId: string,
  jobId: string,
  index: number,
  now = Date.now(),
): Promise<void> {
  await updateState(
    store,
    userId,
    jobId,
    (state) => ({ ...state, completed: state.completed.includes(index) ? state.completed : [...state.completed, index].sort((a, b) => a - b) }),
    now,
  );
}

// ------------------------------------------------------------------- lease

export interface Lease {
  readonly id: string;
  /** Extends the lease. False means it was lost and the worker must stop. */
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Take ownership of a job. Returns null when someone else holds a live lease or the job is gone.
 * A job whose lease has expired is adoptable — that is how a killed worker's job is recovered.
 */
export async function acquireLease(
  store: ObjectStore,
  userId: string,
  jobId: string,
  now = Date.now(),
): Promise<Lease | null> {
  const current = await readState(store, userId, jobId);
  if (!current) return null;
  if (current.state.leaseUntil && current.state.leaseUntil > now) return null;

  const id = crypto.randomUUID();
  const next: JobState = {
    ...current.state,
    status: "running",
    leaseId: id,
    leaseUntil: now + LEASE_TTL_MS,
    updatedAt: new Date(now).toISOString(),
  };
  try {
    await store.put(statusKey(userId, jobId), next, { ifMatch: current.etag });
  } catch (error) {
    if (error instanceof Conflict) return null;
    throw error;
  }

  const stillMine = async (): Promise<{ state: JobState; etag: string } | null> => {
    const found = await readState(store, userId, jobId);
    return found && found.state.leaseId === id ? found : null;
  };

  return {
    id,
    async renew(): Promise<boolean> {
      const found = await stillMine();
      if (!found) return false;
      try {
        await store.put(
          statusKey(userId, jobId),
          { ...found.state, leaseUntil: Date.now() + LEASE_TTL_MS, updatedAt: new Date().toISOString() },
          { ifMatch: found.etag },
        );
        return true;
      } catch (error) {
        if (error instanceof Conflict) return false;
        throw error;
      }
    },
    async release(): Promise<void> {
      const found = await stillMine();
      if (!found) return;
      const { leaseId: _id, leaseUntil: _until, ...rest } = found.state;
      try {
        await store.put(statusKey(userId, jobId), { ...rest, updatedAt: new Date().toISOString() }, { ifMatch: found.etag });
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
      }
    },
  };
}

// --------------------------------------------------------------- documents

/**
 * The extracted text, written before any model call. That ordering is why a failed quick pass still
 * feeds the packet review: the page text is already durable when the model is asked anything.
 */
export async function writeExtracted(
  store: ObjectStore,
  userId: string,
  jobId: string,
  index: number,
  pages: unknown,
): Promise<void> {
  await store.put(extractedKey(userId, jobId, index), { index, pages });
}

export async function readExtracted<T = unknown>(
  store: ObjectStore,
  userId: string,
  jobId: string,
  index: number,
): Promise<T | null> {
  const found = await store.get<{ index: number; pages: T }>(extractedKey(userId, jobId, index));
  return found?.value.pages ?? null;
}

// --------------------------------------------------------------------- ocr

export async function readOcr<T = unknown>(store: ObjectStore, userId: string, jobId: string, index: number): Promise<T | null> {
  const found = await store.get<{ index: number; record: T }>(ocrKey(userId, jobId, index));
  return found?.value.record ?? null;
}

/**
 * Written after every page settles, merged into what is there.
 *
 * Every write is a whole-object put, so the last writer wins. There is exactly one writer (the lease),
 * and `runOcr` serialises its own writes, so a snapshot can never be older than the one before it.
 */
export async function writeOcr(store: ObjectStore, userId: string, jobId: string, index: number, record: unknown): Promise<void> {
  await store.put(ocrKey(userId, jobId, index), { index, record });
}

// -------------------------------------------------------------- checkpoints

export async function readCard(store: ObjectStore, userId: string, jobId: string, index: number): Promise<CardRecord | null> {
  const found = await store.get<CardRecord>(cardKey(userId, jobId, index));
  return found?.value ?? null;
}

export async function writeCard(store: ObjectStore, userId: string, jobId: string, card: CardRecord): Promise<void> {
  // A card is written once. If one is already there with the same content the write is a no-op, so a
  // retried job cannot rewrite history it has already published.
  const existing = await readCard(store, userId, jobId, card.index);
  if (existing) return;
  await store.put(cardKey(userId, jobId, card.index), card, { ifNoneMatch: "*" }).catch((error) => {
    // A concurrent writer beat us to it; the card on disk is equally valid.
    if (!(error instanceof Conflict)) throw error;
  });
}

/**
 * The checkpoint rule: skip a document only when its card is **ready**. A failed card is retried,
 * because a transient model error must not be permanent for that document.
 */
export async function shouldProcess(store: ObjectStore, userId: string, jobId: string, index: number): Promise<boolean> {
  const card = await readCard(store, userId, jobId, index);
  return card?.status !== "ready";
}
