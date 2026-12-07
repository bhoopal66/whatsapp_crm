"""One extraction, in a child process (see server.run_upstream).

Reads the job as JSON on stdin (the key arrives here, never on argv or in
the environment), runs WhatsApp-Chat-Exporter 66e0161 as a library with
its own phone filter, and writes <workdir>/out/result.json. Its stdout and
stderr go nowhere (the parent passes DEVNULL): upstream messages can hold
chat text. The exit code is the only thing the parent reads besides the
result file.

No HTML is ever produced and no update check is ever made: this calls
android_crypt / android_handler directly, never __main__, so neither
check_update() nor create_html() (whose output pulls CDN assets) can run.
"""

from __future__ import annotations

import json
import logging
import math
import os
import signal
import sqlite3
import sys
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import netguard  # noqa: E402
import procguard  # noqa: E402
import safety  # noqa: E402

EXIT_OK = 0
EXIT_BAD_KEY = 10
EXIT_BAD_BACKUP = 11
EXIT_BAD_REQUEST = 12
EXIT_INTERNAL = 1

MISSING = "The media is missing"
CALLS_CHAT = "000000000000000"  # upstream's pseudo-chat for the call log
DECRYPT_SECONDS = 120.0
DECRYPT_SECONDS_MAX = 86400.0  # a day


class DecryptTimedOut(BaseException):
    """The decrypt step ran past its limit. A BaseException, so upstream's
    own `except ValueError` / `except Exception` blocks cannot swallow it."""


def _within(seconds, fn):
    """Run fn on this (the main) thread, interrupted by SIGALRM after
    `seconds`. Upstream's crypt14 decrypt, when its known offsets fail,
    tries 200 x 200 IV/database offsets (here in this process, see
    _InProcessPool), each one a full
    AES-GCM pass over the backup: hours on a real one. A wrong key never
    gets that far: upstream compares the key's signature with the backup's
    header first and raises at once (bad_key in milliseconds). So the
    search runs only when the key matches and the backup's layout is not
    one upstream knows, or the file is damaged: running out means the
    backup, not the key (bad_backup). An unusual but sound layout can
    still decrypt given more time (WA_EXTRACTOR_DECRYPT_SECONDS)."""

    def on_alarm(signum, frame):
        raise DecryptTimedOut()

    old = signal.signal(signal.SIGALRM, on_alarm)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        return fn()
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old)


def _decrypt_seconds(spec):
    """The decrypt limit from the job, or the default. setitimer raises
    OverflowError past the platform's time_t (inf, 1e12), which would end
    every encrypted import, so a non-finite value is the default and a
    finite one is capped at a day (the processing deadline ends a job long
    before that anyway)."""
    try:
        value = float(spec.get("decrypt_seconds") or DECRYPT_SECONDS)
    except (TypeError, ValueError):
        return DECRYPT_SECONDS
    if not math.isfinite(value) or value <= 0:
        return DECRYPT_SECONDS
    return min(value, DECRYPT_SECONDS_MAX)


class _InProcessPool:
    """Stands in for upstream's ProcessPoolExecutor (android_crypt.py:183,
    the crypt14 offset search): procguard refuses the fork a pool needs.
    max_worker=1 meant one pool process anyway, so this runs the same
    trials one by one on this thread, lazily, as the pool's map did; the
    SIGALRM limit (_within) interrupts it here, and no pool process is
    left behind. Re-check on any bump of the upstream pin."""

    def __init__(self, max_workers=None):
        pass

    def map(self, fn, *iterables, chunksize=1):
        return map(fn, *iterables)

    def shutdown(self, wait=True, cancel_futures=False):
        pass


def _decrypt(spec, out_db):
    import types

    from Whatsapp_Chat_Exporter import android_crypt
    from Whatsapp_Chat_Exporter.utility import Crypt, DbType

    android_crypt.concurrent = types.SimpleNamespace(
        futures=types.SimpleNamespace(ProcessPoolExecutor=_InProcessPool)
    )

    crypt = {
        "android_crypt12": Crypt.CRYPT12,
        "android_crypt14": Crypt.CRYPT14,
        "android_crypt15": Crypt.CRYPT15,
    }[spec["source"]]
    with open(spec["backup"], "rb") as f:
        db = f.read()
    key_file = None
    try:
        if spec.get("key_file"):
            key_file = open(spec["key_file"], "rb")
            key, stream = key_file, True
        else:
            key, stream = bytes.fromhex(spec["key_hex"]), False
        try:
            code = _within(
                _decrypt_seconds(spec),
                lambda: android_crypt.decrypt_backup(
                    db, key, out_db, crypt, False, DbType.MESSAGE,
                    keyfile_stream=stream, max_worker=1,
                ),
            )
        except Exception:  # noqa: BLE001 - wrong key, signature mismatch
            return EXIT_BAD_KEY
    finally:
        if key_file is not None:
            key_file.close()
        del db
    if code == 0 and os.path.isfile(out_db):
        return EXIT_OK
    return EXIT_BAD_BACKUP if code == 2 else EXIT_BAD_KEY


