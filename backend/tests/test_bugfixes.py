from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import config  # noqa: E402
import main  # noqa: E402
from models.schemas import Project, Segment, TranslationConfig  # noqa: E402
from services import downloader, ocr_service, translator, vi_polisher  # noqa: E402
from services.job_manager import job_manager  # noqa: E402


@pytest.fixture
def isolated_projects_dir(tmp_path, monkeypatch):
    projects_dir = tmp_path / "projects"
    projects_dir.mkdir(parents=True, exist_ok=True)
    downloads_dir = tmp_path / "Downloads"
    downloads_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(config, "PROJECTS_DIR", projects_dir)
    monkeypatch.setattr("services.job_manager.PROJECTS_DIR", projects_dir)
    monkeypatch.setattr(main, "get_downloads_dir", lambda: downloads_dir)
    return projects_dir, downloads_dir


# ---------------------------------------------------------------------------
# 1. Security: CORS, project_id validation, path traversal
# ---------------------------------------------------------------------------
def test_cors_blocks_untrusted_origin_on_settings():
    client = TestClient(main.app)
    resp = client.get("/api/settings", headers={"Origin": "https://evil.example.com"})
    assert resp.status_code == 200
    assert resp.headers.get("access-control-allow-origin") != "https://evil.example.com"
    assert resp.headers.get("access-control-allow-origin") != "*"


def test_cors_allows_local_vite_origin():
    client = TestClient(main.app)
    resp = client.get("/api/settings", headers={"Origin": "http://127.0.0.1:5173"})
    assert resp.status_code == 200
    assert resp.headers.get("access-control-allow-origin") == "http://127.0.0.1:5173"


def test_get_nonexistent_project_does_not_create_directory(isolated_projects_dir):
    projects_dir, _ = isolated_projects_dir
    client = TestClient(main.app)
    resp = client.get("/api/projects/does_not_exist_999")
    assert resp.status_code == 404
    assert not (projects_dir / "does_not_exist_999").exists()


def test_invalid_project_id_rejected(isolated_projects_dir):
    client = TestClient(main.app)
    resp = client.get("/api/projects/..%2Fsettings")
    assert resp.status_code in (400, 404)
    with pytest.raises(ValueError):
        config.get_project_dir("../escape")


def test_put_project_rejects_path_traversal_media_fields(isolated_projects_dir):
    projects_dir, _ = isolated_projects_dir
    proj = Project(id="proj123", title="Safe")
    job_manager.save_project(proj)

    client = TestClient(main.app)
    payload = proj.model_dump()
    payload["source_video_file"] = "../../settings.json"
    resp = client.put("/api/projects/proj123", json=payload)
    assert resp.status_code == 400


def test_stream_source_video_blocks_traversal_on_disk(isolated_projects_dir):
    projects_dir, _ = isolated_projects_dir
    secret = projects_dir.parent / "secret.txt"
    secret.write_text("TOP_SECRET", encoding="utf-8")

    proj = Project(id="proj456", title="EvilDisk", source_video_file="../../secret.txt")
    job_manager.save_project(proj)

    client = TestClient(main.app)
    resp = client.get("/api/projects/proj456/source-video")
    assert resp.status_code in (400, 403, 404)
    assert "TOP_SECRET" not in resp.text


