"""Tests for the speech sidecar's HTTP side, with a fake engine.

They run the app in a real uvicorn on loopback, because what matters here
(a hang-up, a body without a length, spaces that arrive one at a time) is
between the app and the socket. README.md, "Tests", has the command.
"""

from __future__ import annotations

import contextlib
import json
import logging
import socket
import threading
import time

import httpx
import pytest
import uvicorn

import server
from engine import AudioError, Stopped, Transcript

TOKEN = "t" * 40
AUTH = {"Authorization": f"Bearer {TOKEN}"}
PATH = "/v1/audio/transcriptions"
SAID = "the customer said something private"
DONE = Transcript(SAID, "en", 61.2345, 40.04, {"en": 30.0, "hi": 10.04})
WAIT = 5.0


class FakeEngine:
    """Answers at once, or (held) when `finish` is set. Once `stopped` says
    yes it notes that and ends only when `let_go` is set, as an engine in the
    middle of a turn does."""

    def __init__(self, result=DONE, error=None, held=False):
        self.result = result
        self.error = error
        self.held = held
        self.sources = []
        self.started = threading.Event()
        self.finish = threading.Event()
        self.saw_stop = threading.Event()
        self.let_go = threading.Event()

    def transcribe(self, source, stopped):
        self.sources.append(source)
        self.started.set()
        while self.held and not self.finish.wait(0.01):
            if stopped():
                self.saw_stop.set()
                self.let_go.wait(WAIT)
                raise Stopped
        if self.error:
            raise self.error
        return self.result


@contextlib.contextmanager
def serve(engine, *, factory=None, ready=True, **options):
    options.setdefault("token", TOKEN)
    app = server.create_app(factory or (lambda: engine), **options)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    web = uvicorn.Server(
        uvicorn.Config(
            app, log_config=None, access_log=False, timeout_graceful_shutdown=1
        )
    )
    thread = threading.Thread(target=web.run, kwargs={"sockets": [sock]})
    thread.start()
    url = f"http://127.0.0.1:{sock.getsockname()[1]}"
    try:
        with httpx.Client(base_url=url, timeout=WAIT, trust_env=False) as client:
            until(lambda: web.started)
            if ready:
                until(lambda: client.get("/healthz").json()["ready"])
            yield client
    finally:
        if isinstance(engine, FakeEngine):
            engine.finish.set()
            engine.let_go.set()
        web.should_exit = True
        thread.join(WAIT)
        sock.close()


def until(true, seconds=WAIT):
    end = time.monotonic() + seconds
    while not true():
        assert time.monotonic() < end, "waited too long"
        time.sleep(0.01)


def form(name="call.wav", data=b"RIFF....", field="file"):
    return {
        "files": {field: (name, data, "audio/wav")},
        "data": {"model": "whisper-1", "response_format": "verbose_json"},
    }


def ask(client, headers=AUTH, **kwargs):
    return client.post(PATH, headers=headers, **(kwargs or form()))


def is_error(res, status, code):
    assert (res.status_code, res.json()) == (status, {"error": code})


def raw_request(client, body, *, length=None, extra=b""):
    """A socket with a request written to it by hand."""
    sock = socket.create_connection((client.base_url.host, client.base_url.port), WAIT)
    size = len(body) if length is None else length
    head = (
        f"POST {PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n"
        f"Content-Type: multipart/form-data; boundary=b\r\n"
        f"Content-Length: {size}\r\n"
    )
    sock.sendall(head.encode() + extra + b"\r\n" + body)
    return sock


SMALL_FORM = (
    b'--b\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
    b"\r\nRIFF\r\n--b--\r\n"
)


# --- who may ask -----------------------------------------------------------


def test_no_token_configured_refuses_everything():
    with serve(FakeEngine(), token=None) as client:
        is_error(ask(client), 503, "not_configured")
        assert client.get("/healthz").json()["configured"] is False


