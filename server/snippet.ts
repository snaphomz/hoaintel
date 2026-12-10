// Where a quotation sits on its page, and a self-contained SVG of that page with the
// passage marked. Word boxes come from `pdftotext -bbox`; the page image comes from
// `pdftoppm`. Nothing is reconstructed — it is the page as printed.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";

const MAX_BUFFER = 64 * 1024 * 1024;

const run = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface Word {
  x: number;
  y: number;
  x2: number;
  y2: number;
  text: string;
}

export interface PageWords {
  words: Word[];
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  x2: number;
  y2: number;
}

export interface LocatedQuote {
  matches: Word[];
  x: number;
  y: number;
  x2: number;
  y2: number;
  matchedWords: number;
  ofWords: number;
}

export async function pageWords(path: string, page: number): Promise<PageWords> {
  const { stdout } = await run(
    "pdftotext",
    ["-bbox", "-f", String(page), "-l", String(page), "-enc", "UTF-8", path, "-"],
    { maxBuffer: MAX_BUFFER, timeout: 30_000 },
  );
  const size = /<page width="([\d.]+)" height="([\d.]+)"/.exec(stdout);
  const words: Word[] = [];
  const pattern =
    /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([\s\S]*?)<\/word>/g;
  for (const match of stdout.matchAll(pattern)) {
    const text = (match[5] ?? "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
    words.push({
      x: Number(match[1]),
      y: Number(match[2]),
      x2: Number(match[3]),
      y2: Number(match[4]),
      text,
    });
  }
  return {
    words,
    width: size ? Number(size[1]) : 612,
    height: size ? Number(size[2]) : 792,
  };
}

/**
 * Letters and digits only. Apostrophes of every kind are dropped rather than treated
 * as separators, so `homeowner's` and `homeowner’s` are one word.
 */
const key = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’‘`´]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");

function tokens(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/\s+/u)
    .map(key)
    .filter(Boolean);
}

/**
 * The run of page words that best matches the quote. Every starting position is scored
 * by how many quote words it reproduces in order (a longest-common-subsequence
 * alignment), so a quote with one changed or missing word still lands, and a short
 * coincidental prefix cannot beat a long real match.
 */
export function locateQuote(words: readonly Word[], quote: string): LocatedQuote | null {
  const wanted = tokens(quote ?? "");
  if (wanted.length < 3) return null;
  const page = words
    .map((word, index) => ({ text: key(word.text), index }))
    .filter((entry) => entry.text);
  if (!page.length) return null;

  // A match must reproduce most of the quote. A few shared words ("the", "of") are not
  // evidence that a passage is there.
  const needed = Math.max(3, Math.ceil(wanted.length * 0.7));
  let best: { matched: number; indexes: number[]; start: number } | null = null;
  const span = Math.min(page.length, wanted.length * 2 + 8);
  for (let start = 0; start < page.length; start++) {
    const limit = Math.min(page.length, start + span);
    const score = alignment(wanted, page, start, limit);
    if (score.matched >= needed && (!best || score.matched > best.matched)) {
      best = { ...score, start };
    }
  }
  if (!best) return null;

  const matches = best.indexes.map((position) => words[page[position]!.index] as Word);
  return {
    matches,
    x: Math.min(...matches.map((word) => word.x)),
    y: Math.min(...matches.map((word) => word.y)),
    x2: Math.max(...matches.map((word) => word.x2)),
    y2: Math.max(...matches.map((word) => word.y2)),
    matchedWords: best.matched,
    ofWords: wanted.length,
  };
}

/** Longest in-order alignment of `wanted` inside page[start..limit). */
function alignment(
  wanted: readonly string[],
  page: readonly { text: string }[],
  start: number,
  limit: number,
): { matched: number; indexes: number[] } {
  const n = wanted.length;
  const m = limit - start;
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      table[i]![j] =
        wanted[i - 1] === page[start + j - 1]!.text
          ? (table[i - 1]![j - 1] as number) + 1
          : Math.max(table[i - 1]![j] as number, table[i]![j - 1] as number);
    }
  }
  const indexes: number[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (wanted[i - 1] === page[start + j - 1]!.text && table[i]![j] === (table[i - 1]![j - 1] as number) + 1) {
      indexes.unshift(start + j - 1);
      i--;
      j--;
    } else if ((table[i - 1]![j] as number) >= (table[i]![j - 1] as number)) {
      i--;
    } else {
      j--;
    }
  }
  return { matched: indexes.length, indexes };
}

/** One rectangle per line of the matched passage, so a wrapped quote is marked cleanly. */
export function lineRects(matches: readonly Word[]): Rect[] {
  const lines: Rect[] = [];
  for (const word of matches) {
    const line = lines.find((entry) => Math.abs(entry.y - word.y) <= 3);
    if (line) {
      line.x = Math.min(line.x, word.x);
      line.x2 = Math.max(line.x2, word.x2);
      line.y2 = Math.max(line.y2, word.y2);
    } else {
      lines.push({ x: word.x, y: word.y, x2: word.x2, y2: word.y2 });
    }
  }
  return lines;
}

export async function renderWholePage(path: string, page: number, dpi = config.pageViewDpi): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "hoaintel-page-"));
  const prefix = join(directory, "page");
  try {
    await run(
      "pdftoppm",
      ["-png", "-singlefile", "-r", String(dpi), "-gray", "-f", String(page), "-l", String(page), path, prefix],
      { maxBuffer: MAX_BUFFER, timeout: 30_000 },
    );
    return await readFile(`${prefix}.png`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const escape = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface PageSvgOptions {
  path: string;
  page: number;
  quote: string;
  cacheDirectory: string;
}

/**
 * The whole page as an SVG with the passage highlighted. Self-contained: the page image
 * travels inside the document, so one element shows page and mark together.
 */
export async function pageSvg({ path, page, quote, cacheDirectory }: PageSvgOptions): Promise<string> {
  await mkdir(cacheDirectory, { recursive: true });
  const stamp = createHash("sha1").update(JSON.stringify([path, page, quote])).digest("hex").slice(0, 16);
  const cachePath = join(cacheDirectory, `${stamp}.svg`);

  try {
    return await readFile(cachePath, "utf8");
  } catch {
    // Not cached yet.
  }

  const { words, width, height } = await pageWords(path, page).catch(() => ({
    words: [],
    width: 612,
    height: 792,
  }));
  const found = quote ? locateQuote(words, quote) : null;
  const rects = found ? lineRects(found.matches) : [];
  const png = await renderWholePage(path, page);
  const image = png.toString("base64");

  const marks = rects
    .map(
      (rect) =>
        `<rect x="${(rect.x - 1).toFixed(2)}" y="${(rect.y - 1).toFixed(2)}" width="${(rect.x2 - rect.x + 2).toFixed(2)}" height="${(rect.y2 - rect.y + 2).toFixed(2)}" fill="#f6c945" fill-opacity="0.42" rx="1.5"/>`,
    )
    .join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<title>Page ${escape(String(page))}</title>
<rect width="${width}" height="${height}" fill="#ffffff"/>
<image x="0" y="0" width="${width}" height="${height}" xlink:href="data:image/png;base64,${image}"/>
${marks}
</svg>`;

  const temporary = `${cachePath}.${randomUUID()}`;
  try {
    await writeFile(temporary, svg);
    await rename(temporary, cachePath);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return svg;
}
