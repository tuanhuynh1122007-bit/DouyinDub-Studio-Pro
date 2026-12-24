import json
import os
import re
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
PROJECTS_DIR = DATA_DIR / "projects"
CACHE_DIR = DATA_DIR / "cache"
VOICE_PREVIEW_CACHE_DIR = CACHE_DIR / "voice_previews"
TTS_SEGMENT_CACHE_DIR = CACHE_DIR / "tts_segments"
SETTINGS_FILE = DATA_DIR / "settings.json"
COOKIES_FILE = DATA_DIR / "cookies.txt"
PROJECT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")

for _d in (DATA_DIR, PROJECTS_DIR, CACHE_DIR, VOICE_PREVIEW_CACHE_DIR, TTS_SEGMENT_CACHE_DIR):
    _d.mkdir(parents=True, exist_ok=True)


def get_subprocess_env() -> dict[str, str]:
    """Return environment dict enforcing UTF-8 on Windows subprocesses."""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    return env


DEFAULT_SETTINGS = {
    "translation_provider": "auto",  # auto | gemini | openai | google_free
    "gemini_api_key": "",
    "gemini_model": "gemini-3.5-flash-lite",
    "openai_base_url": "https://api.openai.com/v1",
    "openai_api_key": "",
    "openai_model": "gpt-4o-mini",
    "whisper_model": "small",
    "douyin_parser_url": "",
    "douyin_parser_token": "",
}


def load_settings() -> dict:
    if not SETTINGS_FILE.exists():
        save_settings(DEFAULT_SETTINGS)
        return dict(DEFAULT_SETTINGS)
    try:
        raw = json.loads(SETTINGS_FILE.read_text(encoding="utf-8-sig"))
        merged = dict(DEFAULT_SETTINGS)
        merged.update(raw)
        if merged.get("gemini_model") in ("", "gemini-2.5-flash", "gemini-1.5-flash"):
            merged["gemini_model"] = "gemini-3.5-flash-lite"
        return merged
    except Exception:
        return dict(DEFAULT_SETTINGS)


def save_settings(data: dict) -> dict:
    merged = dict(DEFAULT_SETTINGS)
    merged.update(data)
    SETTINGS_FILE.write_text(
        json.dumps(merged, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return merged


def validate_project_id(project_id: str) -> str:
    pid = (project_id or "").strip()
    if not PROJECT_ID_RE.fullmatch(pid):
        raise ValueError("Mã dự án không hợp lệ.")
    return pid


def get_project_dir(project_id: str, create: bool = True) -> Path:
    pid = validate_project_id(project_id)
    base = PROJECTS_DIR.resolve()
    d = (base / pid).resolve()
    if not d.is_relative_to(base):
        raise ValueError("Đường dẫn dự án không hợp lệ.")
    if create:
        d.mkdir(parents=True, exist_ok=True)
    return d


def resolve_project_file(project_dir: Path, rel_path: str) -> Path:
    raw = (rel_path or "").strip()
    if not raw:
        raise ValueError("Đường dẫn tệp rỗng.")
    candidate = Path(raw)
    if raw.startswith(("/", "\\")) or candidate.is_absolute() or ".." in candidate.parts or ":" in raw:
        raise ValueError(f"Đường dẫn tệp không hợp lệ: {raw}")
    base = project_dir.resolve()
    resolved = (base / candidate).resolve()
    if not resolved.is_relative_to(base) or resolved == base:
        raise ValueError(f"Đường dẫn tệp vượt ra ngoài thư mục dự án: {raw}")
    return resolved


def get_downloads_dir() -> Path:
    """Trả về thư mục Downloads thực tế trên Windows (mặc định ~/Downloads)."""
    if os.name == "nt":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
            ) as key:
                val, _ = winreg.QueryValueEx(key, "{374DE290-123F-4565-9164-39C4925E467B}")
                expanded = Path(os.path.expandvars(str(val)))
                if expanded.exists():
                    return expanded
        except Exception:
            pass
    dl = Path.home() / "Downloads"
    dl.mkdir(parents=True, exist_ok=True)
    return dl
