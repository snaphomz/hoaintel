# HOAintel progressive review demo.
# Node runs the server; poppler does text and page rendering; Python renders the
# 10-page buyer PDF with the pinned reportlab/pypdf/pydantic versions.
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

# Node server. No npm dependencies to install.
COPY . .

# Runs are written here. Mount a volume if you want them to survive restarts.
RUN mkdir -p /app/runs && chown -R node:node /app/runs
USER node

ENV HOST=0.0.0.0 \
    PORT=8080 \
    AI_PROVIDER=direct
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
