import assert from "node:assert/strict";
import { chromium } from "playwright";
import { dense, pdf, reserve } from "./smoke-pdf.js";

const origin = process.env.HOAINTEL_PUBLIC_ORIGIN;
const api = process.env.HOAINTEL_API_URL?.replace(/\/$/, "");
assert.ok(origin && /^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin));
assert.ok(api && /^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/.test(api));
const live = process.env.HOAINTEL_LIVE_LLM === "true";
const health = await fetch(`${api}/health`, { signal: AbortSignal.timeout(15_000) });
assert.ok(health.ok);
assert.equal((await health.json() as { ok: boolean }).ok, true);

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ acceptDownloads: true });
  const isSeal = (url: URL) => url.origin === api && url.pathname.endsWith("/seal");
  if (!live) await page.route(isSeal, (route) => route.abort());
  const home = await page.goto(origin, { waitUntil: "domcontentloaded" });
  assert.ok(home?.ok(), "Render frontend is unavailable");
  const create = page.waitForResponse((response) => response.url() === `${api}/api/uploads` &&
    response.request().method() === "POST");
  const upload = page.waitForResponse((response) => new URL(response.url()).hostname.endsWith(".amazonaws.com") &&
    response.request().method() === "POST" && !response.url().startsWith(api));
  await page.locator('input[type="file"]').setInputFiles({
    name: "synthetic-disclosure.pdf", mimeType: "application/pdf", buffer: pdf([{ text: dense }, { text: reserve }]),
  });
  const created = await create;
  assert.equal(created.status(), 201);
  const { jobId, jobAccess } = await created.json() as { jobId: string; jobAccess: string };
  assert.match(jobAccess, /^[A-Za-z0-9_-]{43}$/);
  assert.ok((await upload).ok(), "Direct S3 upload failed");
  const status = `${api}/api/jobs/${jobId}/status`;
  assert.equal((await fetch(status)).status, 401);
  const authorized = await fetch(status, {
    headers: { "x-job-access": jobAccess, origin },
  });
  assert.ok(authorized.ok);
  assert.equal(authorized.headers.get("access-control-allow-origin"), origin);
  if (!live) {
    assert.equal((await authorized.json() as { status: string }).status, "uploading");
    console.log("Render, API Gateway CORS, job isolation and direct S3 upload passed.");
  } else {
    const download = page.getByRole("button", { name: "Download the report" });
    await download.waitFor({ timeout: 15 * 60_000 });
    const png = page.waitForResponse((response) =>
      response.url().includes("/pages/") && response.url().includes(".png"));
    await page.locator(".card summary").first().click();
    assert.equal((await png).status(), 200);
    await page.waitForFunction(`Boolean(document.querySelector("object")?.contentDocument?.querySelector('rect[fill-opacity]'))`);
    const file = page.waitForEvent("download");
    await download.click();
    assert.equal(await (await file).failure(), null);
    console.log("Live review, highlighted evidence and report download passed.");
  }
} finally {
  await browser.close();
}
