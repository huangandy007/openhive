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
- When a WS session carries `diarizationSession`, each VAD segment's PCM is
  embedded with `cam++` (lazy-loaded once on CPU in the executor) and appended
  to the in-process diarization registry BEFORE the final event. Load or
  extraction failures are fail-open: the segment is kept without `embedding`.
  Segment `startMs/endMs` use the per-connection `SessionTimeline` (chunk
  ingest timestamps) so segments keep a monotonic, non-overlapping
  session-global timeline with inter-utterance silence gaps; without a
  timeline/ingest timestamps they fall back to local audio/PCM bounds.
  Sessions without the query parameter never load `cam++` or extract.

Nothing under D:/stt-server or the openhive repo is modified.
"""

from __future__ import annotations

import argparse
import asyncio
import math
import os
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import structlog
import uvicorn

import diarization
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
SPEAKER_EMBEDDING_DIM = 192


# ModelScope/FunASR model id for the cam++ speaker embedding model. Under the
# offline read-only deployment cache (MODELSCOPE_CACHE=/app/models), ModelScope's
# cache layout is ``<cache>/models/<model_id>`` (verified against the local
# D:/stt-server/models layout); resolving to that directory avoids hub/network
# lookups and metadata writes at load time. Explicit local paths and
# OPENHIVE_SPK_MODEL_DIR take precedence.
_CAMPPUS_MODEL_ID = "iic/speech_campplus_sv_zh-cn_16k-common"
_SPEAKER_MODEL_ALIASES = {
    "cam++": _CAMPPUS_MODEL_ID,
    "campplus": _CAMPPUS_MODEL_ID,
    "campplus_cn_common": _CAMPPUS_MODEL_ID,
    "speech_campplus_sv_zh-cn_16k-common": _CAMPPUS_MODEL_ID,
}
SPEAKER_MODEL_DIR_ENV = "OPENHIVE_SPK_MODEL_DIR"


def resolve_speaker_model_source(model_name: str) -> str:
    """Resolve a configured speaker model name to a local dir when available.

    Resolution order:
    1. ``model_name`` itself if it is an existing directory;
    2. ``OPENHIVE_SPK_MODEL_DIR`` (explicit offline deployment override) if it
       is an existing directory and the configured name is a known cam++ alias
       (or a ModelScope model id);
    3. ``<MODELSCOPE_CACHE>/models/<model_id>`` then ``<MODELSCOPE_CACHE>/<model_id>``
       for cam++ aliases / ``<iic>/<model>`` model ids;
    4. the original ``model_name`` (fallback to ModelScope/FunASR resolution).
    """
    cleaned = model_name.strip() if isinstance(model_name, str) else ""
    if not cleaned:
        return cleaned
    direct = Path(cleaned).expanduser()
    if direct.is_dir():
        return str(direct)

    model_id = _SPEAKER_MODEL_ALIASES.get(cleaned.lower())
    if model_id is None and "/" in cleaned:
        model_id = cleaned

    if model_id is not None:
        override = os.environ.get(SPEAKER_MODEL_DIR_ENV, "").strip()
        if override:
            override_path = Path(override).expanduser()
            if override_path.is_dir():
                return str(override_path)
        cache = os.environ.get("MODELSCOPE_CACHE", "").strip()
        if cache:
            cache_root = Path(cache).expanduser()
            for candidate in (cache_root / "models" / model_id, cache_root / model_id):
                if candidate.is_dir():
                    return str(candidate)
    return cleaned


def load_speaker_model(model_name: str) -> Any:
    """Load the FunASR speaker embedding model on CPU (called lazily).

    Prefers an existing local model directory (offline read-only cache safe);
    falls back to the configured name when no local directory is present.
    """
    from funasr import AutoModel

    source = resolve_speaker_model_source(model_name)
    return AutoModel(model=source, device="cpu", disable_update=True)


def _normalize_embedding(raw: Any) -> list[float] | None:
    """Coerce a FunASR spk_embedding result to a finite 192-dim float list."""
    if raw is None:
        return None
    if hasattr(raw, "detach"):
        raw = raw.detach()
    if hasattr(raw, "cpu"):
        raw = raw.cpu()
    if hasattr(raw, "numpy"):
        raw = raw.numpy()
    if hasattr(raw, "tolist"):
        raw = raw.tolist()
    if (
        isinstance(raw, (list, tuple))
        and len(raw) == 1
        and isinstance(raw[0], (list, tuple))
    ):
        raw = raw[0]
    try:
        values = [float(value) for value in raw]
    except (TypeError, ValueError, OverflowError):
        return None
    if len(values) != SPEAKER_EMBEDDING_DIM:
        return None
    if any(not math.isfinite(value) for value in values):
        return None
    return values


def extract_speaker_embedding(model: Any, pcm: bytes) -> list[float] | None:
    """Run the cam++ model on one VAD segment's PCM16 bytes."""
    if not pcm:
        return None
    samples = pcm16_bytes_to_float32(pcm)
    results = model.generate(input=samples)
    if not results or not isinstance(results[0], dict):
        return None
    return _normalize_embedding(results[0].get("spk_embedding"))


