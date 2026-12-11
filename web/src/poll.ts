// The poll loop: how the browser follows a job.
//
// It replaces the EventSource the local server used. The server owns the truth; the browser asks for it
// on a cadence that depends on the stage, sends the last ETag so an unchanged poll costs a 304 and no
// body, and backs off when the server or the network fails.
//
// Nothing here knows about S3 or Lambda. It speaks only the controller's routes.

/** The job's status as the controller reports it. */
export interface PolledStatus {
  jobId: string;
  status: "uploading" | "queued" | "running" | "reviewing" | "exporting" | "ready" | "failed" | "expired";
  stage?: string;
  completed: number[];
  error?: string;
  sealedAt?: string;
  files: { index: number; name: string; size: number }[];
  /** Present only once the job is ready: whether the PDF is in the bucket. */
  report?: boolean;
}

export interface PolledCard {
  index: number;
  status: "ready" | "error";
  payload: unknown;
}

/** A card the poll has already delivered, so the same card is not handed over twice. */
export type CardSeen = Map<number, PolledCard>;

/**
 * How long to wait before the next poll, given the stage.
 *
 * Quick while a document is changing, slow while the worker is in a long model call, and slower still
 * once the job is terminal (which ends the loop). The numbers are the design's §10 cadence.
 */
export function cadenceMs(status: PolledStatus["status"] | undefined, stage: string | undefined): number {
  if (!status || status === "uploading") return 5_000;
  if (status === "queued") return 3_000;
  if (status === "ready" || status === "failed" || status === "expired") return 0;
  // Running: the stage says whether a card is near. A document's cards arrive in 15–70 s, so a
  // two-second poll on a stage that is only waiting on a model is wasted load.
  if (stage && /^(extracting|reading|transcribing|vision)/.test(stage)) return 2_000;
  return 3_000;
}

/** Back off on failure: 2 s, doubling, capped at 30 s, reset by the next success. */
export function backoffMs(failures: number): number {
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

/**
 * One poll cycle, as a pure function over the fetch it is given. It returns what changed, so the hook
 * can update state only when there is something new.
 */
export interface PollResult {
  status: PolledStatus | null;
  etag: string | null;
  /** Cards that have arrived since the last poll, in index order. */
  newCards: PolledCard[];
  /** The server said nothing changed (304). */
  unchanged: boolean;
  /** Network or HTTP failure; the caller backs off. */
  failed: boolean;
  /** The server no longer knows the job (404 after expiry, or never existed). */
  gone: boolean;
  /** The review payload, fetched once when the job reaches `ready`. */
  review?: { report?: unknown; citations?: unknown; coverage?: unknown; error?: string };
}

/** Remembers which one-off fetches this loop has already made. */
export interface PollFlags {
  review?: boolean;
}

export async function pollOnce(
  jobId: string,
  previousEtag: string | null,
  seen: CardSeen,
  fetcher: typeof fetch = fetch,
  flags: PollFlags = {},
): Promise<PollResult> {
  const headers: Record<string, string> = {};
  if (previousEtag) headers["if-none-match"] = previousEtag;

  let statusResponse: Response;
  try {
    statusResponse = await fetcher(`/api/jobs/${jobId}/status`, { headers, cache: "no-store" });
  } catch {
    return { status: null, etag: previousEtag, newCards: [], unchanged: false, failed: true, gone: false };
  }

  if (statusResponse.status === 304) {
    // Nothing changed, so there are no new cards either: a card is written before the status that
    // names it, so an unchanged status cannot hide one.
    return { status: null, etag: previousEtag, newCards: [], unchanged: true, failed: false, gone: false };
  }
  if (statusResponse.status === 404) {
    return { status: null, etag: null, newCards: [], unchanged: false, failed: false, gone: true };
  }
  if (!statusResponse.ok) {
    return { status: null, etag: previousEtag, newCards: [], unchanged: false, failed: true, gone: false };
  }

  const status = (await statusResponse.json()) as PolledStatus;
  const etag = statusResponse.headers.get("etag");

  // Only the cards the status names as completed need fetching; a card already seen is not requested
  // again, and an unfinished one is not requested at all.
  const wanted = status.completed.filter((index) => !seen.has(index));
  let newCards: PolledCard[] = [];
  if (wanted.length) {
    const cardsResponse = await fetcher(`/api/jobs/${jobId}/cards`, { cache: "no-store" }).catch(() => null);
    if (cardsResponse?.ok) {
      const body = (await cardsResponse.json()) as { cards: PolledCard[] };
      newCards = body.cards
        .filter((card) => wanted.includes(card.index))
        .sort((a, b) => a.index - b.index);
      for (const card of newCards) seen.set(card.index, card);
    }
  }

  // The review is final once the job is ready, so it is fetched exactly once. Its failure is not the
  // poll's failure: the job is still ready, and the panel says the review is missing.
  let review: PollResult["review"];
  if (status.status === "ready" && !flags.review) {
    flags.review = true;
    const response = await fetcher(`/api/jobs/${jobId}/review`, { cache: "no-store" }).catch(() => null);
    if (response?.ok) review = (await response.json()) as PollResult["review"];
  }

  return { status, etag, newCards, unchanged: false, failed: false, gone: false, ...(review ? { review } : {}) };
}
