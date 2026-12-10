# Speech-to-text sidecar

A small FastAPI service that turns phone recordings into text on this
machine, for Taamul Connect's call transcripts
(`src/lib/pbx/transcribe.ts`). The app calls it; nothing else should. No
recording and no text leaves the machine: the models are in the image, and
the container runs on a network with no way out.

`engine.py` finds the speech, decides the language of each turn, and reads
Hindi, Urdu, Malayalam and Tamil with AI4Bharat's IndicConformer models and
everything else with Whisper large-v3-turbo. `server.py` is the HTTP side.
The text is one line per turn or sentence. It does not say who is speaking:
the recordings are one mixed channel.

## API

`POST /v1/audio/transcriptions`, `Authorization: Bearer $SPEECH_SERVER_TOKEN`,
`multipart/form-data` with a `file`. `model` and `response_format` are
accepted and ignored, so a client of OpenAI's endpoint of the same name works.

→ `200 { "text": "...", "language": "hi", "duration": 184.2 }`

`language` is the one most of the call was in, `null` when nothing was said
(`text` is then empty). Urdu is reported as `hi` and written in Devanagari.

**A long call.** When the text is not ready within 5 s the answer starts as
a `200` and sends one space every 10 s until the JSON follows: Node's
`fetch` gives up after 300 s of silence. Whitespace before JSON is legal, so
`res.json()` needs nothing special. A failure after that point is a `200`
whose body is `{ "error": "<code>" }`: check for `text`, not only the status.

Errors are `{ "error": "<code>" }` and repeat nothing from the request:

| Code               | Status |                                                        |
| ------------------ | ------ | ------------------------------------------------------ |
| `not_configured`   | 503    | no `SPEECH_SERVER_TOKEN` set                           |
| `unauthorized`     | 401    | checked before the body is read                        |
| `too_large`        | 413    | over 26 MB, by its length or by count                  |
| `invalid_request`  | 400    | not a form, or no `file` in it                         |
| `loading`          | 503    | the models are not loaded yet (about 10 s)             |
| `busy`             | 503    | every slot is in use; there is no queue                |
| `unreadable_audio` | 422    | the file cannot be decoded                             |
| `timeout`          | 504    | `SPEECH_DEADLINE_SECONDS` passed                       |
| `model_failed`     | 500    | anything else; the log has the exception's type        |

`GET /healthz` → `{ ok, ready, configured }` (no token needed). `ready` is
true once the models are loaded. A failed load is tried again by the next
transcription request.

## Limits

26 MB (MiB) a file, and the first hour of audio in it. `SPEECH_SLOTS`
recordings at once. When the caller hangs up or the deadline passes, the
engine stops at its next turn, and the slot is free only then, so
`SPEECH_SLOTS` bounds the work really running.

| Env                       | Default   |                                             |
| ------------------------- | --------- | ------------------------------------------- |
| `SPEECH_SERVER_TOKEN`     | (none)    | required; unset refuses every transcription |
| `SPEECH_SLOTS`            | 2         | recordings at once                          |
| `SPEECH_THREADS`          | 8         | CPU threads per model                       |
| `SPEECH_DEADLINE_SECONDS` | 1800      | per request, the upload included            |
| `SPEECH_MODELS_DIR`       | `/models` | baked in at build                           |

## What is logged

One line per finished request: seconds of audio, seconds of speech, seconds
per language and the time taken. A failure adds only a code or the
exception's type. Never the text, a file name or a header; uvicorn runs with
`--no-access-log`. Recordings are held in memory and never written to disk.

## Build and run

The build downloads about 2 GB of models from Hugging Face at fixed commits
and refuses any file whose sha256 is not the one in `fetch_models.py`. They
are in a stage of their own, so a change to the code does not download them
again.

```bash
docker build -t taamul-speech scripts/speech-server

# Once: a network that can be reached from this machine but has no way out.
docker network create -o com.docker.network.bridge.enable_ip_masquerade=false speech-net

# Once: the token, in a file only root can read.
(umask 077; echo "SPEECH_SERVER_TOKEN=$(openssl rand -hex 32)" > /root/speech.env)

docker run -d --name speech --network speech-net --dns 127.0.0.1 \
  -p 127.0.0.1:8092:8092 \
  --read-only --tmpfs /tmp:size=128m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 256 --memory 8g --memory-swap 8g \
  --cpus 8 --cpu-shares 256 \
  --restart unless-stopped \
  --env-file /root/speech.env taamul-speech
```

`--dns 127.0.0.1` closes the last way out: Docker's own resolver would
otherwise still look names up on the internet for the container. Two
recordings at once use about 215 of the 256 processes and threads, so raise
`--pids-limit` together with `SPEECH_THREADS`.

`docker ps` shows it `healthy` once the models are loaded. Then set
`CALL_TRANSCRIBE_URL=http://127.0.0.1:8092` and the same token as
`CALL_TRANSCRIBE_API_KEY` on the app. The process is uid 10001 and can write
only to `/tmp`.

## How good it is

Measured here on 2026-12-10: public FLEURS speech cut to phone quality, 8
threads. Time is a share of the audio's length (0.25: a four-minute call
takes one minute).

| Speech                  | Word errors | Letter errors | Time |
| ----------------------- | ----------- | ------------- | ---- |
| English                 | 11%         | 8%            | 0.25 |
| Hindi                   | 23%         | 12%           | 0.11 |
| Hindi and English mixed | 18%         | 9%            | 0.33 |
| Arabic                  | 20%         | 5%            | 0.29 |
| Malayalam               | 50%         | 17%           | 0.12 |
| Urdu                    | not scored  | not scored    | 0.11 |

Urdu is written in Devanagari, so it was read, not scored. Ringing, hold
music and silence give no text. Peak memory was 2.7 GB. For comparison,
Whisper turbo alone: Hindi 39%, Malayalam 98% word errors.

Read speech is easier than a real call: expect more errors there.

## Tests

No models and no network:

```bash
docker build --target test -t taamul-speech-test scripts/speech-server
docker run --rm --network none -v "$PWD/scripts/speech-server:/src:ro" -w /src \
  taamul-speech-test pytest -q -p no:cacheprovider
```

## Moving to newer versions

**Models.** In `fetch_models.py`, change the model's `revision` to the new
commit (`https://huggingface.co/api/models/<repo>/revision/main`, field
`sha`) and every one of its hashes: download each file from
`https://huggingface.co/<repo>/resolve/<revision>/<file>` and run
`sha256sum` on it. Check the licence again (all are MIT today). Then measure
before switching: the thresholds in `engine.py` were chosen for these models,
and silence and hold music must still give no text.

**Packages.** Edit `requirements.in`, then make the lock again and rebuild:

```bash
docker run --rm -v "$PWD/scripts/speech-server:/src" -w /src python:3.12-slim sh -c '
  pip install -q uv && uv pip compile --generate-hashes --only-binary :all: \
    --python-version 3.12 --python-platform x86_64-manylinux_2_28 \
    --no-header --no-annotate --upgrade -o requirements.txt requirements.in'
```

**Python.** The base image is pinned by digest at the top of the
`Dockerfile`; `docker buildx imagetools inspect python:3.12-slim` prints the
current one.
