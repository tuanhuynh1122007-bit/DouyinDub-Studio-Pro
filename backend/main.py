from __future__ import annotations

import os
import re
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Iterator, Optional

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from config import (
    BASE_DIR,
    COOKIES_FILE,
    get_downloads_dir,
    get_project_dir,
    get_subprocess_env,
    load_settings,
    save_settings,
)
from models.schemas import (
    AutoDetectSpeakersRequest,
    BlurBox,
    ImportSrtRequest,
    ImportUrlRequest,
    PolishSubtitlesRequest,
    Project,
    Segment,
    SettingsUpdate,
    TranscribeRequest,
    TranslateRequest,
    VoicePreviewRequest,
)
from services.downloader import download_video_from_url, import_local_video_file
from services.job_manager import job_manager
from services.ocr_service import extract_ocr_subtitles
from services.renderer import render_project_mp4
from services.stt_service import detect_whisper_device, extract_wav_16k, transcribe_video
from services.translator import translate_segments
from services.vi_polisher import TRANSLATION_STYLE_PRESETS, polish_segment_list
from services.tts_service import generate_all_tts, regenerate_single_segment
from services.voice_analyzer import analyze_segments_gender
from services.voice_presets import list_presets, preview_voice

app = FastAPI(title="DouyinDub Studio Pro API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Range", "Accept-Ranges", "Content-Length", "Content-Disposition"],
)


# ---------------------------------------------------------------------------
# HTTP 206 Partial Content Media Streaming (Chốt kỹ thuật #8)
# ---------------------------------------------------------------------------
def _iter_file_range(path: Path, start: int, length: int, chunk_size: int = 65536) -> Iterator[bytes]:
    with open(path, "rb") as f:
        f.seek(start)
        remaining = length
        while remaining > 0:
            read_size = min(chunk_size, remaining)
            data = f.read(read_size)
            if not data:
                break
            remaining -= len(data)
            yield data


def stream_media_file(
    request: Request,
    file_path: Path,
    media_type: str,
    download_filename: Optional[str] = None,
) -> Response:
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy tệp media.")

    file_size = file_path.stat().st_size
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
    }
    if download_filename:
        headers["Content-Disposition"] = f'attachment; filename="{download_filename}"'

    range_header = request.headers.get("range")
    if not range_header:
        headers["Content-Length"] = str(file_size)
        return StreamingResponse(
            _iter_file_range(file_path, 0, file_size),
            status_code=200,
            media_type=media_type,
            headers=headers,
        )

    m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not m:
        raise HTTPException(status_code=416, detail="Invalid Range header")

    start_s, end_s = m.group(1), m.group(2)
    if start_s == "" and end_s == "":
        raise HTTPException(status_code=416, detail="Empty Range")

    if start_s == "":
        suffix_len = int(end_s)
        start = max(0, file_size - suffix_len)
        end = file_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else file_size - 1

    end = min(end, file_size - 1)
    if start >= file_size or start > end:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{file_size}"},
        )

    chunk_len = end - start + 1
    headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
    headers["Content-Length"] = str(chunk_len)
    return StreamingResponse(
        _iter_file_range(file_path, start, chunk_len),
        status_code=206,
        media_type=media_type,
        headers=headers,
    )


