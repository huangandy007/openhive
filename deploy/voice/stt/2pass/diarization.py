"""In-process diarization session metadata + ASGI wrapper for two-pass STT.

Contract: docs/superpowers/specs/031-voice-speaker-segmentation/contracts/stt-diarization.md

The custom 2-pass launcher must not patch stt-server. This module provides:

- ``DiarizationSessionRegistry``: a bounded, TTL/LRU in-memory map from
  ``diarizationSession`` id to segment metadata ``{id, startMs, endMs, text,
  embedding?}``. No PCM/audio is stored; logs carry counts/reasons only, never
  transcript or embedding plaintext.
- ``DiarizationMiddleware``: a pure-ASGI wrapper around the upstream FastAPI
  app. For WebSocket scopes it parses the ``diarizationSession`` query
  parameter and exposes it through ``diarization_session_var`` (a
  ``ContextVar``), so upstream handlers and tasks they spawn (Session feeder ->
  reader -> TwoPassStream.finalize) can read it via
  ``get_diarization_session_id()``. When a session id is present it also
  creates a per-connection ``SessionTimeline`` exposed via
  ``diarization_timeline_var`` / ``get_diarization_timeline()`` so segments
  get a monotonic session-global timeline; both vars are reset in ``finally``.
  Requests without the parameter see ``None`` and never create a session entry
  or timeline.
- HTTP routes handled by the wrapper (internal paths; nginx strips ``/stt``):
  ``GET /diarization/sessions/{sessionId}`` -> ``{sessionId, segments}`` or
  404 ``{"error": "session_not_found"}``; ``DELETE`` removes the session.

T004 reads ``get_diarization_session_id()`` / ``get_diarization_timeline()``
and calls ``append_segment(...)`` (module-level default registry shared with
``DiarizationMiddleware``) before emitting the final event.
"""

from __future__ import annotations

import json
import math
import threading
import time
from collections import OrderedDict, deque
from collections.abc import Awaitable, Callable, Iterable, Sequence
from contextvars import ContextVar, Token
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qsl

import structlog

logger = structlog.get_logger(__name__)

MAX_DIARIZATION_SESSIONS = 64
MAX_SEGMENTS_PER_SESSION = 20_000
MAX_WINDOWS_PER_SESSION = 20_000
DIARIZATION_TTL_MS = 30 * 60 * 1000
MAX_SESSION_ID_LENGTH = 256

# Per-connection rolling PCM tail used only for short-utterance offline
# re-decoding context (metadata stays in memory; never persisted/logged).
AUDIO_CONTEXT_TAIL_SECONDS = 4.0
AUDIO_CONTEXT_MAX_BYTES = int(AUDIO_CONTEXT_TAIL_SECONDS * 16_000) * 2

SESSION_QUERY_PARAM = "diarizationSession"
SESSION_ROUTE_PREFIX = "/diarization/sessions"

__all__ = [
    "DIARIZATION_TTL_MS",
    "MAX_DIARIZATION_SESSIONS",
    "MAX_SEGMENTS_PER_SESSION",
    "MAX_SESSION_ID_LENGTH",
    "AUDIO_CONTEXT_TAIL_SECONDS",
    "AUDIO_CONTEXT_MAX_BYTES",
    "SessionAudioContext",
    "audio_context_var",
    "get_audio_context",
    "set_audio_context",
    "SESSION_QUERY_PARAM",
    "SESSION_ROUTE_PREFIX",
    "DiarizationMiddleware",
    "DiarizationSessionRegistry",
    "SessionTimeline",
    "append_segment",
    "append_windows",
    "cleanup_expired",
    "delete_session",
    "diarization_session_var",
    "diarization_timeline_var",
    "get_diarization_session_id",
    "get_diarization_timeline",
    "get_session",
    "normalize_session_id",
    "parse_diarization_session_id",
    "parse_diarization_speakers",
    "session_registry",
    "set_diarization_session_id",
    "set_speaker_diarizer",
    "set_diarization_timeline",
]

Scope = dict[str, Any]
Message = dict[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]


# ContextVar carrying the current WebSocket's diarization session id.
# Set by DiarizationMiddleware and inherited by asyncio tasks created inside
# the upstream WS handler (e.g. Session._feeder / _read_backend).
diarization_session_var: ContextVar[str | None] = ContextVar(
    "diarization_session_id", default=None
)


