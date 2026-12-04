"""Tests for the conversion sidecar, with no model and no network.

    pip install -r requirements-dev.txt numpy==2.4.1
    pytest -q scripts/conversion-server

The server tests use a fake scorer. The engine tests that need deepmost
run the real deepmost 0.5.2 source with torch, stable-baselines3 and the
OpenAI client stubbed: set DEEPMOST_SRC to a folder holding the unpacked
wheel (``pip download deepmost==0.5.2 --no-deps`` and unzip); they are
skipped without it. The real PPO model is never run here.
"""

from __future__ import annotations

import json
import logging
import os
import sys
import threading
import time
import types

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(__file__))

import engine  # noqa: E402
import server  # noqa: E402

TOKEN = "t" * 40
KEY = "sk-test-" + "k" * 40


class FakeScorer:
    def __init__(self, result=None, error=None, delay=0.0):
        self.result = result or {
            "turns": [{"turn": 1, "speaker": "customer", "probability": 0.42}],
            "final_probability": 0.42,
            "model": engine.MODEL_VERSION,
            "metrics": {"llm_metrics": True},
        }
        self.error = error
        self.delay = delay
        self.calls = []

    def score(self, conversation, api_key, deadline):
        self.calls.append((conversation, api_key))
        if self.delay:
            time.sleep(self.delay)
        if self.error:
            raise self.error
        return self.result


def client_for(scorer, token=TOKEN, **kw):
    return TestClient(server.create_app(lambda: scorer, token=token, **kw))


def body(turns=None, key=KEY):
    return {
        "conversation": turns
        or [
            {"speaker": "customer", "message": "I need a business loan"},
            {"speaker": "sales_rep", "message": "Happy to help"},
        ],
        "openai_api_key": key,
    }


def post(c, payload, token=TOKEN):
    headers = {"Authorization": f"Bearer {token}"} if token is not None else {}
    return c.post("/score", json=payload, headers=headers)


# -- auth -------------------------------------------------------------
def test_refuses_when_no_token_is_configured():
    c = client_for(FakeScorer(), token=None)
    r = post(c, body())
    assert r.status_code == 503 and r.json() == {"error": "not_configured"}


def test_refuses_a_wrong_or_missing_token():
    scorer = FakeScorer()
    c = client_for(scorer)
    assert post(c, body(), token="wrong").status_code == 401
    assert post(c, body(), token=None).status_code == 401
    assert scorer.calls == []


def test_health_needs_no_token_and_says_nothing_secret():
    r = client_for(FakeScorer()).get("/healthz")
    assert r.status_code == 200
    assert r.json()["model"] == "deepmost-0.5.2"
    assert TOKEN not in r.text


# -- limits -----------------------------------------------------------
def test_caps_turns_message_length_and_body_size():
    c = client_for(FakeScorer())
    many = [{"speaker": "customer", "message": "hi"}] * 201
    assert post(c, body(many)).status_code == 400
    long = [{"speaker": "customer", "message": "x" * 4001}]
    assert post(c, body(long)).status_code == 400
    ok = [{"speaker": "customer", "message": "x" * 4000}]
    assert post(c, body(ok)).status_code == 200
    huge = [{"speaker": "customer", "message": "x" * 3900}] * 60
    r = post(c, body(huge))
    assert r.status_code == 413 and r.json() == {"error": "too_large"}


@pytest.mark.parametrize(
    "payload",
    [
        {"conversation": [], "openai_api_key": KEY},
        {"conversation": [{"speaker": "boss", "message": "x"}], "openai_api_key": KEY},
        {"conversation": [{"speaker": "customer", "message": 3}], "openai_api_key": KEY},
        {"conversation": [{"speaker": "customer", "message": "x"}]},
        {"conversation": [{"speaker": "customer", "message": "x"}], "openai_api_key": "short"},
        ["not", "an", "object"],
    ],
)
def test_rejects_malformed_bodies_without_echoing_them(payload):
    r = post(client_for(FakeScorer()), payload)
    assert r.status_code == 400
    assert r.json() == {"error": "invalid_request"}
    assert KEY not in r.text


def test_rejects_invalid_json():
    c = client_for(FakeScorer())
    r = c.post(
        "/score",
        content=b"{not json",
        headers={"Authorization": f"Bearer {TOKEN}", "content-type": "application/json"},
    )
    assert r.status_code == 400


