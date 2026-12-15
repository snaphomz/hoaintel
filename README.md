# HOAIntel MVP

Upload up to eight HOA disclosure PDFs. HOAIntel shows findings for each document,
then produces a packet review, highlighted evidence, and a downloadable buyer
report.

Only homeowners association documents are accepted. A PDF that carries none of an
association's wording — a resume, a listing sheet, a home or pest inspection — is
refused with a reason on its card, before any model is called and at no cost. A
scanned packet is read from its page images as before; when a scan yields too little
text on its first page to judge, it is kept rather than risk losing a real disclosure.

Use this guide to run the `deployment_making` branch on your machine. For the
hosted Render and AWS setup, see the [deployment runbook](DEPLOYMENT.md).

## Run locally with Floci

This setup runs the React site, the controller and worker code in a local Node
process, and S3 through the [Floci AWS emulator](https://floci.io/floci/getting-started/installation/).
The default smoke test uses mock model responses and needs no AWS account,
Render account, or model API keys.

### 1. Install prerequisites

Install Git, Node.js 24 with npm, Docker, Python 3.11 or newer with `venv`,
and Poppler (`pdfinfo`, `pdftotext`, and `pdftoppm`).

- Ubuntu/Debian: `sudo apt-get install poppler-utils python3-venv`
- macOS with Homebrew: `brew install poppler python`

Use Bash on macOS or Linux, or Bash in WSL with Docker integration on Windows.
For a fresh checkout:

```bash
git clone --branch deployment_making https://github.com/snaphomz/hoaintel.git
cd hoaintel
```

From the repository root, install the app dependencies:

```bash
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r export/requirements.txt
```

For the **automated browser smoke test**, also install Chromium:

```bash
npx playwright install chromium
```

On Linux, use `npx playwright install --with-deps chromium` if Chromium's system
libraries are missing. The manual browser preview uses your existing browser.

### 2. Start Floci

Start Docker, then run the same Floci image used by
[CI](.github/workflows/validate.yml). The port is bound to your machine's
loopback interface.

```bash
docker run --rm -d --name hoaintel-floci \
  -p 127.0.0.1:4566:4566 \
  floci/floci@sha256:8e4febf54c41f18b68d7970e81143fea68ed5f50c54688fae0f23a122587a7b5
docker logs hoaintel-floci
```

If Floci is already running locally on port `4566`, reuse it. The test harness
creates its own bucket using dummy AWS credentials. For this setup, Floci only
needs to emulate S3, so the container does not require the Docker socket.

### 3. Test it or open it in a browser

**Automated check.** Run:

```bash
AWS_ENDPOINT_URL=http://127.0.0.1:4566 npm run smoke:mock
```

The test opens Chromium, uploads synthetic PDFs directly to Floci, seals the
job, and checks progress polling, job isolation, highlighted evidence, and the
report download. The PDFs are processed by real Poppler and the real Python
exporter. The LLM responses are fixtures.

**Manual check.** Instead of the automated check, run:

```bash
HOAINTEL_SMOKE_SERVE=1 \
AWS_ENDPOINT_URL=http://127.0.0.1:4566 \
npm run smoke:mock
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173) and upload a test PDF.
The local API listens on `127.0.0.1:8097`. The preview stays running until
you press Ctrl+C. The findings are sample data in this mode, so they may not
match your test PDF. In particular, a sample citation may name a page your
PDF doesn't contain.

Run only one of these modes at a time. If you see `EADDRINUSE` on `4173` or
`8097`, stop the existing HOAIntel preview before restarting. If uploads fail,
make sure Floci is running and use `127.0.0.1` in the browser URL as shown.
When finished, run `docker stop hoaintel-floci` if you started that container.

### Optional: try real model providers locally

Copy `.env.example` to `.env` if you don't already have one. Set
`OPENAI_API_KEY` and `ANTHROPIC_API_KEY` there, then start the preview with
both flags:

```bash
HOAINTEL_SMOKE_SERVE=1 \
HOAINTEL_LIVE_LLM=true \
AWS_ENDPOINT_URL=http://127.0.0.1:4566 \
npm run smoke:mock
```

The storage and app still run locally. Starting a review sends extracted
content and selected page images to the model providers and may incur charges.
Use synthetic or approved test documents. Keep `.env` out of Git.

## What the local check covers

1. The browser creates a job through the controller and uploads PDFs directly
   to the emulator with presigned S3 forms.
2. The browser seals the job. The local harness calls the worker handler,
   which extracts native text and uses a separate OCR stage where needed.
3. The worker saves cards and final artifacts to Floci. The browser polls the
   controller, loads highlighted evidence, and downloads the report.

This preview exercises the application flow without deploying CDK or
provisioning API Gateway, Lambda, IAM, or SSM. It uses an HTTP adapter in the
test harness for API Gateway behavior and calls the worker locally. Run the
[hosted verification](DEPLOYMENT.md) separately to check those AWS services
and the Render origin.

## Development checks

```bash
npm run typecheck
npm test
npm run build:web
HOAINTEL_DEMO_MODE=1 HOAINTEL_PUBLIC_ORIGIN=https://example.onrender.com npm run infra:synth
```

The last command synthesizes the AWS stack locally. It does not deploy it.
