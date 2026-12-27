"""T004: cam++ segment embeddings wired into TwoPassStream / registry.

[FR-013]/[FR-022]/[FR-026] only sessions carrying `diarizationSession` load
cam++ (lazily, once) and extract a 192-dim embedding per VAD segment; the
segment (with text matching the emitted final) is appended BEFORE the final
event; every failure mode degrades fail-open (segment kept without embedding,
final still emitted). All models here are fakes: no real cam++/ASR is loaded.
"""

from __future__ import annotations

import asyncio
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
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
SECOND_PCM = b"\x00\x00" * SAMPLE_RATE  # 32000 bytes == 1000 ms at 16 kHz mono PCM16
EXPECTED_DIM = 192
DEFAULT_EMBEDDING = [index / 1000.0 for index in range(EXPECTED_DIM)]


class FakeStreamingAsr:
    """Streaming pass fake: returns a fixed text for each decoded chunk."""

    def __init__(self, text: str = "") -> None:
        self.text = text
        self.calls: list[dict[str, Any]] = []

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, str]]:
        self.calls.append({"samples": len(input), "is_final": kwargs.get("is_final")})
        return [{"text": self.text}] if self.text else []


class FakeOfflineAsr:
    """Offline pass fake: returns a fixed text or raises."""

    def __init__(
        self,
        text: str = "四十七秒",
        *,
        error: Exception | None = None,
        empty: bool = False,
    ) -> None:
        self.text = text
        self.error = error
        self.empty = empty
        self.calls: list[dict[str, Any]] = []

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, str]]:
        self.calls.append({"samples": len(input), "kwargs": dict(kwargs)})
        if self.error is not None:
            raise self.error
        if self.empty:
            return [{"text": ""}]
        return [{"text": self.text}]


class FakeEmbeddingModel:
    """Fake cam++ model exposing FunASR's AutoModel.generate shape."""

    def __init__(
        self,
        embedding: Any = None,
        *,
        error: Exception | None = None,
        errors: list[Exception | None] | None = None,
        nested: bool = False,
    ) -> None:
        self.embedding = DEFAULT_EMBEDDING if embedding is None else embedding
        self.error = error
        self.errors = list(errors) if errors is not None else None
        self.nested = nested
        self.inputs: list[Any] = []
        self.thread_ids: list[int] = []

    def generate(self, input: Any, **kwargs: Any) -> list[dict[str, Any]]:
        index = len(self.inputs)
        self.inputs.append(input)
        self.thread_ids.append(threading.get_ident())
        if self.error is not None:
            raise self.error
        if (
            self.errors is not None
            and index < len(self.errors)
            and self.errors[index] is not None
        ):
            raise self.errors[index]  # type: ignore[misc]
        # Real cam++ returns a tensor of shape (1, 192); nested=True mirrors
        # the `.tolist()` form of that shape.
        value = [self.embedding] if self.nested else self.embedding
        return [{"spk_embedding": value}]


class FakeLoader:
    def __init__(self, model: Any = None, *, error: Exception | None = None) -> None:
        self.model = model if model is not None else FakeEmbeddingModel()
        self.error = error
        self.calls: list[str] = []

    def __call__(self, model_name: str) -> Any:
        self.calls.append(model_name)
        if self.error is not None:
            raise self.error
        return self.model


class RecordingQueue(asyncio.Queue):
    def __init__(self) -> None:
        super().__init__()
        self.kinds: list[str] = []

    async def put(self, item: Any) -> None:
        self.kinds.append(item.kind if item is not None else "sentinel")
        await super().put(item)


@pytest.fixture(autouse=True)
def _clean_default_registry():
    diarization.session_registry.clear()
    yield
    diarization.session_registry.clear()


@contextmanager
def _session_context(session_id: str | None):
    token = diarization.set_diarization_session_id(session_id)
    try:
        yield
    finally:
        diarization.diarization_session_var.reset(token)


def _make_provider(loader: FakeLoader, model_name: str | None = "cam++") -> Any:
    return stt_2pass.LazySpeakerEmbedder(model_name, loader=loader)


def _make_stream(
    embedder: Any,
    executor: ThreadPoolExecutor,
    *,
    offline_text: str = "四十七秒",
    offline_error: Exception | None = None,
    streaming_text: str = "",
    max_offline_seconds: float = 120.0,
) -> tuple[Any, FakeStreamingAsr, FakeOfflineAsr]:
    streaming = FakeStreamingAsr(streaming_text)
    offline = FakeOfflineAsr(offline_text, error=offline_error)
    stream = stt_2pass.TwoPassStream(
        streaming,
        executor,
        (0, 10, 5),
        offline,
        max_offline_seconds,
        "",
        speaker_embedder=embedder,
    )
    return stream, streaming, offline