def get_diarization_session_id() -> str | None:
    """Return the current WebSocket's ``diarizationSession`` id, if any."""
    return diarization_session_var.get()


def set_diarization_session_id(session_id: str | None) -> Token:
    """Set the current diarization session id (paired with var.reset(token))."""
    return diarization_session_var.set(session_id)


def normalize_session_id(value: Any) -> str | None:
    """Validate a caller-supplied session id; return None when malformed.

    Accepts a trimmed non-empty string up to MAX_SESSION_ID_LENGTH chars with
    no whitespace/control characters or path separators.
    """
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    if not candidate or len(candidate) > MAX_SESSION_ID_LENGTH:
        return None
    if any(
        ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F or ch in "/\\"
        for ch in candidate
    ):
        return None
    return candidate


def parse_diarization_session_id(query_string: bytes | str | None) -> str | None:
    """Parse ``diarizationSession`` from an ASGI query string.

    Missing, blank, invalidly percent-encoded or malformed ids yield None so
    the caller behaves exactly as if no diarization was requested.
    """
    if not query_string:
        return None
    try:
        raw_query = (
            query_string.decode("utf-8", "strict")
            if isinstance(query_string, (bytes, bytearray))
            else query_string
        )
        pairs = parse_qsl(
            raw_query,
            keep_blank_values=True,
            strict_parsing=False,
            errors="strict",
        )
    except (AttributeError, TypeError, UnicodeDecodeError, ValueError):
        return None
    for key, value in pairs:
        if key == SESSION_QUERY_PARAM:
            return normalize_session_id(value)
    return None


def _default_clock_ms() -> int:
    return int(time.time() * 1000)


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except (TypeError, OverflowError):
        return False


class SessionAudioContext:
    """Bounded rolling PCM tail for the current WebSocket connection.

    Used to give short VAD utterances the preceding utterance audio as
    offline-decode context. Keeps only a small in-memory tail (default 4 s);
    no audio is persisted or logged.
    """

    def __init__(self, max_seconds: float = AUDIO_CONTEXT_TAIL_SECONDS) -> None:
        self._max_seconds = float(max_seconds)
        self._max_bytes = int(max_seconds * 16_000) * 2
        self._buffer = bytearray()
        self._lock = threading.Lock()

    @property
    def max_seconds(self) -> float:
        return self._max_seconds

    def snapshot(self) -> bytes:
        with self._lock:
            return bytes(self._buffer)

    def append(self, pcm: bytes) -> None:
        if not pcm:
            return
        with self._lock:
            self._buffer.extend(pcm)
            if len(self._buffer) > self._max_bytes:
                del self._buffer[: len(self._buffer) - self._max_bytes]


audio_context_var: ContextVar[SessionAudioContext | None] = ContextVar(
    "diarization_audio_context", default=None
)


def get_audio_context() -> SessionAudioContext | None:
    """Return the current WebSocket connection's rolling audio context."""
    return audio_context_var.get()


def set_audio_context(context: SessionAudioContext | None) -> Token:
    """Set the current connection audio context (paired with var.reset)."""
    return audio_context_var.set(context)


