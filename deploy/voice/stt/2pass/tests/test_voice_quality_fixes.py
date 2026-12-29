"""Regression tests for 2026-12-28 voice quality fixes.

- per-segment `rmsDbfs` so the frontend can keep low-energy noise fragments
  out of speaker clustering;
- per-segment `speakerStability` (min pairwise cosine of voiced sub-chunks on
  long segments) to flag likely mixed/overlapping speaker segments;
- short utterances re-decoded together with the previous utterance's PCM so
  the offline model keeps cross-sentence context, stripping prefix tokens by
  timestamp; long utterances are decoded as-is;
- no duplicate fsmn-vad inside the offline AutoModel and a much deeper audio
  queue so finalize stalls do not shed audio.
"""

from __future__ import annotations

import asyncio
import math
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import diarization  # noqa: E402
import stt_2pass  # noqa: E402
from stt_server.backends.base import StreamConfig  # noqa: E402
from stt_server.core.events import AudioChunk  # noqa: E402

SAMPLE_RATE = 16_000
DIM = 192


def _pcm(seconds: float, amplitude: int = 8000) -> bytes:
    samples = [amplitude if i % 2 == 0 else -amplitude for i in range(int(seconds * SAMPLE_RATE))]
    return b"".join(int(s).to_bytes(2, "little", signed=True) for s in samples)


def _unit(index: int) -> list[float]:
    vec = [0.0] * DIM
    vec[index] = 1.0
    return vec


def _cos(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


class FakeStreamingAsr:
    def __init__(self, text: str = "") -> None:
        self.text = text

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return [{"text": self.text}] if self.text else []


class ScriptedOfflineAsr:
    """Returns prepared results; each call consumes the next script entry.

    A result is either a list of dicts (FunASR shape) or an Exception.
    """

    def __init__(self, script: list[Any]) -> None:
        self.script = list(script)
        self.calls: list[int] = []

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        self.calls.append(len(input))
        if not self.script:
            raise AssertionError("unexpected extra offline call")
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class SequenceEmbeddingModel:
    """Returns one scripted embedding per call (or raises if entry is Exception)."""

    def __init__(self, script: list[Any]) -> None:
        self.script = list(script)
        self.inputs: list[int] = []

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        self.inputs.append(len(input))
        if not self.script:
            raise AssertionError("unexpected extra embedding call")
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return [{"spk_embedding": item}]


class Loader:
    def __init__(self, model: Any) -> None:
        self.model = model
        self.calls: list[str] = []

    def __call__(self, name: str) -> Any:
        self.calls.append(name)
        return self.model


@pytest.fixture(autouse=True)
def _clean():
    diarization.session_registry.clear()
    yield
    diarization.session_registry.clear()


def _stream(offline: Any, embedder: Any, executor: ThreadPoolExecutor) -> Any:
    return stt_2pass.TwoPassStream(
        FakeStreamingAsr(""),
        executor,
        (0, 10, 5),
        offline,
        120.0,
        "",
        speaker_embedder=embedder,
    )


async def _run_one(stream: Any, pcm: bytes, session_id: str = "sess-q") -> list[Any]:
    token = diarization.set_diarization_session_id(session_id)
    try:
        await stream.push_audio(AudioChunk(data=pcm, ingest_ts=0.0))
        await stream.finalize()
        return [event async for event in stream.events()]
    finally:
        diarization.diarization_session_var.reset(token)


def test_segment_records_rms_dbfs_for_speech_and_silence():
    model = SequenceEmbeddingModel([_unit(0)])
    loader = Loader(model)
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=loader)
    offline = ScriptedOfflineAsr([[{"text": "你好"}]])
    with ThreadPoolExecutor(max_workers=1) as ex:
        stream = _stream(offline, embedder, ex)
        asyncio.run(_run_one(stream, _pcm(1.0, amplitude=10000), "sess-rms"))
    segment = diarization.get_session("sess-rms")["segments"][0]
    assert "rmsDbfs" in segment
    assert segment["rmsDbfs"] == pytest.approx(20 * math.log10(10000 / 32768), abs=0.3)
    # 1s segments do not compute sub-chunk stability.
    assert "speakerStability" not in segment


def test_long_segment_records_speaker_stability_and_short_segment_does_not():
    a = _unit(0)
    b = _unit(1)
    # 4.2s + 3s in one push? Push 4.2s segment: primary + 3 chunks (A, A, B).
    model = SequenceEmbeddingModel([a, a, a, b])
    loader = Loader(model)
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=loader)
    offline = ScriptedOfflineAsr([[{"text": "长段"}]])
    with ThreadPoolExecutor(max_workers=1) as ex:
        stream = _stream(offline, embedder, ex)
        asyncio.run(_run_one(stream, _pcm(4.2), "sess-stab"))
    segment = diarization.get_session("sess-stab")["segments"][0]
    assert segment["embedding"] == a
    assert segment["speakerStability"] == pytest.approx(0.0, abs=1e-6)
    assert len(model.inputs) == 4
    # long segment was NOT decoded with context-style retry: single offline call
    assert len(offline.calls) == 1


