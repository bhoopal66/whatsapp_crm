"""Build-time download of the speech models (run by the Dockerfile).

    python fetch_models.py /models

Every file is fetched at a fixed commit and refused unless its sha256 is
the one below, the small ones too: a tokenizer or a vocabulary from another
version gives wrong text without any error. A running container never
reaches Hugging Face. Standard library only, so this stage needs no pip.
"""

from __future__ import annotations

import hashlib
import os
import sys
import time
import urllib.request
from typing import Dict, NamedTuple


class Model(NamedTuple):
    repo: str
    revision: str
    files: Dict[str, str]  # name -> sha256


# All MIT licensed.
MODELS: Dict[str, Model] = {
    "whisper-turbo": Model(
        "dropbox-dash/faster-whisper-large-v3-turbo",
        "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
        {
            "config.json": "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e",
            "model.bin": "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da",
            "preprocessor_config.json": "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711",
            "tokenizer.json": "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd",
            "vocabulary.json": "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1",
        },
    ),
    "whisper-base": Model(
        "Systran/faster-whisper-base",
        "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
        {
            "config.json": "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a",
            "model.bin": "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    ),
    "indic-hi": Model(
        "OpenVoiceOS/ai4bharat-indicconformer-hi-onnx",
        "8960b8611af5b8c375d442d52907360176410c8b",
        {
            "config.json": "4bfb1d53736f8b675b784d6ece61f5b8e7ae73ca2c0ed4c232e9135ac44ab909",
            "model.int8.onnx": "c2044177b6d44494fe40be755466845a4c7bd1b5a5d1f6a15b33b2b4ba6011cd",
            "vocab.txt": "152e58dc9469feb8f74fb006245616ad7cd91b3f7a5ace72ec53f970db10c981",
        },
    ),
    "indic-ml": Model(
        "OpenVoiceOS/ai4bharat-indicconformer-ml-onnx",
        "e3c79c0a33835432119fd27bf7d53a40138a6401",
        {
            "config.json": "4bfb1d53736f8b675b784d6ece61f5b8e7ae73ca2c0ed4c232e9135ac44ab909",
            "model.int8.onnx": "e1d1bfd48ecc92d3731b40f14e4ed68741b7365d42835ae0fab87ea2fdb9a415",
            "vocab.txt": "6b025c3055708763a952d21b73556ed02c9abd88cc706ff42e3cb94a984bdb88",
        },
    ),
    "indic-ta": Model(
        "OpenVoiceOS/ai4bharat-indicconformer-ta-onnx",
        "10e43940d12106763c3aebe1922b70d37fc0c6fd",
        {
            "config.json": "4bfb1d53736f8b675b784d6ece61f5b8e7ae73ca2c0ed4c232e9135ac44ab909",
            "model.int8.onnx": "b96af48383b0bd4b31014cddf3810e253c89865776264562a88926bfec339b48",
            "vocab.txt": "f5a7955261f7eb7156521eecaf17a89521a507d2b740a3a60a2e6f6fb9b3ad36",
        },
    ),
}

CHUNK = 1 << 20
TRIES = 4


def fetch(url: str, path: str, sha256: str) -> int:
    """Downloads url to path and returns its size; ValueError when it is not
    the file that was asked for, OSError when the download failed."""
    digest = hashlib.sha256()
    size = 0
    part = f"{path}.part"
    try:
        with urllib.request.urlopen(url, timeout=60) as res, open(part, "wb") as out:
            length = res.headers.get("Content-Length")
            while chunk := res.read(CHUNK):
                digest.update(chunk)
                size += len(chunk)
                out.write(chunk)
        if length is not None and size != int(length):
            raise OSError(f"got {size} of {length} bytes")
        if digest.hexdigest() != sha256:
            raise ValueError(f"sha256 is {digest.hexdigest()}, not {sha256}")
        os.replace(part, path)
    finally:
        if os.path.exists(part):
            os.remove(part)
    return size


def main(out: str) -> int:
    for folder, model in MODELS.items():
        os.makedirs(os.path.join(out, folder), exist_ok=True)
        for name, sha256 in model.files.items():
            url = f"https://huggingface.co/{model.repo}/resolve/{model.revision}/{name}"
            for attempt in range(1, TRIES + 1):
                try:
                    size = fetch(url, os.path.join(out, folder, name), sha256)
                    break
                except ValueError as err:
                    print(f"{folder}/{name}: {err}: refusing it", file=sys.stderr)
                    return 1
                except OSError as err:
                    print(f"{folder}/{name}: {err} (try {attempt})", file=sys.stderr)
                    if attempt == TRIES:
                        return 1
                    time.sleep(5 * attempt)
            print(f"{folder}/{name}: {size} bytes, sha256 {sha256} ok", flush=True)
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: fetch_models.py <folder>")
    sys.exit(main(sys.argv[1]))
