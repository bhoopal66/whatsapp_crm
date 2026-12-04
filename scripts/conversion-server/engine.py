"""The DeepMost scorer behind POST /score.

DeepMost 0.5.2 (MIT, https://pypi.org/project/deepmost/0.5.2/) predicts a
sales conversation's conversion probability with a PPO network whose
input is an OpenAI embedding of the conversation plus five metrics an
OpenAI chat model reads from it (engagement, effectiveness, length,
progress; outcome is fixed at 0.5 by the package). The network is used
as published: nothing here retrains it or changes its input.

What this module changes around the package, and why:

* The PPO weights are loaded ONCE at start-up (they do not depend on the
  key), not per request. ``SalesPredictor.__init__`` would reload them
  and build its own OpenAI client, so the predictor is assembled from
  the package's own classes instead (``_assemble``): the same attributes
  its ``__init__`` sets, with the shared model.
* The workspace's OpenAI key arrives with each request. It is held only
  by that request's OpenAI client (``timeout`` and ``max_retries``
  bounded: the package's client has a 600 s default) and dropped when
  the request ends. No cache keyed by the key: a cached client would
  keep the key in memory between requests, and the per-request cost is
  two tiny probe calls (the same probes the package's ``__init__``
  makes).
* ``Agent.analyze_conversation_progression`` calls
  ``predict_conversion`` on every prefix, one after the other, each
  non-incremental (no state carried between prefixes). With 60 turns
  that is 120 OpenAI calls in series. The same call is made here on at
  most ``max_points`` prefixes (always including the whole chat), in a
  small thread pool, so the result for a prefix is exactly what the
  package's loop gives for it.
* The package turns a failed embedding call into a zero vector and
  carries on; a probability from a zero vector means nothing, so a
  failed embedding call fails the request (``embedding_failed``). A
  failed metrics call falls back to the package's keyword heuristics, as
  it does in the package; the response says how many points did.
"""

from __future__ import annotations

import math
import threading
import time
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from typing import Any, Callable, Dict, List, Optional

MODEL_VERSION = "deepmost-0.5.2"

# The package's metric keys worth returning (numbers in 0..1); its
# probability_trajectory is random noise and is never returned.
METRIC_KEYS = (
    "customer_engagement",
    "sales_effectiveness",
    "engagement_trend",
    "objection_count",
    "urgency_level",
    "pricing_sensitivity",
    "decision_authority_signals",
)


class ScoreError(Exception):
    """A refusal with a stable code; never carries the key or any text."""

    def __init__(self, code: str, status: int) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


def sample_points(n: int, max_points: int) -> List[int]:
    """Prefix lengths to score: at most ``max_points``, evenly spread,
    always ending with ``n`` (the whole chat). 1-based, ascending."""
    if n <= 0:
        return []
    k = max(1, min(n, max_points))
    if k == 1:
        return [n]
    points = {round(1 + i * (n - 1) / (k - 1)) for i in range(k)}
    points.add(n)
    return sorted(points)


class _Recorder:
    """Counts failed OpenAI calls the package swallows."""

    def __init__(self) -> None:
        self.embedding_failures = 0
        self.chat_failures = 0
        self._lock = threading.Lock()

    def bump(self, kind: str) -> None:
        with self._lock:
            if kind == "embedding":
                self.embedding_failures += 1
            else:
                self.chat_failures += 1


class _Create:
    def __init__(self, inner: Any, recorder: _Recorder, kind: str) -> None:
        self._inner = inner
        self._recorder = recorder
        self._kind = kind

    def create(self, *args: Any, **kwargs: Any) -> Any:
        try:
            return self._inner.create(*args, **kwargs)
        except Exception:
            self._recorder.bump(self._kind)
            raise


class _Chat:
    def __init__(self, chat: Any, recorder: _Recorder) -> None:
        self.completions = _Create(chat.completions, recorder, "chat")


