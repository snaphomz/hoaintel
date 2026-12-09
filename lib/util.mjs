// Small shared helpers. No dependencies.
import { readFile } from "node:fs/promises";

/** Minimal .env reader: KEY=value, # comments, optional quotes. */
export async function loadEnv(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

export const round = (ms) => Math.max(0, Math.round(ms));

/** Stable, safe name for disk. Keeps the extension. */
export function safeName(name) {
  const cleaned = String(name).replace(/[^\w.\-() ]+/g, "_").replace(/\s+/g, " ").trim();
  return cleaned.slice(-120) || "document.pdf";
}

/** Run `fn` over `values` with at most `limit` in flight, preserving order. */
export async function mapBounded(values, limit, fn) {
  const results = new Array(values.length);
  let next = 0;
  let failure;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (!failure && next < values.length) {
        const index = next++;
        try {
          results[index] = await fn(values[index], index);
        } catch (error) {
          failure = { error };
        }
      }
    }),
  );
  if (failure) throw failure.error;
  return results;
}

/** Server-Sent Events frame. */
export const sseFrame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function truncateMiddle(text, max, marker = "\n\n[... middle of document omitted ...]\n\n") {
  if (text.length <= max) return { text, truncated: false };
  const keep = Math.floor((max - marker.length) / 2);
  return { text: text.slice(0, keep) + marker + text.slice(-keep), truncated: true };
}