# -- scoring ----------------------------------------------------------
def test_scores_and_passes_the_key_only_to_the_scorer():
    scorer = FakeScorer()
    r = post(client_for(scorer), body())
    assert r.status_code == 200
    assert r.json()["final_probability"] == 0.42
    assert KEY not in r.text
    (conversation, key), = scorer.calls
    assert key == KEY and conversation[0]["speaker"] == "customer"


def test_maps_a_score_error_to_its_code():
    scorer = FakeScorer(error=engine.ScoreError("openai_key_rejected", 502))
    r = post(client_for(scorer), body())
    assert r.status_code == 502 and r.json() == {"error": "openai_key_rejected"}


def test_an_unexpected_error_is_a_bare_code_and_logs_no_key(caplog):
    scorer = FakeScorer(error=RuntimeError(f"boom {KEY}"))
    with caplog.at_level(logging.INFO):
        r = post(client_for(scorer), body())
    assert r.status_code == 500 and r.json() == {"error": "model_failed"}
    assert KEY not in caplog.text and KEY not in r.text


def test_one_request_too_many_is_busy_not_queued():
    gate = threading.Event()

    class Slow(FakeScorer):
        def score(self, conversation, api_key, deadline):
            gate.wait(5)
            return self.result

    c = client_for(Slow(), workers=1)
    results = {}

    def first():
        results["first"] = post(c, body()).status_code

    t = threading.Thread(target=first)
    t.start()
    time.sleep(0.3)
    r = post(c, body())
    gate.set()
    t.join(5)
    assert r.status_code == 503 and r.json() == {"error": "busy"}
    assert results["first"] == 200
    # The slot is free again.
    assert post(c, body()).status_code == 200


def test_the_deadline_answers_504():
    c = client_for(FakeScorer(delay=1.5), deadline_seconds=-1.9)
    r = post(c, body())
    assert r.status_code == 504 and r.json() == {"error": "timeout"}


def test_log_filter_scrubs_keys():
    rec = logging.LogRecord("x", logging.ERROR, "f", 1, "bad key %s", (KEY,), None)
    server._ScrubKeys().filter(rec)
    assert KEY not in rec.getMessage() and "sk-[redacted]" in rec.getMessage()


# -- engine: sampling and shaping -------------------------------------
def test_sample_points_spread_and_end_with_the_whole_chat():
    assert engine.sample_points(0, 12) == []
    assert engine.sample_points(1, 12) == [1]
    assert engine.sample_points(5, 12) == [1, 2, 3, 4, 5]
    pts = engine.sample_points(60, 12)
    assert len(pts) == 12 and pts[0] == 1 and pts[-1] == 60
    assert pts == sorted(set(pts))
    assert engine.sample_points(60, 1) == [60]


def _conv(n):
    return [
        {"speaker": "customer" if i % 2 == 0 else "sales_rep", "message": f"m{i}"}
        for i in range(n)
    ]


def test_run_points_predicts_each_prefix_and_shapes_the_answer():
    seen = []

    def predict(prefix):
        seen.append(len(prefix))
        return {"probability": len(prefix) / 10, "metrics": {"customer_engagement": 0.7, "probability_trajectory": {0: 0.3}}}

    out = engine.run_points(predict, _conv(6), 3, 2, time.monotonic() + 5)
    assert sorted(seen) == [1, 4, 6]
    assert [t["turn"] for t in out["turns"]] == [1, 4, 6]
    assert out["turns"][1]["speaker"] == "sales_rep"
    assert out["final_probability"] == 0.6
    assert out["metrics"] == {"customer_engagement": 0.7, "llm_metrics": True}
    assert "message" not in json.dumps(out)


def test_run_points_fails_on_a_swallowed_embedding_failure():
    rec = engine._Recorder()
    rec.bump("embedding")
    with pytest.raises(engine.ScoreError) as e:
        engine.run_points(lambda p: {"probability": 0.5}, _conv(2), 4, 1, time.monotonic() + 5, rec)
    assert e.value.code == "embedding_failed"


def test_run_points_reports_metric_fallbacks():
    rec = engine._Recorder()
    rec.bump("chat")
    out = engine.run_points(lambda p: {"probability": 0.5, "metrics": {}}, _conv(2), 4, 1, time.monotonic() + 5, rec)
    assert out["metrics"]["llm_metrics"] is False


