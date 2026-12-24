from __future__ import annotations

import asyncio
import hashlib
import json
import re
import shutil
import subprocess
from collections import Counter
from pathlib import Path
from typing import Callable, Optional
from weakref import WeakKeyDictionary

import numpy as np

from config import TTS_SEGMENT_CACHE_DIR, get_subprocess_env
from models.schemas import Project, Segment
from services import vieneu_tts
from services.renderer import get_filter_complex_file_flag
from services.voice_presets import (
    format_pitch,
    format_rate,
    get_preset,
    synthesize_edge_tts,
)

MAX_SAFE_ATEMPO = 1.32
GENTLE_LIPSYNC_ATEMPO = 1.22
TTS_CONCURRENCY = 12  # máy chủ giọng Việt hay treo ~12s rồi ngắt; đo thật: gọi 12 luồng không làm tỉ lệ hỏng tăng
TTS_ROUNDS = 4  # mỗi vòng một câu tự thử 4 lần
DEAD_VOICE_FAILS = 6  # hỏng từng này câu mà chưa câu nào được -> coi như mất dịch vụ, thôi thử tiếp
# Bản trước từng tự đổi sang các giọng này; giữ tên để trả dự án cũ về đúng giọng đã chọn
_OLD_BACKUP_VOICES = ("en-US-AvaMultilingualNeural", "en-US-AndrewMultilingualNeural")
# asyncio.Lock gắn với event loop; mỗi lần chạy có loop riêng
_TTS_CACHE_LOCKS: WeakKeyDictionary = WeakKeyDictionary()


class _VoiceDown(RuntimeError):
    """Câu chưa được thử vì giọng đã bị ngắt."""


def _trim_outer_silence_mp3(src_mp3: Path, dst_mp3: Path) -> Path:
    """Cắt bỏ khoảng lặng kỹ thuật đầu/cuối do Edge-TTS đệm (~1.1s-1.4s/câu) ở độ phân giải PCM 48kHz,
    giữ nguyên 100% nhịp ngắt nghỉ giữa câu và chừa 22ms đầu / 42ms đuôi + fade mềm chống mất phụ âm."""
    sr = 48000
    dec = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(src_mp3),
            "-f",
            "s16le",
            "-ac",
            "1",
            "-ar",
            str(sr),
            "pipe:1",
        ],
        capture_output=True,
        env=get_subprocess_env(),
    )
    if dec.returncode != 0 or len(dec.stdout) < sr // 10:
        shutil.copy2(src_mp3, dst_mp3)
        return dst_mp3

    pcm = np.frombuffer(dec.stdout, dtype=np.int16).astype(np.float32) / 32768.0
    peak = float(np.max(np.abs(pcm))) if len(pcm) else 0.0
    if peak < 0.0020 or len(pcm) < int(0.12 * sr):
        shutil.copy2(src_mp3, dst_mp3)
        return dst_mp3

    win = int(0.010 * sr)  # 10ms window
    hop = int(0.003 * sr)  # 3ms step
    if len(pcm) <= win:
        shutil.copy2(src_mp3, dst_mp3)
        return dst_mp3

    abs_pcm = np.abs(pcm)
    csum = np.concatenate(([0.0], np.cumsum(abs_pcm, dtype=np.float64)))
    starts = np.arange(0, len(pcm) - win + 1, hop)
    mean_abs = (csum[starts + win] - csum[starts]) / win

    onset_thr = max(0.0012, peak * 0.0055)
    offset_thr = max(0.0010, peak * 0.0045)
    active_on = np.where(mean_abs >= onset_thr)[0]
    active_off = np.where(mean_abs >= offset_thr)[0]
    if len(active_on) == 0 or len(active_off) == 0:
        shutil.copy2(src_mp3, dst_mp3)
        return dst_mp3

    lead_pad = int(0.022 * sr)  # 22ms pre-consonant cushion
    tail_pad = int(0.045 * sr)  # 45ms natural vowel decay cushion
    i0 = max(0, int(starts[int(active_on[0])]) - lead_pad)
    i1 = min(len(pcm), int(starts[int(active_off[-1])] + win) + tail_pad)
    if i1 - i0 < int(0.12 * sr):
        shutil.copy2(src_mp3, dst_mp3)
        return dst_mp3

    trimmed = pcm[i0:i1].copy()
    fade_in = min(int(0.008 * sr), len(trimmed) // 4)
    fade_out = min(int(0.012 * sr), len(trimmed) // 4)
    if fade_in > 1:
        trimmed[:fade_in] *= np.linspace(0.0, 1.0, fade_in, dtype=np.float32)
    if fade_out > 1:
        trimmed[-fade_out:] *= np.linspace(1.0, 0.0, fade_out, dtype=np.float32)

    out_bytes = np.clip(np.round(trimmed * 32767.0), -32768, 32767).astype(np.int16).tobytes()
    enc = subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "s16le",
            "-ar",
            str(sr),
            "-ac",
            "1",
            "-i",
            "pipe:0",
            "-c:a",
            "libmp3lame",
            "-q:a",
            "2",
            str(dst_mp3),
        ],
        input=out_bytes,
        capture_output=True,
        env=get_subprocess_env(),
    )
    if enc.returncode != 0 or not dst_mp3.exists() or dst_mp3.stat().st_size < 128:
        shutil.copy2(src_mp3, dst_mp3)
    return dst_mp3