def test_stability_chunk_failure_is_fail_open_and_keeps_primary_embedding():
    a = _unit(0)
    model = SequenceEmbeddingModel([a, a, RuntimeError("bad chunk"), a])
    loader = Loader(model)
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=loader)
    offline = ScriptedOfflineAsr([[{"text": "长段"}]])
    with ThreadPoolExecutor(max_workers=1) as ex:
        stream = _stream(offline, embedder, ex)
        asyncio.run(_run_one(stream, _pcm(4.2), "sess-stab-fail"))
    segment = diarization.get_session("sess-stab-fail")["segments"][0]
    assert segment["embedding"] == a
    assert "speakerStability" not in segment


def test_short_utterance_uses_previous_audio_context_and_strips_prefix_tokens():
    ctx = diarization.SessionAudioContext()
    a = _unit(0)
    # Offline results: first utterance "前段"; second combined decode returns
    # prefix + current tokens with timestamps (context duration 1000ms).
    combined = [
        {
            "text": "前 段 起 火",
            "timestamp": [[100, 200], [200, 300], [1050, 1200], [1200, 1350]],
        }
    ]
    offline = ScriptedOfflineAsr([[{"text": "前段"}], combined])
    model = SequenceEmbeddingModel([a, a])
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=Loader(model))
    with ThreadPoolExecutor(max_workers=1) as ex:
        token = diarization.set_audio_context(ctx)
        try:
            s1 = _stream(offline, embedder, ex)
            ev1 = asyncio.run(_run_one(s1, _pcm(1.0), "sess-ctx"))
            s2 = _stream(offline, embedder, ex)
            ev2 = asyncio.run(_run_one(s2, _pcm(1.0), "sess-ctx"))
        finally:
            diarization.audio_context_var.reset(token)
    assert [e.text for e in ev1 if e.kind == "final"] == ["前段"]
    assert [e.text for e in ev2 if e.kind == "final"] == ["起 火"]
    # second decode received context + current (2s), not just current
    assert offline.calls[1] == 2 * SAMPLE_RATE
    segments = diarization.get_session("sess-ctx")["segments"]
    assert segments[1]["text"] == "起 火"


def test_short_utterance_context_result_without_timestamps_falls_back_to_plain_decode():
    ctx = diarization.SessionAudioContext()
    a = _unit(0)
    offline = ScriptedOfflineAsr(
        [
            [{"text": "前段"}],
            [{"text": "前 段 错 文"}],  # combined result lacks timestamp
            [{"text": "当前正文"}],  # fallback decode of current utterance alone
        ]
    )
    model = SequenceEmbeddingModel([a, a, a])
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=Loader(model))
    with ThreadPoolExecutor(max_workers=1) as ex:
        token = diarization.set_audio_context(ctx)
        try:
            s1 = _stream(offline, embedder, ex)
            asyncio.run(_run_one(s1, _pcm(1.0), "sess-ctx-fb"))
            s2 = _stream(offline, embedder, ex)
            ev2 = asyncio.run(_run_one(s2, _pcm(1.0), "sess-ctx-fb"))
        finally:
            diarization.audio_context_var.reset(token)
    assert [e.text for e in ev2 if e.kind == "final"] == ["当前正文"]
    assert offline.calls[1] == 2 * SAMPLE_RATE
    assert offline.calls[2] == 1 * SAMPLE_RATE


def test_context_tail_is_bounded_and_not_used_for_long_utterances():
    ctx = diarization.SessionAudioContext()
    assert ctx.max_seconds == stt_2pass.CONTEXT_TAIL_SECONDS
    for _ in range(10):
        ctx.append(_pcm(1.0))
    assert len(ctx.snapshot()) == int(stt_2pass.CONTEXT_TAIL_SECONDS * SAMPLE_RATE) * 2
    a = _unit(0)
    # Long utterance (5s) gets plain decode even when context exists.
    offline = ScriptedOfflineAsr([[{"text": "长段"}]])
    model = SequenceEmbeddingModel([a, a, a, a])
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=Loader(model))
    with ThreadPoolExecutor(max_workers=1) as ex:
        token = diarization.set_audio_context(ctx)
        try:
            stream = _stream(offline, embedder, ex)
            ev = asyncio.run(_run_one(stream, _pcm(5.0), "sess-long-ctx"))
        finally:
            diarization.audio_context_var.reset(token)
    assert [e.text for e in ev if e.kind == "final"] == ["长段"]
    assert offline.calls == [5 * SAMPLE_RATE]


