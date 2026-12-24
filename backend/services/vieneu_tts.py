"""Giọng Việt chạy ngay trên máy bằng VieNeu-TTS v3 Turbo (Apache-2.0), thay cho máy chủ Edge hay treo."""
from __future__ import annotations

import asyncio
import importlib.util
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from config import get_subprocess_env

# Tên giọng trong dự án giữ nguyên, chỉ đổi người đọc
VOICES = {
    "vi-VN-HoaiMyNeural": "Ngọc Huyền",
    "vi-VN-NamMinhNeural": "Hải Đăng",
    "vi-VN-XuanVinhNeural": "Xuân Vĩnh",
}

# Một luồng: mỗi câu đã dùng hết nhân CPU, chạy song song chỉ tốn thêm RAM
_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="vieneu")
_model = None


def handles(voice_name: str) -> bool:
    """False -> dùng Edge như cũ (ngôn ngữ khác, chưa cài vieneu, hoặc đặt DOUYINDUB_VI_TTS=edge)."""
    return (
        voice_name in VOICES
        and os.getenv("DOUYINDUB_VI_TTS", "vieneu") != "edge"
        and importlib.util.find_spec("vieneu") is not None
    )


def _synth(text: str, voice_name: str, pitch_hz: int, rate_pct: int, output_path: Path) -> None:
    global _model
    if _model is None:
        from vieneu import Vieneu

        _model = Vieneu()  # shortcut: giữ model ~1 GB RAM tới khi tắt app, giải phóng khi máy thiếu RAM
    # VieNeu không có cao độ/tốc độ nên chỉnh bằng ffmpeg; 200 Hz là cao độ giọng nói trung bình
    filters = []
    if pitch_hz:
        filters.append(f"rubberband=pitch={1 + pitch_hz / 200:.3f}")
    if rate_pct:
        filters.append(f"atempo={1 + rate_pct / 100:.3f}")
    wav = output_path.with_suffix(".wav")
    try:
        _model.save(_model.infer(text, voice=VOICES[voice_name]), str(wav))
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", str(wav)]
            + (["-af", ",".join(filters)] if filters else [])
            + ["-c:a", "libmp3lame", "-q:a", "2", str(output_path)],
            check=True,
            capture_output=True,
            env=get_subprocess_env(),
        )
    finally:
        wav.unlink(missing_ok=True)


async def synthesize(text: str, voice_name: str, pitch_hz: int, rate_pct: int, output_path: Path) -> Path:
    await asyncio.get_running_loop().run_in_executor(
        _POOL, _synth, text, voice_name, pitch_hz, rate_pct, output_path
    )
    return output_path