def _shorten_inner_pauses(src_mp3: Path, dst_mp3: Path) -> Path:
    """Rút quãng nghỉ giữa câu còn tối đa 0.22s; chỉ dùng khi câu dài hơn khung, để đỡ phải ép đọc nhanh."""
    # ffmpeg giữ lại stop_duration + stop_silence
    res = subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error", "-i", str(src_mp3),
            "-af", "silenceremove=stop_periods=-1:stop_duration=0.11:stop_silence=0.11:stop_threshold=-42dB",
            "-c:a", "libmp3lame", "-q:a", "2", str(dst_mp3),
        ],
        capture_output=True,
        env=get_subprocess_env(),
    )  # fmt: skip
    if res.returncode != 0 or not dst_mp3.exists() or dst_mp3.stat().st_size < 128:
        shutil.copy2(src_mp3, dst_mp3)
    return dst_mp3


def _segment_raw_digest(text: str, voice_name: str, pitch_hz: int, rate_pct: int) -> str:
    key = f"{voice_name}|{format_pitch(pitch_hz)}|{format_rate(rate_pct)}|{text.strip()}"
    if vieneu_tts.handles(voice_name):
        key = f"vieneu:{vieneu_tts.VOICES[voice_name]}|{key}"  # đổi người đọc thì không dùng lại file cũ
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


def _get_cache_lock(digest: str) -> asyncio.Lock:
    locks = _TTS_CACHE_LOCKS.setdefault(asyncio.get_running_loop(), {})
    return locks.setdefault(digest, asyncio.Lock())


