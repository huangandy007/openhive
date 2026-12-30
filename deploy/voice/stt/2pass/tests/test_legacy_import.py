"""Minimal regression for the migrated two-pass STT launcher (T001).

Pure migration: number normalization, config loading and module import must
keep behaving exactly as the former external `tools/stt-2pass` scripts did.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from stt_server.config.settings import load_settings  # noqa: E402

import stt_2pass  # noqa: E402
import zh_numbers  # noqa: E402


def test_legacy_number_normalization():
    assert zh_numbers.to_arabic("四十七秒") == "47秒"
    assert zh_numbers.to_arabic("二十三分钟") == "23分钟"
    assert zh_numbers.to_arabic("一百二十三") == "123"
    assert zh_numbers.to_arabic("二〇二三年") == "2023年"
    assert zh_numbers.to_arabic("百分之三十") == "30%"
    assert zh_numbers.to_arabic("") == ""
    # Idiomatic uses must stay untouched.
    assert zh_numbers.to_arabic("十分感谢，一起去吧") == "十分感谢，一起去吧"
    # Ordinal/demonstrative 一个 is not a quantity: keep Chinese.
    assert zh_numbers.to_arabic("上一个守北门的") == "上一个守北门的"
    assert zh_numbers.to_arabic("这里便是我下一个落脚点吗？") == "这里便是我下一个落脚点吗？"
    assert zh_numbers.to_arabic("第一个和另一个") == "第一个和另一个"
    assert zh_numbers.to_arabic("每一个") == "每一个"
    # Actual counting 一个 still converts as before.
    assert zh_numbers.to_arabic("一个民房起火") == "1个民房起火"
    # "一点" as an adverbial/quantity is not clock time "1点".
    assert zh_numbers.to_arabic("有一点接触不良") == "有一点接触不良"
    assert zh_numbers.to_arabic("一点水") == "一点水"
    assert zh_numbers.to_arabic("一点钟") == "1点钟"
    assert zh_numbers.to_arabic("一点半") == "1点半"


def test_legacy_config_loads():
    settings = load_settings(ROOT / "configs" / "2pass.yaml")
    backend = settings.backends["funasr"]
    assert backend.type == "funasr-2pass"
    options = backend.options
    assert options["model"] == "paraformer-zh-streaming"
    assert options["chunk_size"] == [0, 10, 5]
    assert options["offline_model"] == "paraformer-zh"
    assert options["vad_model"] is None
    assert options["punc_model"] == "ct-punc"
    assert options["max_offline_seconds"] == 120.0
    assert options["hotwords"] == []
    assert settings.models["paraformer-zh-streaming"] == "funasr"


def test_legacy_module_import():
    assert stt_2pass.TwoPassBackend.name == "funasr-2pass"
    assert stt_2pass.SAMPLE_RATE == 16_000
    assert stt_2pass._normalize_hotwords(["欧文分校", " 格洛丽亚 "]) == "欧文分校 格洛丽亚"
    assert stt_2pass._normalize_hotwords(None) == ""
    assert callable(stt_2pass.main)
