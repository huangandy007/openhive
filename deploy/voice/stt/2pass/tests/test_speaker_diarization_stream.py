"""TwoPassStream wiring for hybrid diarization: window extraction + word spans."""

from __future__ import annotations

import asyncio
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
from stt_server.core.events import AudioChunk  # noqa: E402

SAMPLE_RATE = 16_000


def _pcm(seconds: float = 1.0, amplitude: int = 8000) -> bytes:
    samples = [amplitude if i % 2 == 0 else -amplitude for i in range(int(seconds * SAMPLE_RATE))]
    return b"".join(int(s).to_bytes(2, "little", signed=True) for s in samples)


class FakeStreamingAsr:
    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return []


class TimestampedOfflineAsr:
    def __init__(self) -> None:
        self.calls = 0

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        self.calls += 1
        return [
            {
                "text": "你 好 世 界",
                "timestamp": [[0, 100], [100, 200], [300, 400], [400, 500]],
            }
        ]


class PlainOfflineAsr:
    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return [{"text": "你好"}]


class FakeWindowExtractor:
    def __init__(self, *, error: Exception | None = None) -> None:
        self.error = error
        self.calls: list[tuple[int, float]] = []

    def extract_windows(self, pcm: bytes, offset_ms: float = 0.0) -> list[dict[str, Any]]:
        self.calls.append((len(pcm), offset_ms))
        if self.error is not None:
            raise self.error
        return [
            {"startMs": offset_ms, "endMs": offset_ms + 500.0, "embedding": [1.0, 0.0]},
            {"startMs": offset_ms + 250.0, "endMs": offset_ms + 750.0, "embedding": [0.0, 1.0]},
        ]


class FakeDiarizer:
    def __init__(self, turns: list[dict[str, Any]] | None = None) -> None:
        self.turns = turns if turns is not None else [
            {"start_ms": 0.0, "end_ms": 250.0, "speaker_index": 0},
            {"start_ms": 250.0, "end_ms": 1000.0, "speaker_index": 1},
        ]
        self.calls: list[tuple[list[dict[str, Any]], float]] = []

    def diarize_windows(
        self, windows: list[dict[str, Any]], total_ms: float, *, num_speakers: int | None = None
    ) -> list[dict[str, Any]]:
        self.calls.append((list(windows), total_ms))
        return list(self.turns)


@pytest.fixture(autouse=True)
def _clean():
    diarization.session_registry.clear()
    diarization.set_speaker_diarizer(None)
    yield
    diarization.session_registry.clear()
    diarization.set_speaker_diarizer(None)


async def _run(stream: Any, pcm: bytes, session_id: str | None) -> list[Any]:
    token = diarization.set_diarization_session_id(session_id)
    try:
        await stream.push_audio(AudioChunk(data=pcm, ingest_ts=0.0))
        await stream.finalize()
        return [event async for event in stream.events()]
    finally:
        diarization.diarization_session_var.reset(token)


def _stream(offline: Any, extractor: Any) -> Any:
    return stt_2pass.TwoPassStream(
        FakeStreamingAsr(),
        executor,
        (0, 10, 5),
        offline,
        120.0,
        "",
        speaker_diarizer=extractor,
    )


executor = ThreadPoolExecutor(max_workers=1)


def test_stream_extracts_words_and_windows_and_registry_splits_by_speaker():
    extractor = FakeWindowExtractor()
    diarizer = FakeDiarizer()
    diarization.set_speaker_diarizer(diarizer)
    stream = _stream(TimestampedOfflineAsr(), extractor)
    events = asyncio.run(_run(stream, _pcm(1.0), "sess-hybrid"))
    finals = [event for event in events if event.kind == "final"]
    assert [event.text for event in finals] == ["你 好 世 界"]
    assert len(extractor.calls) == 1
    assert extractor.calls[0][0] == len(_pcm(1.0))
    snapshot = diarization.get_session("sess-hybrid")
    assert snapshot is not None
    assert [s["text"] for s in snapshot["segments"]] == ["你 好 ", "世 界"]
    assert snapshot["speakerDiarization"]["speakers"] == [{"id": "s1"}, {"id": "s2"}]
    assert snapshot["speakerDiarization"]["assignments"] == [
        {"segmentId": "seg-1", "speakerId": "s1", "confidence": "high"},
        {"segmentId": "seg-1-p2", "speakerId": "s2", "confidence": "high"},
    ]
    assert len(diarizer.calls) == 1
    windows, total_ms = diarizer.calls[0]
    assert len(windows) == 2
    assert windows[0]["startMs"] == extractor.calls[0][1]
    assert total_ms >= 1000.0

def test_stream_without_session_never_calls_window_extractor():
    extractor = FakeWindowExtractor()
    stream = _stream(TimestampedOfflineAsr(), extractor)
    events = asyncio.run(_run(stream, _pcm(1.0), None))
    assert [e.text for e in events if e.kind == "final"] == ["你 好 世 界"]
    assert extractor.calls == []
    assert len(diarization.session_registry) == 0

def test_stream_window_extractor_failure_is_fail_open():
    extractor = FakeWindowExtractor(error=RuntimeError("model boom"))
    diarizer = FakeDiarizer()
    diarization.set_speaker_diarizer(diarizer)
    stream = _stream(TimestampedOfflineAsr(), extractor)
    events = asyncio.run(_run(stream, _pcm(1.0), "sess-boom"))
    assert [e.text for e in events if e.kind == "final"] == ["你 好 世 界"]
    assert len(extractor.calls) == 1
    snapshot = diarization.get_session("sess-boom")
    assert snapshot is not None
    assert "speakerDiarization" not in snapshot
    assert snapshot["segments"][0]["text"] == "你 好 世 界"
    assert diarizer.calls == []

def test_stream_without_timestamps_still_stores_segment_and_windows():
    extractor = FakeWindowExtractor()
    diarizer = FakeDiarizer(
        [{"start_ms": 0.0, "end_ms": 1000.0, "speaker_index": 0}]
    )
    diarization.set_speaker_diarizer(diarizer)
    stream = _stream(PlainOfflineAsr(), extractor)
    events = asyncio.run(_run(stream, _pcm(1.0), "sess-plain"))
    assert [e.text for e in events if e.kind == "final"] == ["你好"]
    snapshot = diarization.get_session("sess-plain")
    assert snapshot is not None
    assert snapshot["segments"][0]["text"] == "你好"
    assert snapshot["speakerDiarization"]["assignments"] == [
        {"segmentId": "seg-1", "speakerId": "s1", "confidence": "high"}
    ]
    assert len(diarizer.calls) == 1
