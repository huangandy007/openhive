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
import array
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

from speaker_diarization import (
    DEFAULT_HOP_MS as DIARIZATION_DEFAULT_HOP_MS,
    DEFAULT_MIN_TURN_MS as DIARIZATION_DEFAULT_MIN_TURN_MS,
    DEFAULT_WINDOW_MS as DIARIZATION_DEFAULT_WINDOW_MS,
    LazyHybridDiarizer,
    build_word_spans,
)
from zh_numbers import to_arabic

logger = structlog.get_logger(__name__)

SAMPLE_RATE = 16_000
SPEAKER_EMBEDDING_DIM = 192

# Rolling previous-utterance PCM tail prepended to *short* utterances for
# offline decoding context (long utterances are already context-rich; prefixing
# them hurt accuracy and boundary alignment in offline probes).
CONTEXT_TAIL_SECONDS = diarization.AUDIO_CONTEXT_TAIL_SECONDS
CONTEXT_MAX_UTTERANCE_SECONDS = 4.0
CONTEXT_TOKEN_TOLERANCE_MS = 150.0
# Speaker stability (min pairwise cosine of 3 voiced sub-chunks) is computed
# only for long segments and only when every chunk contains speech energy.
STABILITY_MIN_SEGMENT_SECONDS = 4.0
STABILITY_CHUNK_COUNT = 3
STABILITY_MIN_CHUNK_RMS_DBFS = -45.0


def _has_text_content(text: str) -> bool:
    """True when the final text has at least one letter/number/CJK char."""
    return any(ch.isalnum() for ch in text)


def _pcm_rms_dbfs(pcm: bytes) -> float | None:
    """Compute RMS level (dBFS) of PCM16 mono bytes; None for empty input."""
    if not pcm or len(pcm) < 2:
        return None
    usable = len(pcm) - (len(pcm) % 2)
    samples = array.array("h")
    samples.frombytes(pcm[:usable])
    if not samples:
        return None
    total = 0
    for value in samples:
        total += value * value
    rms = math.sqrt(total / len(samples))
    return 20.0 * math.log10(max(rms, 1e-9) / 32768.0)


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


DIARIZATION_MODEL_DIR_ENV = "OPENHIVE_DIARIZATION_MODEL_DIR"
DIARIZATION_PLDA_DIR_ENV = "OPENHIVE_DIARIZATION_PLDA_DIR"


def _has_diarization_model_weights(directory: Path) -> bool:
    if not directory.is_dir():
        return False
    return any(
        (directory / name).is_file()
        for name in ("pytorch_model.bin", "state_dict.pt", "model.bin")
    )


