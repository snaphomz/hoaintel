# HOAIntel progressive review — localhost demo

Per-document cards while a full review is written in the background, on one machine,
with no cloud services, no database and no auth.

```sh
cp .env.example .env      # then set FREEAIAPI_KEY
node server.mjs
```

Open <http://127.0.0.1:8099>, drop up to eight PDFs, and watch the cards arrive.

## How it works

```
upload ──► pdftotext ──► quick pass (one call per document) ──► card, streaming
                            │
                            └─► deep pass (one call for the packet) ──► PDF + citation check
```

**Extraction is free.** `pdftotext -layout` read all 143 pages of the benchmark packet in
354 ms. There is no OCR stage.

**Vision on demand.** A page is only read by a model when it has no text of its own. On the
benchmark packet that is zero pages — the six near-blank pages are signature pages and are
skipped. A fully scanned document is read from page images by the same quick-pass call that
produces the points, so there is no separate transcription step.

**The two passes are not a funnel.** The quick pass is for the user's eyes. The deep pass
receives the full extracted page text for every document, with the quick-pass output as an
orientation digest only. This project measured what the alternative costs: summaries alone
confirmed 7 of 14 finding citations, against 33 of 34 with real page text
(`../PDF_PROCESSING.md`).

**Vision-read quotes are counted separately.** `verify()` checks quotations against extracted
text. A quote from a page image cannot be checked that way, so it is reported as
`N quote(s) came from pages read as images` and left out of the confirmation ratio rather than
being scored as a failure.

## Files

| Path | What it does |
|---|---|
| `server.mjs` | routing, SSE, the sequential document queue, the in-memory job map |
| `lib/extract.mjs` | `pdfinfo`, `pdftotext`, page images, the text/vision split |
| `lib/quick.mjs` | the per-document prompt, streamed JSON, the point scanner |
| `lib/deep.mjs` | the Claude call, the digest, section tracking, `verify()` |
| `lib/export.mjs` | writes the run directory and calls the existing buyer PDF exporter |
| `lib/email.mjs` | `.eml` writer, plus SMTP if `SMTP_URL` is set |
| `prompts/` | `quick.md`; `hoa-rules.md` and `analysis-instructions.md` copied verbatim from `../workers-pdf-poc/prompts/` |

The demo calls the exporter in `../workers-pdf-poc/`.

## Email

Without `SMTP_URL`, the server writes `runs/<job>/email.eml` — a real MIME message with the PDF
attached — and says plainly that nothing was sent. Downloading always works.

## The PDF

The 10-page buyer report comes from `../workers-pdf-poc/export/buyer_report.py`, unchanged. It
needs `reportlab`, `pypdf` and `pydantic`; the demo looks for `./.venv/bin/python` first, then
`../workers-pdf-poc/.venv/bin/python`, then `python3`:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r ../workers-pdf-poc/export/requirements.txt
```

Set `HOAINTEL_PYTHON` to override. The exporter fails loudly when the report cannot fill exactly
ten pages; the demo surfaces that failure instead of shipping a shorter file.

## What the acceptance run measured

The six-document packet, 143 pages, real API keys, on this machine:

| | |
|---|---|
| first card on screen | **13.5 s** |
| each document, processing time | **7.8 s – 13.4 s** |
| all six cards | ~62 s |
| deep review | **84.6 s**, 20 findings |
| quotations verified | **50/60** on the scripted run, **66/76** on the browser run |
| buyer PDF | **10 pages**, 20 KB |
| end to end | **146.8 s** |

The Cloudflare pipeline this replaces measured 4 min 00 s – 6 min 36 s on the same packet
(`../PDF_PROCESSING.md`), with 91 OCR calls. This run made **zero**.

The unverified quotations are not random. They come from the scanned CC&Rs, whose text layer
renders some glyphs as `r:esidents` and `adver:tisir:g`; the model quotes what it reads and the
checker cannot find that substring in the layer. The count is shown to the user either way.

Reopen a running or finished job with `?job=<id>` — the page replays the server's snapshot.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `AI_PROVIDER` | `freeaiapi` when `FREEAIAPI_KEY` is set, otherwise `direct` | Requests stay with the selected provider |
| `FREEAIAPI_KEY` | — | FreeAIAPI token for both passes |
| `OPENAI_API_KEY` | — | quick pass and page images |
| `ANTHROPIC_API_KEY` | — | deep review |
| `QUICK_MODEL` | `openai/gpt-6.2-sol` on the gateway, `gpt-4o-mini` direct | document cards and page images |
| `DEEP_MODEL` | `claude-sonnet-5-5` | direct-provider override; gateway uses `anthropic/claude-haiku-5.5` |
| `DOC_TIMEOUT_MS` | `45000` | per-document ceiling; the queue moves on |
| `MAX_VISION_PAGES` | `10` | cap on pages read as images for a scan |
| `MIXED_VISION_PAGES` | `0` | blank pages to image-read inside a text document; raise if a packet has scanned inserts |
| `QUICK_MAX_CHARS` | `80000` | per-document text budget for the quick pass |
| `PAGE_DPI` | `140` | page image resolution |
| `HOAINTEL_ENV_FILE` | `.env` | env file path |
| `HOAINTEL_RUNS_DIR` | `runs/` | directory for uploads, extracted text, and generated reports |
| `PORT` / `HOST` | `8099` / `127.0.0.1` | bind address |

The FreeAIapikey.com route uses GPT-6.2 Sol for document cards and Claude Haiku 5.5 for the final review. Set the key for `api.freeaiapikey.com` as `FREEAIAPI_KEY`. Use `AI_PROVIDER=direct` with first-party keys to compare against the earlier run. [Gateway setup](https://www.freeaiapikey.com/docs)

## Acceptance

```sh
PDF_CORPUS_DIR=/path/to/the/six/pdfs node scripts/smoke.mjs
PDF_CORPUS_DIR=/path/to/the/six/pdfs node scripts/smoke.mjs --bad-key
```

`--bad-key` fails the OpenAI calls on purpose and checks the run still finishes honestly:
six failed rows, a reported deep-review error, no crash.

## What this demo is not

No health score, no grade, no history, no accounts, no database, no deployment. A restart loses
the job list; the files stay under `runs/`.
