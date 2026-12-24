from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
from typing import Optional

import edge_tts

from config import VOICE_PREVIEW_CACHE_DIR
from services import vieneu_tts

VOICE_PRESETS: dict[str, dict] = {
    # --- Vietnamese (vi) ---
    "female_natural": {
        "id": "female_natural",
        "language": "vi",
        "label": "Nữ tự nhiên",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nữ chuẩn miền Bắc, rõ ràng, cân bằng",
    },
    "female_review": {
        "id": "female_review",
        "language": "vi",
        "label": "Nữ review năng động",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": 4,
        "rate_pct": 10,
        "description": "Tươi sáng, nhịp nhanh phù hợp review/bán hàng",
    },
    "female_warm": {
        "id": "female_warm",
        "language": "vi",
        "label": "Nữ trầm ấm kể chuyện",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": -6,
        "rate_pct": -4,
        "description": "Êm ái, sâu lắng cho tâm sự và kể chuyện",
    },
    "female_high": {
        "id": "female_high",
        "language": "vi",
        "label": "Nữ trẻ / dễ thương",
        "gender": "female",
        "voice_name": "vi-VN-HoaiMyNeural",
        "pitch_hz": 10,
        "rate_pct": 6,
        "description": "Cao trẻ trung, sinh động cho clip giải trí",
    },
    "male_natural": {
        "id": "male_natural",
        "language": "vi",
        "label": "Nam tự nhiên (Hải Đăng)",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nam chuẩn, rõ chữ, dễ nghe",
    },
    "male_vinh": {
        "id": "male_vinh",
        "language": "vi",
        "label": "Nam Xuân Vĩnh",
        "gender": "male",
        "voice_name": "vi-VN-XuanVinhNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nam miền Bắc thứ hai, đọc tự nhiên",
    },
    "male_story": {
        "id": "male_story",
        "language": "vi",
        "label": "Nam trầm kể chuyện",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": -8,
        "rate_pct": -3,
        "description": "Trầm ấm, truyền cảm cho phim ngắn & tóm tắt",
    },
    "male_review": {
        "id": "male_review",
        "language": "vi",
        "label": "Nam review dứt khoát",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": 2,
        "rate_pct": 10,
        "description": "Nhanh, dứt khoát cho công nghệ, tin tức, thể thao",
    },
    "male_deep": {
        "id": "male_deep",
        "language": "vi",
        "label": "Nam trầm uy lực",
        "gender": "male",
        "voice_name": "vi-VN-NamMinhNeural",
        "pitch_hz": -14,
        "rate_pct": -5,
        "description": "Rất trầm và đĩnh đạc cho thuyết minh điện ảnh",
    },
    # --- Japanese (ja) ---
    "ja_female_natural": {
        "id": "ja_female_natural",
        "language": "ja",
        "label": "🇯🇵 Nữ Nhật tự nhiên (Nanami)",
        "gender": "female",
        "voice_name": "ja-JP-NanamiNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nữ Nhật chuẩn, tự nhiên cho hội thoại & review",
    },
    "ja_female_anime": {
        "id": "ja_female_anime",
        "language": "ja",
        "label": "🇯🇵 Nữ Nhật năng động (Nanami)",
        "gender": "female",
        "voice_name": "ja-JP-NanamiNeural",
        "pitch_hz": 6,
        "rate_pct": 8,
        "description": "Tươi sáng, sinh động phù hợp anime & clip ngắn",
    },
    "ja_male_natural": {
        "id": "ja_male_natural",
        "language": "ja",
        "label": "🇯🇵 Nam Nhật tự nhiên (Keita)",
        "gender": "male",
        "voice_name": "ja-JP-KeitaNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nam Nhật chuẩn, rõ chữ, cân bằng",
    },
    "ja_male_deep": {
        "id": "ja_male_deep",
        "language": "ja",
        "label": "🇯🇵 Nam Nhật trầm (Keita)",
        "gender": "male",
        "voice_name": "ja-JP-KeitaNeural",
        "pitch_hz": -8,
        "rate_pct": -4,
        "description": "Trầm ấm cho kể chuyện & thuyết minh phim",
    },
    # --- English (en) ---
    "en_female_natural": {
        "id": "en_female_natural",
        "language": "en",
        "label": "🇺🇸 Nữ Anh tự nhiên (Jenny)",
        "gender": "female",
        "voice_name": "en-US-JennyNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nữ Mỹ tự nhiên, rõ ràng, dễ nghe",
    },
    "en_female_review": {
        "id": "en_female_review",
        "language": "en",
        "label": "🇺🇸 Nữ Anh hiện đại (Ava)",
        "gender": "female",
        "voice_name": "en-US-AvaNeural",
        "pitch_hz": 2,
        "rate_pct": 6,
        "description": "Tươi mới, cuốn hút cho Shorts/TikTok tiếng Anh",
    },
    "en_male_natural": {
        "id": "en_male_natural",
        "language": "en",
        "label": "🇺🇸 Nam Anh tự nhiên (Andrew)",
        "gender": "male",
        "voice_name": "en-US-AndrewNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nam Mỹ ấm, tự nhiên như người kể chuyện",
    },
    "en_male_deep": {
        "id": "en_male_deep",
        "language": "en",
        "label": "🇺🇸 Nam Anh trầm (Guy)",
        "gender": "male",
        "voice_name": "en-US-GuyNeural",
        "pitch_hz": -6,
        "rate_pct": -2,
        "description": "Đĩnh đạc, rõ nét cho thuyết minh & review phim",
    },
    # --- Chinese (zh) ---
    "zh_female_natural": {
        "id": "zh_female_natural",
        "language": "zh",
        "label": "🇨🇳 Nữ Trung tự nhiên (Xiaoxiao)",
        "gender": "female",
        "voice_name": "zh-CN-XiaoxiaoNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nữ phổ thông chuẩn, truyền cảm, rất tự nhiên",
    },
    "zh_female_energetic": {
        "id": "zh_female_energetic",
        "language": "zh",
        "label": "🇨🇳 Nữ Trung năng động (Xiaoyi)",
        "gender": "female",
        "voice_name": "zh-CN-XiaoyiNeural",
        "pitch_hz": 4,
        "rate_pct": 6,
        "description": "Tươi sáng, hoạt bát cho Douyin & review",
    },
    "zh_male_natural": {
        "id": "zh_male_natural",
        "language": "zh",
        "label": "🇨🇳 Nam Trung tự nhiên (Yunxi)",
        "gender": "male",
        "voice_name": "zh-CN-YunxiNeural",
        "pitch_hz": 0,
        "rate_pct": 0,
        "description": "Giọng nam trẻ tự nhiên, kể chuyện & đối thoại hay",
    },
    "zh_male_deep": {
        "id": "zh_male_deep",
        "language": "zh",
        "label": "🇨🇳 Nam Trung trầm uy lực (Yunjian)",
        "gender": "male",
        "voice_name": "zh-CN-YunjianNeural",
        "pitch_hz": -4,
        "rate_pct": -2,
        "description": "Trầm mạnh, hợp phim hành động, tiên hiệp & thuyết minh",
    },
}

