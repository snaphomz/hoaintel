# HOAIntel progressive review

Upload one to eight HOA disclosure PDFs. A card appears per document as its quick review
finishes; a packet review and a buyer PDF follow. TypeScript server, React client, no runtime
npm dependencies on the server side.

**This folder is the only working codebase.** Everything else under `HOAintel/` —
`workers-pdf-poc/`, the benchmark notes, the retired and sample trees — is read-only reference.
Read it to check provenance; never edit it from here.

`README.md` is the public version of this file. The build brief is
`../HOAINTEL_STREAMING_DEMO_PROMPT.md`; the benchmark history behind the design is
`../PDF_PROCESSING.md`.

## Run it

```sh
npm ci
python3 -m venv .venv && .venv/bin/python -m pip install -r export/requirements.txt
npm run build            # tsc -> dist/server, vite -> dist/web
node dist/server/index.js    # http://127.0.0.1:8099
npm test                     # both test files: no model calls, no network
npm run typecheck
```

Development: `npm run dev:server` (tsx watch) beside `npm run dev:web` (Vite on 5173, proxying
`/api` to 8099). Needs Node 24 and poppler (`pdfinfo`, `pdftotext`, `pdftoppm`).

`.env` is gitignored and holds live keys. Never print it; `sed -E 's/=.*/=<redacted>/' .env`.

## Pipeline

```
upload ──► pdftotext -layout ──► scope gate ──► OCR (scans) ──► quick pass ──► card
             (no OCR)                                │
                                  └─► packet review (1 call) ──► citation check ──► buyer PDF
```

Documents run **strictly one at a time** (`pump()` in `server/jobs.ts`), so cards land in upload
order. The packet review starts only once every file is `ready` or `error`.

**Only association documents get in.** `server/scope.ts` reads the extracted text before any page is
rendered or any model is called, and refuses a file that carries none of an association's own
vocabulary — a resume, a listing sheet, a pest report. Either one distinctive term (association,
declarant, CC&Rs, bylaws, declaration of restrictions) or two different kinds of shared vocabulary
pass. Occurrences are not counted: a textbook uses "restrictions" three times in 500,000 words.
A refusal is a normal `error` card with the reason, includedInReview false, and costs no model call.
A scan has no text to judge, so one page is transcribed first and judged by the same rule, more
leniently (`judgeTranscription`). Calibrated against the 24-document California corpus (2–7 signals
each) and real non-HOA files (0 each); `server/scope.test.ts` re-checks both when the fixture folders
exist.

**Where the gate deliberately stops:** a scanned file with too little transcribed text to judge — a
signature page, or a page a model transcribed in three lines — is kept, not refused. Refusing a real
disclosure costs a buyer their packet; reading one irrelevant scan costs a cheap call. So a *scanned*
resume can still get through when a single page yields under 200 characters (an image-only file cannot
be refused by its text layer at all, since there is none). Files with a text layer are the common case
and are refused reliably.

**No OCR stage, and do not add one.** Tesseract was tried and rejected: too much CPU. A page
under 200 non-space characters (`MIN_TEXT_CHARS`) is a candidate for image reading, and those
pages go to the vision model inside the same quick call that writes the points.

**The two passes are not a funnel.** The quick pass is for the reader's eyes. The packet review
gets the full extracted text plus the quick output as an orientation digest only. Summaries alone
confirmed 7 of 14 citations against 33 of 34 with real page text.

**A failed quick pass keeps the document.** The text layer is stored before the model is called,
so the packet review still receives it and the card says `includedInReview`.

## Files

| Path | Role |
|---|---|
| `server/index.ts` | routing, SSE, static files, access gate |
| `server/jobs.ts` | queue, job store, packet review, export, retention sweep |
| `server/config.ts` | every env value, read once after `.env`, plus `apiKeys`/`deepKey` |
| `server/extract.ts` | `pdfinfo`, `pdftotext`, `pdftoppm`, `classify` |
| `server/scope.ts` | `readScope`, `judge`, `judgeTranscription` — is this an association document? |
| `server/quick.ts` | the quick pass, `PointScanner`, `normalizePoint` |
| `server/deep.ts` | `runDeep`, `KeyScanner`, `citationStatus`, `verify` |
| `server/snippet.ts` | word boxes, `locateQuote`, `lineRects`, `pageSvg` |
| `server/coverage.ts` | `documentPages`, `pageCoverage`, `packetCoverage`, `formatCoverage` |
| `server/access.ts` | proxy identity + origin policy |
| `server/http.ts` | `postJson` over `node:https`, IPv4 only |
| `server/exporter.ts` | runs `export/buyer_report.py` |
| `server/email.ts` | `.eml` writer; real SMTP only when `SMTP_URL` is set |
| `server/regression.test.ts` | offline unit tests |
| `server/integration.test.ts` | drives the real handler against a stub model and a stub exporter |
| `web/src/` | React client: `useJob.ts` (SSE + upload), `components/` |
| `export/` | the Python exporter (reportlab 4.5.1, pypdf 7.3.0, pydantic 2.14.4) |
| `prompts/` | `quick.md`; rules are copies from `../workers-pdf-poc/prompts/` |
| `scripts/smoke.ts` | acceptance run against a live server |
| `runs/<uuid>/` | per-job input, exports, page cache — gitignored |

