"""Tests for the hybrid pyannote-style speaker diarization core (2pass layer).

All heavy models are faked; real-model smoke lives outside the fast unit suite.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import speaker_diarization as sd  # noqa: E402

SAMPLE_RATE = 16_000


def _pcm_ms(ms: float, amplitude: int = 8000) -> bytes:
    samples = [amplitude if i % 2 == 0 else -amplitude for i in range(int(ms * SAMPLE_RATE / 1000))]
    return b"".join(int(s).to_bytes(2, "little", signed=True) for s in samples)


def _silence_ms(ms: float) -> bytes:
    return b"\x00\x00" * int(ms * SAMPLE_RATE / 1000)


class FakeEmbedder:
    def __init__(self, vectors: list[list[float]] | None = None, *, error: Exception | None = None) -> None:
        self.vectors = vectors
        self.error = error
        self.calls: list[list[bytes]] = []

    def extract(self, slices: list[bytes]) -> list[list[float]]:
        self.calls.append(list(slices))
        if self.error is not None:
            raise self.error
        if self.vectors is not None:
            return [list(v) for v in self.vectors[: len(slices)]]
        return [[1.0, 0.0] for _ in slices]


class FakeClusterer:
    def __init__(self, gamma: np.ndarray | None = None, *, error: Exception | None = None) -> None:
        self.gamma = gamma
        self.error = error
        self.calls: list[np.ndarray] = []

    def cluster(
        self,
        embeddings: np.ndarray,
        *,
        num_speakers: int | None = None,
        max_speakers: int | None = None,
    ) -> tuple[np.ndarray, np.ndarray]:
        self.calls.append(np.asarray(embeddings))
        if self.error is not None:
            raise self.error
        if self.gamma is not None:
            g = self.gamma[: len(embeddings)]
        else:
            g = np.tile(np.array([0.9, 0.1]), (len(embeddings), 1))
        return g, np.full(g.shape[1], 1.0 / g.shape[1])


def test_build_window_slices_geometry_short_and_energy():
    long_pcm = _pcm_ms(3200)
    slices = sd.build_window_slices(long_pcm)
    assert [(s.start_ms, s.end_ms) for s in slices] == [
        (0.0, 1500.0),
        (500.0, 2000.0),
        (1000.0, 2500.0),
        (1500.0, 3000.0),
        (1700.0, 3200.0),
    ]
    for s in slices:
        expected_bytes = int(round((s.end_ms - s.start_ms) * SAMPLE_RATE / 1000)) * 2
        assert len(s.pcm) == expected_bytes

    short = sd.build_window_slices(_pcm_ms(1000))
    assert [(s.start_ms, s.end_ms) for s in short] == [(0.0, 1000.0)]
    assert sd.build_window_slices(_silence_ms(2000)) == []
    assert sd.build_window_slices(b"") == []


def test_build_window_slices_drops_silent_windows_but_keeps_speech():
    # 1000ms speech + 1000ms silence: only windows containing speech survive.
    pcm = _pcm_ms(1000) + _silence_ms(1000)
    slices = sd.build_window_slices(pcm)
    assert slices
    assert all(s.start_ms < 1000.0 for s in slices)


def test_reconstruct_speaker_turns_switch_and_short_run_merge():
    # windows 0..4500ms step 500, length 1500; hard-ish gamma with short blip.
    starts = [i * 500.0 for i in range(10)]
    ends = [s + 1500.0 for s in starts]
    gamma = np.zeros((10, 2), dtype=np.float64)
    # speaker 1 around 0-2000ms (windows idx 0..3), speaker 0 around 3000-5000 (idx 5..9)
    gamma[:4, 1] = 0.99
    gamma[:4, 0] = 0.01
    gamma[4:, 0] = 0.99
    gamma[4:, 1] = 0.01
    turns = sd.reconstruct_speaker_turns(
        starts, ends, gamma, total_ms=6000.0, window_ms=1500.0, hop_ms=250.0, min_turn_ms=600.0
    )
    assert len(turns) >= 2
    # coverage is a contiguous partition, non-overlapping
    assert turns[0].start_ms == pytest.approx(0.0, abs=1e-6)
    assert turns[-1].end_ms == pytest.approx(6000.0, abs=1e-6)
    for a, b in zip(turns, turns[1:]):
        assert a.end_ms == pytest.approx(b.start_ms)
    # switch happens near the midpoint (allow window smoothing)
    switch = next(t.end_ms for t in turns if t.end_ms < 5999)
    assert 2000.0 <= switch <= 3500.0

    # A 250ms isolated run is merged away (min_turn_ms=600).
    starts2 = [i * 500.0 for i in range(6)]
    ends2 = [s + 1500.0 for s in starts2]
    g2 = np.zeros((6, 2))
    g2[:, 0] = 1.0
    # inject a short confident blip in the middle
    turns2 = sd.reconstruct_speaker_turns(
        starts2,
        ends2,
        g2,
        total_ms=4000.0,
        window_ms=1500.0,
        hop_ms=250.0,
        min_turn_ms=600.0,
    )
    assert len(turns2) == 1
    assert turns2[0].speaker_index == 0


def test_split_segments_by_turns_uses_word_spans_and_preserves_text():
    segments = [
        {
            "id": "seg-1",
            "startMs": 0.0,
            "endMs": 1000.0,
            "text": "你好，世界！",
            "wording": "keep",
            "embedding": [0.1, 0.2],
            "rmsDbfs": -20.0,
            "words": [
                {"charStart": 0, "charEnd": 2, "startMs": 0.0, "endMs": 500.0},
                {"charStart": 3, "charEnd": 5, "startMs": 500.0, "endMs": 1000.0},
            ],
        }
    ]
    turns = [
        {"startMs": 0.0, "endMs": 450.0, "speakerId": "s1"},
        {"startMs": 450.0, "endMs": 1000.0, "speakerId": "s2"},
    ]
    out_segments, assignments, speakers = sd.split_segments_by_turns(segments, turns)
    assert speakers == ["s1", "s2"]
    assert [s["text"] for s in out_segments] == ["你好，", "世界！"]
    assert [s["id"] for s in out_segments] == ["seg-1", "seg-1-p2"]
    assert [(s["startMs"], s["endMs"]) for s in out_segments] == [(0.0, 500.0), (500.0, 1000.0)]
    assert [(a["segmentId"], a["speakerId"]) for a in assignments] == [
        ("seg-1", "s1"),
        ("seg-1-p2", "s2"),
    ]
    assert all(a["confidence"] == "high" for a in assignments)
    # Split pieces keep the source segment payload (minus internal words).
    assert [s["wording"] for s in out_segments] == ["keep", "keep"]
    assert [s["embedding"] for s in out_segments] == [[0.1, 0.2], [0.1, 0.2]]
    assert [s["rmsDbfs"] for s in out_segments] == [-20.0, -20.0]
    assert "words" not in out_segments[0]

    # single speaker keeps original segment + payload untouched (words stripped)
    out_one, a_one, sp_one = sd.split_segments_by_turns(
        [dict(segments[0])], [{"startMs": 0.0, "endMs": 1000.0, "speakerId": "s1"}]
    )
    assert len(out_one) == 1 and out_one[0]["id"] == "seg-1"
    assert out_one[0]["text"] == "你好，世界！"
    assert out_one[0]["wording"] == "keep"
    assert "words" not in out_one[0]
    assert sp_one == ["s1"] and a_one[0]["speakerId"] == "s1"


def test_filter_windows_by_word_overlap_drops_silence_windows_and_keeps_fallback():
    windows = [
        {"startMs": 0.0, "endMs": 1500.0, "embedding": [1.0, 0.0]},
        {"startMs": 1500.0, "endMs": 3000.0, "embedding": [0.0, 1.0]},
        {"startMs": 3000.0, "endMs": 4500.0, "embedding": [1.0, 1.0]},
    ]
    segments = [
        {
            "id": "seg-1",
            "startMs": 0.0,
            "endMs": 4000.0,
            "text": "甲乙",
            "words": [
                {"charStart": 0, "charEnd": 1, "startMs": 0.0, "endMs": 500.0},
                {"charStart": 1, "charEnd": 2, "startMs": 3200.0, "endMs": 3600.0},
            ],
        }
    ]
    kept = sd.filter_windows_by_word_overlap(windows, segments)
    assert [w["startMs"] for w in kept] == [0.0, 3000.0]
    # No word spans anywhere => keep all windows (legacy path).
    no_words = [{"id": "seg-1", "startMs": 0.0, "endMs": 4000.0, "text": "甲乙"}]
    assert [w["startMs"] for w in sd.filter_windows_by_word_overlap(windows, no_words)] == [
        0.0,
        1500.0,
        3000.0,
    ]
    # Segments without words still keep their own windows.
    mixed = [segments[0], {"id": "seg-2", "startMs": 1500.0, "endMs": 3000.0, "text": "丙"}]
    assert [w["startMs"] for w in sd.filter_windows_by_word_overlap(windows, mixed)] == [
        0.0,
        1500.0,
        3000.0,
    ]
    # If everything is filtered, fail open to the original windows.
    assert sd.filter_windows_by_word_overlap([windows[1]], segments) == [windows[1]]


def _word_segments_with_punctuation(text: str):
    tokens = [ch for ch in text if ch.isalnum()]
    token_times = [(i * 100.0, (i + 1) * 100.0) for i in range(len(tokens))]
    duration_ms = len(tokens) * 100.0
    words = sd.build_word_spans(text, tokens, token_times, 0.0, duration_ms, duration_ms)
    segment = {
        "id": "seg-1",
        "startMs": 0.0,
        "endMs": duration_ms,
        "text": text,
        "words": words,
    }
    return segment, duration_ms


def test_split_segments_by_turns_snaps_late_turn_boundary_to_preceding_punctuation():
    # Reproduces the observed off-by-one-char split points: the sliding-window
    # turn boundary lands one token late, so the first char after the preceding
    # punctuation is left on the previous speaker (陛|下, 既|然, 朕|便).
    cases = [
        ("朕恢复玉牒。陛下再问", 620.0, ["朕恢复玉牒。", "陛下再问"]),
        ("由着你？既然父子", 420.0, ["由着你？", "既然父子"]),
        ("厌弃皇家，朕便让你", 520.0, ["厌弃皇家，", "朕便让你"]),
    ]
    for text, boundary_ms, expected in cases:
        segment, duration_ms = _word_segments_with_punctuation(text)
        turns = [
            {"startMs": 0.0, "endMs": boundary_ms, "speakerId": "s1"},
            {"startMs": boundary_ms, "endMs": duration_ms, "speakerId": "s2"},
        ]
        out, assignments, speakers = sd.split_segments_by_turns([segment], turns)
        assert [s["text"] for s in out] == expected, text
        assert [a["speakerId"] for a in assignments] == ["s1", "s2"]
        assert speakers == ["s1", "s2"]


def test_split_segments_by_turns_keeps_unpunctuated_boundary_unchanged():
    segment, duration_ms = _word_segments_with_punctuation("甲乙丙丁")
    turns = [
        {"startMs": 0.0, "endMs": 220.0, "speakerId": "s1"},
        {"startMs": 220.0, "endMs": duration_ms, "speakerId": "s2"},
    ]
    out, _, _ = sd.split_segments_by_turns([segment], turns)
    assert [s["text"] for s in out] == ["甲乙", "丙丁"]


def test_split_segments_by_turns_falls_back_to_overlap_without_words():
    segments = [{"id": "seg-1", "startMs": 0.0, "endMs": 1000.0, "text": "混合"}]
    turns = [
        {"startMs": 0.0, "endMs": 800.0, "speakerId": "s1"},
        {"startMs": 800.0, "endMs": 1000.0, "speakerId": "s2"},
    ]
    out, assignments, speakers = sd.split_segments_by_turns(segments, turns)
    assert len(out) == 1
    assert assignments == [{"segmentId": "seg-1", "speakerId": "s1", "confidence": "high"}]
    assert speakers == ["s1", "s2"]


def _write_tiny_plda(tmp_path: Path, dim: int = 8, lda_dim: int = 4) -> tuple[Path, Path]:
    rng = np.random.default_rng(7)
    lda = rng.normal(size=(dim, lda_dim))
    np.savez(
        tmp_path / "xvec_transform.npz",
        mean1=rng.normal(size=(dim,)),
        mean2=rng.normal(size=(lda_dim,)),
        lda=lda,
    )
    tr = rng.normal(size=(lda_dim, lda_dim))
    tr = tr + np.eye(lda_dim) * 2.0
    np.savez(
        tmp_path / "plda.npz",
        mu=rng.normal(size=(lda_dim,)),
        tr=tr,
        psi=np.linspace(1.0, 0.2, lda_dim),
    )
    return tmp_path / "xvec_transform.npz", tmp_path / "plda.npz"


def test_plda_vbx_clusterer_shapes_and_graceful_edges(tmp_path: Path):
    xvec, plda_path = _write_tiny_plda(tmp_path)
    clusterer = sd.PldaVbxClusterer.from_files(xvec, plda_path)
    emb = np.random.default_rng(1).normal(size=(6, 8))
    fea = clusterer.transform(emb)
    assert fea.shape == (6, 4)
    assert np.isfinite(fea).all()

    empty_gamma, empty_priors = clusterer.cluster(np.zeros((0, 8)))
    assert empty_gamma.shape == (0, 0)
    assert empty_priors.shape == (0,)

    one_gamma, one_priors = clusterer.cluster(emb[:1])
    assert one_gamma.shape == (1, 1)
    assert one_gamma.sum(axis=1)[0] == pytest.approx(1.0)
    assert one_priors[0] == pytest.approx(1.0)

    gamma, priors = clusterer.cluster(emb, max_speakers=2)
    assert gamma.shape[0] == 6
    assert gamma.shape[1] == priors.shape[0]
    assert gamma.shape[1] >= 1 and gamma.shape[1] <= 2
    assert np.allclose(gamma.sum(axis=1), 1.0, atol=1e-6)


def test_build_word_spans_aligns_punctuation_and_absolute_times():
    final_text = "你好，世界！"
    tokens = ["你", "好", "世", "界"]
    token_times = [(0.0, 100.0), (100.0, 200.0), (300.0, 400.0), (400.0, 500.0)]
    words = sd.build_word_spans(
        final_text,
        tokens,
        token_times,
        segment_start_ms=1000.0,
        segment_end_ms=2000.0,
        pcm_duration_ms=1000.0,
    )
    assert [(w["charStart"], w["charEnd"]) for w in words] == [(0, 1), (1, 2), (3, 4), (4, 5)]
    assert [(w["startMs"], w["endMs"]) for w in words] == [
        (1000.0, 1100.0),
        (1100.0, 1200.0),
        (1300.0, 1400.0),
        (1400.0, 1500.0),
    ]
    # no timestamps -> empty words (frontend/backend fallback path)
    assert sd.build_word_spans(final_text, tokens, None, 0.0, 1000.0, 1000.0) == []
    # length mismatch still yields ordered words covering the content chars
    words2 = sd.build_word_spans("甲乙丙丁", ["甲", "乙"], [(0.0, 100.0), (100.0, 200.0)], 0.0, 1000.0, 1000.0)
    assert len(words2) == 2
    assert words2[0]["charStart"] == 0
    assert words2[-1]["charEnd"] == 4


def test_engine_extract_and_diarize_with_injected_models():
    fake_emb = FakeEmbedder([[1.0, 0.0], [0.0, 1.0]])
    fake_cluster = FakeClusterer(np.array([[0.99, 0.01], [0.01, 0.99]]))
    engine = sd.DiarizationEngine(
        embedder=fake_emb,
        clusterer=fake_cluster,
        window_ms=1500.0,
        hop_ms=500.0,
        min_turn_ms=600.0,
    )
    windows = engine.extract_windows(_pcm_ms(2000), offset_ms=1000.0)
    assert len(windows) == 2
    assert windows[0]["startMs"] == 1000.0 and windows[0]["endMs"] == 2500.0
    assert windows[1]["startMs"] == 1500.0
    assert windows[0]["embedding"] == [1.0, 0.0]

    turns = engine.diarize_windows(windows, total_ms=4000.0)
    assert len(turns) >= 2
    assert {t.speaker_index for t in turns} == {0, 1}

    # embedder failure is fail-open: no windows, no exception
    engine_bad = sd.DiarizationEngine(embedder=FakeEmbedder(error=RuntimeError("boom")), clusterer=fake_cluster)
    assert engine_bad.extract_windows(_pcm_ms(1000)) == []

    # clusterer failure -> no turns, no exception
    engine_bad2 = sd.DiarizationEngine(embedder=fake_emb, clusterer=FakeClusterer(error=RuntimeError("bad")))
    assert engine_bad2.diarize_windows(windows, total_ms=4000.0) == []


def test_plda_vbx_clusterer_forced_num_speakers_falls_back_when_auto_differs(tmp_path: Path):
    xvec, plda_path = _write_tiny_plda(tmp_path)
    clusterer = sd.PldaVbxClusterer.from_files(xvec, plda_path)
    # six well-separated vectors likely collapse to fewer clusters under VBx
    emb = np.array(
        [
            [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.98, 0.05, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.05, 0.98, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0],
        ],
        dtype=np.float64,
    )
    gamma, priors = clusterer.cluster(emb, num_speakers=3)
    assert gamma.shape == (6, 3)
    assert priors.shape == (3,)
    assert np.allclose(gamma.sum(axis=1), 1.0, atol=1e-6)
    assert (gamma > 0.5).sum(axis=1).tolist() == [1, 1, 1, 1, 1, 1]
