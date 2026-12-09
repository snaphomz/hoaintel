// Hands the finished run to the existing HOAIntel PDF exporter, unchanged.
import { execFile } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

/** ../.. is HOAintel/; the exporter lives in the Cloudflare proof of concept. */
// The exporter ships inside this folder so the demo runs from its own repo.
const REPO_ROOT = resolve(HERE, "..", "..");
const EXPORTER_DIR = join(HERE, "..", "export");
const EXPORTER = join(EXPORTER_DIR, "buyer_report.py");

async function exists(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function pythonPath() {
  if (process.env.HOAINTEL_PYTHON) return process.env.HOAINTEL_PYTHON;
  const candidates = [
    join(HERE, "..", ".venv", "bin", "python"),
    join(REPO_ROOT, "workers-pdf-poc", ".venv", "bin", "python"),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return "python3";
}

/**
 * Writes the three files the exporter reads. `citations` carries only the
 * quotes that could be checked against a text layer; the exporter reports
 * anything it cannot find as unverifiable, which is the honest label for a
 * quote taken from a page image.
 */
export async function writeRunDirectory({ directory, report, documents, citations, metrics, quickResults }) {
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
          points: entry.result?.points?.length ?? 0,
          flags: entry.result?.points?.filter((point) => point.is_red_flag).length ?? 0,
        })),
        ...metrics,
      },
      null,
      2,
    ),
  );
}

export async function renderBuyerPdf({ runDirectory, output }) {
  await mkdir(dirname(output), { recursive: true });
  const python = await pythonPath();
  try {
    const { stdout, stderr } = await run(python, [EXPORTER, runDirectory, "--output", output], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim(), python };
  } catch (error) {
    const detail = [error.stderr, error.stdout].filter(Boolean).join("\n").trim() || (error.message ?? "");
    throw new Error(`The buyer PDF could not be rendered.\n${detail}`);
  }
}
