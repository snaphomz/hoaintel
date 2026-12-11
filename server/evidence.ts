// The evidence artifacts behind the point viewer.
//
// The viewer shows a cited page with the passage marked. Rendering that page needs poppler, and
// poppler belongs in the worker, not in a 29-second controller invocation. So the worker renders once,
// per cited page, and leaves two small objects in S3:
//
//   pages/document-NN/{page}.png    the page at viewer resolution
//   pages/document-NN/{page}.json   that page's word boxes, for locating a quote
//
// The controller later assembles an SVG from those two, which is string work and a signed URL — no
// rendering, no PDF, no poppler.
//
// Only pages something actually cites are stored. A packet with fifteen findings cites perhaps twenty
// pages, which is a few megabytes for the day the job lives.
import { config } from "./config.js";
import { pagePngKey, pageWordsKey } from "./job-state.js";
import type { ObjectStore } from "./store.js";
import { pageWords, renderWholePage } from "./snippet.js";

/** A page the viewer may be asked for. */
export interface CitedPage {
  index: number;
  filename: string;
  page: number;
}

/** Bounded so one packet cannot ask for a thousand renders inside the worker's budget. */
export const EVIDENCE_PAGE_LIMIT = 80;

interface PointLike {
  page?: unknown;
}

interface FindingLike {
  evidence?: unknown;
}

/** Every page a card point or a review finding cites, de-duplicated and in a stable order. */
export function citedPages(
  files: readonly { index: number; name: string; result?: { points?: readonly PointLike[] } | null }[],
  findings: readonly FindingLike[] = [],
): CitedPage[] {
  const byName = new Map(files.map((file) => [file.name, file]));
  const found = new Map<string, CitedPage>();

  const add = (filename: string, page: unknown): void => {
    const file = byName.get(filename);
    if (!file || !Number.isSafeInteger(page) || (page as number) < 1) return;
    const entry = { index: file.index, filename, page: page as number };
    found.set(`${file.index}:${page}`, entry);
  };

  for (const file of files) {
    for (const point of file.result?.points ?? []) add(file.name, point.page);
  }
  for (const finding of findings) {
    const evidence = Array.isArray(finding?.evidence) ? (finding.evidence as Record<string, unknown>[]) : [];
    for (const item of evidence) {
      if (typeof item?.filename === "string") add(item.filename, item.page);
    }
  }

  return [...found.values()]
    .sort((a, b) => a.index - b.index || a.page - b.page)
    .slice(0, EVIDENCE_PAGE_LIMIT);
}

export interface EvidenceResult {
  /** Pages rendered on this run. */
  written: number;
  /** Pages already there, from an earlier run of the same job. */
  skipped: number;
  /** Pages this run could not store in the time it had. Their viewer answers "not rendered". */
  missed: number;
}

/**
 * Render and store every cited page that is not already stored.
 *
 * Best effort by design: an evidence artifact is a convenience, and running the worker out of budget
 * to produce one would cost the review itself. A page that is not stored answers 404, and the viewer
 * says the page is not available rather than showing a broken frame.
 */
export async function writeEvidence(options: {
  store: ObjectStore;
  userId: string;
  jobId: string;
  /** File index → path on disk. */
  paths: Map<number, string>;
  pages: readonly CitedPage[];
  deadline: number;
  now?: () => number;
}): Promise<EvidenceResult> {
  const now = options.now ?? Date.now;
  const result: EvidenceResult = { written: 0, skipped: 0, missed: 0 };

  for (const page of options.pages) {
    const path = options.paths.get(page.index);
    if (!path) {
      result.missed++;
      continue;
    }
    const pngKey = pagePngKey(options.userId, options.jobId, page.index, page.page);
    const wordsKey = pageWordsKey(options.userId, options.jobId, page.index, page.page);

    try {
      if ((await options.store.exists(pngKey)) && (await options.store.exists(wordsKey))) {
        result.skipped++;
        continue;
      }
      if (now() > options.deadline) {
        result.missed++;
        continue;
      }
      const [png, words] = await Promise.all([
        renderWholePage(path, page.page, config.pageViewDpi),
        pageWords(path, page.page),
      ]);
      await options.store.putBytes(pngKey, png, "image/png");
      await options.store.put(wordsKey, words);
      result.written++;
    } catch {
      // A page that will not render is not a page the viewer can show; the rest of the packet is.
      result.missed++;
    }
  }

  return result;
}
