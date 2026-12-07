"""Tests for the WhatsApp extractor sidecar. No real backup, no network:
the upstream run is stubbed behind create_app(runner=...), or Popen is
faked to check what the real run_upstream hands the child.

    python3 -m venv .venv && .venv/bin/pip install -r requirements.txt \
      && .venv/bin/pip install -r requirements-dev.txt
    .venv/bin/python -m pytest -q
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import signal
import stat
import subprocess
import sys
import threading
import time
import zipfile

import httpx
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import safety  # noqa: E402
import server  # noqa: E402

TOKEN = "t" * 40
PHONE = "971501234567"
KEY = "ab" * 32
JID = f"{PHONE}@s.whatsapp.net"


def chat(name, n=1):
    return {
        "name": name,
        "type": "android",
        "messages": {
            str(i): {"key_id": f"K{name}{i}", "data": f"hello {i}", "media": False}
            for i in range(n)
        },
    }


def fake_result(media_root=""):
    return {
        "chats": {
            JID: chat("customer", 2),
            "120363000000000000@g.us": chat("group", 3),
            f"{PHONE}9@s.whatsapp.net": chat("other", 1),
            "000000000000000": chat("calls", 1),
        },
        "lid_jids": [],
        "missing": {JID: ["Media/x.jpg"], "120363000000000000@g.us": ["Media/g.jpg"]},
        "media_root": media_root,
    }


def make_client(tmp_path, runner=None, token=TOKEN, **kw):
    work = tmp_path / "work"
    app = server.create_app(
        token=token, work_root=str(work), runner=runner or (lambda job, d: fake_result()), **kw
    )
    return TestClient(app), work


def post(client, token=TOKEN, fields=None, files=None):
    data = {"source": "android_crypt15", "key": KEY, "phone": PHONE}
    data.update(fields or {})
    data = {k: v for k, v in data.items() if v is not None}
    up = {"backup": ("msgstore.db.crypt15", b"x" * 100)}
    up.update(files or {})
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return client.post("/extract", data=data, files=up, headers=headers)


# --- auth -----------------------------------------------------------------


def test_missing_and_wrong_token_401(tmp_path):
    client, _ = make_client(tmp_path)
    assert post(client, token=None).status_code == 401
    r = post(client, token="wrong")
    assert r.status_code == 401 and r.json() == {"error": "unauthorized"}


def test_unset_token_always_401(tmp_path):
    client, _ = make_client(tmp_path, token=None)
    assert post(client, token=TOKEN).status_code == 401
    assert post(client, token="").status_code == 401


def test_healthz_no_auth(tmp_path):
    client, _ = make_client(tmp_path)
    assert client.get("/healthz").json() == {"ok": True, "upstream": "66e0161"}


# --- limits ---------------------------------------------------------------


def test_busy_503_at_once(tmp_path):
    entered, release = threading.Event(), threading.Event()

    def slow(job, deadline):
        entered.set()
        release.wait(10)
        return fake_result()

    client, _ = make_client(tmp_path, runner=slow)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", post(client)))
    t.start()
    assert entered.wait(10)
    second = post(client)
    release.set()
    t.join(10)
    assert second.status_code == 503 and second.json() == {"error": "busy"}
    assert out["r"].status_code == 200


def test_too_large_413(tmp_path, monkeypatch):
    monkeypatch.setitem(server.FILE_LIMITS, "backup", 50)
    client, work = make_client(tmp_path)
    r = post(client)
    assert r.status_code == 413 and r.json() == {"error": "too_large"}
    assert os.listdir(work) == []


def test_too_large_content_length(tmp_path):
    client, _ = make_client(tmp_path)
    r = client.post(
        "/extract",
        content=b"x",
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Content-Length": str(server.TOTAL_LIMIT + 1),
            "Content-Type": "multipart/form-data; boundary=x",
        },
    )
    assert r.status_code == 413


@pytest.mark.parametrize(
    "fields",
    [
        {"phone": "12345"},
        {"phone": "97150' OR 1=1"},
        {"source": "ios"},
        {"key": "zz" * 32},
        {"key": None},
        {"source": "android_plain"},  # a key with a plain db
        {"extra": "1"},
    ],
)
def test_bad_request_400(tmp_path, fields):
    client, _ = make_client(tmp_path)
    r = post(client, fields=fields)
    assert r.status_code == 400 and r.json() == {"error": "bad_request"}


# --- the phone filter -----------------------------------------------------


def read_zip(resp):
    return zipfile.ZipFile(io.BytesIO(resp.content))


def test_only_the_one_chat_comes_back(tmp_path):
    client, _ = make_client(tmp_path)
    r = post(client)
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    z = read_zip(r)
    chats = json.loads(z.read("chat.json"))
    assert list(chats) == [JID]
    manifest = json.loads(z.read("manifest.json"))
    assert manifest == {
        "upstream": "66e0161",
        "jids": [JID],
        "messages": 2,
        "media_found": 0,
        "media_missing": ["Media/x.jpg"],
        "calls": 0,
        "merged_lids": 0,
    }
    assert json.loads(z.read("calls.json")) == []


def test_filter_chats_unit():
    chats = fake_result()["chats"]
    chats["abc@lid"] = chat("lid")
    chats["zzz@lid"] = chat("otherlid")
    assert list(server.filter_chats(chats, PHONE, [])) == [JID]
    assert sorted(server.filter_chats(chats, PHONE, ["abc@lid", "120363000000000000@g.us"])) == [
        JID,
        "abc@lid",
    ]


# --- LID chats: filed under the phone jid ----------------------------------

LID = "123456789012345@lid"


def lid_chat(name, ids):
    return {
        "name": name,
        "type": "android",
        "messages": {i: {"key_id": f"K{name}{i}", "data": name, "media": False} for i in ids},
    }


def extract_chats(tmp_path, res):
    client, _ = make_client(tmp_path, runner=lambda j, d: res)
    r = post(client)
    assert r.status_code == 200, r.text
    z = read_zip(r)
    chats = json.loads(z.read("chat.json"))
    assert list(chats) == [JID]  # the one key the app's parser accepts
    manifest = json.loads(z.read("manifest.json"))
    assert manifest["jids"] == [JID]
    assert LID not in z.read("manifest.json").decode("utf-8")
    return chats[JID], manifest


def test_lid_only_customer_is_filed_under_the_phone(tmp_path):
    res = fake_result()
    del res["chats"][JID]
    res["chats"][LID] = lid_chat("lidname", ["7", "8"])
    res["lid_jids"] = [LID]
    got, manifest = extract_chats(tmp_path, res)
    assert got["name"] == "lidname"
    assert sorted(got["messages"]) == ["7", "8"]
    assert manifest["merged_lids"] == 1 and manifest["messages"] == 2


def test_phone_and_lid_chats_are_unioned(tmp_path):
    res = fake_result()
    res["chats"][LID] = lid_chat("lidname", ["7", "8"])
    res["lid_jids"] = [LID]
    got, manifest = extract_chats(tmp_path, res)
    assert got["name"] == "customer"  # the phone chat's metadata wins
    assert sorted(got["messages"]) == ["0", "1", "7", "8"]
    assert manifest["merged_lids"] == 1 and manifest["messages"] == 4


def test_colliding_lid_message_id_is_kept_rekeyed(tmp_path):
    res = fake_result()
    res["chats"][LID] = lid_chat("lidname", ["1", "9"])
    res["lid_jids"] = [LID]
    got, manifest = extract_chats(tmp_path, res)
    assert sorted(got["messages"]) == ["0", "1", "9", "lid:1"]
    assert got["messages"]["1"]["key_id"] == "Kcustomer1"
    assert got["messages"]["lid:1"]["key_id"] == "Klidname1"
    assert manifest["messages"] == 4


def test_unmapped_lid_chat_is_dropped(tmp_path):
    res = fake_result()
    res["chats"][LID] = lid_chat("lidname", ["7"])
    res["chats"]["999999999999999@lid"] = lid_chat("stranger", ["5"])
    res["lid_jids"] = [LID]
    got, manifest = extract_chats(tmp_path, res)
    assert sorted(got["messages"]) == ["0", "1", "7"]
    assert "stranger" not in json.dumps(got)
    assert manifest["merged_lids"] == 1


def test_group_is_dropped_even_if_listed_as_lid(tmp_path):
    res = fake_result()
    res["lid_jids"] = ["120363000000000000@g.us"]
    got, manifest = extract_chats(tmp_path, res)
    assert sorted(got["messages"]) == ["0", "1"]
    assert "group" not in json.dumps(got)
    assert manifest["merged_lids"] == 0 and manifest["messages"] == 2


def test_no_chat_404(tmp_path):
    client, _ = make_client(tmp_path, runner=lambda j, d: {"chats": {"1@g.us": chat("g")}})
    assert post(client).json() == {"error": "no_chat"}


def test_media_only_when_referenced(tmp_path):
    root = tmp_path / "media"
    (root / "Media" / "Images").mkdir(parents=True)
    (root / "Media" / "Images" / "mine.jpg").write_bytes(b"MINE")
    (root / "Media" / "Images" / "group.jpg").write_bytes(b"GROUP")
    (root / "Media" / "Images" / "loose.jpg").write_bytes(b"LOOSE")
    os.symlink("/etc/passwd", root / "Media" / "link.jpg")
    res = fake_result(str(root))
    res["chats"][JID]["messages"]["0"].update(media=True, data="Media/Images/mine.jpg")
    res["chats"][JID]["messages"]["1"].update(media=True, data="Media/link.jpg")
    res["chats"]["120363000000000000@g.us"]["messages"]["0"].update(
        media=True, data="Media/Images/group.jpg"
    )
    client, _ = make_client(tmp_path, runner=lambda j, d: res)
    z = read_zip(post(client))
    assert sorted(n for n in z.namelist() if n.startswith("media/")) == [
        "media/Media/Images/mine.jpg"
    ]
    assert z.read("media/Media/Images/mine.jpg") == b"MINE"
    assert json.loads(z.read("manifest.json"))["media_found"] == 1


# --- zip safety -----------------------------------------------------------


def zip_with(tmp_path, name, mode=None):
    path = tmp_path / "m.zip"
    with zipfile.ZipFile(path, "w") as z:
        info = zipfile.ZipInfo(name)
        if mode is not None:
            info.external_attr = mode << 16
        z.writestr(info, b"data")
    return zipfile.ZipFile(path)


@pytest.mark.parametrize(
    "name,mode",
    [
        ("../x", None),
        ("Media/../../x", None),
        ("/etc/passwd", None),
        ("C:/x", None),
        ("link", stat.S_IFLNK | 0o777),
        ("dev", stat.S_IFCHR | 0o600),
    ],
)
def test_zip_refuses_unsafe_entries(tmp_path, name, mode):
    with pytest.raises(safety.UnsafeArchive):
        safety.index_zip(zip_with(tmp_path, name, mode))


def test_zip_caps(tmp_path, monkeypatch):
    monkeypatch.setattr(safety, "MAX_ZIP_ENTRIES", 0)
    with pytest.raises(safety.UnsafeArchive):
        safety.index_zip(zip_with(tmp_path, "ok.jpg"))
    path = tmp_path / "bomb.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("zeros.bin", b"\0" * (8 << 20))
    monkeypatch.setattr(safety, "MAX_ZIP_ENTRIES", 10)
    with pytest.raises(safety.UnsafeArchive):
        safety.index_zip(zipfile.ZipFile(path))


def test_zip_ok_entry(tmp_path):
    idx = safety.index_zip(zip_with(tmp_path, "WhatsApp/Media/a.jpg", stat.S_IFREG | 0o644))
    assert list(idx) == ["WhatsApp/Media/a.jpg"]


@pytest.mark.parametrize(
    "mode",
    [
        None,  # DOS/Windows writers: no unix mode at all
        0o600,  # zipfile.writestr with a bare name: permissions, no type
        0o644,
    ],
)
def test_zip_accepts_entries_with_no_file_type(tmp_path, mode):
    path = tmp_path / "plain.zip"
    with zipfile.ZipFile(path, "w") as z:
        if mode == 0o600:
            z.writestr("WhatsApp/Media/a.jpg", b"data")  # stores 0o600 << 16
        else:
            info = zipfile.ZipInfo("WhatsApp/Media/a.jpg")
            if mode is not None:
                info.external_attr = mode << 16
            z.writestr(info, b"data")
    zf = zipfile.ZipFile(path)
    assert stat.S_IFMT(zf.infolist()[0].external_attr >> 16) == 0
    idx = safety.index_zip(zf)
    assert list(idx) == ["WhatsApp/Media/a.jpg"]
    dest = safety.extract_one(zf, idx["WhatsApp/Media/a.jpg"], str(tmp_path / "out"), "a.jpg")
    with open(dest, "rb") as f:
        assert f.read() == b"data"


# --- the network guard ----------------------------------------------------


def test_network_guard_blocks_outbound():
    code = (
        "import sys; sys.path.insert(0, %r); import netguard, socket, urllib.request\n"
        "netguard.install()\n"
        "for f in (lambda: socket.create_connection(('example.com', 80)),\n"
        "          lambda: urllib.request.urlopen('http://example.com'),\n"
        "          lambda: socket.getaddrinfo('example.com', 443)):\n"
        "    try:\n"
        "        f(); print('LEAK'); sys.exit(1)\n"
        "    except netguard.NetworkBlocked:\n"
        "        pass\n"
        "socket.getaddrinfo('127.0.0.1', 80)\n"
        "print('BLOCKED')\n"
    ) % os.path.dirname(os.path.abspath(server.__file__))
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30)
    assert out.stdout.strip() == "BLOCKED", out.stderr


# --- the key never on argv or in logs; the work dir always goes -----------


class FakeProc:
    calls = []

    def __init__(self, argv, **kw):
        self.argv, self.kw, self.returncode = argv, kw, None
        FakeProc.calls.append(self)

    def communicate(self, data, timeout=None):
        self.input = data
        spec = json.loads(data)
        out = os.path.join(spec["workdir"], "out")
        os.makedirs(out)
        with open(os.path.join(out, "result.json"), "w") as f:
            json.dump(fake_result(), f)
        self.returncode = FakeProc.exit_code
        return None, None

    def kill(self):
        pass

    def wait(self):
        return self.returncode


@pytest.mark.parametrize("exit_code,status", [(0, 200), (10, 422), (11, 422), (3, 500)])
def test_key_never_on_argv_env_or_logs(tmp_path, monkeypatch, caplog, exit_code, status):
    FakeProc.calls, FakeProc.exit_code = [], exit_code
    monkeypatch.setattr(server.subprocess, "Popen", FakeProc)
    monkeypatch.setattr(server, "kill_group", lambda proc: proc.kill())  # no real group
    work = tmp_path / "work"
    client = TestClient(server.create_app(token=TOKEN, work_root=str(work)))
    with caplog.at_level(logging.DEBUG):
        r = post(client)
    assert r.status_code == status
    (proc,) = FakeProc.calls
    assert KEY not in " ".join(proc.argv)
    assert all(KEY not in v and PHONE not in v for v in proc.kw["env"].values())
    assert proc.kw["stdout"] is subprocess.DEVNULL and proc.kw["stderr"] is subprocess.DEVNULL
    assert proc.kw["start_new_session"] is True  # its own group: killed whole
    assert json.loads(proc.input)["key_hex"] == KEY  # over the pipe only
    for rec in caplog.records:
        assert KEY not in rec.getMessage() and PHONE not in rec.getMessage()
    if status != 200:
        assert set(r.json()) == {"error"}
    assert os.listdir(work) == []


def test_timeout_504(tmp_path):
    def late(job, deadline):
        raise server.JobError("timeout", 504)

    client, work = make_client(tmp_path, runner=late)
    assert post(client).json() == {"error": "timeout"}
    assert os.listdir(work) == []


def test_workdir_gone_after_success_and_failure(tmp_path):
    seen = []

    def runner(job, deadline):
        seen.append(job.workdir)
        assert os.path.isfile(job.files["backup"])
        assert stat.S_IMODE(os.stat(job.files["backup"]).st_mode) == 0o600
        if len(seen) == 2:
            raise RuntimeError("upstream text that must not leak: hello 0")
        return fake_result()

    client, work = make_client(tmp_path, runner=runner)
    assert post(client).status_code == 200
    assert not os.path.exists(seen[0])
    r = post(client)
    assert r.status_code == 500 and r.json() == {"error": "internal"}
    assert not os.path.exists(seen[1])
    assert os.listdir(work) == []


def test_key_file_written_0600(tmp_path):
    seen = {}

    def runner(job, deadline):
        seen["mode"] = stat.S_IMODE(os.stat(job.files["key_file"]).st_mode)
        seen["key_hex"] = job.key_hex
        return fake_result()

    client, _ = make_client(tmp_path, runner=runner)
    r = post(
        client,
        fields={"source": "android_crypt14", "key": None},
        files={"key_file": ("key", b"k" * 158)},
    )
    assert r.status_code == 200
    assert seen == {"mode": 0o600, "key_hex": None}


# --- the busy lock is always released ---------------------------------------


def asgi_post_then_vanish(app, gone_at):
    """POST /extract straight through ASGI; the client vanishes when the
    server sends `gone_at` (TestClient always reads to the end)."""
    req = httpx.Request(
        "POST", "http://t/extract",
        data={"source": "android_crypt15", "key": KEY, "phone": PHONE},
        files={"backup": ("b", b"x" * 100)},
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    body = req.read()
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1", "method": "POST", "scheme": "http",
        "path": "/extract", "raw_path": b"/extract", "query_string": b"",
        "root_path": "", "client": ("t", 1), "server": ("t", 80),
        "headers": [(k.lower().encode(), v.encode()) for k, v in req.headers.items()],
    }
    pending = [{"type": "http.request", "body": body, "more_body": False}]

    async def receive():
        return pending.pop() if pending else {"type": "http.disconnect"}

    async def send(message):
        if message["type"] == gone_at:
            raise OSError("client gone")

    with pytest.raises(Exception):
        asyncio.run(app(scope, receive, send))


@pytest.mark.parametrize("gone_at", ["http.response.start", "http.response.body"])
def test_client_disconnect_releases_lock_and_workdir(tmp_path, gone_at):
    work = tmp_path / "work"
    app = server.create_app(token=TOKEN, work_root=str(work), runner=lambda j, d: fake_result())
    asgi_post_then_vanish(app, gone_at)
    assert os.listdir(work) == []
    assert post(TestClient(app)).status_code == 200  # not 503 busy


class HangProc:
    """The first child hangs until killed; later ones succeed."""

    calls = []

    def __init__(self, argv, **kw):
        self.killed, self.returncode = threading.Event(), None
        self.first = not HangProc.calls
        HangProc.calls.append(self)

    def communicate(self, data, timeout=None):
        if self.first:
            HangProc.entered.set()
            self.killed.wait(10)
            self.returncode = -9
            return None, None
        out = os.path.join(json.loads(data)["workdir"], "out")
        os.makedirs(out)
        with open(os.path.join(out, "result.json"), "w") as f:
            json.dump(fake_result(), f)
        self.returncode = 0
        return None, None

    def poll(self):
        return self.returncode

    def kill(self):
        self.killed.set()

    def wait(self):
        return self.returncode


def test_watchdog_frees_a_stale_lock(tmp_path, monkeypatch):
    HangProc.calls, HangProc.entered = [], threading.Event()
    monkeypatch.setattr(server.subprocess, "Popen", HangProc)
    monkeypatch.setattr(server, "kill_group", lambda proc: proc.kill())  # no real group
    work = tmp_path / "work"
    app = server.create_app(
        token=TOKEN, work_root=str(work), deadline_seconds=0.5, stale_margin_seconds=0
    )
    client = TestClient(app)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", post(client)))
    t.start()
    assert HangProc.entered.wait(10)
    assert post(client).json() == {"error": "busy"}  # not stale yet
    time.sleep(0.6)
    assert post(client).status_code == 200  # watchdog: child killed, lock freed
    assert HangProc.calls[0].killed.is_set()
    t.join(10)
    assert out["r"].json() == {"error": "internal"}
    # The stale job's late cleanup must not release a lock it lost.
    assert post(client).status_code == 200
    assert os.listdir(work) == []


REAL_POPEN = subprocess.Popen


class GroupProc:
    """A real child in its own session. The first one starts a child of its
    own and sleeps, and its communicate never returns while the test runs
    (the request is lost: no timeout fires, only the watchdog can end it).
    Later ones answer like a worker that succeeded."""

    calls = []

    def __init__(self, argv, **kw):
        assert kw["start_new_session"] is True
        self.first = not GroupProc.calls
        GroupProc.calls.append(self)
        script = GroupProc.hang if self.first else GroupProc.done
        self._p = REAL_POPEN([sys.executable, str(script)], **kw)
        self.pid = self._p.pid

    @property
    def returncode(self):
        return self._p.returncode

    def communicate(self, data, timeout=None):
        if self.first:
            GroupProc.entered.set()
            GroupProc.unblock.wait(30)
            data = None
        return self._p.communicate(data, timeout=timeout)

    def poll(self):
        return self._p.poll()

    def kill(self):
        self._p.kill()

    def wait(self):
        return self._p.wait()


def test_watchdog_kills_the_lost_jobs_whole_group(tmp_path, monkeypatch):
    pids = tmp_path / "pids"
    GroupProc.hang = tmp_path / "hang.py"
    GroupProc.hang.write_text(
        "import os, subprocess, sys, time\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
        f"open({str(pids)!r}, 'w').write(f'{{os.getpid()}} {{child.pid}}')\n"
        "time.sleep(30)\n"
    )
    GroupProc.done = tmp_path / "done.py"
    GroupProc.done.write_text(
        "import json, os, sys\n"
        "out = os.path.join(json.loads(sys.stdin.buffer.read())['workdir'], 'out')\n"
        "os.makedirs(out)\n"
        f"open(os.path.join(out, 'result.json'), 'w').write({json.dumps(fake_result())!r})\n"
    )
    GroupProc.calls, GroupProc.entered, GroupProc.unblock = [], threading.Event(), threading.Event()
    monkeypatch.setattr(server.subprocess, "Popen", GroupProc)
    work = tmp_path / "work"
    app = server.create_app(
        token=TOKEN, work_root=str(work), deadline_seconds=0.5, stale_margin_seconds=0
    )
    client = TestClient(app)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", post(client)))
    t.start()
    try:
        assert GroupProc.entered.wait(10)
        assert post(client).json() == {"error": "busy"}  # not stale yet
        end = time.monotonic() + 10
        while time.monotonic() < end and len(pids.read_text().split() if pids.exists() else []) < 2:
            time.sleep(0.05)
        got = [int(p) for p in pids.read_text().split()]
        assert len(got) == 2
        time.sleep(0.6)
        assert post(client).status_code == 200  # watchdog: group killed, lock freed
        assert wait_gone(got) == []  # the worker and the child it started
        assert t.is_alive()  # only the watchdog ended them: the request is still lost
        assert os.listdir(work) == []
        assert post(client).status_code == 200  # the lock is free
    finally:
        for p in [int(p) for p in pids.read_text().split()] if pids.exists() else []:
            if alive(p):
                os.kill(p, signal.SIGKILL)
        GroupProc.unblock.set()
        t.join(10)
    assert out["r"].json() == {"error": "internal"}
    assert os.listdir(work) == []


# --- a killed job leaves no process behind ----------------------------------


def alive(pid):
    """True while pid runs; a zombie counts as gone."""
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


def wait_gone(pids, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end and any(alive(p) for p in pids):
        time.sleep(0.05)
    return [p for p in pids if alive(p)]


def worker_job(tmp_path):
    workdir = tmp_path / "job"
    (workdir / "in").mkdir(parents=True)
    backup = workdir / "in" / "backup"
    backup.write_bytes(b"x")
    return server.Job("j", str(workdir), "android_crypt15", PHONE, {"backup": str(backup)}, KEY)


def test_deadline_kills_the_workers_whole_group(tmp_path, monkeypatch):
    pids = tmp_path / "pids"
    fake = tmp_path / "fake_worker.py"
    fake.write_text(
        "import os, subprocess, sys, time\n"
        "sys.stdin.buffer.read()\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
        f"open({str(pids)!r}, 'w').write(f'{{os.getpid()}} {{child.pid}}')\n"
        "time.sleep(30)\n"
    )
    monkeypatch.setattr(server, "WORKER", str(fake))
    started = time.monotonic()
    try:
        with pytest.raises(server.JobError) as err:
            server.run_upstream(worker_job(tmp_path), time.monotonic() + 1.0, str(tmp_path))
        assert err.value.code == "timeout"
        assert time.monotonic() - started < 10
        got = [int(p) for p in pids.read_text().split()]
        assert len(got) == 2
        assert wait_gone(got) == []  # the worker and the child it started
    finally:
        for p in [int(p) for p in pids.read_text().split()] if pids.exists() else []:
            if alive(p):
                os.kill(p, signal.SIGKILL)


FAKE_UPSTREAM = {
    "__init__.py": "",
    "utility.py": (
        "class Crypt:\n    CRYPT12, CRYPT14, CRYPT15 = 12, 14, 15\n"
        "class DbType:\n    MESSAGE = 1\n"
        "def check_jid_map(db):\n    return False\n"
        "def get_transcription_selection(db):\n    return None\n"
    ),
    "android_handler.py": "",
    "data_model.py": "class ChatCollection(dict):\n    pass\nclass Timing:\n    pass\n",
    # Upstream's crypt14 brute force: a pool process, then a long search.
    "android_crypt.py": (
        "import os, subprocess, sys, time\n"
        "def decrypt_backup(*args, **kw):\n"
        "    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
        "    open(os.environ['HOME'] + '/../pool.pid', 'w').write(str(child.pid))\n"
        "    time.sleep(30)\n"
        "    return 0\n"
    ),
}


def test_crypt14_brute_force_is_bounded_and_answers_bad_backup(tmp_path):
    # A wrong key fails upstream's signature check at once; only a key that
    # matches reaches the long search, so running out is the backup's fault.
    vendor = tmp_path / "vendor" / "Whatsapp_Chat_Exporter"
    vendor.mkdir(parents=True)
    for name, body in FAKE_UPSTREAM.items():
        (vendor / name).write_text(body)
    work = tmp_path / "work"
    app = server.create_app(
        token=TOKEN, work_root=str(work), upstream_dir=str(vendor.parent),
        deadline_seconds=8, decrypt_seconds=0.5,
    )
    started = time.monotonic()
    pid_file = work / "pool.pid"
    try:
        r = post(
            TestClient(app),
            fields={"source": "android_crypt14", "key": None},
            files={"key_file": ("key", b"k" * 158)},
        )
        assert r.status_code == 422 and r.json() == {"error": "bad_backup"}  # never `timeout`
        assert time.monotonic() - started < 6
        assert wait_gone([int(pid_file.read_text())]) == []  # the pool went with it
    finally:
        if pid_file.exists() and alive(int(pid_file.read_text())):
            os.kill(int(pid_file.read_text()), signal.SIGKILL)


@pytest.mark.parametrize(
    "given,limit",
    [(float("inf"), 120.0), (float("nan"), 120.0), (1e12, 86400.0), ("1e400", 120.0), (300, 300.0)],
)
def test_decrypt_limit_stays_usable(given, limit):
    import worker

    seconds = worker._decrypt_seconds({"decrypt_seconds": given})
    assert seconds == limit
    assert worker._within(seconds, lambda: "decrypted") == "decrypted"  # no OverflowError


# --- the upload has its own limit -------------------------------------------


def asgi_post(app, receive_body, outer=10.0):
    """POST /extract straight through ASGI with the body pieces that
    `receive_body` (an async generator of bytes) yields, as slowly as it
    yields them. Returns (status, json body)."""
    req = httpx.Request(
        "POST", "http://t/extract",
        data={"source": "android_crypt15", "key": KEY, "phone": PHONE},
        files={"backup": ("b", b"x" * 100)},
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    body = req.read()
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1", "method": "POST", "scheme": "http",
        "path": "/extract", "raw_path": b"/extract", "query_string": b"",
        "root_path": "", "client": ("t", 1), "server": ("t", 80),
        "headers": [(k.lower().encode(), v.encode()) for k, v in req.headers.items()],
    }
    sent = {"status": None, "body": b""}

    async def main():
        pieces = receive_body(body).__aiter__()

        async def receive():
            try:
                chunk = await pieces.__anext__()
            except StopAsyncIteration:
                return {"type": "http.request", "body": b"", "more_body": False}
            return {"type": "http.request", "body": chunk, "more_body": True}

        async def send(message):
            if message["type"] == "http.response.start":
                sent["status"] = message["status"]
            elif message["type"] == "http.response.body":
                sent["body"] += message.get("body", b"")

        await asyncio.wait_for(app(scope, receive, send), outer)

    asyncio.run(main())
    return sent["status"], json.loads(sent["body"]) if sent["body"][:1] == b"{" else None


async def stalled(body):
    yield body[:10]
    await asyncio.sleep(3600)


async def trickle(body):
    # The real body, one byte at a time: bytes keep arriving (so no
    # per-read timeout would fire) and it stays valid multipart, but at
    # this pace it cannot finish inside the upload limit.
    for i in range(len(body) - 1):
        await asyncio.sleep(0.05)
        yield body[i:i + 1]
    await asyncio.sleep(3600)


@pytest.mark.parametrize("pace", [stalled, trickle])
def test_slow_or_stalled_upload_times_out_and_frees_everything(tmp_path, pace):
    work = tmp_path / "work"
    app = server.create_app(
        token=TOKEN, work_root=str(work), runner=lambda j, d: fake_result(), upload_seconds=1.0
    )
    started = time.monotonic()
    status, body = asgi_post(app, pace)
    assert (status, body) == (504, {"error": "timeout"})
    assert 1.0 <= time.monotonic() - started < 5
    assert os.listdir(work) == []
    assert post(TestClient(app)).status_code == 200  # not 503 busy


def test_a_slow_upload_keeps_the_full_processing_deadline(tmp_path):
    seen = {}

    def runner(job, deadline):
        seen["left"] = deadline - time.monotonic()
        return fake_result()

    async def slow(body):
        for i in range(0, len(body), len(body) // 8 + 1):
            await asyncio.sleep(0.15)
            yield body[i : i + len(body) // 8 + 1]

    app = server.create_app(
        token=TOKEN, work_root=str(tmp_path / "work"), runner=runner,
        upload_seconds=3.0, deadline_seconds=3.0,
    )
    status, _ = asgi_post(app, slow)  # about 1.4 s of upload
    assert status == 200
    assert seen["left"] > 2.8  # the clock started when the body was complete


# --- vCards and calls -------------------------------------------------------


def card(rel, name="John Smith"):
    return {
        "key_id": "V" + rel, "media": False, "meta": True, "mime": "text/x-vcard",
        "data": f'This media include the following vCard file(s):<br><a href="{rel}">{name}</a>',
    }


def test_vcards_referenced_by_the_chat_are_bundled(tmp_path):
    root = tmp_path / "media"
    for rel, body in [("7/JohnSmith.vcf", "MINE"), ("8/Other.vcf", "GROUP"), ("9/Loose.vcf", "X")]:
        (root / "vCards" / rel).parent.mkdir(parents=True)
        (root / "vCards" / rel).write_text(body)
    res = fake_result(str(root))
    res["chats"][JID]["messages"]["0"] = card("vCards/7/JohnSmith.vcf")
    res["chats"][JID]["messages"]["1"] = card("vCards/../../../etc/passwd")
    res["chats"]["120363000000000000@g.us"]["messages"]["0"] = card("vCards/8/Other.vcf")
    client, _ = make_client(tmp_path, runner=lambda j, d: res)
    z = read_zip(post(client))
    assert [n for n in z.namelist() if n.startswith("media/")] == ["media/vCards/7/JohnSmith.vcf"]
    assert z.read("media/vCards/7/JohnSmith.vcf") == b"MINE"
    data = json.loads(z.read("chat.json"))[JID]["messages"]["0"]["data"]
    assert 'href="vCards/7/JohnSmith.vcf"' in data  # the same path, under media/


def call(key):
    return {"key_id": key, "from_me": True, "meta": True, "data": "A voice call to x was missed."}


def test_only_the_customers_calls_come_back(tmp_path):
    res = fake_result()
    res["lid_jids"] = ["abc@lid"]
    res["calls"] = [
        {"jid": JID, "call": call("c1")},
        {"jid": "120363000000000000@g.us", "call": call("c2")},
        {"jid": f"{PHONE}9@s.whatsapp.net", "call": call("c3")},
        {"call": call("c4")},
        {"jid": "abc@lid", "call": call("c5")},
        {"jid": "zzz@lid", "call": call("c6")},
    ]
    client, _ = make_client(tmp_path, runner=lambda j, d: res)
    z = read_zip(post(client))
    assert json.loads(z.read("calls.json")) == [call("c1"), call("c5")]
    assert json.loads(z.read("manifest.json"))["calls"] == 2
    assert "000000000000000" not in json.loads(z.read("chat.json"))
