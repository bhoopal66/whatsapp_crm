"""Speech to text for phone calls, on this machine and nowhere else.

A recording goes through four steps:

1. Decode to 16 kHz mono (PyAV: WAV, MP3, OGG, GSM), at most
   MAX_AUDIO_SECONDS of it.
2. Find the speech (Silero VAD, shipped with faster-whisper) and cut it into
   turns at the pauses. The package's default threshold, 0.5, dropped about
   two thirds of the speech on phone-quality audio (300-3400 Hz), so
   VAD_THRESHOLD is low on purpose. Silence, ringing and hold music must
   still come out as nothing: Whisper invents text for them.
3. Decide each turn's language: Whisper base's scores for the turn,
   steadied by the whole call's (decide_languages), so one short "ok" does
   not turn into Welsh.
4. Hindi and Urdu, Malayalam and Tamil go to AI4Bharat's IndicConformer
   models, everything else to Whisper large-v3-turbo. README.md has the
   measurements behind this split.

The text is one line per turn or sentence. Nobody is named: the recordings
are one mixed channel, so who is speaking is not known here.

Nothing here opens a network connection: the models are read from disk.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import (
    BinaryIO,
    Callable,
    Dict,
    List,
    Mapping,
    Optional,
    Sequence,
    Tuple,
)

import numpy as np

SAMPLE_RATE = 16_000
# A small file can hold hours of low-bitrate audio: the rest is left out.
MAX_AUDIO_SECONDS = 60 * 60

VAD_THRESHOLD = 0.15
VAD_NEG_THRESHOLD = 0.08
VAD_MIN_SILENCE_MS = 350
VAD_PAD_MS = 200

# Turns: speech closer together than JOIN_GAP is one turn, up to
# TURN_SECONDS; a scrap shorter than SCRAP_SECONDS joins across a longer
# pause, because a language cannot be told from half a second.
TURN_SECONDS = 12.0
LONGEST_SECONDS = 28.0
JOIN_GAP = 0.6
SCRAP_SECONDS = 1.5
SCRAP_GAP = 2.0
# With VAD_PAD_MS on both sides this holds under a third of a second of
# sound: a click or a breath, over which Whisper writes "Thank you."
SHORTEST_SECONDS = 0.7
# Whisper reads 30 seconds at a time whatever it is given, so turns that
# follow each other in one language are read together, this far apart.
RUN_GAP_SECONDS = 0.4

# The languages spoken on calls in the UAE. Whisper knows about a hundred;
# the others are noise here, never an answer.
LANGUAGES: Tuple[str, ...] = (
    "en", "ar", "hi", "ur", "ml", "ta", "te", "kn", "bn", "gu", "mr", "pa",
    "ne", "si", "fa", "ps", "tl", "ru", "fr", "zh",
)  # fmt: skip
# Spoken Urdu and Hindi are one language to a recogniser, and the Hindi
# model is the better of the two, so both are written in Devanagari.
INDIC_MODEL_FOR: Mapping[str, str] = {
    "hi": "hi",
    "ur": "hi",
    "ml": "ml",
    "ta": "ta",
}
# The least a language counts for over the whole call, so a turn that is
# clearly in another language is still heard as it.
PRIOR_FLOOR = 0.02

# Whisper was trained on subtitles and writes these over noise. Nobody says
# them on a sales call.
NEVER_SAID = (
    "thanks for watching",
    "thank you for watching",
    "subscribe to",
    "amara.org",
    "اشتركوا في القناة",
    "شكرا للمشاهدة",
    "شكراً للمشاهدة",
    "ترجمة نانسي",
)

Span = Tuple[int, int]


@dataclass
class Transcript:
    text: str
    # The language most of the call was in, or None when nothing was said.
    language: Optional[str]
    duration: float
    speech_seconds: float
    # Seconds of speech per language: counts for the log, never text.
    languages: Dict[str, float] = field(default_factory=dict)


class AudioError(Exception):
    """The file holds no audio that can be decoded."""


class Stopped(Exception):
    """The caller gave up waiting; nothing more is worth computing."""


def decode(source: BinaryIO, max_seconds: float = MAX_AUDIO_SECONDS) -> np.ndarray:
    """The first audio stream as 16 kHz mono float32, cut at max_seconds."""
    import av

    parts: List[np.ndarray] = []
    samples = 0
    limit = int(max_seconds * SAMPLE_RATE)
    try:
        with av.open(
            source,
            mode="r",
            metadata_errors="ignore",
            # A "recording" that is really a playlist or a session description
            # must not make FFmpeg open other files or sockets.
            options={"protocol_whitelist": "none"},
        ) as container:
            if not container.streams.audio:
                raise AudioError("no audio stream")
            resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
            for frame in container.decode(audio=0):
                for out in resampler.resample(frame):
                    part = out.to_ndarray().reshape(-1)
                    parts.append(part)
                    samples += len(part)
                if samples >= limit:
                    break
            else:
                for out in resampler.resample(None):
                    parts.append(out.to_ndarray().reshape(-1))
    except AudioError:
        raise
    except Exception as err:  # noqa: BLE001 - PyAV has many error types
        # A file damaged part-way keeps what was read before the damage.
        if not parts:
            raise AudioError(type(err).__name__) from None
    if not parts:
        raise AudioError("no samples")
    return np.concatenate(parts)[:limit].astype(np.float32) / 32768.0


def join_turns(speech: Sequence[Span]) -> List[Span]:
    """Speech spans (in samples) joined into turns."""
    turns: List[List[int]] = []
    for start, end in speech:
        if turns:
            last = turns[-1]
            gap = (start - last[1]) / SAMPLE_RATE
            total = (end - last[0]) / SAMPLE_RATE
            short = min(end - start, last[1] - last[0]) / SAMPLE_RATE < SCRAP_SECONDS
            if total <= TURN_SECONDS and (
                gap <= JOIN_GAP or (short and gap <= SCRAP_GAP)
            ):
                last[1] = end
                continue
        turns.append([start, end])
    return [(s, e) for s, e in turns if (e - s) / SAMPLE_RATE >= SHORTEST_SECONDS]


def decide_languages(
    scores: Sequence[Mapping[str, float]], seconds: Sequence[float]
) -> List[str]:
    """One language per turn, from the turn's scores and the call's.

    The call's share of a language is its scores weighted by the length of
    each turn. A turn's own score is then multiplied by that share (never
    less than PRIOR_FLOOR), so a doubtful turn follows the call and a clear
    one keeps its own language.
    """
    total = sum(seconds) or 1.0
    share = {
        lang: max(
            PRIOR_FLOOR,
            sum(s.get(lang, 0.0) * d for s, d in zip(scores, seconds)) / total,
        )
        for lang in LANGUAGES
    }
    return [
        max(
            LANGUAGES,
            key=lambda lang: math.log(max(s.get(lang, 0.0), 1e-6))
            + math.log(share[lang]),
        )
        for s in scores
    ]


def group_runs(
    turns: Sequence[Span], chosen: Sequence[str]
) -> List[Tuple[str, List[Span]]]:
    """Turns that follow each other in one language, when Whisper reads
    them; an IndicConformer turn stays on its own."""
    runs: List[Tuple[str, List[Span]]] = []
    for turn, language in zip(turns, chosen):
        if runs and runs[-1][0] == language and language not in INDIC_MODEL_FOR:
            runs[-1][1].append(turn)
        else:
            runs.append((language, [turn]))
    return runs


def looks_invented(text: str) -> bool:
    low = text.casefold()
    return any(p in low for p in NEVER_SAID)


class Engine:
    """Holds every model, loaded once. The server runs a set number of
    transcriptions at a time (its slots); the models themselves are safe to
    share between them."""

    def __init__(self, models_dir: str, threads: int) -> None:
        import onnx_asr
        import onnxruntime as ort
        from faster_whisper import WhisperModel

        def whisper(name: str) -> WhisperModel:
            return WhisperModel(
                f"{models_dir}/{name}",
                device="cpu",
                compute_type="int8",
                cpu_threads=threads,
                num_workers=1,
                local_files_only=True,
            )

        self._listener = whisper("whisper-base")
        self._whisper = whisper("whisper-turbo")
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        self._indic = {
            name: onnx_asr.load_model(
                "nemo-conformer-ctc",
                f"{models_dir}/indic-{name}",
                quantization="int8",
                sess_options=options,
                providers=["CPUExecutionProvider"],
            )
            for name in sorted(set(INDIC_MODEL_FOR.values()))
        }

    def _speech(self, audio: np.ndarray) -> List[Span]:
        from faster_whisper.vad import VadOptions, get_speech_timestamps

        spans = get_speech_timestamps(
            audio,
            VadOptions(
                threshold=VAD_THRESHOLD,
                neg_threshold=VAD_NEG_THRESHOLD,
                min_silence_duration_ms=VAD_MIN_SILENCE_MS,
                speech_pad_ms=VAD_PAD_MS,
                max_speech_duration_s=LONGEST_SECONDS,
            ),
        )
        return [(int(s["start"]), int(s["end"])) for s in spans]

    def _scores(self, turn: np.ndarray) -> Dict[str, float]:
        _, _, every = self._listener.detect_language(audio=turn)
        return {lang: float(p) for lang, p in every}

    def _indic_lines(self, audio: np.ndarray, model: str) -> List[str]:
        text = str(self._indic[model].recognize(audio, sample_rate=SAMPLE_RATE))
        return [text.strip()] if text.strip() else []

    def _whisper_lines(
        self, parts: Sequence[np.ndarray], language: str, check: Callable[[], None]
    ) -> List[str]:
        gap = np.zeros(int(RUN_GAP_SECONDS * SAMPLE_RATE), dtype=np.float32)
        joined: List[np.ndarray] = []
        for part in parts:
            if joined:
                joined.append(gap)
            joined.append(part)
        segments, _ = self._whisper.transcribe(
            np.concatenate(joined),
            language=language,
            task="transcribe",
            beam_size=5,
            # One retry per temperature, and few of them: more only spends
            # minutes on a stretch nobody could make out.
            best_of=1,
            temperature=[0.0, 0.2, 0.4],
            # A mistake must not be carried from one stretch into the next.
            condition_on_previous_text=False,
            # Step 2 already found the speech.
            vad_filter=False,
        )
        lines: List[str] = []
        # Computed one window at a time, as this loop asks for them.
        for segment in segments:
            check()
            text = segment.text.strip()
            # Still repeating itself after every retry: noise, not speech.
            if text and segment.compression_ratio <= 2.4 and not looks_invented(text):
                lines.append(text)
        return lines

    def transcribe(
        self, source: BinaryIO, stopped: Callable[[], bool] = lambda: False
    ) -> Transcript:
        """The recording's text. `stopped` is asked between turns: once it
        says yes, the work ends with Stopped."""

        def check() -> None:
            if stopped():
                raise Stopped

        audio = decode(source)
        duration = len(audio) / SAMPLE_RATE
        turns = join_turns(self._speech(audio))
        if not turns:
            return Transcript("", None, duration, 0.0)
        seconds = [(e - s) / SAMPLE_RATE for s, e in turns]
        scores: List[Dict[str, float]] = []
        for start, end in turns:
            check()
            scores.append(self._scores(audio[start:end]))
        chosen = decide_languages(scores, seconds)

        lines: List[str] = []
        spoken: Dict[str, float] = {}
        for language, run in group_runs(turns, chosen):
            check()
            parts = [audio[s:e] for s, e in run]
            model = INDIC_MODEL_FOR.get(language)
            found = (
                self._indic_lines(parts[0], model)
                if model
                else self._whisper_lines(parts, language, check)
            )
            if found:
                lines.extend(found)
                name = model or language
                spoken[name] = spoken.get(name, 0.0) + sum(
                    (e - s) / SAMPLE_RATE for s, e in run
                )
        return Transcript(
            text="\n".join(lines),
            language=max(spoken, key=lambda k: spoken[k]) if spoken else None,
            duration=duration,
            speech_seconds=sum(seconds),
            languages={k: round(v, 1) for k, v in spoken.items()},
        )