class SessionTimeline:
    """Per-WS-connection monotonic session-global timeline (in memory).

    Upstream creates one ``FunasrStream`` per VAD utterance with its own
    ``_audio_ms`` starting at 0, so the local ``audio_time_ms``/PCM formula can
    never produce a session-global axis. This timeline is created by
    ``DiarizationMiddleware`` for each WebSocket connection carrying a
    ``diarizationSession`` and shared with its streams via ContextVar.

    The zero point is the first ingested chunk timestamp observed on the
    connection. ``bounds`` takes the stream's first/last chunk ingest
    timestamps plus its PCM duration and returns monotonic non-overlapping
    bounds:

    - candidate start = max(first ingest offset, last ingest offset - pcm_ms)
    - start = max(previous segment end, candidate start)
    - end = start + pcm_ms

    Inter-utterance silence gaps are therefore preserved from wall-clock
    ingest timestamp differences. Limitation: non-real-time or batched clients
    (chunks arriving faster/slower than audio duration) make these wall-clock
    timestamps only an approximation of real silence gaps; bounds remain
    non-overlapping and monotonic regardless.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._origin_ts: float | None = None
        self._previous_end_ms = 0.0

    @property
    def origin_ts(self) -> float | None:
        with self._lock:
            return self._origin_ts

    @property
    def previous_end_ms(self) -> float:
        with self._lock:
            return self._previous_end_ms

    def bounds(
        self,
        *,
        first_ingest_ts: float,
        last_ingest_ts: float | None = None,
        pcm_ms: float,
    ) -> tuple[float, float] | None:
        """Return session-global ``(start_ms, end_ms)`` or None if unusable."""
        if not _is_finite_number(first_ingest_ts) or not _is_finite_number(pcm_ms):
            return None
        pcm_ms_value = float(pcm_ms)
        if pcm_ms_value <= 0:
            return None
        first_ts = float(first_ingest_ts)
        if last_ingest_ts is not None and _is_finite_number(last_ingest_ts):
            last_ts = max(first_ts, float(last_ingest_ts))
        else:
            last_ts = first_ts

        with self._lock:
            if self._origin_ts is None:
                self._origin_ts = first_ts
            origin = self._origin_ts
            first_offset_ms = max(0.0, (first_ts - origin) * 1000.0)
            last_offset_ms = max(0.0, (last_ts - origin) * 1000.0)
            candidate_start_ms = max(first_offset_ms, last_offset_ms - pcm_ms_value)
            start_ms = max(self._previous_end_ms, candidate_start_ms)
            end_ms = start_ms + pcm_ms_value
            self._previous_end_ms = end_ms
        return start_ms, end_ms


# ContextVar carrying the per-WS-connection timeline (None when no diarization
# session id was supplied).
diarization_timeline_var: ContextVar[SessionTimeline | None] = ContextVar(
    "diarization_session_timeline", default=None
)


def parse_diarization_speakers(query_string: bytes | str | None) -> int | None:
    """Parse optional ``speakers`` query param (1..8) for snapshot clustering."""
    if not query_string:
        return None
    try:
        raw_query = (
            query_string.decode("utf-8", "strict")
            if isinstance(query_string, (bytes, bytearray))
            else query_string
        )
        pairs = parse_qsl(raw_query, keep_blank_values=True)
    except Exception:
        return None
    for key, value in pairs:
        if key != "speakers":
            continue
        try:
            parsed = int(str(value).strip())
        except (TypeError, ValueError):
            return None
        if 1 <= parsed <= 8:
            return parsed
        return None
    return None


def get_diarization_timeline() -> SessionTimeline | None:
    """Return the current WebSocket connection's timeline, if any."""
    return diarization_timeline_var.get()


def set_diarization_timeline(timeline: SessionTimeline | None) -> Token:
    """Set the current connection timeline (paired with var.reset(token))."""
    return diarization_timeline_var.set(timeline)


def _clean_embedding(embedding: Any) -> list[float] | None:
    """Return finite float list, or None when absent/invalid (fail-open)."""
    if embedding is None or isinstance(embedding, (str, bytes, bytearray)):
        return None
    try:
        cleaned = [float(value) for value in embedding]
    except (TypeError, ValueError, OverflowError):
        return None
    if not cleaned or any(not math.isfinite(value) for value in cleaned):
        return None
    return cleaned


def _clean_words(words: Any) -> list[dict[str, Any]] | None:
    """Validate optional word/char time spans (fail-open: invalid -> None)."""
    if words is None or isinstance(words, (str, bytes, bytearray)):
        return None
    try:
        items = list(words)
    except TypeError:
        return None
    cleaned: list[dict[str, Any]] = []
    for word in items:
        if not isinstance(word, dict):
            continue
        try:
            char_start = int(word["charStart"])
            char_end = int(word["charEnd"])
            start_ms = float(word["startMs"])
            end_ms = float(word["endMs"])
        except (KeyError, TypeError, ValueError):
            continue
        if char_start < 0 or char_end <= char_start:
            continue
        if not (math.isfinite(start_ms) and math.isfinite(end_ms)) or end_ms < start_ms:
            continue
        cleaned.append(
            {
                "charStart": char_start,
                "charEnd": char_end,
                "startMs": start_ms,
                "endMs": end_ms,
            }
        )
    return cleaned or None


