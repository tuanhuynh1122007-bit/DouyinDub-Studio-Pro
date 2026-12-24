from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path
from typing import Callable, Optional

from config import BASE_DIR, get_subprocess_env
from models.schemas import BlurBox, Project, SubtitleStyle


_FILTER_SCRIPT_FLAG: Optional[str] = None


def get_filter_complex_file_flag() -> str:
    """FFmpeg 7+ replaced -filter_complex_script with -/filter_complex (removed in FFmpeg 9)."""
    global _FILTER_SCRIPT_FLAG
    if _FILTER_SCRIPT_FLAG is not None:
        return _FILTER_SCRIPT_FLAG
    try:
        res = subprocess.run(
            ["ffmpeg", "-version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=get_subprocess_env(),
            timeout=5,
        )
        m = re.search(r"ffmpeg version\s+(\d+)\.", res.stdout or "")
        if m and int(m.group(1)) >= 7:
            _FILTER_SCRIPT_FLAG = "-/filter_complex"
        else:
            _FILTER_SCRIPT_FLAG = "-filter_complex_script"
    except Exception:
        _FILTER_SCRIPT_FLAG = "-/filter_complex"
    return _FILTER_SCRIPT_FLAG


def _clamp(val: int, lo: int, hi: int) -> int:
    return max(lo, min(hi, val))


def _to_even(val: float, minimum: int = 0) -> int:
    n = int(round(val))
    if n % 2 != 0:
        n -= 1
    return max(minimum, n)


def _hex_to_ass_color(hex_color: str, opacity: float = 1.0) -> str:
    """Convert #RRGGBB + opacity (0..1) to ASS &HAABBGGRR (AA=00 opaque, FF transparent)."""
    cleaned = (hex_color or "#FFFFFF").strip().lstrip("#")
    if len(cleaned) != 6 or not re.fullmatch(r"[0-9a-fA-F]{6}", cleaned):
        cleaned = "FFFFFF"
    rr = cleaned[0:2]
    gg = cleaned[2:4]
    bb = cleaned[4:6]
    alpha_val = int(round((1.0 - max(0.0, min(1.0, opacity))) * 255))
    return f"&H{alpha_val:02X}{bb.upper()}{gg.upper()}{rr.upper()}"


def _hex_to_ffmpeg_color(hex_color: str) -> str:
    cleaned = (hex_color or "#000000").strip().lstrip("#")
    if len(cleaned) != 6 or not re.fullmatch(r"[0-9a-fA-F]{6}", cleaned):
        return "0x000000"
    return f"0x{cleaned.lower()}"


def _format_ass_time(seconds: float) -> str:
    s = max(0.0, float(seconds))
    hrs = int(s // 3600)
    mins = int((s % 3600) // 60)
    secs = int(s % 60)
    cs = int(round((s - int(s)) * 100))
    if cs >= 100:
        cs = 99
    return f"{hrs}:{mins:02d}:{secs:02d}.{cs:02d}"


def _escape_ass_text(text: str) -> str:
    t = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    t = t.replace("{", "(").replace("}", ")")
    return t.replace("\n", r"\N").strip()


def generate_ass_file(project: Project, ass_path: Path) -> Path:
    style: SubtitleStyle = project.subtitle_style
    w = max(16, int(project.width or 1080))
    h = max(16, int(project.height or 1920))

    primary = _hex_to_ass_color(style.primary_color, 1.0)
    bold_flag = -1 if style.bold else 0
    if style.bg_box:
        # BorderStyle=3 uses OutlineColour as the background box fill (supports alpha!)
        border_style = 3
        outline = _hex_to_ass_color("#000000", style.bg_opacity)
        back = "&H00000000"
        outline_w = max(6, int(style.outline_width) + 4)
        shadow_w = 0
    else:
        border_style = 1
        outline = _hex_to_ass_color(style.outline_color, 1.0)
        back = "&H80000000"
        outline_w = max(0, int(style.outline_width))
        shadow_w = 1
    align_bottom_map = {"left": 1, "center": 2, "right": 3}
    align_mid_map = {"left": 4, "center": 5, "right": 6}
    style_alignment = align_bottom_map.get(style.align, 2)

    use_custom_pos = (style.pos_y is not None) or (abs(float(style.pos_x) - 0.5) > 0.005)
    pos_tag = ""
    if use_custom_pos:
        px = int(round(max(0.05, min(0.95, float(style.pos_x))) * w))
        py_norm = float(style.pos_y) if style.pos_y is not None else max(0.08, min(0.95, 1.0 - (style.margin_v / max(1, h))))
        py = int(round(max(0.05, min(0.95, py_norm)) * h))
        an_mid = align_mid_map.get(style.align, 5)
        pos_tag = f"{{\\an{an_mid}\\pos({px},{py})}}"

    style_font = style.font_name
    has_jp_glyphs = any(
        re.search(r"[\u3040-\u30ff]", (s.vi_text or s.source_text or ""))
        for s in project.segments
    )
    has_hanzi_glyphs = any(
        re.search(r"[\u4e00-\u9fff]", (s.vi_text or s.source_text or ""))
        for s in project.segments
    )
    if (project.target_language == "ja" or has_jp_glyphs) and style_font in (
        "Be Vietnam Pro",
        "Montserrat",
        "Arial",
    ):
        style_font = "Meiryo"
    elif (project.target_language == "zh" or has_hanzi_glyphs) and style_font in (
        "Be Vietnam Pro",
        "Montserrat",
        "Arial",
    ):
        style_font = "Microsoft YaHei"

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {w}
PlayResY: {h}
ScaledBorderAndShadow: yes
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{style_font},{style.font_size},{primary},&H000000FF,{outline},{back},{bold_flag},0,0,0,100,100,0,0,{border_style},{outline_w},{shadow_w},{style_alignment},36,36,{style.margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines: list[str] = [header]
    for seg in sorted(project.segments, key=lambda s: s.start):
        txt = (seg.vi_text or seg.source_text or "").strip()
        if not txt:
            continue
        start_str = _format_ass_time(seg.start)
        end_str = _format_ass_time(max(seg.start + 0.15, seg.end))
        lines.append(
            f"Dialogue: 0,{start_str},{end_str},Default,,0,0,0,,{pos_tag}{_escape_ass_text(txt)}\n"
        )

    ass_path.write_text("".join(lines), encoding="utf-8")
    return ass_path


def normalize_blur_box(box: BlurBox, width: int, height: int) -> tuple[int, int, int, int]:
    """Chốt kỹ thuật #5: Nhân (width, height), làm tròn số chẵn >= 4 và clamp chặt."""
    bx = _clamp(_to_even(box.x * width, 0), 0, max(0, width - 4))
    by = _clamp(_to_even(box.y * height, 0), 0, max(0, height - 4))
    bw = _clamp(_to_even(box.w * width, 4), 4, width - bx)
    bh = _clamp(_to_even(box.h * height, 4), 4, height - by)
    # Keep even dimensions
    if bw % 2 != 0:
        bw = max(4, bw - 1)
    if bh % 2 != 0:
        bh = max(4, bh - 1)
    return bx, by, bw, bh


def render_project_mp4(
    project: Project,
    project_dir: Path,
    log: Optional[Callable[[str], None]] = None,
    progress_cb: Optional[Callable[[int, str], None]] = None,
) -> str:
    source_mp4 = project_dir / (project.source_video_file or "source.mp4")
    if not source_mp4.exists():
        raise FileNotFoundError("Không tìm thấy video nguồn source.mp4.")

    width = max(16, int(project.width or 1080))
    height = max(16, int(project.height or 1920))
    duration = max(0.5, float(project.duration or 8.0))

    # Collect active TTS segments
    tts_inputs: list[tuple[float, Path]] = []
    for seg in sorted(project.segments, key=lambda s: s.start):
        if seg.tts_file:
            p = project_dir / seg.tts_file
            if p.exists() and p.stat().st_size > 128:
                tts_inputs.append((seg.start, p))

    if progress_cb:
        progress_cb(5, "Đang tạo kịch bản bộ lọc FFmpeg & phụ đề ASS...")

    # Generate ASS file inside project_dir (Chốt #4: relative filename 'subtitles.ass')
    has_subs = project.subtitle_style.enabled and any(
        (s.vi_text or s.source_text or "").strip() for s in project.segments
    )
    if has_subs:
        generate_ass_file(project, project_dir / "subtitles.ass")

    cmd: list[str] = ["ffmpeg", "-y", "-i", source_mp4.name]
    input_idx = 1

    # Add dub inputs
    dub_input_indices: list[tuple[int, float]] = []
    for start_sec, tts_path in tts_inputs:
        rel_tts = f"tts/{tts_path.name}" if tts_path.parent.name == "tts" else tts_path.name
        cmd.extend(["-i", rel_tts])
        dub_input_indices.append((input_idx, start_sec))
        input_idx += 1

    # If no audio in source video, add silent audio source for clean mix
    silent_idx: Optional[int] = None
    if not project.has_audio:
        cmd.extend(["-f", "lavfi", "-i", f"anullsrc=r=48000:cl=stereo:d={duration:.3f}"])
        silent_idx = input_idx
        input_idx += 1

    filter_lines: list[str] = []
    v_label = "[0:v]"
    step_num = 0

    # Ensure yuv420p-safe processing
    enabled_boxes = [b for b in project.blur_boxes if b.enabled]
    for box in enabled_boxes:
        bx, by, bw, bh = normalize_blur_box(box, width, height)
        if box.mode == "solid":
            step_num += 1
            nxt_v = f"[v{step_num}]"
            fcolor = _hex_to_ffmpeg_color(box.color)
            op = max(0.05, min(1.0, float(box.opacity)))
            filter_lines.append(
                f"{v_label}drawbox=x={bx}:y={by}:w={bw}:h={bh}:color={fcolor}@{op:.2f}:t=fill{nxt_v}"
            )
            v_label = nxt_v
        else:
            step_num += 1
            base_lbl = f"[vb{step_num}]"
            crop_lbl = f"[vc{step_num}]"
            blur_lbl = f"[vm{step_num}]"
            nxt_v = f"[v{step_num}]"
            # True Gaussian blur (gblur) works at any crop height and matches CSS blur 1:1
            sigma = max(1.5, float(box.strength) * 0.65 * (min(width, height) / 720.0))
            filter_lines.append(f"{v_label}split=2{base_lbl}{crop_lbl}")
            if box.mode == "frosted_dark":
                fcolor = _hex_to_ffmpeg_color(box.color or "#000000")
                op = max(0.05, min(0.95, float(box.opacity)))
                filter_lines.append(
                    f"{crop_lbl}crop={bw}:{bh}:{bx}:{by},"
                    f"gblur=sigma={sigma:.2f},"
                    f"drawbox=x=0:y=0:w={bw}:h={bh}:color={fcolor}@{op:.2f}:t=fill{blur_lbl}"
                )
            else:
                filter_lines.append(
                    f"{crop_lbl}crop={bw}:{bh}:{bx}:{by},"
                    f"gblur=sigma={sigma:.2f}{blur_lbl}"
                )
            filter_lines.append(f"{base_lbl}{blur_lbl}overlay={bx}:{by}{nxt_v}")
            v_label = nxt_v

    # Burn ASS subtitles using relative filename & relative fontsdir (Chốt #4)
    if has_subs:
        step_num += 1
        nxt_v = f"[v{step_num}]"
        src_fonts = BASE_DIR / "backend" / "fonts"
        if src_fonts.exists() and any(src_fonts.glob("*.ttf")):
            local_fonts = project_dir / "_fonts"
            local_fonts.mkdir(exist_ok=True)
            for ttf in src_fonts.glob("*.ttf"):
                dst_ttf = local_fonts / ttf.name
                if not dst_ttf.exists():
                    shutil.copyfile(ttf, dst_ttf)
            filter_lines.append(f"{v_label}ass=subtitles.ass:fontsdir=_fonts{nxt_v}")
        else:
            filter_lines.append(f"{v_label}ass=subtitles.ass{nxt_v}")
        v_label = nxt_v

    # Final video format guarantee
    filter_lines.append(f"{v_label}format=yuv420p[vout]")

    # Audio mixing pipeline
    mix = project.audio_mix
    orig_src_idx = 0 if project.has_audio else silent_idx
    orig_vol = float(mix.original_volume) if project.has_audio else 0.0
    dub_vol = float(mix.dub_volume)

    filter_lines.append(
        f"[{orig_src_idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
        f"volume={orig_vol:.3f}[orig_base]"
    )

    if dub_input_indices:
        dub_labels: list[str] = []
        for idx, (in_idx, start_sec) in enumerate(dub_input_indices, start=1):
            delay_ms = max(0, int(round(start_sec * 1000)))
            lbl = f"[seg{idx}]"
            filter_lines.append(
                f"[{in_idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
                f"adelay={delay_ms}|{delay_ms}{lbl}"
            )
            dub_labels.append(lbl)

        filter_lines.append(
            f"{''.join(dub_labels)}amix=inputs={len(dub_labels)}:duration=longest:normalize=0,"
            f"apad=whole_dur={duration:.3f},atrim=0:{duration:.3f},"
            f"volume={dub_vol:.3f}[dub_raw]"
        )

        if mix.auto_ducking and project.has_audio and orig_vol > 0.01:
            # Split dub track: one branch triggers sidechaincompress, one mixes into final audio
            filter_lines.append("[dub_raw]asplit=2[dub_sc][dub_mix]")
            ratio = min(20.0, max(1.5, 1.0 / max(0.05, float(mix.ducking_level))))
            filter_lines.append(
                f"[orig_base][dub_sc]sidechaincompress=threshold=0.015:ratio={ratio:.2f}:"
                f"attack=20:release=250:makeup=1[orig_ducked]"
            )
            filter_lines.append(
                "[orig_ducked][dub_mix]amix=inputs=2:duration=first:normalize=0,"
                "alimiter=limit=0.96[aout]"
            )
        else:
            filter_lines.append(
                "[orig_base][dub_raw]amix=inputs=2:duration=first:normalize=0,"
                "alimiter=limit=0.96[aout]"
            )
    else:
        filter_lines.append("[orig_base]alimiter=limit=0.96[aout]")

    # Chốt kỹ thuật #3: ghi toàn bộ bộ lọc vào filter_complex.txt
    filter_script = project_dir / "filter_complex.txt"
    filter_script.write_text(";\n".join(filter_lines), encoding="utf-8")

    output_name = "output.mp4"
    cmd.extend(
        [
            get_filter_complex_file_flag(),
            "filter_complex.txt",
            "-map",
            "[vout]",
            "-map",
            "[aout]",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "17",
            "-preset",
            "medium",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-movflags",
            "+faststart",
            "-shortest",
            "-progress",
            "pipe:1",
            "-nostats",
            output_name,
        ]
    )

    if log:
        log(f"Bắt đầu render MP4 ({width}x{height}) qua filter_complex.txt...")

    render_log_path = project_dir / "ffmpeg_render.log"
    with open(render_log_path, "w", encoding="utf-8") as err_file:
        proc = subprocess.Popen(
            cmd,
            cwd=str(project_dir),
            stdout=subprocess.PIPE,
            stderr=err_file,
            text=True,
            encoding="utf-8",
            env=get_subprocess_env(),
        )

        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if line.startswith("out_time_ms="):
                try:
                    ms = int(line.split("=", 1)[1]) / 1_000_000.0
                    pct = min(98, max(10, int((ms / duration) * 90) + 8))
                    if progress_cb:
                        progress_cb(pct, f"Đang render FFmpeg ({pct}%)...")
                except Exception:
                    pass

        ret = proc.wait()

    stderr_out = render_log_path.read_text(encoding="utf-8", errors="replace") if render_log_path.exists() else ""
    if ret != 0 or not (project_dir / output_name).exists():
        raise RuntimeError(f"FFmpeg render thất bại (mã {ret}): {stderr_out[-600:]}")

    if log:
        log("Render MP4 hoàn tất chuẩn gốc!")
    return output_name
