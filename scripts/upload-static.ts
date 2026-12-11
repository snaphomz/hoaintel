// Publish the built client.
//
// The controller is the only origin in v1: it serves `/api/*` itself and everything else out of
// `_static/` in the bucket. Nothing renders the SPA at request time, so this is a deploy step, not a
// runtime path — run it after `npm run build:web` and before the smoke test.
//
//   S3_BUCKET=hoaintel npx tsx scripts/upload-static.ts
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { ROOT } from "../server/config.js";
import { contentType } from "../server/controller-handler.js";
import { S3Store } from "../server/store.js";

const source = join(ROOT, "dist", "web");

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    // A `__` name is a local fixture someone dropped in `dist/web` to drive the browser, never a build
    // product: it must not become a public URL.
    if (entry.name.startsWith("__") || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

const store = new S3Store();
let count = 0;
let bytes = 0;

for await (const path of walk(source)) {
  // Keys are POSIX; a Windows build would otherwise publish `assets\index.js`.
  const key = `_static/${relative(source, path).split(sep).join("/")}`;
  const body = await readFile(path);
  await store.putBytes(key, body, contentType(key));
  count++;
  bytes += body.length;
}

if (!count) {
  console.error(`nothing to publish: ${source} is empty (run npm run build:web first)`);
  process.exit(1);
}
console.log(`published ${count} assets, ${(bytes / 1024).toFixed(1)} KiB, to _static/`);