def _clean_window(window: Any) -> dict[str, Any] | None:
    if not isinstance(window, dict):
        return None
    try:
        start_ms = float(window["startMs"])
        end_ms = float(window["endMs"])
    except (KeyError, TypeError, ValueError):
        return None
    if not (math.isfinite(start_ms) and math.isfinite(end_ms)):
        return None
    if start_ms < 0 or end_ms <= start_ms:
        return None
    embedding = _clean_embedding(window.get("embedding"))
    if embedding is None:
        return None
    return {"startMs": start_ms, "endMs": end_ms, "embedding": embedding}


@dataclass
class _SessionState:
    segments: deque[dict[str, Any]]
    windows: deque[dict[str, Any]]
    next_segment_index: int = 1
    last_access_ms: int = 0


class DiarizationSessionRegistry:
    """Bounded in-memory session table (LRU capacity + inactivity TTL)."""

    def __init__(
        self,
        *,
        max_sessions: int = MAX_DIARIZATION_SESSIONS,
        max_segments_per_session: int = MAX_SEGMENTS_PER_SESSION,
        ttl_ms: int = DIARIZATION_TTL_MS,
        clock: Callable[[], int] | None = None,
        diarizer: Any = None,
    ) -> None:
        if max_sessions < 1:
            raise ValueError("max_sessions must be >= 1")
        if max_segments_per_session < 1:
            raise ValueError("max_segments_per_session must be >= 1")
        if ttl_ms <= 0:
            raise ValueError("ttl_ms must be > 0")
        self._max_sessions = max_sessions
        self._max_segments_per_session = max_segments_per_session
        self._ttl_ms = ttl_ms
        self._clock = clock or _default_clock_ms
        self._sessions: OrderedDict[str, _SessionState] = OrderedDict()
        self._diarizer = diarizer
        self._lock = threading.Lock()

    def set_diarizer(self, diarizer: Any) -> None:
        """Set/replace the hybrid diarizer used by snapshots (None disables)."""
        with self._lock:
            self._diarizer = diarizer

    @property
    def max_sessions(self) -> int:
        return self._max_sessions

    @property
    def max_segments_per_session(self) -> int:
        return self._max_segments_per_session

    @property
    def ttl_ms(self) -> int:
        return self._ttl_ms

    def __len__(self) -> int:
        with self._lock:
            return len(self._sessions)

    def _purge_expired_locked(self, now_ms: int) -> int:
        expired_ids = [
            session_id
            for session_id, state in self._sessions.items()
            if now_ms - state.last_access_ms >= self._ttl_ms
        ]
        for session_id in expired_ids:
            del self._sessions[session_id]
        return len(expired_ids)

    def append_segment(
        self,
        session_id: str,
        *,
        start_ms: int | float,
        end_ms: int | float,
        text: str = "",
        embedding: Iterable[float] | None = None,
        rms_dbfs: int | float | None = None,
        speaker_stability: int | float | None = None,
        words: Any = None,
    ) -> dict[str, Any] | None:
        """Append one segment record; return a copy, or None if rejected.

        Invalid session ids/timestamps/text are rejected without raising so
        the caller (T004) can stay fail-open and never block ASR. An invalid
        embedding is dropped while the segment itself is still stored.
        """
        normalized_id = normalize_session_id(session_id)
        if normalized_id is None:
            logger.warning("diarization.segment_rejected", reason="invalid_session_id")
            return None
        if not _is_finite_number(start_ms) or not _is_finite_number(end_ms):
            logger.warning("diarization.segment_rejected", reason="invalid_timestamps")
            return None
        if start_ms < 0 or end_ms <= start_ms:
            logger.warning("diarization.segment_rejected", reason="invalid_timestamps")
            return None
        if not isinstance(text, str):
            logger.warning("diarization.segment_rejected", reason="invalid_text")
            return None
        cleaned_embedding = _clean_embedding(embedding)
        cleaned_words = _clean_words(words)

        now_ms = self._clock()
        expired_count = 0
        evicted_for_capacity = False
        truncated = False

        with self._lock:
            expired_count = self._purge_expired_locked(now_ms)
            state = self._sessions.get(normalized_id)
            if state is None:
                if len(self._sessions) >= self._max_sessions:
                    self._sessions.popitem(last=False)
                    evicted_for_capacity = True
                state = _SessionState(
                    segments=deque(maxlen=self._max_segments_per_session),
                    windows=deque(maxlen=MAX_WINDOWS_PER_SESSION),
                    last_access_ms=now_ms,
                )
                self._sessions[normalized_id] = state
            else:
                self._sessions.move_to_end(normalized_id)
                state.last_access_ms = now_ms

            segment: dict[str, Any] = {
                "id": f"seg-{state.next_segment_index}",
                "startMs": start_ms,
                "endMs": end_ms,
                "text": text,
            }
            if cleaned_embedding is not None:
                segment["embedding"] = cleaned_embedding
            if _is_finite_number(rms_dbfs):
                segment["rmsDbfs"] = float(rms_dbfs)
            if _is_finite_number(speaker_stability):
                segment["speakerStability"] = float(speaker_stability)
            if cleaned_words is not None:
                segment["words"] = cleaned_words
            truncated = len(state.segments) >= self._max_segments_per_session
            state.next_segment_index += 1
            state.segments.append(segment)
            active_sessions = len(self._sessions)
            stored = dict(segment)

        # Metadata-only logging; never transcript text or embedding values.
        if expired_count:
            logger.info(
                "diarization.sessions_expired",
                expired_sessions=expired_count,
                active_sessions=active_sessions,
            )
        if evicted_for_capacity:
            logger.info(
                "diarization.session_evicted",
                reason="capacity",
                evicted_sessions=1,
                active_sessions=active_sessions,
            )
        if truncated:
            logger.info(
                "diarization.segments_truncated",
                session_id=normalized_id,
                max_segments=self._max_segments_per_session,
                evicted_segments=1,
            )
        return stored

    def append_windows(self, session_id: str, windows: Iterable[Any]) -> int:
        """Append sliding-window embeddings to an existing session.

        Invalid windows are dropped (fail-open); returns number stored.
        """
        normalized_id = normalize_session_id(session_id)
        if normalized_id is None:
            return 0
        try:
            items = list(windows)
        except TypeError:
            return 0
        cleaned = [w for w in (_clean_window(item) for item in items) if w is not None]
        if not cleaned:
            return 0
        now_ms = self._clock()
        with self._lock:
            self._purge_expired_locked(now_ms)
            state = self._sessions.get(normalized_id)
            if state is None:
                return 0
            self._sessions.move_to_end(normalized_id)
            state.last_access_ms = now_ms
            before = len(state.windows)
            state.windows.extend(cleaned)
            stored = len(state.windows) - before
        return stored

    def snapshot(
        self, session_id: str, *, num_speakers: int | None = None
    ) -> dict[str, Any] | None:
        """Return ``{sessionId, segments[, speakerDiarization]}`` or None.

        A successful read refreshes the session's LRU/TTL timestamp. Optional
        hybrid diarization runs outside the lock; its failures are fail-open.
        """
        normalized_id = normalize_session_id(session_id)
        if normalized_id is None:
            return None

        now_ms = self._clock()
        with self._lock:
            expired_count = self._purge_expired_locked(now_ms)
            state = self._sessions.get(normalized_id)
            if state is None:
                snapshot = None
                raw_segments: list[dict[str, Any]] = []
                raw_windows: list[dict[str, Any]] = []
                diarizer = None
            else:
                self._sessions.move_to_end(normalized_id)
                state.last_access_ms = now_ms
                raw_segments = [dict(segment) for segment in state.segments]
                raw_windows = [dict(window) for window in state.windows]
                diarizer = self._diarizer
                snapshot = {
                    "sessionId": normalized_id,
                    "segments": [
                        {k: v for k, v in segment.items() if k != "words"}
                        for segment in raw_segments
                    ],
                }
            active_sessions = len(self._sessions)

        if expired_count:
            logger.info(
                "diarization.sessions_expired",
                expired_sessions=expired_count,
                active_sessions=active_sessions,
            )
        if snapshot is None or not raw_segments or not raw_windows or diarizer is None:
            return snapshot
        try:
            from speaker_diarization import filter_windows_by_word_overlap

            diarization_windows = filter_windows_by_word_overlap(raw_windows, raw_segments)
        except Exception:
            diarization_windows = raw_windows
        try:
            total_ms = max(
                [float(seg.get("endMs", 0.0)) for seg in raw_segments]
                + [float(win.get("endMs", 0.0)) for win in raw_windows]
            )
            try:
                turns_raw = diarizer.diarize_windows(
                    diarization_windows, total_ms, num_speakers=num_speakers
                )
            except TypeError:
                turns_raw = diarizer.diarize_windows(diarization_windows, total_ms)
        except Exception as exc:
            logger.warning(
                "diarization.hybrid_failed",
                session_id=normalized_id,
                error=type(exc).__name__,
            )
            return snapshot

        normalized_turns: list[dict[str, Any]] = []
        for turn in turns_raw or []:
            try:
                if isinstance(turn, dict):
                    start_ms = float(turn.get("startMs", turn.get("start_ms")))
                    end_ms = float(turn.get("endMs", turn.get("end_ms")))
                    speaker_index = int(turn.get("speakerIndex", turn.get("speaker_index")))
                else:
                    start_ms = float(getattr(turn, "start_ms"))
                    end_ms = float(getattr(turn, "end_ms"))
                    speaker_index = int(getattr(turn, "speaker_index"))
            except (TypeError, ValueError, AttributeError):
                continue
            if not (math.isfinite(start_ms) and math.isfinite(end_ms)) or end_ms <= start_ms:
                continue
            normalized_turns.append(
                {
                    "startMs": start_ms,
                    "endMs": end_ms,
                    "speakerIndex": speaker_index,
                }
            )
        if not normalized_turns:
            return snapshot
        normalized_turns.sort(key=lambda item: (item["startMs"], item["endMs"]))
        order: list[int] = []
        for turn in normalized_turns:
            if turn["speakerIndex"] not in order:
                order.append(turn["speakerIndex"])
        turn_dicts = [
            {
                "startMs": turn["startMs"],
                "endMs": turn["endMs"],
                "speakerId": f"s{order.index(turn['speakerIndex']) + 1}",
            }
            for turn in normalized_turns
        ]
        try:
            from speaker_diarization import split_segments_by_turns

            out_segments, assignments, speakers = split_segments_by_turns(
                raw_segments,
                turn_dicts,
                fold_comma_openers=bool(num_speakers is not None and int(num_speakers) >= 3),
            )
        except Exception as exc:
            logger.warning(
                "diarization.split_failed",
                session_id=normalized_id,
                error=type(exc).__name__,
            )
            return snapshot
        if not assignments or not speakers:
            return snapshot
        snapshot["segments"] = out_segments
        snapshot["speakerDiarization"] = {
            "speakers": [{"id": speaker_id} for speaker_id in speakers],
            "assignments": assignments,
        }
        return snapshot

    def delete(self, session_id: str) -> bool:
        """Delete a session; returns True only if a live session was removed."""
        normalized_id = normalize_session_id(session_id)
        if normalized_id is None:
            return False

        now_ms = self._clock()
        with self._lock:
            expired_count = self._purge_expired_locked(now_ms)
            removed = self._sessions.pop(normalized_id, None) is not None
            active_sessions = len(self._sessions)

        if expired_count:
            logger.info(
                "diarization.sessions_expired",
                expired_sessions=expired_count,
                active_sessions=active_sessions,
            )
        return removed

    def cleanup_expired(self) -> int:
        """Evict all expired sessions; returns how many were removed."""
        now_ms = self._clock()
        with self._lock:
            expired_count = self._purge_expired_locked(now_ms)
            active_sessions = len(self._sessions)
        if expired_count:
            logger.info(
                "diarization.sessions_expired",
                expired_sessions=expired_count,
                active_sessions=active_sessions,
            )
        return expired_count

    def clear(self) -> None:
        """Drop every session (used by tests / process teardown)."""
        with self._lock:
            self._sessions.clear()


