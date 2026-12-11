export const round = (ms: number): number => Math.max(0, Math.round(ms));

/** Stable, safe name for disk. Keeps the extension. */
export function safeName(name: string): string {
  const cleaned = String(name)
    .replace(/[^\w.\-() ]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(-120) || "document.pdf";
}

/** Run `fn` over `values` with at most `limit` in flight, preserving order. */
export async function mapBounded<T, R>(
  values: readonly T[],
  limit: number,
  fn: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  const state: { failure?: { error: unknown } } = {};
  let next = 0;

  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (!state.failure && next < values.length) {
        const index = next++;
        try {
          results[index] = await fn(values[index] as T, index);
        } catch (error) {
          state.failure = { error };
        }
      }
    }),
  );

  if (state.failure) throw state.failure.error;
  return results;
}

/** Server-Sent Events frame. */
export const sseFrame = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export interface Truncated {
  text: string;
  truncated: boolean;
}

export function truncateMiddle(
  text: string,
  max: number,
  marker = "\n\n[... middle of document omitted ...]\n\n",
): Truncated {
  if (text.length <= max) return { text, truncated: false };
  const keep = Math.floor((max - marker.length) / 2);
  return { text: text.slice(0, keep) + marker + text.slice(-keep), truncated: true };
}
