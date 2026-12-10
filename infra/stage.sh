#!/usr/bin/env bash
# Assemble the code asset for the three Node Lambdas: compiled server, runtime dependencies only,
# and a package.json that keeps the output ESM.
#
# A separate folder rather than `Code.fromAsset("..")` because that would put aws-cdk-lib, vite and
# the React toolchain into a 200 MB zip that Lambda has no use for.
set -euo pipefail
cd "$(dirname "$0")/.."

out=infra/build/fn
rm -rf "$out"
mkdir -p "$out/dist"

npm run build:server
cp -r dist/server "$out/dist/server"
# Tests compile alongside the server; they are not part of a deployment.
rm -f "$out"/dist/server/*.test.js "$out"/dist/server/*.test.js.map

cp package.json package-lock.json "$out/"
# Production dependencies only, from the lockfile, so the asset cannot drift from the repo.
npm ci --omit=dev --prefix "$out" --silent

for handler in controller-handler sweeper failure-handler; do
  test -f "$out/dist/server/$handler.js" || { echo "missing dist/server/$handler.js" >&2; exit 1; }
done

echo "staged $(du -sh "$out" | cut -f1) in $out"