@pytest.mark.parametrize(
    "headers",
    [{}, {"Authorization": "Bearer wrong"}, {"Authorization": f"Basic {TOKEN}"}],
)
def test_wrong_or_missing_token(headers):
    engine = FakeEngine()
    with serve(engine) as client:
        is_error(ask(client, headers), 401, "unauthorized")
    assert engine.sources == []


def test_the_token_is_checked_before_the_body_is_read():
    with serve(FakeEngine()) as client:
        address = (client.base_url.host, client.base_url.port)
        with socket.create_connection(address, WAIT) as sock:
            # A body is announced and never sent.
            sock.sendall(
                f"POST {PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: 999\r\n\r\n".encode()
            )
            assert sock.recv(100).startswith(b"HTTP/1.1 401")


# --- what is accepted ------------------------------------------------------


def test_a_quick_answer():
    engine = FakeEngine()
    with serve(engine) as client:
        res = ask(client, **form(data=b"RIFF1234"))
        assert res.status_code == 200
        assert res.json() == {"text": SAID, "language": "en", "duration": 61.2}
        assert res.content.startswith(b"{")
    assert engine.sources[0].read() == b"RIFF1234"


def test_nothing_said_is_an_empty_text():
    with serve(FakeEngine(Transcript("", None, 10.0, 0.0))) as client:
        assert ask(client).json() == {"text": "", "language": None, "duration": 10.0}


def test_text_is_sent_as_utf8():
    with serve(FakeEngine(Transcript("नमस्ते مرحبا", "hi", 1.0, 1.0))) as client:
        assert ask(client).json()["text"] == "नमस्ते مرحبا"


def test_a_large_recording_stays_in_memory():
    engine = FakeEngine()
    with serve(engine) as client:
        assert ask(client, **form(data=b"x" * (25 * 1024 * 1024))).status_code == 200
    # SpooledTemporaryFile writes a real file once it has rolled over.
    assert engine.sources[0]._rolled is False


def test_content_length_over_the_limit():
    with serve(FakeEngine()) as client:
        # Answered from the header alone: the body is not sent.
        with raw_request(client, b"", length=server.MAX_BODY_BYTES + 1) as sock:
            answer = sock.recv(1000)
        assert answer.startswith(b"HTTP/1.1 413")


def test_a_body_without_a_length_is_counted(monkeypatch):
    monkeypatch.setattr(server, "MAX_BODY_BYTES", 100_000)
    engine = FakeEngine()
    headers = {**AUTH, "Content-Type": "multipart/form-data; boundary=b"}
    start = SMALL_FORM.split(b"RIFF")[0]

    def chunks(count):
        yield start
        for _ in range(count):
            yield b"x" * 10_000
        yield b"\r\n--b--\r\n"

    with serve(engine, slots=1) as client:
        too_long = client.post(PATH, headers=headers, content=chunks(11))
        assert "content-length" not in too_long.request.headers
        is_error(too_long, 413, "too_large")
        assert engine.sources == []
        # And the slot it held is free again.
        assert client.post(PATH, headers=headers, content=chunks(2)).status_code == 200


@pytest.mark.parametrize(
    "request_",
    [
        {"json": {"file": "x"}},
        {"content": b""},
        {"data": {"model": "whisper-1"}},
        form(field="other"),
        {"files": {"file": (None, "not a file")}},
        {"content": b"junk", "type": "multipart/form-data"},
        {"content": b"junk", "type": "multipart/form-data; boundary=b"},
        {"content": SMALL_FORM[:-12], "type": "multipart/form-data; boundary=b"},
    ],
    ids=["json", "empty", "urlencoded", "no-file", "text-file", "no-boundary", "junk", "cut"],
)
def test_not_a_form_with_a_file(request_):
    kwargs = dict(request_)
    kind = kwargs.pop("type", None)
    headers = {**AUTH, "Content-Type": kind} if kind else AUTH
    with serve(FakeEngine(), slots=1) as client:
        is_error(ask(client, headers, **kwargs), 400, "invalid_request")
        assert ask(client).status_code == 200


