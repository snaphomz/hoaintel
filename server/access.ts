// Who is allowed to use the app. A loopback listener is open to the local browser;
// any other listener must sit behind an authenticating proxy that stamps a user id
// and proves itself with a shared secret.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const hash = (value: string): Buffer => createHash("sha256").update(value).digest();

export interface AccessPolicy {
  restricted: boolean;
  /** The verified identity for this request, or null when it must be refused. */
  requestOwner(req: IncomingMessage, url: URL): string | null;
}

export function accessPolicy(
  host: string,
  {
    HOAINTEL_PROXY_SECRET: secret,
    HOAINTEL_PUBLIC_ORIGIN: origin,
  }: { HOAINTEL_PROXY_SECRET?: string; HOAINTEL_PUBLIC_ORIGIN?: string } = process.env,
): AccessPolicy {
  const restricted = Boolean(secret);
  if (!restricted && !LOOPBACK.has(host)) {
    throw new Error("A non-loopback listener requires HOAINTEL_PROXY_SECRET and an authenticated reverse proxy");
  }
  if (restricted && ((secret as string).length < 32 || !origin || new URL(origin).origin !== origin)) {
    throw new Error(
      "Set HOAINTEL_PROXY_SECRET to at least 32 characters and HOAINTEL_PUBLIC_ORIGIN to the browser origin",
    );
  }
  const secretHash = restricted ? hash(secret as string) : null;

  return {
    restricted,
    requestOwner(req, url) {
      const requestOrigin = req.headers.origin;
      const expectedOrigin = restricted ? (origin as string) : url.origin;
      if (requestOrigin && requestOrigin !== expectedOrigin) return null;
      if (req.headers["sec-fetch-site"] === "cross-site") return null;
      if (!restricted) return LOOPBACK.has(url.hostname) ? "local" : null;

      const credential = req.headers["x-hoaintel-proxy-secret"];
      const identity = req.headers["x-hoaintel-user"];
      if (typeof credential !== "string" || !timingSafeEqual(hash(credential), secretHash as Buffer)) return null;
      if (typeof identity !== "string" || !/^[\w@.:|/-]{1,200}$/.test(identity)) return null;
      return identity;
    },
  };
}
