"""A minimal plain (unencrypted) Android msgstore.db that the real upstream
parser (WhatsApp-Chat-Exporter 66e0161) accepts, plus the media zip a
customer would upload with it. Used by test_e2e.py.

The schema is the "new" one (message/chat/jid tables). Upstream tries its
old-schema queries first (they name `messages`, `messages_vcards`) and
falls back on the OperationalError, so those old tables must NOT exist.
Every table the new-schema queries name is created, LEFT JOIN ones
included, with only the columns those queries read:

- messages:  android_handler._get_message_count / _get_messages_cursor_new
             (+ utility.get_jid_map_join, get_cond_for_empty, and
             get_transcription_selection's PRAGMA on message_media)
- media:     _get_media_count / _get_media_cursor_new
- vCards:    _execute_vcard_query_legacy (the one that runs on this schema)
- calls:     _get_calls_count / _fetch_calls_data
- reactions: _get_reactions returns early without message_add_on
"""

from __future__ import annotations

import os
import sqlite3
import stat
import zipfile
from dataclasses import dataclass, field
from typing import Dict, List

CUSTOMER = "971500000001"
OTHER = "971500000002"
CUSTOMER_JID = f"{CUSTOMER}@s.whatsapp.net"
OTHER_JID = f"{OTHER}@s.whatsapp.net"
GROUP_JID = "120363000000000001@g.us"

# A valid 1x1 PNG; each copy gets a distinct trailer so files differ.
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082"
)

MULTILINE = "Hello from the customer\nsecond line\r\nthird line"
LONG = "".join(f"[{i:05d}] long message chunk. " for i in range(300)) + "END-OF-LONG"
CAPTION = "Invoice photo, page 1"
MISSING_CAPTION = "This photo was never backed up"
REPLY = "Replying to your first message"
CUSTOMER_CARD_NAME = "Customer Card"
CUSTOMER_VCARD = (
    "BEGIN:VCARD\nVERSION:3.0\nFN:Customer Card\nTEL:+971500000009\nEND:VCARD\n"
)
GROUP_CARD_NAME = "Group Card"
GROUP_VCARD = "BEGIN:VCARD\nVERSION:3.0\nFN:Group Card\nTEL:+971500000008\nEND:VCARD\n"
OTHER_TEXT = "Text in the other customer's chat"
GROUP_TEXT = "Customer speaking in the group"

CUSTOMER_IMAGE = "Media/WhatsApp Images/IMG-20260101-WA0001.png"
CUSTOMER_MISSING = "Media/WhatsApp Images/IMG-20260101-WA0002.png"
OTHER_IMAGE = "Media/WhatsApp Images/IMG-20260101-WA0003.png"
GROUP_IMAGE = "Media/WhatsApp Images/IMG-20260101-WA0004.png"

SCHEMA = """
CREATE TABLE jid (
    _id INTEGER PRIMARY KEY, user TEXT, server TEXT, type INTEGER, raw_string TEXT
);
CREATE TABLE jid_map (lid_row_id INTEGER, jid_row_id INTEGER);
CREATE TABLE chat (
    _id INTEGER PRIMARY KEY, jid_row_id INTEGER, hidden INTEGER DEFAULT 0, subject TEXT
);
CREATE TABLE message (
    _id INTEGER PRIMARY KEY, chat_row_id INTEGER, from_me INTEGER, key_id TEXT,
    sender_jid_row_id INTEGER, status INTEGER, broadcast INTEGER DEFAULT 0,
    timestamp INTEGER, received_timestamp INTEGER, message_type INTEGER,
    text_data TEXT
);
CREATE TABLE message_quoted (message_row_id INTEGER, key_id TEXT, text_data TEXT);
CREATE TABLE message_location (message_row_id INTEGER, latitude REAL, longitude REAL);
CREATE TABLE message_media (
    message_row_id INTEGER, file_path TEXT, message_url TEXT, mime_type TEXT,
    media_key BLOB, file_hash TEXT
);
CREATE TABLE message_thumbnail (message_row_id INTEGER, thumbnail BLOB);
CREATE TABLE message_future (message_row_id INTEGER, version INTEGER);
CREATE TABLE missed_call_logs (message_row_id INTEGER, video_call INTEGER);
CREATE TABLE message_system (message_row_id INTEGER, action_type INTEGER);
CREATE TABLE message_system_group (message_row_id INTEGER, is_me_joined INTEGER);
CREATE TABLE message_system_number_change (
    message_row_id INTEGER, old_jid_row_id INTEGER, new_jid_row_id INTEGER
);
CREATE TABLE receipt_user (
    message_row_id INTEGER, receipt_timestamp INTEGER, read_timestamp INTEGER,
    played_timestamp INTEGER
);
CREATE TABLE media_hash_thumbnail (media_hash TEXT, thumbnail BLOB);
CREATE TABLE message_vcard (message_row_id INTEGER, vcard TEXT);
CREATE TABLE call_log (
    _id INTEGER PRIMARY KEY, jid_row_id INTEGER, from_me INTEGER, call_id TEXT,
    timestamp INTEGER, video_call INTEGER, duration INTEGER, call_result INTEGER,
    bytes_transferred INTEGER
);
"""

