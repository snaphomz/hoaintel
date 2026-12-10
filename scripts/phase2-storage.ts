// Phase 2 check: the job-state rules against a real object store, not the in-memory double.
//
//   AWS_ENDPOINT_URL=http://localhost:4566 S3_BUCKET=hoaintel-phase0 \
//   AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test npx tsx scripts/phase2-storage.ts
//
// It proves the two things phase 2 exists for: a conditional write is refused by the store rather
// than by us, and a finished card survives a "restart" — a new store, a new process — so the run
// resumes without repeating work that was already paid for.
import { CreateBucketCommand, HeadBucketCommand } from "@aws-sdk/client-s3";

import {
  acquireLease,
  createState,
  readState,
  shouldProcess,
  updateState,
  writeCard,
} from "../server/job-state.js";
import { Conflict, S3Store, s3Client } from "../server/store.js";

const bucket = process.env.S3_BUCKET ?? "hoaintel-phase0";
let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`PASS  ${name.padEnd(58)} ${detail}`);
    pass++;
  } else {
    console.log(`FAIL  ${name.padEnd(58)} ${detail}`);
    fail++;
  }
}

const client = s3Client();
try {
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
} catch {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  console.log(`created bucket ${bucket}`);
}

const jobId = `phase2-${Date.now().toString(36)}`;
const userId = "u_phase2";
const store = new S3Store(bucket);

const created = await createState(store, jobId, userId);
check("the job is created", created.status === "uploading", created.status);

const duplicate = await createState(store, jobId, userId).then(
  () => "no error",
  (error) => (error instanceof Conflict ? "Conflict" : String(error)),
);
check("a duplicate create is refused by S3", duplicate === "Conflict", duplicate);

const stale = await readState(store, userId, jobId);
await updateState(store, userId, jobId, (state) => ({ ...state, status: "queued" }));
const refused = await store
  .put(`jobs/u_phase2/${jobId}/status.json`, { ...stale!.state, status: "failed" }, { ifMatch: stale!.etag })
  .then(() => "wrote anyway", (error) => (error instanceof Conflict ? "Conflict" : String(error)));
check("a stale If-Match is refused", refused === "Conflict", refused);

const after = await readState(store, userId, jobId);
check("the refused write did not land", after?.state.status === "queued", String(after?.state.status));

const first = await acquireLease(store, userId, jobId);
check("the first writer takes the lease", first !== null);
const second = await acquireLease(store, userId, jobId);
check("a second writer is refused while the lease is live", second === null);

await writeCard(store, userId, jobId, { index: 0, status: "ready", payload: { points: [] } });
await writeCard(store, userId, jobId, { index: 1, status: "error", payload: { message: "429" } });

// A new store and a new read: this is what a restarted process sees.
const resumed = new S3Store(bucket);
check("a finished card is skipped after a restart", (await shouldProcess(resumed, userId, jobId, 0)) === false);
check("a failed card is retried after a restart", (await shouldProcess(resumed, userId, jobId, 1)) === true);
check("an unstarted document is processed", (await shouldProcess(resumed, userId, jobId, 2)) === true);

await first?.release();
check("release clears the lease", (await readState(resumed, userId, jobId))?.state.leaseId === undefined);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
