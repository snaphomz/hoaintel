# HOAIntel progressive review

Upload one to eight HOA disclosure PDFs. A card appears for each document as its
quick review finishes, and the packet review follows once every document has been
read. The result is a buyer PDF alongside the review in the browser.

## Run locally

Node 24, Poppler (`pdfinfo`, `pdftotext`, `pdftoppm`), Python 3 with the pinned
exporter dependencies, and the API keys in `.env`.

```sh
cp .env.example .env          # then set OPENAI_API_KEY and ANTHROPIC_API_KEY
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r export/requirements.txt
npm run build                 # dist/server (TypeScript) and dist/web (Vite)
node dist/server/index.js     # http://127.0.0.1:8099
```

For development, `npm run dev:server` (tsx watch) and `npm run dev:web` (Vite on
5173, proxying `/api` to 8099) run side by side.

## How it works

```
upload ──► pdftotext -layout ──► quick pass (one call per document) ──► card
             (no OCR)              │
                                   └─► packet review (one call) ──► citation check ──► PDF
```

**Extraction is text first.** `pdftotext -layout` is free and fast. A page with
fewer than 200 non-space characters is a candidate for image reading, and pages
that need it go to the vision model inside the same quick-pass call that writes
the points. There is no OCR stage: it was measured to cost more CPU than it saved.

**The two passes are not a funnel.** The quick pass is for the reader's eyes. The
packet review receives the full extracted text of every document, with the
quick-pass output as an orientation digest only. On the benchmark packet,
summaries alone confirmed 7 of 14 citations against 33 of 34 with real page text.

**A failed quick pass does not lose the document.** The text layer is stored
before the model is called, so a document whose quick review fails is still
included in the packet review, and the card says so.

**Quotations are checked against the page they cite.** A quote that matches the
PDF's own text is `matched`. A quote from a page read as an image cannot be
checked that way and is reported as unconfirmed rather than counted as a failure.
Each finding carries its own count.

**Coverage is stated, not implied.** Excluded files, unread pages and pages with
only sparse text are named in the UI, given to the packet review as context, and
printed on the first page of the buyer PDF.

## Files

| Path | Role |
|---|---|
| `server/index.ts` | routing, SSE, static files |
| `server/jobs.ts` | the queue, the job store, the review, export, retention |
| `server/config.ts` | every environment value, read once after `.env` |
| `server/extract.ts` | `pdfinfo`, `pdftotext`, `pdftoppm`, the text/image split |
| `server/quick.ts` | the quick pass and its streamed point scanner |
| `server/deep.ts` | the packet review, section tracking, citation checks |
| `server/snippet.ts` | word boxes, the quote locator, the page SVG |
| `server/coverage.ts` | per-page routes and packet coverage |
| `server/access.ts` | the proxy identity and origin policy |
| `server/exporter.ts` | runs `export/buyer_report.py` |
| `web/` | the React client |
| `export/` | the Python buyer-PDF exporter, pinned |
| `prompts/` | the quick prompt and the analysis rules |
| `runs/<uuid>/` | per-job input, exports and page cache — never committed |

The server has no runtime npm dependencies. The client is bundled to static files
by Vite, so the container needs neither `node_modules` nor a bundler.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `AI_PROVIDER` | `direct` | `direct` or `freeaiapi` |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | — | quick pass / packet review |
| `QUICK_MODEL` | `gpt-4o-mini` | document cards and page images |
| `DEEP_MODEL` | `claude-sonnet-5-5` | packet review |
| `DEEP_MAX_TOKENS` | `25000` | raise it, or a full report truncates |
| `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` | the provider's own | point at a proxy or a stub |
| `DOC_TIMEOUT_MS` | `45000` | per-document ceiling, extraction included |
| `MAX_PAGES_PER_FILE` | `400` | rejected above this |
| `MAX_VISION_PAGES` | `10` | page images for a document with no text at all |
| `MIXED_VISION_PAGES` | `0` | page images inside a mostly-text document |
| `MAX_ACTIVE_JOBS` | `3` | concurrent jobs |
| `HOAINTEL_RETENTION_HOURS` | `24` | how long a finished run is kept |
| `HOAINTEL_PROXY_SECRET` | — | required when `HOST` is not loopback |
| `HOAINTEL_PUBLIC_ORIGIN` | — | required with the secret |
| `HOAINTEL_RUNS_DIR` | `runs/` | where runs are written |
| `HOAINTEL_PYTHON` | `.venv/bin/python` | exporter interpreter |

## Shared deployment

For a **temporary standalone demo**, point a Render Docker Web Service at
`main`. The Dockerfile enables demo mode on Render Web Services and uses the
service's default HTTPS URL. Set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` in
the service's server-side environment, and use `/health` as the health check.
Use one instance so jobs and browser sessions stay on the same machine.

The demo uses signed browser cookies to isolate reviews. Each instance accepts
four review starts per UTC hour and runs at most two jobs concurrently. Email
delivery is disabled in this mode. Jobs, cookies, and quota state reset when
the server restarts. Visitors who can open the demo URL can start a review and
use the configured provider quota.

### Authenticated proxy

With demo mode off, the app refuses to bind a non-loopback address unless `HOAINTEL_PROXY_SECRET` (32
characters or more) and `HOAINTEL_PUBLIC_ORIGIN` are set. In that mode every
request must arrive through a proxy that replaces `X-HOAIntel-Proxy-Secret` with
the configured secret and `X-HOAIntel-User` with a verified identity. Jobs belong
to the identity that created them; anyone else gets 404. `/health` is exempt so a
platform health check can reach it.

An existing proxy secret takes precedence over demo mode. Set
`HOAINTEL_DEMO_MODE=0` to opt out of the Render demo default.

Cloudflare Containers runs this image as-is, behind a Worker and a Durable Object.
The Worker is the only ingress, which is where the identity comes from, and it
needs `enableInternet: true` so the container can reach the model APIs. Set a long
inactivity timeout: a container that sleeps comes back with a fresh disk, so
`runs/` and the in-memory job list are gone.

```sh
docker build -t hoaintel .
docker run -p 8090:8080 \
  -e HOAINTEL_PROXY_SECRET=... -e HOAINTEL_PUBLIC_ORIGIN=https://review.example.com \
  -e OPENAI_API_KEY=... -e ANTHROPIC_API_KEY=... hoaintel
```

## Verify

```sh
npm run typecheck
npm test
PDF_CORPUS_DIR=/path/to/the/pdfs npm run smoke
PDF_CORPUS_DIR=/path/to/the/pdfs npm run smoke -- --bad-key
```

`npm test` runs two files and never touches the network:
`server/regression.test.ts` covers the coverage model, the citation checks, the
quote locator, the streaming scanners and the access policy;
`server/integration.test.ts` drives the real request handler against a stub model
and a stub exporter — ownership, partial coverage, event replay, and an export
retry that must not call a model. The smoke run uses real credentials and the
real exporter.

## What this is not

No health score, no grade, no accounts, no database. A restart discards the job
list; finished runs are swept after the retention period. It reads documents and
cannot inspect the property, and it is not legal advice.
