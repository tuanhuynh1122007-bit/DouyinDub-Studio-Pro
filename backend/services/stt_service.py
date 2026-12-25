from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import difflib
import json
import os
import re
import subprocess
import threading
import time
import types
import uuid
from pathlib import Path
from typing import Callable, Optional

import httpx
import numpy as np

from config import get_subprocess_env, load_settings
from models.schemas import Segment

_WHISPER_CACHE: dict[tuple[str, str, str], object] = {}
HALLUCINATION_RE = re.compile(
    r"(字幕|索兰娅|請不吝|点赞|订阅|转发|打赏|谢谢观看|明镜与点点|"
    r"ご視聴ありがとう|チャンネル登録|高評価|字幕作成|"
    r"thanks for watching|thank you for watching|subtitles by|amara\.org|please subscribe)",
    re.I,
)
_SENTENCE_END_PUNCT = set("。！？.!?…")
_CLAUSE_PUNCT = set("，、,;；：:")
_CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")


def extract_wav_16k(video_path: Path, wav_path: Path) -> Path:
    cmd = [
        "ffmpeg",
        "-y",
        "-threads",
        "0",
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
        extra_kwargs: dict = {}
        if device == "cpu":
            extra_kwargs["cpu_threads"] = max(4, min(6, (os.cpu_count() or 4)))
            extra_kwargs["num_workers"] = 2
        _WHISPER_CACHE[key] = WhisperModel(
            model_size,
            device=device,
            compute_type=compute_type,
            **extra_kwargs,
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


def _band_filter(audio: np.ndarray, sr: int, gain_of, n_fft: int = 1 << 20) -> np.ndarray:
    """Lọc dải tần theo từng khối ~1 phút. FFT cả video một lượt tốn hơn 2 GB RAM và vài phút với video dài."""
    margin = sr  # chồng 1 giây mỗi đầu để mép khối không bị vọng
    step = n_fft - 2 * margin
    gain = gain_of(np.fft.rfftfreq(n_fft, 1.0 / sr))
    out = np.empty(len(audio), dtype=np.float32)
    for p in range(0, len(audio), step):
        lo = max(0, p - margin)
        piece = audio[lo : p + step + margin]
        n = min(step, len(audio) - p)
        out[p : p + n] = np.fft.irfft(np.fft.rfft(piece, n_fft) * gain, n=n_fft)[p - lo : p - lo + n]
    return out


def _build_vocal_signals(audio: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray]:
    """Tạo 2 tín hiệu dải giọng nói (180Hz-3800Hz có vát biên mềm chống rung ringing):
    1. vocal_clean: giữ nguyên biên độ vật lý để đo chính xác điểm mở miệng / khép miệng (onset/offset).
    2. vocal_boosted: cân bằng RMS cục bộ mỗi 4 giây để cứu các câu nói nhỏ nằm dưới nhạc nền/SFX lớn."""
    if len(audio) == 0 or sr <= 0:
        empty = np.zeros(0, dtype=np.float32)
        return empty, empty

    def _vocal_mask(freqs: np.ndarray) -> np.ndarray:
        mask = np.zeros_like(freqs, dtype=np.float32)
        in_band = (freqs >= 180.0) & (freqs <= 3800.0)
        mask[in_band] = 1.0
        # Smooth cosine roll-off (120-180Hz & 3800-4400Hz) to eliminate Gibbs time-domain ringing
        low_taper = (freqs >= 120.0) & (freqs < 180.0)
        high_taper = (freqs > 3800.0) & (freqs <= 4400.0)
        mask[low_taper] = 0.5 * (1.0 - np.cos(np.pi * (freqs[low_taper] - 120.0) / 60.0))
        mask[high_taper] = 0.5 * (1.0 + np.cos(np.pi * (freqs[high_taper] - 3800.0) / 600.0))
        return mask

    vocal_clean = _band_filter(audio, sr, _vocal_mask)

    vocal_boosted = vocal_clean.copy()
    global_rms = float(np.sqrt(np.mean(vocal_clean ** 2)) + 1e-8)
    silence_gate = max(0.0018, global_rms * 0.12)
    blk = max(1, 4 * sr)
    for p in range(0, len(vocal_boosted), blk):
        seg = vocal_boosted[p : p + blk]
        rms = float(np.sqrt(np.mean(seg ** 2)) + 1e-8)
        if rms < silence_gate:
            continue
        gain = min(9.5, max(1.0, 0.085 / rms))
        vocal_boosted[p : p + blk] = np.clip(seg * gain, -0.95, 0.95)

    return vocal_clean, vocal_boosted


def _merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Nối các mảnh thoại cách nhau <= 0.30s, giữ mỗi cụm <= 4.6s.
    Mảnh chồng giờ (2 lượt VAD cắt khác nhau) luôn được gộp, nếu không cùng một câu sẽ bị nghe 2 lần."""
    merged: list[tuple[float, float]] = []
    for cs, ce in sorted(intervals):
        if cs >= ce:
            continue
        if merged:
            ps, pe = merged[-1]
            if cs < pe or (cs <= pe + 0.30 and ce - ps <= 4.6):
                merged[-1] = (ps, max(pe, ce))
                continue
        merged.append((cs, ce))
    return merged


def detect_text_language(text: str) -> Optional[str]:
    """Đoán zh/ja/ko/en theo hệ chữ; None nếu chưa đủ căn cứ."""
    kana = len(re.findall(r"[\u3040-\u30ff]", text))
    hangul = len(re.findall(r"[\uac00-\ud7af]", text))
    han = len(re.findall(r"[\u4e00-\u9fff]", text))
    latin = len(re.findall(r"[A-Za-z]{2,}", text))
    if latin >= 3 and latin > kana + hangul + han:
        return "en"
    if hangul > kana + han:
        return "ko"
    if kana and kana >= 0.10 * (kana + han):
        return "ja"
    return "zh" if han else None


def _detect_speech_islands(
    audio: np.ndarray,
    sr: int,
    vocal_boosted: Optional[np.ndarray] = None,
) -> list[tuple[float, float]]:
    """Dual-Pass Silero VAD với khoảng gộp chặt (<= 0.42s, tối đa 9.5s/cụm)
    để cô lập dứt điểm nhạc dạo/tiếng động, không cho Whisper kéo trôi timestamp về trước khi nhân vật mở miệng."""
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    if sr != 16000 or len(audio) == 0:
        return [(0.0, len(audio) / max(1, sr))] if len(audio) > 0 else []

    opts_raw = VadOptions(
        threshold=0.40,
        min_speech_duration_ms=150,
        min_silence_duration_ms=220,
        speech_pad_ms=30,
        max_speech_duration_s=9.5,
    )
    raw_ts = get_speech_timestamps(audio, opts_raw)

    if vocal_boosted is None:
        _, vocal_boosted = _build_vocal_signals(audio, sr)

    opts_voc = VadOptions(
        threshold=0.36,
        min_speech_duration_ms=160,
        min_silence_duration_ms=220,
        speech_pad_ms=30,
        max_speech_duration_s=9.5,
    )
    voc_ts = get_speech_timestamps(vocal_boosted, opts_voc)

    all_intervals = [
        (float(c["start"]) / sr, float(c["end"]) / sr) for c in [*raw_ts, *voc_ts]
    ]
    if not all_intervals:
        return [(0.0, len(audio) / sr)]

    merged_raw = _merge_intervals(all_intervals)

    # Tự cắt các hơi đọc quá dài (> 4.8s) ngay tại điểm lặng hơi cục bộ (RMS dip giữa +1.8s..+4.4s)
    hop_s = max(1, int(0.010 * sr))
    win_s = max(1, int(0.020 * sr))
    merged: list[tuple[float, float]] = []
    for cs, ce in merged_raw:
        cur_s = cs
        while ce - cur_s > 4.8:
            lo_t = cur_s + 1.8
            hi_t = min(ce - 0.8, cur_s + 4.4)
            i0 = max(0, int(lo_t * sr))
            i1 = min(len(audio), int(hi_t * sr))
            if i1 - i0 > win_s * 2:
                buf = audio[i0:i1]
                sq = np.concatenate(([0.0], np.cumsum(buf.astype(np.float64) ** 2)))
                starts = np.arange(0, len(buf) - win_s + 1, hop_s)
                rms_loc = sq[starts + win_s] - sq[starts]
                best_k = int(np.argmin(rms_loc))
                split_t = lo_t + (starts[best_k] + win_s * 0.5) / sr
            else:
                split_t = cur_s + 3.2
            merged.append((cur_s, round(split_t, 3)))
            cur_s = round(split_t + 0.02, 3)
        merged.append((cur_s, ce))

    # Loại bỏ các tiếng trống/nổ ngắn (< 0.32s) không có năng lượng formant giọng người (320Hz-2600Hz)
    formant_sig = _band_filter(audio, sr, lambda f: (f >= 320.0) & (f <= 2600.0))

    filtered_merged: list[tuple[float, float]] = []
    for cs, ce in merged:
        dur = ce - cs
        if dur < 0.16:
            continue
        if dur < 0.32:
            i0 = max(0, int(cs * sr))
            i1 = min(len(audio), int(ce * sr))
            if i1 > i0 + 32:
                full_e = float(np.mean(audio[i0:i1] ** 2)) + 1e-10
                form_e = float(np.mean(formant_sig[i0:i1] ** 2))
                if form_e < full_e * 0.10:
                    continue
        filtered_merged.append((cs, ce))

    return filtered_merged or merged


def _detect_language_from_islands(
    model,
    audio: np.ndarray,
    sr: int,
    islands: list[tuple[float, float]],
) -> str:
    longest = sorted(islands, key=lambda x: x[1] - x[0], reverse=True)[:5]
    pieces = [audio[int(s * sr) : int(e * sr)] for s, e in longest]
    if not pieces:
        return "zh"
    sample = np.concatenate(pieces)[: 30 * sr]
    _, info = model.transcribe(sample, vad_filter=False, beam_size=2)
    return getattr(info, "language", None) or "zh"


def _score_decoded_segments(segs: list) -> tuple[int, float, float]:
    """Đánh giá độ tin cậy của kết quả Whisper trên 1 cụm thoại: (valid_chars, mean_prob, quality_score)."""
    total_chars = 0
    weighted_prob = 0.0
    word_count = 0
    for s in segs:
        txt = (getattr(s, "text", "") or "").strip()
        if not txt or HALLUCINATION_RE.search(txt):
            continue
        avg_lp = float(getattr(s, "avg_logprob", 0.0))
        comp_ratio = float(getattr(s, "compression_ratio", 1.0))
        if avg_lp < -0.92 or comp_ratio > 1.95:
            continue
        norm = re.sub(r"[\W_]+", "", txt)
        if not norm:
            continue
        total_chars += len(norm)
        words = list(getattr(s, "words", None) or [])
        if words:
            for w in words:
                weighted_prob += float(getattr(w, "probability", 0.5))
                word_count += 1
        else:
            weighted_prob += float(np.clip(np.exp(avg_lp), 0.1, 1.0))
            word_count += 1

    if total_chars == 0 or word_count == 0:
        return 0, 0.0, 0.0
    mean_prob = weighted_prob / max(1, word_count)
    score = mean_prob * float(np.log1p(total_chars))
    return total_chars, mean_prob, score


def _count_linguistic_units(text: str) -> tuple[int, bool]:
    """Đếm số đơn vị ngôn ngữ (số chữ Hán/Nhật/Hàn hoặc số từ Latin) để ngắt câu vừa nhịp thở."""
    clean = (text or "").strip()
    cjk_chars = len(_CJK_CHAR_RE.findall(clean))
    if cjk_chars >= 2:
        return cjk_chars, True
    latin_words = [w for w in re.split(r"\s+", re.sub(r"[^\w\s'-]", " ", clean)) if w]
    return len(latin_words), False


def _split_words_into_clauses(words: list) -> list[list]:
    """Tách danh sách word-timestamps thành các câu thoại khớp nhịp nói & nhịp ngắt hơi tự nhiên."""
    if not words:
        return []

    clusters: list[list] = [[words[0]]]
    total = len(words)

    for idx in range(1, total):
        w = words[idx]
        cur = clusters[-1]
        prev_w = cur[-1]

        gap = float(w.start) - float(prev_w.end)
        cur_dur = max(0.0, float(prev_w.end) - float(cur[0].start))
        cur_text = "".join(str(x.word) for x in cur).strip()
        prev_token = str(prev_w.word or "").rstrip()
        last_ch = prev_token[-1] if prev_token else ""
        rem_words = total - idx
        rem_dur = max(0.0, float(words[-1].end) - float(w.start))
        units, is_cjk = _count_linguistic_units(cur_text)

        should_split = False
        # 1. Khoảng ngắt hơi rõ rệt giữa 2 từ (> 0.36s)
        if gap > 0.36:
            should_split = True
        # 2. Dấu kết thúc câu (. ! ? 。 ！ ？)
        elif last_ch in _SENTENCE_END_PUNCT and (cur_dur >= 0.70 or gap >= 0.08) and rem_dur >= 0.28:
            should_split = True
        # 3. Dấu phẩy / ngắt vế (, ， 、 ;) khi vế hiện tại đã đủ dài cho 1 dòng phụ đề lồng tiếng
        elif (
            last_ch in _CLAUSE_PUNCT
            and rem_words >= 2
            and rem_dur >= 0.45
            and (cur_dur >= 2.25 or (is_cjk and units >= 13) or (not is_cjk and units >= 9))
        ):
            should_split = True
        # 4. Câu nói liền không dấu nhưng có nhịp lấy hơi nhẹ (>= 0.18s) khi câu đã dài
        elif (
            gap >= 0.18
            and rem_words >= 2
            and rem_dur >= 0.50
            and (cur_dur >= 3.40 or (is_cjk and units >= 18) or (not is_cjk and units >= 12))
        ):
            should_split = True

        if should_split:
            clusters.append([w])
        else:
            cur.append(w)

    return clusters


def _snap_bounds_to_vocal_energy(
    vocal_clean: np.ndarray,
    sr: int,
    raw_start: float,
    raw_end: float,
    first_word_end: Optional[float] = None,
    last_word_start: Optional[float] = None,
    min_floor: float = 0.0,
    max_ceil: Optional[float] = None,
) -> tuple[float, float]:
    """Bám sát điểm phát âm thực tế ở độ phân giải 5ms trên dải tần giọng người (180Hz-3800Hz):
    - Loại bỏ hiện tượng Whisper bắt sớm vào nhạc dạo / tiếng thở trước khi nhân vật cất tiếng.
    - Loại bỏ hiện tượng kéo dài đuôi phụ đề sau khi nhân vật đã dứt lời."""
    total_dur = len(vocal_clean) / max(1, sr)
    if total_dur <= 0.0 or raw_end <= raw_start:
        return raw_start, raw_end

    ceil_t = total_dur if max_ceil is None else min(total_dur, max_ceil)
    s0 = max(0.0, min_floor, raw_start)
    e0 = min(ceil_t, max(s0 + 0.16, raw_end))

    # Phân tích cửa sổ có thêm 80ms biên để đo nền nhiễu chính xác
    ctx_s = max(0.0, s0 - 0.08)
    ctx_e = min(total_dur, e0 + 0.08)
    i_ctx_s = int(ctx_s * sr)
    i_ctx_e = int(ctx_e * sr)
    if i_ctx_e - i_ctx_s < int(0.06 * sr):
        return s0, e0

    win_len = max(1, int(0.015 * sr))  # 15ms frame
    hop = max(1, int(0.005 * sr))      # 5ms step
    buf = vocal_clean[i_ctx_s:i_ctx_e]
    if len(buf) < win_len:
        return s0, e0

    # Fast vectorized RMS envelope via cumulative sum of squares
    sq = np.concatenate(([0.0], np.cumsum(buf.astype(np.float64) ** 2)))
    starts = np.arange(0, len(buf) - win_len + 1, hop)
    rms = np.sqrt((sq[starts + win_len] - sq[starts]) / win_len)
    frame_times = ctx_s + (starts + win_len * 0.5) / sr

    in_seg = (frame_times >= s0) & (frame_times <= e0)
    if not np.any(in_seg):
        return s0, e0

    seg_rms = rms[in_seg]
    peak_rms = float(np.percentile(seg_rms, 95))
    if peak_rms < 0.0018:
        return s0, e0

    noise_floor = float(np.percentile(rms, 15))
    onset_thr = max(0.0022, noise_floor * 2.05, peak_rms * 0.13)
    offset_thr = max(0.0019, noise_floor * 1.85, peak_rms * 0.10)

    # 1. Snap Onset (đầu câu): quét trong vùng [s0, max_onset_search]
    max_onset_t = e0 - 0.12
    if first_word_end is not None:
        max_onset_t = min(max_onset_t, max(s0 + 0.06, first_word_end - 0.07))

    snapped_s = s0
    if max_onset_t > s0 + 0.03:
        cand_mask = (frame_times >= s0) & (frame_times <= max_onset_t)
        cand_idx = np.where(cand_mask)[0]
        if len(cand_idx) >= 2:
            # Yêu cầu 2 frame liên tiếp (10ms) vượt ngưỡng giọng nói để không bắt nhầm tiếng click/nhạc
            active = rms[cand_idx] >= onset_thr
            consec = np.where(active[:-1] & active[1:])[0]
            if len(consec) > 0:
                true_onset = float(frame_times[cand_idx[int(consec[0])]])
                # Cho phép lùi sớm tối đa 25ms trước nguyên âm đầu để giữ phụ âm bật hơi tự nhiên
                snapped_s = max(s0, min(max_onset_t, true_onset - 0.025))

    # 2. Snap Offset (cuối câu): quét ngược trong vùng [min_offset_search, e0]
    min_offset_t = snapped_s + 0.14
    if last_word_start is not None:
        min_offset_t = max(min_offset_t, min(e0 - 0.06, last_word_start + 0.08))

    snapped_e = e0
    if e0 > min_offset_t + 0.03:
        tail_mask = (frame_times >= min_offset_t) & (frame_times <= e0)
        tail_idx = np.where(tail_mask)[0]
        if len(tail_idx) >= 2:
            active_tail = rms[tail_idx] >= offset_thr
            consec_tail = np.where(active_tail[:-1] & active_tail[1:])[0]
            if len(consec_tail) > 0:
                true_offset = float(frame_times[tail_idx[int(consec_tail[-1]) + 1]])
                snapped_e = min(ceil_t, max(min_offset_t, min(e0, true_offset + 0.045)))

    snapped_s = max(min_floor, snapped_s)
    snapped_e = max(snapped_s + 0.18, min(ceil_t, snapped_e))
    return snapped_s, snapped_e


def _encode_adts_aac_16k(wav_path: Path, aac_path: Path) -> bytes:
    if not (aac_path.exists() and aac_path.stat().st_size > 256 and aac_path.stat().st_mtime >= wav_path.stat().st_mtime):
        cmd = [
            "ffmpeg",
            "-y",
            "-v",
            "quiet",
            "-threads",
            "0",
            "-i",
            str(wav_path),
            "-c:a",
            "aac",
            "-b:a",
            "32k",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-f",
            "adts",
            str(aac_path),
        ]
        res = subprocess.run(cmd, capture_output=True, env=get_subprocess_env())
        if res.returncode != 0 or not aac_path.exists():
            raise RuntimeError("Không thể nén luồng ADTS AAC 16kHz.")
    return aac_path.read_bytes()


def _parse_adts_frames(adts_bytes: bytes) -> list[tuple[int, int]]:
    frames: list[tuple[int, int]] = []
    n = len(adts_bytes)
    pos = 0
    while pos + 7 <= n:
        if adts_bytes[pos] != 0xFF or (adts_bytes[pos + 1] & 0xF0) != 0xF0:
            pos += 1
            continue
        frame_len = (
            ((adts_bytes[pos + 3] & 0x03) << 11)
            | (adts_bytes[pos + 4] << 3)
            | ((adts_bytes[pos + 5] >> 5) & 0x07)
        )
        if frame_len < 7 or pos + frame_len > n:
            break
        frames.append((pos, frame_len))
        pos += frame_len
    return frames


def _extract_json_list_fast(raw: str) -> list[dict]:
    txt = (raw or "").strip()
    txt = re.sub(r"^```(?:json)?\s*", "", txt, flags=re.IGNORECASE)
    txt = re.sub(r"\s*```$", "", txt)
    try:
        parsed = json.loads(txt)
        if isinstance(parsed, list):
            return parsed
    except Exception:
        pass
    i0 = txt.find("[")
    i1 = txt.rfind("]")
    if i0 >= 0 and i1 > i0:
        parsed = json.loads(txt[i0 : i1 + 1])
        if isinstance(parsed, list):
            return parsed
    raise ValueError("Invalid Gemini STT JSON array")


# Hạn mức theo phút tự mở lại sau 60 giây; quá mốc này coi như hết lượt trong ngày -> để Whisper nghe
GEMINI_QUOTA_PATIENCE_SEC = 75.0


def _try_gemini_adts_batch_stt(
    wav_path: Path,
    aac_path: Path,
    islands: list[tuple[float, float]],
    language: str,
    settings: dict,
    progress_cb: Callable[[int, str], None] | None = None,
) -> tuple[dict[int, str], list[int], Optional[str]]:
    """Turbo 1-Hour Cloud Audio STT using O(1) ADTS 16kHz 32kbps frame slicing (36 clips/batch x 4 workers).
    Returns (transcribed_by_island_idx, missed_island_indices, resolved_lang).
    Cụm Gemini trả rỗng hoặc bỏ sót nằm trong missed để Whisper nghe lại; resolved_lang là None nếu chưa rõ."""
    api_key = (settings.get("gemini_api_key") or "").strip()
    pref_model = (settings.get("gemini_model") or "gemini-3.5-flash-lite").strip()
    adts_bytes = _encode_adts_aac_16k(wav_path, aac_path)
    frames = _parse_adts_frames(adts_bytes)
    if not frames:
        return {}, list(range(len(islands))), (language if language not in ("auto", "", None) else None)

    frame_sec = 1024.0 / 16000.0  # 0.064s per ADTS packet
    chain = [pref_model]
    if "neon" in pref_model.lower():
        chain.extend(["gemini-4-helium", "gemini-helium"])
    elif "helium" in pref_model.lower() and pref_model.lower() != "gemini-helium":
        chain.append("gemini-helium")
    chain.extend(["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-2.5-flash-lite"])
    models: list[str] = []
    for m in chain:
        mc = (m or "").strip()
        if mc and mc not in models and mc != "gemini-2.5-flash":
            models.append(mc)

    # Chỉ gợi ý: ép sai ngôn ngữ khiến Gemini trả rỗng hàng loạt
    lang_hint = "detect it" if language in ("auto", "", None) else f"probably {language}, but follow the audio"
    prompt_hdr = (
        f"Transcribe EVERY numbered audio clip VERBATIM in its ORIGINAL spoken language ({lang_hint}).\n"
        "- Do NOT translate into another language. Do NOT invent or summarize words.\n"
        "- Use the normal script of that language: Japanese in kanji + kana, Korean in Hangul. Never romaji, pinyin or another language.\n"
        "- Write only the words heard INSIDE each clip, never words of the clip before or after it.\n"
        '- Return one item for EVERY idx, also when "text" is "".\n'
        "- Write swearing and intimate words exactly as spoken: never censor them, never use ***.\n"
        "- Keep short spoken interjections accurate (e.g. 啊, 嗯, 好的, 二哥, はい, yeah).\n"
        "- Clips are consecutive lines from the same video so keep proper nouns consistent.\n"
        '- If a clip contains ONLY background music/SFX/silence with NO human voice, set "text" to "".\n'
        'Return ONLY a valid JSON array: [{"idx": 0, "text": "..."}].'
    )

    # Gom lô theo cả số cụm và tổng thời lượng thoại (<=120s) cho tối đa 6 luồng HTTP/2. Lô càng dài Gemini càng dễ
    # bỏ đoạn hoặc lệch số; chỉ video rất dài mới cần lô lớn để đỡ tốn lượt gọi
    batch_size = max(10, min(56 if len(islands) >= 240 else 28, -(-len(islands) // 4)))
    max_batch_sec = 120.0
    batches: list[list[tuple[int, tuple[float, float]]]] = []
    cur_batch: list[tuple[int, tuple[float, float]]] = []
    cur_sec = 0.0
    for idx_i, (cs, ce) in enumerate(islands):
        dur = max(0.2, ce - cs)
        if cur_batch and (len(cur_batch) >= batch_size or cur_sec + dur > max_batch_sec):
            batches.append(cur_batch)
            cur_batch = []
            cur_sec = 0.0
        cur_batch.append((idx_i, (cs, ce)))
        cur_sec += dur
    if cur_batch:
        batches.append(cur_batch)

    cooldown_lock = threading.Lock()
    model_cooldowns: dict[str, float] = {}
    quota_since: Optional[float] = None
    done_batches = 0
    done_clips = 0
    transcribed_map: dict[int, str] = {}

    def _slice_adts_b64(cs: float, ce: float) -> str:
        pad_s = max(0.0, cs - 0.08)
        pad_e = max(pad_s + 0.16, ce + 0.16)
        f0 = max(0, min(len(frames) - 1, int(pad_s / frame_sec)))
        f1 = max(f0 + 1, min(len(frames), int(np.ceil(pad_e / frame_sec)) + 1))
        off0 = frames[f0][0]
        off1 = frames[f1 - 1][0] + frames[f1 - 1][1]
        return base64.b64encode(adts_bytes[off0:off1]).decode("ascii")

    def _run_chunk(client: httpx.Client, chunk: list[tuple[int, tuple[float, float]]]) -> dict[int, str]:
        nonlocal quota_since
        parts: list[dict] = [{"text": prompt_hdr}]
        for loc_i, (_, (cs, ce)) in enumerate(chunk):
            parts.append({"text": f"Clip idx={loc_i} ({max(0.2, ce - cs):.1f}s):"})
            parts.append({"inlineData": {"mimeType": "audio/aac", "data": _slice_adts_b64(cs, ce)}})

        last_err: Optional[Exception] = None
        dead_models: set[str] = set()
        tries_by_model: dict[str, int] = {}

        while True:
            active = [
                m
                for m in models
                if m not in dead_models and tries_by_model.get(m, 0) < (5 if "flash" in m.lower() else 2)
            ]
            if not active:
                break

            with cooldown_lock:
                now = time.monotonic()
                if quota_since is not None and now - quota_since > GEMINI_QUOTA_PATIENCE_SEC:
                    raise RuntimeError("Gemini hết lượt (429)")
                ready = [m for m in active if model_cooldowns.get(m, 0.0) <= now]
                if ready:
                    model_id = ready[0]
                    wait_now = 0.0
                else:
                    model_id = min(active, key=lambda m: model_cooldowns.get(m, 0.0))
                    wait_now = max(0.0, model_cooldowns.get(model_id, 0.0) - now)
                    if quota_since is not None and (now + wait_now) - quota_since > GEMINI_QUOTA_PATIENCE_SEC:
                        raise RuntimeError("Gemini hết lượt (429)")

            if wait_now > 0:
                time.sleep(wait_now)
                continue

            attempt = tries_by_model.get(model_id, 0)
            tries_by_model[model_id] = attempt + 1
            gen_cfg = (
                {"temperature": 0, "responseMimeType": "application/json"}
                if "flash" in model_id.lower()
                else {"temperature": 0}
            )
            body = {"contents": [{"role": "user", "parts": parts}], "generationConfig": gen_cfg}
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent?key={api_key}"

            try:
                resp = client.post(url, json=body)
            except Exception as exc:
                last_err = exc
                time.sleep(min(10.0, 1.4 * (1.7 ** attempt)))
                continue

            if 200 <= resp.status_code < 300:
                with cooldown_lock:
                    quota_since = None
                    model_cooldowns.pop(model_id, None)
                cand = (resp.json().get("candidates") or [{}])[0]
                cand_parts = (cand.get("content") or {}).get("parts", [])
                raw_out = "".join(p.get("text", "") for p in cand_parts)
                arr = _extract_json_list_fast(raw_out)
                out: dict[int, str] = {}
                for it in arr:
                    li = it.get("idx")
                    if isinstance(li, int) and 0 <= li < len(chunk):
                        out[chunk[li][0]] = str(it.get("text") or "").strip()
                return out

            resp_txt = resp.text or ""
            last_err = RuntimeError(f"Gemini HTTP {resp.status_code}")
            if (
                resp.status_code == 400
                and "flash" not in model_id.lower()
                and "api key" not in resp_txt.lower()
                and len(models) > 1
            ):
                dead_models.add(model_id)
                continue
            if resp.status_code == 404 or (resp.status_code == 429 and "perday" in resp_txt.lower()):
                dead_models.add(model_id)
                continue
            if resp.status_code not in (429, 500, 502, 503, 504):
                raise last_err

            delay = min(28.0, (2.6 * (1.85 ** attempt)) if resp.status_code == 429 else (1.3 * (1.7 ** attempt)))
            with cooldown_lock:
                now2 = time.monotonic()
                if resp.status_code == 429:
                    quota_since = quota_since or now2
                model_cooldowns[model_id] = max(model_cooldowns.get(model_id, 0.0), now2 + delay)

        raise last_err or RuntimeError("Gemini STT batch failed")

    limits = httpx.Limits(max_connections=10, max_keepalive_connections=8)
    with httpx.Client(timeout=120.0, limits=limits) as client:
        halvings = 40

        def _listen(chunk: list[tuple[int, tuple[float, float]]], first: bool = True) -> None:
            """Một đoạn bị chặn (lời nhạy cảm) làm hỏng câu trả lời của cả lô: chia đôi dần tới khi chỉ còn đúng đoạn đó.
            Đoạn không nghe được thì Whisper trên máy lo, bộ đó không kiểm duyệt."""
            nonlocal halvings
            try:
                res = _run_chunk(client, chunk)
                with cooldown_lock:
                    transcribed_map.update(res)
            except Exception as err:
                msg = str(err)
                if "429" in msg or any(f"HTTP {c}" in msg for c in (400, 401, 403)):
                    return
                halvings -= 1
                if halvings < 0 or not (len(chunk) > 1 if isinstance(err, ValueError) else first and len(chunk) > 6):
                    return
                mid = len(chunk) // 2
                _listen(chunk[:mid], False)
                _listen(chunk[mid:], False)

        def _worker_batch(chunk: list[tuple[int, tuple[float, float]]]) -> None:
            nonlocal done_batches, done_clips
            try:
                _listen(chunk)
            finally:
                with cooldown_lock:
                    done_batches += 1
                    done_clips = min(len(islands), done_clips + len(chunk))
                    if progress_cb:
                        pct = int(18 + (done_batches / max(1, len(batches))) * 56)
                        progress_cb(pct, f"Đang nghe AI Turbo AAC 16kHz ({done_clips}/{len(islands)} cụm thoại)...")

        workers = min(6, max(1, len(batches)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            list(pool.map(_worker_batch, batches))

            # Nghe cả lô, Gemini đôi khi chép luôn lời của đoạn kế bên. Chữ dày quá mức người nói được
            # thì hỏi lại riêng đoạn đó; hỏi riêng thì không còn gì để chép lẫn.
            crowded = [i for i, t in transcribed_map.items() if _too_dense(t, islands[i])][:12]
            if quota_since is not None:
                crowded = []  # đang hết lượt thì đừng đợi thêm

            def _ask_alone(i: int) -> None:
                try:
                    text = _run_chunk(client, [(i, islands[i])]).get(i)
                except Exception:
                    return
                if text and len(text) < len(transcribed_map[i]):
                    transcribed_map[i] = text

            list(pool.map(_ask_alone, crowded))

    transcribed_map = {i: t for i, t in transcribed_map.items() if t}
    missed = [i for i in range(len(islands)) if i not in transcribed_map]
    resolved_lang = detect_text_language(" ".join(transcribed_map.values())) or (
        language if language not in ("auto", "", None) else None
    )
    return transcribed_map, missed, resolved_lang


def _too_dense(text: str, island: tuple[float, float]) -> bool:
    """Hơn 12 chữ Hán mỗi giây là nhanh hơn người nói được."""
    units = len(_CJK_CHAR_RE.findall(text or ""))
    return units >= 10 and units / max(0.2, island[1] - island[0]) > 12


def _drop_prompt_echo(segments: list[Segment], prompt: Optional[str]) -> list[Segment]:
    """Gặp đoạn chỉ có nhạc, Whisper hay chép lại chính câu gợi ý (initial_prompt) thành lời thoại."""
    hint = _bare(prompt or "")
    return [s for s in segments if len(_bare(s.source_text)) < 5 or _bare(s.source_text) not in hint]


def _without_subtitled(
    pending: list[int], islands: list[tuple[float, float]], ocr_segs: list[Segment]
) -> list[int]:
    """Bỏ các cụm mà phụ đề trên hình đã phủ quá nửa: bước ghép lấy chữ từ đó, Whisper nghe lại chỉ tốn giờ."""
    left = []
    for i in pending:
        cs, ce = islands[i]
        covered = sum(max(0.0, min(ce, o.end) - max(cs, o.start)) for o in ocr_segs)
        if covered < 0.5 * (ce - cs):
            left.append(i)
    return left


def transcribe_video(
    project_dir: Path,
    language: str = "zh",
    whisper_model: str | None = None,
    log: Callable[[str], None] | None = None,
    progress_cb: Callable[[int, str], None] | None = None,
    ocr_hint: Callable[[], list[Segment]] | None = None,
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
    device, _ = detect_whisper_device()
    sr, audio = _load_pcm16_mono_float(wav_path)
    total_dur = len(audio) / max(1, sr)

    if log:
        log(f"Đang lọc dải tần giọng nói 180Hz–3800Hz & dò VAD kép trên {device.upper()}...")
    vocal_clean, vocal_boosted = _build_vocal_signals(audio, sr)
    islands = _detect_speech_islands(audio, sr, vocal_boosted=vocal_boosted)

    gemini_key = (settings.get("gemini_api_key") or "").strip()
    provider_pref = (settings.get("translation_provider") or "auto").strip().lower()
    use_gemini_turbo = (
        bool(gemini_key)
        and provider_pref in ("auto", "gemini")
        and device == "cpu"
        and (len(islands) >= 14 or total_dur >= 75.0)
    )

    gemini_map: dict[int, str] = {}
    pending_island_indices = list(range(len(islands)))
    lang_arg = None if language in ("auto", "", None) else language

    if use_gemini_turbo:
        if log:
            log(f"Kích hoạt Turbo ADTS AAC 16kHz (tối đa 4 lô song song) cho {len(islands)} cụm thoại...")
        try:
            aac_path = project_dir / "source_16k.aac"
            gemini_map, missed_indices, detected_lang = _try_gemini_adts_batch_stt(
                wav_path=wav_path,
                aac_path=aac_path,
                islands=islands,
                language=language,
                settings=settings,
                progress_cb=progress_cb,
            )
            if log and lang_arg and detected_lang != lang_arg:
                log(f"Video nói '{detected_lang}', không phải '{lang_arg}' như đã chọn -> dùng '{detected_lang}'.")
            lang_arg = detected_lang
            pending_island_indices = missed_indices
            if log and missed_indices:
                log(f"Gemini bỏ trống {len(missed_indices)}/{len(islands)} cụm -> nghe lại bằng Whisper.")
            # If Gemini succeeded on >= 94% of islands and remaining few are tiny noise bursts, skip loading Whisper
            if gemini_map and len(pending_island_indices) <= max(2, int(len(islands) * 0.05)):
                pending_island_indices = [
                    idx_m for idx_m in pending_island_indices
                    if (islands[idx_m][1] - islands[idx_m][0]) >= 0.45
                ]
        except Exception as gem_exc:
            if log:
                log(f"Chuyển sang Whisper nội bộ do Gemini STT gián đoạn: {gem_exc}")
            gemini_map = {}
            pending_island_indices = list(range(len(islands)))

    if gemini_map and pending_island_indices and ocr_hint:
        try:
            left = _without_subtitled(pending_island_indices, islands, ocr_hint())
        except Exception:
            left = pending_island_indices  # OCR lỗi thì nghe lại như cũ
        if log and len(left) < len(pending_island_indices):
            log(f"{len(pending_island_indices) - len(left)} cụm đã có phụ đề trên hình -> không cần nghe lại.")
        pending_island_indices = left

    model = None
    if pending_island_indices or lang_arg is None:
        if log:
            log(f"Đang nạp mô hình Whisper '{model_name}' (Dense-Packed Beam-5 High Precision)...")
        model, device = _get_whisper_model(model_name)
        if lang_arg is None:
            lang_arg = _detect_language_from_islands(model, audio, sr, islands)

    _PROMPT_BY_LANG = {
        "zh": "以下是简体中文影视配音对话，请准确添加标点符号。",
        "ja": "以下は自然な日本語の会話です。句読点を正確につけてください。",
        "en": "The following is a clear, natural English dialogue with proper punctuation.",
        "ko": "다음은 자연스러운 한국어 대화입니다.",
    }
    initial_prompt = _PROMPT_BY_LANG.get(lang_arg)

    segments: list[Segment] = []
    prev_norms: list[str] = []
    vocal_rescues = 0

    decode_kwargs = dict(
        language=lang_arg,
        initial_prompt=initial_prompt,
        vad_filter=False,
        word_timestamps=True,
        condition_on_previous_text=False,
        compression_ratio_threshold=1.95,
        no_speech_threshold=0.88,
        log_prob_threshold=-0.90,
        beam_size=5,
        best_of=5,
        temperature=(0.0, 0.2),
    )
    rescue_kwargs = dict(decode_kwargs, temperature=0.0)

    whisper_decoded_by_idx: dict[int, tuple[float, float, float, list, bool]] = {}

    if pending_island_indices and model is not None:
        # Dense 24.5s Multi-Island Window Packing: eliminates 90%+ of Whisper 30s Mel zero-padding waste on CPU!
        sep_sec = 0.45
        sep_samples = np.zeros(int(sep_sec * sr), dtype=np.float32)
        max_pack_sec = 24.5
        packed_batches: list[list[int]] = []
        cur_batch: list[int] = []
        cur_dur = 0.0
        for idx_isl in pending_island_indices:
            cs, ce = islands[idx_isl]
            clip_dur = min(total_dur, ce + 0.07) - max(0.0, cs - 0.05)
            if cur_batch and (cur_dur + sep_sec + clip_dur) > max_pack_sec:
                packed_batches.append(cur_batch)
                cur_batch = [idx_isl]
                cur_dur = clip_dur
            else:
                cur_dur += (sep_sec if cur_batch else 0.0) + clip_dur
                cur_batch.append(idx_isl)
        if cur_batch:
            packed_batches.append(cur_batch)

        prog_lock = threading.Lock()
        done_packs = 0
        total_packs = max(1, len(packed_batches))

        def _shift_seg_to_local(s_obj, p_start: float, clip_len: float):
            raw_words = list(getattr(s_obj, "words", None) or [])
            shifted_words = []
            for w in raw_words:
                ws_loc = max(0.0, min(clip_len, float(w.start) - p_start))
                we_loc = max(ws_loc + 0.02, min(clip_len + 0.05, float(w.end) - p_start))
                shifted_words.append(
                    types.SimpleNamespace(
                        word=w.word,
                        start=ws_loc,
                        end=we_loc,
                        probability=float(getattr(w, "probability", 0.85)),
                    )
                )
            txt_loc = "".join(w.word for w in shifted_words).strip() if shifted_words else (s_obj.text or "").strip()
            return types.SimpleNamespace(
                text=txt_loc,
                start=max(0.0, float(s_obj.start) - p_start),
                end=max(0.05, min(clip_len + 0.05, float(s_obj.end) - p_start)),
                avg_logprob=float(getattr(s_obj, "avg_logprob", -0.25)),
                compression_ratio=float(getattr(s_obj, "compression_ratio", 1.0)),
                words=shifted_words,
            )

        def _decode_packed_window(pack_indices: list[int]) -> list[tuple[int, float, float, float, list, bool]]:
            nonlocal done_packs
            if len(pack_indices) == 1:
                idx0 = pack_indices[0]
                cs, ce = islands[idx0]
                a_start = max(0.0, cs - 0.05)
                a_end = min(total_dur, ce + 0.07)
                i_s, i_e = int(a_start * sr), int(a_end * sr)
                audio_slice = audio[i_s:i_e]
                if len(audio_slice) < int(0.16 * sr):
                    return [(idx0, cs, ce, a_start, [], False)]
                raw_iter, _ = model.transcribe(audio_slice, **decode_kwargs)
                chosen_segs = list(raw_iter)
                raw_chars, raw_prob, raw_score = _score_decoded_segments(chosen_segs)
                rescued = False
                vocal_rms = float(np.sqrt(np.mean(vocal_clean[i_s:i_e] ** 2))) if i_e > i_s else 0.0
                if (ce - cs) >= 0.28 and vocal_rms >= 0.0028 and (raw_chars == 0 or raw_prob < 0.50):
                    voc_iter, _ = model.transcribe(vocal_boosted[i_s:i_e], **rescue_kwargs)
                    voc_segs = list(voc_iter)
                    voc_chars, _, voc_score = _score_decoded_segments(voc_segs)
                    if voc_chars > 0 and (raw_chars == 0 or voc_score > raw_score * 1.06):
                        chosen_segs = voc_segs
                        rescued = True
                out_list = [(idx0, cs, ce, a_start, chosen_segs, rescued)]
            else:
                pieces: list[np.ndarray] = []
                meta: list[tuple[int, float, float, float, float, float, int, int]] = []
                cursor_samples = 0
                for k, idx_isl in enumerate(pack_indices):
                    if k > 0:
                        pieces.append(sep_samples)
                        cursor_samples += len(sep_samples)
                    cs, ce = islands[idx_isl]
                    a_start = max(0.0, cs - 0.05)
                    a_end = min(total_dur, ce + 0.07)
                    i_s, i_e = int(a_start * sr), int(a_end * sr)
                    sl = audio[i_s:i_e]
                    p_start = cursor_samples / sr
                    pieces.append(sl)
                    cursor_samples += len(sl)
                    p_end = cursor_samples / sr
                    meta.append((idx_isl, p_start, p_end, a_start, cs, ce, i_s, i_e))

                packed_buf = np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.float32)
                raw_iter, _ = model.transcribe(packed_buf, **decode_kwargs)
                packed_segs = list(raw_iter)

                # Bucket words by midpoint into their exact originating island
                words_by_slot: list[list[tuple[object, object]]] = [[] for _ in meta]
                wordless_by_slot: list[list[object]] = [[] for _ in meta]
                for ps in packed_segs:
                    p_words = list(getattr(ps, "words", None) or [])
                    if p_words:
                        for w in p_words:
                            w_mid = 0.5 * (float(w.start) + float(w.end))
                            best_slot = min(
                                range(len(meta)),
                                key=lambda si: 0.0
                                if (meta[si][1] <= w_mid <= meta[si][2])
                                else min(abs(w_mid - meta[si][1]), abs(w_mid - meta[si][2])),
                            )
                            words_by_slot[best_slot].append((ps, w))
                    else:
                        s_mid = 0.5 * (float(ps.start) + float(ps.end))
                        best_slot = min(
                            range(len(meta)),
                            key=lambda si: 0.0
                            if (meta[si][1] <= s_mid <= meta[si][2])
                            else min(abs(s_mid - meta[si][1]), abs(s_mid - meta[si][2])),
                        )
                        wordless_by_slot[best_slot].append(ps)

                out_list = []
                for si, (idx_isl, p_start, p_end, a_start, cs, ce, i_s, i_e) in enumerate(meta):
                    clip_len = max(0.16, p_end - p_start)
                    chosen_segs = []
                    if words_by_slot[si]:
                        ref_ps = words_by_slot[si][0][0]
                        synth = types.SimpleNamespace(
                            text="".join(w.word for _, w in words_by_slot[si]),
                            start=float(words_by_slot[si][0][1].start),
                            end=float(words_by_slot[si][-1][1].end),
                            avg_logprob=float(getattr(ref_ps, "avg_logprob", -0.25)),
                            compression_ratio=float(getattr(ref_ps, "compression_ratio", 1.0)),
                            words=[w for _, w in words_by_slot[si]],
                        )
                        chosen_segs.append(_shift_seg_to_local(synth, p_start, clip_len))
                    for wl in wordless_by_slot[si]:
                        chosen_segs.append(_shift_seg_to_local(wl, p_start, clip_len))

                    raw_chars, raw_prob, raw_score = _score_decoded_segments(chosen_segs)
                    rescued = False
                    vocal_rms = float(np.sqrt(np.mean(vocal_clean[i_s:i_e] ** 2))) if i_e > i_s else 0.0
                    if (ce - cs) >= 0.28 and vocal_rms >= 0.0028 and (raw_chars == 0 or raw_prob < 0.45):
                        voc_iter, _ = model.transcribe(vocal_boosted[i_s:i_e], **rescue_kwargs)
                        voc_segs = list(voc_iter)
                        voc_chars, _, voc_score = _score_decoded_segments(voc_segs)
                        if voc_chars > 0 and (raw_chars == 0 or voc_score > raw_score * 1.06):
                            chosen_segs = voc_segs
                            rescued = True
                    out_list.append((idx_isl, cs, ce, a_start, chosen_segs, rescued))

            with prog_lock:
                done_packs += 1
                if progress_cb:
                    pct = int(18 + (done_packs / total_packs) * 58)
                    progress_cb(pct, f"Đang nghe Whisper Dense-Packed lô {done_packs}/{total_packs}...")
            return out_list

        workers = 2 if (device == "cpu" and len(packed_batches) >= 2) else 1
        if workers > 1:
            with ThreadPoolExecutor(max_workers=workers) as pool:
                pack_results = list(pool.map(_decode_packed_window, packed_batches))
        else:
            pack_results = [_decode_packed_window(pb) for pb in packed_batches]

        for grp in pack_results:
            for idx_isl, cs, ce, a_start, chosen_segs, rescued in grp:
                whisper_decoded_by_idx[idx_isl] = (cs, ce, a_start, chosen_segs, rescued)

    for idx_isl, (cs, ce) in enumerate(islands):
        if idx_isl in gemini_map:
            g_txt = (gemini_map[idx_isl] or "").strip()
            if not g_txt or HALLUCINATION_RE.search(g_txt):
                continue
            norm = re.sub(r"[\W_]+", "", g_txt)
            if not norm or (prev_norms[-1:] == [norm] and len(norm) <= 4):
                continue
            prev_floor = (segments[-1].end + 0.02) if segments else 0.0
            snapped_s, snapped_e = _snap_bounds_to_vocal_energy(
                vocal_clean=vocal_clean,
                sr=sr,
                raw_start=max(prev_floor, cs),
                raw_end=max(max(prev_floor, cs) + 0.18, ce),
                min_floor=prev_floor,
                max_ceil=max(prev_floor + 0.20, ce + 0.08),
            )
            start = round(max(0.0, snapped_s), 3)
            end = round(max(start + 0.18, snapped_e), 3)
            segments.append(
                Segment(
                    id=uuid.uuid4().hex[:8],
                    index=len(segments) + 1,
                    start=start,
                    end=end,
                    source_text=g_txt,
                    vi_text="",
                )
            )
            prev_norms.append(norm)
            continue

        if idx_isl not in whisper_decoded_by_idx:
            continue
        cs, ce, a_start, chosen_segs, rescued = whisper_decoded_by_idx[idx_isl]
        if rescued:
            vocal_rescues += 1

        for s in chosen_segs:
            txt = (s.text or "").strip()
            if not txt or HALLUCINATION_RE.search(txt):
                continue
            avg_lp = float(getattr(s, "avg_logprob", 0.0))
            comp_ratio = float(getattr(s, "compression_ratio", 1.0))
            if avg_lp < -0.92 or comp_ratio > 1.95:
                continue

            words = list(getattr(s, "words", None) or [])
            if words:
                clusters = _split_words_into_clauses(words)
                for ci, cl in enumerate(clusters):
                    ctext = "".join(w.word for w in cl).strip()
                    ctext = re.sub(r"^[，、,;；：:\s]+", "", ctext).strip()
                    if not ctext or HALLUCINATION_RE.search(ctext):
                        continue
                    mean_wp = sum(float(w.probability) for w in cl) / len(cl)
                    if mean_wp < 0.28 and len(ctext) <= 3:
                        continue
                    norm = re.sub(r"[\W_]+", "", ctext)
                    if not norm:
                        continue
                    if prev_norms[-1:] == [norm] and len(norm) <= 4:
                        continue

                    ws = max(cs - 0.02, a_start + float(cl[0].start))
                    if len(cl) >= 2 and float(cl[-1].end) - float(cl[-2].end) > 1.35:
                        raw_we = float(cl[-2].end) + 0.48
                    else:
                        raw_we = float(cl[-1].end)
                    we = min(ce + 0.08, a_start + raw_we + 0.05)

                    next_bound = ce + 0.08
                    if ci + 1 < len(clusters):
                        next_ws = a_start + float(clusters[ci + 1][0].start)
                        next_bound = min(next_bound, next_ws - 0.02)
                        we = min(we, next_bound)

                    prev_floor = (segments[-1].end + 0.02) if segments else 0.0
                    first_w_end = a_start + float(cl[0].end)
                    last_w_start = a_start + float(cl[-1].start)
                    snapped_s, snapped_e = _snap_bounds_to_vocal_energy(
                        vocal_clean=vocal_clean,
                        sr=sr,
                        raw_start=max(prev_floor, ws),
                        raw_end=max(max(prev_floor, ws) + 0.18, we),
                        first_word_end=first_w_end,
                        last_word_start=last_w_start,
                        min_floor=prev_floor,
                        max_ceil=max(prev_floor + 0.20, next_bound),
                    )

                    start = round(max(0.0, snapped_s), 3)
                    end = round(max(start + 0.18, snapped_e), 3)
                    if segments and start < segments[-1].end + 0.015:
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
                if not norm or (prev_norms[-1:] == [norm] and len(norm) <= 4):
                    continue
                prev_floor = (segments[-1].end + 0.02) if segments else 0.0
                ws = max(prev_floor, cs - 0.02, a_start + float(s.start))
                we = min(ce + 0.08, a_start + float(s.end))
                snapped_s, snapped_e = _snap_bounds_to_vocal_energy(
                    vocal_clean=vocal_clean,
                    sr=sr,
                    raw_start=ws,
                    raw_end=max(ws + 0.18, we),
                    min_floor=prev_floor,
                    max_ceil=max(ws + 0.20, ce + 0.08),
                )
                start = round(max(0.0, snapped_s), 3)
                end = round(max(start + 0.18, snapped_e), 3)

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

    segments = _drop_prompt_echo(segments, initial_prompt)
    segments = split_long_source_segments(segments, vocal_clean=vocal_clean, sr=sr)

    if log:
        extra = f", cứu {vocal_rescues} cụm thoại nhỏ dưới nhạc nền" if vocal_rescues else ""
        log(f"Đã nghe & căn nhịp chuẩn {len(segments)} câu thoại gọn đẹp (ngôn ngữ: {lang_arg}{extra}).")
    return segments, lang_arg


_CLAUSE_TOKEN_RE = re.compile(r"[^。！？；，、.!?;:—–]+[。！？；，、.!?;:—–\"”’')]*")
_CJK_BREAK_WORDS = ("但是", "不过", "因为", "所以", "如果", "虽然", "而且", "然后", "可是", "竟然", "却")
_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_LATIN_BREAK_WORDS = {
    "and", "but", "so", "because", "when", "while", "if", "that", "which", "before", "after",
    "nhưng", "mà", "vì", "nên", "rồi", "khi", "nếu", "để", "thì", "và", "còn", "hoặc",
}


_VI_COMPOUND_PREFIX = {"vậy", "thế", "nhưng", "cho", "bởi", "mặc", "dù", "ngay", "chẳng"}


def ja_breaks(text: str) -> list[tuple[int, int]]:
    """Những chỗ cắt được mà không đứt giữa từ tiếng Nhật: sau dấu câu (0), sau đuôi vế câu (1), sau trợ từ (2),
    luôn với điều kiện chữ kế tiếp là kanji hoặc katakana. Trả về [(vị trí, hạng)]. Giống jaBreaks ở bản điện thoại."""
    out: list[tuple[int, int]] = []
    for i in range(1, len(text)):
        if re.match(r"[。！？!?、，,…」』）]", text[i]):
            continue
        before = text[:i]
        if re.search(r"[。！？!?、，,…]$", before):
            out.append((i, 0))
        elif not re.match(r"[\u4e00-\u9fff\u30a1-\u30fa]", text[i]):
            continue
        elif re.search(r"(?:けど|けれど|から|ので|のに|たら|なら|れば|って|し|て|が|ね|よ)$", before):
            out.append((i, 1))
        elif re.search(r"[はをにでともへや]$", before):
            out.append((i, 2))
    return out


def _split_run_on_clause_py(text: str, target_u: int, hard_max_u: int, is_cjk: bool) -> list[str]:
    clean = re.sub(r"\s+", " ", (text or "")).strip()
    if not clean:
        return []
    grace_max = hard_max_u + 2 if re.search(r"[，、；。！？,;:!?.][\"”’')]*$", clean) else hard_max_u
    if is_cjk:
        u_len = len(re.sub(r"[\W_]+", "", clean))
        if u_len <= grace_max or len(clean) <= grace_max:
            return [clean]
        if _KANA_RE.search(clean):
            half = len(clean) / 2
            spots = [b for b in ja_breaks(clean) if 0.25 * len(clean) <= b[0] <= 0.75 * len(clean)]
            if not spots:
                return [clean]  # thà dài một chút còn hơn đứt giữa từ
            cut = min(spots, key=lambda b: abs(b[0] - half) + 2 * b[1])[0]
            return _split_run_on_clause_py(clean[:cut], target_u, hard_max_u, True) + _split_run_on_clause_py(
                clean[cut:], target_u, hard_max_u, True
            )
        mid = min(target_u, (len(clean) + 1) // 2)
        lo = max(4, int(len(clean) * 0.34))
        hi = min(len(clean) - 4, int(len(clean) * 0.68))
        best_idx = mid
        for tok in _CJK_BREAK_WORDS:
            pos = clean.find(tok, lo, hi + len(tok))
            if lo <= pos <= hi:
                best_idx = pos
                break
        return _split_run_on_clause_py(clean[:best_idx], target_u, hard_max_u, True) + _split_run_on_clause_py(
            clean[best_idx:], target_u, hard_max_u, True
        )

    words = clean.split()
    if len(words) <= grace_max:
        return [clean]
    mid = min(target_u, (len(words) + 1) // 2)
    lo = max(4, int(len(words) * 0.34))
    hi = min(len(words) - 4, int(len(words) * 0.68))
    best_split = mid
    best_dist = 999
    for i in range(lo, hi + 1):
        wn = re.sub(r"[^\w]", "", words[i].lower())
        if wn in _LATIN_BREAK_WORDS:
            prev_wn = re.sub(r"[^\w]", "", words[i - 1].lower())
            cand_i = (i - 1) if (prev_wn in _VI_COMPOUND_PREFIX and i - 1 >= 3) else i
            if abs(cand_i - mid) < best_dist:
                best_dist = abs(cand_i - mid)
                best_split = cand_i
    left = " ".join(words[:best_split])
    right = " ".join(words[best_split:])
    return _split_run_on_clause_py(left, target_u, hard_max_u, False) + _split_run_on_clause_py(
        right, target_u, hard_max_u, False
    )


def split_text_screen_safe(text: str, target_u: int = 12, hard_max_u: int = 18, is_cjk: Optional[bool] = None) -> list[str]:
    clean = re.sub(r"\s+", " ", (text or "")).strip()
    if not clean:
        return []
    use_cjk = bool(_CJK_CHAR_RE.search(clean)) if is_cjk is None else is_cjk
    count_u = (
        (lambda s: len(re.sub(r"[\W_]+", "", s)))
        if use_cjk
        else (lambda s: len([w for w in s.split() if w]))
    )
    total_u = count_u(clean)
    if total_u <= hard_max_u:
        has_inner_end = bool(re.search(r"[。！？.!?]\s*[^\s。！？.!?]", clean))
        if not has_inner_end or total_u < int(hard_max_u * 0.72):
            return [clean]

    raw_pieces = [m.group(0).strip() for m in _CLAUSE_TOKEN_RE.finditer(clean) if m.group(0).strip()] or [clean]
    expanded: list[str] = []
    for p in raw_pieces:
        expanded.extend(_split_run_on_clause_py(p, target_u, hard_max_u, use_cjk))

    merged: list[str] = []
    sep = "" if use_cjk else " "
    for piece in expanded:
        if not merged:
            merged.append(piece)
            continue
        prev = merged[-1]
        pu, cu = count_u(prev), count_u(piece)
        ends_strong = bool(re.search(r"[。！？.!?][\"”’')]*$", prev))
        ends_punct = bool(re.search(r"[。！？；，、.!?;:,][\"”’')]*$", prev))
        min_strong = 7 if use_cjk else 5
        if pu + cu <= target_u and not (ends_strong and pu >= min_strong):
            merged[-1] = f"{prev}{sep}{piece}".strip()
        elif (not ends_punct) and cu <= (3 if use_cjk else 2) and pu + cu <= hard_max_u + 2:
            merged[-1] = f"{prev}{sep}{piece}".strip()
        else:
            merged.append(piece)
    return [x for x in merged if x]


def split_long_source_segments(
    segments: list[Segment],
    vocal_clean: Optional[np.ndarray] = None,
    sr: int = 16000,
) -> list[Segment]:
    """Tách các câu thoại gốc dài nhiều vế thành từng thẻ phụ đề 1-2 dòng khớp điểm lặng hơi thực tế."""
    if not segments:
        return segments
    out: list[Segment] = []
    for seg in segments:
        src = (seg.source_text or "").strip()
        dur = max(0.20, seg.end - seg.start)
        is_cjk = bool(_CJK_CHAR_RE.search(src))
        # Cùng một ý, tiếng Nhật cần gấp rưỡi số chữ của tiếng Trung
        is_ja = bool(_KANA_RE.search(src))
        target_u = 22 if is_ja else 13 if is_cjk else 10
        hard_max_u = 34 if is_ja else 19 if is_cjk else 14
        max_parts = max(1, int((dur + 0.02) // 0.55))
        if not src or max_parts <= 1:
            out.append(seg.model_copy())
            continue

        clauses = split_text_screen_safe(src, target_u=target_u, hard_max_u=hard_max_u, is_cjk=is_cjk)
        while len(clauses) > max_parts and len(clauses) > 1:
            best_i = min(range(len(clauses) - 1), key=lambda i: len(clauses[i]) + len(clauses[i + 1]))
            sep = "" if is_cjk else " "
            clauses[best_i : best_i + 2] = [f"{clauses[best_i]}{sep}{clauses[best_i + 1]}".strip()]
        if len(clauses) <= 1:
            out.append(seg.model_copy())
            continue

        weights = [
            max(2, len(re.sub(r"[\W_]+", "", c)) if is_cjk else len(c.split()))
            + (1.1 if re.search(r"[。！？.!?]$", c) else 0.3)
            for c in clauses
        ]
        tot_w = sum(weights)
        usable_dur = max(0.25 * len(clauses), dur - 0.02 * (len(clauses) - 1))
        cur_s = seg.start

        for idx_c, clause in enumerate(clauses):
            is_last = idx_c == len(clauses) - 1
            if is_last:
                seg_e = max(cur_s + 0.20, seg.end)
            else:
                raw_b = cur_s + usable_dur * (weights[idx_c] / tot_w)
                min_b = cur_s + 0.22
                max_b = max(min_b, seg.end - 0.22 * (len(clauses) - 1 - idx_c))
                if vocal_clean is not None and len(vocal_clean) > 0:
                    seg_e = _find_local_silence_split(vocal_clean, sr, raw_b, min_b, max_b)
                else:
                    seg_e = round(max(min_b, min(max_b, raw_b)), 3)
            cp = seg.model_copy()
            cp.id = seg.id if idx_c == 0 else uuid.uuid4().hex[:8]
            cp.start = round(cur_s, 3)
            cp.end = round(max(cur_s + 0.20, seg_e), 3)
            cp.source_text = clause
            cp.vi_text = ""
            cp.tts_file = None
            cp.tts_duration = 0.0
            cp.applied_tempo = 1.0
            cp.overflow = False
            out.append(cp)
            cur_s = round(seg_e + 0.02, 3)

    for idx_f, s_f in enumerate(out, start=1):
        s_f.index = idx_f
    return out


def _find_local_silence_split(
    vocal_clean: np.ndarray,
    sr: int,
    target_t: float,
    min_t: float,
    max_t: float,
) -> float:
    """Tìm điểm lặng hơi thực tế gần mốc chuyển phụ đề OCR để chia câu thoại liên tục thật tự nhiên."""
    lo = max(min_t, target_t - 0.20)
    hi = min(max_t, target_t + 0.20)
    if hi <= lo + 0.03 or len(vocal_clean) == 0:
        return max(min_t, min(max_t, target_t))
    i0 = max(0, int(lo * sr))
    i1 = min(len(vocal_clean), int(hi * sr))
    win = max(1, int(0.015 * sr))
    hop = max(1, int(0.005 * sr))
    if i1 - i0 <= win:
        return max(min_t, min(max_t, target_t))
    buf = vocal_clean[i0:i1]
    sq = np.concatenate(([0.0], np.cumsum(buf.astype(np.float64) ** 2)))
    starts = np.arange(0, len(buf) - win + 1, hop)
    rms = np.sqrt((sq[starts + win] - sq[starts]) / win)
    best_idx = int(np.argmin(rms))
    best_t = lo + (starts[best_idx] + win * 0.5) / sr
    return round(max(min_t, min(max_t, best_t)), 3)


def _bare(text: str) -> str:
    return re.sub(r"[\W_]+", "", text or "").lower()


def _shared_chars(a: str, b: str) -> int:
    return sum(m.size for m in difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks())


def _same_words(ocr: list[Segment], heard: Segment) -> bool:
    """Chữ trên hình có thể là tiêu đề, logo hoặc phụ đề tiếng khác: chỉ thay lời nghe được khi hai bên giống nhau."""
    shown, said = "".join(_bare(o.source_text) for o in ocr), _bare(heard.source_text)
    return _shared_chars(shown, said) >= 0.5 * min(len(shown), len(said))


def _captions_match_speech(audio_segs: list[Segment], ocr_segs: list[Segment]) -> bool:
    """Chữ trên hình có đúng là phụ đề của lời đang nói không (không phải biển hiệu, phụ đề song ngữ hay tiếng khác)."""
    heard = shared = lines = 0
    shown: dict[str, int] = {}
    for a in audio_segs:
        near = [o for o in ocr_segs if min(a.end, o.end) - max(a.start, o.start) > 0.1]
        text = _bare(a.source_text)
        if not near or not text:
            continue
        lines += 1
        heard += len(text)
        shared += _shared_chars(text, "".join(_bare(o.source_text) for o in near))
        shown.update((o.id, len(_bare(o.source_text))) for o in near)
    return lines >= 4 and shared >= 0.6 * heard and sum(shown.values()) <= 1.6 * heard


def _captions_first(
    audio_segs: list[Segment], ocr_segs: list[Segment], vocal_clean: np.ndarray, sr: int
) -> list[Segment]:
    """Phụ đề đã khớp lời nói thì nó là kịch bản: giữ đủ từng dòng, giọng nói chỉ để chỉnh mốc giờ và bù câu không có phụ đề."""
    out: list[Segment] = []
    for i, o in enumerate(ocr_segs):
        prev_end = ocr_segs[i - 1].end if i else 0.0
        next_start = ocr_segs[i + 1].start if i + 1 < len(ocr_segs) else o.end + 0.3
        starts = [a.start for a in audio_segs if abs(a.start - o.start) <= 0.3]
        ends = [a.end for a in audio_segs if abs(a.end - o.end) <= 0.3]
        start = min(starts, key=lambda t: abs(t - o.start), default=o.start)
        end = min(ends, key=lambda t: abs(t - o.end), default=o.end)
        # Hai dòng liền nhau trong một hơi nói: cắt ở chỗ lặng nhất quanh lúc đổi chữ
        if not starts and i and o.start - prev_end <= 0.1 and len(vocal_clean):
            start = _find_local_silence_split(vocal_clean, sr, o.start, o.start - 0.2, o.start + 0.2)
        if not ends and next_start - o.end <= 0.1 and len(vocal_clean):
            end = _find_local_silence_split(vocal_clean, sr, next_start, next_start - 0.2, next_start + 0.2)
        line = o.model_copy()
        line.start, line.end = round(start, 3), round(max(start + 0.25, end), 3)
        out.append(line)

    for a in audio_segs:
        covered = sum(max(0.0, min(a.end, o.end) - max(a.start, o.start)) for o in ocr_segs)
        if covered >= 0.4 * (a.end - a.start):
            continue
        text = _bare(a.source_text)
        near = "".join(_bare(o.source_text) for o in ocr_segs if o.start < a.end + 1.5 and o.end > a.start - 1.5)
        if text and _shared_chars(text, near) < 0.7 * len(text):
            out.append(a.model_copy())
    return out


def align_audio_with_ocr_segments(
    audio_segs: list[Segment],
    ocr_segs: list[Segment],
    wav_path: Optional[Path] = None,
    log: Optional[Callable[[str], None]] = None,
) -> list[Segment]:
    """Chế độ Hybrid Audio + OCR:
    - Lấy mốc âm thanh thực tế (khi nhân vật thực sự mở miệng & dứt lời) làm trục thời gian chuẩn.
    - Đối chiếu chữ cứng OCR cùng thời điểm để chuẩn hóa tên riêng / từ đồng âm.
    - Giữ trọn cả các câu nhân vật có nói nhưng video không hiện phụ đề cứng, đồng thời cứu các câu thoại quá nhỏ dưới tiếng nổ có mặt trên OCR."""
    if not ocr_segs:
        return audio_segs
    if not audio_segs:
        return ocr_segs

    sr = 16000
    vocal_clean = np.zeros(0, dtype=np.float32)
    if wav_path and wav_path.exists():
        try:
            sr, raw_audio = _load_pcm16_mono_float(wav_path)
            vocal_clean, _ = _build_vocal_signals(raw_audio, sr)
        except Exception:
            vocal_clean = np.zeros(0, dtype=np.float32)

    used_ocr_ids: set[str] = set()
    fused: list[Segment] = []
    ocr_matched_count = 0

    if _captions_match_speech(audio_segs, ocr_segs):
        fused = _captions_first(audio_segs, ocr_segs, vocal_clean, sr)
        used_ocr_ids = {o.id for o in ocr_segs}
        ocr_matched_count = len(ocr_segs)
        audio_segs = []

    for a_seg in audio_segs:
        a_dur = max(0.18, a_seg.end - a_seg.start)
        overlaps: list[tuple[float, Segment]] = []
        for o_seg in ocr_segs:
            if o_seg.id in used_ocr_ids:
                continue
            ov = min(a_seg.end + 0.12, o_seg.end) - max(a_seg.start - 0.12, o_seg.start)
            if ov > 0.14:
                overlaps.append((ov, o_seg))

        if not overlaps:
            fused.append(a_seg.model_copy())
            continue

        overlaps.sort(key=lambda x: x[1].start)
        # Lọc các OCR thực sự thuộc về câu nói này (phần giao >= 40% của OCR hoặc của câu nói)
        strong_ocr: list[Segment] = []
        for ov, o_seg in overlaps:
            o_dur = max(0.18, o_seg.end - o_seg.start)
            if (ov / o_dur) >= 0.42 or (ov / a_dur) >= 0.48:
                strong_ocr.append(o_seg)

        if len(strong_ocr) == 1:
            o_seg = strong_ocr[0]
            # Kiểm tra xem OCR này có phủ thêm cả câu audio kế tiếp không (1 phụ đề dài phủ 2 nhịp nói)
            other_audio_sharing = [
                other
                for other in audio_segs
                if other.id != a_seg.id
                and (min(other.end, o_seg.end) - max(other.start, o_seg.start))
                >= 0.45 * max(0.18, other.end - other.start)
            ]
            a_norm = re.sub(r"[\W_]+", "", a_seg.source_text or "")
            o_norm = re.sub(r"[\W_]+", "", o_seg.source_text or "")
            ratio = len(o_norm) / max(1, len(a_norm))

            chosen_copy = a_seg.model_copy()
            if not other_audio_sharing and o_norm and 0.50 <= ratio <= 1.85 and _same_words([o_seg], a_seg):
                # Giữ 100% timestamp giọng nói chuẩn của Whisper, nâng cấp mặt chữ chuẩn từ OCR
                chosen_copy.source_text = o_seg.source_text.strip()
                used_ocr_ids.add(o_seg.id)
                ocr_matched_count += 1
            fused.append(chosen_copy)

        elif 2 <= len(strong_ocr) <= 4 and _same_words(strong_ocr, a_seg):
            # 1 hơi nói liên tục của diễn viên được biên tập viên tách làm 2-4 thẻ chữ ngắn trên hình:
            # giữ đúng điểm mở miệng a_seg.start & điểm dứt lời a_seg.end, tìm điểm lặng hơi giữa câu để chia khớp thẻ chữ!
            cur_s = a_seg.start
            for idx_o, o_seg in enumerate(strong_ocr):
                used_ocr_ids.add(o_seg.id)
                ocr_matched_count += 1
                is_last = idx_o == len(strong_ocr) - 1
                if is_last:
                    seg_e = max(cur_s + 0.18, a_seg.end)
                else:
                    nxt_o = strong_ocr[idx_o + 1]
                    raw_boundary = 0.5 * (o_seg.end + nxt_o.start)
                    min_b = cur_s + 0.20
                    max_b = max(min_b, a_seg.end - 0.20 * (len(strong_ocr) - 1 - idx_o))
                    seg_e = _find_local_silence_split(vocal_clean, sr, raw_boundary, min_b, max_b)

                fused.append(
                    Segment(
                        id=uuid.uuid4().hex[:8],
                        index=0,
                        start=round(cur_s, 3),
                        end=round(max(cur_s + 0.18, seg_e), 3),
                        source_text=o_seg.source_text.strip() or a_seg.source_text,
                        vi_text="",
                    )
                )
                cur_s = round(seg_e + 0.02, 3)
        else:
            fused.append(a_seg.model_copy())

    # Cứu các dòng OCR nằm ở vùng không chồng lấn mà thực sự có năng lượng giọng người nhỏ dưới BGM
    recovered_ocr = 0
    for o_seg in ocr_segs:
        if o_seg.id in used_ocr_ids:
            continue
        overlaps_any = any(
            (min(f.end, o_seg.end) - max(f.start, o_seg.start)) > 0.10 for f in fused
        )
        if overlaps_any:
            continue
        if len(vocal_clean) > 0:
            i0 = max(0, int(o_seg.start * sr))
            i1 = min(len(vocal_clean), int(o_seg.end * sr))
            if i1 > i0 + int(0.14 * sr):
                v_rms = float(np.sqrt(np.mean(vocal_clean[i0:i1] ** 2)))
                if v_rms >= 0.0024:
                    sn_s, sn_e = _snap_bounds_to_vocal_energy(
                        vocal_clean=vocal_clean,
                        sr=sr,
                        raw_start=o_seg.start,
                        raw_end=o_seg.end,
                    )
                    rc = o_seg.model_copy()
                    rc.start = round(sn_s, 3)
                    rc.end = round(max(sn_s + 0.18, sn_e), 3)
                    fused.append(rc)
                    recovered_ocr += 1

    fused.sort(key=lambda s: (s.start, s.end))
    cleaned: list[Segment] = []
    for seg in fused:
        if not (seg.source_text or "").strip():
            continue
        sc = seg.model_copy()
        if cleaned and sc.start < cleaned[-1].end + 0.015:
            # Nếu câu trước kéo hơi chạm nhẹ, co nhẹ đuôi câu trước hoặc đẩy nhẹ đầu câu sau 20ms
            mid = round(0.5 * (cleaned[-1].end + sc.start), 3)
            if mid - cleaned[-1].start >= 0.20 and sc.end - (mid + 0.02) >= 0.20:
                cleaned[-1].end = mid
                sc.start = round(mid + 0.02, 3)
            else:
                sc.start = round(cleaned[-1].end + 0.02, 3)
                sc.end = round(max(sc.start + 0.18, sc.end), 3)
        sc.index = len(cleaned) + 1
        cleaned.append(sc)

    if log:
        log(
            f"Đồng bộ Hybrid Giọng nói + Phụ đề: {len(cleaned)} câu chuẩn nhịp âm thanh "
            f"(khớp chữ {ocr_matched_count} câu, cứu {recovered_ocr} câu thoại nhỏ)."
        )
    return cleaned
