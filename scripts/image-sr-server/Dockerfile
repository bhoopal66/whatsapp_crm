# Image enhancement sidecar (Kandinsky ImageSR 2.0) for customer document
# reading. UNVERIFIED: not built or run where it was written (no GPU).
# Needs an NVIDIA GPU and the NVIDIA container toolkit on the host.
FROM nvidia/cuda:12.8.0-cudnn-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/models

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip git \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip3 install --no-cache-dir torch --index-url https://download.pytorch.org/whl/cu128 \
 && pip3 install --no-cache-dir -r requirements.txt \
 && pip3 install --no-cache-dir git+https://github.com/kandinskylab/kandinsky-image-sr.git@328b8a2ea9f71b76233439f5e29f07581e754ac3

COPY server.py .

RUN useradd --create-home --uid 10001 sr && mkdir -p /models && chown sr /models
USER sr

# The weights (~10.5 GB) download to /models on the first request; mount
# a volume there so they survive a restart.
VOLUME ["/models"]
EXPOSE 8000
CMD ["python3", "-m", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
