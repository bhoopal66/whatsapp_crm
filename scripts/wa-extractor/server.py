"""WhatsApp history extractor sidecar for Taamul Connect.

POST /extract  Authorization: Bearer <WA_EXTRACTOR_TOKEN>
               multipart/form-data: backup, source, key | key_file,
               wa_db?, media?, phone
            -> application/zip {chat.json, manifest.json, media/...}
GET /healthz   -> {"ok": true, "upstream": "66e0161"}

Returns ONE 1:1 chat: the one whose jid is <phone>@s.whatsapp.net (or the
LID upstream maps to it). Errors are {"error": "<code>"} and nothing else.
README.md has the threat model and where each lock lives.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import zipfile
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from python_multipart.multipart import MultipartParser, parse_options_header
from starlette.background import BackgroundTask

import netguard
import safety

UPSTREAM = "66e0161"
HERE = os.path.dirname(os.path.abspath(__file__))
WORKER = os.path.join(HERE, "worker.py")

FILE_LIMITS = {
    "backup": 1 << 30,
    "key_file": 1 << 10,
    "wa_db": 256 << 20,
    "media": 4 << 30,
}
TEXT_FIELDS = ("source", "key", "phone")
TEXT_LIMIT = 128
TOTAL_LIMIT = sum(FILE_LIMITS.values()) + (1 << 20)
SOURCES = ("android_crypt15", "android_crypt14", "android_crypt12", "android_plain")
PHONE_RE = re.compile(r"^[0-9]{6,15}$")
KEY_RE = re.compile(r"^[0-9a-fA-F]{64}$")

EXIT_CODES = {10: ("bad_key", 422), 11: ("bad_backup", 422), 12: ("bad_request", 400)}

log = logging.getLogger("wa-extractor")


class JobError(Exception):
    def __init__(self, code: str, status: int) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


@dataclass
class Job:
    id: str
    workdir: str
    source: str
    phone: str
    files: Dict[str, str]
    key_hex: Optional[str] = field(default=None, repr=False)


def configure_logging() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    # Upstream and tqdm never reach our logs (the worker's output is
    # discarded); the libraries we run in-process log at WARNING at most.
    for name in ("Whatsapp_Chat_Exporter", "python_multipart", "multipart"):
        logging.getLogger(name).setLevel(logging.WARNING)


def _error(code: str, status: int) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


def token_ok(header: str, token: Optional[str]) -> bool:
    if not token:
        return False
    given = header[7:] if header[:7].lower() == "bearer " else ""
    return hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8"))


async def receive_form(request: Request, inbox: str) -> tuple:
    """Stream the multipart body: files straight to 0600 files in inbox,
    each under its own cap; text fields into memory, capped."""
    ctype, params = parse_options_header(request.headers.get("content-type", ""))
    boundary = params.get(b"boundary")
    if ctype != b"multipart/form-data" or not boundary:
        raise JobError("bad_request", 400)

    texts: Dict[str, str] = {}
    files: Dict[str, str] = {}
    seen: set = set()
    state: Dict[str, Any] = {"headers": {}, "hname": b"", "hval": b"", "cur": None}
    failure: List[JobError] = []

    def fail(code: str, status: int) -> None:
        if not failure:
            failure.append(JobError(code, status))

    def on_part_begin() -> None:
        state.update(headers={}, hname=b"", hval=b"", cur=None)

    def on_header_field(data: bytes, start: int, end: int) -> None:
        state["hname"] += data[start:end]

    def on_header_value(data: bytes, start: int, end: int) -> None:
        state["hval"] += data[start:end]

    def on_header_end() -> None:
        state["headers"][state["hname"].lower()] = state["hval"]
        state["hname"], state["hval"] = b"", b""

    def on_headers_finished() -> None:
        _, opts = parse_options_header(state["headers"].get(b"content-disposition", b""))
        name = opts.get(b"name", b"").decode("latin-1")
        if name in seen or name not in FILE_LIMITS and name not in TEXT_FIELDS:
            fail("bad_request", 400)
            return
        seen.add(name)
        if name in FILE_LIMITS:
            path = os.path.join(inbox, name)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            state["cur"] = {"name": name, "fh": os.fdopen(fd, "wb"), "n": 0}
            files[name] = path
        else:
            state["cur"] = {"name": name, "buf": bytearray(), "n": 0}

    def on_part_data(data: bytes, start: int, end: int) -> None:
        cur = state["cur"]
        if cur is None or failure:
            return
        cur["n"] += end - start
        limit = FILE_LIMITS.get(cur["name"], TEXT_LIMIT)
        if cur["n"] > limit:
            fail("too_large", 413)
            return
        if "fh" in cur:
            cur["fh"].write(data[start:end])
        else:
            cur["buf"] += data[start:end]

    def on_part_end() -> None:
        cur = state["cur"]
        if cur is None:
            return
        if "fh" in cur:
            cur["fh"].close()
        else:
            try:
                texts[cur["name"]] = cur["buf"].decode("utf-8").strip()
            except UnicodeDecodeError:
                fail("bad_request", 400)
        state["cur"] = None

    parser = MultipartParser(
        boundary,
        {
            "on_part_begin": on_part_begin,
            "on_header_field": on_header_field,
            "on_header_value": on_header_value,
            "on_header_end": on_header_end,
            "on_headers_finished": on_headers_finished,
            "on_part_data": on_part_data,
            "on_part_end": on_part_end,
        },
    )
    total = 0
    try:
        async for chunk in request.stream():
            total += len(chunk)
            if total > TOTAL_LIMIT:
                fail("too_large", 413)
            if failure:
                break
            parser.write(chunk)
            if failure:
                break
        else:
            parser.finalize()
    except JobError:
        raise
    except Exception:  # noqa: BLE001 - malformed multipart
        fail("bad_request", 400)
    finally:
        cur = state["cur"]
        if cur is not None and "fh" in cur:
            cur["fh"].close()
    if failure:
        raise failure[0]
    return texts, files


def validate(job_id: str, workdir: str, texts: Dict[str, str], files: Dict[str, str]) -> Job:
    source = texts.get("source", "")
    phone = texts.get("phone", "")
    key = texts.get("key") or None
    if source not in SOURCES or not PHONE_RE.match(phone) or "backup" not in files:
        raise JobError("bad_request", 400)
    if source == "android_plain":
        if key or "key_file" in files:
            raise JobError("bad_request", 400)
    elif key is not None:
        if not KEY_RE.match(key) or source != "android_crypt15" or "key_file" in files:
            raise JobError("bad_request", 400)
    elif "key_file" not in files:
        raise JobError("bad_request", 400)
    return Job(job_id, workdir, source, phone, files, key)


def filter_chats(chats: Dict[str, Any], phone: str, lid_jids: List[str]) -> Dict[str, Any]:
    """Only the customer's 1:1 chat: never a group, broadcast or anyone else.
    Upstream's --include filter matches the digits anywhere (groups the
    number posted in, longer numbers), so this is the filter that counts."""
    want = {f"{phone}@s.whatsapp.net"}
    want.update(j for j in lid_jids if isinstance(j, str) and j.endswith("@lid"))
    return {jid: chat for jid, chat in chats.items() if jid in want}


def build_bundle(result: Dict[str, Any], job: Job, out_path: str) -> Dict[str, Any]:
    chats = filter_chats(result.get("chats") or {}, job.phone, result.get("lid_jids") or [])
    if not chats:
        raise JobError("no_chat", 404)
    media_root = result.get("media_root") or ""
    messages = 0
    found: Dict[str, str] = {}
    data_found = 0
    for chat in chats.values():
        for msg in (chat.get("messages") or {}).values():
            messages += 1
            for fld in ("data", "thumb"):
                value = msg.get(fld)
                if fld == "data" and not msg.get("media"):
                    continue
                rel = safety.normalise_rel(value) if isinstance(value, str) else None
                if not rel or not media_root:
                    continue
                path = safety.regular_file_under(media_root, rel)
                if path:
                    if fld == "data" and rel not in found:
                        data_found += 1
                    found[rel] = path
    missing = sorted(
        {
            rel
            for jid in chats
            for rel in (result.get("missing") or {}).get(jid, [])
            if safety.normalise_rel(rel)
        }
    )
    manifest = {
        "upstream": UPSTREAM,
        "jids": sorted(chats),
        "messages": messages,
        "media_found": data_found,
        "media_missing": missing,
    }
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as z:
        z.writestr("chat.json", json.dumps(chats, ensure_ascii=False))
        z.writestr("manifest.json", json.dumps(manifest))
        for rel in sorted(found):
            z.write(found[rel], "media/" + rel, compress_type=zipfile.ZIP_STORED)
    return manifest


def run_upstream(job: Job, deadline: float, upstream_dir: str) -> Dict[str, Any]:
    """Run worker.py in a child process and read its result.

    The key goes over the child's stdin: never argv (visible in /proc),
    never the environment. The child's output is discarded. Past the
    deadline the child is killed."""
    spec = {
        "workdir": job.workdir,
        "upstream_dir": upstream_dir,
        "source": job.source,
        "phone": job.phone,
        "backup": job.files["backup"],
        "key_file": job.files.get("key_file"),
        "wa_db": job.files.get("wa_db"),
        "media_zip": job.files.get("media"),
        "key_hex": job.key_hex,
    }
    payload = json.dumps(spec).encode("utf-8")
    del spec
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": job.workdir,
        "TMPDIR": job.workdir,
        "TQDM_DISABLE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "LANG": "C.UTF-8",
    }
    proc = subprocess.Popen(
        [sys.executable, "-I", WORKER],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=job.workdir,
        env=env,
        close_fds=True,
    )
    try:
        proc.communicate(payload, timeout=max(1.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise JobError("timeout", 504)
    finally:
        del payload
    if proc.returncode != 0:
        code, status = EXIT_CODES.get(proc.returncode, ("internal", 500))
        raise JobError(code, status)
    with open(os.path.join(job.workdir, "out", "result.json"), encoding="utf-8") as f:
        return json.load(f)


Runner = Callable[[Job, float], Dict[str, Any]]


def create_app(
    token: Optional[str],
    work_root: str,
    deadline_seconds: float = 1200.0,
    runner: Optional[Runner] = None,
    upstream_dir: str = "/app/vendor",
) -> FastAPI:
    run = runner or (lambda job, deadline: run_upstream(job, deadline, upstream_dir))
    busy = threading.Lock()
    os.makedirs(work_root, mode=0o700, exist_ok=True)

    def sweep() -> None:
        # Only ever called while holding `busy`: nothing else is in flight.
        for name in os.listdir(work_root):
            safety.remove_tree(os.path.join(work_root, name))

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/healthz")
    async def healthz() -> Dict[str, Any]:
        return {"ok": True, "upstream": UPSTREAM}

    @app.post("/extract")
    async def extract(request: Request):
        if not token_ok(request.headers.get("authorization", ""), token):
            return _error("unauthorized", 401)
        length = request.headers.get("content-length")
        if length is not None and (not length.isdigit() or int(length) > TOTAL_LIMIT):
            return _error("too_large", 413)
        if not busy.acquire(blocking=False):
            return _error("busy", 503)

        job_id = secrets.token_hex(8)
        workdir = os.path.join(work_root, job_id)
        started = time.monotonic()
        deadline = started + deadline_seconds
        released = threading.Event()

        def cleanup() -> None:
            safety.remove_tree(workdir)
            if not released.is_set():
                released.set()
                busy.release()

        handed_off = False
        try:
            sweep()
            os.makedirs(os.path.join(workdir, "in"), mode=0o700)
            texts, files = await receive_form(request, os.path.join(workdir, "in"))
            job = validate(job_id, workdir, texts, files)
            del texts
            in_bytes = sum(os.path.getsize(p) for p in files.values())
            result = await asyncio.to_thread(run, job, deadline)
            job.key_hex = None
            bundle = os.path.join(workdir, "bundle.zip")
            manifest = await asyncio.to_thread(build_bundle, result, job, bundle)
            del result
            log.info(
                "job=%s ok in_bytes=%d out_bytes=%d messages=%d media=%d ms=%d",
                job_id, in_bytes, os.path.getsize(bundle), manifest["messages"],
                manifest["media_found"], int((time.monotonic() - started) * 1000),
            )
            handed_off = True
            return FileResponse(
                bundle, media_type="application/zip", filename="chat.zip",
                background=BackgroundTask(cleanup),
            )
        except JobError as err:
            log.info("job=%s error=%s ms=%d", job_id, err.code,
                     int((time.monotonic() - started) * 1000))
            return _error(err.code, err.status)
        except Exception as err:  # noqa: BLE001
            log.error("job=%s error=internal type=%s", job_id, type(err).__name__)
            return _error("internal", 500)
        finally:
            if not handed_off:
                cleanup()

    return app


def build_from_env() -> FastAPI:
    netguard.install()
    configure_logging()
    return create_app(
        token=os.environ.get("WA_EXTRACTOR_TOKEN") or None,
        work_root=os.environ.get("WA_EXTRACTOR_WORK_DIR", "/work"),
        deadline_seconds=float(os.environ.get("WA_EXTRACTOR_DEADLINE_SECONDS", "1200")),
        upstream_dir=os.environ.get("WA_EXTRACTOR_UPSTREAM_DIR", "/app/vendor"),
    )
