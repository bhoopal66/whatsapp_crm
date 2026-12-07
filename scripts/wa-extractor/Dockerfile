# syntax=docker/dockerfile:1.7
# WhatsApp history extractor sidecar (WhatsApp-Chat-Exporter 66e0161).
# Built and smoke-tested on 2026-12-06 with the compose service's locks
# (README.md, "What has been checked"); not yet run on a real backup.
#   docker build -t taamul-wa-extractor scripts/wa-extractor
#   docker run -d --name wa-extractor --network <an internal-only network> \
#     --read-only --cap-drop ALL --security-opt no-new-privileges:true \
#     --init --memory 10g --memory-swap 10g --ulimit core=0 \
#     --tmpfs /tmp:size=64m,mode=1777 \
#     --tmpfs /work:size=8g,mode=0700,uid=10001,gid=10001 \
#     -e WA_EXTRACTOR_TOKEN=<long random secret> taamul-wa-extractor
# Normally started through docker-compose.yml (profile wa-extractor).
# Pin this to a digest (python:3.12-slim@sha256:...) when building for
# production.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

# Upstream at one commit, checked file by file against upstream.sha256
# before anything of it is kept. Only the library and its LICENSE ship.
ADD https://github.com/KnugiHK/WhatsApp-Chat-Exporter.git#66e0161d5388b20b12503598808cc51fa0280a59 /upstream
COPY upstream.sha256 /build/
RUN cd /upstream && sha256sum -c /build/upstream.sha256 \
 && mkdir -p /app/vendor \
 && cp -r /upstream/Whatsapp_Chat_Exporter /upstream/LICENSE /app/vendor/ \
 && rm -rf /upstream

WORKDIR /app

# Hash-locked, wheels only; the lock is for Python 3.12.
COPY requirements.txt .
RUN pip install --require-hashes --only-binary=:all: -r requirements.txt

COPY server.py worker.py netguard.py procguard.py safety.py ./

RUN useradd --system --uid 10001 wa
USER wa

EXPOSE 8091
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8091/healthz', timeout=4).status == 200 else 1)"

# One process: one job at a time, and the busy lock lives in it.
CMD ["uvicorn", "server:build_from_env", "--factory", "--host", "0.0.0.0", "--port", "8091", "--workers", "1", "--no-access-log"]
