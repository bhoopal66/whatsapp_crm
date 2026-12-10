"""Speech-to-text sidecar for Taamul Connect.

POST /v1/audio/transcriptions   Authorization: Bearer <SPEECH_SERVER_TOKEN>
              multipart/form-data: file; model and response_format are
              accepted and ignored
           -> {"text": str, "language": str | null, "duration": seconds}
GET /healthz  -> {"ok": true, "ready": bool, "configured": bool}

The app (src/lib/pbx/transcribe.ts) is the only caller. Errors are
{"error": "<code>"} with nothing from the request in them.

A long call takes minutes, and Node's fetch gives up after 300 s without
response headers or without a body byte. So an answer that is not there
within QUICK_SECONDS starts as a 200 whose body is one space every
HEARTBEAT_SECONDS and then the JSON: whitespace before a JSON value is
legal. From then on a failure can only be told in the body, which is
{"error": "<code>"} without a "text"; the app tries the recording again
unless the code is unreadable_audio.

SPEECH_SLOTS recordings are worked on at once; one more answers 503 "busy"
straight away. A slot is taken before the upload is read, so what is held
in memory is bounded too, and given back when the work has really ended,
which after a hang-up or the deadline is at the engine's next turn.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from typing import (
    Any,
    AsyncIterator,
    BinaryIO,
    Callable,
    Dict,
    NamedTuple,
    Optional,
    Protocol,
)

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.formparsers import MultiPartParser
from starlette.requests import ClientDisconnect

from engine import AudioError, Stopped, Transcript

# The app sends files up to 25 MiB; the rest is room for the form around it.
MAX_BODY_BYTES = 26 * 1024 * 1024
QUICK_SECONDS = 5.0
HEARTBEAT_SECONDS = 10.0

log = logging.getLogger("speech")


class Transcriber(Protocol):
    def transcribe(
        self, source: BinaryIO, stopped: Callable[[], bool]
    ) -> Transcript: ...


class Outcome(NamedTuple):
    status: int
    body: Dict[str, Any]


class Refused(Exception):
    def __init__(self, code: str, status: int) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


def configure_logging() -> None:
    logging.basicConfig(format="%(asctime)s %(levelname)s %(message)s")
    # Only this server's own lines: the form parser's warnings quote the
    # request, and faster-whisper describes the audio.
    logging.getLogger().setLevel(logging.ERROR)
    logging.getLogger("python_multipart").setLevel(logging.CRITICAL)
    log.setLevel(logging.INFO)


def _error(code: str, status: int) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


class _InMemory(MultiPartParser):
    # A recording is never written to disk, not even to /tmp.
    spool_max_size = MAX_BODY_BYTES + 1


async def read_upload(request: Request) -> BinaryIO:
    """The form's `file`, or Refused."""

    async def counted() -> AsyncIterator[bytes]:
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_BODY_BYTES:
                raise Refused("too_large", 413)
            yield chunk

    kind = request.headers.get("content-type", "")
    if kind.split(";")[0].strip().lower() != "multipart/form-data":
        raise Refused("invalid_request", 400)
    try:
        form = await _InMemory(
            request.headers, counted(), max_files=1, max_fields=20
        ).parse()
    except (Refused, ClientDisconnect):
        raise
    except Exception:  # noqa: BLE001 - the parsers have several error types
        raise Refused("invalid_request", 400) from None
    upload = form.get("file")
    if not isinstance(upload, UploadFile):
        raise Refused("invalid_request", 400)
    return upload.file


class Models:
    """The engine, loaded in the background by whoever asks first."""

    def __init__(self, factory: Callable[[], Transcriber]) -> None:
        self._factory = factory
        self._lock = threading.Lock()
        self._loading = False
        self.engine: Optional[Transcriber] = None

    def load(self) -> None:
        with self._lock:
            if self._loading or self.engine is not None:
                return
            self._loading = True
        threading.Thread(target=self._load, name="load", daemon=True).start()

    def _load(self) -> None:
        started = time.monotonic()
        try:
            self.engine = self._factory()
            log.info("models loaded in %.1fs", time.monotonic() - started)
        except Exception as err:  # noqa: BLE001 - the next request tries again
            log.error("models did not load: %s", type(err).__name__)
        finally:
            with self._lock:
                self._loading = False


