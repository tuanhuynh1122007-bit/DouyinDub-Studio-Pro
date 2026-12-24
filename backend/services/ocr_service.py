from __future__ import annotations

import difflib
import os
import re
import subprocess
import uuid
from pathlib import Path
from typing import Callable, Optional

import cv2
import numpy as np

from config import get_subprocess_env
from models.schemas import BlurBox, Segment

_OCR_ENGINES: dict[str, object] = {}
_JA_OCR_MODEL_DIR = Path(__file__).resolve().parent.parent / "models" / "ocr"


def _get_ocr_engine(language: str = "zh"):
    key = "ja" if (language or "zh").lower().startswith("ja") else "default"
    if key in _OCR_ENGINES:
        return _OCR_ENGINES[key]

    from rapidocr_onnxruntime import RapidOCR

    cpu_threads = max(2, min(6, (os.cpu_count() or 4)))
    kwargs: dict = {
        "det_use_cls": False,
        "det_limit_type": "max",
        "det_limit_side_len": 640,
        "intra_op_num_threads": cpu_threads,
    }
    if key == "ja":
        ja_rec = _JA_OCR_MODEL_DIR / "japan_PP-OCRv4_rec_infer.onnx"
        ja_dict = _JA_OCR_MODEL_DIR / "japan_dict.txt"
        if ja_rec.exists() and ja_dict.exists():
            kwargs["rec_model_path"] = str(ja_rec)
            kwargs["rec_keys_path"] = str(ja_dict)
    _OCR_ENGINES[key] = RapidOCR(**kwargs)
    return _OCR_ENGINES[key]


