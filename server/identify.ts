// Who is this request from?
//
// v1 has no login. Each person is given an opaque token, out of band, and the server stores only its
// hash. Replacing this with a real identity provider means replacing this function: same signature,
// same call sites, same tests.
import { createHash, randomBytes } from "node:crypto";

import type { ObjectStore } from "./store.js";

export interface Identity {
  userId: string;
  jobAccess?: string;
}

export const userKey = (token: string): string =>
  `_index/users/${createHash("sha256").update(token).digest("hex")}.json`;

/** The token from `Authorization: Bearer …`, or null when there is not one. */
export function bearer(headers: Record<string, string | string[] | undefined>): string | null {
  const raw = headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() || null;
}

/**
 * Resolve the request to a user. A missing token, an unknown token and a malformed user record are
 * all the same answer: no identity, so `401`.
 */
export async function identify(
  store: ObjectStore,
  headers: Record<string, string | string[] | undefined>,
  demo?: { jobId: string; create: boolean },
): Promise<Identity | null> {
  if (demo) {
    const access = demo.create ? randomBytes(32).toString("base64url") : headers["x-job-access"];
    if (typeof access !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(access)) return null;
    const digest = createHash("sha256").update(`demo:${demo.jobId}:${access}`).digest("hex");
    return { userId: `demo-${digest}`, ...(demo.create ? { jobAccess: access } : {}) };
  }
  const token = bearer(headers);
  if (!token || token.length < 16) return null;
  const found = await store.get<{ userId?: unknown }>(userKey(token));
  const userId = found?.value?.userId;
  return typeof userId === "string" && userId.length > 0 ? { userId } : null;
}
