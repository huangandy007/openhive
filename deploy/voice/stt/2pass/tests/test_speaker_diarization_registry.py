"""Registry + stream integration tests for backend hybrid speaker diarization."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import diarization  # noqa: E402
import speaker_diarization as sd  # noqa: E402


@pytest.fixture(autouse=True)
def _clean():
    diarization.session_registry.clear()
    diarization.set_speaker_diarizer(None)
    yield
    diarization.session_registry.clear()
    diarization.set_speaker_diarizer(None)


class FakeDiarizer:
    def __init__(self, turns: list[dict[str, Any]] | None = None, *, error: Exception | None = None) -> None:
        self.turns = turns or []
        self.error = error
        self.calls: list[tuple[list[dict[str, Any]], float]] = []

    def diarize_windows(
        self, windows: list[dict[str, Any]], total_ms: float, *, num_speakers: int | None = None
    ) -> list[dict[str, Any]]:
        self.calls.append((list(windows), total_ms))
        if self.error is not None:
            raise self.error
        return list(self.turns)


def _words_for(text: str, split_char: int) -> list[dict[str, Any]]:
    return [
        {"charStart": 0, "charEnd": split_char, "startMs": 0.0, "endMs": 400.0},
        {"charStart": split_char, "charEnd": len(text), "startMs": 400.0, "endMs": 1000.0},
    ]


def test_registry_snapshot_without_diarizer_strips_words_and_keeps_shape():
    registry = diarization.DiarizationSessionRegistry()
    registry.append_segment(
        "sess",
        start_ms=0,
        end_ms=1000,
        text="你好世界",
        words=_words_for("你好世界", 2),
    )
    registry.append_windows(
        "sess",
        [{"startMs": 0, "endMs": 1000, "embedding": [1.0, 0.0]}],
    )
    snapshot = registry.snapshot("sess")
    assert snapshot is not None
    assert set(snapshot) == {"sessionId", "segments"}
    assert snapshot["segments"][0]["text"] == "你好世界"
    assert "words" not in snapshot["segments"][0]


def test_registry_snapshot_splits_segments_with_word_spans_and_diarizer():
    registry = diarization.DiarizationSessionRegistry()
    registry.append_segment(
        "sess",
        start_ms=0,
        end_ms=1000,
        text="你好世界",
        words=_words_for("你好世界", 2),
    )
    registry.append_windows(
        "sess",
        [
            {"startMs": 0, "endMs": 1000, "embedding": [1.0, 0.0]},
            {"startMs": 500, "endMs": 1500, "embedding": [0.0, 1.0]},
        ],
    )
    registry.set_diarizer(
        FakeDiarizer(
            [
                {"start_ms": 0.0, "end_ms": 500.0, "speaker_index": 0},
                {"start_ms": 500.0, "end_ms": 1500.0, "speaker_index": 1},
            ]
        )
    )
    snapshot = registry.snapshot("sess")
    assert snapshot is not None
    assert [s["text"] for s in snapshot["segments"]] == ["你好", "世界"]
    assert [s["id"] for s in snapshot["segments"]] == ["seg-1", "seg-1-p2"]
    assert snapshot["speakerDiarization"] == {
        "speakers": [{"id": "s1"}, {"id": "s2"}],
        "assignments": [
            {"segmentId": "seg-1", "speakerId": "s1", "confidence": "high"},
            {"segmentId": "seg-1-p2", "speakerId": "s2", "confidence": "high"},
        ],
    }
    assert "words" not in snapshot["segments"][0]


def test_registry_snapshot_diarizer_failure_falls_back_to_legacy_shape():
    registry = diarization.DiarizationSessionRegistry()
    registry.append_segment("sess", start_ms=0, end_ms=1000, text="你好", words=_words_for("你好", 1))
    registry.append_windows("sess", [{"startMs": 0, "endMs": 1000, "embedding": [1.0, 0.0]}])
    registry.set_diarizer(FakeDiarizer(error=RuntimeError("boom")))
    snapshot = registry.snapshot("sess")
    assert snapshot is not None
    assert set(snapshot) == {"sessionId", "segments"}
    assert snapshot["segments"][0]["text"] == "你好"
    assert "words" not in snapshot["segments"][0]


def test_registry_snapshot_filters_windows_without_word_overlap_before_diarizer():
    registry = diarization.DiarizationSessionRegistry()
    registry.append_segment(
        "sess",
        start_ms=0,
        end_ms=4000,
        text="甲乙",
        words=[
            {"charStart": 0, "charEnd": 1, "startMs": 0.0, "endMs": 500.0},
            {"charStart": 1, "charEnd": 2, "startMs": 3200.0, "endMs": 3600.0},
        ],
    )
    registry.append_windows(
        "sess",
        [
            {"startMs": 0, "endMs": 1500, "embedding": [1.0, 0.0]},
            {"startMs": 1500, "endMs": 3000, "embedding": [0.0, 1.0]},
            {"startMs": 3000, "endMs": 4500, "embedding": [1.0, 1.0]},
        ],
    )
    diarizer = FakeDiarizer([{"start_ms": 0.0, "end_ms": 4500.0, "speaker_index": 0}])
    registry.set_diarizer(diarizer)
    snapshot = registry.snapshot("sess", num_speakers=2)
    assert snapshot is not None
    assert len(diarizer.calls) == 1
    assert [w["startMs"] for w in diarizer.calls[0][0]] == [0.0, 3000.0]


def test_registry_append_windows_validates_inputs_and_requires_session():
    registry = diarization.DiarizationSessionRegistry()
    assert registry.append_windows("missing", [{"startMs": 0, "endMs": 100, "embedding": [1.0]}]) == 0
    registry.append_segment("sess", start_ms=0, end_ms=1000, text="你好")
    stored = registry.append_windows(
        "sess",
        [
            {"startMs": 0, "endMs": 500, "embedding": [1.0, 0.0]},
            {"startMs": -1, "endMs": 500, "embedding": [1.0]},
            {"startMs": 500, "endMs": 500, "embedding": [1.0]},
            {"startMs": 200, "endMs": 300, "embedding": ["x"]},
            {"startMs": 600, "endMs": 900, "embedding": [0.0, 1.0]},
        ],
    )
    assert stored == 2


def test_global_set_speaker_diarizer_is_used_by_default_registry():
    fake = FakeDiarizer([{"start_ms": 0.0, "end_ms": 1000.0, "speaker_index": 0}])
    diarization.set_speaker_diarizer(fake)
    diarization.append_segment("sess", start_ms=0, end_ms=1000, text="你好")
    diarization.append_windows("sess", [{"startMs": 0, "endMs": 1000, "embedding": [1.0, 0.0]}])
    snapshot = diarization.session_registry.snapshot("sess")
    assert snapshot is not None
    assert snapshot["speakerDiarization"]["speakers"] == [{"id": "s1"}]
    assert snapshot["speakerDiarization"]["assignments"] == [
        {"segmentId": "seg-1", "speakerId": "s1", "confidence": "high"}
    ]


def test_registry_snapshot_passes_num_speakers_to_diarizer():
    class Recorder(FakeDiarizer):
        def __init__(self) -> None:
            super().__init__([{"start_ms": 0.0, "end_ms": 1000.0, "speaker_index": 0}])
            self.num_speakers: list[int | None] = []

        def diarize_windows(self, windows, total_ms, *, num_speakers=None):
            self.num_speakers.append(num_speakers)
            return super().diarize_windows(windows, total_ms, num_speakers=num_speakers)

    registry = diarization.DiarizationSessionRegistry()
    recorder = Recorder()
    registry.set_diarizer(recorder)
    registry.append_segment("sess", start_ms=0, end_ms=1000, text="你好")
    registry.append_windows("sess", [{"startMs": 0, "endMs": 1000, "embedding": [1.0, 0.0]}])
    registry.snapshot("sess", num_speakers=2)
    registry.snapshot("sess")
    assert recorder.num_speakers == [2, None]
