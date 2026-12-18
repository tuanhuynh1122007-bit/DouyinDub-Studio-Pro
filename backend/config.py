import json
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
PROJECTS_DIR = DATA_DIR / "projects"
CACHE_DIR = DATA_DIR / "cache"
VOICE_PREVIEW_CACHE_DIR = CACHE_DIR / "voice_previews"
SETTINGS_FILE = DATA_DIR / "settings.json"
COOKIES_FILE = DATA_DIR / "cookies.txt"

for _d in (DATA_DIR, PROJECTS_DIR, CACHE_DIR, VOICE_PREVIEW_CACHE_DIR):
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
    "gemini_model": "gemini-2.5-flash",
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
        raw = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
        merged = dict(DEFAULT_SETTINGS)
        merged.update(raw)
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


def get_project_dir(project_id: str) -> Path:
    d = PROJECTS_DIR / project_id
    d.mkdir(parents=True, exist_ok=True)
    return d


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
