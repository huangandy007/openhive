"""T003: ASGI wrapper wiring WS query session id into a ContextVar and serving
GET/DELETE /diarization/sessions/{sessionId}.

[FR-013]/[FR-026] WS query -> contextvar -> upstream handler and its child
tasks; no session parameter -> empty context and no registry session;
[FR-024] query route returns contract shape or 404 session_not_found.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from diarization import (  # noqa: E402
    DiarizationMiddleware,
    DiarizationSessionRegistry,
    diarization_session_var,
    get_diarization_session_id,
    parse_diarization_session_id,
)

import diarization  # noqa: E402


class FakeClock:
    def __init__(self, now_ms: int = 1_000_000) -> None:
        self.now_ms = now_ms

    def __call__(self) -> int:
        return self.now_ms

    def advance(self, ms: int) -> None:
        self.now_ms += ms


async def _run_http(
    app: Any,
    method: str,
    path: str,
    query_string: bytes = b"",
) -> tuple[int, dict[str, str], bytes]:
    messages: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        messages.append(message)

    scope: dict[str, Any] = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": query_string,
        "root_path": "",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    await app(scope, receive, send)

    status = 0
    headers: dict[str, str] = {}
    body = b""
    for message in messages:
        if message["type"] == "http.response.start":
            status = message["status"]
            headers = {
                key.decode("latin-1").lower(): value.decode("latin-1")
                for key, value in message.get("headers", [])
            }
        elif message["type"] == "http.response.body":
            body += message.get("body", b"")
    return status, headers, body


async def _run_ws(
    app: Any,
    query_string: bytes,
    path: str = "/ws/transcribe",
) -> list[dict[str, Any]]:
    sent: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "websocket.connect"}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    scope: dict[str, Any] = {
        "type": "websocket",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "scheme": "ws",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": query_string,
        "root_path": "",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
        "subprotocols": [],
    }
    await app(scope, receive, send)
    return sent


class RecordingHTTPApp:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, bytes]] = []

    async def __call__(self, scope, receive, send) -> None:
        self.calls.append(
            (scope["method"], scope["path"], scope.get("query_string", b""))
        )
        body = b'{"upstream":true}'
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})


class RecordingWSApp:
    """Mirrors upstream ws_transcribe -> Session feeder -> reader task nesting."""

    def __init__(self) -> None:
        self.handler_values: list[str | None] = []
        self.child_values: list[str | None] = []
        self.nested_values: list[str | None] = []

    async def __call__(self, scope, receive, send) -> None:
        await send({"type": "websocket.accept"})
        self.handler_values.append(get_diarization_session_id())

        async def child() -> str | None:
            await asyncio.sleep(0)
            return get_diarization_session_id()

        async def feeder() -> str | None:
            await asyncio.sleep(0)

            async def reader() -> str | None:
                await asyncio.sleep(0)
                return get_diarization_session_id()

            return await asyncio.create_task(reader())

        self.child_values.append(await asyncio.create_task(child()))
        self.nested_values.append(await asyncio.create_task(feeder()))
        await send({"type": "websocket.close", "code": 1000})


class MetadataWritingWSApp:
    """Simulates T004: only writes a segment when the contextvar is set."""

    def __init__(self, registry: DiarizationSessionRegistry) -> None:
        self.registry = registry
        self.seen: list[str | None] = []

    async def __call__(self, scope, receive, send) -> None:
        session_id = get_diarization_session_id()
        self.seen.append(session_id)
        if session_id is not None:
            self.registry.append_segment(
                session_id, start_ms=0, end_ms=100, text="hello"
            )
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1000})


class ConcurrentWSApp:
    def __init__(self, expected: int = 2) -> None:
        self.expected = expected
        self.arrived = 0
        self.release: asyncio.Event | None = None
        self.observed: dict[str, tuple[str | None, str | None]] = {}

    async def __call__(self, scope, receive, send) -> None:
        if self.release is None:
            self.release = asyncio.Event()
        handler_value = get_diarization_session_id()
        self.arrived += 1
        if self.arrived >= self.expected:
            self.release.set()
        await self.release.wait()

        async def child() -> str | None:
            await asyncio.sleep(0)
            return get_diarization_session_id()

        child_value = await asyncio.create_task(child())
        query_key = scope["query_string"].decode("utf-8")
        self.observed[query_key] = (handler_value, child_value)
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1000})


def _seeded_registry(
    clock: FakeClock | None = None,
) -> DiarizationSessionRegistry:
    registry = DiarizationSessionRegistry(clock=clock or FakeClock())
    registry.append_segment(
        "sess-1",
        start_ms=0,
        end_ms=3950,
        text="我们开始吧",
        embedding=[0.1, -0.2],
    )
    registry.append_segment("sess-1", start_ms=4000, end_ms=7000, text="好的")
    return registry


def test_fr013_ws_query_session_propagates_and_resets_context():
    registry = DiarizationSessionRegistry(clock=FakeClock())
    upstream = RecordingWSApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    async def scenario() -> None:
        diarization_session_var.set("outer-context")
        await _run_ws(
            app,
            b"model=paraformer-zh-streaming&diarizationSession=sess-abc",
        )
        assert get_diarization_session_id() == "outer-context"
        await _run_ws(app, b"model=paraformer-zh-streaming")
        assert get_diarization_session_id() == "outer-context"

    asyncio.run(scenario())

    assert upstream.handler_values == ["sess-abc", None]
    assert upstream.child_values == ["sess-abc", None]
    assert upstream.nested_values == ["sess-abc", None]
    assert len(registry) == 0


def test_fr005_fr026_no_session_param_creates_no_session():
    registry = DiarizationSessionRegistry(clock=FakeClock())
    upstream = MetadataWritingWSApp(registry)
    app = DiarizationMiddleware(upstream, registry=registry)

    async def scenario() -> None:
        await _run_ws(app, b"model=paraformer-zh-streaming")
        await _run_ws(app, b"model=paraformer-zh-streaming&diarizationSession=")
        await _run_ws(app, b"model=paraformer-zh-streaming&diarizationSession=%20")
        await _run_ws(app, b"model=paraformer-zh-streaming&diarizationSession=%FF")
        await _run_ws(
            app, b"model=paraformer-zh-streaming&diarizationSession=bad%00id"
        )
        assert len(registry) == 0
        await _run_ws(app, b"model=paraformer-zh-streaming&diarizationSession=sess-1")
        assert len(registry) == 1
        assert registry.snapshot("sess-1")["segments"][0]["text"] == "hello"

    asyncio.run(scenario())
    assert upstream.seen == [None, None, None, None, None, "sess-1"]


def test_fr013_concurrent_ws_sessions_do_not_leak_context():
    upstream = ConcurrentWSApp()
    app = DiarizationMiddleware(
        upstream, registry=DiarizationSessionRegistry(clock=FakeClock())
    )

    async def scenario() -> None:
        await asyncio.gather(
            _run_ws(app, b"diarizationSession=session-a"),
            _run_ws(app, b"diarizationSession=session-b"),
        )

    asyncio.run(scenario())
    assert upstream.observed["diarizationSession=session-a"] == (
        "session-a",
        "session-a",
    )
    assert upstream.observed["diarizationSession=session-b"] == (
        "session-b",
        "session-b",
    )


@pytest.mark.parametrize(
    ("query_string", "expected"),
    [
        (b"", None),
        (b"model=paraformer-zh-streaming", None),
        (b"model=x&diarizationSession=sess-1", "sess-1"),
        (b"diarizationSession=abc%2D123", "abc-123"),
        (b"diarizationSession=%20sess-trim%20", "sess-trim"),
        (b"diarizationSession=", None),
        (b"diarizationSession", None),
        (b"diarizationSession=%20%20", None),
        (b"diarizationSession=%FF", None),
        (b"diarizationSession=bad%00id", None),
        (b"diarizationSession=bad%2Fid", None),
        (b"diarizationSession=ok&diarizationSession=second", "ok"),
    ],
)
def test_fr013_parse_diarization_session_query(query_string, expected):
    assert parse_diarization_session_id(query_string) == expected


def test_fr013_parse_accepts_str_and_handles_none():
    assert parse_diarization_session_id(None) is None
    assert parse_diarization_session_id("diarizationSession=sess-str") == "sess-str"


def test_fr009_get_session_returns_contract_shape():
    registry = _seeded_registry()
    upstream = RecordingHTTPApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    status, headers, body = asyncio.run(
        _run_http(
            app,
            "GET",
            "/diarization/sessions/sess-1",
            query_string=b"ignored=1",
        )
    )
    assert status == 200
    assert headers["content-type"].startswith("application/json")
    payload = json.loads(body.decode("utf-8"))
    assert list(payload) == ["sessionId", "segments"]
    assert payload == {
        "sessionId": "sess-1",
        "segments": [
            {
                "id": "seg-1",
                "startMs": 0,
                "endMs": 3950,
                "text": "我们开始吧",
                "embedding": [0.1, -0.2],
            },
            {
                "id": "seg-2",
                "startMs": 4000,
                "endMs": 7000,
                "text": "好的",
            },
        ],
    }
    assert list(payload["segments"][0]) == [
        "id",
        "startMs",
        "endMs",
        "text",
        "embedding",
    ]
    assert "embedding" not in payload["segments"][1]
    assert set(payload["segments"][1]) == {"id", "startMs", "endMs", "text"}
    rendered = body.decode("utf-8")
    for forbidden in ("pcm", "audio", "speaker", "speakerId", "role"):
        assert forbidden not in rendered
    assert upstream.calls == []


def test_fr024_get_missing_or_expired_session_returns_404_not_found():
    clock = FakeClock(1000)
    registry = DiarizationSessionRegistry(ttl_ms=500, clock=clock)
    registry.append_segment("sess-old", start_ms=0, end_ms=100, text="old")
    upstream = RecordingHTTPApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    status, headers, body = asyncio.run(
        _run_http(app, "GET", "/diarization/sessions/does-not-exist")
    )
    assert status == 404
    assert headers["content-type"].startswith("application/json")
    assert json.loads(body) == {"error": "session_not_found"}

    clock.advance(500)
    status, headers, body = asyncio.run(
        _run_http(app, "GET", "/diarization/sessions/sess-old")
    )
    assert status == 404
    assert headers["content-type"].startswith("application/json")
    assert json.loads(body) == {"error": "session_not_found"}
    assert upstream.calls == []


def test_fr024_missing_or_invalid_session_paths_are_rejected():
    registry = DiarizationSessionRegistry(clock=FakeClock())
    upstream = RecordingHTTPApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    for path in ("/diarization/sessions", "/diarization/sessions/"):
        status, _, body = asyncio.run(_run_http(app, "GET", path))
        assert status == 400
        assert json.loads(body) == {"error": "session_id_required"}

    for path in (
        "/diarization/sessions/a b",
        "/diarization/sessions/" + "x" * 300,
    ):
        status, _, body = asyncio.run(_run_http(app, "GET", path))
        assert status == 400
        assert json.loads(body) == {"error": "invalid_session_id"}
    assert upstream.calls == []


def test_fr021_delete_session_route_removes_metadata():
    registry = _seeded_registry()
    upstream = RecordingHTTPApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    status, _, body = asyncio.run(
        _run_http(app, "DELETE", "/diarization/sessions/sess-1")
    )
    assert status == 200
    assert json.loads(body) == {"sessionId": "sess-1", "deleted": True}

    status, _, body = asyncio.run(
        _run_http(app, "GET", "/diarization/sessions/sess-1")
    )
    assert status == 404
    assert json.loads(body) == {"error": "session_not_found"}

    status, _, body = asyncio.run(
        _run_http(app, "DELETE", "/diarization/sessions/sess-1")
    )
    assert status == 404
    assert json.loads(body) == {"error": "session_not_found"}
    assert upstream.calls == []


def test_fr024_unsupported_method_on_session_route_returns_405():
    registry = _seeded_registry()
    upstream = RecordingHTTPApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    status, headers, body = asyncio.run(
        _run_http(app, "POST", "/diarization/sessions/sess-1")
    )
    assert status == 405
    assert headers["content-type"].startswith("application/json")
    assert json.loads(body) == {"error": "method_not_allowed"}
    assert "GET" in headers["allow"]
    assert "DELETE" in headers["allow"]
    assert upstream.calls == []


def test_fr030_non_diarization_http_passes_through_without_context_leak():
    registry = _seeded_registry()
    upstream = RecordingHTTPApp()
    app = DiarizationMiddleware(upstream, registry=registry)

    async def scenario() -> tuple[int, bytes]:
        diarization_session_var.set("outer-context")
        status, _, body = await _run_http(
            app,
            "GET",
            "/healthz",
            query_string=b"diarizationSession=nope",
        )
        assert get_diarization_session_id() == "outer-context"
        return status, body

    status, body = asyncio.run(scenario())
    assert status == 200
    assert json.loads(body) == {"upstream": True}
    assert upstream.calls == [("GET", "/healthz", b"diarizationSession=nope")]
    assert registry.snapshot("nope") is None


class TimelineWSApp:
    """Records the per-connection timeline seen by handler + child tasks."""

    def __init__(self) -> None:
        self.timelines: list[Any] = []
        self.child_timelines: list[Any] = []

    async def __call__(self, scope, receive, send) -> None:
        self.timelines.append(diarization.get_diarization_timeline())

        async def child() -> Any:
            await asyncio.sleep(0)
            return diarization.get_diarization_timeline()

        self.child_timelines.append(await asyncio.create_task(child()))
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1000})


def test_t004_ws_session_creates_timeline_propagates_and_resets():
    upstream = TimelineWSApp()
    app = DiarizationMiddleware(
        upstream, registry=DiarizationSessionRegistry(clock=FakeClock())
    )
    outer = diarization.SessionTimeline()

    async def scenario() -> None:
        token = diarization.set_diarization_timeline(outer)
        try:
            await _run_ws(
                app, b"model=paraformer-zh-streaming&diarizationSession=sess-tl"
            )
            assert diarization.get_diarization_timeline() is outer
            await _run_ws(app, b"model=paraformer-zh-streaming")
            assert diarization.get_diarization_timeline() is outer
        finally:
            diarization.diarization_timeline_var.reset(token)

    asyncio.run(scenario())
    assert isinstance(upstream.timelines[0], diarization.SessionTimeline)
    assert upstream.timelines[0] is upstream.child_timelines[0]
    assert upstream.timelines[1] is None
    assert upstream.child_timelines[1] is None


class ConcurrentTimelineWSApp:
    def __init__(self, expected: int = 2) -> None:
        self.expected = expected
        self.arrived = 0
        self.release: asyncio.Event | None = None
        self.by_query: dict[str, tuple[Any, Any]] = {}

    async def __call__(self, scope, receive, send) -> None:
        if self.release is None:
            self.release = asyncio.Event()
        self.arrived += 1
        if self.arrived >= self.expected:
            self.release.set()
        await self.release.wait()
        timeline = diarization.get_diarization_timeline()
        await asyncio.sleep(0)
        query_key = scope["query_string"].decode("utf-8")
        self.by_query[query_key] = (
            timeline,
            diarization.get_diarization_timeline(),
        )
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1000})


def test_t004_concurrent_ws_sessions_have_isolated_timelines():
    upstream = ConcurrentTimelineWSApp()
    app = DiarizationMiddleware(
        upstream, registry=DiarizationSessionRegistry(clock=FakeClock())
    )

    async def scenario() -> None:
        await asyncio.gather(
            _run_ws(app, b"diarizationSession=timeline-a"),
            _run_ws(app, b"diarizationSession=timeline-b"),
        )

    asyncio.run(scenario())
    first = upstream.by_query["diarizationSession=timeline-a"]
    second = upstream.by_query["diarizationSession=timeline-b"]
    assert isinstance(first[0], diarization.SessionTimeline)
    assert isinstance(second[0], diarization.SessionTimeline)
    assert first[0] is not second[0]
    assert first[0] is first[1]
    assert second[0] is second[1]


def test_t004_ws_timeline_resets_when_handler_raises():
    class FailingApp:
        async def __call__(self, scope, receive, send) -> None:
            raise RuntimeError("handler failed")

    app = DiarizationMiddleware(
        FailingApp(), registry=DiarizationSessionRegistry(clock=FakeClock())
    )
    outer = diarization.SessionTimeline()

    async def scenario() -> None:
        token = diarization.set_diarization_timeline(outer)
        try:
            with pytest.raises(RuntimeError, match="handler failed"):
                await _run_ws(app, b"diarizationSession=sess-fail")
            assert diarization.get_diarization_timeline() is outer
        finally:
            diarization.diarization_timeline_var.reset(token)

    asyncio.run(scenario())


def test_http_get_session_forwards_speakers_query_param():
    class Recorder:
        def __init__(self) -> None:
            self.num_speakers: list[int | None] = []

        def diarize_windows(self, windows, total_ms, *, num_speakers=None):
            self.num_speakers.append(num_speakers)
            return [{"start_ms": 0.0, "end_ms": 1000.0, "speaker_index": 0}]

    registry = DiarizationSessionRegistry()
    recorder = Recorder()
    registry.set_diarizer(recorder)
    registry.append_segment("sess-1", start_ms=0, end_ms=1000, text="你好")
    registry.append_windows("sess-1", [{"startMs": 0, "endMs": 1000, "embedding": [1.0, 0.0]}])
    app = DiarizationMiddleware(RecordingHTTPApp(), registry=registry)

    async def scenario():
        status, _, body = await _run_http(
            app, "GET", "/diarization/sessions/sess-1", query_string=b"speakers=2"
        )
        status2, _, _ = await _run_http(
            app, "GET", "/diarization/sessions/sess-1", query_string=b"speakers=bad"
        )
        return status, body, status2

    status, body, status2 = asyncio.run(scenario())
    assert status == 200
    payload = json.loads(body)
    assert payload["speakerDiarization"]["speakers"] == [{"id": "s1"}]
    assert status2 == 200
    assert recorder.num_speakers == [2, None]
