from __future__ import annotations

import wave
from pathlib import Path
from typing import Optional

import numpy as np

from models.schemas import Segment
from services.voice_presets import get_preset


def _read_wav_mono(wav_path: Path) -> tuple[int, np.ndarray]:
    with wave.open(str(wav_path), "rb") as wf:
        sample_rate = wf.getframerate()
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    if sampwidth == 2:
        audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        audio = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    elif sampwidth == 1:
        audio = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth}")

    if n_channels > 1:
        audio = audio.reshape(-1, n_channels).mean(axis=1)
    return sample_rate, audio


def estimate_segment_pitch_hz(
    audio: np.ndarray,
    sample_rate: int,
    start_sec: float,
    end_sec: float,
    fmin: float = 75.0,
    fmax: float = 350.0,
) -> Optional[float]:
    """Chốt kỹ thuật #2: Tự đo tần số F0 bằng wave + numpy autocorrelation (không dùng C++ lib nặng)."""
    start_idx = max(0, int(start_sec * sample_rate))
    end_idx = min(len(audio), int(end_sec * sample_rate))
    if end_idx - start_idx < int(0.08 * sample_rate):
        return None

    segment = audio[start_idx:end_idx]
    # Lọc dải cơ bản & họa âm bậc 2-3 của giọng nói (68Hz - 950Hz) để loại tiếng trống trầm (<60Hz) và tiếng động chói (>1kHz)
    if len(segment) >= 256:
        freqs = np.fft.rfftfreq(len(segment), 1.0 / sample_rate)
        mask = ((freqs >= 68.0) & (freqs <= 950.0)).astype(np.float32)
        segment = np.fft.irfft(np.fft.rfft(segment) * mask, n=len(segment)).astype(np.float32)

    frame_len = max(256, int(0.04 * sample_rate))  # 40ms window
    hop_len = max(128, int(0.015 * sample_rate))   # 15ms hop

    if len(segment) < frame_len:
        frame_len = len(segment)

    min_lag = max(2, int(sample_rate / fmax))
    max_lag = min(frame_len - 2, int(sample_rate / fmin))
    if max_lag <= min_lag:
        return None

    global_rms = float(np.sqrt(np.mean(segment ** 2)) + 1e-9)
    energy_floor = max(0.0035, global_rms * 0.28)

    window = np.hanning(frame_len).astype(np.float32)
    f0_estimates: list[float] = []

    for pos in range(0, len(segment) - frame_len + 1, hop_len):
        frame = segment[pos : pos + frame_len]
        rms = float(np.sqrt(np.mean(frame ** 2)))
        if rms < energy_floor:
            continue

        centered = (frame - np.mean(frame)) * window
        # Full autocorrelation via FFT for speed and accuracy
        n_fft = 1 << (2 * frame_len - 1).bit_length()
        spec = np.fft.rfft(centered, n=n_fft)
        acf = np.fft.irfft(spec * np.conj(spec), n=n_fft)[:frame_len]
        if acf[0] <= 1e-8:
            continue

        norm_acf = acf / acf[0]
        search_region = norm_acf[min_lag : max_lag + 1]
        if len(search_region) < 3:
            continue

        max_peak_val = float(np.max(search_region))
        if max_peak_val < 0.32:
            continue

        # Chọn đỉnh cục bộ đầu tiên đạt >= 88% đỉnh cao nhất (McLeod first-peak rule)
        # để chống lỗi chia đôi tần số (octave-halving: giọng Nữ 230Hz bị đoán nhầm thành 115Hz Nam).
        local_peaks = np.where(
            (search_region[1:-1] >= search_region[:-2])
            & (search_region[1:-1] > search_region[2:])
            & (search_region[1:-1] >= max(0.32, max_peak_val * 0.88))
        )[0]
        if len(local_peaks) > 0:
            best_offset = int(local_peaks[0] + 1)
        else:
            best_offset = int(np.argmax(search_region))

        best_lag = min_lag + best_offset
        # Parabolic interpolation around peak for sub-sample accuracy
        if 0 < best_lag < frame_len - 1:
            y0 = float(norm_acf[best_lag - 1])
            y1 = float(norm_acf[best_lag])
            y2 = float(norm_acf[best_lag + 1])
            denom = 2.0 * (y0 - 2.0 * y1 + y2)
            if abs(denom) > 1e-7:
                delta = (y0 - y2) / denom
                if abs(delta) < 1.0:
                    best_lag_f = best_lag + delta
                else:
                    best_lag_f = float(best_lag)
            else:
                best_lag_f = float(best_lag)
        else:
            best_lag_f = float(best_lag)

        freq = sample_rate / best_lag_f
        if fmin <= freq <= fmax:
            f0_estimates.append(float(freq))

    if not f0_estimates:
        return None
    return round(float(np.median(np.array(f0_estimates, dtype=np.float32))), 1)


def analyze_segments_gender(
    wav_path: Path,
    segments: list[Segment],
    pitch_threshold_hz: int = 165,
    default_male_preset: str = "male_natural",
    default_female_preset: str = "female_natural",
    apply_presets: bool = True,
) -> list[Segment]:
    if not wav_path.exists() or not segments:
        return segments

    sample_rate, audio = _read_wav_mono(wav_path)
    male_preset = get_preset(default_male_preset)
    female_preset = get_preset(default_female_preset)

    updated: list[Segment] = []
    for seg in segments:
        f0 = estimate_segment_pitch_hz(audio, sample_rate, seg.start, seg.end)
        seg_copy = seg.model_copy()
        seg_copy.detected_pitch_hz = f0
        if f0 is None:
            seg_copy.detected_gender = "unknown"
        elif f0 <= float(pitch_threshold_hz):
            seg_copy.detected_gender = "male"
            seg_copy.gender = "male"
        else:
            seg_copy.detected_gender = "female"
            seg_copy.gender = "female"

        if apply_presets:
            preset = male_preset if seg_copy.gender == "male" else female_preset
            seg_copy.voice_preset = preset["id"]
            seg_copy.voice_name = preset["voice_name"]
            seg_copy.pitch_hz = preset["pitch_hz"]
            seg_copy.rate_pct = preset["rate_pct"]
        updated.append(seg_copy)

    return updated
