from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import quote, unquote

import httpx

from config import COOKIES_FILE, get_subprocess_env, load_settings

MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1"
)
DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def extract_url_from_text(text: str) -> str:
    """Chốt kỹ thuật #9: bóc URL từ văn bản share hỗn hợp của Douyin."""
    raw = (text or "").strip()
    match = re.search(r"https?://[^\s\"'<>]+", raw)
    if not match:
        return raw
    url = match.group(0).rstrip(".,;!?)]}，。！？、")
    return url


def detect_platform(url: str) -> str:
    low = url.lower()
    if "douyin.com" in low or "iesdouyin.com" in low:
        return "douyin"
    if "tiktok.com" in low:
        return "tiktok"
    if "youtube.com" in low or "youtu.be" in low:
        return "youtube"
    if "bilibili.com" in low or "b23.tv" in low:
        return "bilibili"
    return "web"


def probe_media(video_path: Path) -> dict:
    """Đọc width, height, fps, duration, has_audio bằng ffprobe."""
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(video_path),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {res.stderr}")

    data = json.loads(res.stdout or "{}")
    streams = data.get("streams", [])
    fmt = data.get("format", {})

    v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not v_stream:
        raise RuntimeError("Không tìm thấy luồng video hợp lệ trong file.")

    width = int(v_stream.get("width") or 1080)
    height = int(v_stream.get("height") or 1920)
    # Handle rotation metadata if any
    tags = v_stream.get("tags") or {}
    side_data = v_stream.get("side_data_list") or []
    rotation = 0
    if "rotate" in tags:
        try:
            rotation = abs(int(round(float(tags["rotate"]))))
        except Exception:
            rotation = 0
    for sd in side_data:
        if "rotation" in sd:
            try:
                rotation = abs(int(round(float(sd["rotation"]))))
            except Exception:
                pass
    if rotation in (90, 270):
        width, height = height, width

    fps = 30.0
    r_fps = v_stream.get("r_frame_rate") or v_stream.get("avg_frame_rate") or "30/1"
    if "/" in str(r_fps):
        num, den = str(r_fps).split("/", 1)
        try:
            n, d = float(num), float(den)
            if d > 0 and n > 0:
                fps = round(n / d, 3)
        except Exception:
            fps = 30.0

    duration = 0.0
    try:
        duration = float(fmt.get("duration") or v_stream.get("duration") or 0.0)
    except Exception:
        duration = 0.0

    return {
        "width": width,
        "height": height,
        "fps": fps,
        "duration": round(duration, 3),
        "has_audio": a_stream is not None,
        "video_codec": str(v_stream.get("codec_name") or "").lower(),
        "codec_tag": str(v_stream.get("codec_tag_string") or "").lower(),
        "pix_fmt": str(v_stream.get("pix_fmt") or "").lower(),
    }


def ensure_browser_compatible_h264(
    video_path: Path,
    log: Optional[Callable[[str], None]] = None,
    force: bool = False,
    output_path: Optional[Path] = None,
) -> bool:
    """Chuyển video HEVC / hev1 (ByteVC1) / 10-bit / MPEG-4 sang H.264 avc1 yuv420p +faststart
    để trình duyệt và WebView không bao giờ rơi vào cảnh chỉ phát tiếng + chữ mà đứng/đen hình.
    Có output_path thì ghi ra file đó và giữ nguyên video gốc."""
    meta = probe_media(video_path)
    v_codec = meta.get("video_codec", "")
    v_tag = meta.get("codec_tag", "")
    pix_fmt = meta.get("pix_fmt", "")
    is_compat = (
        v_codec == "h264"
        and v_tag != "hev1"
        and pix_fmt in ("yuv420p", "yuvj420p", "")
    )
    if is_compat and not force:
        return False

    if log:
        log(f"Phát hiện luồng hình {v_codec or 'lạ'} ({pix_fmt or 'raw'}) -> đồng bộ sang H.264 avc1 tương thích trình phát...")
    target = output_path or video_path
    staging = target.with_name(f"{target.stem}.part.mp4")
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(video_path),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-vf",
        "crop=trunc(iw/2)*2:trunc(ih/2)*2",  # yuv420p không nhận cạnh lẻ
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-movflags",
        "+faststart",
        str(staging),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode != 0 or not staging.exists() or staging.stat().st_size < 4096:
        staging.unlink(missing_ok=True)
        raise RuntimeError(f"Không thể đồng bộ video sang H.264: {(res.stderr or '')[-400:]}")
    staging.replace(target)
    return True