T0 = 1767225600000  # 2026-01-01T00:00:00Z, in ms as Android stores it


@dataclass
class Fixture:
    db: str
    media_zip: str
    # message _id -> key_id, per chat, as seeded
    customer_ids: List[int] = field(default_factory=list)
    key_ids: Dict[int, str] = field(default_factory=dict)
    customer_call_id: str = "CALL-CUSTOMER"
    other_call_id: str = "CALL-OTHER"


def build(dest: str) -> Fixture:
    """Write msgstore.db and media.zip under dest and describe them."""
    os.makedirs(dest, exist_ok=True)
    db_path = os.path.join(dest, "msgstore.db")
    zip_path = os.path.join(dest, "media.zip")
    fx = Fixture(db_path, zip_path)

    con = sqlite3.connect(db_path)
    con.executescript(SCHEMA)
    jids = {CUSTOMER_JID: (1, 0), OTHER_JID: (2, 0), GROUP_JID: (3, 1)}
    for raw, (jid_id, jtype) in jids.items():
        user, server = raw.split("@")
        con.execute(
            "INSERT INTO jid (_id, user, server, type, raw_string) VALUES (?, ?, ?, ?, ?)",
            (jid_id, user, server, jtype, raw),
        )
    con.execute("INSERT INTO chat (_id, jid_row_id, hidden, subject) VALUES (1, 1, 0, NULL)")
    con.execute("INSERT INTO chat (_id, jid_row_id, hidden, subject) VALUES (2, 2, 0, NULL)")
    con.execute("INSERT INTO chat (_id, jid_row_id, hidden, subject) VALUES (3, 3, 0, 'Deal group')")

    seq = iter(range(1, 1000))

    def msg(chat, from_me, mtype, text, sender=0):
        mid = next(seq)
        key = f"KEY{mid:04d}"
        con.execute(
            "INSERT INTO message (_id, chat_row_id, from_me, key_id, sender_jid_row_id,"
            " status, broadcast, timestamp, received_timestamp, message_type, text_data)"
            " VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)",
            (mid, chat, from_me, key, sender, T0 + mid * 1000, T0 + mid * 1000, mtype, text),
        )
        fx.key_ids[mid] = key
        if chat == 1:
            fx.customer_ids.append(mid)
        return mid

    def media(mid, rel, mime="image/png"):
        con.execute(
            "INSERT INTO message_media (message_row_id, file_path, mime_type, file_hash)"
            " VALUES (?, ?, ?, NULL)",
            (mid, rel, mime),
        )

    # The customer's 1:1 chat.
    first = msg(1, 0, 0, MULTILINE)
    msg(1, 1, 0, LONG)
    media(msg(1, 0, 1, CAPTION), CUSTOMER_IMAGE)
    media(msg(1, 0, 1, MISSING_CAPTION), CUSTOMER_MISSING)
    card = msg(1, 0, 4, CUSTOMER_CARD_NAME)
    con.execute("INSERT INTO message_vcard VALUES (?, ?)", (card, CUSTOMER_VCARD))
    reply = msg(1, 1, 0, REPLY)
    con.execute(
        "INSERT INTO message_quoted VALUES (?, ?, ?)", (reply, fx.key_ids[first], MULTILINE)
    )

    # Another 1:1 chat.
    msg(2, 0, 0, OTHER_TEXT)
    media(msg(2, 0, 1, "other caption"), OTHER_IMAGE)

    # A group the customer posts in: text, an image and a contact card.
    msg(3, 0, 0, GROUP_TEXT, sender=1)
    media(msg(3, 0, 1, "group caption", sender=1), GROUP_IMAGE)
    gcard = msg(3, 0, 4, GROUP_CARD_NAME, sender=1)
    con.execute("INSERT INTO message_vcard VALUES (?, ?)", (gcard, GROUP_VCARD))

    # Calls: one with the customer, one with the other number.
    con.execute(
        "INSERT INTO call_log VALUES (1, 1, 0, ?, ?, 0, 65, 5, 2048)",
        (fx.customer_call_id, T0 + 500_000),
    )
    con.execute(
        "INSERT INTO call_log VALUES (2, 2, 1, ?, ?, 1, 0, 2, 0)",
        (fx.other_call_id, T0 + 600_000),
    )
    con.commit()
    con.close()

    with zipfile.ZipFile(zip_path, "w") as z:
        for i, rel in enumerate((CUSTOMER_IMAGE, OTHER_IMAGE, GROUP_IMAGE)):
            # A regular-file mode, as Info-ZIP and shutil.make_archive write
            # it (writestr with a bare name stores 0o600 with no file type).
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            z.writestr(info, PNG + bytes([i]))
    return fx