# Default registry shared by module-level helpers and DiarizationMiddleware.
session_registry = DiarizationSessionRegistry()


def append_segment(
    session_id: str,
    *,
    start_ms: int | float,
    end_ms: int | float,
    text: str = "",
    embedding: Iterable[float] | None = None,
    rms_dbfs: int | float | None = None,
    speaker_stability: int | float | None = None,
    words: Any = None,
) -> dict[str, Any] | None:
    """Append a segment to the default registry (used by TwoPassStream)."""
    return session_registry.append_segment(
        session_id,
        start_ms=start_ms,
        end_ms=end_ms,
        text=text,
        embedding=embedding,
        rms_dbfs=rms_dbfs,
        speaker_stability=speaker_stability,
        words=words,
    )


def append_windows(session_id: str, windows: Iterable[Any]) -> int:
    """Append sliding-window embeddings to the default registry."""
    return session_registry.append_windows(session_id, windows)


def set_speaker_diarizer(diarizer: Any) -> None:
    """Configure hybrid diarization on the default registry (None disables)."""
    session_registry.set_diarizer(diarizer)


def get_session(
    session_id: str, *, num_speakers: int | None = None
) -> dict[str, Any] | None:
    """Return the default registry's ``{sessionId, segments}`` snapshot."""
    return session_registry.snapshot(session_id, num_speakers=num_speakers)