def generate_thumbnail(video_path: Path, thumb_path: Path) -> Optional[Path]:
    cmd = [
        "ffmpeg",
        "-y",
        "-ss",
        "0.5",
        "-i",
        str(video_path),
        "-vframes",
        "1",
        "-vf",
        "scale=360:-2",
        str(thumb_path),
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
    )
    if res.returncode == 0 and thumb_path.exists():
        return thumb_path
    return None


def _run_yt_dlp(url: str, output_mp4: Path, log: Callable[[str], None]) -> tuple[bool, str, Optional[str]]:
    """Tầng 1: Tải bằng yt-dlp (tự nạp cookies.txt nếu có)."""
    out_tpl = str(output_mp4.parent / "dl_%(id)s.%(ext)s")
    cmd = [
        sys.executable,
        "-m",
        "yt_dlp",
        "--no-playlist",
        "--concurrent-fragments",
        "4",
        "-f",
        "bestvideo+bestaudio/best",
        "--merge-output-format",
        "mp4",
        "-o",
        out_tpl,
        "--print",
        "title",
        "--no-simulate",
    ]
    if COOKIES_FILE.exists() and COOKIES_FILE.stat().st_size > 10:
        cmd.extend(["--cookies", str(COOKIES_FILE)])
        log("Đã nạp cookies.txt cho yt-dlp.")

    cmd.append(url)
    log("Tầng 1 (yt-dlp): Đang thử tải video độ phân giải cao nhất...")

    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=get_subprocess_env(),
        timeout=180,
    )
    candidates = sorted(
        [p for p in output_mp4.parent.glob("dl_*") if p.is_file() and p.stat().st_size > 1024],
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if res.returncode == 0 and candidates:
        downloaded = candidates[0]
        if downloaded.suffix.lower() != ".mp4":
            conv = subprocess.run(
                ["ffmpeg", "-y", "-i", str(downloaded), "-c", "copy", str(output_mp4)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=get_subprocess_env(),
            )
            if conv.returncode != 0:
                log("Stream copy sang MP4 không tương thích codec -> đang chuyển mã chuẩn H.264/AAC...")
                conv = subprocess.run(
                    [
                        "ffmpeg",
                        "-y",
                        "-i",
                        str(downloaded),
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
                        str(output_mp4),
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    env=get_subprocess_env(),
                )
            downloaded.unlink(missing_ok=True)
            if conv.returncode != 0 or not output_mp4.exists():
                return False, "", conv.stderr[-400:]
        else:
            if output_mp4.exists():
                output_mp4.unlink()
            downloaded.rename(output_mp4)
        title = (res.stdout or "").strip().splitlines()[-1] if (res.stdout or "").strip() else ""
        return True, title, None

    err = (res.stderr or res.stdout or "yt-dlp failed").strip()
    return False, "", err[-500:]


def _extract_aweme_id(final_url: str) -> Optional[str]:
    for pat in (r"/video/(\d+)", r"modal_id=(\d+)", r"/note/(\d+)", r"item_ids=(\d+)"):
        m = re.search(pat, final_url)
        if m:
            return m.group(1)
    return None


def _find_play_urls_in_obj(obj) -> list[str]:
    h264_urls: list[str] = []
    other_urls: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in ("play_addr_h264", "play_addr", "play_addr_lowbr") and isinstance(v, dict):
                u_list = v.get("url_list") or []
                target = h264_urls if k == "play_addr_h264" else other_urls
                for u in u_list:
                    if isinstance(u, str) and u.startswith("http"):
                        target.append(u)
            else:
                sub = _find_play_urls_in_obj(v)
                other_urls.extend(sub)
    elif isinstance(obj, list):
        for item in obj:
            other_urls.extend(_find_play_urls_in_obj(item))
    return h264_urls + other_urls


def _resolve_douyin_direct(url: str, output_mp4: Path, log: Callable[[str], None]) -> tuple[bool, str, Optional[str]]:
    """Tầng 2: Follow redirect v.douyin.com -> bóc aweme_id / mobile share -> playwm->play."""
    log("Tầng 2 (Douyin Direct Resolver): Đang phân giải link rút gọn & gỡ watermark...")
    headers = {"User-Agent": MOBILE_UA, "Referer": "https://www.douyin.com/"}
    try:
        with httpx.Client(follow_redirects=True, timeout=25.0, headers=headers) as client:
            resp = client.get(url)
            final_url = str(resp.url)
            aweme_id = _extract_aweme_id(final_url)
            title = ""
            candidate_urls: list[str] = []

            if aweme_id:
                log(f"Đã tách được aweme_id: {aweme_id}")
                # Try mobile share page
                share_url = f"https://www.iesdouyin.com/share/video/{aweme_id}/"
                share_resp = client.get(share_url)
                html = share_resp.text or ""

                # Look for window._ROUTER_DATA JSON
                m = re.search(r"window\._ROUTER_DATA\s*=\s*(\{.*?\})\s*;?\s*</script>", html, re.S)
                if m:
                    try:
                        router_data = json.loads(m.group(1))
                        candidate_urls.extend(_find_play_urls_in_obj(router_data))
                        desc_m = re.search(r'"desc"\s*:\s*"([^"]+)"', m.group(1))
                        if desc_m:
                            title = desc_m.group(1)
                    except Exception:
                        pass

                # Also check RENDER_DATA
                if not candidate_urls:
                    m2 = re.search(r'id="RENDER_DATA"[^>]*>(.*?)</script>', html, re.S)
                    if m2:
                        try:
                            decoded = unquote(m2.group(1))
                            render_data = json.loads(decoded)
                            candidate_urls.extend(_find_play_urls_in_obj(render_data))
                        except Exception:
                            pass

                # Fallback regex for aweme/v1/play
                if not candidate_urls:
                    for pm in re.findall(r"https?://[^\s\"'\\]+play(?:wm)?[^\s\"'\\]+", html):
                        candidate_urls.append(pm.replace("\\u002F", "/"))

                # Legacy iteminfo API
                if not candidate_urls:
                    api_url = f"https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids={aweme_id}"
                    api_resp = client.get(api_url)
                    if api_resp.status_code == 200:
                        try:
                            j = api_resp.json()
                            candidate_urls.extend(_find_play_urls_in_obj(j))
                            items = j.get("item_list") or []
                            if items and not title:
                                title = items[0].get("desc") or ""
                        except Exception:
                            pass

            # Convert playwm -> play to remove watermark
            normalized_urls: list[str] = []
            for cu in candidate_urls:
                no_wm = cu.replace("playwm", "play")
                if no_wm not in normalized_urls:
                    normalized_urls.append(no_wm)

            for video_url in normalized_urls:
                try:
                    with client.stream("GET", video_url, headers={"User-Agent": MOBILE_UA}) as r:
                        if r.status_code in (200, 206):
                            ctype = r.headers.get("content-type", "")
                            if "html" in ctype.lower():
                                continue
                            with open(output_mp4, "wb") as f:
                                for chunk in r.iter_bytes(chunk_size=65536):
                                    f.write(chunk)
                            if output_mp4.exists() and output_mp4.stat().st_size > 20000:
                                return True, title, None
                except Exception:
                    continue

            return False, "", "Không lấy được luồng MP4 từ Douyin Direct Resolver (Douyin có thể đang yêu cầu cookies/captcha)."
    except Exception as exc:
        return False, "", f"Lỗi kết nối Tầng 2: {exc}"


def _extract_url_from_parser_json(data) -> Optional[str]:
    if isinstance(data, dict):
        for key in ("nwm_video_url", "no_watermark_url", "play", "video_url", "url", "download_url"):
            val = data.get(key)
            if isinstance(val, str) and val.startswith("http"):
                return val
        for subkey in ("data", "result", "video", "aweme_detail"):
            if subkey in data:
                found = _extract_url_from_parser_json(data[subkey])
                if found:
                    return found
    return None


def _resolve_via_custom_parser(url: str, output_mp4: Path, log: Callable[[str], None]) -> tuple[bool, str, Optional[str]]:
    """Tầng 3: Gọi URL Parser API tùy chọn trong Settings."""
    settings = load_settings()
    parser_url = (settings.get("douyin_parser_url") or "").strip()
    if not parser_url:
        return False, "", "Chưa cấu hình Douyin Parser API trong Settings."

    log("Tầng 3 (Custom Parser API): Đang gửi yêu cầu phân tích link...")
    headers = {"User-Agent": DESKTOP_UA}
    token = (settings.get("douyin_parser_token") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"

    try:
        with httpx.Client(timeout=30.0, follow_redirects=True, headers=headers) as client:
            if "{url}" in parser_url:
                resp = client.get(parser_url.replace("{url}", quote(url, safe="")))
            else:
                resp = client.get(parser_url, params={"url": url})
                if resp.status_code >= 400:
                    resp = client.post(parser_url, json={"url": url})
            resp.raise_for_status()
            j = resp.json()
            mp4_url = _extract_url_from_parser_json(j)
            if not mp4_url:
                return False, "", "Parser API không trả về URL video hợp lệ."
            with client.stream("GET", mp4_url) as r:
                r.raise_for_status()
                with open(output_mp4, "wb") as f:
                    for chunk in r.iter_bytes(chunk_size=65536):
                        f.write(chunk)
            if output_mp4.exists() and output_mp4.stat().st_size > 20000:
                title = ""
                if isinstance(j, dict):
                    title = str(j.get("title") or j.get("desc") or "")
                return True, title, None
            return False, "", "File tải từ Parser API quá nhỏ hoặc rỗng."
    except Exception as exc:
        return False, "", f"Lỗi Tầng 3 Parser API: {exc}"


def download_video_from_url(
    raw_input: str,
    project_dir: Path,
    log: Callable[[str], None],
) -> dict:
    url = extract_url_from_text(raw_input)
    if not url.startswith("http"):
        raise RuntimeError("Không tìm thấy URL hợp lệ trong nội dung đã nhập.")

    platform = detect_platform(url)
    output_mp4 = project_dir / "source.mp4"
    errors: list[str] = []

    # Tier 1: yt-dlp
    ok, title, err = _run_yt_dlp(url, output_mp4, log)
    if not ok and err:
        errors.append(f"Tầng 1 (yt-dlp): {err}")
        log(f"Tầng 1 không thành công -> chuyển tầng tiếp theo.")

    # Tier 2: Douyin direct resolver
    if not ok and platform == "douyin":
        ok, title2, err2 = _resolve_douyin_direct(url, output_mp4, log)
        if ok:
            title = title or title2
        elif err2:
            errors.append(f"Tầng 2 (Direct): {err2}")

    # Tier 3: Custom Parser API
    if not ok:
        ok, title3, err3 = _resolve_via_custom_parser(url, output_mp4, log)
        if ok:
            title = title or title3
        elif err3:
            errors.append(f"Tầng 3 (Parser API): {err3}")

    if not ok or not output_mp4.exists():
        detail = " | ".join(errors)
        raise RuntimeError(
            f"Không thể tải video từ link này. {detail}. "
            "Gợi ý: Hãy nạp file cookies.txt trong Cài đặt hoặc tải MP4 trực tiếp từ máy."
        )

    ensure_browser_compatible_h264(output_mp4, log=log)
    meta = probe_media(output_mp4)
    thumb = generate_thumbnail(output_mp4, project_dir / "thumb.jpg")
    return {
        "url": url,
        "platform": platform,
        "title": title.strip() if title else f"Video {platform.capitalize()}",
        "meta": meta,
        "thumbnail_file": thumb.name if thumb else None,
    }


def import_local_video_file(src_path: Path, project_dir: Path) -> dict:
    output_mp4 = project_dir / "source.mp4"
    if src_path.suffix.lower() == ".mp4":
        shutil.copyfile(src_path, output_mp4)
        ensure_browser_compatible_h264(output_mp4)
    else:
        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            str(src_path),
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
            str(output_mp4),
        ]
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=get_subprocess_env(),
        )
        if res.returncode != 0:
            raise RuntimeError(f"Không thể chuyển đổi file sang MP4: {res.stderr[-400:]}")

    meta = probe_media(output_mp4)
    thumb = generate_thumbnail(output_mp4, project_dir / "thumb.jpg")
    return {
        "meta": meta,
        "thumbnail_file": thumb.name if thumb else None,
    }
