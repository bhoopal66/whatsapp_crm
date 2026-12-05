"""Path and zip checks shared by the server and the worker (stdlib only)."""

from __future__ import annotations

import os
import posixpath
import shutil
import stat
import zipfile
from typing import Dict, Optional

MAX_ZIP_ENTRIES = 500_000
MAX_ZIP_TOTAL = 4 << 30  # 4 GiB uncompressed
MAX_ZIP_RATIO = 200  # uncompressed / compressed, per entry


class UnsafeArchive(Exception):
    pass


def normalise_rel(name: str) -> Optional[str]:
    """A relative POSIX path with no '..', or None when it is not one."""
    if not isinstance(name, str) or not name or "\x00" in name:
        return None
    name = name.replace("\\", "/")
    if name.startswith("/") or (len(name) > 1 and name[1] == ":"):
        return None
    parts = name.split("/")
    if any(p == ".." for p in parts):
        return None
    norm = posixpath.normpath(name)
    if norm in (".", "") or norm.startswith("../") or norm.startswith("/"):
        return None
    return norm


def index_zip(zf: zipfile.ZipFile) -> Dict[str, zipfile.ZipInfo]:
    """Every regular-file entry by normalised path; raises UnsafeArchive
    on an absolute path, '..', a symlink or device entry, or past the caps."""
    infos = zf.infolist()
    if len(infos) > MAX_ZIP_ENTRIES:
        raise UnsafeArchive("entries")
    total = 0
    out: Dict[str, zipfile.ZipInfo] = {}
    for info in infos:
        rel = normalise_rel(info.filename)
        if rel is None:
            raise UnsafeArchive("path")
        # Only a file-type that is set and is neither a file nor a folder is
        # refused (symlink, device, fifo, socket). Many writers leave the
        # type bits empty: zipfile.writestr with a bare name stores 0o600,
        # and DOS/Windows tools store no unix mode at all. Those entries
        # are plain files, and refusing them refused whole media zips.
        ftype = stat.S_IFMT(info.external_attr >> 16)
        if ftype and ftype not in (stat.S_IFREG, stat.S_IFDIR):
            raise UnsafeArchive("type")
        if info.is_dir():
            continue
        total += info.file_size
        if total > MAX_ZIP_TOTAL:
            raise UnsafeArchive("size")
        if info.file_size > (1 << 20) and (
            info.compress_size == 0 or info.file_size / info.compress_size > MAX_ZIP_RATIO
        ):
            raise UnsafeArchive("ratio")
        out[rel] = info
    return out


def extract_one(zf: zipfile.ZipFile, info: zipfile.ZipInfo, dest_root: str, rel: str) -> str:
    """Copy one entry to dest_root/rel, never writing more than it declared."""
    dest = os.path.join(dest_root, *rel.split("/"))
    root = os.path.realpath(dest_root)
    os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
    if not os.path.realpath(os.path.dirname(dest)).startswith(root + os.sep) and (
        os.path.realpath(os.path.dirname(dest)) != root
    ):
        raise UnsafeArchive("path")
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    written = 0
    with os.fdopen(fd, "wb") as out, zf.open(info) as src:
        while True:
            chunk = src.read(1 << 20)
            if not chunk:
                break
            written += len(chunk)
            if written > info.file_size:
                raise UnsafeArchive("size")
            out.write(chunk)
    return dest


def regular_file_under(root: str, rel: str) -> Optional[str]:
    """root/rel when it is a regular file (not a link) inside root."""
    path = os.path.join(root, *rel.split("/"))
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    real_root = os.path.realpath(root)
    if not os.path.realpath(path).startswith(real_root + os.sep):
        return None
    return path


def remove_tree(path: str) -> None:
    shutil.rmtree(path, ignore_errors=True)