def delete_session(session_id: str) -> bool:
    """Delete a session from the default registry."""
    return session_registry.delete(session_id)


def cleanup_expired() -> int:
    """Sweep expired sessions from the default registry."""
    return session_registry.cleanup_expired()


async def _send_json(
    send: Send,
    status: int,
    payload: dict[str, Any],
    extra_headers: Sequence[tuple[bytes, bytes]] = (),
) -> None:
    body = json.dumps(
        payload, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    headers = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("ascii")),
        *extra_headers,
    ]
    await send(
        {"type": "http.response.start", "status": status, "headers": headers}
    )
    await send({"type": "http.response.body", "body": body})


def _match_session_route(path: str) -> tuple[str, str] | None:
    """Return ('collection', '') or ('item', raw_id) for route paths.

    Anything else (including nested/extra path segments) returns None and is
    passed through to the upstream app (which answers 404).
    """
    if path == SESSION_ROUTE_PREFIX or path == SESSION_ROUTE_PREFIX + "/":
        return ("collection", "")
    prefix = SESSION_ROUTE_PREFIX + "/"
    if not path.startswith(prefix):
        return None
    raw_id = path[len(prefix):]
    if "/" in raw_id:
        return None
    return ("item", raw_id)


class DiarizationMiddleware:
    """Pure-ASGI wrapper: WS session context + diarization query/delete routes."""

    def __init__(
        self,
        app: ASGIApp,
        registry: DiarizationSessionRegistry | None = None,
    ) -> None:
        self._app = app
        self._registry = registry if registry is not None else session_registry

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope.get("type")
        if scope_type == "websocket":
            session_id = parse_diarization_session_id(scope.get("query_string"))
            timeline = SessionTimeline() if session_id is not None else None
            audio_context = SessionAudioContext()
            session_token = diarization_session_var.set(session_id)
            timeline_token = diarization_timeline_var.set(timeline)
            audio_token = audio_context_var.set(audio_context)
            try:
                await self._app(scope, receive, send)
            finally:
                audio_context_var.reset(audio_token)
                diarization_timeline_var.reset(timeline_token)
                diarization_session_var.reset(session_token)
            return
        if scope_type == "http" and await self._handle_http(scope, send):
            return
        await self._app(scope, receive, send)

    async def _handle_http(self, scope: Scope, send: Send) -> bool:
        match = _match_session_route(str(scope.get("path", "")))
        if match is None:
            return False
        kind, raw_id = match
        method = str(scope.get("method", "GET")).upper()
        if method not in ("GET", "DELETE"):
            await _send_json(
                send,
                405,
                {"error": "method_not_allowed"},
                extra_headers=[(b"allow", b"GET, DELETE")],
            )
            return True
        if kind == "collection":
            await _send_json(send, 400, {"error": "session_id_required"})
            return True

        session_id = normalize_session_id(raw_id)
        if session_id is None:
            await _send_json(send, 400, {"error": "invalid_session_id"})
            return True

        if method == "GET":
            num_speakers = parse_diarization_speakers(scope.get("query_string"))
            snapshot = self._registry.snapshot(session_id, num_speakers=num_speakers)
            if snapshot is None:
                await _send_json(send, 404, {"error": "session_not_found"})
            else:
                await _send_json(send, 200, snapshot)
            return True

        if self._registry.delete(session_id):
            await _send_json(send, 200, {"sessionId": session_id, "deleted": True})
        else:
            await _send_json(send, 404, {"error": "session_not_found"})
        return True
