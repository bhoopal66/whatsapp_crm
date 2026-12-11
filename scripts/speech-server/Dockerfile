# syntax=docker/dockerfile:1.7
# Speech-to-text sidecar. README.md has the build and run commands; the run
# flags there (read-only root, no capabilities, a network with no way out)
# are part of the design.
ARG PYTHON=python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

# About 2 GB, in a stage of their own: only a change to fetch_models.py (or
# to the base image) downloads them again.
FROM ${PYTHON} AS models
COPY fetch_models.py /build/
RUN python /build/fetch_models.py /models

FROM ${PYTHON} AS base
# onnxruntime's Linux wheels report usage to Microsoft unless told not to.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HUB_OFFLINE=1 \
    ORT_DISABLE_TELEMETRY=1
WORKDIR /app
# Hash-locked, wheels only; the lock is for Python 3.12.
COPY requirements.txt .
RUN pip install --require-hashes --only-binary=:all: -r requirements.txt

# docker build --target test: the packages and pytest, no models.
FROM base AS test
COPY requirements-dev.txt .
RUN pip install --only-binary=:all: -r requirements-dev.txt

FROM base
COPY --from=models /models /models
COPY server.py engine.py ./

RUN useradd --system --uid 10001 --no-create-home speech
USER speech

EXPOSE 8092
# Unhealthy until the models are loaded, which takes about 10 s.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --start-interval=3s \
  CMD python -c "import json,sys,urllib.request; sys.exit(0 if json.load(urllib.request.urlopen('http://127.0.0.1:8092/healthz', timeout=4))['ready'] else 1)"

# One process: the models and the slots live in it.
CMD ["uvicorn", "server:build_from_env", "--factory", "--host", "0.0.0.0", "--port", "8092", "--workers", "1", "--no-access-log", "--timeout-graceful-shutdown", "5"]
