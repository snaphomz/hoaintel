# HOAIntel progressive review.
# Node runs the server, poppler reads PDFs, Python renders the buyer PDF, and the
# React client is compiled to static files. The server has no runtime npm deps.
FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts ./
COPY server ./server
COPY web ./web
RUN npm run build


FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Python exporter, pinned.
COPY export/requirements.txt export/requirements.txt
RUN python3 -m venv /opt/exporter \
 && /opt/exporter/bin/pip install --no-cache-dir -r export/requirements.txt

ENV HOAINTEL_PYTHON=/opt/exporter/bin/python

# Built server and client, the prompts the passes read, and the exporter.
COPY --from=build /app/dist ./dist
COPY export ./export
COPY prompts ./prompts

RUN mkdir -p /app/runs && chown -R node:node /app/runs
USER node

# Render Web Services use demo mode unless a trusted proxy secret is configured.
ENV HOST=0.0.0.0 \
    PORT=8080 \
    HOAINTEL_DEMO_MODE=render \
    AI_PROVIDER=direct
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/index.js"]
