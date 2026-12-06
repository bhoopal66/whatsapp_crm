"""End to end: server.py -> worker.py (a real `python -I` child) -> the
real upstream parser (WhatsApp-Chat-Exporter 66e0161), on the plain
msgstore.db that e2e_fixture.py builds. Proves the worker's three patches
(_process_single_media, _process_vcard_row, _process_call_record) and its
copy of media() still fit the upstream code they replace, which test_server.py's stubs cannot.

    WA_EXTRACTOR_E2E_UPSTREAM=/path/to/WhatsApp-Chat-Exporter \
      .venv/bin/python -m pytest -q test_e2e.py

The path is the folder that CONTAINS Whatsapp_Chat_Exporter/.
"""

from __future__ import annotations

import io
import json
import os
import sys
import zipfile

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import e2e_fixture as fx  # noqa: E402
import server  # noqa: E402

UPSTREAM = os.environ.get("WA_EXTRACTOR_E2E_UPSTREAM", "")
pytestmark = pytest.mark.skipif(
    not UPSTREAM or not os.path.isdir(os.path.join(UPSTREAM, "Whatsapp_Chat_Exporter")),
    reason="WA_EXTRACTOR_E2E_UPSTREAM unset or has no Whatsapp_Chat_Exporter/ "
    "(set it to a checkout of WhatsApp-Chat-Exporter 66e0161)",
)

TOKEN = "e" * 40


