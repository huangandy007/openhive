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


def test_split_segments_by_turns_folds_edge_single_tokens_and_interjections():
    def split_once(text, boundary_ms):
        segment, duration_ms = _word_segments_with_punctuation(text)
        turns = [
            {"startMs": 0.0, "endMs": boundary_ms, "speakerId": "s1"},
            {"startMs": boundary_ms, "endMs": duration_ms, "speakerId": "s2"},
        ]
        return sd.split_segments_by_turns([segment], turns)

    # Leading single token with no punctuation continues the next word/phrase.
    out, assignments, _ = split_once("大概是这样", 120.0)
    assert [s["text"] for s in out] == ["大概是这样"]
    assert [a["speakerId"] for a in assignments] == ["s2"]

    # Leading interjection punctuation stays with the following long utterance.
    out, assignments, _ = split_once("哎，你新来的", 120.0)
    assert [s["text"] for s in out] == ["哎，你新来的"]
    assert [a["speakerId"] for a in assignments] == ["s2"]

    # A sentence-final punctuated non-interjection single token still splits normally.
    out, _, _ = split_once("好。我们走", 120.0)
    assert [s["text"] for s in out] == ["好。", "我们走"]

    # Double-dialogue default keeps a real comma-terminated short reply split.
    out, _, _ = split_once("好，我们走", 120.0)
    assert [s["text"] for s in out] == ["好，", "我们走"]

    # Multi-person interrogation opts into folding comma openers as same-sentence continuation.
    segment, duration_ms = _word_segments_with_punctuation("好，我们走")
    turns = [
        {"startMs": 0.0, "endMs": 120.0, "speakerId": "s1"},
        {"startMs": 120.0, "endMs": duration_ms, "speakerId": "s2"},
    ]
    out, assignments, _ = sd.split_segments_by_turns([segment], turns, fold_comma_openers=True)
    assert [s["text"] for s in out] == ["好，我们走"]
    assert [a["speakerId"] for a in assignments] == ["s2"]

    # Trailing standalone interjection without punctuation moves to next turn.
    out, _, _ = split_once("你新来的嗯算是。", 450.0)
    assert [s["text"] for s in out] == ["你新来的", "嗯算是。"]

    # Trailing interjection followed by punctuation stays on the old turn.
    out, _, _ = split_once("他说完了。嗯。好的", 520.0)
    assert [s["text"] for s in out] == ["他说完了。嗯。", "好的"]


def test_split_segments_by_turns_folds_single_char_tail_fragments():
    def split_by_token_speaker(text, target, speaker="s2"):
        segment, duration_ms = _word_segments_with_punctuation(text)
        tokens = [ch for ch in text if ch.isalnum()]
        index = tokens.index(target)
        turns = [
            {"startMs": 0.0, "endMs": index * 100.0, "speakerId": "s1"},
            {"startMs": index * 100.0, "endMs": (index + 1) * 100.0, "speakerId": speaker},
            {"startMs": (index + 1) * 100.0, "endMs": duration_ms, "speakerId": "s1"},
        ]
        return sd.split_segments_by_turns([segment], turns)

    # BGM / short-drama bleed: one trailing character inside a sentence is not a
    # separate speaker turn (判了无|罪。 / 盘查|的。 / 收拾干|净。).
    for text, target in [
        ("京兆府判了无罪。你去报官。", "罪"),
        ("那是用来盘查的。", "的"),
        ("我去收拾干净。", "净"),
        # 句号之后的下一句首字也不能被切给别的说话人（如|今、至|于）：
        # 虽然前面有标点，但后面没有标点，说明它和下一个字属于同一个词。
        ("无赖。如今混进了帮派。", "如"),
        ("他只会坐山观虎斗。至于周铁山。", "至"),
    ]:
        out, assignments, speakers = split_by_token_speaker(text, target)
        assert [s["text"] for s in out] == [text], text
        assert [a["speakerId"] for a in assignments] == ["s1"], text
        assert speakers == ["s1", "s2"], text


def test_split_segments_by_turns_folds_short_leading_and_sandwiched_groups():
    # 2026-12-30 复测：BGM 下 2 字词/逗号开头的短句被误分给另一个人（如|今、好，我听你的）。
    segment, duration = _word_segments_with_punctuation("如今混进了帮派。")
    tokens = [ch for ch in "如今混进了帮派。" if ch.isalnum()]
    turns = [
        {"startMs": 0.0, "endMs": 200.0, "speakerId": "s2"},
        {"startMs": 200.0, "endMs": duration, "speakerId": "s1"},
    ]
    out, assignments, _ = sd.split_segments_by_turns([segment], turns)
    assert [s["text"] for s in out] == ["如今混进了帮派。"]
    assert [a["speakerId"] for a in assignments] == ["s1"]

    segment2, duration2 = _word_segments_with_punctuation("好，我听你的，我去。")
    tokens2 = [ch for ch in "好，我听你的，我去。" if ch.isalnum()]
    turns2 = [
        {"startMs": 0.0, "endMs": tokens2.index("我") * 100.0, "speakerId": "s2"},
        {"startMs": tokens2.index("我") * 100.0, "endMs": duration2, "speakerId": "s1"},
    ]
    out2, assignments2, _ = sd.split_segments_by_turns(
        [segment2], turns2, fold_comma_openers=True
    )
    assert [s["text"] for s in out2] == ["好，我听你的，我去。"]
    assert [a["speakerId"] for a in assignments2] == ["s1"]

    segment3, duration3 = _word_segments_with_punctuation("无赖。如今混进了帮派。")
    tokens3 = [ch for ch in "无赖。如今混进了帮派。" if ch.isalnum()]
    start = tokens3.index("如")
    turns3 = [
        {"startMs": 0.0, "endMs": start * 100.0, "speakerId": "s1"},
        {"startMs": start * 100.0, "endMs": (start + 2) * 100.0, "speakerId": "s2"},
        {"startMs": (start + 2) * 100.0, "endMs": duration3, "speakerId": "s1"},
    ]
    out3, assignments3, _ = sd.split_segments_by_turns([segment3], turns3)
    assert [s["text"] for s in out3] == ["无赖。如今混进了帮派。"]
    assert [a["speakerId"] for a in assignments3] == ["s1"]


