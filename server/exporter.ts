// Hands the finished run to the bundled Python exporter, unchanged.
import { execFile } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import type { CitationItem, DocumentSource, QuickResult, ReviewReport } from "./types.js";

const run = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The venv in this folder if it exists, then whatever python3 is on PATH. */
export async function pythonPath(): Promise<string> {
  if (process.env.HOAINTEL_PYTHON) return process.env.HOAINTEL_PYTHON;
  const local = join(config.root, ".venv", "bin", "python");
  if (await exists(local)) return local;
  return "python3";
}

export interface RunDirectoryInput {
  directory: string;
  report: ReviewReport;
  documents: DocumentSource[];
  citations: CitationItem[];
  metrics: Record<string, unknown>;
  quickResults: { name: string; result?: QuickResult | null }[];
}

/**
 * Writes the three files the exporter reads. `citations` carries only the quotes that
 * could be checked against a text layer; the exporter reports anything it cannot find
 * as unverifiable, which is the honest label for a quote taken from a page image.
 */
export async function writeRunDirectory({
  directory,
  report,
  documents,
  citations,
  metrics,
  quickResults,
}: RunDirectoryInput): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "analysis.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "extracted.json"), JSON.stringify(documents, null, 2));
  await writeFile(
    join(directory, "metrics.json"),
    JSON.stringify(
      {
        citations,
        documents: documents.map((document) => ({ filename: document.filename, pages: document.pages.length })),
        quick: quickResults.map((entry) => ({
          name: entry.name,
          mode: entry.result?.mode,
          visionPages: entry.result?.vision_pages ?? [],
          points: entry.result?.points.length ?? 0,
          flags: entry.result?.points.filter((point) => point.is_red_flag).length ?? 0,
        })),
        ...metrics,
      },
      null,
      2,
    ),
  );
}

export interface RenderedPdf {
  stdout: string;
  stderr: string;
  python: string;
}

export async function renderBuyerPdf({
  runDirectory,
  output,
}: {
  runDirectory: string;
  output: string;
}): Promise<RenderedPdf> {
  await mkdir(dirname(output), { recursive: true });
  const python = await pythonPath();
  try {
    const { stdout, stderr } = await run(python, [join(config.exportDir, "buyer_report.py"), runDirectory, "--output", output], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim(), python };
  } catch (error) {
    const failure = error as { stderr?: string; stdout?: string; message?: string };
    const detail =
      [failure.stderr, failure.stdout].filter(Boolean).join("\n").trim() || (failure.message ?? "");
    throw new Error(`The buyer PDF could not be rendered.\n${detail}`);
  }
}