def test_unreadable_audio():
    with serve(FakeEngine(error=AudioError("InvalidDataError"))) as client:
        is_error(ask(client), 422, "unreadable_audio")


def test_an_engine_failure_is_a_500():
    with serve(FakeEngine(error=RuntimeError(SAID)), slots=1) as client:
        is_error(ask(client), 500, "model_failed")
        is_error(ask(client), 500, "model_failed")  # not busy: the slot is free


def test_unknown_paths_have_the_same_error_shape():
    with serve(FakeEngine()) as client:
        is_error(client.get("/docs"), 404, "not_found")


# --- slots and loading -----------------------------------------------------


def test_busy_at_once_when_every_slot_is_taken():
    engine = FakeEngine(held=True)
    with serve(engine, slots=1) as client:
        with raw_request(client, SMALL_FORM):
            assert engine.started.wait(WAIT)
            asked = time.monotonic()
            is_error(ask(client), 503, "busy")
            assert time.monotonic() - asked < 1
            engine.finish.set()
            until(lambda: ask(client).status_code == 200)


def test_loading_then_ready():
    gate = threading.Event()
    engine = FakeEngine()

    def slow():
        gate.wait(WAIT)
        return engine

    with serve(engine, factory=slow, ready=False) as client:
        assert client.get("/healthz").json() == {
            "ok": True,
            "ready": False,
            "configured": True,
        }
        is_error(ask(client), 503, "loading")
        gate.set()
        until(lambda: client.get("/healthz").json()["ready"])
        assert ask(client).status_code == 200


def test_a_failed_load_is_tried_again_by_the_next_request(caplog):
    caplog.set_level(logging.INFO)
    engine = FakeEngine()
    tries = []

    def flaky():
        tries.append(1)
        if len(tries) == 1:
            raise OSError("/models/secret-path")
        return engine

    with serve(engine, factory=flaky, ready=False) as client:
        until(lambda: "models did not load: OSError" in caplog.text)
        time.sleep(0.05)
        assert len(tries) == 1
        is_error(ask(client), 503, "loading")
        until(lambda: client.get("/healthz").json()["ready"])
    assert len(tries) == 2
    assert "secret-path" not in caplog.text


# --- long calls ------------------------------------------------------------


def test_heartbeats_then_valid_json():
    engine = FakeEngine(held=True)
    with serve(engine, quick_seconds=0.05, heartbeat_seconds=0.05) as client:
        with client.stream("POST", PATH, headers=AUTH, **form()) as res:
            assert res.status_code == 200
            assert res.headers["content-type"] == "application/json"
            received = b""
            for chunk in res.iter_raw():
                received += chunk
                # The engine ends only after spaces have really arrived.
                if received == b"   ":
                    engine.finish.set()
    assert received.startswith(b"   ")
    assert json.loads(received)["text"] == SAID


@pytest.mark.parametrize(
    ("error", "code"),
    [(AudioError("x"), "unreadable_audio"), (RuntimeError(SAID), "model_failed")],
)
def test_an_error_after_the_stream_began(error, code):
    engine = FakeEngine(error=error, held=True)
    with serve(engine, quick_seconds=0.05, heartbeat_seconds=0.05) as client:
        with client.stream("POST", PATH, headers=AUTH, **form()) as res:
            assert res.status_code == 200
            engine.finish.set()
            assert json.loads(res.read()) == {"error": code}


@pytest.mark.parametrize("quick", [30.0, 0.05], ids=["quick-wait", "stream"])
def test_a_hang_up_stops_the_engine_and_the_slot_waits_for_it(quick):
    engine = FakeEngine(held=True)
    with serve(engine, slots=1, quick_seconds=quick, heartbeat_seconds=30) as client:
        sock = raw_request(client, SMALL_FORM)
        assert engine.started.wait(WAIT)
        if quick < 1:
            assert sock.recv(1000).startswith(b"HTTP/1.1 200")
        assert not engine.saw_stop.is_set()
        sock.close()
        assert engine.saw_stop.wait(2)
        is_error(ask(client), 503, "busy")
        engine.finish.set()
        engine.let_go.set()
        until(lambda: ask(client).status_code == 200)


