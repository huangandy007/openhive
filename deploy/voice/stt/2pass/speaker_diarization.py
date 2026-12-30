"""Hybrid speaker diarization for the 2pass STT layer.

Borrows pyannote-audio's model-free clustering core (PLDA transform + VBx)
and WeSpeaker embedding model, but uses our own VAD-bounded sliding windows
instead of pyannote's speaker segmentation model (which merged short turns on
our real Chinese recordings). Everything here is fail-open: callers can drop
back to the legacy per-segment cam++ embeddings.

License/dependency notes:
- PLDA transform / VBx math adapted from pyannote.audio (MIT / Apache-2.0).
- WeSpeaker ResNet34 weights (CC-BY-4.0) are loaded lazily by
  ``wespeaker_model.py``; tests inject fakes and never touch torch.
"""

from __future__ import annotations

import array
import math
import threading
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

import numpy as np

SAMPLE_RATE = 16_000
DEFAULT_WINDOW_MS = 1500.0
DEFAULT_HOP_MS = 500.0
DEFAULT_RECONSTRUCT_HOP_MS = 250.0
DEFAULT_MIN_RMS_DBFS = -40.0
DEFAULT_SWITCH_PENALTY = 0.5
DEFAULT_MIN_TURN_MS = 600.0
DEFAULT_VBX_FA = 0.07
DEFAULT_VBX_FB = 0.8
DEFAULT_VBX_THRESHOLD = 0.6
DEFAULT_VBX_MAX_ITERS = 20
DEFAULT_VBX_ELBO_TOLERANCE = 0.05
MIN_WINDOW_MS = 30.0
DEFAULT_BOUNDARY_SNAP_MS = 800.0
DEFAULT_BOUNDARY_SNAP_TOKENS = 3
DEFAULT_WINDOW_MIN_WORD_OVERLAP_MS = 200.0
STANDALONE_INTERJECTIONS = frozenset("嗯呃额哦噢喔唉哎诶啊呀")

__all__ = [
    "DEFAULT_WINDOW_MS",
    "DEFAULT_HOP_MS",
    "WindowSlice",
    "SpeakerTurn",
    "build_window_slices",
    "build_word_spans",
    "filter_windows_by_word_overlap",
    "reconstruct_speaker_turns",
    "PldaVbxClusterer",
    "WeSpeakerWindowEmbedder",
    "DiarizationEngine",
    "LazyHybridDiarizer",
    "split_segments_by_turns",
]


def _pcm_rms_dbfs(pcm: bytes) -> float | None:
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


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


@dataclass(frozen=True)
class WindowSlice:
    start_ms: float
    end_ms: float
    pcm: bytes


@dataclass(frozen=True)
class SpeakerTurn:
    start_ms: float
    end_ms: float
    speaker_index: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "startMs": float(self.start_ms),
            "endMs": float(self.end_ms),
            "speakerIndex": int(self.speaker_index),
        }


def build_window_slices(
    pcm: bytes,
    *,
    window_ms: float = DEFAULT_WINDOW_MS,
    hop_ms: float = DEFAULT_HOP_MS,
    min_rms_dbfs: float = DEFAULT_MIN_RMS_DBFS,
) -> list[WindowSlice]:
    """Slice PCM16 mono 16k bytes into speech windows relative to PCM start.

    Short segments (< window_ms) yield one window covering the whole segment;
    long segments slide by hop_ms and include a tail window so the end is
    always covered. Quiet windows are dropped (fail-open when all are quiet).
    """
    if not pcm or len(pcm) < 2 or window_ms <= 0 or hop_ms <= 0:
        return []
    usable = len(pcm) - (len(pcm) % 2)
    pcm = pcm[:usable]
    bytes_per_ms = SAMPLE_RATE * 2 / 1000.0
    total_ms = len(pcm) / bytes_per_ms
    if total_ms < MIN_WINDOW_MS:
        return []

    if total_ms <= window_ms:
        candidates = [(0.0, total_ms)]
    else:
        starts: list[float] = []
        start = 0.0
        while start + window_ms <= total_ms + 1e-6:
            starts.append(start)
            start += hop_ms
        if not starts:
            starts = [0.0]
        if starts[-1] + window_ms < total_ms - 1e-3:
            tail = total_ms - window_ms
            if tail > starts[-1] + 1e-3:
                starts.append(tail)
        candidates = [(s, min(total_ms, s + window_ms)) for s in starts]

    slices: list[WindowSlice] = []
    seen: set[tuple[int, int]] = set()
    for a, b in candidates:
        a = max(0.0, a)
        b = min(total_ms, b)
        if b <= a:
            continue
        byte_a = int(round(a * bytes_per_ms))
        byte_b = int(round(b * bytes_per_ms))
        byte_a -= byte_a % 2
        byte_b -= byte_b % 2
        if byte_b <= byte_a:
            continue
        key = (byte_a, byte_b)
        if key in seen:
            continue
        seen.add(key)
        chunk = pcm[byte_a:byte_b]
        level = _pcm_rms_dbfs(chunk)
        if level is None or (math.isfinite(level) and level < min_rms_dbfs):
            continue
        slices.append(WindowSlice(start_ms=float(a), end_ms=float(b), pcm=chunk))
    return slices


def _is_content_char(ch: str) -> bool:
    if ch.isspace():
        return False
    category = unicodedata.category(ch)
    if category.startswith("P") or category.startswith("S"):
        return False
    return True


