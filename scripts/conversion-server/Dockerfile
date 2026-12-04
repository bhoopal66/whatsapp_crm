# Conversion-chance sidecar (DeepMost 0.5.2, OpenAI backend, CPU).
# UNVERIFIED: this image has not been built where it was written (no
# access to huggingface.co or the PyTorch wheel index there).
#
# MODEL_REVISION and MODEL_SHA256 are REQUIRED; README.md "Pinning the
# model" says how to get them.
#   docker build -t taamul-conversion \
#     --build-arg MODEL_REVISION=<40-hex commit sha> \
#     --build-arg MODEL_SHA256=<64-hex sha256 of sales_model_311.zip> \
#     scripts/conversion-server
#   docker run -d --name conversion -p 127.0.0.1:8090:8090 \
#     -e CONVERSION_SERVER_TOKEN=<long random secret> taamul-conversion
#
# Python 3.11: the PPO file is the one deepmost publishes as
# sales_model_311 (saved under 3.11) and loads with stable-baselines3.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HUB_DISABLE_TELEMETRY=1

WORKDIR /app

RUN pip install torch==2.7.1 --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install -r requirements.txt

# The weights are part of the image: a running container never fetches.
# Both pins are required (no defaults): fetch_model.py stops the build
# with instructions when either is missing, and checks the file's sha256.
ARG MODEL_REVISION
ARG MODEL_SHA256
COPY fetch_model.py .
RUN MODEL_REVISION="$MODEL_REVISION" MODEL_SHA256="$MODEL_SHA256" \
    MODEL_OUT=/models/sales_model.zip python fetch_model.py \
 && rm -rf /root/.cache/huggingface

COPY engine.py server.py ./

RUN useradd --system --uid 10001 conversion
USER conversion

ENV CONVERSION_MODEL_PATH=/models/sales_model.zip \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1

EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8090/healthz', timeout=4).status == 200 else 1)"

# One process: the PPO weights are loaded once and requests share them.
CMD ["uvicorn", "server:build_from_env", "--factory", "--host", "0.0.0.0", "--port", "8090", "--workers", "1", "--no-access-log"]