# ---------------------------------------------------------------------------
# Health & Settings
# ---------------------------------------------------------------------------
def _check_binary(name: str) -> bool:
    try:
        r = subprocess.run(
            [name, "-version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=get_subprocess_env(),
            timeout=5,
        )
        return r.returncode == 0
    except Exception:
        return False


@app.get("/api/health")
def health_check():
    device, compute_type = detect_whisper_device()
    settings = load_settings()
    return {
        "status": "ok",
        "ffmpeg": _check_binary("ffmpeg"),
        "ffprobe": _check_binary("ffprobe"),
        "whisper_device": device,
        "whisper_compute_type": compute_type,
        "whisper_model": settings.get("whisper_model", "small"),
        "cookies_present": COOKIES_FILE.exists() and COOKIES_FILE.stat().st_size > 10,
        "cookies_size": COOKIES_FILE.stat().st_size if COOKIES_FILE.exists() else 0,
    }


@app.get("/api/settings")
def get_settings():
    s = load_settings()
    s["cookies_present"] = COOKIES_FILE.exists() and COOKIES_FILE.stat().st_size > 10
    s["cookies_size"] = COOKIES_FILE.stat().st_size if COOKIES_FILE.exists() else 0
    return s


@app.put("/api/settings")
def update_settings(payload: SettingsUpdate):
    current = load_settings()
    patch = {k: v for k, v in payload.model_dump().items() if v is not None}
    current.update(patch)
    saved = save_settings(current)
    saved["cookies_present"] = COOKIES_FILE.exists() and COOKIES_FILE.stat().st_size > 10
    return saved


@app.post("/api/settings/cookies")
async def upload_cookies(file: UploadFile = File(...)):
    content = await file.read()
    if len(content) < 5:
        raise HTTPException(status_code=400, detail="File cookies.txt rỗng hoặc không hợp lệ.")
    text = content.decode("utf-8", errors="replace")
    COOKIES_FILE.write_text(text, encoding="utf-8")
    return {"ok": True, "size": len(text)}


# ---------------------------------------------------------------------------
# Projects CRUD & Import
# ---------------------------------------------------------------------------
@app.get("/api/projects")
def list_projects():
    return job_manager.list_projects()


@app.get("/api/projects/{project_id}")
def get_project(project_id: str):
    try:
        return job_manager.load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Không tìm thấy dự án.")


@app.put("/api/projects/{project_id}")
def save_project(project_id: str, payload: Project):
    if payload.id != project_id:
        payload.id = project_id
    return job_manager.save_project(payload)


@app.delete("/api/projects/{project_id}")
def delete_project(project_id: str):
    pdir = get_project_dir(project_id)
    if pdir.exists():
        shutil.rmtree(pdir, ignore_errors=True)
    return {"ok": True}


@app.post("/api/projects/import-url")
def import_from_url(req: ImportUrlRequest):
    project_id = uuid.uuid4().hex[:10]
    project_dir = get_project_dir(project_id)
    job = job_manager.create_job("import_url", project_id=project_id, step="Đang phân tích & tải video...")

    def _task(log):
        job_manager.update_job(job.id, progress=15, step="Đang tải video không logo...")
        res = download_video_from_url(req.url_or_text, project_dir, log)
        meta = res["meta"]
        project = Project(
            id=project_id,
            title=req.title or res["title"],
            source_url=res["url"],
            platform=res["platform"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            duration=meta["duration"],
            has_audio=meta["has_audio"],
            thumbnail_file=res["thumbnail_file"],
            blur_boxes=[
                BlurBox(
                    id=uuid.uuid4().hex[:8],
                    name="Che phụ đề đáy",
                    enabled=False,
                    mode="boxblur",
                    x=0.06,
                    y=0.76,
                    w=0.88,
                    h=0.11,
                    strength=22,
                )
            ],
        )
        job_manager.save_project(project)
        return {"project_id": project.id, "project": project.model_dump()}

    job_manager.run_in_background(job.id, _task)
    return {"job_id": job.id, "project_id": project_id}


@app.post("/api/projects/upload")
async def upload_local_video(file: UploadFile = File(...)):
    project_id = uuid.uuid4().hex[:10]
    project_dir = get_project_dir(project_id)
    ext = Path(file.filename or "video.mp4").suffix or ".mp4"
    tmp_path = project_dir / f"upload_raw{ext}"

    with open(tmp_path, "wb") as f:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            f.write(chunk)

    try:
        res = import_local_video_file(tmp_path, project_dir)
    finally:
        tmp_path.unlink(missing_ok=True)

    meta = res["meta"]
    title = Path(file.filename or "Video tải lên").stem
    project = Project(
        id=project_id,
        title=title,
        source_url="",
        platform="local",
        width=meta["width"],
        height=meta["height"],
        fps=meta["fps"],
        duration=meta["duration"],
        has_audio=meta["has_audio"],
        thumbnail_file=res["thumbnail_file"],
        blur_boxes=[
            BlurBox(
                id=uuid.uuid4().hex[:8],
                name="Che phụ đề đáy",
                enabled=False,
                mode="boxblur",
                x=0.06,
                y=0.76,
                w=0.88,
                h=0.11,
                strength=22,
            )
        ],
    )
    job_manager.save_project(project)
    return project


# ---------------------------------------------------------------------------
# Pipeline: Transcribe, Voice Analysis, Translate, TTS, Render
# ---------------------------------------------------------------------------
@app.post("/api/projects/{project_id}/transcribe")
def run_transcribe(project_id: str, req: TranscribeRequest):
    project = job_manager.load_project(project_id)
    project_dir = get_project_dir(project_id)
    job = job_manager.create_job("transcribe", project_id=project_id, step="Đang chuẩn bị phân tích phụ đề & giọng nói...")

    def _task(log):
        def _prog(pct: int, msg: str):
            job_manager.update_job(job.id, progress=pct, step=msg)

        wav_path = project_dir / "source_16k.wav"
        video_path = project_dir / (project.source_video_file or "source.mp4")
        if not video_path.exists():
            raise FileNotFoundError("Không tìm thấy source.mp4 trong dự án.")

        segments: list[Segment] = []
        detected_lang = req.language or "zh"

        if req.mode in ("auto_ocr", "ocr_only"):
            _prog(10, "Đang quét phụ đề có sẵn trên khung hình (OCR)...")
            ocr_segs = extract_ocr_subtitles(
                video_path=video_path,
                project_w=project.width,
                project_h=project.height,
                duration=project.duration,
                blur_boxes=project.blur_boxes,
                log=log,
                progress_cb=_prog,
            )
            if req.mode == "ocr_only" or len(ocr_segs) >= 2:
                segments = ocr_segs
                if not wav_path.exists() and project.has_audio:
                    _prog(70, "Đang tách âm thanh để phân tích giọng Nam/Nữ...")
                    extract_wav_16k(video_path, wav_path)

        if not segments and req.mode != "ocr_only":
            _prog(20, "Không có phụ đề cứng -> chuyển sang tách giọng nói (Whisper)...")
            segments, detected_lang = transcribe_video(
                project_dir,
                language=req.language,
                whisper_model=req.whisper_model,
                log=log,
            )

        _prog(80, "Đang phân tích tần số F0 đoán Nam/Nữ cho từng câu...")
        if wav_path.exists():
            analyzed = analyze_segments_gender(
                wav_path=wav_path,
                segments=segments,
                pitch_threshold_hz=project.audio_mix.pitch_threshold_hz,
                default_male_preset=project.audio_mix.default_male_preset,
                default_female_preset=project.audio_mix.default_female_preset,
                apply_presets=True,
            )
        else:
            analyzed = segments

        fresh = job_manager.load_project(project_id)
        fresh.language = detected_lang if detected_lang != "auto" else "zh"
        fresh.segments = analyzed
        job_manager.save_project(fresh)
        log(f"Hoàn tất tách {len(analyzed)} câu & gán giới tính giọng.")
        return {"project": fresh.model_dump()}

    job_manager.run_in_background(job.id, _task)
    return {"job_id": job.id}


@app.get("/api/translation/styles")
def get_translation_styles():
    return TRANSLATION_STYLE_PRESETS


@app.post("/api/projects/{project_id}/translate")
def run_translate(project_id: str, req: TranslateRequest):
    job_manager.load_project(project_id)
    job = job_manager.create_job("translate", project_id=project_id, step="Đang dịch sang tiếng Việt...")

    def _task(log):
        job_manager.update_job(job.id, progress=20, step="Đang dịch ngữ cảnh & chuẩn hóa xưng hô...")
        fresh = job_manager.load_project(project_id)
        cfg = req.translation_config or fresh.translation_config
        if req.translation_config:
            fresh.translation_config = req.translation_config
        ctx = req.context_note or cfg.context_note or fresh.title or ""
        updated_segs = translate_segments(
            fresh.segments,
            segment_ids=req.segment_ids,
            context_note=ctx,
            translation_config=cfg,
            source_language=fresh.language or "zh",
            title=fresh.title or "",
            log=log,
        )
        fresh.segments = updated_segs
        job_manager.save_project(fresh)
        return {"project": fresh.model_dump()}

    job_manager.run_in_background(job.id, _task)
    return {"job_id": job.id}


@app.post("/api/projects/{project_id}/polish-subtitles")
def polish_subtitles(project_id: str, req: PolishSubtitlesRequest):
    project = job_manager.load_project(project_id)
    cfg = req.translation_config or project.translation_config
    project.translation_config = cfg
    target_ids = set(req.segment_ids) if req.segment_ids else None
    updated, eff = polish_segment_list(
        project.segments,
        cfg=cfg,
        title=project.title or "",
        target_ids=target_ids,
        extra_context=cfg.context_note or "",
        apply_fluency=True,
    )
    project.segments = updated
    saved = job_manager.save_project(project)
    return {"project": saved.model_dump(), "effective_pronouns": eff.__dict__}


@app.post("/api/projects/{project_id}/auto-detect-speakers")
def auto_detect_speakers(project_id: str, req: AutoDetectSpeakersRequest):
    project = job_manager.load_project(project_id)
    project_dir = get_project_dir(project_id)
    wav_path = project_dir / "source_16k.wav"
    if not wav_path.exists():
        video_path = project_dir / (project.source_video_file or "source.mp4")
        if not video_path.exists():
            raise HTTPException(status_code=404, detail="Không tìm thấy source.mp4.")
        extract_wav_16k(video_path, wav_path)

    project.audio_mix.pitch_threshold_hz = req.pitch_threshold_hz
    project.segments = analyze_segments_gender(
        wav_path=wav_path,
        segments=project.segments,
        pitch_threshold_hz=req.pitch_threshold_hz,
        default_male_preset=project.audio_mix.default_male_preset,
        default_female_preset=project.audio_mix.default_female_preset,
        apply_presets=req.apply_presets,
    )
    return job_manager.save_project(project)


# ---------------------------------------------------------------------------
# TTS Presets & Generation
# ---------------------------------------------------------------------------
@app.get("/api/tts/presets")
def get_tts_presets():
    return list_presets()


@app.post("/api/tts/preview-voice")
async def api_preview_voice(req: VoicePreviewRequest):
    try:
        mp3_path = await preview_voice(
            voice_name=req.voice_name,
            pitch_hz=req.pitch_hz,
            rate_pct=req.rate_pct,
            text=req.text,
        )
        return FileResponse(path=str(mp3_path), media_type="audio/mpeg", filename=mp3_path.name)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Lỗi tạo giọng nghe thử: {exc}")


@app.post("/api/projects/{project_id}/tts/generate-all")
def run_generate_all_tts(project_id: str):
    job_manager.load_project(project_id)
    project_dir = get_project_dir(project_id)
    job = job_manager.create_job("tts_all", project_id=project_id, step="Đang khởi tạo giọng lồng tiếng...")

    def _task(log):
        fresh = job_manager.load_project(project_id)
        if not fresh.segments:
            raise RuntimeError("Chưa có câu thoại nào để tạo lồng tiếng.")

        def _prog(pct: int, step_msg: str):
            job_manager.update_job(job.id, progress=pct, step=step_msg)

        updated = generate_all_tts(fresh, project_dir, log=log, progress_cb=_prog)
        job_manager.save_project(updated)
        return {"project": updated.model_dump()}

    job_manager.run_in_background(job.id, _task)
    return {"job_id": job.id}


@app.post("/api/projects/{project_id}/tts/segment/{seg_id}")
def run_regenerate_segment(project_id: str, seg_id: str, payload: Optional[Segment] = None):
    project = job_manager.load_project(project_id)
    project_dir = get_project_dir(project_id)
    if payload is not None:
        for i, s in enumerate(project.segments):
            if s.id == seg_id:
                project.segments[i] = payload
                break
        job_manager.save_project(project)
        project = job_manager.load_project(project_id)

    try:
        updated = regenerate_single_segment(project, project_dir, seg_id)
        return job_manager.save_project(updated)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Lỗi tạo lại giọng câu này: {exc}")


@app.post("/api/projects/{project_id}/render")
def run_render(project_id: str):
    job_manager.load_project(project_id)
    project_dir = get_project_dir(project_id)
    job = job_manager.create_job("render", project_id=project_id, step="Đang chuẩn bị render MP4...")

    def _task(log):
        fresh = job_manager.load_project(project_id)

        def _prog(pct: int, step_msg: str):
            job_manager.update_job(job.id, progress=pct, step=step_msg)

        out_name = render_project_mp4(fresh, project_dir, log=log, progress_cb=_prog)
        fresh.output_video_file = out_name
        job_manager.save_project(fresh)

        # Tự động chép bản thành phẩm vào thư mục Downloads của Windows
        dl_dir = get_downloads_dir()
        safe_title = re.sub(r'[<>:"/\\|?*]+', "_", fresh.title or "DouyinDub").strip(" ._")[:60] or "DouyinDub"
        dl_path = dl_dir / f"{safe_title}_{fresh.id}_vi.mp4"
        shutil.copyfile(project_dir / out_name, dl_path)
        log(f"Đã lưu bản thành phẩm vào Downloads: {dl_path}")

        return {"project": fresh.model_dump(), "output_file": out_name, "downloads_file": str(dl_path)}

    job_manager.run_in_background(job.id, _task)
    return {"job_id": job.id}


@app.get("/api/jobs/{job_id}")
def get_job_status(job_id: str):
    job = job_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ.")
    return job


# ---------------------------------------------------------------------------
# Media & File Endpoints
# ---------------------------------------------------------------------------
@app.get("/api/projects/{project_id}/source-video")
def get_source_video(project_id: str, request: Request):
    project = job_manager.load_project(project_id)
    path = get_project_dir(project_id) / (project.source_video_file or "source.mp4")
    return stream_media_file(request, path, "video/mp4")


@app.get("/api/projects/{project_id}/dub-preview")
def get_dub_preview(project_id: str, request: Request):
    project = job_manager.load_project(project_id)
    fname = project.dub_preview_file or "dub_preview.mp3"
    path = get_project_dir(project_id) / fname
    return stream_media_file(request, path, "audio/mpeg")


@app.get("/api/projects/{project_id}/segment-audio/{seg_id}")
def get_segment_audio(project_id: str, seg_id: str, request: Request):
    project = job_manager.load_project(project_id)
    seg = next((s for s in project.segments if s.id == seg_id), None)
    if not seg or not seg.tts_file:
        raise HTTPException(status_code=404, detail="Câu này chưa có file âm thanh TTS.")
    path = get_project_dir(project_id) / seg.tts_file
    return stream_media_file(request, path, "audio/mpeg")


@app.get("/api/projects/{project_id}/output-video")
def get_output_video(project_id: str, request: Request, download: int = 0):
    project = job_manager.load_project(project_id)
    fname = project.output_video_file or "output.mp4"
    path = get_project_dir(project_id) / fname
    dl_name = f"{re.sub(r'[^a-zA-Z0-9_-]+', '_', project.title)[:40] or 'douyindub'}_vi.mp4" if download else None
    return stream_media_file(request, path, "video/mp4", download_filename=dl_name)


@app.get("/api/projects/{project_id}/thumbnail")
def get_thumbnail(project_id: str):
    project = job_manager.load_project(project_id)
    if not project.thumbnail_file:
        raise HTTPException(status_code=404, detail="No thumbnail")
    path = get_project_dir(project_id) / project.thumbnail_file
    if not path.exists():
        raise HTTPException(status_code=404, detail="No thumbnail")
    return FileResponse(str(path), media_type="image/jpeg")


@app.post("/api/projects/{project_id}/open-folder")
def open_project_folder(project_id: str):
    pdir = get_project_dir(project_id)
    if os.name == "nt":
        out = pdir / "output.mp4"
        if out.exists():
            subprocess.Popen(["explorer", f"/select,{out}"])
        else:
            os.startfile(str(pdir))  # type: ignore[attr-defined]
    return {"ok": True, "path": str(pdir)}


# ---------------------------------------------------------------------------
# SRT Export / Import
# ---------------------------------------------------------------------------
def _sec_to_srt_time(seconds: float) -> str:
    s = max(0.0, float(seconds))
    hrs = int(s // 3600)
    mins = int((s % 3600) // 60)
    secs = int(s % 60)
    ms = int(round((s - int(s)) * 1000))
    if ms >= 1000:
        ms = 999
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"


def _srt_time_to_sec(ts: str) -> float:
    m = re.match(r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})", ts.strip())
    if not m:
        return 0.0
    h, mn, sc, ms = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4).ljust(3, "0"))
    return round(h * 3600 + mn * 60 + sc + ms / 1000.0, 3)


@app.get("/api/projects/{project_id}/export-srt")
def export_srt(project_id: str):
    project = job_manager.load_project(project_id)
    blocks: list[str] = []
    for idx, seg in enumerate(sorted(project.segments, key=lambda s: s.start), start=1):
        txt = (seg.vi_text or seg.source_text or "").strip()
        blocks.append(
            f"{idx}\n{_sec_to_srt_time(seg.start)} --> {_sec_to_srt_time(seg.end)}\n{txt}\n"
        )
    content = "\n".join(blocks)
    return PlainTextResponse(
        content=content,
        headers={"Content-Disposition": f'attachment; filename="{project.id}.srt"'},
    )


@app.post("/api/projects/{project_id}/import-srt")
def import_srt(project_id: str, req: ImportSrtRequest):
    project = job_manager.load_project(project_id)
    raw = req.srt_content.replace("\r\n", "\n").strip()
    entries = re.split(r"\n\s*\n", raw)
    parsed: list[tuple[float, float, str]] = []
    for entry in entries:
        lines = [ln.strip() for ln in entry.split("\n") if ln.strip()]
        if len(lines) < 2:
            continue
        time_line_idx = 1 if "-->" in lines[1] else (0 if "-->" in lines[0] else -1)
        if time_line_idx < 0:
            continue
        parts = lines[time_line_idx].split("-->")
        if len(parts) != 2:
            continue
        start = _srt_time_to_sec(parts[0])
        end = max(start + 0.2, _srt_time_to_sec(parts[1]))
        text = " ".join(lines[time_line_idx + 1 :]).strip()
        parsed.append((start, end, text))

    if not parsed:
        raise HTTPException(status_code=400, detail="Không đọc được dòng phụ đề hợp lệ từ file SRT.")

    if req.replace_existing or not project.segments:
        new_segs: list[Segment] = []
        for idx, (st, en, txt) in enumerate(parsed, start=1):
            old = project.segments[idx - 1] if idx - 1 < len(project.segments) else None
            new_segs.append(
                Segment(
                    id=old.id if old else uuid.uuid4().hex[:8],
                    index=idx,
                    start=st,
                    end=en,
                    source_text=old.source_text if old else "",
                    vi_text=txt,
                    gender=old.gender if old else "female",
                    detected_gender=old.detected_gender if old else "unknown",
                    detected_pitch_hz=old.detected_pitch_hz if old else None,
                    voice_preset=old.voice_preset if old else "female_natural",
                    voice_name=old.voice_name if old else "vi-VN-HoaiMyNeural",
                    pitch_hz=old.pitch_hz if old else 0,
                    rate_pct=old.rate_pct if old else 0,
                )
            )
        project.segments = new_segs
    else:
        for idx, (_, _, txt) in enumerate(parsed):
            if idx < len(project.segments):
                project.segments[idx].vi_text = txt

    return job_manager.save_project(project)


# ---------------------------------------------------------------------------
# Serve built frontend if present (production fallback)
# ---------------------------------------------------------------------------
DIST_DIR = BASE_DIR / "frontend" / "dist"
if DIST_DIR.exists():
    app.mount("/", StaticFiles(directory=str(DIST_DIR), html=True), name="frontend")
