"""T003: in-process diarization session registry (metadata only, bounded, TTL).

[FR-022] segments are kept incrementally in memory with bounded capacity;
[FR-026] no PCM/audio is stored and logs never contain transcript/embedding
plaintext; [FR-021] cleanup/delete semantics.
"""

from __future__ import annotations

import sys
from pathlib import Path

from structlog.testing import capture_logs

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import diarization  # noqa: E402
from diarization import (  # noqa: E402
    DIARIZATION_TTL_MS,
    MAX_DIARIZATION_SESSIONS,
    MAX_SEGMENTS_PER_SESSION,
    DiarizationSessionRegistry,
)


class FakeClock:
    def __init__(self, now_ms: int = 1_000_000) -> None:
        self.now_ms = now_ms

    def __call__(self) -> int:
        return self.now_ms

    def advance(self, ms: int) -> None:
        self.now_ms += ms


def test_fr022_constants_match_contract():
    assert MAX_DIARIZATION_SESSIONS == 64
    assert MAX_SEGMENTS_PER_SESSION == 20_000
    assert DIARIZATION_TTL_MS == 30 * 60 * 1000
    registry = DiarizationSessionRegistry()
    assert registry.max_sessions == MAX_DIARIZATION_SESSIONS
    assert registry.max_segments_per_session == MAX_SEGMENTS_PER_SESSION
    assert registry.ttl_ms == DIARIZATION_TTL_MS


def test_fr022_fr026_segment_shape_is_metadata_only():
    registry = DiarizationSessionRegistry(clock=FakeClock())
    first = registry.append_segment(
        "sess-1",
        start_ms=0,
        end_ms=3950,
        text="我们开始吧",
        embedding=[0.25, -0.5],
    )
    assert first == {
        "id": "seg-1",
        "startMs": 0,
        "endMs": 3950,
        "text": "我们开始吧",
        "embedding": [0.25, -0.5],
    }
    second = registry.append_segment("sess-1", start_ms=4000, end_ms=7000, text="好的")
    assert second == {
        "id": "seg-2",
        "startMs": 4000,
        "endMs": 7000,
        "text": "好的",
    }

    snapshot = registry.snapshot("sess-1")
    assert list(snapshot) == ["sessionId", "segments"]
    assert snapshot["sessionId"] == "sess-1"
    assert [seg["id"] for seg in snapshot["segments"]] == ["seg-1", "seg-2"]
    for seg in snapshot["segments"]:
        assert not {"pcm", "audio", "audioBytes", "wav"}.intersection(seg)
    assert snapshot["segments"][0]["embedding"] == [0.25, -0.5]
    assert "embedding" not in snapshot["segments"][1]

    # Returned metadata is a copy: callers cannot corrupt the stored record.
    snapshot["segments"][0]["text"] = "tampered"
    assert registry.snapshot("sess-1")["segments"][0]["text"] == "我们开始吧"

    # Numeric embeddings are normalized to finite floats; missing is omitted.
    normalized = registry.append_segment(
        "sess-2", start_ms=0, end_ms=10, text="ok", embedding=(1, 2.5)
    )
    assert normalized["embedding"] == [1.0, 2.5]


def test_fr022_invalid_segments_are_rejected_or_degraded():
    registry = DiarizationSessionRegistry(clock=FakeClock())
    assert registry.append_segment("", start_ms=0, end_ms=10, text="x") is None
    assert registry.append_segment("   ", start_ms=0, end_ms=10, text="x") is None
    assert registry.append_segment("bad/id", start_ms=0, end_ms=10, text="x") is None
    assert registry.append_segment("bad\x00id", start_ms=0, end_ms=10, text="x") is None
    assert registry.append_segment("x" * 257, start_ms=0, end_ms=10, text="x") is None
    assert len(registry) == 0

    invalid_ranges = [
        (-1, 10),
        (10, 10),
        (20, 10),
        (float("nan"), 10),
        (0, float("inf")),
    ]
    for start_ms, end_ms in invalid_ranges:
        assert (
            registry.append_segment("s", start_ms=start_ms, end_ms=end_ms, text="x")
            is None
        )
    assert len(registry) == 0

    assert (
        registry.append_segment("s", start_ms=0, end_ms=10, text=None) is None  # type: ignore[arg-type]
    )
    assert len(registry) == 0

    invalid_embeddings = [
        [float("nan"), 0.1],
        [float("inf")],
        "not-an-embedding",
        [],
        ["x", 1.0],
    ]
    for index, bad_embedding in enumerate(invalid_embeddings):
        seg = registry.append_segment(
            "s",
            start_ms=index * 10,
            end_ms=index * 10 + 5,
            text="ok",
            embedding=bad_embedding,  # type: ignore[arg-type]
        )
        assert seg is not None
        assert "embedding" not in seg
        assert set(seg) == {"id", "startMs", "endMs", "text"}


