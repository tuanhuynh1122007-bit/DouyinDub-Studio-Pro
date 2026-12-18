from __future__ import annotations

import asyncio
import json
import subprocess
from pathlib import Path
from typing import Callable, Optional

from config import get_subprocess_env
from models.schemas import Project, Segment
from services.renderer import get_filter_complex_file_flag
from services.voice_presets import get_preset, synthesize_edge_tts

MAX_SAFE_ATEMPO = 1.32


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


async def _generate_segment_audio(
    seg: Segment,
    next_seg: Optional[Segment],
    project_duration: float,
    tts_dir: Path,
) -> Segment:
    updated = seg.model_copy()
    text = (updated.vi_text or updated.source_text or "").strip()
    if not text:
        updated.tts_file = None
        updated.tts_duration = 0.0
        updated.applied_tempo = 1.0
        updated.overflow = False
        return updated

    raw_mp3 = tts_dir / f"seg_{updated.id}_raw.mp3"
    final_mp3 = tts_dir / f"seg_{updated.id}.mp3"

    await synthesize_edge_tts(
        text=text,
        voice_name=updated.voice_name,
        pitch_hz=updated.pitch_hz,
        rate_pct=updated.rate_pct,
        output_path=raw_mp3,
    )

    raw_dur = probe_audio_duration(raw_mp3)
    base_slot = max(0.25, updated.end - updated.start)

    # Chốt kỹ thuật #7: tận dụng khoảng trống trước câu kế tiếp (chừa tối thiểu 0.05s)
    if next_seg is not None:
        available_slot = max(base_slot, (next_seg.start - 0.05) - updated.start)
    else:
        tail = max(updated.end, project_duration) if project_duration > 0 else updated.end + 0.5
        available_slot = max(base_slot, tail - updated.start)

    if raw_dur <= available_slot or raw_dur <= 0.0:
        if final_mp3.exists():
            final_mp3.unlink()
        raw_mp3.replace(final_mp3)
        updated.tts_file = f"tts/{final_mp3.name}"
        updated.tts_duration = raw_dur
        updated.applied_tempo = 1.0
        updated.overflow = False
        return updated

    needed_tempo = raw_dur / max(0.2, available_slot)
    applied_tempo = min(MAX_SAFE_ATEMPO, round(needed_tempo, 3))
    _apply_atempo(raw_mp3, final_mp3, applied_tempo)
    raw_mp3.unlink(missing_ok=True)

    fitted_dur = probe_audio_duration(final_mp3)
    updated.tts_file = f"tts/{final_mp3.name}"
    updated.tts_duration = fitted_dur
    updated.applied_tempo = applied_tempo
    updated.overflow = needed_tempo > MAX_SAFE_ATEMPO
    return updated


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

    total = len(ordered)

    async def _runner() -> list[Segment]:
        out: list[Segment] = []
        for idx, seg in enumerate(ordered):
            nxt = ordered[idx + 1] if idx + 1 < total else None
            if progress_cb:
                pct = int(5 + (idx / max(1, total)) * 80)
                progress_cb(pct, f"Đang tạo giọng câu {idx + 1}/{total}...")
            updated = await _generate_segment_audio(seg, nxt, project.duration, tts_dir)
            out.append(updated)
            if log:
                flag = " [TRÀN]" if updated.overflow else ""
                log(
                    f"Câu #{updated.index}: {updated.tts_duration:.2f}s "
                    f"(atempo {updated.applied_tempo:.2f}x){flag}"
                )
        return out

    new_segments = asyncio.run(_runner())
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
    ordered = sorted(project.segments, key=lambda s: s.start)
    target_idx = next((i for i, s in enumerate(ordered) if s.id == seg_id), None)
    if target_idx is None:
        raise ValueError(f"Không tìm thấy câu có id={seg_id}")

    nxt = ordered[target_idx + 1] if target_idx + 1 < len(ordered) else None
    updated_seg = asyncio.run(
        _generate_segment_audio(ordered[target_idx], nxt, project.duration, tts_dir)
    )
    ordered[target_idx] = updated_seg

    updated_project = project.model_copy()
    updated_project.segments = ordered
    updated_project.dub_preview_file = build_dub_preview_track(updated_project, project_dir)
    return updated_project
