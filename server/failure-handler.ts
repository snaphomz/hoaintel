// The failure destination: what happens when the worker never reached its own `finally`.
//
// Lambda publishes a record here for an invocation that ran out of memory, hit the ceiling, or died
// before the handler. The worker normally writes its own terminal state, so this is the case where
// `status.json` still says `running` and the browser would poll it forever. The record carries the
// original payload, so the job can be named even though the handler never ran.
import { readState, updateState, markerKey } from "./job-state.js";
import { S3Store, type ObjectStore } from "./store.js";

export interface FailureRecord {
  version?: string;
  requestContext?: { requestId?: string; functionArn?: string };
  requestPayload?: unknown;
  responsePayload?: { errorMessage?: string; errorType?: string } | string;
}

/** SNS wraps the record; a direct test passes the record itself. */
export function unwrap(event: unknown): FailureRecord | null {
  const records = (event as { Records?: { Sns?: { Message?: string } }[] })?.Records;
  if (Array.isArray(records)) {
    const message = records[0]?.Sns?.Message;
    if (!message) return null;
    return JSON.parse(message) as FailureRecord;
  }
  return event && typeof event === "object" ? (event as FailureRecord) : null;
}

function payloadOf(record: FailureRecord): { jobId?: string; userId?: string } {
  let payload = record.requestPayload;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload) as unknown;
    } catch {
      return {};
    }
  }
  const { jobId, userId } = (payload ?? {}) as { jobId?: unknown; userId?: unknown };
  return {
    jobId: typeof jobId === "string" ? jobId : undefined,
    userId: typeof userId === "string" ? userId : undefined,
  };
}

const messageOf = (record: FailureRecord): string => {
  const response = record.responsePayload;
  if (typeof response === "string") return response;
  return response?.errorMessage || response?.errorType || "The review stopped unexpectedly.";
};

export interface FailureDeps {
  store?: ObjectStore;
  now?: () => number;
}

export async function handler(event: unknown, deps: FailureDeps = {}): Promise<{ marked?: string; reason?: string }> {
  const record = unwrap(event);
  if (!record) return { reason: "no record" };
  const { jobId, userId } = payloadOf(record);
  if (!jobId || !userId) return { reason: "the record names no job" };

  const store = deps.store ?? new S3Store();
  const now = (deps.now ?? Date.now)();
  const current = await readState(store, userId, jobId);
  if (!current) return { reason: "no such job" };
  if (current.state.status === "ready" || current.state.status === "failed") {
    return { marked: `already ${current.state.status}` };
  }

  const message = messageOf(record);
  console.log(JSON.stringify({ at: "failure-handler", jobId, userId, message }));
  await updateState(
    store,
    userId,
    jobId,
    (state) =>
      state.status === "ready" || state.status === "failed"
        ? state
        // Cards already written are kept, so a retry resumes from the next document (§7.1).
        : { ...state, status: "failed", error: message.slice(0, 400) },
    now,
  );
  await store.delete(markerKey(jobId)).catch(() => {});
  return { marked: "failed" };
}
