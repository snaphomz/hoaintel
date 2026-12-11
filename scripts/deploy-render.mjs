import { setTimeout as delay } from "node:timers/promises";

const { HOAINTEL_API_URL, RENDER_SERVICE_ID, RENDER_API_KEY, GITHUB_SHA } = process.env;
if (!HOAINTEL_API_URL || !RENDER_API_KEY || !/^srv-[a-z0-9]+$/.test(RENDER_SERVICE_ID ?? "") ||
    !/^[a-f0-9]{40}$/.test(GITHUB_SHA ?? "")) {
  throw new Error("Missing or invalid Render deployment settings.");
}

async function render(path, method = "GET", body) {
  const response = await fetch(`https://api.render.com/v1/services/${RENDER_SERVICE_ID}${path}`, {
    method,
    headers: { authorization: `Bearer ${RENDER_API_KEY}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Render ${method} ${path} returned ${response.status}`);
  return response.json();
}

await render("/env-vars/VITE_API_BASE_URL", "PUT", { value: HOAINTEL_API_URL });
const { id } = await render("/deploys", "POST", { commitId: GITHUB_SHA });
if (!id) throw new Error("Render did not return a deployment ID.");
const pending = new Set(["created", "queued", "build_in_progress", "update_in_progress", "pre_deploy_in_progress"]);
for (let attempt = 0; attempt < 80; attempt++) {
  const { status } = await render(`/deploys/${id}`);
  if (status === "live") {
    console.log("Render deployment is live.");
    process.exit(0);
  }
  if (!pending.has(status)) throw new Error(`Render deployment ended with status ${status}`);
  await delay(10_000);
}
throw new Error("Timed out waiting for Render deployment.");