async def _push_and_finalize(stream: Any, pcm: bytes = SECOND_PCM) -> list[Any]:
    await stream.push_audio(AudioChunk(data=pcm, ingest_ts=0.0))
    await stream.finalize()
    return [event async for event in stream.events()]


def _finals(events: list[Any]) -> list[Any]:
    return [event for event in events if event.kind == "final"]


def test_t004_no_session_never_loads_extracts_or_stores():
    loader = FakeLoader()
    embedder = _make_provider(loader)
    assert loader.calls == []

    with ThreadPoolExecutor(max_workers=1) as executor:
        stream, _, offline = _make_stream(embedder, executor, offline_text="四十七秒")

        async def scenario() -> list[Any]:
            with _session_context(None):
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())

    finals = _finals(events)
    assert [event.text for event in finals] == ["47秒"]
    assert offline.calls  # ASR final still runs normally
    # No session id => no cam++ load, no embedding extraction, no registry write.
    assert loader.calls == []
    assert loader.model.inputs == []
    assert len(diarization.session_registry) == 0


def test_t004_lazy_loads_only_on_first_session_and_reuses_model():
    loader = FakeLoader()
    embedder = _make_provider(loader)
    # Constructing the lazy embedder must not touch the loader.
    assert loader.calls == []

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> tuple[list[Any], list[Any]]:
            with _session_context("sess-lazy"):
                stream1, _, _ = _make_stream(embedder, executor, offline_text="四十七秒")
                events1 = await _push_and_finalize(stream1)
                assert loader.calls == ["cam++"]  # loaded on first diarization session
                stream2, _, _ = _make_stream(embedder, executor, offline_text="你好")
                events2 = await _push_and_finalize(stream2)
            return events1, events2

        events1, events2 = asyncio.run(scenario())

    assert [event.text for event in _finals(events1)] == ["47秒"]
    assert [event.text for event in _finals(events2)] == ["你好"]
    assert loader.calls == ["cam++"]  # loaded exactly once across sessions
    assert len(loader.model.inputs) == 2

    snapshot = diarization.get_session("sess-lazy")
    assert snapshot is not None
    segments = snapshot["segments"]
    assert [segment["id"] for segment in segments] == ["seg-1", "seg-2"]
    assert [segment["text"] for segment in segments] == ["47秒", "你好"]
    for segment in segments:
        assert len(segment["embedding"]) == EXPECTED_DIM
        assert segment["embedding"] == DEFAULT_EMBEDDING
        assert all(isinstance(value, float) for value in segment["embedding"])


def test_t004_segment_appended_before_final_event_with_matching_text(monkeypatch):
    real_append = diarization.append_segment
    seen_final_at_append: list[bool] = []
    appended_texts: list[str] = []
    queue_holder: dict[str, RecordingQueue] = {}

    def recording_append(session_id: str, **kwargs: Any) -> dict[str, Any] | None:
        queue = queue_holder["queue"]
        seen_final_at_append.append("final" in queue.kinds)
        appended_texts.append(kwargs["text"])
        return real_append(session_id, **kwargs)

    monkeypatch.setattr(stt_2pass.diarization, "append_segment", recording_append)
    loader = FakeLoader()
    embedder = _make_provider(loader)

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> list[Any]:
            stream, _, _ = _make_stream(embedder, executor, offline_text="四十七秒")
            queue = RecordingQueue()
            queue_holder["queue"] = queue
            stream._queue = queue
            with _session_context("sess-order"):
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())

    final = _finals(events)[0]
    assert final.text == "47秒"
    # At append time the final event had not been enqueued yet.
    assert seen_final_at_append == [False]
    assert "final" in queue_holder["queue"].kinds
    # Registry record carries the exact emitted final text (after ITN).
    assert appended_texts == [final.text]
    segment = diarization.get_session("sess-order")["segments"][0]
    assert segment["text"] == final.text
    assert segment["embedding"] == DEFAULT_EMBEDDING


