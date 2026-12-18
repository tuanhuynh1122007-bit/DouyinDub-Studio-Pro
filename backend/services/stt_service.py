from __future__ import annotations

import re
import subprocess
import uuid
from pathlib import Path
from typing import Callable

import numpy as np

from config import get_subprocess_env, load_settings
from models.schemas import Segment

_WHISPER_CACHE: dict[tuple[str, str, str], object] = {}
HALLUCINATION_RE = re.compile(
    r"(字幕|索兰娅|請不吝|点赞|订阅|转发|打赏|谢谢观看|thanks for watching)",
    re.I,
)


def extract_wav_16k(video_path: Path, wav_path: Path) -> Path:
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(video_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-acodec",
        "pcm_s16le",
        str(wav_path),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode != 0 or not wav_path.exists():
        raise RuntimeError(f"Không thể tách âm thanh WAV 16kHz: {res.stderr[-400:]}")
    return wav_path


def detect_whisper_device() -> tuple[str, str]:
    try:
        import ctranslate2

        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda", "float16"
    except Exception:
        pass
    return "cpu", "int8"


def _get_whisper_model(model_size: str):
    from faster_whisper import WhisperModel

    device, compute_type = detect_whisper_device()
    key = (model_size, device, compute_type)
    if key not in _WHISPER_CACHE:
        _WHISPER_CACHE[key] = WhisperModel(
            model_size,
            device=device,
            compute_type=compute_type,
        )
    return _WHISPER_CACHE[key], device


def _load_pcm16_mono_float(wav_path: Path) -> tuple[int, np.ndarray]:
    import wave

    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        n_ch = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if n_ch > 1:
        audio = audio.reshape(-1, n_ch).mean(axis=1)
    return sr, audio


def _detect_speech_islands(audio: np.ndarray, sr: int) -> list[tuple[float, float]]:
    """Dual-Pass Silero VAD: kết hợp âm thanh gốc + bản lọc dải tần giọng nói (250Hz-3500Hz)
    để bắt cả câu thoại nằm lẫn trong nhạc nền/hiệu ứng hành động mạnh mà vẫn cô lập khoảng lặng."""
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    if sr != 16000 or len(audio) == 0:
        return [(0.0, len(audio) / max(1, sr))] if len(audio) > 0 else []

    # Pass 1: Raw audio
    opts_raw = VadOptions(
        threshold=0.40,
        min_speech_duration_ms=180,
        min_silence_duration_ms=260,
        speech_pad_ms=45,
        max_speech_duration_s=12.0,
    )
    raw_ts = get_speech_timestamps(audio, opts_raw)

    # Pass 2: Bandpass 250Hz-3500Hz + local 10s RMS normalization
    freqs = np.fft.rfftfreq(len(audio), 1.0 / sr)
    spec = np.fft.rfft(audio)
    y_vocal = np.fft.irfft(
        spec * ((freqs >= 250.0) & (freqs <= 3500.0)),
        n=len(audio),
    ).astype(np.float32)

    blk = 10 * sr
    for p in range(0, len(y_vocal), blk):
        seg = y_vocal[p : p + blk]
        rms = float(np.sqrt(np.mean(seg ** 2)) + 1e-8)
        gain = min(15.0, 0.08 / rms)
        y_vocal[p : p + blk] = np.clip(seg * gain, -0.95, 0.95)

    opts_voc = VadOptions(
        threshold=0.35,
        min_speech_duration_ms=180,
        min_silence_duration_ms=260,
        speech_pad_ms=45,
        max_speech_duration_s=12.0,
    )
    voc_ts = get_speech_timestamps(y_vocal, opts_voc)

    all_intervals = sorted(
        [(float(c["start"]) / sr, float(c["end"]) / sr) for c in raw_ts]
        + [(float(c["start"]) / sr, float(c["end"]) / sr) for c in voc_ts]
    )
    if not all_intervals:
        return [(0.0, len(audio) / sr)]

    merged: list[tuple[float, float]] = []
    for cs, ce in all_intervals:
        if merged and cs <= merged[-1][1] + 2.2 and (max(merged[-1][1], ce) - merged[-1][0]) <= 16.0:
            merged[-1] = (merged[-1][0], max(merged[-1][1], ce))
        else:
            merged.append((cs, ce))
    return merged


def _detect_language_from_islands(model, audio: np.ndarray, sr: int, islands: list[tuple[float, float]]) -> str:
    longest = sorted(islands, key=lambda x: x[1] - x[0], reverse=True)[:5]
    pieces = [audio[int(s * sr) : int(e * sr)] for s, e in longest]
    if not pieces:
        return "zh"
    sample = np.concatenate(pieces)[: 30 * sr]
    _, info = model.transcribe(sample, vad_filter=False, beam_size=1)
    return getattr(info, "language", None) or "zh"


def transcribe_video(
    project_dir: Path,
    language: str = "zh",
    whisper_model: str | None = None,
    log: Callable[[str], None] | None = None,
) -> tuple[list[Segment], str]:
    video_path = project_dir / "source.mp4"
    if not video_path.exists():
        raise FileNotFoundError("Không tìm thấy source.mp4 trong dự án.")

    wav_path = project_dir / "source_16k.wav"
    if log:
        log("Đang tách âm thanh chuẩn 16kHz mono...")
    extract_wav_16k(video_path, wav_path)

    settings = load_settings()
    model_name = (whisper_model or settings.get("whisper_model") or "small").strip()
    if log:
        log(f"Đang nạp mô hình Whisper '{model_name}'...")

    model, device = _get_whisper_model(model_name)
    sr, audio = _load_pcm16_mono_float(wav_path)
    total_dur = len(audio) / max(1, sr)

    if log:
        log(f"Đang dò giọng nói kép (Raw + Vocal Bandpass VAD trên {device.upper()})...")
    islands = _detect_speech_islands(audio, sr)

    lang_arg = None if language in ("auto", "", None) else language
    if lang_arg is None:
        lang_arg = _detect_language_from_islands(model, audio, sr, islands)

    initial_prompt = "以下是简体中文对话。" if lang_arg == "zh" else None

    segments: list[Segment] = []
    prev_norms: list[str] = []

    for cs, ce in islands:
        a_start = max(0.0, cs - 0.06)
        a_end = min(total_dur, ce + 0.08)
        audio_slice = audio[int(a_start * sr) : int(a_end * sr)]
        if len(audio_slice) < int(0.18 * sr):
            continue

        raw_segs, _ = model.transcribe(
            audio_slice,
            language=lang_arg,
            initial_prompt=initial_prompt,
            vad_filter=False,
            word_timestamps=True,
            condition_on_previous_text=False,
            compression_ratio_threshold=1.8,
            no_speech_threshold=0.92,
            log_prob_threshold=-0.85,
            beam_size=3,
        )

        for s in raw_segs:
            txt = (s.text or "").strip()
            if not txt or HALLUCINATION_RE.search(txt):
                continue
            avg_lp = float(getattr(s, "avg_logprob", 0.0))
            comp_ratio = float(getattr(s, "compression_ratio", 1.0))
            if avg_lp < -0.82 or comp_ratio > 1.85:
                continue

            words = list(getattr(s, "words", None) or [])
            if words:
                clusters: list[list] = [[words[0]]]
                for w in words[1:]:
                    if float(w.start) - float(clusters[-1][-1].end) > 0.60:
                        clusters.append([w])
                    else:
                        clusters[-1].append(w)

                for ci, cl in enumerate(clusters):
                    ctext = "".join(w.word for w in cl).strip()
                    if not ctext or HALLUCINATION_RE.search(ctext):
                        continue
                    mean_wp = sum(float(w.probability) for w in cl) / len(cl)
                    if mean_wp < 0.30 and len(ctext) <= 3:
                        continue
                    norm = re.sub(r"[\W_]+", "", ctext)
                    if prev_norms[-1:] == [norm] and len(norm) <= 4:
                        continue

                    ws = max(cs, a_start + float(cl[0].start))
                    if len(cl) >= 2 and float(cl[-1].end) - float(cl[-2].end) > 1.5:
                        raw_we = float(cl[-2].end) + 0.55
                    else:
                        raw_we = float(cl[-1].end)
                    we = min(ce + 0.1, a_start + raw_we + 0.06)

                    # Không để đuôi chạm vào đầu cụm tiếp theo
                    if ci + 1 < len(clusters):
                        next_ws = a_start + float(clusters[ci + 1][0].start)
                        we = min(we, next_ws - 0.02)

                    start = round(max(0.0, ws), 3)
                    end = round(max(start + 0.18, we), 3)
                    if segments and start < segments[-1].end:
                        start = round(segments[-1].end + 0.02, 3)
                        end = round(max(start + 0.18, end), 3)

                    segments.append(
                        Segment(
                            id=uuid.uuid4().hex[:8],
                            index=len(segments) + 1,
                            start=start,
                            end=end,
                            source_text=ctext,
                            vi_text="",
                        )
                    )
                    prev_norms.append(norm)
            else:
                norm = re.sub(r"[\W_]+", "", txt)
                if prev_norms[-1:] == [norm] and len(norm) <= 4:
                    continue
                start = round(max(cs, a_start + float(s.start)), 3)
                end = round(min(ce + 0.1, a_start + float(s.end)), 3)
                end = round(max(start + 0.18, end), 3)
                if segments and start < segments[-1].end:
                    start = round(segments[-1].end + 0.02, 3)
                    end = round(max(start + 0.18, end), 3)

                segments.append(
                    Segment(
                        id=uuid.uuid4().hex[:8],
                        index=len(segments) + 1,
                        start=start,
                        end=end,
                        source_text=txt,
                        vi_text="",
                    )
                )
                prev_norms.append(norm)

    if log:
        log(f"Đã tách xong {len(segments)} câu thoại chính xác (ngôn ngữ: {lang_arg}).")
    return segments, lang_arg