def test_a_hang_up_during_the_upload_frees_the_slot():
    engine = FakeEngine()
    with serve(engine, slots=1) as client:
        # The server says 100 when it starts to read, so it has the slot.
        expect = b"Expect: 100-continue\r\n"
        sock = raw_request(client, b"", length=1000, extra=expect)
        assert sock.recv(1000).startswith(b"HTTP/1.1 100")
        is_error(ask(client), 503, "busy")
        sock.close()
        until(lambda: ask(client).status_code == 200)


@pytest.mark.parametrize("quick", [30.0, 0.05], ids=["quick-wait", "stream"])
def test_the_deadline_stops_the_engine_and_the_slot_waits_for_it(quick):
    engine = FakeEngine(held=True)
    with serve(
        engine, slots=1, quick_seconds=quick, heartbeat_seconds=30, deadline_seconds=0.4
    ) as client:
        res = ask(client)
        assert res.json() == {"error": "timeout"}
        assert res.status_code == (504 if quick > 1 else 200)
        assert engine.saw_stop.wait(2)
        is_error(ask(client), 503, "busy")
        engine.finish.set()
        engine.let_go.set()
        until(lambda: ask(client).status_code == 200)


def test_an_upload_that_stalls_ends_at_the_deadline():
    with serve(FakeEngine(), slots=1, deadline_seconds=0.3) as client:
        with raw_request(client, SMALL_FORM, length=1000) as sock:
            assert sock.recv(1000).startswith(b"HTTP/1.1 504")
        assert ask(client).status_code == 200


# --- what is written down --------------------------------------------------


@pytest.fixture
def real_logging():
    names = (None, "python_multipart", "speech")
    before = [(logging.getLogger(n), logging.getLogger(n).level) for n in names]
    server.configure_logging()
    yield
    for logger, level in before:
        logger.setLevel(level)


def test_one_line_per_request_with_numbers_only(real_logging, caplog):
    with serve(FakeEngine()) as client:
        caplog.clear()
        ask(client)
        lines = [r.getMessage() for r in caplog.records]
    assert len(lines) == 1
    assert lines[0].startswith(
        "transcribed audio=61.2s speech=40.0s languages=en:30.0,hi:10.0 took="
    )


def test_nothing_from_the_request_in_an_error_or_a_log(real_logging, caplog, capfd):
    secret = "Fatima-0501234567"
    answers = []
    outcomes = [
        None,
        AudioError(secret),
        RuntimeError(secret),
        Stopped(secret),
    ]
    for error in outcomes:
        with serve(FakeEngine(error=error)) as client:
            request = form(name=f"{secret}.wav", data=secret.encode())
            request["data"]["model"] = secret
            res = ask(client, {**AUTH, "X-Caller": secret}, **request)
            if error:
                answers.append(res.text)
    with serve(FakeEngine()) as client:
        answers.append(ask(client, {"Authorization": f"Bearer {secret}"}).text)
        answers.append(client.get(f"/{secret}").text)
        for kind, body in [
            (f"multipart/form-data; boundary={secret}", secret.encode()),
            ("multipart/form-data; boundary=b", b"--b" + secret.encode()),
            ("multipart/form-data; boundary=b", b"--b\r\n" + secret.encode() + b"\r\n\r\n"),
            (secret, secret.encode()),
        ]:
            res = ask(client, {**AUTH, "Content-Type": kind}, content=body)
            is_error(res, 400, "invalid_request")
            answers.append(res.text)
    printed = "".join(capfd.readouterr())
    for text in [*answers, caplog.text, printed]:
        assert secret not in text
        assert SAID not in text
        assert TOKEN not in text
    # Only this server's own lines: the form parser's warnings quote the body.
    assert {r.name for r in caplog.records} <= {"speech"}
