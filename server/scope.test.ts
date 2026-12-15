// The scope gate, checked against documents rather than against strings typed to pass. Two fixture
// folders hold the evidence, and both are read from the environment so no local path is committed:
//
//   HOAINTEL_SCOPE_CORPUS   — real California association documents (CC&Rs, bylaws, rules,
//                             architectural guidelines, election rules, articles), some with a text
//                             layer and some scanned. 24 of them when the sample set is present.
//   HOAINTEL_SCOPE_NONHOA   — real files that are not association records: resumes, an agent profile,
//                             a pest report, a repair list.
//
// A check that needs a folder skips when it is not configured, so the suite still runs without them.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { judge, judgeTranscription, MIN_JUDGEABLE_CHARS, readScope, refusalReason } from "./scope.js";
import type { ExtractedPage } from "./types.js";

const run = promisify(execFile);

const corpus = process.env.HOAINTEL_SCOPE_CORPUS ?? "";
const nonHoa = process.env.HOAINTEL_SCOPE_NONHOA ?? "";

const page = (text: string): ExtractedPage => ({ page: 1, text, chars: text.replace(/\s/g, "").length });

/** The PDF's own text, exactly as the pipeline reads it. Zero-length when the file is a scan. */
async function textOf(path: string): Promise<string> {
  try {
    const { stdout } = await run("pdftotext", ["-layout", "-q", path, "-"], { maxBuffer: 512 * 1024 * 1024 });
    return stdout;
  } catch {
    return "";
  }
}

async function pdfsUnder(root: string): Promise<string[]> {
  const found: string[] = [];
  // An unset folder must find nothing, never the working directory.
  if (!root) return found;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.pdf$/i.test(entry.name)) found.push(path);
    }
  };
  await walk(root);
  return found.sort();
}

test("an association's own vocabulary passes, and a document without it is refused", () => {
  const ccrs = page(
    "SAMPLE RIDGE DECLARATION OF RESTRICTIONS. THIS DECLARATION is made by SAMPLE RIDGE, a joint " +
      "venture (Declarant), and imposes mutually beneficial restrictions on every lot. The Board of " +
      "Directors may levy an assessment against an owner to fund the common area.",
  );
  assert.equal(judge(readScope([ccrs])), true, "governing language passes");

  const rules = page("Sample Ridge Homeowners Association Rules & Regulations Part 1: General. Vehicle and parking restrictions.");
  assert.equal(judge(readScope([rules])), true, "a rules manual passes on the association's name alone");

  const bylawsOnly = page("Article III. Meetings of Members. A quorum of the by-laws shall be present. Bylaws amended 1999.");
  assert.equal(judge(readScope([bylawsOnly])), true, "bylaws with no full association name still pass");
});

test("a resume, a profile and a property report are refused", () => {
  const resume = page(
    "ALEX MORGAN. Technical Skills. Languages: Go, JavaScript, TypeScript, Python, SQL, Bash. Backend: " +
      "Node.js, Express.js, REST APIs, WebSockets, Server-Sent Events (SSE). Databases and Messaging: " +
      "PostgreSQL, MySQL, Redis, RabbitMQ. Auth and Security: OAuth 2.0, role-based access control. " +
      "Cloud and DevOps: AWS, Docker, Nginx, Terraform, GitHub Actions, Prometheus, Grafana. Education: " +
      "Example Institute of Technology. Projects: distributed order checkout and payment platform.",
  );
  const reading = readScope([resume]);
  assert.equal(reading.signals, 0, "a resume carries no association vocabulary");
  assert.equal(reading.tooThinToTell, false, "it is long enough to judge");
  assert.equal(judge(reading), false);
  assert.match(refusalReason(reading), /does not look like a homeowners association disclosure/);

  const agent = page(
    "VERIFIED SOLD RECORD. JORDAN RIVERS. 756 closings on the MLS record. Boards: EXAMPLECOAST, EXAMPLECACLAW. " +
      "Median sale price $1.12M. Price range worked $341K–$3.9M. Closed last 12 months: 6. Record pulled " +
      "today. Sold record matched on MLS email, and the figures are computed from named MLS fields: sold " +
      "price over list price, days on market, and price per square foot for each of the 35 most recent " +
      "closings in the sample.",
  );
  assert.equal(judge(readScope([agent])), false, "a listing record is refused");

  const pest = page(
    "WOOD DESTROYING PESTS AND ORGANISMS INSPECTION REPORT. Substructure areas were not inspected. " +
      "Subterranean Termites, Drywood Termites, Fungus / Dryrot. Inspected by SAMPLE INSPECTOR, State " +
      "License No. FR00000. An inspection has been made of the structure in accordance with the " +
      "Structural Pest Control Act. Detached porches and decks were not inspected.",
  );
  assert.equal(judge(readScope([pest])), false, "a pest report is refused");
});

