"""
Image enhancement sidecar for customer document reading (migration 386).

A small HTTP service around the self-hosted Kandinsky ImageSR 2.0 model
(github.com/kandinskylab/kandinsky-image-sr, MIT). The CRM posts a
customer's picture that local OCR could not read and gets a sharper PNG
back. Never the public Hugging Face demo: the weights run here, on your GPU.

UNVERIFIED: written against the official README, not run (no GPU where it
was written). See README.md before relying on it.

  POST /enhance?factor=1|2|4&creativity=0..8
       body: the image, raw (Content-Type image/*) or multipart field "image"
       header: Authorization: Bearer <IMAGE_SR_TOKEN>
       -> 200 image/png
  GET  /healthz -> {"ok": true, "model_loaded": bool}

Environment:
  IMAGE_SR_TOKEN        required; every /enhance is refused (503) without it
  IMAGE_SR_MAX_PIXELS   input cap, default 12_000_000 (12 MP)
  IMAGE_SR_MAX_BYTES    input cap, default 20 MiB
  IMAGE_SR_DEVICE       default "cuda"
  HF_HOME               where the ~10.5 GB of weights are cached

One request at a time: the GPU is held by a lock and a second request
waits (FastAPI runs the handler in a worker thread). No prompt is ever
passed to the pipeline. Nothing about an image is logged.
"""

from __future__ import annotations

import hmac
import inspect
import io
import os
import tempfile
import threading

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from PIL import Image
from starlette.concurrency import run_in_threadpool

MODEL_ID = "kandinskylab/Kandinsky-ImageSR-2.0"
MODEL_REVISION = "44f95143faaac940723baba66e82ad01e8f0cba7"
# The kandinsky-image-sr package is installed from this commit (Dockerfile).
PACKAGE_COMMIT = "328b8a2ea9f71b76233439f5e29f07581e754ac3"

# The README's defaults per upscale factor (one_step_t).
DEFAULT_T = {1: 0.05, 2: 0.15, 4: 0.244}

MAX_PIXELS = int(os.environ.get("IMAGE_SR_MAX_PIXELS", "12000000"))
MAX_BYTES = int(os.environ.get("IMAGE_SR_MAX_BYTES", str(20 * 1024 * 1024)))
DEVICE = os.environ.get("IMAGE_SR_DEVICE", "cuda")

# Pillow refuses to open anything larger than this before decoding it.
Image.MAX_IMAGE_PIXELS = MAX_PIXELS * 2

app = FastAPI(title="image-sr-server", docs_url=None, redoc_url=None)

_gpu = threading.Lock()
_pipe = None
_pipe_lock = threading.Lock()


def _token() -> str:
    return os.environ.get("IMAGE_SR_TOKEN", "").strip()


def _check_auth(request: Request) -> None:
    token = _token()
    if not token:
        # Not configured: refuse everything rather than run open.
        raise HTTPException(status_code=503, detail="not configured")
    header = request.headers.get("authorization", "")
    given = header[7:].strip() if header.lower().startswith("bearer ") else ""
    if not hmac.compare_digest(given.encode(), token.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")


def _load_pipe():
    """Loads the pipeline once, on first use (the weights are large)."""
    global _pipe
    with _pipe_lock:
        if _pipe is None:
            import torch
            from kandinsky_image_sr import KandinskyImageSRPipeline

            _pipe = KandinskyImageSRPipeline.from_pretrained(
                MODEL_ID,
                revision=MODEL_REVISION,
                dtype=torch.bfloat16,
            ).to(DEVICE)
    return _pipe


def one_step_t(factor: int, creativity: int) -> float:
    """
    The pipeline's one_step_t for a creativity level, used only when the
    pipeline takes no `creativity` argument of its own. Level 1 is the
    README's default for the factor; each level up or down moves it by a
    quarter of that default, clamped to 0.01..0.5. ASSUMPTION, not from the
    README: check it against the model's documented levels before use.
    """
    base = DEFAULT_T[factor]
    t = base * (1 + (creativity - 1) * 0.25)
    return max(0.01, min(0.5, t))


async def _read_image_bytes(request: Request) -> bytes:
    ctype = request.headers.get("content-type", "")
    if ctype.startswith("multipart/form-data"):
        # The form parser spools the whole body before we see it: refuse a
        # body that does not say its size, or says too much, first.
        declared = request.headers.get("content-length", "")
        if not declared.isdigit():
            raise HTTPException(status_code=411, detail="length required")
        if int(declared) > MAX_BYTES + 64 * 1024:
            raise HTTPException(status_code=413, detail="image too large")
        form = await request.form(max_files=1, max_fields=4)
        upload = form.get("image")
        if upload is None or not hasattr(upload, "read"):
            raise HTTPException(status_code=400, detail="no image field")
        data = await upload.read(MAX_BYTES + 1)
    else:
        parts = []
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_BYTES:
                raise HTTPException(status_code=413, detail="image too large")
            parts.append(chunk)
        data = b"".join(parts)
    if not data:
        raise HTTPException(status_code=400, detail="empty body")
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="image too large")
    return data


def _open_checked(data: bytes) -> Image.Image:
    try:
        img = Image.open(io.BytesIO(data))
        width, height = img.size  # header only; nothing decoded yet
    except Exception:
        raise HTTPException(status_code=415, detail="not an image")
    if width * height > MAX_PIXELS:
        raise HTTPException(status_code=413, detail="image has too many pixels")
    try:
        img.load()
    except Exception:
        raise HTTPException(status_code=415, detail="not an image")
    return img.convert("RGB")


def _enhance(img: Image.Image, factor: int, creativity: int) -> bytes:
    pipe = _load_pipe()
    params = inspect.signature(pipe.__call__).parameters
    kwargs = {"upscale_factor": factor}
    if "creativity" in params:
        kwargs["creativity"] = creativity
    else:
        kwargs["one_step_t"] = one_step_t(factor, creativity)
    # The README passes a path; a temporary PNG keeps to that.
    with tempfile.NamedTemporaryFile(suffix=".png") as tmp:
        img.save(tmp, format="PNG")
        tmp.flush()
        with _gpu:
            result = pipe(tmp.name, **kwargs)
    out = io.BytesIO()
    result.images[0].save(out, format="PNG")
    return out.getvalue()


@app.get("/healthz")
def healthz():
    return {"ok": True, "configured": bool(_token()), "model_loaded": _pipe is not None}


@app.post("/enhance")
async def enhance(request: Request, factor: int = 2, creativity: int = 1):
    _check_auth(request)
    if factor not in DEFAULT_T:
        raise HTTPException(status_code=400, detail="factor must be 1, 2 or 4")
    if not 0 <= creativity <= 8:
        raise HTTPException(status_code=400, detail="creativity must be 0..8")
    data = await _read_image_bytes(request)
    # Decoding a picture is CPU work: off the event loop, like the model.
    img = await run_in_threadpool(_open_checked, data)
    try:
        png = await run_in_threadpool(_enhance, img, factor, creativity)
    except HTTPException:
        raise
    except Exception as err:  # the model's own failure; no image detail
        return JSONResponse(
            status_code=500, content={"error": type(err).__name__}
        )
    return Response(content=png, media_type="image/png")
