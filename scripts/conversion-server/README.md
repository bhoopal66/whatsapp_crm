# Conversion-chance sidecar

A small FastAPI service that runs DeepMost's sales-conversion model
(`deepmost` 0.5.2 on PyPI, MIT; weights
`DeepMostInnovations/sales-conversion-model-reinf-learning` on Hugging
Face) for Taamul Connect's **Conversion chance** (see
`docs/conversion-chance.md`). The app calls it; nothing else should.

The model runs in its **OpenAI backend**: the conversation's embedding
(`text-embedding-3-large`) and five conversation metrics
(`gpt-4o-mini`) come from OpenAI on the **workspace's own key**, which
the app sends with each request; the PPO network (CPU) turns them into a
probability. The network is used as published: not retrained, not
altered. The Taamul adjustments are made by the app, not here.

## API

`POST /score`, `Authorization: Bearer $CONVERSION_SERVER_TOKEN`

```json
{
  "conversation": [
    { "speaker": "customer", "message": "..." },
    { "speaker": "sales_rep", "message": "..." }
  ],
  "openai_api_key": "sk-..."
}
```

→ `200 { "turns": [{ "turn": 1, "speaker": "customer", "probability": 0.31 }, ...],
"final_probability": 0.42, "model": "deepmost-0.5.2", "metrics": { ... } }`

`turns` are the probabilities after selected turns (at most
`CONVERSION_MAX_POINTS`, always including the last); `metrics` are the
package's numeric metrics for the whole chat plus `llm_metrics` (false
when a metrics call fell back to the package's keyword heuristics).

Errors are `{ "error": "<code>" }`: `not_configured` 503 (no token set),
`unauthorized` 401, `too_large` 413, `invalid_request` 400, `busy` 503,
`timeout` 504, `openai_key_rejected` / `openai_rate_limited` /
`openai_unreachable` / `openai_failed` / `embedding_failed` 502,
`model_failed` 500. No error repeats anything from the request.

`GET /healthz` → `{ ok, model, ready, configured }` (no token needed).

## Limits

200 turns, 4,000 characters per message, 200 KB body; a 50 s deadline
per request (the app waits 60 s); `CONVERSION_WORKERS` (2) requests at
once, one more answers `busy` straight away.

## The key

The key is never stored or logged. It lives in the request's own OpenAI
client (20 s timeout, one retry) and is dropped when the request ends;
there is deliberately no client cache keyed by the key, so no key stays
in memory between requests (the cost is two tiny probe calls per
request, the same ones the package makes). The package's and the HTTP
clients' logs are held at WARNING and scrubbed of anything shaped like a
key; uvicorn runs with `--no-access-log`.

## Pinning the model

`PPO.load` unpickles the weights file inside the process that receives
every workspace's OpenAI key, so the build refuses to run without both
pins and checks the downloaded file against the hash (`fetch_model.py`).
No values are shipped here: get them yourself, once, from a machine that
reaches huggingface.co, and review what you pin.

1. `MODEL_REVISION`, the repo's commit sha (40 hex characters):

   ```bash
   curl -s https://huggingface.co/api/models/DeepMostInnovations/sales-conversion-model-reinf-learning/revision/main \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])'
   ```

2. `MODEL_SHA256`, the sha256 of `sales_model_311.zip` at that commit:

   ```bash
   curl -L -o sales_model_311.zip \
     https://huggingface.co/DeepMostInnovations/sales-conversion-model-reinf-learning/resolve/<MODEL_REVISION>/sales_model_311.zip
   sha256sum sales_model_311.zip
   ```

A build without either fails with these instructions; a file whose hash
differs is refused. To move to a newer revision, repeat both steps.

## Run

```bash
docker build -t taamul-conversion \
  --build-arg MODEL_REVISION=<40-hex commit sha> \
  --build-arg MODEL_SHA256=<64-hex sha256 of sales_model_311.zip> \
  scripts/conversion-server
docker run -d --restart unless-stopped --name conversion \
  -p 127.0.0.1:8090:8090 \
  -e CONVERSION_SERVER_TOKEN="$(openssl rand -hex 32)" taamul-conversion
```

Then set `CONVERSION_SERVER_URL` and the same `CONVERSION_SERVER_TOKEN`
on the app. Keep the port on the private network: the request carries
the workspace's OpenAI key and the chat. **Across hosts, use TLS**
(`https://`, e.g. behind your reverse proxy): the app refuses plain
`http://` except to loopback, private and link-local addresses (127/8,
10/8, 172.16/12, 192.168/16, 169.254/16, ::1, fc00::/7, fe80::/10) and
single-label names such as a Compose service (`http://conversion:8090`).

A timed-out request keeps its worker slot until the OpenAI calls it had
started end (its client is closed at once), so `CONVERSION_WORKERS`
bounds the OpenAI work really running.

| Env                           | Default                   |                                              |
| ----------------------------- | ------------------------- | -------------------------------------------- |
| `CONVERSION_SERVER_TOKEN`     | (none)                    | required; unset refuses every score          |
| `CONVERSION_WORKERS`          | 2                         | requests at once                             |
| `CONVERSION_DEADLINE_SECONDS` | 50                        | per request                                  |
| `CONVERSION_MAX_POINTS`       | 12                        | prefixes scored per request                  |
| `CONVERSION_POINT_WORKERS`    | 4                         | prefixes scored at once                      |
| `CONVERSION_OPENAI_TIMEOUT`   | 20                        | seconds per OpenAI call                      |
| `CONVERSION_EMBEDDING_MODEL`  | `text-embedding-3-large`  | the model's training embedding; don't change |
| `CONVERSION_CHAT_MODEL`       | `gpt-4o-mini`             | metrics model                                |
| `CONVERSION_MODEL_PATH`       | `/models/sales_model.zip` | baked in at build                            |

Cost per check, roughly: 2 probe calls plus, per scored prefix, one
embedding of the chat so far and one metrics call (≤ 500 output tokens).

## Tests

```bash
pip install -r scripts/conversion-server/requirements-dev.txt numpy==2.4.1 requests tqdm
pip download deepmost==0.5.2 --no-deps -d /tmp/dm && (cd /tmp/dm && python -m zipfile -e deepmost-0.5.2-py3-none-any.whl src)
DEEPMOST_SRC=/tmp/dm/src pytest -q scripts/conversion-server
```

The tests run the server with a fake scorer, and the real deepmost 0.5.2
source with torch, stable-baselines3, smolagents and the OpenAI client
stubbed (a fake PPO that answers from the observation the package
built).

## UNVERIFIED

- The Docker image has not been built, and the real PPO weights have not
  been loaded or run: the sandbox this was written in reaches PyPI but
  neither huggingface.co nor download.pytorch.org.
- The assembly in `engine.py` (`_provider`, `_assemble`) mirrors the
  attributes deepmost 0.5.2's `__init__` methods set, checked against its
  source; a newer deepmost needs that re-checked.
- Latency and cost per check are estimates, not measurements.