# ---------------------------------------------------------------------------
# 2. Stale dub_preview_file cleared on import-srt & transcribe
# ---------------------------------------------------------------------------
def test_import_srt_replace_clears_stale_dub_preview(isolated_projects_dir):
    proj = Project(
        id="proj_srt",
        title="SRT Test",
        dub_preview_file="dub_preview.mp3",
        segments=[
            Segment(id="s1", index=1, start=0.0, end=2.0, vi_text="Old", tts_file="tts/seg_s1.mp3")
        ],
    )
    job_manager.save_project(proj)

    client = TestClient(main.app)
    srt = "1\n00:00:00,000 --> 00:00:02,000\nNew subtitle\n"
    resp = client.post(
        "/api/projects/proj_srt/import-srt",
        json={"srt_content": srt, "replace_existing": True},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["dub_preview_file"] is None


def test_transcribe_clears_stale_dub_preview(isolated_projects_dir, monkeypatch):
    projects_dir, _ = isolated_projects_dir
    pdir = projects_dir / "proj_tr"
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "source.mp4").write_bytes(b"fake")

    proj = Project(
        id="proj_tr",
        title="Transcribe Test",
        has_audio=False,
        dub_preview_file="dub_preview.mp3",
    )
    job_manager.save_project(proj)

    fake_segs = [
        Segment(id="n1", index=1, start=0.0, end=1.0, source_text="你好"),
        Segment(id="n2", index=2, start=1.5, end=2.5, source_text="世界"),
    ]
    monkeypatch.setattr(main, "extract_ocr_subtitles", lambda **kwargs: fake_segs)

    # Run job synchronously by patching run_in_background
    def sync_run(job_id, fn):
        job_manager.update_job(job_id, status="running")
        res = fn(lambda m: None)
        job_manager.update_job(job_id, status="completed", progress=100, result=res)

    monkeypatch.setattr(job_manager, "run_in_background", sync_run)

    client = TestClient(main.app)
    resp = client.post("/api/projects/proj_tr/transcribe", json={"language": "zh", "mode": "ocr_only"})
    assert resp.status_code == 200
    reloaded = job_manager.load_project("proj_tr")
    assert reloaded.dub_preview_file is None


# ---------------------------------------------------------------------------
# 3. Render Downloads copy failure shouldn't fail render & strips newlines
# ---------------------------------------------------------------------------
def test_render_succeeds_even_if_downloads_copy_fails(isolated_projects_dir, monkeypatch):
    projects_dir, _ = isolated_projects_dir
    pdir = projects_dir / "proj_ren"
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "source.mp4").write_bytes(b"fake")

    proj = Project(id="proj_ren", title="Line1\nLine2\r\tTitle")
    job_manager.save_project(proj)

    def fake_render(fresh, project_dir, log=None, progress_cb=None):
        (project_dir / "output.mp4").write_bytes(b"rendered-mp4")
        return "output.mp4"

    monkeypatch.setattr(main, "render_project_mp4", fake_render)
    monkeypatch.setattr(main.shutil, "copyfile", MagicMock(side_effect=PermissionError("denied")))

    def sync_run(job_id, fn):
        job_manager.update_job(job_id, status="running")
        try:
            res = fn(lambda m: None)
            job_manager.update_job(job_id, status="completed", progress=100, result=res)
        except Exception as exc:
            job_manager.update_job(job_id, status="failed", error=str(exc))

    monkeypatch.setattr(job_manager, "run_in_background", sync_run)

    client = TestClient(main.app)
    resp = client.post("/api/projects/proj_ren/render")
    assert resp.status_code == 200
    job = job_manager.get_job(resp.json()["job_id"])
    assert job is not None
    assert job.status == "completed"
    assert job.result["output_file"] == "output.mp4"
    assert job.result["downloads_file"] is None


# ---------------------------------------------------------------------------
# 4. vi_polisher: custom fallback, 'tao' substring bug, protected phrases
# ---------------------------------------------------------------------------
def test_vi_polisher_tao_does_not_trigger_xuanhuan():
    cfg = TranslationConfig(style="auto_smooth", first_person="tao")
    eff = vi_polisher.resolve_effective_pronouns(cfg, title="Review đồ ăn đường phố", segments=[])
    assert eff.style_resolved != "xuanhuan"
    assert eff.second_person != "ngươi"
    assert eff.person_noun != "kẻ"


def test_vi_polisher_custom_partial_in_modern_context_uses_modern_defaults():
    cfg = TranslationConfig(style="custom", first_person="mình")
    eff = vi_polisher.resolve_effective_pronouns(cfg, title="Vlog đi Đà Lạt", segments=[])
    assert eff.first_person == "mình"
    assert eff.second_person == "bạn"
    assert eff.third_male == "anh ta"
    assert eff.person_noun == "người"