def build_word_spans(
    final_text: str,
    tokens: Sequence[str],
    token_times: Sequence[tuple[float, float]] | Sequence[Sequence[float]] | None,
    segment_start_ms: float,
    segment_end_ms: float,
    pcm_duration_ms: float,
) -> list[dict[str, Any]]:
    """Map raw ASR tokens + relative times onto final_text character spans.

    ``charStart``/``charEnd`` are half-open offsets in ``final_text`` (including
    any punctuation gaps), and ``startMs``/``endMs`` are absolute session times.
    Returns [] when timestamps are missing/malformed (callers fall back to
    time-overlap assignment).
    """
    if not isinstance(final_text, str) or not final_text:
        return []
    if not tokens or not token_times or len(tokens) != len(token_times):
        return []
    if not (_finite(segment_start_ms) and _finite(segment_end_ms) and segment_end_ms >= segment_start_ms):
        return []

    cleaned_tokens: list[str] = []
    cleaned_chars: list[tuple[str, int]] = []
    times: list[tuple[float, float]] = []
    for idx, (token, stamp) in enumerate(zip(tokens, token_times)):
        if not isinstance(token, str):
            return []
        try:
            t0, t1 = float(stamp[0]), float(stamp[1])
        except (TypeError, ValueError, IndexError):
            return []
        if not (math.isfinite(t0) and math.isfinite(t1)):
            return []
        if t1 < t0:
            t0, t1 = t1, t0
        content = [ch for ch in token if _is_content_char(ch)]
        if not content:
            continue
        cleaned_tokens.append("".join(content))
        for ch in content:
            cleaned_chars.append((ch, idx))
        times.append((t0, t1))
    if not cleaned_chars:
        return []

    content_positions = [i for i, ch in enumerate(final_text) if _is_content_char(ch)]
    if not content_positions:
        return []

    token_char_ranges: list[tuple[int, int]] = []
    raw_len = len(cleaned_chars)
    content_len = len(content_positions)
    if raw_len == content_len:
        offset = 0
        for token in cleaned_tokens:
            count = len(token)
            first = content_positions[offset]
            last = content_positions[offset + count - 1]
            token_char_ranges.append((first, last + 1))
            offset += count
    else:
        # Number normalization/punctuation differences: distribute content
        # positions proportionally by token character counts.
        consumed = 0
        for token in cleaned_tokens:
            count = len(token)
            start_rank = consumed
            end_rank = consumed + count
            start_c = int(round(start_rank * content_len / raw_len))
            end_c = int(round(end_rank * content_len / raw_len))
            start_c = max(0, min(content_len - 1, start_c))
            end_c = max(start_c + 1, min(content_len, end_c))
            first = content_positions[start_c]
            last = content_positions[end_c - 1]
            token_char_ranges.append((first, last + 1))
            consumed = end_rank

    ratio = 1.0
    if _finite(pcm_duration_ms) and pcm_duration_ms > 0:
        ratio = (segment_end_ms - segment_start_ms) / pcm_duration_ms
        if not (math.isfinite(ratio) and ratio > 0):
            ratio = 1.0

    words: list[dict[str, Any]] = []
    last_char = -1
    for (char_start, char_end), (t0, t1) in zip(token_char_ranges, times):
        char_start = max(last_char, int(char_start))
        char_end = max(char_start + 1, int(char_end))
        last_char = char_start
        abs_start = segment_start_ms + t0 * ratio
        abs_end = segment_start_ms + t1 * ratio
        abs_start = max(segment_start_ms, min(segment_end_ms, abs_start))
        abs_end = max(abs_start, min(segment_end_ms, abs_end))
        words.append(
            {
                "charStart": char_start,
                "charEnd": char_end,
                "startMs": float(abs_start),
                "endMs": float(abs_end),
            }
        )
    return words


def _viterbi_decode(scores: np.ndarray, switch_penalty: float) -> np.ndarray:
    n, speakers = scores.shape
    dp = np.full((n, speakers), -1e12, dtype=np.float64)
    back = np.zeros((n, speakers), dtype=int)
    dp[0] = scores[0]
    for i in range(1, n):
        for j in range(speakers):
            trans = dp[i - 1] - np.where(np.arange(speakers) == j, 0.0, switch_penalty)
            k = int(np.argmax(trans))
            back[i, j] = k
            dp[i, j] = trans[k] + scores[i, j]
    seq = np.zeros(n, dtype=int)
    seq[-1] = int(np.argmax(dp[-1]))
    for i in range(n - 2, -1, -1):
        seq[i] = back[i + 1, seq[i + 1]]
    return seq


def reconstruct_speaker_turns(
    window_starts_ms: Sequence[float],
    window_ends_ms: Sequence[float],
    gammas: np.ndarray,
    total_ms: float,
    *,
    window_ms: float | None = None,
    hop_ms: float = DEFAULT_RECONSTRUCT_HOP_MS,
    switch_penalty: float = DEFAULT_SWITCH_PENALTY,
    min_turn_ms: float = DEFAULT_MIN_TURN_MS,
) -> list[SpeakerTurn]:
    """Turn window responsibilities into contiguous, smoothed speaker turns."""
    if len(window_starts_ms) == 0 or not _finite(total_ms) or total_ms <= 0:
        return []
    g = np.asarray(gammas, dtype=np.float64)
    if g.ndim != 2 or g.shape[0] != len(window_starts_ms) or g.shape[1] == 0:
        return []
    if len(window_ends_ms) != len(window_starts_ms):
        if window_ms is None:
            return []
        window_ends_ms = [s + window_ms for s in window_starts_ms]
    if g.shape[1] == 1:
        return [SpeakerTurn(start_ms=0.0, end_ms=float(total_ms), speaker_index=0)]

    if hop_ms <= 0:
        hop_ms = DEFAULT_RECONSTRUCT_HOP_MS
    frames = np.arange(0.0, float(total_ms), float(hop_ms))
    if len(frames) == 0:
        return []
    speakers = g.shape[1]
    acc = np.zeros((len(frames), speakers), dtype=np.float64)
    wsum = np.zeros((len(frames), 1), dtype=np.float64)
    for start, end, row in zip(window_starts_ms, window_ends_ms, g):
        if not (_finite(start) and _finite(end)) or end <= start:
            continue
        mask = (frames >= start - 1e-6) & (frames < end - 1e-6)
        if not mask.any():
            continue
        center = (start + end) / 2.0
        half = max((end - start) / 2.0, 1e-6)
        weight = np.maximum(0.0, 1.0 - np.abs((frames[mask] - center) / half) * 0.5)[:, None]
        row = np.where(np.isfinite(row), row, 0.0)
        total = row.sum()
        if total <= 0:
            row = np.full(speakers, 1.0 / speakers)
        else:
            row = row / total
        acc[mask] += row[None, :] * weight
        wsum[mask] += weight
    probs = np.where(wsum > 0, acc / np.maximum(wsum, 1e-9), 1.0 / speakers)
    probs = np.maximum(probs, 1e-9)
    probs = probs / probs.sum(axis=1, keepdims=True)
    seq = _viterbi_decode(np.log(probs), switch_penalty)

    runs: list[list[float | int]] = []
    current = int(seq[0])
    start_t = 0.0
    for i in range(1, len(seq) + 1):
        if i == len(seq) or int(seq[i]) != current:
            end_t = float(total_ms) if i == len(seq) else float(frames[i])
            runs.append([current, start_t, end_t])
            if i < len(seq):
                current = int(seq[i])
                start_t = float(frames[i])

    changed = True
    while changed and len(runs) > 1:
        changed = False
        for i, run in enumerate(runs):
            duration = float(run[2]) - float(run[1])
            if duration >= min_turn_ms:
                continue
            left = runs[i - 1] if i > 0 else None
            right = runs[i + 1] if i + 1 < len(runs) else None
            if left is not None and right is not None:
                left_dur = float(left[2]) - float(left[1])
                right_dur = float(right[2]) - float(right[1])
                if left_dur >= right_dur:
                    left[2] = run[2]
                else:
                    right[1] = run[1]
            elif left is not None:
                left[2] = run[2]
            elif right is not None:
                right[1] = run[1]
            runs.pop(i)
            changed = True
            break
        merged: list[list[float | int]] = []
        for run in runs:
            if merged and merged[-1][0] == run[0]:
                merged[-1][2] = run[2]
            else:
                merged.append(run)
        runs = merged

    return [SpeakerTurn(start_ms=float(a), end_ms=float(b), speaker_index=int(s)) for s, a, b in runs]