def _load_tts_meta(tts_dir: Path) -> dict:
    meta_file = tts_dir / ".meta.json"
    if not meta_file.exists():
        return {}
    try:
        return json.loads(meta_file.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_tts_meta(tts_dir: Path, meta: dict) -> None:
    meta_file = tts_dir / ".meta.json"
    tmp_file = tts_dir / ".meta.json.tmp"
    tmp_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_file.replace(meta_file)


def probe_audio_duration(audio_path: Path) -> float:
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        str(audio_path),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode != 0:
        return 0.0
    try:
        data = json.loads(res.stdout or "{}")
        return round(float((data.get("format") or {}).get("duration") or 0.0), 3)
    except Exception:
        return 0.0


def _apply_atempo(src_mp3: Path, dst_mp3: Path, tempo: float) -> Path:
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(src_mp3),
        "-filter:a",
        f"atempo={tempo:.4f}",
        "-c:a",
        "libmp3lame",
        "-q:a",
        "2",
        str(dst_mp3),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode != 0 or not dst_mp3.exists():
        raise RuntimeError(f"FFmpeg atempo error: {res.stderr[-300:]}")
    return dst_mp3


def _restore_chosen_voice(seg: Segment) -> Segment:
    if seg.voice_name not in _OLD_BACKUP_VOICES:
        return seg
    return seg.model_copy(update={"voice_name": get_preset(seg.voice_preset)["voice_name"]})


async def _generate_segment_audio(
    seg: Segment,
    next_seg: Optional[Segment],
    project_duration: float,
    tts_dir: Path,
    meta_cache: Optional[dict] = None,
) -> tuple[Segment, bool, Optional[dict]]:
    updated = seg.model_copy()
    text = (updated.vi_text or updated.source_text or "").strip()
    if not text or not re.sub(r"[\W_]+", "", text):
        updated.tts_file = None
        updated.tts_duration = 0.0
        updated.applied_tempo = 1.0
        updated.overflow = False
        return updated, False, None

    base_slot = max(0.25, updated.end - updated.start)
    # Chốt kỹ thuật #7 + Lip-Sync Pacing:
    # - hard_max_slot: biên cứng chống đè vào câu kế tiếp (chừa tối thiểu 0.05s).
    # - target_slot: khung khớp khẩu hình nhân vật (chỉ mượn tối đa 0.40s khoảng lặng sau câu để tiếng không đọc tràn qua cảnh sau).
    if next_seg is not None:
        hard_max_slot = max(base_slot, (next_seg.start - 0.05) - updated.start)
    else:
        tail = max(updated.end, project_duration) if project_duration > 0 else updated.end + 0.5
        hard_max_slot = max(base_slot, tail - updated.start)

    natural_tail = min(0.40, max(0.0, hard_max_slot - base_slot))
    target_slot = base_slot + natural_tail
    slot_key = f"v3:{base_slot:.3f}:{hard_max_slot:.3f}"

    digest = _segment_raw_digest(text, updated.voice_name, updated.pitch_hz, updated.rate_pct)
    final_mp3 = tts_dir / f"seg_{updated.id}.mp3"

    # Full lossless cache hit (same text + voice + pitch + rate + v2 slot -> reuse final file verbatim)
    if meta_cache and final_mp3.exists() and final_mp3.stat().st_size > 128:
        prev = meta_cache.get(updated.id)
        if (
            isinstance(prev, dict)
            and prev.get("digest") == digest
            and prev.get("slot") == slot_key
        ):
            updated.tts_file = f"tts/{final_mp3.name}"
            updated.tts_duration = float(prev.get("duration", 0.0))
            updated.applied_tempo = float(prev.get("tempo", 1.0))
            updated.overflow = bool(prev.get("overflow", False))
            return updated, True, prev

    # Raw Edge-TTS cache (already outer-silence-trimmed v2 for exact millisecond voice onset)
    TTS_SEGMENT_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cached_raw = TTS_SEGMENT_CACHE_DIR / f"raw_v2_{digest}.mp3"
    lock = _get_cache_lock(digest)
    cache_hit = False
    async with lock:
        if cached_raw.exists() and cached_raw.stat().st_size > 128:
            cache_hit = True
        else:
            tmp_synth = TTS_SEGMENT_CACHE_DIR / f"synth_{digest}.{updated.id}.tmp.mp3"
            tmp_trim = TTS_SEGMENT_CACHE_DIR / f"trim_{digest}.{updated.id}.tmp.mp3"
            try:
                await synthesize_edge_tts(
                    text=text,
                    voice_name=updated.voice_name,
                    pitch_hz=updated.pitch_hz,
                    rate_pct=updated.rate_pct,
                    output_path=tmp_synth,
                )
                await asyncio.to_thread(_trim_outer_silence_mp3, tmp_synth, tmp_trim)
                tmp_trim.replace(cached_raw)
            finally:
                tmp_synth.unlink(missing_ok=True)
                tmp_trim.unlink(missing_ok=True)

    raw_dur = await asyncio.to_thread(probe_audio_duration, cached_raw)
    if raw_dur > target_slot:
        tight = TTS_SEGMENT_CACHE_DIR / f"tight_v1_{digest}.mp3"
        async with lock:
            if not tight.exists():
                tmp_tight = tight.with_suffix(".tmp.mp3")
                await asyncio.to_thread(_shorten_inner_pauses, cached_raw, tmp_tight)
                tmp_tight.replace(tight)
        cached_raw = tight
        raw_dur = await asyncio.to_thread(probe_audio_duration, cached_raw)

    if raw_dur <= target_slot or raw_dur <= 0.0:
        tmp_final = tts_dir / f"seg_{updated.id}.tmp.mp3"
        shutil.copy2(cached_raw, tmp_final)
        tmp_final.replace(final_mp3)
        updated.tts_file = f"tts/{final_mp3.name}"
        updated.tts_duration = raw_dur
        updated.applied_tempo = 1.0
        updated.overflow = False
        new_meta = {
            "digest": digest,
            "slot": slot_key,
            "duration": updated.tts_duration,
            "tempo": updated.applied_tempo,
            "overflow": updated.overflow,
        }
        return updated, cache_hit, new_meta

    if raw_dur <= hard_max_slot:
        # Không chạm vào câu sau nhưng hơi dài hơn lúc nhân vật khép miệng -> co nhẹ mượt mà (<= 1.22x)
        applied_tempo = min(GENTLE_LIPSYNC_ATEMPO, round(raw_dur / max(0.20, target_slot), 3))
        if applied_tempo <= 1.02:
            tmp_final = tts_dir / f"seg_{updated.id}.tmp.mp3"
            shutil.copy2(cached_raw, tmp_final)
            tmp_final.replace(final_mp3)
            fitted_dur = raw_dur
            applied_tempo = 1.0
        else:
            tmp_final = tts_dir / f"seg_{updated.id}.tmp.mp3"
            await asyncio.to_thread(_apply_atempo, cached_raw, tmp_final, applied_tempo)
            tmp_final.replace(final_mp3)
            fitted_dur = await asyncio.to_thread(probe_audio_duration, final_mp3)
        updated.tts_file = f"tts/{final_mp3.name}"
        updated.tts_duration = fitted_dur
        updated.applied_tempo = applied_tempo
        updated.overflow = False
    else:
        needed_hard = raw_dur / max(0.20, hard_max_slot)
        needed_target = raw_dur / max(0.20, min(target_slot, hard_max_slot))
        desired_tempo = max(needed_hard, min(GENTLE_LIPSYNC_ATEMPO, needed_target))
        applied_tempo = min(MAX_SAFE_ATEMPO, round(desired_tempo, 3))
        tmp_final = tts_dir / f"seg_{updated.id}.tmp.mp3"
        await asyncio.to_thread(_apply_atempo, cached_raw, tmp_final, applied_tempo)
        tmp_final.replace(final_mp3)

        fitted_dur = await asyncio.to_thread(probe_audio_duration, final_mp3)
        updated.tts_file = f"tts/{final_mp3.name}"
        updated.tts_duration = fitted_dur
        updated.applied_tempo = applied_tempo
        updated.overflow = needed_hard > MAX_SAFE_ATEMPO

    new_meta = {
        "digest": digest,
        "slot": slot_key,
        "duration": updated.tts_duration,
        "tempo": updated.applied_tempo,
        "overflow": updated.overflow,
    }
    return updated, cache_hit, new_meta


def build_dub_preview_track(project: Project, project_dir: Path) -> Optional[str]:
    """Ghép toàn bộ seg_xxx.mp3 thành dub_preview.mp3 theo filter_complex_script (Chốt #3)."""
    active: list[tuple[Segment, Path]] = []
    for seg in sorted(project.segments, key=lambda s: s.start):
        if seg.tts_file:
            p = project_dir / seg.tts_file
            if p.exists() and p.stat().st_size > 128:
                active.append((seg, p))

    out_path = project_dir / "dub_preview.mp3"
    total_dur = max(
        project.duration or 0.0,
        max((s.start + max(s.tts_duration, s.end - s.start) for s, _ in active), default=1.0),
    )
    total_dur = max(1.0, round(total_dur, 3))

    if not active:
        cmd = [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"anullsrc=r=48000:cl=stereo:d={total_dur}",
            "-c:a",
            "libmp3lame",
            "-q:a",
            "4",
            str(out_path),
        ]
        subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", env=get_subprocess_env())
        return out_path.name if out_path.exists() else None

    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"anullsrc=r=48000:cl=stereo:d={total_dur}",
    ]
    filter_lines: list[str] = []
    mix_labels: list[str] = ["[0:a]"]

    for idx, (seg, path) in enumerate(active, start=1):
        cmd.extend(["-i", str(path)])
        delay_ms = max(0, int(round(seg.start * 1000)))
        lbl = f"[d{idx}]"
        filter_lines.append(
            f"[{idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
            f"adelay={delay_ms}|{delay_ms}{lbl}"
        )
        mix_labels.append(lbl)

    filter_lines.append(
        f"{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:normalize=0,"
        f"alimiter=limit=0.95[dubout]"
    )

    script_path = project_dir / "dub_preview_filter.txt"
    script_path.write_text(";\n".join(filter_lines), encoding="utf-8")

    cmd.extend(
        [
            get_filter_complex_file_flag(),
            str(script_path),
            "-map",
            "[dubout]",
            "-t",
            f"{total_dur:.3f}",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "192k",
            str(out_path),
        ]
    )
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode != 0 or not out_path.exists():
        raise RuntimeError(f"Không thể ghép dub_preview.mp3: {res.stderr[-400:]}")
    return out_path.name


