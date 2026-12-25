from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal, Optional
from pydantic import BaseModel, Field


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


VoiceName = Literal[
    "vi-VN-HoaiMyNeural",
    "vi-VN-NamMinhNeural",
    "vi-VN-XuanVinhNeural",  # chỉ có ở VieNeu
    "ja-JP-NanamiNeural",
    "ja-JP-KeitaNeural",
    "en-US-JennyNeural",
    "en-US-AvaNeural",
    "en-US-AriaNeural",
    "en-US-GuyNeural",
    "en-US-AndrewNeural",
    "en-US-ChristopherNeural",
    "zh-CN-XiaoxiaoNeural",
    "zh-CN-XiaoyiNeural",
    "zh-CN-YunxiNeural",
    "zh-CN-YunjianNeural",
    "en-US-AvaMultilingualNeural",
    "en-US-AndrewMultilingualNeural",
]
TargetLanguage = Literal["vi", "zh", "ja", "en"]
GenderType = Literal["male", "female"]
DetectedGenderType = Literal["male", "female", "unknown"]
BlurMode = Literal["boxblur", "frosted_dark", "solid"]
DubMode = Literal["single", "multi_speaker"]
TranslationStyle = Literal["auto_smooth", "xuanhuan", "modern_natural", "friends", "dramatic", "action_gritty", "custom"]


class TranslationConfig(BaseModel):
    style: TranslationStyle = "auto_smooth"
    first_person: str = ""
    first_plural: str = ""
    second_person: str = ""
    second_plural: str = ""
    third_male: str = ""
    third_female: str = ""
    person_noun: str = ""
    context_note: str = ""


class Segment(BaseModel):
    id: str
    index: int
    start: float = Field(ge=0.0)
    end: float = Field(ge=0.0)
    source_text: str = ""
    vi_text: str = ""
    note: str = ""
    gender: GenderType = "female"
    detected_gender: DetectedGenderType = "unknown"
    detected_pitch_hz: Optional[float] = None
    voice_preset: str = "female_natural"
    voice_name: VoiceName = "vi-VN-HoaiMyNeural"
    pitch_hz: int = Field(default=0, ge=-15, le=15)
    rate_pct: int = Field(default=0, ge=-25, le=35)
    tts_file: Optional[str] = None
    tts_duration: float = 0.0
    applied_tempo: float = 1.0
    overflow: bool = False


class BlurBox(BaseModel):
    id: str
    name: str = "Vùng che mờ"
    enabled: bool = True
    mode: BlurMode = "boxblur"
    x: float = Field(default=0.05, ge=0.0, le=1.0)
    y: float = Field(default=0.72, ge=0.0, le=1.0)
    w: float = Field(default=0.90, ge=0.01, le=1.0)
    h: float = Field(default=0.14, ge=0.01, le=1.0)
    strength: int = Field(default=20, ge=5, le=40)
    color: str = "#000000"
    opacity: float = Field(default=0.75, ge=0.0, le=1.0)


class SubtitleStyle(BaseModel):
    enabled: bool = True
    font_name: str = "Be Vietnam Pro"
    font_size: int = Field(default=44, ge=14, le=120)
    primary_color: str = "#FFFFFF"
    outline_color: str = "#000000"
    outline_width: int = Field(default=3, ge=0, le=12)
    bg_box: bool = True
    bg_opacity: float = Field(default=0.55, ge=0.0, le=1.0)
    margin_v: int = Field(default=140, ge=10, le=800)
    pos_x: float = Field(default=0.50, ge=0.05, le=0.95)
    pos_y: Optional[float] = Field(default=None, ge=0.05, le=0.95)
    align: Literal["left", "center", "right"] = "center"
    lock_to_blur: bool = False
    bold: bool = True