def test_fr022_fr026_sessions_are_isolated_and_deletable():
    registry = DiarizationSessionRegistry(clock=FakeClock())
    registry.append_segment("a", start_ms=0, end_ms=100, text="A")
    registry.append_segment("b", start_ms=0, end_ms=100, text="B")
    assert [seg["text"] for seg in registry.snapshot("a")["segments"]] == ["A"]
    assert [seg["text"] for seg in registry.snapshot("b")["segments"]] == ["B"]

    assert registry.delete("a") is True
    assert registry.snapshot("a") is None
    assert [seg["text"] for seg in registry.snapshot("b")["segments"]] == ["B"]
    assert registry.delete("a") is False

    # Module-level convenience API shares the default registry (used by the
    # ASGI wrapper and by the two-pass stream in T004).
    diarization.session_registry.clear()
    try:
        appended = diarization.append_segment(
            "module-session", start_ms=0, end_ms=50, text="M"
        )
        assert appended["id"] == "seg-1"
        snapshot = diarization.get_session("module-session")
        assert snapshot["sessionId"] == "module-session"
        assert snapshot["segments"][0]["text"] == "M"
        assert diarization.delete_session("module-session") is True
        assert diarization.get_session("module-session") is None
        assert diarization.cleanup_expired() == 0
    finally:
        diarization.session_registry.clear()


def test_fr022_fr026_ttl_expires_on_inactivity_and_refreshes_on_access():
    clock = FakeClock(50_000)
    registry = DiarizationSessionRegistry(ttl_ms=1000, clock=clock)
    registry.append_segment("s", start_ms=0, end_ms=100, text="a")

    clock.advance(999)
    assert registry.snapshot("s") is not None  # refreshes last_access
    clock.advance(999)
    assert registry.snapshot("s") is not None
    clock.advance(1000)
    assert registry.snapshot("s") is None
    assert len(registry) == 0

    # An expired session is recreated fresh on the next segment.
    registry.append_segment("s", start_ms=0, end_ms=100, text="old")
    clock.advance(1000)
    fresh = registry.append_segment("s", start_ms=200, end_ms=300, text="new")
    assert fresh["id"] == "seg-1"
    snapshot = registry.snapshot("s")
    assert [seg["text"] for seg in snapshot["segments"]] == ["new"]


def test_fr021_cleanup_expired_removes_only_expired_sessions():
    clock = FakeClock(0)
    registry = DiarizationSessionRegistry(ttl_ms=1000, clock=clock)
    registry.append_segment("old", start_ms=0, end_ms=10, text="o")
    clock.advance(600)
    registry.append_segment("new", start_ms=0, end_ms=10, text="n")
    clock.advance(500)

    assert registry.cleanup_expired() == 1
    assert registry.snapshot("old") is None
    assert registry.snapshot("new") is not None
    assert registry.cleanup_expired() == 0

    clock.advance(1000)
    assert registry.delete("new") is False
    assert len(registry) == 0


def test_fr022_max_sessions_evicts_least_recently_used():
    clock = FakeClock(0)
    registry = DiarizationSessionRegistry(max_sessions=3, clock=clock)
    for name in ("a", "b", "c"):
        registry.append_segment(name, start_ms=0, end_ms=10, text=name)
        clock.advance(1)
    assert registry.snapshot("a") is not None  # touch "a"; "b" is now LRU
    clock.advance(1)
    registry.append_segment("d", start_ms=0, end_ms=10, text="d")

    assert len(registry) == 3
    assert registry.snapshot("b") is None
    assert registry.snapshot("a") is not None
    assert registry.snapshot("c") is not None
    assert registry.snapshot("d") is not None