def _l2_norm_rows(values: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(values, axis=-1, keepdims=True)
    norms = np.where(norms == 0, 1.0, norms)
    return values / norms


def _logsumexp(values: np.ndarray, axis: int = -1, keepdims: bool = False) -> np.ndarray:
    m = np.max(values, axis=axis, keepdims=True)
    out = m + np.log(np.sum(np.exp(values - m), axis=axis, keepdims=True))
    if keepdims:
        return out
    return np.squeeze(out, axis=axis)


def _softmax(values: np.ndarray, axis: int = 1) -> np.ndarray:
    m = np.max(values, axis=axis, keepdims=True)
    e = np.exp(values - m)
    return e / np.sum(e, axis=axis, keepdims=True)


def _choose_vbx_candidate(
    candidates: Sequence[tuple[float, int, np.ndarray, np.ndarray]],
    tolerance: float = DEFAULT_VBX_ELBO_TOLERANCE,
) -> tuple[float, int, np.ndarray, np.ndarray] | None:
    """Pick a VBx speaker-count candidate by per-frame ELBO.

    Candidates are ``(score, active_cluster_count, gamma, priors)``. Candidates
    whose score is within ``tolerance`` of the best are treated as effectively
    tied; prefer the largest active cluster count so a sparse real speaker is
    not dropped by a tiny ELBO difference, while clear single-speaker margins
    keep k=1.
    """
    if not candidates:
        return None
    best_score = max(item[0] for item in candidates)
    near = [item for item in candidates if item[0] >= best_score - tolerance]
    return max(near, key=lambda item: (item[1], item[0]))


def _vbx_em(
    X: np.ndarray,
    Phi: np.ndarray,
    *,
    Fa: float,
    Fb: float,
    gamma: np.ndarray,
    max_iters: int = DEFAULT_VBX_MAX_ITERS,
    epsilon: float = 1e-4,
) -> tuple[np.ndarray, np.ndarray, float]:
    """VBx EM loop (adapted from pyannote.audio utils/vbx.py, Apache-2.0).

    Returns ``(gamma, priors, elbo)`` where ``elbo`` is the final per-frame ELBO
    used for automatic speaker-count model selection.
    """
    dim = X.shape[1]
    pi = np.sum(gamma, axis=0)
    pi = pi / pi.sum()
    G = -0.5 * (np.sum(X**2, axis=1, keepdims=True) + dim * np.log(2 * np.pi))
    V = np.sqrt(Phi)
    rho = X * V
    li: list[float] = []
    for iteration in range(max_iters):
        invL = 1.0 / (1 + Fa / Fb * gamma.sum(axis=0, keepdims=True).T * Phi)
        alpha = Fa / Fb * invL * gamma.T.dot(rho)
        log_p_ = Fa * (rho.dot(alpha.T) - 0.5 * (invL + alpha**2).dot(Phi) + G)
        lpi = np.log(pi + 1e-8)
        log_p_x = _logsumexp(log_p_ + lpi, axis=-1)
        log_px = np.sum(log_p_x)
        gamma = np.exp(log_p_ + lpi - log_p_x[:, None])
        pi = np.sum(gamma, axis=0)
        pi = pi / pi.sum()
        elbo = log_px + Fb * 0.5 * np.sum(np.log(invL) - invL - alpha**2 + 1)
        li.append(float(elbo))
        if iteration > 0 and li[-1] - li[-2] < epsilon:
            break
    return gamma, pi, (li[-1] if li else float("-inf"))


class PldaVbxClusterer:
    """PLDA transform + VBx clustering (numpy only, no pyannote runtime)."""

    def __init__(
        self,
        mean1: np.ndarray,
        mean2: np.ndarray,
        lda: np.ndarray,
        plda_mu: np.ndarray,
        plda_tr: np.ndarray,
        plda_psi: np.ndarray,
    ) -> None:
        self._mean1 = np.asarray(mean1, dtype=np.float64)
        self._mean2 = np.asarray(mean2, dtype=np.float64)
        self._lda = np.asarray(lda, dtype=np.float64)
        self._plda_mu = np.asarray(plda_mu, dtype=np.float64)
        tr = np.asarray(plda_tr, dtype=np.float64)
        psi = np.asarray(plda_psi, dtype=np.float64)
        W = np.linalg.inv(tr.T.dot(tr))
        B = np.linalg.inv((tr.T / psi).dot(tr))
        try:
            from scipy.linalg import eigh as _generalized_eigh

            eigenvalues, eigenvectors = _generalized_eigh(B, W)
        except Exception:
            eigenvalues, eigenvectors = np.linalg.eig(np.linalg.solve(W, B))
            eigenvalues = np.real(eigenvalues)
            eigenvectors = np.real(eigenvectors)
        self._plda_tr = np.asarray(eigenvectors).T[::-1]
        self.phi = np.asarray(eigenvalues, dtype=np.float64)[::-1]
        self._lda_dim = int(self._lda.shape[1])

    @classmethod
    def from_files(cls, xvec_transform_path: str | Path, plda_path: str | Path) -> "PldaVbxClusterer":
        x = np.load(xvec_transform_path, allow_pickle=False)
        p = np.load(plda_path, allow_pickle=False)
        return cls(x["mean1"], x["mean2"], x["lda"], p["mu"], p["tr"], p["psi"])

    def transform(self, embeddings: np.ndarray | Sequence[Sequence[float]]) -> np.ndarray:
        arr = np.asarray(embeddings, dtype=np.float64)
        if arr.ndim != 2 or arr.shape[0] == 0:
            return np.zeros((0, self._lda_dim), dtype=np.float64)
        centered = _l2_norm_rows(arr - self._mean1[None, :])
        projected = self._lda.T.dot(math.sqrt(float(self._lda.shape[0])) * centered.T).T - self._mean2
        transformed = math.sqrt(float(self._lda_dim)) * _l2_norm_rows(projected)
        return (transformed - self._plda_mu).dot(self._plda_tr.T)[:, : self._lda_dim]

    def _fixed_speaker_gamma(self, unit: np.ndarray, num_speakers: int) -> tuple[np.ndarray, np.ndarray]:
        """Deterministic KMeans initialization for candidate speaker counts."""
        n = unit.shape[0]
        k = max(1, min(int(num_speakers), n))
        if k == 1:
            return np.ones((n, 1), dtype=np.float64), np.ones((1,), dtype=np.float64)
        if k >= n:
            return np.eye(n, dtype=np.float64), np.full(n, 1.0 / n, dtype=np.float64)
        labels: np.ndarray | None = None
        try:
            from sklearn.cluster import KMeans

            labels = KMeans(n_clusters=k, n_init=10, random_state=42).fit_predict(unit)
        except Exception:
            labels = None
        if labels is None:
            # Deterministic farthest-point seed + Lloyd iterations.
            centroids = [unit[0]]
            for _ in range(1, k):
                sims = np.max(unit @ np.stack(centroids, axis=1), axis=1)
                centroids.append(unit[int(np.argmin(sims))])
            cent = np.stack(centroids, axis=0)
            for _ in range(20):
                assign = np.argmax(unit @ cent.T, axis=1)
                new_cent = []
                for cluster in range(k):
                    members = unit[assign == cluster]
                    if len(members) == 0:
                        new_cent.append(cent[cluster])
                    else:
                        vec = members.mean(axis=0)
                        norm = np.linalg.norm(vec)
                        new_cent.append(vec / norm if norm > 0 else cent[cluster])
                cent = np.stack(new_cent, axis=0)
                if np.array_equal(assign, np.argmax(unit @ cent.T, axis=1)):
                    labels = assign
                    break
            if labels is None:
                labels = np.argmax(unit @ cent.T, axis=1)
        labels = np.asarray(labels, dtype=int)
        used = sorted(set(int(v) for v in labels.tolist()))
        gamma = np.zeros((n, len(used)), dtype=np.float64)
        for col, label in enumerate(used):
            gamma[labels == label, col] = 1.0
        priors = gamma.mean(axis=0)
        priors = priors / max(float(priors.sum()), 1e-12)
        return gamma, priors

    def cluster(
        self,
        embeddings: np.ndarray | Sequence[Sequence[float]],
        *,
        num_speakers: int | None = None,
        fa: float = DEFAULT_VBX_FA,
        fb: float = DEFAULT_VBX_FB,
        threshold: float = DEFAULT_VBX_THRESHOLD,
        max_speakers: int | None = None,
        max_iters: int = DEFAULT_VBX_MAX_ITERS,
    ) -> tuple[np.ndarray, np.ndarray]:
        arr = np.asarray(embeddings, dtype=np.float64)
        if arr.ndim != 2 or arr.shape[0] == 0:
            return np.zeros((0, 0), dtype=np.float64), np.zeros((0,), dtype=np.float64)
        if arr.shape[0] == 1:
            return np.ones((1, 1), dtype=np.float64), np.ones((1,), dtype=np.float64)
        if not np.isfinite(arr).all():
            arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)

        # Session-level mean subtraction removes the shared recording/BGM
        # component before PLDA/VBx. Without it a strong background track makes
        # all window embeddings nearly collinear, AHC initializes one cluster
        # and VBx cannot split it back into the real speakers; tested with
        # clean, common-component and single-speaker eval recordings.
        arr = arr - arr.mean(axis=0, keepdims=True)
        unit = _l2_norm_rows(arr)
        fea = self.transform(arr)
        cap_values = [
            int(value)
            for value in (num_speakers, max_speakers)
            if value is not None and int(value) > 0
        ]
        cap = min(cap_values) if cap_values else None

        def keep_active(gamma: np.ndarray, priors: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            hard = np.argmax(gamma, axis=1)
            support = np.bincount(hard, minlength=gamma.shape[1]) > 0
            active_cols = (priors > 1e-7) & support
            return gamma[:, active_cols], priors[active_cols]

        def normalize(gamma: np.ndarray, priors: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            row_sum = gamma.sum(axis=1, keepdims=True)
            bad = row_sum[:, 0] <= 0
            if bad.any():
                gamma[bad] = 1.0 / gamma.shape[1]
                row_sum = gamma.sum(axis=1, keepdims=True)
            gamma = gamma / np.maximum(row_sum, 1e-12)
            priors = priors / max(float(priors.sum()), 1e-12)
            return gamma.astype(np.float64), priors.astype(np.float64)

        if cap is None:
            try:
                from scipy.cluster.hierarchy import fcluster, linkage

                linkage_matrix = linkage(unit, method="centroid", metric="euclidean")
                ahc = fcluster(linkage_matrix, threshold, criterion="distance") - 1
                _, ahc = np.unique(ahc, return_inverse=True)
            except Exception:
                ahc = np.zeros(arr.shape[0], dtype=int)
            n_clusters = int(ahc.max()) + 1 if len(ahc) else 1
            qinit = np.zeros((arr.shape[0], max(1, n_clusters)), dtype=np.float64)
            qinit[range(arr.shape[0]), ahc.astype(int)] = 1.0
            qinit = _softmax(qinit * 7.0, axis=1) if n_clusters > 1 else qinit
            gamma, pi, _ = _vbx_em(fea, self.phi, Fa=fa, Fb=fb, gamma=qinit, max_iters=max_iters)
            gamma, priors = keep_active(gamma, pi)
            if gamma.shape[1] == 0:
                return np.ones((arr.shape[0], 1), dtype=np.float64), np.ones((1,), dtype=np.float64)
            return normalize(gamma, priors)

        # Preset/max speakers is an upper bound. Pick the number of speakers in
        # 1..cap by VBx per-frame ELBO with a deterministic KMeans initialization
        # per k; among candidates within DEFAULT_VBX_ELBO_TOLERANCE prefer the
        # largest active cluster count (e.g. a sparse third speaker can score
        # a hair below two clusters but is within tolerance). This avoids both
        # forced-KMeans single-speaker splitting and AHC collapsing on BGM.
        candidates: list[tuple[float, int, np.ndarray, np.ndarray]] = []
        max_k = max(1, min(cap, arr.shape[0]))
        n = arr.shape[0]
        for k in range(1, max_k + 1):
            init_gamma, _ = self._fixed_speaker_gamma(unit, k)
            qinit = _softmax(init_gamma * 7.0, axis=1) if k > 1 else init_gamma
            gamma_k, pi_k, elbo_k = _vbx_em(
                fea, self.phi, Fa=fa, Fb=fb, gamma=qinit, max_iters=max_iters
            )
            gamma_k, priors_k = keep_active(gamma_k, pi_k)
            if gamma_k.shape[1] == 0:
                continue
            candidates.append((elbo_k / n, int(gamma_k.shape[1]), gamma_k, priors_k))
        if not candidates:
            return np.ones((n, 1), dtype=np.float64), np.ones((1,), dtype=np.float64)
        chosen = _choose_vbx_candidate(candidates, DEFAULT_VBX_ELBO_TOLERANCE)
        assert chosen is not None
        _, _, gamma, priors = chosen
        return normalize(gamma.copy(), priors.copy())


class WeSpeakerWindowEmbedder:
    """Lazy WeSpeaker embedding extractor for window PCM slices.

    Model file loading lives in ``wespeaker_model.py`` so this module stays
    importable without torch/pyannote in lightweight tests.
    """

    def __init__(self, model_dir: str | Path, *, batch_size: int = 16) -> None:
        self._model_dir = str(model_dir)
        self._batch_size = max(1, int(batch_size))
        self._model: Any = None
        self._load_attempted = False
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return bool(self._model_dir)

    def _ensure_model(self) -> Any:
        if self._model is not None:
            return self._model
        with self._lock:
            if self._load_attempted:
                return self._model
            self._load_attempted = True
            try:
                from wespeaker_model import load_wespeaker_model

                self._model = load_wespeaker_model(self._model_dir)
            except Exception:
                self._model = None
            return self._model

    def extract(self, slices: Sequence[bytes]) -> list[list[float]]:
        if not slices:
            return []
        model = self._ensure_model()
        if model is None:
            raise RuntimeError("wespeaker model unavailable")
        import torch

        results: list[list[float]] = []
        # Group equal-length PCM slices to batch without padding artifacts.
        groups: dict[int, list[int]] = {}
        for idx, chunk in enumerate(slices):
            groups.setdefault(len(chunk), []).append(idx)
        ordered: list[list[float] | None] = [None] * len(slices)
        with torch.no_grad():
            for length, indices in groups.items():
                for start in range(0, len(indices), self._batch_size):
                    batch_indices = indices[start : start + self._batch_size]
                    arrays = []
                    for idx in batch_indices:
                        raw = np.frombuffer(slices[idx], dtype=np.int16).astype(np.float32) / 32768.0
                        arrays.append(raw)
                    tensor = torch.from_numpy(np.stack(arrays)).unsqueeze(1)
                    embeddings = model(tensor).detach().cpu().numpy()
                    for idx, embedding in zip(batch_indices, embeddings):
                        values = [float(v) for v in np.asarray(embedding).reshape(-1)]
                        if all(math.isfinite(v) for v in values):
                            ordered[idx] = values
        for item in ordered:
            if item is None:
                raise RuntimeError("wespeaker produced no embedding")
            results.append(item)
        return results


class DiarizationEngine:
    """Per-session hybrid diarization engine (window extraction + VBx turns)."""

    def __init__(
        self,
        *,
        embedder: Any,
        clusterer: Any,
        window_ms: float = DEFAULT_WINDOW_MS,
        hop_ms: float = DEFAULT_HOP_MS,
        min_rms_dbfs: float = DEFAULT_MIN_RMS_DBFS,
        switch_penalty: float = DEFAULT_SWITCH_PENALTY,
        reconstruct_hop_ms: float = DEFAULT_RECONSTRUCT_HOP_MS,
        min_turn_ms: float = DEFAULT_MIN_TURN_MS,
        max_speakers: int | None = None,
    ) -> None:
        self._embedder = embedder
        self._clusterer = clusterer
        self._window_ms = float(window_ms)
        self._hop_ms = float(hop_ms)
        self._min_rms_dbfs = float(min_rms_dbfs)
        self._switch_penalty = float(switch_penalty)
        self._reconstruct_hop_ms = float(reconstruct_hop_ms)
        self._min_turn_ms = float(min_turn_ms)
        self._max_speakers = max_speakers

    @property
    def enabled(self) -> bool:
        return self._embedder is not None and self._clusterer is not None

    def extract_windows(self, pcm: bytes, offset_ms: float = 0.0) -> list[dict[str, Any]]:
        if not self.enabled or not pcm:
            return []
        try:
            slices = build_window_slices(
                pcm,
                window_ms=self._window_ms,
                hop_ms=self._hop_ms,
                min_rms_dbfs=self._min_rms_dbfs,
            )
        except Exception:
            return []
        if not slices:
            return []
        try:
            embeddings = self._embedder.extract([s.pcm for s in slices])
        except Exception:
            return []
        if not isinstance(embeddings, (list, tuple)) or len(embeddings) != len(slices):
            return []
        windows: list[dict[str, Any]] = []
        for item, embedding in zip(slices, embeddings):
            values = [float(v) for v in embedding]
            if not values or not all(math.isfinite(v) for v in values):
                continue
            windows.append(
                {
                    "startMs": float(offset_ms + item.start_ms),
                    "endMs": float(offset_ms + item.end_ms),
                    "embedding": values,
                }
            )
        return windows

    def diarize_windows(
        self,
        windows: Sequence[dict[str, Any]],
        total_ms: float,
        *,
        num_speakers: int | None = None,
        max_speakers: int | None = None,
    ) -> list[SpeakerTurn]:
        if not self.enabled or not windows or not _finite(total_ms) or total_ms <= 0:
            return []
        starts: list[float] = []
        ends: list[float] = []
        vectors: list[list[float]] = []
        for window in windows:
            try:
                start = float(window["startMs"])
                end = float(window["endMs"])
                vector = [float(v) for v in window["embedding"]]
            except (KeyError, TypeError, ValueError):
                continue
            if not (_finite(start) and _finite(end)) or end <= start or not vector:
                continue
            if not all(math.isfinite(v) for v in vector):
                continue
            starts.append(start)
            ends.append(end)
            vectors.append(vector)
        if not starts:
            return []
        if len({len(v) for v in vectors}) != 1:
            return []
        try:
            gamma, priors = self._clusterer.cluster(
                np.asarray(vectors, dtype=np.float64),
                num_speakers=num_speakers,
                max_speakers=max_speakers if max_speakers is not None else self._max_speakers,
            )
        except Exception:
            return []
        gamma_array = np.asarray(gamma, dtype=np.float64)
        if gamma_array.ndim != 2 or gamma_array.shape[0] != len(starts) or gamma_array.shape[1] == 0:
            return []
        if priors is not None and len(priors) != gamma_array.shape[1]:
            return []
        try:
            return reconstruct_speaker_turns(
                starts,
                ends,
                gamma_array,
                total_ms,
                hop_ms=self._reconstruct_hop_ms,
                switch_penalty=self._switch_penalty,
                min_turn_ms=self._min_turn_ms,
            )
        except Exception:
            return []


class LazyHybridDiarizer:
    """Lazily loads PLDA/VBx + WeSpeaker; fail-open when files are missing."""

    def __init__(
        self,
        *,
        model_dir: str | Path,
        plda_dir: str | Path,
        window_ms: float = DEFAULT_WINDOW_MS,
        hop_ms: float = DEFAULT_HOP_MS,
        min_turn_ms: float = DEFAULT_MIN_TURN_MS,
        max_speakers: int | None = None,
    ) -> None:
        self._model_dir = str(model_dir)
        self._plda_dir = Path(plda_dir)
        self._window_ms = float(window_ms)
        self._hop_ms = float(hop_ms)
        self._min_turn_ms = float(min_turn_ms)
        self._max_speakers = max_speakers
        self._engine: DiarizationEngine | None = None
        self._attempted = False
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return bool(self._model_dir and self._plda_dir)

    def _ensure_engine(self) -> DiarizationEngine | None:
        if self._engine is not None or self._attempted:
            return self._engine
        with self._lock:
            if self._attempted:
                return self._engine
            self._attempted = True
            try:
                clusterer = PldaVbxClusterer.from_files(
                    self._plda_dir / "xvec_transform.npz",
                    self._plda_dir / "plda.npz",
                )
                embedder = WeSpeakerWindowEmbedder(self._model_dir)
                self._engine = DiarizationEngine(
                    embedder=embedder,
                    clusterer=clusterer,
                    window_ms=self._window_ms,
                    hop_ms=self._hop_ms,
                    min_turn_ms=self._min_turn_ms,
                    max_speakers=self._max_speakers,
                )
            except Exception:
                self._engine = None
            return self._engine

    def extract_windows(self, pcm: bytes, offset_ms: float = 0.0) -> list[dict[str, Any]]:
        engine = self._ensure_engine()
        if engine is None:
            return []
        return engine.extract_windows(pcm, offset_ms=offset_ms)

    def diarize_windows(
        self,
        windows: Sequence[dict[str, Any]],
        total_ms: float,
        *,
        num_speakers: int | None = None,
        max_speakers: int | None = None,
    ) -> list[SpeakerTurn]:
        engine = self._ensure_engine()
        if engine is None:
            return []
        return engine.diarize_windows(
            windows, total_ms, num_speakers=num_speakers, max_speakers=max_speakers
        )


def _turn_for_interval(start_ms: float, end_ms: float, turns: Sequence[dict[str, Any]]) -> tuple[str | None, float]:
    best_speaker: str | None = None
    best_overlap = -1.0
    best_distance = float("inf")
    midpoint = (start_ms + end_ms) / 2.0
    for turn in turns:
        t_start = float(turn["startMs"])
        t_end = float(turn["endMs"])
        overlap = max(0.0, min(end_ms, t_end) - max(start_ms, t_start))
        if overlap > best_overlap:
            best_overlap = overlap
            best_speaker = str(turn["speakerId"])
        if t_start <= midpoint <= t_end:
            best_distance = 0.0
        else:
            distance = min(abs(midpoint - t_start), abs(midpoint - t_end))
            if distance < best_distance:
                best_distance = distance
    if best_overlap <= 0 and turns:
        # nearest turn by midpoint distance
        nearest = min(
            turns,
            key=lambda t: min(
                abs(midpoint - float(t["startMs"])),
                abs(midpoint - float(t["endMs"])),
            ),
        )
        best_speaker = str(nearest["speakerId"])
    return best_speaker, best_overlap


def _merge_intervals(intervals: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    ordered = sorted((a, b) for a, b in intervals if b > a)
    merged: list[tuple[float, float]] = []
    for start, end in ordered:
        if merged and start <= merged[-1][1]:
            if end > merged[-1][1]:
                merged[-1] = (merged[-1][0], end)
        else:
            merged.append((start, end))
    return merged


def _interval_overlap_ms(interval: tuple[float, float], merged: Sequence[tuple[float, float]]) -> float:
    start, end = interval
    total = 0.0
    for other_start, other_end in merged:
        if other_end <= start:
            continue
        if other_start >= end:
            break
        total += min(end, other_end) - max(start, other_start)
    return total


def filter_windows_by_word_overlap(
    windows: Sequence[dict[str, Any]],
    segments: Sequence[dict[str, Any]],
    *,
    min_overlap_ms: float = DEFAULT_WINDOW_MIN_WORD_OVERLAP_MS,
) -> list[dict[str, Any]]:
    """Drop sliding windows that cover only silence/BGM, using ASR word spans.

    Background music keeps window RMS above the energy-VAD floor, so windows
    inside pauses still get embedded and can form a spurious speaker cluster.
    Keep windows overlapping recognized word spans by at least ``min_overlap_ms``;
    segments without word spans keep their windows untouched. Fail-open: if no
    word spans exist or filtering would remove everything, return the input.
    """
    original = list(windows)
    if not original:
        return []
    word_intervals: list[tuple[float, float]] = []
    wordless_ranges: list[tuple[float, float]] = []
    for segment in segments:
        if not isinstance(segment, dict):
            continue
        try:
            seg_start = float(segment.get("startMs"))
            seg_end = float(segment.get("endMs"))
        except (TypeError, ValueError):
            seg_start = seg_end = float("nan")
        segment_words: list[tuple[float, float]] = []
        raw_words = segment.get("words")
        if isinstance(raw_words, list):
            for word in raw_words:
                if not isinstance(word, dict):
                    continue
                try:
                    start = float(word["startMs"])
                    end = float(word["endMs"])
                except (KeyError, TypeError, ValueError):
                    continue
                if not (_finite(start) and _finite(end)) or end <= start:
                    continue
                segment_words.append((start, end))
        if segment_words:
            word_intervals.extend(segment_words)
        elif _finite(seg_start) and _finite(seg_end) and seg_end > seg_start:
            wordless_ranges.append((seg_start, seg_end))
    if not word_intervals:
        return original
    merged_words = _merge_intervals(word_intervals)
    merged_wordless = _merge_intervals(wordless_ranges)
    threshold = float(min_overlap_ms) if _finite(min_overlap_ms) and min_overlap_ms > 0 else 0.0
    kept: list[dict[str, Any]] = []
    for window in original:
        if not isinstance(window, dict):
            continue
        try:
            start = float(window["startMs"])
            end = float(window["endMs"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (_finite(start) and _finite(end)) or end <= start:
            continue
        if _interval_overlap_ms((start, end), merged_words) >= threshold:
            kept.append(window)
        elif merged_wordless and _interval_overlap_ms((start, end), merged_wordless) > 0:
            kept.append(window)
    return kept or original


def _punctuation_gap(text: str, left_word: dict[str, Any], right_word: dict[str, Any]) -> str:
    start = max(0, int(left_word["charEnd"]))
    end = min(len(text), int(right_word["charStart"]))
    if end <= start:
        return ""
    return "".join(ch for ch in text[start:end] if not ch.isspace() and not _is_content_char(ch))


def _has_punctuation_between(text: str, left_word: dict[str, Any], right_word: dict[str, Any]) -> bool:
    return bool(_punctuation_gap(text, left_word, right_word))


def _group_chars(group: dict[str, Any]) -> int:
    return sum(max(0, int(word["charEnd"]) - int(word["charStart"])) for word in group["words"])


def _group_text(text: str, group: dict[str, Any]) -> str:
    return "".join(
        text[int(word["charStart"]) : int(word["charEnd"])] for word in group["words"]
    ).strip()


def _group_is_interjection(text: str, group: dict[str, Any]) -> bool:
    content = _group_text(text, group)
    return bool(content) and all(ch in STANDALONE_INTERJECTIONS for ch in content if not ch.isspace())


def _is_continuation_punctuation(gap: str) -> bool:
    return bool(gap) and all(ch in "，,、：:" for ch in gap)


def _fold_edge_tokens(
    text: str, groups: list[dict[str, Any]], *, fold_comma_openers: bool = False
) -> list[dict[str, Any]]:
    """Fold one-token edge fragments into the adjacent speaker group.

    Sliding-window turn boundaries can bleed one token across a segment edge:
    ``大|概是…`` / ``停|着…`` / ``住|这里…`` / ``你|倒是…`` / ``见|到了`` get
    the first token assigned to the previous speaker. A segment-leading
    single-token group that has no punctuation before the next token (or is a
    standalone interjection like ``哎，你新来的``) belongs with the following
    longer group. A trailing standalone interjection with no punctuation after
    it (``你新来的嗯|算是``) belongs with the next speaker's response.

    Background music / short-drama audio can also bleed a single character
    into another speaker cluster mid-sentence, at a new sentence start, or at
    the segment end (``判了无|罪。`` / ``盘查|的。`` / ``收拾干|净。`` /
    ``无赖。如|今`` / ``坐山观虎斗。至|于``). A one-character group is folded
    back into the previous speaker when it is sandwiched by the same speaker
    on both sides and at least one side has no punctuation (words like
    ``如|今`` / ``至|于`` have a sentence mark before but continue directly
    into the next character), or when it is the last group with no punctuation
    before it. Genuine short replies separated by punctuation on both sides
    (``我们走。好。``) or a real third-speaker line (``亮出来，或者报官。``)
    are kept separate.
    """
    if len(groups) <= 1:
        return groups
    items = [{"speakerId": g["speakerId"], "words": list(g["words"])} for g in groups]
    if len(items) > 1 and items[0]["speakerId"] != items[1]["speakerId"]:
        first_group = items[0]
        next_group = items[1]
        first_chars = _group_chars(first_group)
        next_chars = _group_chars(next_group)
        first_last = first_group["words"][-1]
        next_first = next_group["words"][0]
        gap = _punctuation_gap(text, first_last, next_first)
        if first_chars == 1:
            fold_leading = next_chars >= 2 and (
                not gap
                or _group_is_interjection(text, first_group)
                or (fold_comma_openers and _is_continuation_punctuation(gap))
            )
        elif first_chars == 2:
            fold_leading = next_chars >= 3 and (
                not gap or _group_is_interjection(text, first_group)
            )
        else:
            fold_leading = False
        if fold_leading:
            next_group["words"][0:0] = list(first_group["words"])
            items.pop(0)
    for index in range(len(items) - 1, 0, -1):
        prev_group = items[index - 1]
        current_group = items[index]
        if prev_group["speakerId"] == current_group["speakerId"]:
            continue
        if len(prev_group["words"]) < 2:
            continue
        last = prev_group["words"][-1]
        first = current_group["words"][0]
        last_chars = max(0, int(last["charEnd"]) - int(last["charStart"]))
        token_text = text[int(last["charStart"]) : int(last["charEnd"])].strip()
        if last_chars != 1 or token_text not in STANDALONE_INTERJECTIONS:
            continue
        if _has_punctuation_between(text, last, first):
            continue
        current_group["words"].insert(0, prev_group["words"].pop())
    items = _merge_adjacent_groups(items)
    if len(items) <= 1:
        return items
    index = 1
    while index < len(items):
        current_group = items[index]
        prev_group = items[index - 1]
        if current_group["speakerId"] == prev_group["speakerId"]:
            index += 1
            continue
        current_chars = _group_chars(current_group)
        if current_chars > 2 or _group_is_interjection(text, current_group):
            index += 1
            continue
        current_first = current_group["words"][0]
        current_last = current_group["words"][-1]
        next_group = items[index + 1] if index + 1 < len(items) else None
        is_tail = next_group is None
        sandwiched = next_group is not None and next_group["speakerId"] == prev_group["speakerId"]
        no_punctuation_before = not _has_punctuation_between(text, prev_group["words"][-1], current_first)
        no_punctuation_after = (
            next_group is not None
            and not _has_punctuation_between(text, current_last, next_group["words"][0])
        )
        fragment_fold = (
            is_tail and current_chars == 1 and no_punctuation_before
        ) or (
            sandwiched and (no_punctuation_before or no_punctuation_after)
        )
        if fragment_fold:
            prev_group["words"].extend(current_group["words"])
            items.pop(index)
            items = _merge_adjacent_groups(items)
            index = max(1, index - 1)
            continue
        index += 1
    return items


def _merge_adjacent_groups(groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge neighboring groups that end up with the same speaker after folding."""
    merged: list[dict[str, Any]] = []
    for group in groups:
        if merged and merged[-1]["speakerId"] == group["speakerId"]:
            merged[-1]["words"].extend(group["words"])
        else:
            merged.append({"speakerId": group["speakerId"], "words": list(group["words"])})
    return merged


def _snap_group_boundaries(text: str, groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pull speaker-change boundaries back to a preceding punctuation mark.

    Sliding-window turn boundaries can land one token late, leaving the first
    character after the previous speaker's sentence-final punctuation on the
    wrong side (e.g. ``陛|下``). Snap each transition to the nearest
    punctuation-separated word boundary within a small tolerance, never moving
    it later (which would steal the next speaker's opening token).
    """
    if len(groups) <= 1:
        return groups
    flat_words = [word for group in groups for word in group["words"]]
    total = len(flat_words)
    if total == 0:
        return groups
    raw_starts: list[int] = []
    offset = 0
    for group in groups:
        raw_starts.append(offset)
        offset += len(group["words"])
    refined_starts = [0]
    for group_index in range(1, len(groups)):
        raw_start = raw_starts[group_index]
        if raw_start <= 0 or raw_start >= total:
            refined_starts.append(max(0, min(total, raw_start)))
            continue
        raw_time = float(flat_words[raw_start]["startMs"])
        snapped = raw_start
        best_distance: float | None = None
        best_strong_distance: float | None = None
        strong_snapped: int | None = None
        lower = max(refined_starts[-1] + 1, raw_start - DEFAULT_BOUNDARY_SNAP_TOKENS)
        for candidate in range(raw_start, lower - 1, -1):
            if candidate <= 0 or candidate >= total:
                continue
            gap = _punctuation_gap(text, flat_words[candidate - 1], flat_words[candidate])
            if not gap:
                continue
            distance = abs(float(flat_words[candidate]["startMs"]) - raw_time)
            if distance > DEFAULT_BOUNDARY_SNAP_MS:
                continue
            if any(ch in "。！？；!?;" for ch in gap):
                if best_strong_distance is None or distance < best_strong_distance:
                    best_strong_distance = distance
                    strong_snapped = candidate
            if best_distance is None or distance < best_distance:
                best_distance = distance
                snapped = candidate
        if strong_snapped is not None:
            snapped = strong_snapped
        refined_starts.append(snapped)
    refined_starts.append(total)
    snapped_groups: list[dict[str, Any]] = []
    for index, group in enumerate(groups):
        start = refined_starts[index]
        end = refined_starts[index + 1]
        if end <= start:
            continue
        snapped_groups.append({"speakerId": group["speakerId"], "words": flat_words[start:end]})
    return snapped_groups


def split_segments_by_turns(
    segments: Sequence[dict[str, Any]],
    turns: Sequence[dict[str, Any]],
    *,
    fold_comma_openers: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    """Assign/split backend segments using token spans and diarization turns.

    Returns ``(segments_out, assignments, speakers)``. Word-aligned segments
    that cross speaker turns are split into contiguous sub-segments preserving
    the exact original text (punctuation attaches to the preceding word).
    Segments without word spans fall back to max-overlap assignment.
    """
    speakers: list[str] = []
    ordered_turns = sorted(
        [t for t in turns if isinstance(t, dict) and _finite(t.get("startMs")) and _finite(t.get("endMs"))],
        key=lambda t: (float(t["startMs"]), float(t["endMs"])),
    )
    for turn in ordered_turns:
        speaker_id = turn.get("speakerId")
        if isinstance(speaker_id, str) and speaker_id and speaker_id not in speakers:
            speakers.append(speaker_id)

    out_segments: list[dict[str, Any]] = []
    assignments: list[dict[str, Any]] = []
    for segment in segments:
        if not isinstance(segment, dict):
            continue
        seg_id = segment.get("id")
        text = segment.get("text")
        start_ms = segment.get("startMs")
        end_ms = segment.get("endMs")
        base = {k: v for k, v in segment.items() if k != "words"}
        if (
            not isinstance(seg_id, str)
            or not seg_id
            or not isinstance(text, str)
            or not _finite(start_ms)
            or not _finite(end_ms)
            or end_ms < start_ms
        ):
            continue
        start_ms = float(start_ms)
        end_ms = float(end_ms)

        raw_words = segment.get("words")
        words: list[dict[str, Any]] = []
        if isinstance(raw_words, list) and ordered_turns:
            for word in raw_words:
                if not isinstance(word, dict):
                    continue
                try:
                    char_start = int(word["charStart"])
                    char_end = int(word["charEnd"])
                    w_start = float(word["startMs"])
                    w_end = float(word["endMs"])
                except (KeyError, TypeError, ValueError):
                    continue
                if char_start < 0 or char_end <= char_start or char_end > len(text):
                    continue
                if not (_finite(w_start) and _finite(w_end)):
                    continue
                if w_end < w_start:
                    w_start, w_end = w_end, w_start
                words.append(
                    {
                        "charStart": char_start,
                        "charEnd": char_end,
                        "startMs": w_start,
                        "endMs": w_end,
                    }
                )
            words.sort(key=lambda w: (w["charStart"], w["startMs"]))

        if words and ordered_turns:
            groups: list[dict[str, Any]] = []
            for word in words:
                speaker_id, _ = _turn_for_interval(word["startMs"], word["endMs"], ordered_turns)
                if speaker_id is None:
                    continue
                if groups and groups[-1]["speakerId"] == speaker_id:
                    groups[-1]["words"].append(word)
                else:
                    groups.append({"speakerId": speaker_id, "words": [word]})
            groups = _fold_edge_tokens(text, groups, fold_comma_openers=fold_comma_openers)
            groups = _snap_group_boundaries(text, groups)
            if len(groups) == 1:
                out_segments.append(base)
                assignments.append(
                    {"segmentId": seg_id, "speakerId": groups[0]["speakerId"], "confidence": "high"}
                )
                continue
            if len(groups) > 1:
                char_bounds = [0] + [
                    max(0, min(len(text), int(group["words"][0]["charStart"]))) for group in groups[1:]
                ] + [len(text)]
                time_bounds = [start_ms] + [
                    max(start_ms, min(end_ms, float(group["words"][0]["startMs"]))) for group in groups[1:]
                ] + [end_ms]
                # enforce monotonic boundaries
                for i in range(1, len(char_bounds)):
                    if char_bounds[i] < char_bounds[i - 1]:
                        char_bounds[i] = char_bounds[i - 1]
                for i in range(1, len(time_bounds)):
                    if time_bounds[i] < time_bounds[i - 1]:
                        time_bounds[i] = time_bounds[i - 1]
                for i, group in enumerate(groups):
                    piece_text = text[char_bounds[i] : char_bounds[i + 1]]
                    if piece_text == "":
                        continue
                    piece_id = seg_id if i == 0 else f"{seg_id}-p{i + 1}"
                    piece = {
                        **base,
                        "id": piece_id,
                        "startMs": float(time_bounds[i]),
                        "endMs": float(time_bounds[i + 1]),
                        "text": piece_text,
                    }
                    out_segments.append(piece)
                    assignments.append(
                        {"segmentId": piece_id, "speakerId": group["speakerId"], "confidence": "high"}
                    )
                continue

        if ordered_turns:
            speaker_id, overlap = _turn_for_interval(start_ms, end_ms, ordered_turns)
            if speaker_id is not None:
                out_segments.append(base)
                assignments.append(
                    {
                        "segmentId": seg_id,
                        "speakerId": speaker_id,
                        "confidence": "high" if overlap > 0 else "low",
                    }
                )
                continue
        out_segments.append(base)

    return out_segments, assignments, speakers