def test_vi_polisher_protects_common_vietnamese_collocations():
    eff_xuan = vi_polisher.resolve_effective_pronouns(TranslationConfig(style="xuanhuan"))
    assert (
        vi_polisher.apply_pronouns_to_text("Cái tên này nghe quen quá", eff_xuan)
        == "Cái tên này nghe quen quá"
    )
    assert (
        vi_polisher.apply_pronouns_to_text("Tên đó là gì vậy?", eff_xuan)
        == "Tên đó là gì vậy?"
    )
    assert (
        vi_polisher.apply_pronouns_to_text("Thằng bạn tôi vừa tới", eff_xuan)
        == "Thằng bạn ta vừa tới"
    )

    eff_mod = vi_polisher.resolve_effective_pronouns(TranslationConfig(style="modern_natural"))
    assert (
        vi_polisher.apply_pronouns_to_text("Phong cách rất tao nhã", eff_mod)
        == "Phong cách rất tao nhã"
    )

    eff_grit = vi_polisher.resolve_effective_pronouns(TranslationConfig(style="action_gritty"))
    assert (
        vi_polisher.apply_pronouns_to_text("Đất nước ta thật đẹp", eff_grit)
        == "Đất nước ta thật đẹp"
    )


# ---------------------------------------------------------------------------
# 5. translator: JSON extraction with commentary brackets + missing ID fallback
# ---------------------------------------------------------------------------
def test_extract_json_array_with_surrounding_brackets():
    raw = 'Ghi chú [lô 1/2]:\n[{"id": "a1", "vi_text": "Xin chào"}]\nHoàn tất [OK].'
    parsed = translator._extract_json_array(raw)
    assert parsed == [{"id": "a1", "vi_text": "Xin chào"}]


def test_translate_segments_falls_back_for_missing_llm_ids(monkeypatch):
    segs = [
        Segment(id="s1", index=1, start=0.0, end=1.0, source_text="你好"),
        Segment(id="s2", index=2, start=1.2, end=2.2, source_text="再见"),
    ]
    monkeypatch.setattr(
        translator,
        "load_settings",
        lambda: {
            "translation_provider": "openai",
            "openai_api_key": "sk-test",
            "openai_base_url": "https://api.example.com/v1",
            "openai_model": "gpt-4o-mini",
        },
    )
    # LLM only returns s1, omitting s2
    monkeypatch.setattr(
        translator,
        "_translate_batch_openai",
        lambda *args, **kwargs: {"s1": "Xin chào"},
    )
    monkeypatch.setattr(
        translator,
        "_translate_batch_google_free",
        lambda all_segs, batch, eff, source_language="zh": {s.id: "Tạm biệt" for s in batch},
    )

    out = translator.translate_segments(segs)
    assert out[0].vi_text == "Xin chào"
    assert out[1].vi_text == "Tạm biệt"


# ---------------------------------------------------------------------------
# 6. downloader: float rotation, URL encoding in parser, router_data semicolon, remux fallback
# ---------------------------------------------------------------------------
def test_probe_media_handles_float_rotation_string(monkeypatch, tmp_path):
    ffprobe_json = json.dumps(
        {
            "streams": [
                {
                    "codec_type": "video",
                    "width": 1920,
                    "height": 1080,
                    "r_frame_rate": "30/1",
                    "side_data_list": [{"rotation": "-90.0"}],
                },
                {"codec_type": "audio"},
            ],
            "format": {"duration": "10.0"},
        }
    )
    monkeypatch.setattr(
        downloader.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=ffprobe_json, stderr=""),
    )
    meta = downloader.probe_media(tmp_path / "source.mp4")
    assert meta["width"] == 1080
    assert meta["height"] == 1920


def test_custom_parser_url_encodes_placeholder(monkeypatch, tmp_path):
    monkeypatch.setattr(
        downloader,
        "load_settings",
        lambda: {
            "douyin_parser_url": "http://localhost:8080/api/parse?url={url}&fmt=mp4",
            "douyin_parser_token": "",
        },
    )
    requested_urls = []

    class FakeStreamResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def raise_for_status(self):
            pass

        def iter_bytes(self, chunk_size=65536):
            yield b"0" * 30000

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url, **kwargs):
            requested_urls.append(url)
            return SimpleNamespace(
                status_code=200,
                raise_for_status=lambda: None,
                json=lambda: {"video_url": "https://cdn.example.com/v.mp4", "title": "Test"},
            )

        def stream(self, method, url, **kwargs):
            return FakeStreamResp()

    monkeypatch.setattr(downloader.httpx, "Client", FakeClient)
    out = tmp_path / "source.mp4"
    ok, _, _ = downloader._resolve_via_custom_parser(
        "https://www.douyin.com/video/123?modal_id=456&extra=1", out, lambda m: None
    )
    assert ok is True
    assert "%26extra%3D1" in requested_urls[0]