class _RecordingClient:
    """The slice of the OpenAI client the package uses, with failures
    counted (and re-raised, so the package's own handling still runs)."""

    def __init__(self, client: Any, recorder: _Recorder) -> None:
        self.embeddings = _Create(client.embeddings, recorder, "embedding")
        self.chat = _Chat(client.chat, recorder)


class _LockedModel:
    """The shared PPO model; its predict is serialised across requests."""

    def __init__(self, model: Any) -> None:
        self._model = model
        self._lock = threading.Lock()
        self.observation_space = model.observation_space

    def predict(self, *args: Any, **kwargs: Any) -> Any:
        with self._lock:
            return self._model.predict(*args, **kwargs)


def _openai_error_code(err: Exception) -> ScoreError:
    name = type(err).__name__
    if name in ("AuthenticationError", "PermissionDeniedError"):
        return ScoreError("openai_key_rejected", 502)
    if name == "RateLimitError":
        return ScoreError("openai_rate_limited", 502)
    if name in ("APITimeoutError", "APIConnectionError"):
        return ScoreError("openai_unreachable", 502)
    return ScoreError("openai_failed", 502)


class DeepMostScorer:
    """Loads the PPO model once; scores one conversation per call."""

    def __init__(
        self,
        model_path: str,
        embedding_model: str = "text-embedding-3-large",
        chat_model: str = "gpt-4o-mini",
        max_points: int = 12,
        point_workers: int = 4,
        openai_timeout: float = 20.0,
    ) -> None:
        from stable_baselines3 import PPO  # heavy: torch

        model = PPO.load(model_path, device="cpu")
        if getattr(model, "observation_space", None) is None:
            raise ValueError("PPO model has no observation_space")
        self._model = _LockedModel(model)
        # The package's layout: embedding + 5 metrics + turn + 10 previous.
        self._embedding_dim = int(model.observation_space.shape[0]) - 16
        if self._embedding_dim <= 0:
            raise ValueError("PPO model has an unexpected observation space")
        self.embedding_model = embedding_model
        self.chat_model = chat_model
        self.max_points = max_points
        self.point_workers = point_workers
        self.openai_timeout = openai_timeout

    # -- assembly ---------------------------------------------------
    def _provider(self, api_key: str, recorder: _Recorder) -> Any:
        """deepmost's OpenAIEmbeddings, as its __init__ builds it, with a
        bounded client that counts failures and keeps no copy of the key."""
        from deepmost.core.embeddings import OpenAIEmbeddings
        from openai import OpenAI

        raw = OpenAI(api_key=api_key, timeout=self.openai_timeout, max_retries=1)
        provider = OpenAIEmbeddings.__new__(OpenAIEmbeddings)
        provider.api_key = None
        provider.embedding_model = self.embedding_model
        provider.chat_model = self.chat_model
        provider.expected_dim = self._embedding_dim
        provider.native_dim = 0
        provider.MAX_TURNS_REFERENCE = 1000
        provider.client = _RecordingClient(raw, recorder)
        provider._raw_client = raw
        # The package's probes: the embedding one must pass (it checks the
        # key); a failed chat probe turns LLM metrics off, as there.
        try:
            probe = raw.embeddings.create(input="test", model=self.embedding_model)
            provider.native_dim = len(probe.data[0].embedding)
        except Exception as err:  # noqa: BLE001 - mapped to a code
            raw.close()
            raise _openai_error_code(err) from None
        try:
            raw.chat.completions.create(
                model=self.chat_model,
                messages=[{"role": "user", "content": "test"}],
                max_tokens=5,
            )
            provider.chat_available = True
        except Exception:  # noqa: BLE001 - the package's own fallback
            provider.chat_available = False
        return provider

    def _assemble(self, provider: Any) -> Any:
        """A deepmost sales.Agent on the shared model and this provider:
        the attributes SalesPredictor.__init__ and Agent.__init__ set."""
        import torch
        from deepmost.core.predictor import SalesPredictor
        from deepmost.sales import Agent

        predictor = SalesPredictor.__new__(SalesPredictor)
        predictor.ppo_device = torch.device("cpu")
        predictor.inference_device = torch.device("cpu")
        predictor.model = self._model
        predictor.expected_embedding_dim = self._embedding_dim
        predictor.embedding_provider = provider
        predictor.backend_type = "openai"
        predictor.conversation_states = {}
        agent = Agent.__new__(Agent)
        agent.backend_type = "openai"
        agent.predictor = predictor
        return agent

    # -- scoring ----------------------------------------------------
    def score(
        self, conversation: List[Dict[str, str]], api_key: str, deadline: float
    ) -> Dict[str, Any]:
        recorder = _Recorder()
        provider = self._provider(api_key, recorder)
        try:
            agent = self._assemble(provider)
            return run_points(
                lambda prefix: agent.predict(prefix, conversation_id="score"),
                conversation,
                self.max_points,
                self.point_workers,
                deadline,
                recorder,
                llm_metrics=bool(provider.chat_available),
                # On a timeout or failure, cut the OpenAI client so the
                # prefix threads still running end now, not at their timeout.
                on_abort=lambda: provider._raw_client.close(),
            )
        finally:
            provider.client = None
            provider._raw_client.close()
            provider._raw_client = None