def _determine_subtitle_crop(project_w: int, project_h: int, blur_boxes: list[BlurBox]) -> tuple[int, int, int, int]:
    """Xác định vùng quét phụ đề: ưu tiên vùng Che phụ đề người dùng đã kéo (nếu có), hoặc mặc định vùng đáy."""
    is_portrait = project_h > project_w
    y0_norm = 0.64 if is_portrait else 0.72
    y1_norm = 0.98
    x0_norm = 0.06
    x1_norm = 0.94

    for b in blur_boxes or []:
        if b.enabled and b.w >= 0.30 and b.y >= 0.45:
            y0_norm = min(y0_norm, max(0.40, b.y - 0.03))
            y1_norm = max(y1_norm, min(1.0, b.y + b.h + 0.03))

    cx = max(0, (int(project_w * x0_norm) // 2) * 2)
    cy = max(0, (int(project_h * y0_norm) // 2) * 2)
    cw = max(16, (int(project_w * (x1_norm - x0_norm)) // 2) * 2)
    ch = max(16, (int(project_h * (y1_norm - y0_norm)) // 2) * 2)
    cw = min(cw, project_w - cx)
    ch = min(ch, project_h - cy)
    return cx, cy, cw, ch


def _compute_glyph_contour(gray_patch: np.ndarray, rgb_patch: Optional[np.ndarray] = None) -> np.ndarray:
    grad_k = np.ones((3, 3), np.uint8)
    luma_grad = cv2.morphologyEx(gray_patch, cv2.MORPH_GRADIENT, grad_k) > 50
    if rgb_patch is not None and rgb_patch.size > 0 and rgb_patch.shape[:2] == gray_patch.shape:
        # Chroma-aware gradient so colored subtitles (red, yellow, orange, cyan, green, blue, pink, purple)
        # pop out sharply even when luminance matches the background!
        hsv_s = cv2.cvtColor(rgb_patch, cv2.COLOR_RGB2HSV)[:, :, 1]
        chroma_grad = cv2.morphologyEx(hsv_s, cv2.MORPH_GRADIENT, grad_k) > 42
        return (luma_grad | chroma_grad).astype(np.uint8)
    return luma_grad.astype(np.uint8)


def _has_text_strokes(
    gray_img: np.ndarray,
    scale_w: int,
    scale_h: int,
    kernel: np.ndarray,
    rgb_img: Optional[np.ndarray] = None,
) -> tuple[bool, np.ndarray, bool]:
    bright = (gray_img > 192).astype(np.uint8)
    dark_near = cv2.dilate((gray_img < 88).astype(np.uint8), kernel)
    classic = bright & dark_near
    edge = _compute_glyph_contour(gray_img, rgb_img)
    stroke = classic | edge

    has_strong_color = False
    if rgb_img is not None and rgb_img.size > 0:
        hsv_s = cv2.cvtColor(rgb_img, cv2.COLOR_RGB2HSV)[:, :, 1]
        s_band = hsv_s[
            int(scale_h * 0.06) : int(scale_h * 0.95),
            int(scale_w * 0.08) : int(scale_w * 0.92),
        ]
        # Vivid colored glyphs (yellow/red/orange/cyan/green/blue/pink/purple)
        high_sat = (s_band > 110)
        if int(high_sat.sum()) >= 36:
            has_strong_color = True
            sat_edges = (hsv_s > 110).astype(np.uint8) & edge
            stroke = stroke | sat_edges

    band = stroke[
        int(scale_h * 0.06) : int(scale_h * 0.95),
        int(scale_w * 0.08) : int(scale_w * 0.92),
    ]
    if int(band.sum()) < 14:
        return False, stroke, has_strong_color
    row_sums = band.sum(axis=1)
    if int((row_sums >= 3).sum()) < 3:
        return False, stroke, has_strong_color
    return True, stroke, has_strong_color


def _build_color_boost_rgb(img_rgb: np.ndarray) -> np.ndarray:
    """Isolate vivid colored or bright-white subtitle strokes as crisp dark ink on pure white."""
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    s = hsv[:, :, 1].astype(np.int16)
    v = hsv[:, :, 2].astype(np.int16)
    avg_s = int(np.mean(s))
    s_thr = max(92, avg_s + 45)
    is_glyph = (s >= s_thr) | ((v >= 220) & (s >= 18))
    out = np.full(img_rgb.shape, 255, dtype=np.uint8)
    out[is_glyph] = (16, 16, 16)
    return out


def _is_same_subtitle_patch(
    prev_gray: np.ndarray,
    cur_gray: np.ndarray,
    prev_stroke: Optional[np.ndarray] = None,
    cur_stroke: Optional[np.ndarray] = None,
) -> bool:
    """Compare two subtitle crop patches reliably:
    1. Fast exact/near-exact box match for dark-on-white or static-background subtitles.
    2. Moving-background-invariant stroke-mask IoU for outlined subtitles floating over fast action scenes."""
    if prev_gray.shape != cur_gray.shape or prev_gray.size == 0:
        return False

    mean_diff = float(np.mean(np.abs(prev_gray.astype(np.int16) - cur_gray.astype(np.int16))))
    if mean_diff <= 16.0:
        prev_dark = prev_gray < 110
        cur_dark = cur_gray < 110
        dark_union = int(np.sum(prev_dark | cur_dark))
        dark_ok = True
        if dark_union >= 20:
            dark_ok = (int(np.sum(prev_dark & cur_dark)) / dark_union) >= 0.65

        prev_bright = prev_gray > 190
        cur_bright = cur_gray > 190
        bright_union = int(np.sum(prev_bright | cur_bright))
        bright_ok = True
        if bright_union >= 20:
            bright_ok = (int(np.sum(prev_bright & cur_bright)) / bright_union) >= 0.68

        if dark_ok and bright_ok and (dark_union >= 20 or bright_union >= 20):
            return True

    # Outlined text over moving background: background pixels change (mean_diff > 16),
    # but the bright-near-dark character glyph strokes stay locked in place!
    if prev_stroke is not None and cur_stroke is not None and prev_stroke.shape == cur_stroke.shape:
        st_union = int(np.sum(prev_stroke | cur_stroke))
        if st_union >= 24:
            st_iou = int(np.sum(prev_stroke & cur_stroke)) / st_union
            if st_iou >= 0.64:
                return True

    return False


def extract_ocr_subtitles(
    video_path: Path,
    project_w: int,
    project_h: int,
    duration: float,
    blur_boxes: Optional[list[BlurBox]] = None,
    language: str = "zh",
    log: Optional[Callable[[str], None]] = None,
    progress_cb: Optional[Callable[[int, str], None]] = None,
    fast_hybrid: bool = False,
) -> list[Segment]:
    if not video_path.exists():
        raise FileNotFoundError("Không tìm thấy video nguồn.")

    lang_norm = (language or "zh").lower()
    ocr = _get_ocr_engine(lang_norm)
    dur_val = float(duration or 0.0)
    if fast_hybrid:
        # In Hybrid Audio+OCR, 5ms vocal bounds come from Audio DSP; OCR only matches CJK glyphs!
        if dur_val > 900.0:
            fps = 1.8
        elif dur_val > 300.0:
            fps = 2.2
        else:
            fps = 2.8
        scale_w = 512
    else:
        if dur_val > 900.0:
            fps = 2.5
        elif dur_val > 300.0:
            fps = 3.0
        else:
            fps = 4.0
        scale_w = 640
    cx, cy, cw, ch = _determine_subtitle_crop(project_w, project_h, blur_boxes or [])
    scale_h = max(32, (int(round(ch * (scale_w / max(1, cw)))) // 2) * 2)

    if log:
        lang_tag = "JA" if lang_norm.startswith("ja") else "EN" if lang_norm.startswith("en") else "ZH"
        log(f"Đang đọc phụ đề cứng trên khung hình ({lang_tag} · {cw}x{ch} @ {fps} FPS)...")

    cmd = [
        "ffmpeg",
        "-v",
        "quiet",
        "-hwaccel",
        "auto",
        "-threads",
        "0",
        "-i",
        str(video_path),
        "-vf",
        f"fps={fps},crop={cw}:{ch}:{cx}:{cy},scale={scale_w}:{scale_h}",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=get_subprocess_env(),
    )
    assert proc.stdout is not None

    frame_bytes = scale_w * scale_h * 3
    kernel = np.ones((7, 7), np.uint8)
    total_expected = max(1, int(round((duration or 1.0) * fps)))

    raw_events: list[tuple[float, str, float]] = []
    active_bbox: Optional[tuple[int, int, int, int]] = None
    active_tpl: Optional[np.ndarray] = None
    active_stroke_tpl: Optional[np.ndarray] = None
    active_text = ""
    active_conf = 0.0
    prev_empty_stroke: Optional[np.ndarray] = None
    frame_idx = 0

    try:
        while True:
            buf = proc.stdout.read(frame_bytes)
            if len(buf) < frame_bytes:
                break
            t_sec = frame_idx / fps
            frame_idx += 1

            if progress_cb and frame_idx % 25 == 0:
                pct = min(65, 10 + int((frame_idx / total_expected) * 55))
                progress_cb(pct, f"Đang quét phụ đề khung hình ({int(t_sec)}s)...")

            img = np.frombuffer(buf, dtype=np.uint8).reshape((scale_h, scale_w, 3))
            gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)

            # Kiểm tra nhanh xem BBox chữ hiện tại còn giữ nguyên trên khung hình không (kể cả chữ màu & nền chuyển động)
            if active_text and active_bbox is not None and active_tpl is not None:
                x1, y1, x2, y2 = active_bbox
                cur_patch = gray[y1:y2, x1:x2]
                cur_rgb_patch = img[y1:y2, x1:x2]
                cur_contour = _compute_glyph_contour(cur_patch, cur_rgb_patch)
                if _is_same_subtitle_patch(active_tpl, cur_patch, active_stroke_tpl, cur_contour):
                    raw_events.append((t_sec, active_text, active_conf))
                    continue

            has_cand, stroke, has_strong_color = _has_text_strokes(gray, scale_w, scale_h, kernel, img)
            if not has_cand:
                active_text = ""
                active_bbox = None
                active_tpl = None
                active_stroke_tpl = None
                prev_empty_stroke = None
                continue

            if not active_text and prev_empty_stroke is not None:
                if float(np.mean(stroke ^ prev_empty_stroke)) < 0.015:
                    continue

            res, _ = ocr(img, use_cls=False)
            if (not res) and has_strong_color:
                boosted = _build_color_boost_rgb(img)
                res, _ = ocr(boosted, use_cls=False)
            lines: list[tuple[float, str]] = []
            boxes_kept: list[tuple[int, int, int, int]] = []
            confs: list[float] = []

            if res:
                for box, txt, conf in res:
                    c_val = float(conf)
                    if c_val < 0.52:
                        continue
                    txt_c = re.sub(r"\s+", " ", str(txt)).strip()
                    if not lang_norm.startswith("en"):
                        txt_c = re.sub(r"^[a-zA-Z0-9]\s+(?=[\u4e00-\u9fff\u3040-\u30ff])", "", txt_c)
                        txt_c = re.sub(r"(?<=[\u4e00-\u9fff\u3040-\u30ff])\s+[a-zA-Z0-9]$", "", txt_c)
                    if not txt_c:
                        continue
                    xs = [p[0] for p in box]
                    ys = [p[1] for p in box]
                    box_h = max(ys) - min(ys)
                    box_cx = (min(xs) + max(xs)) / 2.0 / scale_w
                    # Loại bỏ logo/watermark nhỏ trôi lệch
                    if box_h < scale_h * 0.07:
                        continue
                    if not (0.10 <= box_cx <= 0.90):
                        continue
                    lines.append((float(min(ys)), txt_c))
                    boxes_kept.append((int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))))
                    confs.append(c_val)

            if lines:
                lines.sort(key=lambda x: x[0])
                active_text = " ".join(x[1] for x in lines).strip()
                active_conf = sum(confs) / len(confs)
                x1 = max(0, min(b[0] for b in boxes_kept) - 2)
                y1 = max(0, min(b[1] for b in boxes_kept) - 2)
                x2 = min(scale_w, max(b[2] for b in boxes_kept) + 2)
                y2 = min(scale_h, max(b[3] for b in boxes_kept) + 2)
                active_bbox = (x1, y1, x2, y2)
                active_tpl = gray[y1:y2, x1:x2].copy()
                active_stroke_tpl = _compute_glyph_contour(active_tpl, img[y1:y2, x1:x2]).copy()
                prev_empty_stroke = None
                raw_events.append((t_sec, active_text, active_conf))
            else:
                active_text = ""
                active_bbox = None
                active_tpl = None
                active_stroke_tpl = None
                prev_empty_stroke = stroke
    finally:
        proc.stdout.close()
        proc.wait()

    # Gộp các khung hình liên tiếp có cùng nội dung phụ đề
    merged: list[dict] = []
    step_dt = 1.0 / fps
    for t_sec, txt, c_val in raw_events:
        if not merged:
            merged.append({"start": t_sec, "end": t_sec + step_dt, "text": txt, "conf": c_val, "hits": 1})
            continue
        prev = merged[-1]
        gap = t_sec - prev["end"]
        sim = difflib.SequenceMatcher(None, prev["text"], txt).ratio()
        if gap <= max(0.42, step_dt + 0.14) and (sim >= 0.70 or txt in prev["text"] or prev["text"] in txt):
            prev["end"] = t_sec + step_dt
            prev["hits"] += 1
            prev["conf"] = max(prev["conf"], c_val)
            if len(txt) > len(prev["text"]):
                prev["text"] = txt
        else:
            merged.append({"start": t_sec, "end": t_sec + step_dt, "text": txt, "conf": c_val, "hits": 1})

    segments: list[Segment] = []
    for item in merged:
        dur = item["end"] - item["start"]
        # Bỏ nhiễu 1 frame tự do nếu độ tin cậy thấp; giữ nếu >= 2 frame hoặc conf >= 0.85
        if item["hits"] < 2 and item["conf"] < 0.85:
            continue
        # Bỏ logo tĩnh giữ nguyên quá lâu (> 14s) với <= 3 ký tự
        if dur > 14.0 and len(item["text"]) <= 3:
            continue

        start = round(max(0.0, item["start"]), 3)
        end = round(max(start + 0.25, item["end"]), 3)
        if segments and start < segments[-1].end:
            start = round(segments[-1].end + 0.02, 3)
            end = round(max(start + 0.20, end), 3)

        segments.append(
            Segment(
                id=uuid.uuid4().hex[:8],
                index=len(segments) + 1,
                start=start,
                end=end,
                source_text=item["text"],
                vi_text="",
            )
        )

    if log:
        log(f"OCR đọc được {len(segments)} câu phụ đề có sẵn trên màn hình.")
    return segments
