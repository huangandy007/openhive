"""Minimal WeSpeaker ResNet34 embedding model loader for the 2pass layer.

Adapted from the WeSpeaker reference implementation and pyannote.audio's
``WeSpeakerResNet34`` wrapper (Apache-2.0 / MIT; see LICENSE.WeSpeaker in
pyannote-audio), avoiding a runtime dependency on pyannote.audio.

Model weights: ``pyannote/wespeaker-voxceleb-resnet34-LM`` (CC-BY-4.0).
Checkpoint is loaded lazily; callers treat failures as fail-open.
"""

from __future__ import annotations

import functools
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F
import torchaudio.compliance.kaldi as kaldi

SAMPLE_RATE = 16_000


class BasicBlock(nn.Module):
    expansion = 1

    def __init__(self, in_planes: int, planes: int, stride: int = 1) -> None:
        super().__init__()
        self.stride = stride
        self.conv1 = nn.Conv2d(in_planes, planes, kernel_size=3, stride=stride, padding=1, bias=False)
        self.bn1 = nn.BatchNorm2d(planes)
        self.conv2 = nn.Conv2d(planes, planes, kernel_size=3, stride=1, padding=1, bias=False)
        self.bn2 = nn.BatchNorm2d(planes)
        self.shortcut = nn.Sequential()
        if stride != 1 or in_planes != self.expansion * planes:
            self.shortcut = nn.Sequential(
                nn.Conv2d(in_planes, self.expansion * planes, kernel_size=1, stride=stride, bias=False),
                nn.BatchNorm2d(self.expansion * planes),
            )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = F.relu(self.bn1(self.conv1(x)))
        out = self.bn2(self.conv2(out))
        out += self.shortcut(x)
        return F.relu(out)


class ResNet(nn.Module):
    def __init__(
        self,
        block: type[BasicBlock],
        num_blocks: list[int],
        m_channels: int = 32,
        feat_dim: int = 80,
        embed_dim: int = 256,
    ) -> None:
        super().__init__()
        self.in_planes = m_channels
        self.conv1 = nn.Conv2d(1, m_channels, kernel_size=3, stride=1, padding=1, bias=False)
        self.bn1 = nn.BatchNorm2d(m_channels)
        self.layer1 = self._make_layer(block, m_channels, num_blocks[0], stride=1)
        self.layer2 = self._make_layer(block, m_channels * 2, num_blocks[1], stride=2)
        self.layer3 = self._make_layer(block, m_channels * 4, num_blocks[2], stride=2)
        self.layer4 = self._make_layer(block, m_channels * 8, num_blocks[3], stride=2)
        stats_dim = int(feat_dim / 8) * m_channels * 8
        self.seg_1 = nn.Linear(stats_dim * 2, embed_dim)

    def _make_layer(self, block: type[BasicBlock], planes: int, num_blocks: int, stride: int) -> nn.Sequential:
        strides = [stride] + [1] * (num_blocks - 1)
        layers: list[nn.Module] = []
        for current_stride in strides:
            layers.append(block(self.in_planes, planes, current_stride))
            self.in_planes = planes * block.expansion
        return nn.Sequential(*layers)

    def forward(self, fbank: torch.Tensor) -> torch.Tensor:
        # fbank: (batch, frames, features)
        out = fbank.permute(0, 2, 1).unsqueeze(1)
        out = F.relu(self.bn1(self.conv1(out)))
        out = self.layer1(out)
        out = self.layer2(out)
        out = self.layer3(out)
        out = self.layer4(out)
        # TSTP pooling: flatten (dimension, channel), temporal mean + unbiased std
        batch, channels, freq, frames = out.shape
        features = out.reshape(batch, channels * freq, frames)
        mean = features.mean(dim=-1, keepdim=True)
        std = features.std(dim=-1, correction=1, keepdim=True)
        stats = torch.cat([mean, std], dim=1).squeeze(-1)
        return self.seg_1(stats)


class WeSpeakerResNet34(nn.Module):
    def __init__(
        self,
        sample_rate: int = SAMPLE_RATE,
        num_mel_bins: int = 80,
        frame_length: float = 25.0,
        frame_shift: float = 10.0,
        dither: float = 0.0,
        window_type: str = "hamming",
        use_energy: bool = False,
    ) -> None:
        super().__init__()
        self._fbank = functools.partial(
            kaldi.fbank,
            num_mel_bins=num_mel_bins,
            frame_length=frame_length,
            round_to_power_of_two=True,
            frame_shift=frame_shift,
            snip_edges=True,
            dither=dither,
            sample_frequency=sample_rate,
            window_type=window_type,
            use_energy=use_energy,
        )
        self.resnet = ResNet(BasicBlock, [3, 4, 6, 3], feat_dim=num_mel_bins, embed_dim=256)

    def _fbank_features(self, waveforms: torch.Tensor) -> torch.Tensor:
        scaled = waveforms * (1 << 15)
        features = torch.vmap(self._fbank)(scaled)
        return features - torch.mean(features, dim=1, keepdim=True)

    def forward(self, waveforms: torch.Tensor) -> torch.Tensor:
        if waveforms.dim() != 3:
            raise ValueError(f"expected (batch, channel, samples) waveforms, got {tuple(waveforms.shape)}")
        fbank = self._fbank_features(waveforms)
        return self.resnet(fbank)


def _resolve_checkpoint(model_dir: Path) -> Path:
    candidates = [
        model_dir / "pytorch_model.bin",
        model_dir / "state_dict.pt",
        model_dir / "model.bin",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    if model_dir.is_file():
        return model_dir
    raise FileNotFoundError(f"wespeaker checkpoint not found under {model_dir}")


def load_wespeaker_model(model_dir: str | Path) -> WeSpeakerResNet34:
    """Load the WeSpeaker ResNet34 model from a local directory/checkpoint."""
    path = Path(model_dir).expanduser()
    checkpoint = _resolve_checkpoint(path)
    payload: Any = torch.load(checkpoint, map_location="cpu", weights_only=False)
    state = payload
    if isinstance(payload, dict):
        for key in ("state_dict", "model_state_dict", "model"):
            if isinstance(payload.get(key), dict):
                state = payload[key]
                break
    model = WeSpeakerResNet34()
    # Keys in the pyannote checkpoint are prefixed with ``resnet.``.
    if isinstance(state, dict):
        state = {str(k): v for k, v in state.items() if isinstance(k, str)}
        if state and not any(k.startswith("resnet.") for k in state):
            state = {f"resnet.{k}": v for k, v in state.items()}
    model.load_state_dict(state, strict=True)
    model.eval()
    return model
