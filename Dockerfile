# Multi-stage build: Vite frontend -> slim Python runtime
FROM node:22-slim AS frontend
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    STASH_HOST=0.0.0.0 \
    STASH_PORT=8000 \
    STASH_CONFIG=/config/stash.toml

WORKDIR /app
COPY pyproject.toml ./
COPY app ./app
RUN pip install --no-cache-dir . && \
    groupadd -g 1000 stash && \
    useradd -u 1000 -g stash -M -s /usr/sbin/nologin stash && \
    mkdir -p /data /config /library && \
    chown -R 1000:1000 /data /app

COPY --from=frontend /build/web/dist /app/web/dist

USER 1000:1000
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"STASH_PORT\", \"8000\")}/api/health', timeout=3)"]

CMD ["python", "-m", "app"]
