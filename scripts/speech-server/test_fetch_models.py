"""Tests for the build-time download: a file is kept only if it is the one
named by its sha256."""

from __future__ import annotations

import hashlib
import io
import re

import pytest

import fetch_models

DATA = b"weights" * 1000
SHA = hashlib.sha256(DATA).hexdigest()


class Answer(io.BytesIO):
    def __init__(self, data, length):
        super().__init__(data)
        self.headers = {"Content-Length": str(length)}


@pytest.fixture
def answers(monkeypatch):
    queue = []
    monkeypatch.setattr(
        fetch_models.urllib.request, "urlopen", lambda url, timeout: queue.pop(0)
    )
    monkeypatch.setattr(fetch_models.time, "sleep", lambda seconds: None)
    one = fetch_models.Model("o/r", "0" * 40, {"model.bin": SHA})
    monkeypatch.setattr(fetch_models, "MODELS", {"m": one})
    return queue


def test_every_file_is_pinned():
    for model in fetch_models.MODELS.values():
        assert re.fullmatch(r"[0-9a-f]{40}", model.revision)
        assert all(re.fullmatch(r"[0-9a-f]{64}", s) for s in model.files.values())


def test_the_right_file_is_kept(answers, tmp_path):
    answers.append(Answer(DATA, len(DATA)))
    assert fetch_models.main(str(tmp_path)) == 0
    assert (tmp_path / "m" / "model.bin").read_bytes() == DATA


def test_another_file_is_refused_and_not_kept(answers, tmp_path):
    answers.append(Answer(DATA[:-1] + b"!", len(DATA)))
    assert fetch_models.main(str(tmp_path)) == 1
    assert list((tmp_path / "m").iterdir()) == []


def test_a_download_cut_short_is_tried_again(answers, tmp_path):
    answers.extend([Answer(DATA[:100], len(DATA)), Answer(DATA, len(DATA))])
    assert fetch_models.main(str(tmp_path)) == 0