def run_points(
    predict: Callable[[List[Dict[str, str]]], Dict[str, Any]],
    conversation: List[Dict[str, str]],
    max_points: int,
    workers: int,
    deadline: float,
    recorder: Optional[_Recorder] = None,
    llm_metrics: bool = True,
    on_abort: Optional[Callable[[], None]] = None,
) -> Dict[str, Any]:
    """Predict each sampled prefix (in parallel) and shape the answer.
    Raises ScoreError on the deadline or a failed embedding call.

    It returns or raises only once every prefix thread has finished or was
    cancelled before starting: the server's worker slot is released after
    this, so CONVERSION_WORKERS bounds the OpenAI work actually running. On
    a timeout or failure ``on_abort`` runs first (the engine closes the
    request's OpenAI client) so running threads end quickly."""
    recorder = recorder or _Recorder()
    points = sample_points(len(conversation), max_points)
    if not points:
        raise ScoreError("empty_conversation", 422)
    pool = ThreadPoolExecutor(max_workers=max(1, workers))
    try:
        futures = {pool.submit(predict, conversation[:k]): k for k in points}
        remaining = deadline - time.monotonic()
        done, pending = wait(
            futures, timeout=max(0.0, remaining), return_when=FIRST_EXCEPTION
        )
        failed = any(f.exception() is not None for f in done)
        if failed or pending:
            if on_abort is not None:
                try:
                    on_abort()
                except Exception:  # noqa: BLE001 - best effort
                    pass
            raise ScoreError("model_failed" if failed else "timeout", 500 if failed else 504)
    finally:
        # Waits for running threads; queued ones are cancelled.
        pool.shutdown(wait=True, cancel_futures=True)
    if recorder.embedding_failures:
        raise ScoreError("embedding_failed", 502)

    by_point = {futures_k: f.result() for f, futures_k in futures.items()}
    turns = []
    for k in points:
        p = float(by_point[k]["probability"])
        if not math.isfinite(p):
            raise ScoreError("model_failed", 500)
        turns.append(
            {
                "turn": k,
                "speaker": conversation[k - 1]["speaker"],
                "probability": round(min(1.0, max(0.0, p)), 4),
            }
        )
    final_metrics = by_point[points[-1]].get("metrics") or {}
    metrics: Dict[str, Any] = {}
    for key in METRIC_KEYS:
        v = final_metrics.get(key)
        if isinstance(v, (int, float)) and math.isfinite(v):
            metrics[key] = round(float(v), 4)
    metrics["llm_metrics"] = llm_metrics and recorder.chat_failures == 0
    return {
        "turns": turns,
        "final_probability": turns[-1]["probability"],
        "model": MODEL_VERSION,
        "metrics": metrics,
    }