def test_t004_segment_time_conversion_uses_audio_time_and_pcm_length():
    loader = FakeLoader()
    embedder = _make_provider(loader)
    cases = [
        (SECOND_PCM, 5000.0, 4000.0, 5000.0),
        (SECOND_PCM, 500.0, 0.0, 500.0),  # start clamped at 0
        (b"\x00\x00" * 12_000, 2500.0, 1750.0, 2500.0),  # 750 ms pcm
    ]

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> list[list[Any]]:
            all_events: list[list[Any]] = []
            with _session_context("sess-time"):
                for pcm, audio_ms, _, _ in cases:
                    stream, _, _ = _make_stream(embedder, executor, offline_text="好的")
                    await stream.push_audio(AudioChunk(data=pcm, ingest_ts=0.0))
                    stream._audio_ms = audio_ms
                    await stream.finalize()
                    all_events.append([event async for event in stream.events()])
            return all_events

        all_events = asyncio.run(scenario())

    segments = diarization.get_session("sess-time")["segments"]
    assert len(segments) == len(cases)
    for segment, events, (_, _, expected_start, expected_end) in zip(
        segments, all_events, cases
    ):
        assert segment["startMs"] == pytest.approx(expected_start)
        assert segment["endMs"] == pytest.approx(expected_end)
        assert segment["endMs"] > segment["startMs"]
        final = _finals(events)[0]
        assert final.audio_time_ms == pytest.approx(expected_end)


def test_t004_extracts_192_dim_embedding_in_executor():
    main_thread_id = threading.get_ident()
    model = FakeEmbeddingModel(embedding=DEFAULT_EMBEDDING, nested=True)
    loader = FakeLoader(model)
    embedder = _make_provider(loader)

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> list[Any]:
            with _session_context("sess-embed"):
                stream, _, _ = _make_stream(embedder, executor)
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())

    assert [event.text for event in _finals(events)] == ["47秒"]
    segment = diarization.get_session("sess-embed")["segments"][0]
    assert segment["embedding"] == DEFAULT_EMBEDDING
    assert len(segment["embedding"]) == EXPECTED_DIM
    assert all(isinstance(value, float) for value in segment["embedding"])
    # Embedding extraction ran in the backend's executor, not on the event loop.
    assert model.thread_ids
    assert all(tid != main_thread_id for tid in model.thread_ids)
    # The cam++ model received the segment's PCM decoded to 16 kHz samples.
    assert len(model.inputs[0]) == len(SECOND_PCM) // 2


def test_t004_non_192_embedding_is_omitted_but_segment_kept():
    model = FakeEmbeddingModel(embedding=[0.1] * 128)
    loader = FakeLoader(model)
    embedder = _make_provider(loader)

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> list[Any]:
            with _session_context("sess-wrong-dim"):
                stream, _, _ = _make_stream(embedder, executor)
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())

    assert [event.text for event in _finals(events)] == ["47秒"]
    segment = diarization.get_session("sess-wrong-dim")["segments"][0]
    assert segment["text"] == "47秒"
    assert set(segment) == {"id", "startMs", "endMs", "text"}


def test_t004_model_load_failure_is_fail_open_and_not_retried():
    loader = FakeLoader(error=RuntimeError("cam++ unavailable"))
    embedder = _make_provider(loader)

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> tuple[list[Any], list[Any]]:
            with _session_context("sess-fail-load"):
                stream1, _, _ = _make_stream(embedder, executor, offline_text="四十七秒")
                events1 = await _push_and_finalize(stream1)
                stream2, _, _ = _make_stream(embedder, executor, offline_text="好的")
                events2 = await _push_and_finalize(stream2)
            return events1, events2

        events1, events2 = asyncio.run(scenario())

    assert [event.text for event in _finals(events1)] == ["47秒"]
    assert [event.text for event in _finals(events2)] == ["好的"]
    assert loader.calls == ["cam++"]  # attempt once; no per-segment retry storm
    segments = diarization.get_session("sess-fail-load")["segments"]
    assert [segment["text"] for segment in segments] == ["47秒", "好的"]
    for segment in segments:
        assert set(segment) == {"id", "startMs", "endMs", "text"}
        assert segment["endMs"] > segment["startMs"]


def test_t004_single_segment_extraction_failure_only_drops_that_embedding():
    model = FakeEmbeddingModel(errors=[RuntimeError("bad audio"), None])
    loader = FakeLoader(model)
    embedder = _make_provider(loader)

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> tuple[list[Any], list[Any]]:
            with _session_context("sess-fail-one"):
                stream1, _, _ = _make_stream(embedder, executor, offline_text="甲段")
                events1 = await _push_and_finalize(stream1)
                stream2, _, _ = _make_stream(embedder, executor, offline_text="乙段")
                events2 = await _push_and_finalize(stream2)
            return events1, events2

        events1, events2 = asyncio.run(scenario())

    assert [event.text for event in _finals(events1)] == ["甲段"]
    assert [event.text for event in _finals(events2)] == ["乙段"]
    assert loader.calls == ["cam++"]
    assert len(model.inputs) == 2
    segments = diarization.get_session("sess-fail-one")["segments"]
    assert [segment["text"] for segment in segments] == ["甲段", "乙段"]
    assert "embedding" not in segments[0]
    assert segments[1]["embedding"] == DEFAULT_EMBEDDING


