"""Build-time download of the DeepMost PPO weights (run by the Dockerfile).

The OpenAI backend of deepmost 0.5.2 loads ``sales_model_311.zip`` from
the Hugging Face repo DeepMostInnovations/sales-conversion-model-reinf-learning
(deepmost.sales.AZURE_MODEL_URL, used for both the Azure and the OpenAI
backends). ``PPO.load`` unpickles that file (cloudpickle) inside the
process that holds every workspace's OpenAI key, so the build refuses to
run without BOTH a pinned commit and the file's SHA-256, and checks the
download against the hash before it is saved. A running container never
reaches Hugging Face.

Env: MODEL_REVISION (the repo's 40-hex commit sha), MODEL_SHA256 (the
file's 64-hex sha256), MODEL_OUT (default /models/sales_model.zip).
How to get the two values: scripts/conversion-server/README.md, "Pinning
the model".
"""

import hashlib
import os
import re
import shutil
import sys
from typing import Optional

REPO = "DeepMostInnovations/sales-conversion-model-reinf-learning"
FILENAME = "sales_model_311.zip"

HOW_TO_PIN = f"""\
The model must be pinned: set both build args.
  MODEL_REVISION  the repo's commit sha (40 hex characters):
    curl -s https://huggingface.co/api/models/{REPO}/revision/main | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])'
  MODEL_SHA256    the sha256 of {FILENAME} AT THAT COMMIT:
    curl -L -o {FILENAME} https://huggingface.co/{REPO}/resolve/<MODEL_REVISION>/{FILENAME}
    sha256sum {FILENAME}
Then: docker build --build-arg MODEL_REVISION=<sha> --build-arg MODEL_SHA256=<sha256> scripts/conversion-server
(see scripts/conversion-server/README.md, "Pinning the model")."""


def check_pins(revision: str, sha256: str) -> Optional[str]:
    """Why the pins are not acceptable, or None."""
    if not re.fullmatch(r"[0-9a-f]{40}", revision or ""):
        return "MODEL_REVISION must be a 40-character lower-case hex commit sha."
    if not re.fullmatch(r"[0-9a-f]{64}", sha256 or ""):
        return "MODEL_SHA256 must be a 64-character lower-case hex sha256."
    return None


def file_sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> int:
    revision = (os.environ.get("MODEL_REVISION") or "").strip().lower()
    expected = (os.environ.get("MODEL_SHA256") or "").strip().lower()
    out = os.environ.get("MODEL_OUT") or "/models/sales_model.zip"
    problem = check_pins(revision, expected)
    if problem:
        print(f"{problem}\n\n{HOW_TO_PIN}", file=sys.stderr)
        return 2

    from huggingface_hub import hf_hub_download

    path = hf_hub_download(repo_id=REPO, filename=FILENAME, revision=revision)
    got = file_sha256(path)
    if got != expected:
        print(
            f"{FILENAME}@{revision} has sha256 {got}, not MODEL_SHA256 {expected}: refusing it.",
            file=sys.stderr,
        )
        return 1
    os.makedirs(os.path.dirname(out), exist_ok=True)
    shutil.copyfile(path, out)
    # Checked again where it will be loaded from.
    if file_sha256(out) != expected:
        os.remove(out)
        print("the copied model does not match MODEL_SHA256", file=sys.stderr)
        return 1
    print(f"model {FILENAME}@{revision} sha256 {got} -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
