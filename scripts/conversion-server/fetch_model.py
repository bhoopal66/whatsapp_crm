"""Build-time download of the DeepMost PPO weights (run by the Dockerfile).

The OpenAI backend of deepmost 0.5.2 loads ``sales_model_311.zip`` from
the Hugging Face repo DeepMostInnovations/sales-conversion-model-reinf-learning
(deepmost.sales.AZURE_MODEL_URL, used for both the Azure and the OpenAI
backends). It is fetched here, at a pinned revision when one is given,
and checked against a SHA-256 when one is given, so a running container
never reaches Hugging Face.

Env: MODEL_REVISION (a commit sha; "main" when unset), MODEL_SHA256
(optional), MODEL_OUT (default /models/sales_model.zip).
"""

import hashlib
import os
import shutil
import sys

from huggingface_hub import hf_hub_download

REPO = "DeepMostInnovations/sales-conversion-model-reinf-learning"
FILENAME = "sales_model_311.zip"


def main() -> int:
    revision = os.environ.get("MODEL_REVISION") or "main"
    out = os.environ.get("MODEL_OUT") or "/models/sales_model.zip"
    expected = (os.environ.get("MODEL_SHA256") or "").strip().lower()
    path = hf_hub_download(repo_id=REPO, filename=FILENAME, revision=revision)
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    got = digest.hexdigest()
    if expected and got != expected:
        print(f"model sha256 {got} does not match MODEL_SHA256", file=sys.stderr)
        return 1
    os.makedirs(os.path.dirname(out), exist_ok=True)
    shutil.copyfile(path, out)
    print(f"model {FILENAME}@{revision} sha256 {got} -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