def _lid_jids(db, phone):
    try:
        rows = db.execute(
            "SELECT lid.raw_string FROM jid_map "
            "JOIN jid lid ON lid._id = jid_map.lid_row_id "
            "JOIN jid pn ON pn._id = jid_map.jid_row_id "
            "WHERE pn.raw_string = ?",
            (f"{phone}@s.whatsapp.net",),
        ).fetchall()
    except sqlite3.Error:
        return []
    return [r[0] for r in rows if isinstance(r[0], str)]


def _media(android_handler, db, data, media_dir, filter_chat):
    """Upstream media() (android_handler.py:583) minus its stray
    `content_cursor.fetchone()` at line 604, which reads and throws away the
    first row before the loop: the customer's first photo, voice note or
    document would be lost on every import, and not even listed as missing.
    Same cursors and the same per-row call, with upstream's arguments as
    run() passed them (filter_empty=True, no date filter, no separate
    folders, no dot-file fix); the progress bar and count query are left
    out. Re-check this copy on any bump of the upstream pin."""
    from mimetypes import MimeTypes

    c = db.cursor()
    try:
        cursor = android_handler._get_media_cursor_legacy(c, True, None, filter_chat)
    except sqlite3.OperationalError:
        cursor = android_handler._get_media_cursor_new(c, True, None, filter_chat)
    mime = MimeTypes()
    os.makedirs(os.path.join(media_dir, "thumbnails"), mode=0o700, exist_ok=True)
    while (content := android_handler._fetch_row_safely(cursor)) is not None:
        android_handler._process_single_media(data, content, media_dir, mime, False, False)


