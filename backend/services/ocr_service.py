from __future__ import annotations

import difflib
import re
import subprocess
import uuid
from pathlib import Path
from typing import Callable, Optional

import cv2
import numpy as np

from config import get_subprocess_env
from models.schemas import BlurBox, Segment

_OCR_ENGINE = None


def _get_ocr_engine():
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        from rapidocr_onnxruntime import RapidOCR

        _OCR_ENGINE = RapidOCR(
            det_use_cls=False,
            det_limit_side_len=480,
            intra_op_num_threads=4,
        )
    return _OCR_ENGINE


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


def _has_text_strokes(gray_img: np.ndarray, scale_w: int, scale_h: int, kernel: np.ndarray) -> tuple[bool, np.ndarray]:
    bright = (gray_img > 195).astype(np.uint8)
    dark_near = cv2.dilate((gray_img < 85).astype(np.uint8), kernel)
    classic_stroke = bright & dark_near

    # Also capture colored/mid-contrast subtitles without heavy black borders via local gradient
    grad_kernel = np.ones((3, 3), np.uint8)
    morph_grad = cv2.morphologyEx(gray_img, cv2.MORPH_GRADIENT, grad_kernel)
    edge_stroke = (morph_grad > 55).astype(np.uint8)

    stroke = classic_stroke | edge_stroke
    band = stroke[
        int(scale_h * 0.06) : int(scale_h * 0.95),
        int(scale_w * 0.10) : int(scale_w * 0.90),
    ]
    if int(band.sum()) < 16:
        return False, stroke
    row_sums = band.sum(axis=1)
    if int((row_sums >= 4).sum()) < 4:
        return False, stroke
    return True, stroke


def _is_same_subtitle_patch(prev_gray: np.ndarray, cur_gray: np.ndarray) -> bool:
    """Compare two subtitle crop patches reliably for both light-on-dark and dark-on-light text."""
    if prev_gray.shape != cur_gray.shape or prev_gray.size == 0:
        return False

    # Mean absolute difference quickly rejects text changes inside uniform white/colored boxes
    if float(np.mean(np.abs(prev_gray.astype(np.int16) - cur_gray.astype(np.int16)))) > 16.0:
        return False

    prev_dark = prev_gray < 110
    cur_dark = cur_gray < 110
    dark_union = int(np.sum(prev_dark | cur_dark))
    if dark_union >= 20:
        dark_iou = int(np.sum(prev_dark & cur_dark)) / dark_union
        if dark_iou < 0.65:
            return False

    prev_bright = prev_gray > 190
    cur_bright = cur_gray > 190
    bright_union = int(np.sum(prev_bright | cur_bright))
    if bright_union >= 20:
        bright_iou = int(np.sum(prev_bright & cur_bright)) / bright_union
        if bright_iou < 0.68:
            return False

    return dark_union >= 20 or bright_union >= 20


def extract_ocr_subtitles(
    video_path: Path,
    project_w: int,
    project_h: int,
    duration: float,
    blur_boxes: Optional[list[BlurBox]] = None,
    log: Optional[Callable[[str], None]] = None,
    progress_cb: Optional[Callable[[int, str], None]] = None,
) -> list[Segment]:
    if not video_path.exists():
        raise FileNotFoundError("Không tìm thấy video nguồn.")

    ocr = _get_ocr_engine()
    fps = 5  # 0.20s độ chính xác khung hình
    scale_w = 512
    cx, cy, cw, ch = _determine_subtitle_crop(project_w, project_h, blur_boxes or [])
    scale_h = max(32, (int(round(ch * (scale_w / max(1, cw)))) // 2) * 2)

    if log:
        log(f"Đang đọc phụ đề cứng trên khung hình ({cw}x{ch} @ {fps} FPS)...")

    cmd = [
        "ffmpeg",
        "-v",
        "quiet",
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

            # Kiểm tra nhanh xem BBox chữ hiện tại còn giữ nguyên trên khung hình không
            if active_text and active_bbox is not None and active_tpl is not None:
                x1, y1, x2, y2 = active_bbox
                cur_patch = gray[y1:y2, x1:x2]
                if _is_same_subtitle_patch(active_tpl, cur_patch):
                    raw_events.append((t_sec, active_text, active_conf))
                    continue

            has_cand, stroke = _has_text_strokes(gray, scale_w, scale_h, kernel)
            if not has_cand:
                active_text = ""
                active_bbox = None
                active_tpl = None
                prev_empty_stroke = None
                continue

            if not active_text and prev_empty_stroke is not None:
                if float(np.mean(stroke ^ prev_empty_stroke)) < 0.015:
                    continue

            res, _ = ocr(img, use_cls=False)
            lines: list[tuple[float, str]] = []
            boxes_kept: list[tuple[int, int, int, int]] = []
            confs: list[float] = []

            if res:
                for box, txt, conf in res:
                    c_val = float(conf)
                    if c_val < 0.60:
                        continue
                    txt_c = re.sub(r"\s+", " ", str(txt)).strip()
                    txt_c = re.sub(r"^[a-zA-Z0-9]\s+(?=[\u4e00-\u9fff])", "", txt_c)
                    txt_c = re.sub(r"(?<=[\u4e00-\u9fff])\s+[a-zA-Z0-9]$", "", txt_c)
                    if not txt_c:
                        continue
                    xs = [p[0] for p in box]
                    ys = [p[1] for p in box]
                    box_h = max(ys) - min(ys)
                    box_cx = (min(xs) + max(xs)) / 2.0 / scale_w
                    # Loại bỏ logo/watermark nhỏ trôi lệch
                    if box_h < scale_h * 0.09:
                        continue
                    if not (0.15 <= box_cx <= 0.85):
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
                prev_empty_stroke = None
                raw_events.append((t_sec, active_text, active_conf))
            else:
                active_text = ""
                active_bbox = None
                active_tpl = None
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
        if gap <= 0.35 and (sim >= 0.70 or txt in prev["text"] or prev["text"] in txt):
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