@pytest.mark.parametrize("model_name", [None, "", "   "])
def test_t004_unconfigured_spk_model_keeps_segments_without_embedding(model_name):
    loader = FakeLoader()
    embedder = _make_provider(loader, model_name=model_name)
    assert embedder.enabled is False

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> list[Any]:
            with _session_context("sess-no-spk"):
                stream, _, _ = _make_stream(embedder, executor)
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())

    assert [event.text for event in _finals(events)] == ["47秒"]
    assert loader.calls == []
    assert loader.model.inputs == []
    segment = diarization.get_session("sess-no-spk")["segments"][0]
    assert segment["text"] == "47秒"
    assert segment["endMs"] > segment["startMs"]
    assert "embedding" not in segment


def test_t004_offline_failure_fallback_text_matches_segment():
    loader = FakeLoader()
    embedder = _make_provider(loader)

    with ThreadPoolExecutor(max_workers=1) as executor:
        async def scenario() -> list[Any]:
            with _session_context("sess-fallback"):
                stream, _, _ = _make_stream(
                    embedder,
                    executor,
                    streaming_text="四十七秒",
                    offline_error=RuntimeError("offline pass failed"),
                )
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())

    final = _finals(events)[0]
    assert final.text == "47秒"
    segment = diarization.get_session("sess-fallback")["segments"][0]
    assert segment["text"] == final.text == "47秒"
    assert segment["embedding"] == DEFAULT_EMBEDDING


def test_t004_backend_wires_lazy_embedder_and_only_loads_on_session_finalize(monkeypatch):
    loader = FakeLoader()
    monkeypatch.setattr(stt_2pass, "load_speaker_model", loader)
    backend = stt_2pass.TwoPassBackend(spk_model="cam++")
    assert loader.calls == []
    assert backend._speaker_embedder.enabled is True

    backend._model_instance = FakeStreamingAsr("")
    backend._offline_instance = FakeOfflineAsr("四十七秒")
    executor = ThreadPoolExecutor(max_workers=1)
    backend._executor = executor
    try:
        async def scenario() -> list[Any]:
            with _session_context("sess-backend"):
                stream = await backend.create_stream(StreamConfig())
                assert loader.calls == []  # stream creation itself is lazy
                return await _push_and_finalize(stream)

        events = asyncio.run(scenario())
    finally:
        executor.shutdown(wait=True)

    assert [event.text for event in _finals(events)] == ["47秒"]
    assert loader.calls == ["cam++"]
    segment = diarization.get_session("sess-backend")["segments"][0]
    assert segment["text"] == "47秒"
    assert segment["embedding"] == loader.model.embedding


def test_t004_main_wraps_upstream_app_with_diarization_middleware(monkeypatch):
    captured: dict[str, Any] = {}
    fake_settings = SimpleNamespace(
        server=SimpleNamespace(host="127.0.0.1", port=9000)
    )
    sentinel_app = object()

    def fake_load_settings(path: str) -> Any:
        captured["config"] = path
        return fake_settings

    def fake_run(app: Any, **kwargs: Any) -> None:
        captured["app"] = app
        captured["run_kwargs"] = kwargs

    monkeypatch.setattr(stt_2pass, "configure_logging", lambda: None)
    monkeypatch.setattr(stt_2pass, "load_settings", fake_load_settings)
    monkeypatch.setattr(stt_2pass, "create_app", lambda settings: sentinel_app)
    monkeypatch.setattr(stt_2pass, "uvicorn_log_config", lambda: {"version": 1})
    monkeypatch.setattr(stt_2pass.uvicorn, "run", fake_run)
    monkeypatch.setattr(sys, "argv", ["stt_2pass.py", "--config", "configs/2pass.yaml"])

    stt_2pass.main()

    middleware = captured["app"]
    assert isinstance(middleware, diarization.DiarizationMiddleware)
    assert middleware._app is sentinel_app
    assert middleware._registry is diarization.session_registry
    assert captured["config"] == "configs/2pass.yaml"
    assert captured["run_kwargs"]["host"] == "127.0.0.1"
    assert captured["run_kwargs"]["port"] == 9000