def test_config_uses_no_duplicate_fsmn_vad_and_deeper_audio_queue():
    from stt_server.config.settings import load_settings

    settings = load_settings(ROOT / "configs" / "2pass.yaml")
    options = settings.backends["funasr"].options
    # Offline AutoModel receives already VAD-bounded utterances; an inner
    # fsmn-vad split them again and degraded homophone accuracy.
    assert options["vad_model"] is None
    assert settings.limits.audio_queue_chunks >= 1024


def test_backend_build_offline_model_skips_vad_when_none(monkeypatch):
    calls: list[dict[str, Any]] = []

    class FakeAutoModel:
        def __init__(self, **kwargs: Any) -> None:
            calls.append(dict(kwargs))

    import importlib.machinery, types

    module = types.ModuleType("funasr")
    module.__spec__ = importlib.machinery.ModuleSpec("funasr", None)
    module.AutoModel = FakeAutoModel
    monkeypatch.setitem(sys.modules, "funasr", module)
    backend = stt_2pass.TwoPassBackend(vad_model=None, spk_model="cam++")
    backend._build_offline_model()
    assert calls and "vad_model" not in calls[0]
    assert calls[0]["punc_model"] == "ct-punc"


class PunctuationOfflineAsr:
    """Offline ASR without inner VAD; exposes punc_model like FunASR AutoModel."""

    def __init__(self, results: list[dict[str, Any]]) -> None:
        self.results = list(results)
        self.punc_calls: list[str] = []
        self.punc_model = object()
        self.punc_kwargs = {"model": "ct-punc", "device": "cpu"}

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return [self.results.pop(0)]

    def inference(self, text: Any, *, model: Any = None, kwargs: Any = None, **cfg: Any) -> list[dict[str, Any]]:
        assert model is self.punc_model
        self.punc_calls.append(text)
        mapping = {
            "你 好 吗": "你好吗？",
            "你 好 吗 世 界": "你好吗？世界。",
        }
        return [{"text": mapping.get(text, text)}]


def test_offline_decode_applies_punctuation_model_manually_without_inner_vad():
    a = _unit(0)
    offline = PunctuationOfflineAsr([{"text": "你 好 吗"}])
    model = SequenceEmbeddingModel([a])
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=Loader(model))
    with ThreadPoolExecutor(max_workers=1) as ex:
        stream = _stream(offline, embedder, ex)
        ev = asyncio.run(_run_one(stream, _pcm(1.0), "sess-punc"))
    assert [e.text for e in ev if e.kind == "final"] == ["你好吗？"]
    assert offline.punc_calls == ["你 好 吗"]


def test_context_decode_strips_prefix_then_punctuates_current_text():
    ctx = diarization.SessionAudioContext()
    a = _unit(0)
    offline = PunctuationOfflineAsr(
        [
            {"text": "前 段"},
            {
                "text": "前 段 你 好 吗",
                "timestamp": [[100, 200], [200, 300], [1050, 1150], [1150, 1250], [1250, 1350]],
            },
        ]
    )
    model = SequenceEmbeddingModel([a, a])
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=Loader(model))
    with ThreadPoolExecutor(max_workers=1) as ex:
        token = diarization.set_audio_context(ctx)
        try:
            s1 = _stream(offline, embedder, ex)
            asyncio.run(_run_one(s1, _pcm(1.0), "sess-punc-ctx"))
            s2 = _stream(offline, embedder, ex)
            ev2 = asyncio.run(_run_one(s2, _pcm(1.0), "sess-punc-ctx"))
        finally:
            diarization.audio_context_var.reset(token)
    assert [e.text for e in ev2 if e.kind == "final"] == ["你好吗？"]
    assert offline.punc_calls == ["前 段", "你 好 吗"]


def test_empty_final_text_segment_is_not_stored_for_diarization():
    a = _unit(0)
    offline = ScriptedOfflineAsr([[{"text": ""}]])
    model = SequenceEmbeddingModel([a])
    embedder = stt_2pass.LazySpeakerEmbedder("cam++", loader=Loader(model))
    with ThreadPoolExecutor(max_workers=1) as ex:
        stream = _stream(offline, embedder, ex)
        ev = asyncio.run(_run_one(stream, _pcm(2.0), "sess-empty-text"))
    assert [e.text for e in ev if e.kind == "final"] == [""]
    snapshot = diarization.get_session("sess-empty-text")
    assert snapshot is None or snapshot["segments"] == []
