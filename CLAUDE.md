# HOAIntel progressive review demo

One Node process, no framework, **no npm dependencies**, no database, no auth. Upload up to eight
HOA disclosure PDFs; per-document cards stream in point by point; one deep call then writes a
10-page buyer PDF with every quotation checked against the source page.

**This folder is the only working codebase.** Everything else under `HOAintel/` —
`workers-pdf-poc/`, the benchmark notes, the retired and sample trees — is read-only reference.
Read it to check provenance; never edit it from here.

The build brief is `../HOAINTEL_STREAMING_DEMO_PROMPT.md`. The benchmark history that justifies the
design is `../PDF_PROCESSING.md`. `README.md` is the public-facing version of this file, but parts of
it predate the current setup: it tells you to start with `FREEAIAPI_KEY`, and it points the exporter
at `../workers-pdf-poc/` though it now ships in `export/` here. This file is the accurate one.

## Run it

```sh
node server.mjs                 # reads ./.env, serves http://127.0.0.1:8099
node server.mjs 8123            # positional port overrides the default
HOST=0.0.0.0 PORT=8090 node server.mjs   # for a container or a tunnel
node scripts/smoke.mjs          # acceptance run against a live server
```

Needs `pdfinfo`, `pdftotext`, `pdftoppm` (poppler-utils), Node 24, and a Python venv for the
exporter (`.venv/bin/python`, or `HOAINTEL_PYTHON`, or the Docker venv at `/opt/exporter`).

`.env` is gitignored and holds live keys. Never print it; `sed -E 's/=.*/=<redacted>/' .env` is the
safe way to look at it.

## Pipeline

```
upload ──► pdftotext -layout ──► quick pass (1 call per document, streamed) ──► card
             (free, no OCR)        │
                                   └─► deep pass (1 call for the whole packet) ──► verify ──► 10-page PDF
```

Documents are processed **strictly one at a time** (`pump()` in `server.mjs`) so each card lands in
upload order. The deep pass starts only when every file is `ready` or `error`.

**Extraction is text-first, vision on demand.** A page with fewer than 200 non-space characters
(`MIN_TEXT_CHARS`) has no usable text layer. A document with no text at all is read from page images
by the same quick-pass call; a text document just skips its blank pages (`MIXED_VISION_PAGES`, default
0). There is no OCR stage and there must not be one.

**The two passes are not a funnel.** The quick pass is for the user's eyes. The deep pass receives
the full extracted page text for every document plus the quick output as an *orientation digest*
only (`digest()` in `lib/deep.mjs`). Feeding summaries instead of page text dropped citation
confirmation from 33/34 to 7/14 on the benchmark packet.

## Files

| Path | Role |
|---|---|
| `server.mjs` | routing, SSE, the sequential queue, the in-memory `jobs` Map, provider/model selection |
| `lib/extract.mjs` | `pdfinfo`, `pdftotext`, `pdftoppm`, the text/vision split |
| `lib/quick.mjs` | quick prompt, streamed JSON, `PointScanner`, `normalizePoint` |
| `lib/deep.mjs` | deep call (OpenAI *and* Anthropic branches), `KeyScanner`, `verify()` |
| `lib/snippet.mjs` | word boxes (`pdftotext -bbox`), `locateQuote`, `lineRects`, `pageSvg` |
| `lib/export.mjs` | writes the run directory, shells out to `export/buyer_report.py` |
| `lib/http.mjs` | `postJson` over `node:https`, IPv4 only |
| `lib/email.mjs` | `.eml` writer; real SMTP only when `SMTP_URL` is set |
| `lib/util.mjs` | `loadEnv`, `mapBounded`, `truncateMiddle`, `sseFrame`, `safeName` |
| `public/` | `index.html`, `app.js`, `style.css` — no build step |
| `prompts/` | `quick.md`; `hoa-rules.md` + `analysis-instructions.md` are **byte-identical copies** of `../workers-pdf-poc/prompts/` — diff before editing |
| `export/` | bundled copy of `../workers-pdf-poc/export/` (reportlab 4.5.1, pypdf 7.3.0, pydantic 2.14.4) |
| `scripts/smoke.mjs` | 15-check acceptance run + `--bad-key` failure-mode run |
| `runs/<uuid>/` | per-job `input/`, `export/`, `pages/`, `snippets/`, `report.pdf` — gitignored |

## Traps — things that already broke

1. **Do not use `fetch` to call the model APIs.** undici timed out to `api.openai.com` and
   `api.anthropic.com` on this machine while `curl` and `node:https` connected in under a second.
   All outbound calls go through `lib/http.mjs` (`https.request`, `family: 4`). Keep it that way.
2. **The deep pass must pick the key that matches its model.** `server.mjs` computes
   `deepIsOpenAI = deepModel.startsWith("gpt-") || deepModel.startsWith("openai/")` and passes
   `apiKey.openai()` or `apiKey.anthropic()`. Getting this wrong produced "Claude HTTP 401" for days.
3. **`gpt-4o-mini` caps completion tokens at 16,384.** The OpenAI branch in `runDeep` uses
   `Math.min(maxTokens(), 16_384)`. Raising `DEEP_MAX_TOKENS` past that breaks OpenAI deep runs; it
   is only meaningful for Anthropic models.