def resolve_diarization_paths(
    diarization_model: str | None,
    model_dir: str | None = None,
    plda_dir: str | None = None,
) -> tuple[str | None, str | None]:
    """Resolve local WeSpeaker/PLDA asset dirs; missing assets disable hybrid."""
    cleaned = diarization_model.strip() if isinstance(diarization_model, str) else ""
    if not cleaned:
        return None, None

    resolved_model: Path | None = None
    explicit_model = model_dir.strip() if isinstance(model_dir, str) and model_dir.strip() else ""
    if explicit_model:
        resolved_model = Path(explicit_model).expanduser()
    elif os.environ.get(DIARIZATION_MODEL_DIR_ENV, "").strip():
        resolved_model = Path(os.environ[DIARIZATION_MODEL_DIR_ENV].strip()).expanduser()
    elif Path(cleaned).expanduser().is_dir():
        resolved_model = Path(cleaned).expanduser()
    else:
        cache = os.environ.get("MODELSCOPE_CACHE", "").strip()
        if cache:
            root = Path(cache).expanduser()
            for candidate in (
                root / "openhive-diarization" / "wespeaker",
                root / "models" / "openhive-diarization" / "wespeaker",
            ):
                if _has_diarization_model_weights(candidate):
                    resolved_model = candidate
                    break
    if resolved_model is None or not _has_diarization_model_weights(resolved_model):
        return None, None

    resolved_plda: Path | None = None
    explicit_plda = plda_dir.strip() if isinstance(plda_dir, str) and plda_dir.strip() else ""
    if explicit_plda:
        resolved_plda = Path(explicit_plda).expanduser()
    elif os.environ.get(DIARIZATION_PLDA_DIR_ENV, "").strip():
        resolved_plda = Path(os.environ[DIARIZATION_PLDA_DIR_ENV].strip()).expanduser()
    else:
        cache = os.environ.get("MODELSCOPE_CACHE", "").strip()
        candidates = [resolved_model.parent / "plda", resolved_model / "plda"]
        if cache:
            root = Path(cache).expanduser()
            candidates.extend(
                [
                    root / "openhive-diarization" / "plda",
                    root / "models" / "openhive-diarization" / "plda",
                ]
            )
        for candidate in candidates:
            if (candidate / "xvec_transform.npz").is_file() and (candidate / "plda.npz").is_file():
                resolved_plda = candidate
                break
    if resolved_plda is None or not (
        (resolved_plda / "xvec_transform.npz").is_file()
        and (resolved_plda / "plda.npz").is_file()
    ):
        return None, None
    return str(resolved_model), str(resolved_plda)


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

    def extract_details(self, pcm: bytes) -> tuple[list[float] | None, float | None]:
        """Extract the segment embedding plus an optional speaker-stability score.

        Stability = minimum pairwise cosine between the embeddings of
        ``STABILITY_CHUNK_COUNT`` equal chunks, only for segments at least
        ``STABILITY_MIN_SEGMENT_SECONDS`` long whose chunks all contain speech
        energy. Every failure is fail-open: stability becomes None while the
        primary embedding is still returned when available.
        """
        embedding = self.extract(pcm)
        if embedding is None or not pcm:
            return embedding, None
        duration_seconds = len(pcm) / (SAMPLE_RATE * 2)
        if duration_seconds < STABILITY_MIN_SEGMENT_SECONDS:
            return embedding, None
        model = self._ensure_model()
        if model is None:
            return embedding, None
        usable = len(pcm) - (len(pcm) % (2 * STABILITY_CHUNK_COUNT))
        chunk_bytes = (usable // STABILITY_CHUNK_COUNT)
        chunk_bytes -= chunk_bytes % 2
        if chunk_bytes <= 0:
            return embedding, None
        chunks = [
            pcm[offset : offset + chunk_bytes]
            for offset in range(0, chunk_bytes * STABILITY_CHUNK_COUNT, chunk_bytes)
        ]
        if len(chunks) != STABILITY_CHUNK_COUNT:
            return embedding, None
        for chunk in chunks:
            level = _pcm_rms_dbfs(chunk)
            if level is None or level < STABILITY_MIN_CHUNK_RMS_DBFS:
                return embedding, None
        vectors: list[list[float]] = []
        for chunk in chunks:
            try:
                chunk_embedding = extract_speaker_embedding(model, chunk)
            except Exception as exc:
                logger.warning(
                    "two_pass.spk_stability_failed",
                    audio_bytes=len(chunk),
                    error=type(exc).__name__,
                )
                return embedding, None
            if chunk_embedding is None:
                return embedding, None
            norm = math.sqrt(sum(value * value for value in chunk_embedding))
            if norm <= 0 or not math.isfinite(norm):
                return embedding, None
            vectors.append([value / norm for value in chunk_embedding])
        minimum = 1.0
        for left in range(len(vectors)):
            for right in range(left + 1, len(vectors)):
                cosine = sum(a * b for a, b in zip(vectors[left], vectors[right]))
                if math.isfinite(cosine) and cosine < minimum:
                    minimum = cosine
        return embedding, minimum if math.isfinite(minimum) else None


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
        speaker_diarizer: Any | None = None,
    ) -> None:
        super().__init__(model, executor, chunk_size)
        self._offline_model = offline_model
        self._max_offline_samples = int(max_offline_seconds * SAMPLE_RATE)
        self._hotwords = hotwords
        self._speaker_embedder = speaker_embedder
        self._speaker_diarizer = speaker_diarizer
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

    def _offline_result(self, samples: Any) -> dict[str, Any]:
        kwargs: dict[str, Any] = {"input": samples, "batch_size_s": 300}
        # SeACo-Paraformer (the `paraformer-zh` alias) biases decoding toward
        # these terms. Plain Paraformer ignores the key, so this is safe even
        # if the offline model is swapped; an unsupported model that raises
        # is caught by finalize() and falls back to the streaming hypothesis.
        if self._hotwords:
            kwargs["hotword"] = self._hotwords
        result = self._offline_model.generate(**kwargs)
        if not result:
            return {}
        first = result[0]
        return first if isinstance(first, dict) else {}

    def _punctuate(self, text: str) -> str:
        """Apply the ct-punc model manually.

        We deliberately build the offline AutoModel WITHOUT vad_model (an inner
        fsmn-vad split our already-VAD-bounded utterances again and lost
        cross-sentence context); FunASR only wires punc_model inside
        inference_with_vad(), so punctuation must be invoked explicitly here.
        Failure is fail-open: return the raw ASR text unchanged.
        """
        if not text:
            return text
        punc_model = getattr(self._offline_model, "punc_model", None)
        if punc_model is None:
            return text
        inference = getattr(self._offline_model, "inference", None)
        if not callable(inference):
            return text
        try:
            kwargs = dict(getattr(self._offline_model, "punc_kwargs", {}) or {})
            result = inference(text, model=punc_model, kwargs=kwargs)
            if result and isinstance(result[0], dict):
                punctuated = result[0].get("text")
                if isinstance(punctuated, str) and punctuated.strip():
                    return punctuated
        except Exception as exc:
            logger.warning("two_pass.punc_failed", error=type(exc).__name__)
        return text

    def _parse_token_times(self, tokens: list[str], timestamps: Any) -> list[tuple[float, float]] | None:
        if not tokens or not isinstance(timestamps, list) or len(timestamps) != len(tokens):
            return None
        parsed: list[tuple[float, float]] = []
        for stamp in timestamps:
            if not isinstance(stamp, (list, tuple)) or len(stamp) < 2:
                return None
            start, end = stamp[0], stamp[1]
            if (
                isinstance(start, bool)
                or isinstance(end, bool)
                or not isinstance(start, (int, float))
                or not isinstance(end, (int, float))
            ):
                return None
            start_f, end_f = float(start), float(end)
            if not (math.isfinite(start_f) and math.isfinite(end_f)):
                return None
            parsed.append((start_f, end_f))
        return parsed

    def _offline_decode_with_tokens(
        self, pcm: bytes, context_pcm: bytes | None = None
    ) -> tuple[str, list[str], list[tuple[float, float]] | None]:
        """Offline decode returning punctuated text plus raw tokens/times.

        Token times are relative to the current utterance PCM (context prefix
        tokens are stripped by timestamp, mirroring the previous behaviour).
        """
        if context_pcm:
            combined = context_pcm + pcm
            result = self._offline_result(pcm16_bytes_to_float32(combined))
            raw = _extract_text([result])
            timestamps = result.get("timestamp")
            if raw and isinstance(timestamps, list):
                tokens = raw.split(" ")
                if len(tokens) == len(timestamps):
                    context_ms = len(context_pcm) / (SAMPLE_RATE * 2) * 1000.0
                    kept_tokens: list[str] = []
                    kept_times: list[tuple[float, float]] = []
                    usable = True
                    for token, stamp in zip(tokens, timestamps):
                        if not isinstance(stamp, (list, tuple)) or len(stamp) < 1:
                            usable = False
                            break
                        start = stamp[0]
                        if isinstance(start, bool) or not isinstance(start, (int, float)):
                            usable = False
                            break
                        if token and start >= context_ms - CONTEXT_TOKEN_TOLERANCE_MS:
                            end = stamp[1] if len(stamp) >= 2 else start
                            start_f = float(start) - context_ms
                            end_f = float(end) - context_ms if isinstance(end, (int, float)) and not isinstance(end, bool) else start_f
                            kept_tokens.append(token)
                            kept_times.append((max(0.0, start_f), max(0.0, end_f)))
                    if usable and kept_tokens:
                        return self._punctuate(" ".join(kept_tokens)), kept_tokens, kept_times
        result = self._offline_result(pcm16_bytes_to_float32(pcm))
        raw = _extract_text([result])
        text = self._punctuate(raw)
        tokens = raw.split(" ") if raw else []
        token_times = self._parse_token_times(tokens, result.get("timestamp"))
        return text, tokens, token_times

    def _offline_text(self, pcm: bytes) -> str:
        return self._offline_decode_with_tokens(pcm)[0]

    def _offline_text_with_context(self, pcm: bytes, context_pcm: bytes) -> str:
        return self._offline_decode_with_tokens(pcm, context_pcm)[0]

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
        raw_tokens: list[str] = []
        token_times: list[tuple[float, float]] | None = None
        audio_context = diarization.get_audio_context()
        context_pcm = audio_context.snapshot() if audio_context is not None else b""
        if audio_context is not None and pcm:
            audio_context.append(pcm)
        duration_seconds = len(pcm) / (SAMPLE_RATE * 2)
        use_context = bool(
            context_pcm
            and pcm
            and duration_seconds <= CONTEXT_MAX_UTTERANCE_SECONDS
        )
        bounds: tuple[float, float] | None = None
        if session_id and pcm:
            bounds = _resolve_segment_bounds(
                audio_ms=audio_ms,
                pcm=pcm,
                first_ingest_ts=first_ingest_ts,
                last_ingest_ts=last_ingest_ts,
            )
        # Start the offline pass, speaker embedding and sliding-window
        # diarization embeddings in parallel so finalize blocks for max(), not sum.
        offline_future = None
        if pcm and len(pcm) // 2 <= self._max_offline_samples:
            offline_future = loop.run_in_executor(
                self._executor,
                self._offline_decode_with_tokens,
                pcm,
                context_pcm if use_context else None,
            )
        embed_future = None
        if (
            session_id
            and pcm
            and self._speaker_embedder is not None
            and self._speaker_embedder.enabled
        ):
            embed_future = loop.run_in_executor(
                self._executor, self._speaker_embedder.extract_details, pcm
            )
        diarization_future = None
        if (
            session_id
            and pcm
            and bounds is not None
            and self._speaker_diarizer is not None
        ):
            diarization_future = loop.run_in_executor(
                self._executor, self._speaker_diarizer.extract_windows, pcm, float(bounds[0])
            )
        if offline_future is not None:
            try:
                offline_text, raw_tokens, token_times = await offline_future
            except Exception:
                logger.exception("two_pass.offline_failed", audio_bytes=len(pcm))
            else:
                if offline_text.strip():
                    text = offline_text
        text = to_arabic(text)
        if session_id and _has_text_content(text):
            if bounds is None:
                bounds = _resolve_segment_bounds(
                    audio_ms=audio_ms,
                    pcm=pcm,
                    first_ingest_ts=first_ingest_ts,
                    last_ingest_ts=last_ingest_ts,
                )
            start_ms, end_ms = bounds
            embedding = None
            speaker_stability = None
            if embed_future is not None:
                try:
                    embedding, speaker_stability = await embed_future
                except Exception as exc:
                    logger.warning(
                        "two_pass.spk_embedding_failed",
                        audio_bytes=len(pcm),
                        error=type(exc).__name__,
                    )
            windows: list[dict[str, Any]] = []
            if diarization_future is not None:
                try:
                    result = await diarization_future
                    if isinstance(result, list):
                        windows = result
                except Exception as exc:
                    logger.warning(
                        "two_pass.window_embedding_failed",
                        audio_bytes=len(pcm),
                        error=type(exc).__name__,
                    )
            words: list[dict[str, Any]] = []
            if raw_tokens and token_times:
                try:
                    words = build_word_spans(
                        text,
                        raw_tokens,
                        token_times,
                        float(start_ms),
                        float(end_ms),
                        len(pcm) / (SAMPLE_RATE * 2) * 1000.0,
                    )
                except Exception as exc:
                    logger.warning(
                        "two_pass.word_spans_failed",
                        error=type(exc).__name__,
                    )
            try:
                diarization.append_segment(
                    session_id,
                    start_ms=start_ms,
                    end_ms=end_ms,
                    text=text,
                    embedding=embedding,
                    rms_dbfs=_pcm_rms_dbfs(pcm),
                    speaker_stability=speaker_stability,
                    words=words or None,
                )
                if windows:
                    diarization.append_windows(session_id, windows)
            except Exception as exc:
                logger.warning(
                    "two_pass.diarization_append_failed",
                    error=type(exc).__name__,
                )
        elif diarization_future is not None:
            try:
                await diarization_future
            except Exception:
                pass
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
        diarization_model: str | None = None,
        diarization_model_dir: str | None = None,
        diarization_plda_dir: str | None = None,
        diarization_window_ms: float = DIARIZATION_DEFAULT_WINDOW_MS,
        diarization_hop_ms: float = DIARIZATION_DEFAULT_HOP_MS,
        diarization_min_turn_ms: float = DIARIZATION_DEFAULT_MIN_TURN_MS,
        diarization_max_speakers: int | None = None,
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
        self._speaker_diarizer: LazyHybridDiarizer | None = None
        resolved_model_dir, resolved_plda_dir = resolve_diarization_paths(
            diarization_model,
            diarization_model_dir,
            diarization_plda_dir,
        )
        if resolved_model_dir and resolved_plda_dir:
            self._speaker_diarizer = LazyHybridDiarizer(
                model_dir=resolved_model_dir,
                plda_dir=resolved_plda_dir,
                window_ms=diarization_window_ms,
                hop_ms=diarization_hop_ms,
                min_turn_ms=diarization_min_turn_ms,
                max_speakers=diarization_max_speakers,
            )
            diarization.set_speaker_diarizer(self._speaker_diarizer)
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
            speaker_diarizer=self._speaker_diarizer,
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
