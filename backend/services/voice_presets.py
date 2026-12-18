from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
from typing import Optional

import edge_tts

from config import VOICE_PREVIEW_CACHE_DIR

VOICE_PRESETS: dict[str, dict] = {
    "female_natural": {
        "id": "female_natural",
        "label": "Nữ tự nhiên",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nữ chuẩn miền Bắc, rõ ràng, cân bằng",
    },
    "female_review": {
        "id": "female_review",
        "label": "Nữ review năng động",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": 4,
        "rate_pct": 10,
        "description": "Tươi sáng, nhịp nhanh phù hợp review/bán hàng",
    },
    "female_warm": {
        "id": "female_warm",
        "label": "Nữ trầm ấm kể chuyện",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": -6,
        "rate_pct": -4,
        "description": "Êm ái, sâu lắng cho tâm sự và kể chuyện",
    },
    "female_high": {
        "id": "female_high",
        "label": "Nữ trẻ / dễ thương",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": 10,
        "rate_pct": 6,
        "description": "Cao trẻ trung, sinh động cho clip giải trí",
    },
    "male_natural": {
        "id": "male_natural",
        "label": "Nam tự nhiên",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nam chuẩn, rõ chữ, dễ nghe",
    },
    "male_story": {
        "id": "male_story",
        "label": "Nam trầm kể chuyện",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": -8,
        "rate_pct": -3,
        "description": "Trầm ấm, truyền cảm cho phim ngắn & tóm tắt",
    },
    "male_review": {
        "id": "male_review",
        "label": "Nam review dứt khoát",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": 2,
        "rate_pct": 10,
        "description": "Nhanh, dứt khoát cho công nghệ, tin tức, thể thao",
    },
    "male_deep": {
        "id": "male_deep",
        "label": "Nam trầm uy lực",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": -14,
        "rate_pct": -5,
        "description": "Rất trầm và đĩnh đạc cho thuyết minh điện ảnh",
    },
}


def format_rate(n: int) -> str:
    """Chốt kỹ thuật #6: luôn có dấu + hoặc -, vd '+0%', '+10%', '-5%'."""
    val = max(-50, min(100, int(round(n))))
    return f"{val:+d}%"


def format_pitch(n: int) -> str:
    """Chốt kỹ thuật #6: luôn có dấu + hoặc -, vd '+0Hz', '-8Hz', '+4Hz'."""
    val = max(-50, min(50, int(round(n))))
    return f"{val:+d}Hz"


def get_preset(preset_id: str) -> dict:
    if preset_id in VOICE_PRESETS:
        return VOICE_PRESETS[preset_id]
    return VOICE_PRESETS["female_natural"]


def list_presets() -> list[dict]:
    return list(VOICE_PRESETS.values())


async def synthesize_edge_tts(
    text: str,
    voice_name: str,
    pitch_hz: int,
    rate_pct: int,
    output_path: Path,
    max_retries: int = 4,
) -> Path:
    clean_text = (text or "").strip()
    if not clean_text:
        clean_text = "..."
    rate_str = format_rate(rate_pct)
    pitch_str = format_pitch(pitch_hz)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    last_exc: Optional[Exception] = None
    for attempt in range(max_retries):
        try:
            communicate = edge_tts.Communicate(
                text=clean_text,
                voice=voice_name,
                rate=rate_str,
                pitch=pitch_str,
            )
            await asyncio.wait_for(communicate.save(str(output_path)), timeout=15.0)
            if output_path.exists() and output_path.stat().st_size > 128:
                return output_path
        except Exception as exc:
            last_exc = exc
            output_path.unlink(missing_ok=True)
            if attempt < max_retries - 1:
                await asyncio.sleep(0.5 * (attempt + 1))

    raise RuntimeError(f"Edge-TTS thất bại sau {max_retries} lần thử: {last_exc}")


async def preview_voice(
    voice_name: str,
    pitch_hz: int = 0,
    rate_pct: int = 0,
    text: Optional[str] = None,
) -> Path:
    sample_text = (text or "").strip() or (
        "Xin chào! Đây là giọng đọc thử nghiệm của DouyinDub Studio Pro, "
        "giúp lồng tiếng video tự nhiên và sắc nét."
    )
    key = f"{voice_name}|{format_pitch(pitch_hz)}|{format_rate(rate_pct)}|{sample_text}"
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:20]
    cache_path = VOICE_PREVIEW_CACHE_DIR / f"preview_{digest}.mp3"
    if cache_path.exists() and cache_path.stat().st_size > 512:
        return cache_path
    await synthesize_edge_tts(
        text=sample_text,
        voice_name=voice_name,
        pitch_hz=pitch_hz,
        rate_pct=rate_pct,
        output_path=cache_path,
    )
    return cache_path
