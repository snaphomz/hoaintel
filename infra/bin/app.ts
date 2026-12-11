// The app. One stack, and every value in it comes from the environment so the same code synthesises
// a local Floci deployment and a real one.
//
//   HOAINTEL_FUNCTION_ENDPOINT  an emulator's address. Its presence *is* the "local" profile.
//   HOAINTEL_TEST_MODEL_BASE    a stub model. Refused without the emulator endpoint.
//   HOAINTEL_KEY_PREFIX         where the model keys live in SSM. Defaults per profile.
//   HOAINTEL_SSM_KEYS=off       deploy without model keys at all
//   MAX_ACTIVE_JOBS=2           the local cap; production is 5
//   HOAINTEL_RETENTION_HOURS    how long a job's artifacts survive
//
// The isolation rule this file enforces: **a stub model can only exist alongside an emulator.** A
// production deployment has no `HOAINTEL_FUNCTION_ENDPOINT`, so a stray `HOAINTEL_TEST_MODEL_BASE` in
// a shell cannot silently point real traffic at a stub — it stops the synth instead. For the same
// reason the local profile reads its keys from a different SSM prefix, so a placeholder key can never
// be sitting where a real one is expected.
import { App, Tags } from "aws-cdk-lib";

import { HoaintelStack } from "../lib/hoaintel-stack.js";

const app = new App();

const endpoint = process.env.HOAINTEL_FUNCTION_ENDPOINT;
const modelBase = process.env.HOAINTEL_TEST_MODEL_BASE;
const local = Boolean(endpoint);

if (modelBase && !local) {
  throw new Error(
    "HOAINTEL_TEST_MODEL_BASE is set but HOAINTEL_FUNCTION_ENDPOINT is not. A stub model is only " +
      "allowed on the local profile: unset the stub base, or add the emulator endpoint.",
  );
}
if (local && !/^https?:\/\/(localhost|127\.0\.0\.1|172\.(1[6-9]|2\d|3[01])\.|10\.)/.test(endpoint as string)) {
  throw new Error("HOAINTEL_FUNCTION_ENDPOINT must be a loopback or private address; that is what makes it the local profile.");
}

/**
 * The page's own origin, for the bucket's CORS rule: the browser uploads straight to S3, so the bucket
 * must admit a cross-origin POST from exactly this origin. Production has to state it — `*` would let
 * any site on the internet use a presigned POST that leaks — and the local profile may default to `*`
 * because its bucket is an emulator on this machine.
 */
const origin = process.env.HOAINTEL_PUBLIC_ORIGIN;
const demo = process.env.HOAINTEL_DEMO_MODE === "1";
if (!local && !origin) {
  throw new Error(
    "HOAINTEL_PUBLIC_ORIGIN is required in production: it is the only origin the bucket admits uploads from.",
  );
}
if (demo && (!origin || !/^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin))) {
  throw new Error("Demo deployments require an exact HTTPS onrender.com origin");
}

/** `/hoaintel/` in production, `/hoaintel/local/` locally. A placeholder can then never be the real key. */
const keyPrefix = process.env.HOAINTEL_KEY_PREFIX ?? (local ? "/hoaintel/local/" : "/hoaintel/");
const withKeys = process.env.HOAINTEL_SSM_KEYS !== "off";

const stack = new HoaintelStack(app, process.env.STACK_NAME ?? "Hoaintel", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
  },
  retentionHours: Number(process.env.HOAINTEL_RETENTION_HOURS ?? 24),
  demo,
  // Must never exceed the worker's reserved concurrency; §7.6 explains why a higher value would pass
  // the controller's check and then throttle silently for six hours.
  maxActiveJobs: Math.min(Number(process.env.MAX_ACTIVE_JOBS ?? (demo ? 2 : 5)), demo ? 2 : 5),
  ...(withKeys
    ? { keys: { anthropic: `${keyPrefix}anthropic-key`, openai: `${keyPrefix}openai-key` } }
    : {}),
  ...(modelBase ? { modelBase } : {}),
  // Floci, locally. Unset against real AWS, where the SDK resolves its own endpoint.
  ...(endpoint ? { endpoint } : {}),
  ...(origin ? { publicOrigin: origin } : {}),
  // An image the pipeline pushed. Locally that is Floci's registry, which is only reachable by a
  // localhost name, so the full URI wins over repository + tag.
  ...(process.env.HOAINTEL_IMAGE_URI || process.env.HOAINTEL_IMAGE_TAG
    ? {
        image: {
          repositoryName: process.env.HOAINTEL_IMAGE_REPOSITORY ?? "hoaintel-worker",
          tag: process.env.HOAINTEL_IMAGE_TAG ?? "latest",
          ...(process.env.HOAINTEL_IMAGE_URI ? { uri: process.env.HOAINTEL_IMAGE_URI } : {}),
        },
      }
    : {}),
});

// On the resource itself, so "is this the stub stack?" is answerable from the console, not from
// someone's shell history.
Tags.of(stack).add("hoaintel:profile", local ? "local" : "production");
Tags.of(stack).add("hoaintel:model", modelBase ? "stub" : withKeys ? "provider" : "none");
if (local) Tags.of(stack).add("hoaintel:endpoint", endpoint as string);

app.synth();