def test_run_points_deadline_and_model_errors():
    with pytest.raises(engine.ScoreError) as e:
        engine.run_points(lambda p: time.sleep(1) or {"probability": 0.5}, _conv(2), 2, 2, time.monotonic() + 0.1)
    assert e.value.code == "timeout"

    def boom(p):
        raise ValueError("x")

    with pytest.raises(engine.ScoreError) as e:
        engine.run_points(boom, _conv(2), 2, 2, time.monotonic() + 5)
    assert e.value.code == "model_failed"


# -- engine with the real deepmost source (stubbed torch/SB3/OpenAI) --
DEEPMOST_SRC = os.environ.get("DEEPMOST_SRC")


def _install_stubs(monkeypatch, obs_dim):
    import numpy as np

    torch = types.ModuleType("torch")
    torch.device = lambda name: name
    torch.cuda = types.SimpleNamespace(is_available=lambda: False)
    nn = types.ModuleType("torch.nn")

    class Module:
        def __init__(self, *a, **k):
            pass

    nn.Module = Module
    nn.Sequential = nn.Linear = nn.ReLU = Module
    torch.nn = nn
    torch.Tensor = object
    transformers = types.ModuleType("transformers")
    transformers.AutoTokenizer = transformers.AutoModel = object
    sb3 = types.ModuleType("stable_baselines3")
    sb3_common = types.ModuleType("stable_baselines3.common")
    sb3_layers = types.ModuleType("stable_baselines3.common.torch_layers")
    sb3_layers.BaseFeaturesExtractor = Module

    class FakePPO:
        observation_space = types.SimpleNamespace(shape=(obs_dim,))
        seen = []

        @classmethod
        def load(cls, path, device=None):
            return cls()

        def predict(self, obs, deterministic=True):
            FakePPO.seen.append(obs)
            # Probability from the metrics slice: customer_engagement.
            return np.array([float(obs[obs_dim - 16])]), None

    sb3.PPO = FakePPO
    smol = types.ModuleType("smolagents")
    smol.CodeAgent = smol.TransformersModel = smol.WebSearchTool = object
    gym = types.ModuleType("gymnasium")
    gym.spaces = types.SimpleNamespace(Box=object)
    for name, mod in {
        "torch": torch,
        "torch.nn": nn,
        "transformers": transformers,
        "stable_baselines3": sb3,
        "stable_baselines3.common": sb3_common,
        "stable_baselines3.common.torch_layers": sb3_layers,
        "gymnasium": gym,
        "smolagents": smol,
    }.items():
        monkeypatch.setitem(sys.modules, name, mod)
    return FakePPO


class _FakeOpenAI:
    instances = []

    def __init__(self, api_key=None, timeout=None, max_retries=None, fail_embed=False):
        self.api_key = api_key
        self.timeout = timeout
        self.max_retries = max_retries
        self.closed = False
        outer = self
        self.embed_calls = 0

        class Emb:
            def create(self_inner, input, model):
                outer.embed_calls += 1
                if outer.fail_embed and outer.embed_calls > 1:
                    raise RuntimeError("embedding down")
                return types.SimpleNamespace(data=[types.SimpleNamespace(embedding=[0.1] * 8)])

        class Comp:
            def create(self_inner, model, messages, max_tokens=None, temperature=None):
                content = '{"customer_engagement": 0.8, "sales_effectiveness": 0.6}'
                return types.SimpleNamespace(
                    choices=[types.SimpleNamespace(message=types.SimpleNamespace(content=content))]
                )

        self.fail_embed = fail_embed
        self.embeddings = Emb()
        self.chat = types.SimpleNamespace(completions=Comp())
        _FakeOpenAI.instances.append(self)

    def close(self):
        self.closed = True


