# Image enhancement sidecar (Kandinsky ImageSR 2.0)

> **UNVERIFIED.** This service was written against the official
> [kandinsky-image-sr](https://github.com/kandinskylab/kandinsky-image-sr)
> README (MIT) and has not been built or run: there was no GPU where it was
> written. Build it, send it a test picture and compare the result before you
> switch enhancement on in the CRM.

Customer document reading (`docs/doc-reading.md`, migration 386) can ask this
service for a sharper copy of a picture that local OCR could not read. It runs
the model on **your own GPU**; the CRM never sends a customer's document to
the public Hugging Face demo.

## What it does

- `POST /enhance?factor=1|2|4&creativity=0..8` with the picture as the body
  (raw, `Content-Type: image/*`, or multipart field `image`) and
  `Authorization: Bearer <IMAGE_SR_TOKEN>`. Answers `image/png`.
- `GET /healthz` answers `{"ok": true, "configured": …, "model_loaded": …}`.
- One request at a time (a lock around the GPU); others wait.
- Refuses everything (503) while `IMAGE_SR_TOKEN` is unset, compares the
  token in constant time (401 otherwise), caps the input at 20 MiB and
  12 megapixels (checked from the header, before decoding), and never logs
  anything about an image. A multipart upload must say its size
  (Content-Length) and is refused over the cap before it is parsed; pictures
  are decoded off the event loop. No text prompt is ever passed to the model.

The model is loaded on the first request (about 10.5 GB of weights, pinned to
revision `44f95143faaac940723baba66e82ad01e8f0cba7`). The `kandinsky-image-sr`
package is installed from commit `328b8a2ea9f71b76233439f5e29f07581e754ac3`.

## Creativity and factor

The README says to choose lower creativity levels for fine text and details
you want to keep, which is every document: the CRM's default is level 1,
factor 2. Factor 1 (enhancement without upscaling) needs a model bundle that
lists x1; if yours does not, use 2.

If the installed pipeline accepts a `creativity` argument, the level is passed
as is. Otherwise the level is turned into the pipeline's `one_step_t`: level 1
is the README's default for the factor (x1 0.05, x2 0.15, x4 0.244) and each
level moves it by a quarter of that, clamped to 0.01–0.5. **That mapping is an
assumption**; check it against the model's documentation.

## Run it

```bash
docker build -t image-sr-server scripts/image-sr-server
docker run -d --name image-sr --gpus all \
  -e IMAGE_SR_TOKEN="$(openssl rand -hex 32)" \
  -v image-sr-models:/models \
  -p 127.0.0.1:8000:8000 image-sr-server
```

Without Docker (CUDA 12.8 drivers):

```bash
pip install torch --index-url https://download.pytorch.org/whl/cu128
pip install -r scripts/image-sr-server/requirements.txt
pip install git+https://github.com/kandinskylab/kandinsky-image-sr.git@328b8a2ea9f71b76233439f5e29f07581e754ac3
IMAGE_SR_TOKEN=... uvicorn server:app --app-dir scripts/image-sr-server --port 8000 --workers 1
```

Then set, on the CRM server, `IMAGE_SR_URL` (for example
`http://127.0.0.1:8000`) and `IMAGE_SR_TOKEN` (the same token). Keep the
service on a private network: it has no rate limit of its own beyond the GPU
lock. Try it:

```bash
curl -sS -H "Authorization: Bearer $IMAGE_SR_TOKEN" -H 'Content-Type: image/jpeg' \
  --data-binary @scan.jpg 'http://127.0.0.1:8000/enhance?factor=2&creativity=1' -o out.png
```

## Environment

| Variable              | Default             | Meaning                                   |
| --------------------- | ------------------- | ----------------------------------------- |
| `IMAGE_SR_TOKEN`      | (none)              | Required bearer token; unset = refuse all |
| `IMAGE_SR_MAX_PIXELS` | `12000000`          | Largest input, in pixels                  |
| `IMAGE_SR_MAX_BYTES`  | `20971520`          | Largest input, in bytes                   |
| `IMAGE_SR_DEVICE`     | `cuda`              | Torch device                              |
| `HF_HOME`             | `/models` in Docker | Where the weights are cached              |