def test_fr022_default_max_sessions_is_64():
    registry = DiarizationSessionRegistry(clock=FakeClock(0))
    for index in range(MAX_DIARIZATION_SESSIONS + 1):
        registry.append_segment(f"s-{index}", start_ms=0, end_ms=10, text="t")
    assert len(registry) == MAX_DIARIZATION_SESSIONS
    assert registry.snapshot("s-0") is None
    assert registry.snapshot(f"s-{MAX_DIARIZATION_SESSIONS}") is not None


def test_fr026_expired_sessions_do_not_consume_capacity():
    clock = FakeClock(0)
    registry = DiarizationSessionRegistry(max_sessions=2, ttl_ms=100, clock=clock)
    registry.append_segment("old", start_ms=0, end_ms=10, text="o")
    clock.advance(100)
    registry.append_segment("a", start_ms=0, end_ms=10, text="a")
    registry.append_segment("b", start_ms=0, end_ms=10, text="b")

    assert len(registry) == 2
    assert registry.snapshot("old") is None
    assert registry.snapshot("a") is not None
    assert registry.snapshot("b") is not None


def test_fr022_max_segments_evicts_oldest_and_keeps_monotonic_ids():
    clock = FakeClock(0)
    registry = DiarizationSessionRegistry(max_segments_per_session=3, clock=clock)
    for index in range(5):
        registry.append_segment(
            "s",
            start_ms=index * 100,
            end_ms=index * 100 + 50,
            text=f"t{index}",
        )

    segments = registry.snapshot("s")["segments"]
    assert [seg["id"] for seg in segments] == ["seg-3", "seg-4", "seg-5"]
    assert [seg["text"] for seg in segments] == ["t2", "t3", "t4"]

    newest = registry.append_segment("s", start_ms=500, end_ms=550, text="t5")
    assert newest["id"] == "seg-6"
    assert [seg["id"] for seg in registry.snapshot("s")["segments"]] == [
        "seg-4",
        "seg-5",
        "seg-6",
    ]


def test_fr022_default_max_segments_cap_is_enforced():
    registry = DiarizationSessionRegistry(clock=FakeClock(0))
    for index in range(MAX_SEGMENTS_PER_SESSION + 1):
        registry.append_segment("s", start_ms=index, end_ms=index + 1, text="")
    snapshot = registry.snapshot("s")
    assert len(snapshot["segments"]) == MAX_SEGMENTS_PER_SESSION
    assert snapshot["segments"][0]["id"] == "seg-2"
    assert snapshot["segments"][-1]["id"] == f"seg-{MAX_SEGMENTS_PER_SESSION + 1}"


def test_fr026_logs_never_contain_transcript_or_embedding_plaintext():
    secret_text = "SecretTranscriptPayload-7391"
    secret_embedding = [0.123456789, -0.987654321]
    clock = FakeClock(0)
    registry = DiarizationSessionRegistry(
        max_sessions=1,
        max_segments_per_session=1,
        ttl_ms=100,
        clock=clock,
    )

    with capture_logs() as logs:
        registry.append_segment(
            "s1",
            start_ms=0,
            end_ms=10,
            text=secret_text,
            embedding=secret_embedding,
        )
        # Second segment on the same session evicts the oldest segment.
        registry.append_segment(
            "s1",
            start_ms=10,
            end_ms=20,
            text=secret_text + "2",
            embedding=secret_embedding,
        )
        # Second session evicts the LRU session under max_sessions=1.
        registry.append_segment(
            "s2",
            start_ms=0,
            end_ms=10,
            text=secret_text,
            embedding=secret_embedding,
        )
        clock.advance(100)
        assert registry.cleanup_expired() == 1
        assert (
            registry.append_segment("bad", start_ms=-5, end_ms=-1, text=secret_text)
            is None
        )
        assert (
            registry.append_segment(
                "bad\x00id", start_ms=0, end_ms=10, text=secret_text
            )
            is None
        )

    rendered = repr(logs)
    assert "SecretTranscriptPayload" not in rendered
    assert "7391" not in rendered
    assert "0.123456789" not in rendered
    assert "0.987654321" not in rendered

    events = [entry["event"] for entry in logs]
    assert "diarization.segments_truncated" in events
    assert "diarization.session_evicted" in events
    assert "diarization.sessions_expired" in events