def work(
    engine: Transcriber, source: BinaryIO, stop: Callable[[], bool], deadline: float
) -> Outcome:
    """One recording, in a worker thread. Never raises: an exception nobody
    collects (the caller has gone) would be logged with its message."""
    started = time.monotonic()

    def took() -> float:
        return time.monotonic() - started

    def stopped() -> bool:
        return stop() or time.monotonic() >= deadline

    try:
        t = engine.transcribe(source, stopped)
    except AudioError:
        log.info("unreadable audio, took=%.1fs", took())
        return Outcome(422, {"error": "unreadable_audio"})
    except Stopped:
        late = time.monotonic() >= deadline
        log.info("stopped (%s), took=%.1fs", "deadline" if late else "gone", took())
        return Outcome(504, {"error": "timeout"})
    except Exception as err:  # noqa: BLE001 - mapped to a code
        log.error("transcription failed: %s, took=%.1fs", type(err).__name__, took())
        return Outcome(500, {"error": "model_failed"})
    log.info(
        "transcribed audio=%.1fs speech=%.1fs languages=%s took=%.1fs",
        t.duration,
        t.speech_seconds,
        ",".join(f"{k}:{v:.1f}" for k, v in t.languages.items()) or "none",
        took(),
    )
    return Outcome(
        200,
        {"text": t.text, "language": t.language, "duration": round(t.duration, 1)},
    )


def create_app(
    engine_factory: Callable[[], Transcriber],
    token: Optional[str] = None,
    slots: int = 2,
    deadline_seconds: float = 1800.0,
    quick_seconds: float = QUICK_SECONDS,
    heartbeat_seconds: float = HEARTBEAT_SECONDS,
) -> FastAPI:
    slots = max(1, slots)
    free = threading.BoundedSemaphore(slots)
    pool = ThreadPoolExecutor(max_workers=slots, thread_name_prefix="speech")
    models = Models(engine_factory)
    closing = threading.Event()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        models.load()
        yield
        closing.set()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.exception_handler(HTTPException)
    async def no_such_route(_: Request, err: HTTPException) -> JSONResponse:
        return _error("not_found", err.status_code)

    @app.get("/healthz")
    async def healthz() -> Dict[str, bool]:
        return {
            "ok": True,
            "ready": models.engine is not None,
            "configured": bool(token),
        }

    @app.post("/v1/audio/transcriptions")
    async def transcriptions(request: Request) -> Response:
        if not token:
            return _error("not_configured", 503)
        auth = request.headers.get("authorization", "")
        given = auth[7:] if auth[:7].lower() == "bearer " else ""
        if not hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8")):
            return _error("unauthorized", 401)
        # A length that is missing or untrue is caught by read_upload.
        length = request.headers.get("content-length", "")
        if length.isdecimal() and int(length) > MAX_BODY_BYTES:
            return _error("too_large", 413)
        engine = models.engine
        if engine is None:
            models.load()
            return _error("loading", 503)
        if not free.acquire(blocking=False):
            return _error("busy", 503)

        deadline = time.monotonic() + deadline_seconds
        stop = threading.Event()

        def run(source: BinaryIO) -> Outcome:
            try:
                return work(
                    engine,
                    source,
                    lambda: stop.is_set() or closing.is_set(),
                    deadline,
                )
            finally:
                free.release()

        handed_over = False
        try:
            async with asyncio.timeout(deadline_seconds):
                source = await read_upload(request)
            future = asyncio.get_running_loop().run_in_executor(pool, run, source)
            handed_over = True
        except Refused as err:
            return _error(err.code, err.status)
        except TimeoutError:
            return _error("timeout", 504)
        except ClientDisconnect:
            return _error("gone", 400)  # nobody is left to read it
        finally:
            if not handed_over:
                free.release()
        del source

        # The body has been read, so the next thing to arrive is the hang-up.
        # Watched here and not in the stream, so that it is noticed before
        # the stream begins as well.
        async def hang_up() -> None:
            while (await request.receive())["type"] != "http.disconnect":
                pass
            stop.set()

        gone = asyncio.create_task(hang_up())
        future.add_done_callback(lambda _: gone.cancel())

        async def outcome_within(seconds: float) -> Optional[Outcome]:
            """The outcome, or None when it is not there yet."""
            left = deadline - time.monotonic()
            # asyncio.wait leaves the future alone when the time is up.
            await asyncio.wait({future}, timeout=max(0.0, min(seconds, left)))
            if future.done():
                return future.result()
            if time.monotonic() >= deadline:
                return Outcome(504, {"error": "timeout"})
            return None

        async def body() -> AsyncIterator[bytes]:
            while (late := await outcome_within(heartbeat_seconds)) is None:
                yield b" "
            yield json.dumps(late.body, ensure_ascii=False).encode("utf-8")

        quick = await outcome_within(quick_seconds)
        if quick is not None:
            return JSONResponse(quick.body, status_code=quick.status)
        return StreamingResponse(body(), media_type="application/json")

    return app


def _factory() -> Transcriber:
    from engine import Engine

    return Engine(
        models_dir=os.environ.get("SPEECH_MODELS_DIR", "/models"),
        threads=int(os.environ.get("SPEECH_THREADS", "8")),
    )


def build_from_env() -> FastAPI:
    configure_logging()
    return create_app(
        _factory,
        token=os.environ.get("SPEECH_SERVER_TOKEN") or None,
        slots=int(os.environ.get("SPEECH_SLOTS", "2")),
        deadline_seconds=float(os.environ.get("SPEECH_DEADLINE_SECONDS", "1800")),
    )
