// Browser ownership comes from loopback, an authenticated proxy, or a signed demo session.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const hash = (value: string): Buffer => createHash("sha256").update(value).digest();
const DEMO_COOKIE = "__Host-hoaintel-demo";

export interface AccessPolicy {
  restricted: boolean;
  demo?: { issue(): { owner: string; cookie: string } };
  /** The verified identity for this request, or null when it must be refused. */
  requestOwner(req: IncomingMessage, url: URL): string | null;
}

interface AccessEnvironment {
  HOAINTEL_PROXY_SECRET?: string;
  HOAINTEL_PUBLIC_ORIGIN?: string;
  HOAINTEL_DEMO_MODE?: string;
  RENDER?: string;
  RENDER_SERVICE_TYPE?: string;
  RENDER_EXTERNAL_URL?: string;
}

function demoPolicy(origin: string): AccessPolicy {
  const key = randomBytes(32);
  const sign = (id: string) => createHmac("sha256", key).update(id).digest("base64url");
  return {
    restricted: true,
    demo: {
      issue() {
        const owner = randomBytes(32).toString("base64url");
        return {
          owner,
          cookie: `${DEMO_COOKIE}=${owner}.${sign(owner)}; Path=/; Secure; HttpOnly; SameSite=Lax`,
        };
      },
    },
    requestOwner(req, url) {
      const requestOrigin = req.headers.origin;
      if (requestOrigin && requestOrigin !== origin) return null;
      if (req.headers["sec-fetch-site"] === "cross-site" && !isDemoLanding(req, url)) return null;
      const cookie = req.headers.cookie?.split(";").map((part) => part.trim())
        .find((part) => part.startsWith(`${DEMO_COOKIE}=`));
      const ticket = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(cookie?.slice(DEMO_COOKIE.length + 1) ?? "");
      if (!ticket) return null;
      const [, owner, signature] = ticket;
      if (!owner || !signature) return null;
      return timingSafeEqual(Buffer.from(signature), Buffer.from(sign(owner))) ? owner : null;
    },
  };
}

export function isDemoLanding(req: IncomingMessage, url: URL): boolean {
  return req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html");
}

export function accessPolicy(
  host: string,
  env: AccessEnvironment = process.env,
): AccessPolicy {
  const { HOAINTEL_PROXY_SECRET: secret, HOAINTEL_PUBLIC_ORIGIN: origin } = env;
  const restricted = Boolean(secret);
  const renderDemo = env.HOAINTEL_DEMO_MODE === "render" && env.RENDER === "true" &&
    env.RENDER_SERVICE_TYPE === "web";
  if (!restricted && (env.HOAINTEL_DEMO_MODE === "1" || renderDemo)) {
    const publicOrigin = origin ?? env.RENDER_EXTERNAL_URL;
    if (!publicOrigin?.startsWith("https://") || new URL(publicOrigin).origin !== publicOrigin) {
      throw new Error("Demo mode requires an exact HTTPS public origin");
    }
    return demoPolicy(publicOrigin);
  }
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