def test_resolve_douyin_direct_handles_semicolon_after_router_data(monkeypatch, tmp_path):
    html_page = (
        '<script>window._ROUTER_DATA = {"play_addr": {"url_list": '
        '["https://cdn.example.com/playwm?id=1"]}, "desc": "Clip hay"}; </script>'
    )

    class FakeStreamResp:
        status_code = 200
        headers = {"content-type": "video/mp4"}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self, chunk_size=65536):
            yield b"1" * 25000

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url, **kwargs):
            if "v.douyin.com" in url:
                return SimpleNamespace(url="https://www.douyin.com/video/7399999999999999999", text="")
            return SimpleNamespace(url=url, status_code=200, text=html_page)

        def stream(self, method, url, **kwargs):
            assert "playwm" not in url
            return FakeStreamResp()

    monkeypatch.setattr(downloader.httpx, "Client", FakeClient)
    out = tmp_path / "source.mp4"
    ok, title, err = downloader._resolve_douyin_direct("https://v.douyin.com/abc/", out, lambda m: None)
    assert ok is True, err
    assert title == "Clip hay"


def test_run_yt_dlp_reencodes_when_stream_copy_to_mp4_fails(monkeypatch, tmp_path):
    out_mp4 = tmp_path / "source.mp4"
    dl_webm = tmp_path / "dl_abc.webm"
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        if "-m" in cmd and "yt_dlp" in cmd:
            dl_webm.write_bytes(b"webm-data" * 500)
            return SimpleNamespace(returncode=0, stdout="My Video\n", stderr="")
        if "-c" in cmd and "copy" in cmd:
            return SimpleNamespace(returncode=1, stdout="", stderr="Could not write header for output file")
        if "-c:v" in cmd and "libx264" in cmd:
            out_mp4.write_bytes(b"mp4-data" * 500)
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return SimpleNamespace(returncode=1, stdout="", stderr="unexpected")

    monkeypatch.setattr(downloader.subprocess, "run", fake_run)
    ok, title, err = downloader._run_yt_dlp("https://youtu.be/abc", out_mp4, lambda m: None)
    assert ok is True, err
    assert title == "My Video"
    assert out_mp4.exists()


# ---------------------------------------------------------------------------
# 7. ocr_service: colored text & dark-text-on-white-box change detection
# ---------------------------------------------------------------------------
def test_ocr_has_text_strokes_detects_colored_text_without_black_outline():
    # Mid-gray background (120) with bright yellow/light text (220) and NO dark outline (<85)
    gray = np.full((120, 512), 120, dtype=np.uint8)
    cv2.putText(gray, "HELLO SUBTITLE", (60, 75), cv2.FONT_HERSHEY_SIMPLEX, 1.4, 220, 3)
    kernel = np.ones((7, 7), np.uint8)
    has_cand, _, _ = ocr_service._has_text_strokes(gray, 512, 120, kernel)
    assert has_cand is True

    # Flat blank frame should still return False
    blank = np.full((120, 512), 120, dtype=np.uint8)
    has_blank, _, _ = ocr_service._has_text_strokes(blank, 512, 120, kernel)
    assert has_blank is False


def test_ocr_detects_text_change_inside_white_box():
    # Two frames with black text inside an identical solid white subtitle box
    box1 = np.full((60, 300), 245, dtype=np.uint8)
    cv2.putText(box1, "FIRST LINE", (20, 42), cv2.FONT_HERSHEY_SIMPLEX, 1.0, 20, 2)

    box2 = np.full((60, 300), 245, dtype=np.uint8)
    cv2.putText(box2, "OTHER TEXT", (20, 42), cv2.FONT_HERSHEY_SIMPLEX, 1.0, 20, 2)

    # Same patch should match; different black text in same white box must NOT match
    assert ocr_service._is_same_subtitle_patch(box1, box1.copy()) is True
    assert ocr_service._is_same_subtitle_patch(box1, box2) is False