@pytest.fixture(scope="module")
def bundle(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("e2e")
    data = fx.build(str(tmp / "in"))
    app = server.create_app(
        token=TOKEN, work_root=str(tmp / "work"), deadline_seconds=120, upstream_dir=UPSTREAM
    )
    with open(data.db, "rb") as db, open(data.media_zip, "rb") as media:
        res = TestClient(app).post(
            "/extract",
            data={"source": "android_plain", "phone": fx.CUSTOMER},
            files={"backup": ("msgstore.db", db), "media": ("media.zip", media)},
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
    assert res.status_code == 200, res.text
    z = zipfile.ZipFile(io.BytesIO(res.content))
    return data, z


def _read(z, name):
    return json.loads(z.read(name).decode("utf-8"))


def test_only_the_customer_chat(bundle):
    _, z = bundle
    chats = _read(z, "chat.json")
    assert list(chats) == [fx.CUSTOMER_JID]
    assert _read(z, "manifest.json")["jids"] == [fx.CUSTOMER_JID]
    blob = z.read("chat.json").decode("utf-8")
    for foreign in (fx.OTHER_TEXT, fx.GROUP_TEXT, fx.GROUP_JID, fx.OTHER_JID, "group caption"):
        assert foreign not in blob


def test_exact_messages_and_texts_intact(bundle):
    data, z = bundle
    msgs = _read(z, "chat.json")[fx.CUSTOMER_JID]["messages"]
    assert sorted(int(k) for k in msgs) == data.customer_ids
    assert _read(z, "manifest.json")["messages"] == len(data.customer_ids) == 6
    by_key = {m["key_id"]: m for m in msgs.values()}
    # Upstream turns each newline into " <br>"; nothing else may change.
    multi = by_key[data.key_ids[data.customer_ids[0]]]["data"]
    assert multi == fx.MULTILINE.replace("\r\n", " <br>").replace("\n", " <br>")
    long = by_key[data.key_ids[data.customer_ids[1]]]["data"]
    assert len(fx.LONG) > 5000 and long == fx.LONG


def test_image_caption_and_missing_media(bundle):
    data, z = bundle
    msgs = _read(z, "chat.json")[fx.CUSTOMER_JID]["messages"]
    image = msgs[str(data.customer_ids[2])]
    assert image["media"] is True and image["caption"] == fx.CAPTION
    assert image["data"] == fx.CUSTOMER_IMAGE and image["mime"] == "image/png"
    assert z.read("media/" + fx.CUSTOMER_IMAGE) == fx.PNG + bytes([0])
    gone = msgs[str(data.customer_ids[3])]
    assert gone["data"] == "The media is missing" and gone["caption"] == fx.MISSING_CAPTION
    manifest = _read(z, "manifest.json")
    assert manifest["media_missing"] == [fx.CUSTOMER_MISSING]
    assert manifest["media_found"] == 1


def test_vcard_only_the_customers(bundle):
    data, z = bundle
    cards = [n for n in z.namelist() if n.startswith("media/vCards/")]
    assert cards == [f"media/vCards/{data.customer_ids[4]}/CustomerCard.vcf"]
    assert z.read(cards[0]).decode("utf-8") == fx.CUSTOMER_VCARD
    msg = _read(z, "chat.json")[fx.CUSTOMER_JID]["messages"][str(data.customer_ids[4])]
    assert msg["mime"] == "text/x-vcard"
    assert f'href="vCards/{data.customer_ids[4]}/CustomerCard.vcf"' in msg["data"]


def test_reply_link_kept(bundle):
    data, z = bundle
    msgs = _read(z, "chat.json")[fx.CUSTOMER_JID]["messages"]
    reply = msgs[str(data.customer_ids[5])]
    assert reply["reply"] == data.key_ids[data.customer_ids[0]]
    assert reply["quoted_data"] == fx.MULTILINE


def test_calls_only_the_customers(bundle):
    data, z = bundle
    calls = _read(z, "calls.json")
    assert [c["key_id"] for c in calls] == [data.customer_call_id]
    assert _read(z, "manifest.json")["calls"] == 1
    assert data.other_call_id not in z.read("calls.json").decode("utf-8")


def test_no_foreign_files(bundle):
    _, z = bundle
    files = sorted(n for n in z.namelist() if n.startswith("media/"))
    assert files == sorted(
        ["media/" + fx.CUSTOMER_IMAGE, "media/vCards/5/CustomerCard.vcf"]
    )
    for foreign in (fx.OTHER_IMAGE, fx.GROUP_IMAGE, "GroupCard"):
        assert not any(foreign in n for n in z.namelist())


def test_secret_never_on_argv_or_env(tmp_path):
    """run_upstream exactly as the server calls it: the key and the
    bearer token reach the child over stdin only, never /proc."""
    data = fx.build(str(tmp_path / "in"))
    secret = "ab" * 32
    workdir = tmp_path / "w"
    workdir.mkdir()
    job = server.Job("j1", str(workdir), "android_plain", fx.CUSTOMER,
                     {"backup": data.db, "media": data.media_zip}, key_hex=secret)
    seen = {}

    def on_start(proc):  # the child is blocked reading stdin here
        seen["args"] = list(proc.args)
        with open(f"/proc/{proc.pid}/cmdline", "rb") as f:
            seen["cmdline"] = f.read()
        with open(f"/proc/{proc.pid}/environ", "rb") as f:
            seen["environ"] = f.read()

    result = server.run_upstream(job, __import__("time").monotonic() + 120, UPSTREAM,
                                 on_start=on_start)
    assert list(result["chats"]) != []  # the run really happened
    assert seen["args"] == [sys.executable, "-I", server.WORKER]
    for blob in (seen["cmdline"], seen["environ"]):
        assert secret.encode() not in blob
        assert TOKEN.encode() not in blob


def test_first_media_row_is_kept(tmp_path):
    """Upstream media() reads and discards the cursor's first row
    (android_handler.py:604). With only the customer's media in the backup,
    that row is the customer's image: it must still come out."""
    import sqlite3

    data = fx.build(str(tmp_path / "in"))
    con = sqlite3.connect(data.db)
    con.execute(
        "DELETE FROM message_media WHERE message_row_id NOT IN (%s)"
        % ",".join(str(i) for i in data.customer_ids)
    )
    first = con.execute(
        "SELECT file_path FROM message_media ORDER BY rowid LIMIT 1"
    ).fetchone()[0]
    con.commit()
    con.close()
    assert first == fx.CUSTOMER_IMAGE
    app = server.create_app(
        token=TOKEN, work_root=str(tmp_path / "work"), deadline_seconds=120,
        upstream_dir=UPSTREAM,
    )
    with open(data.db, "rb") as db, open(data.media_zip, "rb") as media:
        res = TestClient(app).post(
            "/extract",
            data={"source": "android_plain", "phone": fx.CUSTOMER},
            files={"backup": ("msgstore.db", db), "media": ("media.zip", media)},
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
    assert res.status_code == 200, res.text
    z = zipfile.ZipFile(io.BytesIO(res.content))
    msgs = _read(z, "chat.json")[fx.CUSTOMER_JID]["messages"]
    image = msgs[str(data.customer_ids[2])]
    assert image["media"] is True and image["data"] == fx.CUSTOMER_IMAGE
    assert z.read("media/" + fx.CUSTOMER_IMAGE) == fx.PNG + bytes([0])
    manifest = _read(z, "manifest.json")
    assert manifest["media_found"] == 1
    assert manifest["media_missing"] == [fx.CUSTOMER_MISSING]


def test_lid_keyed_chat_comes_back_under_the_phone(tmp_path):
    """WhatsApp keyed the customer's chat by a LID; jid_map ties the LID
    to the phone. The bundle still carries one chat, under the phone jid,
    since the app's parser accepts nothing else. (Upstream 66e0161's
    message query already COALESCEs a mapped LID to the phone jid, so
    merged_lids is 0 here; server.merge_lid_chats covers a LID key that
    reaches it anyway, and test_server.py pins that.)"""
    import sqlite3

    data = fx.build(str(tmp_path / "in"))
    lid = "123456789012345@lid"
    con = sqlite3.connect(data.db)
    con.execute(
        "INSERT INTO jid (_id, user, server, type, raw_string) VALUES (4, ?, 'lid', 0, ?)",
        (lid.split("@")[0], lid),
    )
    con.execute("INSERT INTO jid_map (lid_row_id, jid_row_id) VALUES (4, 1)")
    con.execute("UPDATE chat SET jid_row_id = 4 WHERE _id = 1")
    con.commit()
    con.close()
    app = server.create_app(
        token=TOKEN, work_root=str(tmp_path / "work"), deadline_seconds=120,
        upstream_dir=UPSTREAM,
    )
    with open(data.db, "rb") as db, open(data.media_zip, "rb") as media:
        res = TestClient(app).post(
            "/extract",
            data={"source": "android_plain", "phone": fx.CUSTOMER},
            files={"backup": ("msgstore.db", db), "media": ("media.zip", media)},
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
    assert res.status_code == 200, res.text
    z = zipfile.ZipFile(io.BytesIO(res.content))
    chats = _read(z, "chat.json")
    assert list(chats) == [fx.CUSTOMER_JID]
    assert sorted(int(k) for k in chats[fx.CUSTOMER_JID]["messages"]) == data.customer_ids
    manifest = _read(z, "manifest.json")
    assert manifest["jids"] == [fx.CUSTOMER_JID]
    assert lid not in z.read("chat.json").decode("utf-8")
    assert lid not in z.read("manifest.json").decode("utf-8")
