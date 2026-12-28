"""T004: two-pass config contract for cam++ embeddings + long sessions.

[FR-013]/[FR-024] `configs/2pass.yaml` must declare `spk_model: cam++` under
the funasr-2pass options and `limits.max_session_seconds: 10800` (>= 2h
acceptance) while preserving every existing option/behavior.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from stt_server.config.settings import load_settings  # noqa: E402

import stt_2pass  # noqa: E402


def test_t004_config_declares_spk_model_and_long_session_limit():
    settings = load_settings(ROOT / "configs" / "2pass.yaml")

    backend = settings.backends["funasr"]
    assert backend.type == "funasr-2pass"
    options = backend.options
    assert options["spk_model"] == "cam++"

    # Existing streaming/offline options must be preserved unchanged.
    assert options["model"] == "paraformer-zh-streaming"
    assert options["pool_workers"] == 4
    assert options["chunk_size"] == [0, 10, 5]
    assert options["offline_model"] == "paraformer-zh"
    assert options["vad_model"] == "fsmn-vad"
    assert options["punc_model"] == "ct-punc"
    assert options["max_offline_seconds"] == 120.0
    # No demo hotwords ship by default; case-specific terms are configured explicitly.
    assert options["hotwords"] == []
    # 默认空词表 ⇒ 后台实际传给 SeACo 的热词串为空（hotword_count=0）。
    assert stt_2pass._normalize_hotwords(options["hotwords"]) == ""
    assert settings.models["paraformer-zh-streaming"] == "funasr"

    # 2h recordings require >= 7200s; contract fixes 3h = 10800s.
    assert settings.limits.max_session_seconds == 10800
    assert settings.limits.max_session_seconds >= 7200
    # Runtime queue must absorb finalize stalls (offline pass + cam++ embedding)
    # without shedding audio at the upstream 64-chunk (2.56s) default.
    assert settings.limits.audio_queue_chunks == 256

    # Existing VAD/endpointing behavior stays at the tuned baseline.
    assert settings.vad.threshold_dbfs == -40.0
    assert settings.endpointing.pre_roll_ms == 300
    assert settings.endpointing.min_silence_ms == 800
    assert settings.endpointing.max_utterance_ms == 30000
    assert settings.stabilizer.min_partials == 2
    assert settings.stabilizer.min_stable_ms == 400.0


def test_t004_config_options_construct_backend_lazily(monkeypatch):
    settings = load_settings(ROOT / "configs" / "2pass.yaml")
    loader_calls: list[str] = []

    def fake_loader(model_name: str):
        loader_calls.append(model_name)
        return object()

    monkeypatch.setattr(stt_2pass, "load_speaker_model", fake_loader)
    backend = stt_2pass.TwoPassBackend(**settings.backends["funasr"].options)

    assert backend._spk_model_name == "cam++"
    embedder = backend._speaker_embedder
    assert embedder.model_name == "cam++"
    assert embedder.enabled is True
    # Constructing the backend must not load cam++ (or any real model).
    assert loader_calls == []