class AudioMixConfig(BaseModel):
    original_volume: float = Field(default=0.22, ge=0.0, le=1.5)
    dub_volume: float = Field(default=1.05, ge=0.0, le=2.0)
    auto_ducking: bool = True
    ducking_level: float = Field(default=0.25, ge=0.05, le=0.8)
    dub_mode: DubMode = "multi_speaker"
    single_preset: Optional[str] = None
    single_pitch_hz: Optional[int] = Field(default=None, ge=-15, le=15)
    single_rate_pct: Optional[int] = Field(default=None, ge=-25, le=35)
    default_male_preset: str = "male_natural"
    default_female_preset: str = "female_natural"
    pitch_threshold_hz: int = Field(default=165, ge=120, le=220)


class Project(BaseModel):
    id: str
    title: str = "Video mới"
    source_url: str = ""
    platform: str = "local"
    created_at: str = Field(default_factory=utc_now_iso)
    updated_at: str = Field(default_factory=utc_now_iso)
    width: int = 1080
    height: int = 1920
    fps: float = 30.0
    duration: float = 0.0
    has_audio: bool = True
    thumbnail_file: Optional[str] = None
    source_video_file: str = "source.mp4"
    dub_preview_file: Optional[str] = None
    output_video_file: Optional[str] = None
    language: str = "zh"
    target_language: TargetLanguage = "vi"
    segments: list[Segment] = Field(default_factory=list)
    blur_boxes: list[BlurBox] = Field(default_factory=list)
    subtitle_style: SubtitleStyle = Field(default_factory=SubtitleStyle)
    audio_mix: AudioMixConfig = Field(default_factory=AudioMixConfig)
    translation_config: TranslationConfig = Field(default_factory=TranslationConfig)


class ProjectSummary(BaseModel):
    id: str
    title: str
    platform: str
    created_at: str
    updated_at: str
    width: int
    height: int
    fps: float
    duration: float
    segment_count: int
    has_dub_preview: bool
    has_output: bool
    thumbnail_url: Optional[str] = None


class ImportUrlRequest(BaseModel):
    url_or_text: str
    title: Optional[str] = None


class TranscribeRequest(BaseModel):
    language: str = "auto"
    whisper_model: Optional[str] = None
    mode: Literal["auto_ocr", "hybrid_audio_ocr", "ocr_only", "whisper_only"] = "auto_ocr"


class TranslateRequest(BaseModel):
    segment_ids: Optional[list[str]] = None
    target_language: Optional[TargetLanguage] = None
    context_note: str = ""
    translation_config: Optional[TranslationConfig] = None


class PolishSubtitlesRequest(BaseModel):
    segment_ids: Optional[list[str]] = None
    translation_config: Optional[TranslationConfig] = None


class AutoDetectSpeakersRequest(BaseModel):
    pitch_threshold_hz: int = Field(default=165, ge=120, le=220)
    apply_presets: bool = True


class VoicePreviewRequest(BaseModel):
    voice_name: VoiceName = "vi-VN-HoaiMyNeural"
    pitch_hz: int = Field(default=0, ge=-15, le=15)
    rate_pct: int = Field(default=0, ge=-25, le=35)
    text: Optional[str] = None


class SettingsUpdate(BaseModel):
    translation_provider: Optional[str] = None
    gemini_api_key: Optional[str] = None
    gemini_model: Optional[str] = None
    openai_base_url: Optional[str] = None
    openai_api_key: Optional[str] = None
    openai_model: Optional[str] = None
    whisper_model: Optional[str] = None
    douyin_parser_url: Optional[str] = None
    douyin_parser_token: Optional[str] = None


class ImportSrtRequest(BaseModel):
    srt_content: str
    replace_existing: bool = True


class JobStatus(BaseModel):
    id: str
    project_id: Optional[str] = None
    type: str
    status: Literal["queued", "running", "completed", "failed"] = "queued"
    progress: int = 0
    step: str = ""
    logs: list[str] = Field(default_factory=list)
    error: Optional[str] = None
    result: Optional[dict] = None
    created_at: str = Field(default_factory=utc_now_iso)
    updated_at: str = Field(default_factory=utc_now_iso)
