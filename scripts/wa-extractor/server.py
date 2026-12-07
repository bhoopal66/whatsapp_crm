"""WhatsApp history extractor sidecar for Taamul Connect.

POST /extract  Authorization: Bearer <WA_EXTRACTOR_TOKEN>
               multipart/form-data: backup, source, key | key_file,
               wa_db?, media?, phone
            -> application/zip {chat.json, manifest.json, media/...}
GET /healthz   -> {"ok": true, "upstream": "66e0161"}

Returns ONE 1:1 chat, keyed <phone>@s.whatsapp.net: that chat plus any
@lid chat jid_map ties to the phone, merged under the phone jid (the
app's parser accepts no other key). Errors are {"error": "<code>"} and
nothing else.
README.md has the threat model and where each lock lives.
"""

from __future__ import annotations

import asyncio
import hmac
import html
import json
import logging
import os
import re
import secrets
import signal
import subprocess
import sys
import threading
import time
import zipfile
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse
from python_multipart.multipart import MultipartParser, parse_options_header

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
    want = want_jids(phone, lid_jids)
    return {jid: chat for jid, chat in chats.items() if jid in want}


def merge_lid_chats(chats: Dict[str, Any], phone: str) -> tuple:
    """File every kept @lid chat under <phone>@s.whatsapp.net, the only key
    the app's parser accepts (parse.ts, jidMatchesPhone). Call it after
    filter_chats: only LIDs jid_map ties to this phone are left by then.
    Messages are unioned; a LID message whose id the phone chat (or an
    earlier LID chat) already holds is kept as "lid:<id>", so nothing is
    dropped. The phone chat's metadata wins; with no phone chat, the first
    LID chat's (in sorted order, so the result is deterministic).
    Returns (chats, number of LID chats merged)."""
    phone_jid = f"{phone}@s.whatsapp.net"
    lids = sorted(j for j in chats if j != phone_jid)
    if not lids:
        return chats, 0
    base = chats.get(phone_jid) or chats[lids[0]]
    merged = {k: v for k, v in base.items() if k != "messages"}
    messages: Dict[str, Any] = dict(chats.get(phone_jid, {}).get("messages") or {})
    for jid in lids:
        for mid, msg in (chats[jid].get("messages") or {}).items():
            key = mid if mid not in messages else f"lid:{mid}"
            while key in messages:
                key = f"lid:{key}"
            messages[key] = msg
    merged["messages"] = messages
    return {phone_jid: merged}, len(lids)


def want_jids(phone: str, lid_jids: List[str]) -> set:
    want = {f"{phone}@s.whatsapp.net"}
    want.update(j for j in lid_jids if isinstance(j, str) and j.endswith("@lid"))
    return want


def filter_calls(calls: List[Any], phone: str, lid_jids: List[str]) -> List[Dict[str, Any]]:
    """The customer's call records, verbatim. Upstream keeps no jid on a
    call record, so the worker pairs each with its call_log jid; anything
    without one, or with anyone else's, is dropped (second layer)."""
    want = want_jids(phone, lid_jids)
    return [
        c["call"]
        for c in calls
        if isinstance(c, dict) and c.get("jid") in want and isinstance(c.get("call"), dict)
    ]


VCARD_HREF = re.compile(r'href="([^"]+)"')


def vcard_rel(msg: Dict[str, Any]) -> Optional[str]:
    """The vCards/... path a contact-card message links to, or None.
    Upstream sets data to an HTML link to the .vcf it wrote; the worker
    has already stripped the media root from it."""
    data = msg.get("data")
    if msg.get("mime") != "text/x-vcard" or not isinstance(data, str):
        return None
    m = VCARD_HREF.search(data)
    rel = safety.normalise_rel(html.unescape(m.group(1))) if m else None
    if not rel or not rel.startswith("vCards/") or not rel.endswith(".vcf"):
        return None
    return rel


def build_bundle(result: Dict[str, Any], job: Job, out_path: str) -> Dict[str, Any]:
    lid_jids = result.get("lid_jids") or []
    chats = filter_chats(result.get("chats") or {}, job.phone, lid_jids)
    if not chats:
        raise JobError("no_chat", 404)
    kept_jids = list(chats)
    chats, merged_lids = merge_lid_chats(chats, job.phone)
    calls = filter_calls(result.get("calls") or [], job.phone, lid_jids)
    media_root = result.get("media_root") or ""
    messages = 0
    found: Dict[str, str] = {}
    data_found = 0
    for chat in chats.values():
        for msg in (chat.get("messages") or {}).values():
            messages += 1
            card = vcard_rel(msg)
            if card and media_root:
                path = safety.regular_file_under(media_root, card)
                if path:
                    found[card] = path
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
            for jid in kept_jids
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
        "calls": len(calls),
        "merged_lids": merged_lids,
    }
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as z:
        z.writestr("chat.json", json.dumps(chats, ensure_ascii=False))
        z.writestr("calls.json", json.dumps(calls, ensure_ascii=False))
        z.writestr("manifest.json", json.dumps(manifest))
        for rel in sorted(found):
            z.write(found[rel], "media/" + rel, compress_type=zipfile.ZIP_STORED)
    return manifest