def generate_all_tts(
    project: Project,
    project_dir: Path,
    log: Optional[Callable[[str], None]] = None,
    progress_cb: Optional[Callable[[int, str], None]] = None,
) -> Project:
    tts_dir = project_dir / "tts"
    tts_dir.mkdir(parents=True, exist_ok=True)
    ordered = sorted(project.segments, key=lambda s: s.start)

    # Nếu đang ở chế độ 1 giọng xuyên suốt (Full Nam / Full Nữ / Full 1 giọng), ép toàn bộ câu theo giọng đã chọn
    if project.audio_mix.dub_mode == "single":
        preset_id = (
            project.audio_mix.single_preset
            or project.audio_mix.default_female_preset
            or "male_natural"
        )
        preset = get_preset(preset_id)
        s_pitch = (
            project.audio_mix.single_pitch_hz
            if project.audio_mix.single_pitch_hz is not None
            else preset["pitch_hz"]
        )
        s_rate = (
            project.audio_mix.single_rate_pct
            if project.audio_mix.single_rate_pct is not None
            else preset["rate_pct"]
        )
        enforced: list[Segment] = []
        for s in ordered:
            sc = s.model_copy()
            sc.gender = preset["gender"]
            sc.voice_preset = preset["id"]
            sc.voice_name = preset["voice_name"]
            sc.pitch_hz = int(s_pitch)
            sc.rate_pct = int(s_rate)
            enforced.append(sc)
        ordered = enforced
        if log:
            log(f"Chế độ Full 1 giọng: áp dụng '{preset['label']}' cho toàn bộ {len(ordered)} câu.")

    ordered = [_restore_chosen_voice(s) for s in ordered]

    total = len(ordered)
    meta_cache = _load_tts_meta(tts_dir)
    next_meta: dict = {}

    async def _runner() -> tuple[list[Segment], int]:
        sem = asyncio.Semaphore(TTS_CONCURRENCY)
        done: set[int] = set()
        cache_hits = 0
        results: list[Segment] = list(ordered)
        errors: dict[int, Exception] = {}
        ok_by_voice: Counter = Counter()
        fail_by_voice: Counter = Counter()

        async def _worker(idx: int, seg: Segment):
            nonlocal cache_hits
            nxt = ordered[idx + 1] if idx + 1 < total else None
            voice = seg.voice_name
            hit = False
            async with sem:
                try:
                    if fail_by_voice[voice] >= DEAD_VOICE_FAILS and not ok_by_voice[voice]:
                        raise _VoiceDown(f"Giọng {voice} đang hỏng")
                    updated, hit, seg_meta = await _generate_segment_audio(
                        seg, nxt, project.duration, tts_dir, meta_cache=meta_cache
                    )
                    errors.pop(idx, None)
                    if seg_meta is not None:
                        ok_by_voice[voice] += 1
                        # File seg_*.mp3 vừa bị ghi đè nên cache cũ của câu này hết đúng
                        meta_cache[seg.id] = next_meta[seg.id] = seg_meta
                except Exception as exc:
                    if isinstance(exc, _VoiceDown):
                        errors.setdefault(idx, exc)  # giữ lỗi thật nếu câu này đã từng được thử
                    else:
                        fail_by_voice[voice] += 1
                        errors[idx] = exc
                    next_meta.pop(seg.id, None)
                    updated = seg.model_copy(
                        update={"tts_file": None, "tts_duration": 0.0, "applied_tempo": 1.0, "overflow": False}
                    )
            results[idx] = updated
            done.add(idx)
            if hit:
                cache_hits += 1
            if progress_cb:
                pct = int(5 + (len(done) / max(1, total)) * 80)
                step = f"Đang tạo giọng câu {len(done)}/{total}..."
                if len(done) == total and errors:
                    step = f"Máy chủ giọng đang chập chờn, thử lại {len(errors)} câu..."
                progress_cb(pct, step)
            if log:
                if idx in errors:
                    log(f"Câu #{idx + 1}: lỗi giọng ({errors[idx]})")
                else:
                    flag = " [TRÀN]" if updated.overflow else ""
                    src_tag = " [CACHE]" if hit else ""
                    log(
                        f"Câu #{idx + 1}: {updated.tts_duration:.2f}s "
                        f"(atempo {updated.applied_tempo:.2f}x){flag}{src_tag}"
                    )

        async def _pass(segs: dict[int, Segment]) -> None:
            await asyncio.gather(*(_worker(i, s) for i, s in segs.items()))

        await _pass(dict(enumerate(ordered)))
        for _ in range(TTS_ROUNDS - 1):
            # Giọng đã bị ngắt thì thử thêm vòng nữa cũng không gọi được
            again = {i: ordered[i] for i in sorted(errors) if ok_by_voice[ordered[i].voice_name]}
            if not again:
                break
            if log:
                log(f"Thử lại {len(again)} câu bị lỗi giọng...")
            await _pass(again)

        if errors:
            if not any(r.tts_file for r in results):
                raise RuntimeError(
                    f"Không tạo được giọng cho câu nào. Kiểm tra mạng rồi thử lại. ({next(iter(errors.values()))})"
                )
            if log:
                names = ", ".join(f"#{i + 1}" for i in sorted(errors))
                log(f"CẢNH BÁO: {len(errors)}/{total} câu chưa có giọng: {names}. Tạo giọng lại để làm riêng các câu này.")
        return results, cache_hits

    new_segments, total_hits = asyncio.run(_runner())
    _save_tts_meta(tts_dir, next_meta)
    if log and total_hits > 0:
        log(f"Đã tái sử dụng cache giọng cho {total_hits}/{total} câu (giữ nguyên 100% chất lượng).")
    for i, s in enumerate(new_segments, start=1):
        s.index = i

    updated_project = project.model_copy()
    updated_project.segments = new_segments
    if progress_cb:
        progress_cb(90, "Đang ghép file nghe thử dub_preview.mp3...")
    updated_project.dub_preview_file = build_dub_preview_track(updated_project, project_dir)
    return updated_project


def regenerate_single_segment(
    project: Project,
    project_dir: Path,
    seg_id: str,
) -> Project:
    tts_dir = project_dir / "tts"
    tts_dir.mkdir(parents=True, exist_ok=True)
    ordered = [_restore_chosen_voice(s) for s in sorted(project.segments, key=lambda s: s.start)]
    target_idx = next((i for i, s in enumerate(ordered) if s.id == seg_id), None)
    if target_idx is None:
        raise ValueError(f"Không tìm thấy câu có id={seg_id}")

    meta_cache = _load_tts_meta(tts_dir)
    nxt = ordered[target_idx + 1] if target_idx + 1 < len(ordered) else None
    updated_seg, _, seg_meta = asyncio.run(
        _generate_segment_audio(
            ordered[target_idx], nxt, project.duration, tts_dir, meta_cache=meta_cache
        )
    )
    if seg_meta is not None:
        meta_cache[updated_seg.id] = seg_meta
        _save_tts_meta(tts_dir, meta_cache)
    ordered[target_idx] = updated_seg

    updated_project = project.model_copy()
    updated_project.segments = ordered
    updated_project.dub_preview_file = build_dub_preview_track(updated_project, project_dir)
    return updated_project
