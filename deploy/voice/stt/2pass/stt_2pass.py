"""Two-pass STT launcher: streaming partials + offline final with punctuation.

Why this exists
---------------
stt-server's built-in FunASR backend is streaming-only (`paraformer-zh-streaming`):
low latency, but no punctuation and noticeably more homophone errors than the
offline model. The project constraint "do not modify stt-server source" rules
out patching that backend, so this launcher registers an *external* backend
type (`funasr-2pass`) with the upstream registry before `create_app()` runs.

Behaviour
---------
- Every 600 ms chunk is still decoded by the streaming model, so the browser
  keeps its real-time partial preview and endpointing is unchanged.
- On finalize, the utterance's PCM is re-decoded with the offline pipeline
  (`paraformer-zh` + `fsmn-vad` + `ct-punc`). The offline text replaces the
  streaming hypothesis in the single `final` frame (punctuation included).
- `paraformer-zh` resolves to SeACo-Paraformer, so the optional `hotwords`
  list biases the offline pass toward case-specific names and jargon.
- If the offline pass fails or returns empty, the streaming hypothesis is used
  unchanged: never worse than the original backend.
- The emitted final passes through `zh_numbers.to_arabic`: quantities in
  Chinese numerals ("四十七秒") become Arabic ("47秒"); idioms ("十分", "一起")
  are left alone. FunASR 1.3.1 has no ITN module, so this is a small
  purpose-built normalizer rather than a full ITN.

Nothing under D:/stt-server or the openhive repo is modified.
"""

from __future__ import annotations

import argparse
import asyncio
from typing import Any

import structlog
import uvicorn

import stt_server.backends  # noqa: F401  (registers built-in backend types)
from stt_server.api.app import create_app
from stt_server.backends._audio import pcm16_bytes_to_float32
from stt_server.backends.base import BackendCapabilities, BackendEvent, StreamConfig
from stt_server.backends.funasr.backend import (
    _SENTINEL,
    FunasrBackend,
    FunasrStream,
    _extract_text,
)
from stt_server.backends.registry import register_backend
from stt_server.config.settings import load_settings
from stt_server.logging import configure_logging, uvicorn_log_config

from zh_numbers import to_arabic

logger = structlog.get_logger(__name__)

SAMPLE_RATE = 16_000


def _normalize_hotwords(value: str | list[str] | None) -> str:
    """Normalize the config's hotword option to SeACo's space-separated form.

    SeACo splits the string on whitespace, so a term must not contain spaces
    (Chinese terms never do). A YAML list is friendlier to maintain; a plain
    string is accepted for parity with FunASR's own `hotword=` argument.
    """
    if value is None:
        return ""
    if isinstance(value, str):
        return " ".join(value.split())
    return " ".join(str(term).strip() for term in value if str(term).strip())


class TwoPassStream(FunasrStream):
    """Streaming partials; offline + punctuated final."""

    def __init__(
        self,
        model: Any,
        executor: Any,
        chunk_size: tuple[int, int, int],
        offline_model: Any,
        max_offline_seconds: float,
        hotwords: str = "",
    ) -> None:
        super().__init__(model, executor, chunk_size)
        self._offline_model = offline_model
        self._max_offline_samples = int(max_offline_seconds * SAMPLE_RATE)
        self._hotwords = hotwords
        self._pcm = bytearray()

    async def push_audio(self, chunk: Any) -> None:
        if self._done:
            return
        self._pcm += chunk.data
        await super().push_audio(chunk)

    def _offline_text(self, pcm: bytes) -> str:
        samples = pcm16_bytes_to_float32(pcm)
        kwargs: dict[str, Any] = {"input": samples, "batch_size_s": 300}
        # SeACo-Paraformer (the `paraformer-zh` alias) biases decoding toward
        # these terms. Plain Paraformer ignores the key, so this is safe even
        # if the offline model is swapped; an unsupported model that raises
        # is caught by finalize() and falls back to the streaming hypothesis.
        if self._hotwords:
            kwargs["hotword"] = self._hotwords
        result = self._offline_model.generate(**kwargs)
        return _extract_text(result)

    async def finalize(self) -> None:
        if self._done:
            return
        self._done = True
        loop = asyncio.get_running_loop()
        async with self._lock:
            pcm = bytes(self._pcm)
            self._pcm.clear()
            self._buffer.clear()
        text = self._hypothesis
        if pcm and len(pcm) // 2 <= self._max_offline_samples:
            try:
                offline = await loop.run_in_executor(self._executor, self._offline_text, pcm)
            except Exception:
                logger.exception("two_pass.offline_failed", audio_bytes=len(pcm))
            else:
                if offline.strip():
                    text = offline
        text = to_arabic(text)
        await self._queue.put(
            BackendEvent(kind="final", text=text, audio_time_ms=self._audio_ms)
        )
        await self._queue.put(_SENTINEL)


@register_backend("funasr-2pass")
class TwoPassBackend(FunasrBackend):
    name = "funasr-2pass"
    capabilities = BackendCapabilities(
        streaming=True, languages=("zh", "en"), native_endpointing=False
    )

    def __init__(
        self,
        model: str = "paraformer-zh-streaming",
        pool_workers: int = 4,
        chunk_size: tuple[int, int, int] = (0, 10, 5),
        offline_model: str = "paraformer-zh",
        vad_model: str | None = "fsmn-vad",
        punc_model: str | None = "ct-punc",
        max_offline_seconds: float = 120.0,
        hotwords: str | list[str] | None = None,
    ) -> None:
        super().__init__(model=model, pool_workers=pool_workers, chunk_size=chunk_size)
        self._offline_model_name = offline_model
        self._vad_model_name = vad_model
        self._punc_model_name = punc_model
        self._max_offline_seconds = float(max_offline_seconds)
        self._hotwords = _normalize_hotwords(hotwords)
        self._offline_instance: Any = None

    def _build_offline_model(self) -> Any:
        from funasr import AutoModel

        kwargs: dict[str, Any] = {"model": self._offline_model_name}
        if self._vad_model_name:
            kwargs["vad_model"] = self._vad_model_name
        if self._punc_model_name:
            kwargs["punc_model"] = self._punc_model_name
        return AutoModel(**kwargs)

    async def start(self) -> None:
        await super().start()
        logger.info(
            "two_pass.offline_model_loading",
            model=self._offline_model_name,
            hotword_count=len(self._hotwords.split()) if self._hotwords else 0,
        )
        self._offline_instance = await asyncio.to_thread(self._build_offline_model)
        logger.info("two_pass.offline_model_ready")

    async def stop(self) -> None:
        self._offline_instance = None
        await super().stop()

    async def create_stream(self, cfg: StreamConfig) -> TwoPassStream:
        if (
            self._executor is None
            or self._model_instance is None
            or self._offline_instance is None
        ):
            raise RuntimeError("backend not started: await start() before create_stream()")
        return TwoPassStream(
            self._model_instance,
            self._executor,
            self._chunk_size,
            self._offline_instance,
            self._max_offline_seconds,
            self._hotwords,
        )


def main() -> None:
    parser = argparse.ArgumentParser(prog="stt-2pass")
    parser.add_argument("--config", required=True)
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    args = parser.parse_args()

    configure_logging()
    settings = load_settings(args.config)
    if args.host is not None:
        settings.server.host = args.host
    if args.port is not None:
        settings.server.port = args.port
    uvicorn.run(
        create_app(settings),
        host=settings.server.host,
        port=settings.server.port,
        log_config=uvicorn_log_config(),
    )


if __name__ == "__main__":
    main()