DEFAULT_PRESETS_BY_LANG: dict[str, tuple[str, str]] = {
    "vi": ("male_natural", "female_natural"),
    "zh": ("zh_male_natural", "zh_female_natural"),
    "ja": ("ja_male_natural", "ja_female_natural"),
    "en": ("en_male_natural", "en_female_natural"),
}


def get_default_presets_for_language(lang: str) -> tuple[str, str]:
    return DEFAULT_PRESETS_BY_LANG.get((lang or "vi").lower(), DEFAULT_PRESETS_BY_LANG["vi"])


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
    import re
    import subprocess
    from config import get_subprocess_env

    clean_text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]+", " ", (text or "")).strip()
    output_path.parent.mkdir(parents=True, exist_ok=True)

    # Nếu dòng chỉ chứa dấu câu/ký hiệu ('...', '?!', '♪') không có âm tiết đọc được -> tạo đoạn lặng ngắn an toàn
    if not clean_text or not re.sub(r"[\W_]+", "", clean_text):
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=48000:cl=mono:d=0.22",
                "-c:a",
                "libmp3lame",
                "-q:a",
                "4",
                str(output_path),
            ],
            capture_output=True,
            env=get_subprocess_env(),
        )
        if output_path.exists() and output_path.stat().st_size > 128:
            return output_path

    # Nếu giọng VI/EN nhưng câu chữ thuần CJK chưa dịch -> chuyển tạm sang giọng CJK tương ứng để không lỗi NoAudioReceived
    eff_voice = voice_name
    if eff_voice.startswith(("vi-", "en-")) and not re.search(r"[A-Za-zÀ-ỹ0-9]", clean_text):
        is_male = any(k in eff_voice for k in ("NamMinh", "XuanVinh", "Guy", "Andrew", "Christopher", "Keita", "Yunxi", "Yunjian"))
        if re.search(r"[\u3040-\u30ff]", clean_text):
            eff_voice = "ja-JP-KeitaNeural" if is_male else "ja-JP-NanamiNeural"
        elif re.search(r"[\u4e00-\u9fff]", clean_text):
            eff_voice = "zh-CN-YunxiNeural" if is_male else "zh-CN-XiaoxiaoNeural"

    if vieneu_tts.handles(eff_voice):
        return await vieneu_tts.synthesize(clean_text, eff_voice, pitch_hz, rate_pct, output_path)
    if eff_voice == "vi-VN-XuanVinhNeural":  # Edge không có giọng này
        eff_voice = "vi-VN-NamMinhNeural"

    rate_str = format_rate(rate_pct)
    pitch_str = format_pitch(pitch_hz)

    last_exc: Optional[Exception] = None
    for attempt in range(max_retries):
        try:
            communicate = edge_tts.Communicate(
                text=clean_text,
                voice=eff_voice,
                rate=rate_str,
                pitch=pitch_str,
            )
            await asyncio.wait_for(communicate.save(str(output_path)), timeout=18.0)
            if output_path.exists() and output_path.stat().st_size > 128:
                return output_path
        except Exception as exc:
            last_exc = exc
            output_path.unlink(missing_ok=True)
            if attempt < max_retries - 1:
                await asyncio.sleep(0.75 * (attempt + 1))

    raise RuntimeError(f"Edge-TTS thất bại sau {max_retries} lần thử: {type(last_exc).__name__}: {str(last_exc)[:70]}")


async def preview_voice(
    voice_name: str,
    pitch_hz: int = 0,
    rate_pct: int = 0,
    text: Optional[str] = None,
) -> Path:
    default_samples = {
        "zh-CN": "你好！这是DouyinDub Studio Pro的中文配音试听，声音自然清晰。",
        "ja-JP": "こんにちは！DouyinDub Studio Proの音声テストです。自然でクリアな吹き替えを作成します。",
        "en-US": "Hello! This is a voice preview from DouyinDub Studio Pro for crisp, natural video dubbing.",
        "vi-VN": (
            "Xin chào! Đây là giọng đọc thử nghiệm của DouyinDub Studio Pro, "
            "giúp lồng tiếng video tự nhiên và sắc nét."
        ),
    }
    locale_prefix = "-".join((voice_name or "vi-VN").split("-")[:2])
    sample_text = (text or "").strip() or default_samples.get(locale_prefix, default_samples["vi-VN"])
    key = f"{voice_name}|{format_pitch(pitch_hz)}|{format_rate(rate_pct)}|{sample_text}"
    if vieneu_tts.handles(voice_name):
        key = f"vieneu:{vieneu_tts.VOICES[voice_name]}|{key}"  # đổi người đọc thì không dùng lại file cũ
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