def _segment_bounds(audio_time_ms: float, pcm_bytes: int) -> tuple[float, float]:
    end_ms = float(audio_time_ms)
    start_ms = max(0.0, end_ms - pcm_bytes / (SAMPLE_RATE * 2) * 1000.0)
    return start_ms, end_ms


def _resolve_segment_bounds(
    *,
    audio_ms: float,
    pcm: bytes,
    first_ingest_ts: float | None,
    last_ingest_ts: float | None,
) -> tuple[float, float]:
    """Prefer the connection timeline; fall back to local audio/PCM bounds."""
    timeline = diarization.get_diarization_timeline()
    if timeline is not None and first_ingest_ts is not None:
        bounds = timeline.bounds(
            first_ingest_ts=first_ingest_ts,
            last_ingest_ts=last_ingest_ts,
            pcm_ms=len(pcm) / (SAMPLE_RATE * 2) * 1000.0,
        )
        if bounds is not None:
            return bounds
    return _segment_bounds(audio_ms, len(pcm))


class LazySpeakerEmbedder:
    """Thread-safe lazy cam++ loader + per-segment embedding extractor.

    The model is loaded only on the first ``extract`` call (the stream makes
    that call only for sessions carrying ``diarizationSession``). Load and
    extraction errors are fail-open: return None, never raise.
    """

    def __init__(
        self,
        model_name: str | None,
        *,
        loader: Callable[[str], Any] | None = None,
    ) -> None:
        cleaned = model_name.strip() if isinstance(model_name, str) else ""
        self._model_name = cleaned or None
        self._loader = loader
        self._model: Any = None
        self._load_attempted = False
        self._lock = threading.Lock()

    @property
    def model_name(self) -> str | None:
        return self._model_name

    @property
    def enabled(self) -> bool:
        return self._model_name is not None

    def _ensure_model(self) -> Any:
        if self._model_name is None:
            return None
        with self._lock:
            if self._load_attempted:
                return self._model
            self._load_attempted = True
            loader = self._loader or load_speaker_model
            try:
                self._model = loader(self._model_name)
            except Exception as exc:
                self._model = None
                logger.warning(
                    "two_pass.spk_model_load_failed",
                    model=self._model_name,
                    error=type(exc).__name__,
                )
            else:
                if self._model is None:
                    logger.warning(
                        "two_pass.spk_model_load_failed",
                        model=self._model_name,
                        error="no_model",
                    )
                else:
                    logger.info("two_pass.spk_model_ready", model=self._model_name)
        return self._model

    def extract(self, pcm: bytes) -> list[float] | None:
        model = self._ensure_model()
        if model is None or not pcm:
            return None
        try:
            embedding = extract_speaker_embedding(model, pcm)
        except Exception as exc:
            logger.warning(
                "two_pass.spk_embedding_failed",
                audio_bytes=len(pcm),
                error=type(exc).__name__,
            )
            return None
        if embedding is None:
            logger.warning("two_pass.spk_embedding_invalid", audio_bytes=len(pcm))
        return embedding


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
        *,
        speaker_embedder: LazySpeakerEmbedder | None = None,
    ) -> None:
        super().__init__(model, executor, chunk_size)
        self._offline_model = offline_model
        self._max_offline_samples = int(max_offline_seconds * SAMPLE_RATE)
        self._hotwords = hotwords
        self._speaker_embedder = speaker_embedder
        self._pcm = bytearray()
        self._first_ingest_ts: float | None = None
        self._last_ingest_ts: float | None = None

    async def push_audio(self, chunk: Any) -> None:
        if self._done:
            return
        ingest_ts = getattr(chunk, "ingest_ts", None)
        if (
            isinstance(ingest_ts, (int, float))
            and not isinstance(ingest_ts, bool)
            and math.isfinite(ingest_ts)
        ):
            value = float(ingest_ts)
            if self._first_ingest_ts is None or value < self._first_ingest_ts:
                self._first_ingest_ts = value
            if self._last_ingest_ts is None or value > self._last_ingest_ts:
                self._last_ingest_ts = value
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
            audio_ms = self._audio_ms
            first_ingest_ts = self._first_ingest_ts
            last_ingest_ts = self._last_ingest_ts
            self._first_ingest_ts = None
            self._last_ingest_ts = None
        session_id = diarization.get_diarization_session_id()
        text = self._hypothesis
        # Start the offline pass and speaker embedding in parallel so finalize
        # blocks the session feeder for max(two passes), not their sum.
        offline_future = None
        if pcm and len(pcm) // 2 <= self._max_offline_samples:
            offline_future = loop.run_in_executor(self._executor, self._offline_text, pcm)
        embed_future = None
        if (
            session_id
            and pcm
            and self._speaker_embedder is not None
            and self._speaker_embedder.enabled
        ):
            embed_future = loop.run_in_executor(
                self._executor, self._speaker_embedder.extract, pcm
            )
        if offline_future is not None:
            try:
                offline = await offline_future
            except Exception:
                logger.exception("two_pass.offline_failed", audio_bytes=len(pcm))
            else:
                if offline.strip():
                    text = offline
        text = to_arabic(text)
        if session_id:
            start_ms, end_ms = _resolve_segment_bounds(
                audio_ms=audio_ms,
                pcm=pcm,
                first_ingest_ts=first_ingest_ts,
                last_ingest_ts=last_ingest_ts,
            )
            embedding = None
            if embed_future is not None:
                try:
                    embedding = await embed_future
                except Exception as exc:
                    logger.warning(
                        "two_pass.spk_embedding_failed",
                        audio_bytes=len(pcm),
                        error=type(exc).__name__,
                    )
            try:
                diarization.append_segment(
                    session_id,
                    start_ms=start_ms,
                    end_ms=end_ms,
                    text=text,
                    embedding=embedding,
                )
            except Exception as exc:
                logger.warning(
                    "two_pass.diarization_append_failed",
                    error=type(exc).__name__,
                )
        await self._queue.put(
            BackendEvent(kind="final", text=text, audio_time_ms=audio_ms)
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
        spk_model: str | None = None,
    ) -> None:
        super().__init__(model=model, pool_workers=pool_workers, chunk_size=chunk_size)
        self._offline_model_name = offline_model
        self._vad_model_name = vad_model
        self._punc_model_name = punc_model
        self._max_offline_seconds = float(max_offline_seconds)
        self._hotwords = _normalize_hotwords(hotwords)
        cleaned_spk_model = spk_model.strip() if isinstance(spk_model, str) else ""
        self._spk_model_name = cleaned_spk_model or None
        self._speaker_embedder = LazySpeakerEmbedder(self._spk_model_name)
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
            speaker_embedder=self._speaker_embedder,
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
    app = create_app(settings)
    uvicorn.run(
        diarization.DiarizationMiddleware(
            app, registry=diarization.session_registry
        ),
        host=settings.server.host,
        port=settings.server.port,
        log_config=uvicorn_log_config(),
    )


if __name__ == "__main__":
    main()