@pytest.mark.skipif(not DEEPMOST_SRC, reason="set DEEPMOST_SRC to the unpacked deepmost 0.5.2 wheel")
@pytest.mark.parametrize("fail_embed", [False, True])
def test_deepmost_scorer_runs_the_package_on_each_prefix(monkeypatch, fail_embed):
    ppo = _install_stubs(monkeypatch, obs_dim=8 + 16)
    monkeypatch.syspath_prepend(DEEPMOST_SRC)
    openai_mod = types.ModuleType("openai")
    openai_mod.OpenAI = lambda **kw: _FakeOpenAI(fail_embed=fail_embed, **kw)
    monkeypatch.setitem(sys.modules, "openai", openai_mod)
    for name in [m for m in sys.modules if m.startswith("deepmost")]:
        monkeypatch.delitem(sys.modules, name)

    scorer = engine.DeepMostScorer("/nowhere.zip", max_points=3, point_workers=2, openai_timeout=7)
    _FakeOpenAI.instances.clear()
    conv = _conv(5)
    if fail_embed:
        with pytest.raises(engine.ScoreError) as e:
            scorer.score(conv, KEY, time.monotonic() + 10)
        assert e.value.code == "embedding_failed"
        return
    out = scorer.score(conv, KEY, time.monotonic() + 10)
    (client,) = _FakeOpenAI.instances
    assert client.api_key == KEY and client.timeout == 7 and client.max_retries == 1
    assert client.closed
    # Probe + one embedding per sampled prefix (1, 3, 5).
    assert client.embed_calls == 4
    assert [t["turn"] for t in out["turns"]] == [1, 3, 5]
    # The fake PPO answers the engagement metric the package read from the
    # chat model: the package's own observation layout reached it.
    assert out["final_probability"] == 0.8
    assert out["metrics"]["customer_engagement"] == 0.8
    assert out["metrics"]["llm_metrics"] is True
    assert out["model"] == "deepmost-0.5.2"
    assert len(ppo.seen) == 3
    assert KEY not in json.dumps(out)


def test_run_points_holds_until_running_prefixes_end_and_cuts_the_client():
    started, finished, aborted = [], [], []
    gate = threading.Event()

    def predict(prefix):
        started.append(len(prefix))
        gate.wait(2)  # released by on_abort, as closing the client would
        finished.append(len(prefix))
        return {"probability": 0.5}

    def abort():
        aborted.append(True)
        gate.set()

    with pytest.raises(engine.ScoreError) as e:
        engine.run_points(predict, _conv(8), 8, 2, time.monotonic() + 0.2, on_abort=abort)
    assert e.value.code == "timeout"
    assert aborted == [True]
    # Nothing still running when it returns; queued prefixes never started.
    assert sorted(finished) == sorted(started)
    assert len(started) == 2


# -- fetch_model: the weights must be pinned ---------------------------
import fetch_model  # noqa: E402


def test_fetch_model_requires_both_pins():
    good_rev, good_sha = "a" * 40, "b" * 64
    assert fetch_model.check_pins(good_rev, good_sha) is None
    assert fetch_model.check_pins("main", good_sha)
    assert fetch_model.check_pins("", good_sha)
    assert fetch_model.check_pins(good_rev, "")
    assert fetch_model.check_pins(good_rev, "b" * 63)
    assert fetch_model.check_pins("A" * 40, good_sha)


def test_fetch_model_refuses_to_build_unpinned_and_says_how(monkeypatch, capsys):
    monkeypatch.delenv("MODEL_REVISION", raising=False)
    monkeypatch.delenv("MODEL_SHA256", raising=False)
    assert fetch_model.main() == 2
    err = capsys.readouterr().err
    assert "api/models/DeepMostInnovations/sales-conversion-model-reinf-learning/revision/main" in err
    assert "sha256sum" in err


def test_fetch_model_refuses_a_file_with_the_wrong_hash(monkeypatch, tmp_path):
    import hashlib

    f = tmp_path / "dl.zip"
    f.write_bytes(b"not the model")
    hub = types.ModuleType("huggingface_hub")
    hub.hf_hub_download = lambda **kw: str(f)
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)
    out = tmp_path / "out" / "model.zip"
    monkeypatch.setenv("MODEL_REVISION", "a" * 40)
    monkeypatch.setenv("MODEL_SHA256", "b" * 64)
    monkeypatch.setenv("MODEL_OUT", str(out))
    assert fetch_model.main() == 1
    assert not out.exists()
    monkeypatch.setenv("MODEL_SHA256", hashlib.sha256(b"not the model").hexdigest())
    assert fetch_model.main() == 0
    assert out.read_bytes() == b"not the model"