4. **Env is loaded *after* the ESM imports run.** `await loadEnv()` sits at `server.mjs` line 32, but
   module-level constants are evaluated first. `deep.mjs` reads its limits lazily (`maxChars()`,
   `maxTokens()`) on purpose — that is what fixes "Incomplete report (max_tokens)". Still eager and
   therefore **ignored when set only in `.env`**: `QUICK_MAX_CHARS` (`lib/quick.mjs:13`),
   `PAGE_DPI` (`lib/extract.mjs:12`), `PAGE_VIEW_DPI` (`lib/snippet.mjs:13`). Set those in the real
   process environment (Docker `ENV`, Render env, `QUICK_MAX_CHARS=… node server.mjs`) or fix the
   reads to be lazy like `deep.mjs`.
5. **The viewer uses `<object>`, not `<img>`.** An `<img>` does not paint the generated SVG in this
   browser. The SVG embeds the page PNG as base64 so page and highlight travel in one response.
6. **Highlighting is a scored LCS, not a substring match.** `locateQuote` requires 70% of the quote's
   words in order; apostrophes are stripped on both sides (`homeowner's` == `homeowner’s`) so
   typographic-quote pages still land. Short-prefix matching was tried and is wrong — do not go back.
7. **Vision-read quotes cannot be verified.** `verify()` checks native-text pages only and returns
   them separately as `visionItems`. Never fold them into the confirmed ratio; the UI reports them
   as a separate sentence.
8. **A PDF that fails to render must not kill the review.** `render()` catches and emits
   `deep:error` with `partial: true`; the report stays `ready`. The client distinguishes the two with
   `payloadStatus()`.
9. **`runs/` is the only persistence.** Restarting the server loses the `jobs` Map; reopen a job with
   `?job=<uuid>` and the SSE snapshot replays it.
10. **File names are cited, so only disk copies are sanitised.** `file.name` stays exactly as the
    buyer sent it; `safeName()` applies to the path under `runs/<job>/input/` only.

## Models and providers

`AI_PROVIDER` is `direct` or `freeaiapi` (default: `freeaiapi` when `FREEAIAPI_KEY` is set,
otherwise `direct`). The gateway is not currently in use.

| | `direct` (current) | `freeaiapi` |
|---|---|---|
| quick pass | `QUICK_MODEL`, default `gpt-4o-mini` | `openai/gpt-6.2-sol` |
| deep pass | `DEEP_MODEL`, default `claude-sonnet-5-5` | pinned `anthropic/claude-haiku-5.5` |

Current `.env`: `AI_PROVIDER=direct`, `QUICK_MODEL=gpt-4o-mini`, `DEEP_MODEL=claude-haiku-5-5`,
`DEEP_MAX_TOKENS=128000`. Deep pass cost ≈ $0.27 of a ≈ $0.30 run on a 120-page packet (50%
scanned); the quick pass is ≈ $0.04. Deep output tokens dominate.

## SSE protocol

`job`, `doc`, `doc:point`, `doc:ready`, `doc:error`, `deep`, `deep:section`, `deep:ready`,
`deep:error`, `done`. Sections come from `KeyScanner`, which tracks top-level JSON keys as they
stream — it is the only progress signal that is not invented. Client is `public/app.js`; state lives
in one `state` object and `render()` re-renders wholesale.

## UI rules the user set (do not regress)

- Every point is shown. Flags sort first and get the red `RISK` treatment; routine points sit under
  the divider **"These are details you must know about"**.
- Clicking any point puts that point's **whole page** on the right with the passage highlighted.
- No "page skipped / no text layer" notes in the UI — `coverage.note` is deliberately kept empty.

## Measured

Three PDFs, 102 pages, gpt-4o-mini + claude-haiku-5-5, zero vision pages: deep review 253.9 s, 34
findings, 99/109 quotes verified, 10-page PDF. Six-PDF 143-page benchmark on the Cloudflare
predecessor took 4–6.5 min and 91 OCR calls; this pipeline made zero.

## Deploy

- Dockerfile: `node:24-bookworm-slim` + poppler + a venv at `/opt/exporter`; `HOST=0.0.0.0`,
  `PORT=8080`, `HEALTHCHECK` on `/health`. On this machine port 8080 is already taken, so run it as
  `-p 8090:8080`.
- GitHub: `origin` = `snaphomz/hoaintel`, branch `main`, pushed with the `chrissnaphomz-ctrl` gh
  account (the `chrisfonseca8` account gets 403). Two commits: `6eb34a4`, `733afe9`.
- Render: Web Service, Runtime **Docker**, Root Directory empty, env `OPENAI_API_KEY` +
  `ANTHROPIC_API_KEY` (+ `DEEP_MAX_TOKENS=128000`, or the code default of 25 000 truncates the
  report). Not yet confirmed live.
- ngrok is installed at `~/.local/bin/ngrok` but has **no authtoken** set.

## Not built on purpose

No health score, no grade, no history, no accounts, no database, no password on the public link
(user's choice), no persistence beyond `runs/`.