## Traps — things that already broke

1. **Never call the model APIs with `fetch`.** undici times out to `api.openai.com` and
   `api.anthropic.com` on this machine while `curl` and `node:https` connect in under a second.
   Everything goes through `server/http.ts` (`https.request`, `family: 4`).
2. **The packet review must pick the key matching its model.** `deepKey()` in `config.ts` chooses
   `apiKey.openai()` or `apiKey.anthropic()`. Getting this wrong produced "Claude HTTP 401".
3. **`gpt-4o-mini` caps completion tokens at 16,384.** The OpenAI branch uses
   `Math.min(config.deepMaxTokens, 16_384)`.
4. **`config.ts` is the only place env is read.** It runs `loadEnv` before building the object,
   so nothing can capture a default too early — that bug caused "Incomplete report (max_tokens)".
   `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` come from there too; the integration test points
   them at a local stub, which is why `server/index.ts` exports `createHandler()` and only binds a
   port when run directly.
5. **SSE frames must be written through backpressure.** `emit()` used to destroy any client with
   `writableNeedDrain`. `deep:ready` is one large frame, so the next `emit` killed the socket and
   the browser never saw the review. Write it; only a 32 MB backlog is dropped.
6. **The viewer uses `<object>`, not `<img>`.** An `<img>` does not paint the generated SVG in
   this browser. The SVG embeds the page PNG as base64.
7. **Highlighting is a scored LCS, not a substring match.** `locateQuote` wants 70% of the quote's
   words in order; apostrophes are stripped on both sides. Short-prefix matching was tried and is
   wrong — do not go back.
8. **A quote from a page read as an image is `image_unconfirmed`, never a failure.** Only
   `nativeText` is checked. `verify()` also returns per-finding counts.
9. **A failed PDF render must not kill the review.** `render()` sets `export.status = "error"`,
   the review stays `ready`, and `/deep/retry` re-renders without another model call.
10. **`runs/` is the only persistence.** A restart loses the job map; `?job=<uuid>` replays a run
    that is still in memory. Files are swept after `HOAINTEL_RETENTION_HOURS`.
11. **The scope gate is not a keyword blocklist, and must not become one.** It asks whether the text
    speaks with an association's vocabulary, and it is deliberately permissive: a thin page, a scan
    that yields no text, or a single governing term is kept, because refusing a real disclosure is
    far worse than reading one irrelevant file. Do not add a "reject if it mentions a phone number"
    style rule, and do not count occurrences instead of kinds — a 942-page textbook scored 3 hits on
    one word and had to stay out.

## Models and providers

`AI_PROVIDER` is `direct` (default) or `freeaiapi`. Direct: `QUICK_MODEL` `gpt-4o-mini`,
`DEEP_MODEL` `claude-haiku-5-5`, `DEEP_MAX_TOKENS=128000`. Gateway: `openai/gpt-6.2-sol` and a
pinned `anthropic/claude-haiku-5.5`.

Measured on three PDFs, 102 pages: first card 13.0 s, all cards 39.3 s, packet review ~243 s,
31 findings, 101/110 quotes matched, 10-page PDF, about $0.30 per run.

## SSE protocol

`job`, `doc`, `doc:point`, `doc:ready`, `doc:error`, `deep`, `deep:section`, `deep:ready`,
`deep:error`, `export`, `done`, `expired`. Sections come from `KeyScanner` tracking top-level JSON
keys as they stream.

## UI rules the user set (do not regress)

- Every point is shown. Flags sort first with the red `RISK` treatment; routine points sit under
  **"These are details you must know about"**.
- Clicking any point puts that point's **whole page** on the right with the passage highlighted.
- Coverage gaps are stated on the card, in the review, and on page 1 of the PDF.

## Deploy

- Dockerfile: multi-stage. Build runs `npm ci` + `npm run build`; runtime keeps only `dist/`,
  `export/`, `prompts/`, poppler and a Python venv at `/opt/exporter`. No `node_modules`.
- `HOST=0.0.0.0` means `HOAINTEL_PROXY_SECRET` (32+ chars) and `HOAINTEL_PUBLIC_ORIGIN` are
  required or the process refuses to start.
- Target: **Cloudflare Containers** (Worker + Durable Object in front, `enableInternet: true`,
  long inactivity timeout). Port 8080 in the image; 8080 is taken on this machine, so use 8090.
- GitHub: `origin` = `snaphomz/hoaintel`, branch `patch-files1`, pushed with `chrissnaphomz-ctrl`.

## Not built on purpose

No health score, no grade, no history, no accounts, no database, no password on the public link.