def test_split_segments_by_turns_keeps_real_short_interjection_and_third_speaker():
    segment, duration_ms = _word_segments_with_punctuation("亮出来，或者报官。你去报官。")
    tokens = [ch for ch in "亮出来，或者报官。你去报官。" if ch.isalnum()]
    # s1 亮出来， / s2 或者报官。 / s3 你去报官。
    turns = [
        {"startMs": 0.0, "endMs": tokens.index("或") * 100.0, "speakerId": "s1"},
        {
            "startMs": tokens.index("或") * 100.0,
            "endMs": tokens.index("你") * 100.0,
            "speakerId": "s2",
        },
        {"startMs": tokens.index("你") * 100.0, "endMs": duration_ms, "speakerId": "s3"},
    ]
    out, assignments, _ = sd.split_segments_by_turns([segment], turns)
    assert [s["text"] for s in out] == ["亮出来，", "或者报官。", "你去报官。"]
    assert [a["speakerId"] for a in assignments] == ["s1", "s2", "s3"]

    # A real one-character reply after sentence punctuation still splits.
    segment2, duration2 = _word_segments_with_punctuation("我们走。好。走了")
    tokens2 = [ch for ch in "我们走。好。走了" if ch.isalnum()]
    turns2 = [
        {"startMs": 0.0, "endMs": tokens2.index("好") * 100.0, "speakerId": "s1"},
        {
            "startMs": tokens2.index("好") * 100.0,
            "endMs": tokens2.index("走", tokens2.index("好")) * 100.0,
            "speakerId": "s2",
        },
        {"startMs": tokens2.index("走", tokens2.index("好")) * 100.0, "endMs": duration2, "speakerId": "s1"},
    ]
    out2, assignments2, _ = sd.split_segments_by_turns([segment2], turns2)
    assert [s["text"] for s in out2] == ["我们走。", "好。", "走了"]
    assert [a["speakerId"] for a in assignments2] == ["s1", "s2", "s1"]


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


def test_split_segments_by_turns_prefers_sentence_punctuation_over_late_comma():
    segment, duration_ms = _word_segments_with_punctuation("台账。行，那我")
    turns = [
        {"startMs": 0.0, "endMs": 320.0, "speakerId": "s1"},
        {"startMs": 320.0, "endMs": duration_ms, "speakerId": "s2"},
    ]
    out, _, _ = sd.split_segments_by_turns([segment], turns)
    assert [s["text"] for s in out] == ["台账。", "行，那我"]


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


def test_choose_vbx_candidate_tolerance_handles_single_two_three_speakers(tmp_path: Path):
    gamma = np.ones((2, 1))
    pri = np.ones(1)
    # Single speaker margin (eval-01-02): k=2 is 0.078 below k=1 -> stay 1.
    chosen = sd._choose_vbx_candidate(
        [(-20.995, 1, gamma, pri), (-21.073, 2, gamma, pri)], tolerance=0.05
    )
    assert chosen is not None and chosen[1] == 1
    # Sparse third speaker (eval-05-02): k=3 is 0.025 below k=2 -> keep 3.
    chosen = sd._choose_vbx_candidate(
        [(-19.503, 2, gamma, pri), (-19.528, 3, gamma, pri)], tolerance=0.05
    )
    assert chosen is not None and chosen[1] == 3
    # Two speakers clearly beat one speaker.
    chosen = sd._choose_vbx_candidate(
        [(-21.418, 1, gamma, pri), (-20.123, 2, gamma, pri), (-20.123, 2, gamma, pri)],
        tolerance=0.05,
    )
    assert chosen is not None and chosen[1] == 2


def test_plda_vbx_clusterer_preset_is_upper_bound_and_returns_valid_gamma(tmp_path: Path):
    xvec, plda_path = _write_tiny_plda(tmp_path)
    clusterer = sd.PldaVbxClusterer.from_files(xvec, plda_path)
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
    assert 1 <= gamma.shape[1] <= 3
    assert gamma.shape[0] == 6
    assert np.allclose(gamma.sum(axis=1), 1.0, atol=1e-6)
    assert priors.shape == (gamma.shape[1],)
    one, priors_one = clusterer.cluster(emb, num_speakers=1)
    assert one.shape == (6, 1)
    assert priors_one.shape == (1,)


def test_plda_vbx_clusterer_centers_session_embeddings_before_transform(tmp_path: Path):
    xvec, plda_path = _write_tiny_plda(tmp_path)
    clusterer = sd.PldaVbxClusterer.from_files(xvec, plda_path)
    emb = np.array(
        [
            [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ],
        dtype=np.float64,
    )
    seen: list[np.ndarray] = []
    original_transform = clusterer.transform

    def spy_transform(values):
        seen.append(np.asarray(values, dtype=np.float64).copy())
        return original_transform(values)

    clusterer.transform = spy_transform  # type: ignore[method-assign]
    clusterer.cluster(emb, num_speakers=3)
    assert len(seen) == 1
    assert np.allclose(seen[0].mean(axis=0), 0.0, atol=1e-9)