def run(spec):
    from Whatsapp_Chat_Exporter import android_handler
    from Whatsapp_Chat_Exporter.data_model import ChatCollection, Timing
    from Whatsapp_Chat_Exporter.utility import check_jid_map, get_transcription_selection

    workdir = spec["workdir"]
    phone = spec["phone"]
    if not (phone.isdigit() and 6 <= len(phone) <= 15):  # also guards upstream's SQL
        return EXIT_BAD_REQUEST
    media_dir = os.path.join(workdir, "media")
    os.makedirs(media_dir, mode=0o700, exist_ok=True)

    if spec["source"] == "android_plain":
        db_path = spec["backup"]
    else:
        db_path = os.path.join(workdir, "msgstore.db")
        code = _decrypt(spec, db_path)
        if code != EXIT_OK:
            return code

    zf = index = None
    if spec.get("media_zip"):
        try:
            zf = zipfile.ZipFile(spec["media_zip"])
            index = safety.index_zip(zf)
        except (zipfile.BadZipFile, safety.UnsafeArchive, OSError):
            return EXIT_BAD_REQUEST

    missing = {}
    original = android_handler._process_single_media

    def process_media(data, content, folder, mime, separate, fix_dot):
        # Extract only the files a message of the filtered chats names.
        rel = safety.normalise_rel(content["file_path"] or "")
        if rel and index is not None and not os.path.exists(os.path.join(media_dir, rel)):
            candidates = [rel, "WhatsApp/" + rel]
            if rel.startswith("Media/"):
                candidates.append(rel[len("Media/"):])
            for cand in candidates:
                if cand in index:
                    safety.extract_one(zf, index[cand], media_dir, rel)
                    break
        if not rel:
            content = dict(content)
            content["file_path"] = ""  # resolves to the media dir: never a file
        original(data, content, folder, mime, separate, fix_dot)
        msg = data.get_chat(content["key_remote_jid"]).get_message(content["message_row_id"])
        if msg.data == MISSING and rel:
            missing.setdefault(content["key_remote_jid"], []).append(rel)

    want = set()  # filled once the db is open: the phone jid and its LIDs
    vcard_row = android_handler._process_vcard_row

    def process_vcard(row, path, data):
        # Only the customer's cards, each in its own folder: upstream names
        # the file after the card's display name and keeps the first one
        # written, so two cards called "John" (or a group's card) would
        # otherwise share one file.
        if row["key_remote_jid"] not in want:
            return
        own = os.path.join(path, str(int(row["message_row_id"])))
        os.makedirs(own, mode=0o700, exist_ok=True)
        vcard_row(row, own, data)

    call_record = android_handler._process_call_record
    call_jids = {}

    def process_call(content, chat, data, timezone_offset):
        # Upstream files every call under the pseudo-chat 000000000000000
        # and keeps no jid on the record: keep the customer's calls only and
        # remember each one's jid so the server can check it again.
        jid = content["key_remote_jid"]
        if jid not in want:
            return
        call_jids[content["_id"]] = jid
        call_record(content, chat, data, timezone_offset)

    android_handler._process_single_media = process_media
    android_handler._process_vcard_row = process_vcard
    android_handler._process_call_record = process_call
    data = ChatCollection()
    filter_chat = ([phone], None)
    try:
        if spec.get("wa_db"):
            try:
                with sqlite3.connect(spec["wa_db"]) as wdb:
                    wdb.row_factory = sqlite3.Row
                    wdb.text_factory = lambda b: b.decode("utf-8", errors="replace")
                    android_handler.contacts(wdb, data, None)
            except sqlite3.Error:
                pass  # names are optional
        with sqlite3.connect(f"file:{db_path}?mode=ro", uri=True) as db:
            db.row_factory = sqlite3.Row
            db.text_factory = lambda b: b.decode("utf-8", errors="replace")
            lids = _lid_jids(db, phone)
            want.update([f"{phone}@s.whatsapp.net", *lids])
            try:
                data.set_system("jid_map_exists", check_jid_map(db))
                data.set_system("transcription_selection", get_transcription_selection(db))
                timing = Timing(0)
                android_handler.messages(db, data, media_dir, timing, None, filter_chat, True, False)
                _media(android_handler, db, data, media_dir, filter_chat)
                android_handler.vcard(db, data, media_dir, None, filter_chat, True)
            except sqlite3.DatabaseError:
                return EXIT_BAD_BACKUP
            try:
                # Unfiltered on purpose: upstream's call filter is a digit
                # match; process_call keeps the customer's jids only.
                android_handler.calls(db, data, timing, (None, None))
            except sqlite3.OperationalError:
                pass  # no call_log table in this backup: no calls
    finally:
        android_handler._process_single_media = original
        android_handler._process_vcard_row = vcard_row
        android_handler._process_call_record = call_record
        if zf is not None:
            zf.close()

    prefix = media_dir + "/"
    calls = []
    if CALLS_CHAT in data:
        for row_id, msg in data.get_chat(CALLS_CHAT).to_json().get("messages", {}).items():
            jid = call_jids.get(row_id, call_jids.get(str(row_id)))
            if jid is None and str(row_id).isdigit():
                jid = call_jids.get(int(row_id))
            if jid is not None:
                calls.append({"jid": jid, "call": msg})
    chats = {}
    for jid, chat in data.items():
        if jid == CALLS_CHAT:
            continue
        cj = chat.to_json()
        for msg in cj.get("messages", {}).values():
            for field in ("data", "thumb"):
                value = msg.get(field)
                if isinstance(value, str) and prefix in value:
                    msg[field] = str(value).replace(prefix, "")
        chats[jid] = cj
    out = os.path.join(workdir, "out")
    os.makedirs(out, mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(out, "result.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(
            {
                "chats": chats, "calls": calls, "lid_jids": lids,
                "missing": missing, "media_root": media_dir,
            },
            f, ensure_ascii=False,
        )
    return EXIT_OK


def main():
    netguard.install()
    procguard.install()  # before upstream is imported: no program starts
    logging.basicConfig(level=logging.WARNING)
    os.environ["TQDM_DISABLE"] = "1"
    try:
        spec = json.loads(sys.stdin.buffer.read())
        sys.path.insert(0, spec["upstream_dir"])
        code = run(spec)
    except DecryptTimedOut:
        # bad_backup, not bad_key: a wrong key fails upstream's signature
        # check at once, so only a matching key reaches the long search
        # (see _within). Not sys.exit: an upstream thread may still be
        # running, and a normal interpreter exit waits for it. The parent
        # kills the whole process group once this process is gone.
        os._exit(EXIT_BAD_BACKUP)
    except Exception:  # noqa: BLE001 - the parent maps the code; no text leaves
        code = EXIT_INTERNAL
    sys.exit(code)


if __name__ == "__main__":
    main()