def kill_group(proc: subprocess.Popen) -> None:
    """SIGKILL the worker's whole process group: the worker runs in its own
    session (start_new_session), so this also reaches anything it started
    (upstream's crypt14 brute force runs a process pool), which would
    otherwise keep the decrypted data alive in /work. A group that is
    already gone is fine."""
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def run_upstream(
    job: Job,
    deadline: float,
    upstream_dir: str,
    on_start: Optional[Callable[[subprocess.Popen], None]] = None,
    decrypt_seconds: float = 120.0,
) -> Dict[str, Any]:
    """Run worker.py in a child process and read its result.

    The key goes over the child's stdin: never argv (visible in /proc),
    never the environment. The child's output is discarded. Past the
    deadline the child's whole process group is killed; it is killed
    again however the child ends, so nothing it started outlives the job.
    The worker bounds the decrypt step itself (decrypt_seconds)."""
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
        "decrypt_seconds": decrypt_seconds,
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
        start_new_session=True,
    )
    if on_start is not None:
        on_start(proc)  # the watchdog kills a child a lost request left behind
    try:
        proc.communicate(payload, timeout=max(1.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        kill_group(proc)
        proc.wait()
        raise JobError("timeout", 504)
    finally:
        del payload
        kill_group(proc)
    if proc.returncode != 0:
        code, status = EXIT_CODES.get(proc.returncode, ("internal", 500))
        raise JobError(code, status)
    with open(os.path.join(job.workdir, "out", "result.json"), encoding="utf-8") as f:
        return json.load(f)


Runner = Callable[[Job, float], Dict[str, Any]]
CHUNK = 1 << 20


class ClosingStream(StreamingResponse):
    """Closes its body generator however the send ends (done, client gone,
    cancelled), so the generator's finally (which releases the busy lock
    and wipes the work dir) always runs. An unstarted async generator
    skips its finally on aclose(), so on_close runs after it as well."""

    def __init__(self, body, on_close: Callable[[], None], **kw) -> None:
        super().__init__(body, **kw)
        self._on_close = on_close

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.body_iterator.aclose()
            self._on_close()


def create_app(
    token: Optional[str],
    work_root: str,
    deadline_seconds: float = 1200.0,
    runner: Optional[Runner] = None,
    upstream_dir: str = "/app/vendor",
    stale_margin_seconds: float = 120.0,
    upload_seconds: float = 900.0,
    decrypt_seconds: float = 120.0,
) -> FastAPI:
    busy = threading.Lock()
    # The job holding `busy`, as the watchdog sees it; `state` guards it and
    # the hand-back of `busy`, so a late cleanup and the watchdog never both
    # release.
    current: Dict[str, Any] = {}
    state = threading.Lock()

    def register_proc(job_id: str, proc: subprocess.Popen) -> None:
        with state:
            if current.get("id") == job_id:
                current["proc"] = proc

    run = runner or (
        lambda job, deadline: run_upstream(
            job, deadline, upstream_dir, on_start=lambda p: register_proc(job.id, p),
            decrypt_seconds=decrypt_seconds,
        )
    )
    os.makedirs(work_root, mode=0o700, exist_ok=True)

    def release_stale() -> bool:
        """Watchdog: a lock held past its phase's limit (the upload's, then
        the processing deadline) plus a margin belongs to a request that
        was lost (a client gone mid-response, a hung thread). Kill its
        child's process group, wipe its work dir, free the lock."""
        with state:
            if not current or time.monotonic() < current["until"] + stale_margin_seconds:
                return False
            proc = current.get("proc")
            if proc is not None and proc.poll() is None:
                kill_group(proc)
            safety.remove_tree(current["workdir"])
            released = current["released"]
            log.warning("job=%s watchdog released a stale lock", current["id"])
            current.clear()
            if not released.is_set():
                released.set()
                busy.release()
            return True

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
            if not (release_stale() and busy.acquire(blocking=False)):
                return _error("busy", 503)

        job_id = secrets.token_hex(8)
        workdir = os.path.join(work_root, job_id)
        started = time.monotonic()
        released = threading.Event()
        with state:
            current.clear()
            current.update(
                id=job_id, workdir=workdir, until=started + upload_seconds,
                released=released, proc=None,
            )

        def cleanup() -> None:
            # Idempotent; a job the watchdog already released leaves the
            # lock (now another job's) alone.
            safety.remove_tree(workdir)
            with state:
                if not released.is_set():
                    released.set()
                    if current.get("id") == job_id:
                        current.clear()
                    busy.release()

        async def send_bundle(path: str):
            try:
                with open(path, "rb") as f:
                    while chunk := await asyncio.to_thread(f.read, CHUNK):
                        yield chunk
            finally:
                cleanup()

        handed_off = False
        try:
            sweep()
            os.makedirs(os.path.join(workdir, "in"), mode=0o700)
            # The upload has its own limit: a stalled or slow body ends as
            # `timeout` and frees the lock; it never eats the processing time.
            try:
                texts, files = await asyncio.wait_for(
                    receive_form(request, os.path.join(workdir, "in")), upload_seconds
                )
            except asyncio.TimeoutError:
                raise JobError("timeout", 504) from None
            deadline = time.monotonic() + deadline_seconds
            with state:
                if current.get("id") == job_id:
                    current["until"] = deadline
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
            return ClosingStream(
                send_bundle(bundle), on_close=cleanup, media_type="application/zip",
                headers={
                    "Content-Disposition": 'attachment; filename="chat.zip"',
                    "Content-Length": str(os.path.getsize(bundle)),
                },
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
        upload_seconds=float(os.environ.get("WA_EXTRACTOR_UPLOAD_SECONDS", "900")),
        decrypt_seconds=float(os.environ.get("WA_EXTRACTOR_DECRYPT_SECONDS", "120")),
    )