test("a transcription is judged more gently than a text layer, because a page is not a document", () => {
  // A model transcribing one page drops the running header that carries the association's name.
  assert.equal(judgeTranscription([page("Article IV. The Board of Directors shall levy assessments against each owner.")]), true,
    "a page about dues and the board is governing language");
  assert.equal(judgeTranscription([page("The Architectural Committee reviews all improvements. Common area maintenance is the association's duty.")]), true,
    "two kinds of vocabulary is enough");

  assert.equal(judgeTranscription([page(
    "ALEX MORGAN. Technical Skills. Languages: Go, JavaScript, TypeScript, Python, SQL, Bash. Backend: " +
      "Node.js, Express.js, REST APIs, WebSockets. Databases: PostgreSQL, MySQL, Redis, RabbitMQ. Education: " +
      "Example Institute of Technology. Projects: distributed order checkout and payment platform.",
  )]), false, "a transcribed resume is refused");

  assert.equal(judgeTranscription([page("WOOD DESTROYING PESTS AND ORGANISMS INSPECTION REPORT. Subterranean " +
    "Termites, Drywood Termites, Fungus / Dryrot, Other Findings, Further Inspection. An inspection has been made " +
    "of the structure shown on the diagram in accordance with the Structural Pest Control Act. Detached porches, " +
    "detached steps and detached decks were not inspected. Inspected by SAMPLE INSPECTOR, State License No. FR00000. " +
    "You are entitled to obtain copies of all reports and completion notices on this property reported to the " +
    "Structural Pest Control Board during the preceding two years.")]), false,
    "a transcribed pest report is refused");

  // One subject stated repeatedly is still a page about that subject.
  assert.equal(judgeTranscription([page(`${"x".repeat(60)} assessment. assessment. assessment.`)]), true,
    "a sparse governing page that repeats one subject is kept");

  // A page that failed to transcribe is not evidence against the document.
  assert.equal(judgeTranscription([]), true, "a failed transcription never refuses a document");
  assert.equal(judgeTranscription([page("")]), true, "a blank transcription never refuses a document");

  // Governing vocabulary in a handful of lines is kept, because a signature block is thin by nature.
  assert.equal(judgeTranscription([page("BYLAWS. Article IV. The Board of Directors may levy assessments.")]), true,
    "a signature block that names the board is kept");
});

test("thin text is never refused, because a scan cannot be judged by its silence", () => {
  const scan = page("");
  const reading = readScope([scan]);
  assert.equal(reading.chars, 0);
  assert.equal(reading.tooThinToTell, true);
  assert.equal(judge(reading), true, "a scan passes to the image stage, which judges a page");
  assert.ok(MIN_JUDGEABLE_CHARS > 0);
});

test("one shared word is not a subject, two are", () => {
  const once = page(`${"x".repeat(MIN_JUDGEABLE_CHARS)} The tenant pays a monthly assessment.`);
  assert.equal(readScope([once]).signals, 0);
  assert.equal(judge(readScope([once])), false, "a lease-like sentence is not an association document");

  const twice = page(`${"x".repeat(MIN_JUDGEABLE_CHARS)} A special assessment funds the reserve fund.`);
  assert.equal(readScope([twice]).kinds, 2);
  assert.equal(judge(readScope([twice])), true, "dues and reserves together read as an association");

  // The failure this rule exists for: a long book may use one association word many times.
  const book = page(`${"x".repeat(MIN_JUDGEABLE_CHARS)} ${"restrictions on replication ".repeat(40)}`);
  assert.equal(readScope([book]).kinds, 1);
  assert.equal(judge(readScope([book])), false, "repetition of one word is still one word");
});

test("every association document in the real corpus passes", async (t) => {
  const files = await pdfsUnder(corpus);
  if (!files.length) {
    t.skip("no fixture corpus");
    return;
  }

  const refused: string[] = [];
  let judgedOnText = 0;
  for (const path of files) {
    const reading = readScope([page(await textOf(path))]);
    if (reading.tooThinToTell) continue; // a scan: the image stage decides, not this gate
    judgedOnText++;
    if (!judge(reading)) refused.push(`${path} (signals=${reading.signals} hits=${reading.hits})`);
  }

  assert.deepEqual(refused, [], "no association document was refused");
  assert.ok(judgedOnText >= 10, `the corpus was actually read (${judgedOnText} documents with text)`);
});

test("no real non-HOA document passes", async (t) => {
  const files = await pdfsUnder(nonHoa);
  if (!files.length) {
    t.skip("no fixture folder of non-HOA files");
    return;
  }

  const allowed: string[] = [];
  for (const path of files) {
    const reading = readScope([page(await textOf(path))]);
    // A scan with no text is indistinguishable from an association scan at this stage, so it is not a
    // failure here: it is the image stage's job, and that is stated rather than hidden.
    if (reading.tooThinToTell) continue;
    if (judge(reading)) allowed.push(`${path} (signals=${reading.signals} hits=${reading.hits})`);
  }

  assert.deepEqual(allowed, [], "no non-HOA document was let through");
});
