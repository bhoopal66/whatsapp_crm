"""Tests for the engine's pure parts: no models, no network."""

from __future__ import annotations

import io
import time
import wave

import numpy as np
import pytest

from engine import (
    SAMPLE_RATE,
    AudioError,
    decide_languages,
    decode,
    group_runs,
    join_turns,
    looks_invented,
)


def spans(*seconds):
    return [(int(a * SAMPLE_RATE), int(b * SAMPLE_RATE)) for a, b in seconds]


def wav(seconds, rate=8000, channels=1, hz=440.0):
    t = np.arange(int(seconds * rate)) / rate
    tone = (np.sin(2 * np.pi * hz * t) * 16000).astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(np.repeat(tone, channels).tobytes())
    return out.getvalue()


# --- join_turns ------------------------------------------------------------


def test_speech_close_together_is_one_turn():
    assert join_turns(spans((0, 3), (3.5, 6))) == spans((0, 6))


def test_a_pause_ends_a_turn():
    assert join_turns(spans((0, 3), (4, 7))) == spans((0, 3), (4, 7))


def test_a_scrap_joins_across_a_longer_pause_but_not_any_pause():
    assert join_turns(spans((0, 3), (4.5, 5.5))) == spans((0, 5.5))
    assert join_turns(spans((0, 3), (5.5, 6.5))) == spans((0, 3), (5.5, 6.5))


def test_a_turn_does_not_grow_past_its_limit():
    assert join_turns(spans((0, 7), (7.2, 13))) == spans((0, 7), (7.2, 13))


def test_a_click_on_its_own_is_dropped():
    assert join_turns(spans((0, 0.5), (10, 12))) == spans((10, 12))
    assert join_turns([]) == []


# --- decide_languages ------------------------------------------------------


def test_a_doubtful_short_turn_follows_the_call():
    scores = [{"hi": 0.95, "en": 0.03}, {"en": 0.45, "hi": 0.35}, {"hi": 0.9}]
    assert decide_languages(scores, [10.0, 0.8, 10.0]) == ["hi", "hi", "hi"]


def test_a_clear_turn_keeps_its_own_language():
    scores = [{"hi": 0.95, "en": 0.03}, {"en": 0.98, "hi": 0.005}, {"hi": 0.9}]
    assert decide_languages(scores, [10.0, 3.0, 10.0]) == ["hi", "en", "hi"]


def test_a_language_not_spoken_here_is_never_the_answer():
    assert decide_languages([{"cy": 0.9, "en": 0.05}], [1.0]) == ["en"]


# --- group_runs ------------------------------------------------------------


def test_whisper_turns_are_read_together_and_indic_ones_alone():
    a, b, c, d, e = spans((0, 1), (2, 3), (4, 5), (6, 7), (8, 9))
    assert group_runs([a, b, c, d, e], ["en", "en", "hi", "hi", "en"]) == [
        ("en", [a, b]),
        ("hi", [c]),
        ("hi", [d]),
        ("en", [e]),
    ]


# --- looks_invented --------------------------------------------------------


@pytest.mark.parametrize("text", ["Thanks for watching!", "اشتركوا في القناة"])
def test_subtitle_phrases_are_invented(text):
    assert looks_invented(text)


def test_ordinary_speech_is_not_invented():
    assert not looks_invented("Thank you for calling, I was watching the rate.")


# --- decode ----------------------------------------------------------------


@pytest.mark.parametrize(("rate", "channels"), [(8000, 1), (44100, 2), (16000, 1)])
def test_decode_resamples_to_16k_mono(rate, channels):
    audio = decode(io.BytesIO(wav(2.0, rate, channels)))
    assert audio.dtype == np.float32
    assert audio.ndim == 1
    assert len(audio) == pytest.approx(2.0 * SAMPLE_RATE, abs=SAMPLE_RATE * 0.02)
    # Still the same tone: 440 Hz, at about half of full scale.
    peak = np.argmax(np.abs(np.fft.rfft(audio))) * SAMPLE_RATE / len(audio)
    assert peak == pytest.approx(440, abs=2)
    assert 0.4 < np.abs(audio).max() < 0.6


def test_decode_cuts_at_max_seconds():
    assert len(decode(io.BytesIO(wav(5.0)), max_seconds=1.5)) == 1.5 * SAMPLE_RATE


def test_a_truncated_file_keeps_what_was_read():
    whole = wav(4.0)
    audio = decode(io.BytesIO(whole[: len(whole) // 2]))
    assert len(audio) == pytest.approx(2.0 * SAMPLE_RATE, abs=SAMPLE_RATE * 0.1)


@pytest.mark.parametrize(
    "data",
    [
        b"ffconcat version 1.0\nfile other.wav\n",
        b"v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nt=0 0\n"
        b"m=audio 18093 RTP/AVP 0\n",
    ],
    ids=["playlist", "session-description"],
)
def test_a_file_that_names_another_source_opens_nothing(data, tmp_path, monkeypatch):
    (tmp_path / "other.wav").write_bytes(wav(1.0))
    monkeypatch.chdir(tmp_path)
    started = time.monotonic()
    with pytest.raises(AudioError):
        decode(io.BytesIO(data))
    # FFmpeg waits 10 s on the socket when it may open one.
    assert time.monotonic() - started < 2


@pytest.mark.parametrize(
    "data",
    [b"", b"this is not audio" * 100, wav(1.0)[:20], wav(0.0)],
    ids=["empty", "text", "half-a-header", "no-samples"],
)
def test_a_file_that_is_not_audio(data):
    with pytest.raises(AudioError):
        decode(io.BytesIO(data))
