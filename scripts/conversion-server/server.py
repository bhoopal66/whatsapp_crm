"""Conversion-chance sidecar for Taamul Connect.

POST /score   Authorization: Bearer <CONVERSION_SERVER_TOKEN>
              {"conversation": [{"speaker": "customer"|"sales_rep",
                                 "message": str}, ...],
               "openai_api_key": str}
           -> {"turns": [{"turn", "speaker", "probability"}],
               "final_probability", "model", "metrics"}
GET /healthz  -> {"ok": true, "model": ..., "ready": bool}

The app (src/lib/conversion/client.ts) is the only caller, over the
private network. It sends the workspace's OpenAI key with each request;
this server never stores or logs it (see engine.py for how long it is
held). Errors are {"error": "<code>"} with no text from the request.

Limits: 200 turns, 4,000 characters per message, 200 KB body, a
deadline per request (CONVERSION_DEADLINE_SECONDS, 50 s: the app waits
60 s), and CONVERSION_WORKERS requests at once (2); one more answers 503
"busy" at once rather than queueing past the app's timeout.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import threading
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Callable, Dict, List, Optional, Protocol

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

MAX_TURNS = 200
MAX_MESSAGE_CHARS = 4000
MAX_BODY_BYTES = 200_000
SPEAKERS = ("customer", "sales_rep")

_KEY_RE = re.compile(r"sk-[A-Za-z0-9_\-*]{6,}")


class _ScrubKeys(logging.Filter):
    """Belt and braces: an OpenAI error message can quote part of a key."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:  # noqa: BLE001
            return True
        if _KEY_RE.search(msg):
            record.msg = _KEY_RE.sub("sk-[redacted]", msg)
            record.args = ()
        return True


def configure_logging() -> None:
    logging.basicConfig(level=logging.INFO)
    scrub = _ScrubKeys()
    for handler in logging.getLogger().handlers:
        handler.addFilter(scrub)
    # The package logs every metric it reads and the OpenAI/HTTP clients
    # log requests at DEBUG; only warnings and above, scrubbed, get out.
    for name in ("deepmost", "openai", "httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.WARNING)


class Scorer(Protocol):
    def score(
        self, conversation: List[Dict[str, str]], api_key: str, deadline: float
    ) -> Dict[str, Any]: ...


def _error(code: str, status: int) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


def parse_body(raw: bytes) -> Optional[Dict[str, Any]]:
    """The request, checked; None when it is not one we accept."""
    try:
        body = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(body, dict):
        return None
    key = body.get("openai_api_key")
    conv = body.get("conversation")
    if not isinstance(key, str) or not (20 <= len(key) <= 300) or key.strip() != key:
        return None
    if not isinstance(conv, list) or not (1 <= len(conv) <= MAX_TURNS):
        return None
    turns: List[Dict[str, str]] = []
    for t in conv:
        if not isinstance(t, dict):
            return None
        speaker = t.get("speaker")
        message = t.get("message")
        if speaker not in SPEAKERS or not isinstance(message, str):
            return None
        if len(message) > MAX_MESSAGE_CHARS:
            return None
        turns.append({"speaker": speaker, "message": message})
    return {"conversation": turns, "openai_api_key": key}


def create_app(
    scorer_factory: Callable[[], Scorer],
    token: Optional[str] = None,
    workers: int = 2,
    deadline_seconds: float = 50.0,
    warm: bool = False,
) -> FastAPI:
    slots = threading.BoundedSemaphore(max(1, workers))
    state: Dict[str, Any] = {"scorer": None}
    load_lock = threading.Lock()

    def scorer() -> Scorer:
        with load_lock:
            if state["scorer"] is None:
                state["scorer"] = scorer_factory()
            return state["scorer"]

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if warm:
            # Load the PPO weights before the first request; a failure is
            # logged and retried by the first request.
            try:
                await asyncio.to_thread(scorer)
            except Exception as err:  # noqa: BLE001
                logging.getLogger("conversion").error(
                    "model load failed: %s", type(err).__name__
                )
        yield

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.get("/healthz")
    async def healthz() -> Dict[str, Any]:
        from engine import MODEL_VERSION

        return {
            "ok": True,
            "model": MODEL_VERSION,
            "ready": state["scorer"] is not None,
            "configured": bool(token),
        }

    @app.post("/score")
    async def score(request: Request) -> JSONResponse:
        if not token:
            return _error("not_configured", 503)
        auth = request.headers.get("authorization", "")
        given = auth[7:] if auth[:7].lower() == "bearer " else ""
        if not hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8")):
            return _error("unauthorized", 401)
        length = request.headers.get("content-length")
        if length is not None and (not length.isdigit() or int(length) > MAX_BODY_BYTES):
            return _error("too_large", 413)
        raw = b""
        async for chunk in request.stream():
            raw += chunk
            if len(raw) > MAX_BODY_BYTES:
                return _error("too_large", 413)
        body = parse_body(raw)
        del raw
        if body is None:
            return _error("invalid_request", 400)
        if not slots.acquire(blocking=False):
            return _error("busy", 503)

        deadline = time.monotonic() + deadline_seconds
        conversation = body["conversation"]
        api_key = body.pop("openai_api_key")

        def run(key: str) -> Dict[str, Any]:
            try:
                return scorer().score(conversation, key, deadline)
            finally:
                slots.release()

        # The key goes to the worker as an argument and is held nowhere
        # else once this handler returns.
        loop = asyncio.get_running_loop()
        future = loop.run_in_executor(None, run, api_key)
        del api_key, body
        try:
            result = await asyncio.wait_for(
                asyncio.shield(future), timeout=deadline_seconds + 2
            )
        except asyncio.TimeoutError:
            return _error("timeout", 504)
        except Exception as err:  # noqa: BLE001 - mapped to a code
            code = getattr(err, "code", None)
            status = getattr(err, "status", None)
            if isinstance(code, str) and isinstance(status, int):
                return _error(code, status)
            logging.getLogger("conversion").error(
                "score failed: %s", type(err).__name__
            )
            return _error("model_failed", 500)
        return JSONResponse(result)

    return app


def _factory() -> Scorer:
    from engine import DeepMostScorer

    return DeepMostScorer(
        model_path=os.environ.get("CONVERSION_MODEL_PATH", "/models/sales_model.zip"),
        embedding_model=os.environ.get(
            "CONVERSION_EMBEDDING_MODEL", "text-embedding-3-large"
        ),
        chat_model=os.environ.get("CONVERSION_CHAT_MODEL", "gpt-4o-mini"),
        max_points=int(os.environ.get("CONVERSION_MAX_POINTS", "12")),
        point_workers=int(os.environ.get("CONVERSION_POINT_WORKERS", "4")),
        openai_timeout=float(os.environ.get("CONVERSION_OPENAI_TIMEOUT", "20")),
    )


def build_from_env() -> FastAPI:
    configure_logging()
    app = create_app(
        _factory,
        token=os.environ.get("CONVERSION_SERVER_TOKEN") or None,
        workers=int(os.environ.get("CONVERSION_WORKERS", "2")),
        deadline_seconds=float(os.environ.get("CONVERSION_DEADLINE_SECONDS", "50")),
        warm=True,
    )

    return app
