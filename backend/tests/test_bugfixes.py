from __future__ import annotations

import asyncio
import wave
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
from services import vieneu_tts  # noqa: E402
from services import voice_presets  # noqa: E402
from services.voice_presets import get_preset, synthesize_edge_tts  # noqa: E402
from services import downloader, ocr_service, stt_service, translator, tts_service, vi_polisher  # noqa: E402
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


# ---------------------------------------------------------------------------
# Nghe đủ câu: không nghe trùng, không bỏ âm thầm cụm Gemini trả rỗng
# ---------------------------------------------------------------------------
def test_merge_intervals_never_overlaps_and_keeps_all_speech():
    # Trích từ video thật: 2 lượt VAD cắt khác nhau quanh giây 34-43
    raw = [(34.47, 36.06), (34.47, 37.66), (36.35, 40.70), (37.68, 43.58), (45.0, 46.0), (46.2, 47.0)]
    out = stt_service._merge_intervals(raw)
    assert out == [(34.47, 43.58), (45.0, 47.0)]
    # Mảnh liền kề (không chồng) vẫn không vượt 4.6s
    assert stt_service._merge_intervals([(0.0, 3.0), (3.1, 6.0)]) == [(0.0, 3.0), (3.1, 6.0)]


@pytest.mark.parametrize(
    "text,expected",
    [
        ("In this town, everyone has a guardian angel.", "en"),
        ("近日我发现一处妖市", "zh"),
        ("他说 OK 然后走了", "zh"),
        ("お前、何者だ？", "ja"),
        ("안녕하세요 여러분", "ko"),
        ("OK", None),
        ("", None),
    ],
)
def test_detect_text_language(text, expected):
    assert stt_service.detect_text_language(text) == expected


def _run_fake_gemini(monkeypatch, tmp_path, reply, language, n=4):
    class FakeClient:
        def __init__(self, **kwargs): ...
        def __enter__(self):
            return self
        def __exit__(self, *a):
            return False
        def post(self, url, json=None):
            body = {"candidates": [{"content": {"parts": [{"text": reply}]}}]}
            return SimpleNamespace(status_code=200, json=lambda: body)

    monkeypatch.setattr(stt_service, "_encode_adts_aac_16k", lambda *a: b"x" * 1000)
    monkeypatch.setattr(stt_service, "_parse_adts_frames", lambda b: [(i, 1) for i in range(1000)])
    monkeypatch.setattr(stt_service.httpx, "Client", FakeClient)
    return stt_service._try_gemini_adts_batch_stt(
        wav_path=tmp_path / "a.wav",
        aac_path=tmp_path / "a.aac",
        islands=[(i * 2.0, i * 2.0 + 1.0) for i in range(n)],
        language=language,
        settings={"gemini_api_key": "test"},
    )


def test_gemini_empty_or_omitted_clips_are_reported_missed(monkeypatch, tmp_path):
    reply = json.dumps([{"idx": 0, "text": "She climbs everything here."}, {"idx": 1, "text": ""}, {"idx": 3, "text": "Safe."}])
    texts, missed, lang = _run_fake_gemini(monkeypatch, tmp_path, reply, "zh")
    assert texts == {0: "She climbs everything here.", 3: "Safe."}
    assert missed == [1, 2]  # 1 trả rỗng, 2 bị bỏ sót
    assert lang == "en"  # theo lời nói thật, không theo lựa chọn sai


def test_gemini_all_empty_leaves_auto_language_for_whisper(monkeypatch, tmp_path):
    assert _run_fake_gemini(monkeypatch, tmp_path, "[]", "auto") == ({}, [0, 1, 2, 3], None)


# ---------------------------------------------------------------------------
# TTS: câu lỗi không làm hỏng cả lượt
# ---------------------------------------------------------------------------
HOAI_MY = "vi-VN-HoaiMyNeural"
AVA = "en-US-AvaMultilingualNeural"


def _run_tts(monkeypatch, tmp_path, fails, n=8, voices=None, project_dir="p"):
    """fails(voice, text, lần_gọi) -> True nếu lần gọi này lỗi."""
    calls = []

    async def fake_synth(text, voice_name, output_path, **kwargs):
        calls.append((voice_name, text))
        await asyncio.sleep(0)
        if fails(voice_name, text, calls.count((voice_name, text))):
            raise RuntimeError("ConnectionClosedBeforeAudio")
        Path(output_path).write_bytes(voice_name.encode() * 20)

    def copy(src, dst, *args):
        Path(dst).write_bytes(Path(src).read_bytes())
        return dst

    monkeypatch.setattr(tts_service, "synthesize_edge_tts", fake_synth)
    monkeypatch.setattr(tts_service, "_trim_outer_silence_mp3", copy)
    monkeypatch.setattr(tts_service, "probe_audio_duration", lambda p: 0.8)
    monkeypatch.setattr(tts_service, "build_dub_preview_track", lambda *a: "dub_preview.mp3")
    monkeypatch.setattr(tts_service, "TTS_SEGMENT_CACHE_DIR", tmp_path / "cache")
    voices = voices or [HOAI_MY] * n
    segs = [
        Segment(
            id=f"s{i}", index=i + 1, start=i * 2.0, end=i * 2.0 + 1.0, vi_text=f"câu {i}", voice_name=v,
            voice_preset="male_natural" if "NamMinh" in v else "female_natural",
        )
        for i, v in enumerate(voices)
    ]
    proj = Project(id="p", title="t", duration=n * 2.0, segments=segs)
    proj.audio_mix.dub_mode = "multi_speaker"
    pdir = tmp_path / project_dir
    return tts_service.generate_all_tts(proj, pdir), calls, pdir


def test_tts_flaky_line_is_retried(monkeypatch, tmp_path):
    out, _, _ = _run_tts(monkeypatch, tmp_path, lambda v, t, k: t == "câu 3" and k == 1)
    assert all(s.tts_file and s.voice_name == HOAI_MY for s in out.segments)


def test_tts_one_broken_line_keeps_the_rest_and_the_voice(monkeypatch, tmp_path):
    out, _, _ = _run_tts(monkeypatch, tmp_path, lambda v, t, k: t == "câu 3")
    assert [s.index for s in out.segments if not s.tts_file] == [4]
    assert {s.voice_name for s in out.segments} == {HOAI_MY}


def test_tts_never_swaps_to_a_foreign_voice(monkeypatch, tmp_path):
    # Giọng nữ chập chờn nặng: mỗi câu hỏng 3 vòng đầu, trừ câu 0
    out, calls, _ = _run_tts(monkeypatch, tmp_path, lambda v, t, k: t != "câu 0" and k <= 3, n=10)
    assert all(s.tts_file for s in out.segments)
    assert {v for v, _ in calls} == {HOAI_MY}


def test_tts_dead_voice_stops_early_and_is_not_replaced(monkeypatch, tmp_path):
    voices = [HOAI_MY] * 40 + ["vi-VN-NamMinhNeural"] * 2
    out, calls, _ = _run_tts(monkeypatch, tmp_path, lambda v, t, k: v == HOAI_MY, n=42, voices=voices)
    assert [s.voice_name for s in out.segments] == voices
    assert [bool(s.tts_file) for s in out.segments] == [False] * 40 + [True] * 2
    assert sum(v == HOAI_MY for v, _ in calls) <= tts_service.DEAD_VOICE_FAILS + tts_service.TTS_CONCURRENCY


def test_tts_old_projects_go_back_to_the_chosen_vietnamese_voice(monkeypatch, tmp_path):
    out, _, pdir = _run_tts(monkeypatch, tmp_path, lambda *a: False, n=2, voices=[AVA, HOAI_MY])
    assert {s.voice_name for s in out.segments} == {HOAI_MY}
    out.segments[0].voice_name = AVA
    one = tts_service.regenerate_single_segment(out, pdir, "s0")
    assert one.segments[0].voice_name == HOAI_MY


def test_tts_lines_bad_in_every_voice_do_not_block_untried_lines(monkeypatch, tmp_path):
    broken = {"câu 0", "câu 1", "câu 2"}
    out, _, _ = _run_tts(monkeypatch, tmp_path, lambda v, t, k: t in broken, n=14)
    assert [s.index for s in out.segments if not s.tts_file] == [1, 2, 3]
    assert {s.voice_name for s in out.segments} == {HOAI_MY}


def test_tts_raises_when_nothing_works(monkeypatch, tmp_path):
    with pytest.raises(RuntimeError, match="Không tạo được giọng"):
        _run_tts(monkeypatch, tmp_path, lambda *a: True)


# ---------------------------------------------------------------------------
# Dịch: chuỗi nguồn dự phòng
# ---------------------------------------------------------------------------
def _run_translate(monkeypatch, openai_url="https://api.openai.com/v1", **replies):
    used, logs = [], []

    def fake(name):
        def call(*args, **kwargs):
            batch = args[0] if name == "mymemory" else args[1]
            used.append((name, [s.id for s in batch]))
            reply = replies.get(name, {})
            if isinstance(reply, Exception):
                raise reply
            return {k: v for k, v in reply.items() if k in {s.id for s in batch}}

        return call

    monkeypatch.setattr(
        translator,
        "load_settings",
        lambda: {
            "translation_provider": "auto",
            "gemini_api_key": "test",
            "openai_api_key": "test",
            "openai_base_url": openai_url,
        },
    )
    for name, fn in (
        ("gemini", "_translate_batch_gemini"),
        ("openai", "_translate_batch_openai"),
        ("google", "_translate_batch_google_free"),
        ("mymemory", "_translate_batch_mymemory"),
    ):
        monkeypatch.setattr(translator, fn, fake(name))
    segs = [
        Segment(id="a", index=1, start=0, end=2, source_text="Hello there my friend"),
        Segment(id="b", index=2, start=3, end=5, source_text="See you again tomorrow"),
    ]
    return translator.translate_segments(segs, source_language="en", log=logs.append), used, logs


def test_translate_never_switches_to_paid_openai(monkeypatch):
    err = RuntimeError("429 for https://x/y?key=SECRET123")
    out, used, logs = _run_translate(monkeypatch, gemini=err, google={"a": "Chào bạn"}, mymemory={"b": "Mai gặp"})
    assert [n for n, _ in used] == ["gemini", "google", "mymemory"]
    assert used[-1] == ("mymemory", ["b"])  # chỉ gửi câu còn thiếu
    assert all(s.vi_text for s in out)
    assert "SECRET123" not in " ".join(logs)


def test_translate_uses_compatible_router_before_google(monkeypatch):
    _, used, _ = _run_translate(
        monkeypatch,
        openai_url="http://127.0.0.1:3001/v1",
        gemini=RuntimeError("429"),
        openai={"a": "Chào bạn", "b": "Mai gặp"},
    )
    assert [n for n, _ in used] == ["gemini", "openai"]


def test_translate_reports_missing_lines_and_total_failure(monkeypatch):
    out, _, logs = _run_translate(monkeypatch, gemini={"a": "Chào bạn"})
    assert [bool(s.vi_text) for s in out] == [True, False]
    assert any("#2" in m for m in logs)
    with pytest.raises(RuntimeError, match="Mọi nguồn dịch"):
        _run_translate(monkeypatch)


def test_retranslate_failure_is_reported_and_keeps_old_text(monkeypatch):
    monkeypatch.setattr(translator, "load_settings", lambda: {"translation_provider": "google_free"})
    monkeypatch.setattr(translator, "_translate_batch_google_free", lambda *a, **k: {"a": "Chào bạn"})
    monkeypatch.setattr(translator, "_translate_batch_mymemory", lambda *a, **k: {})
    segs = [
        Segment(id="a", index=1, start=0, end=2, source_text="Hello there my friend", vi_text="Cũ một"),
        Segment(id="b", index=2, start=3, end=5, source_text="See you again tomorrow", vi_text="Cũ hai"),
    ]
    failed = []
    out = translator.translate_segments(segs, source_language="en", failed=failed)
    assert failed == [2]
    assert out[1].vi_text == "Cũ hai"


# ---------------------------------------------------------------------------
# Nhịp đọc tự nhiên
# ---------------------------------------------------------------------------
def test_vi_budget_is_speakable_without_heavy_speedup():
    for slot in (1.0, 1.5, 2.2, 3.3):
        seg = Segment(id="a", index=1, start=0.0, end=slot)
        nxt = Segment(id="b", index=2, start=slot, end=slot + 1)
        b = translator._compute_segment_budget(seg, nxt, "vi")
        assert (0.21 * b["max"] + 0.30) / slot <= 1.25  # 1.15 + sai số làm tròn
        assert b["ideal"] <= b["max"]


def test_condense_runs_second_round_only_for_lines_still_too_long(monkeypatch):
    rounds = []

    def condense(items, *args):
        rounds.append([(i["id"], i["current_units"]) for i in items])
        return {"a": "một hai ba", "b": "một hai ba bốn năm sáu bảy" if len(rounds) == 1 else "một hai ba"}

    monkeypatch.setattr(translator, "_condense_overbudget_llm", condense)
    long_line = "một hai ba bốn năm sáu bảy tám chín mười"
    monkeypatch.setattr(
        translator, "load_settings", lambda: {"translation_provider": "gemini", "gemini_api_key": "test"}
    )
    monkeypatch.setattr(translator, "_translate_batch_gemini", lambda *a, **k: {"a": long_line, "b": long_line})
    segs = [
        Segment(id="a", index=1, start=0, end=1, source_text="Hello there my friend"),
        Segment(id="b", index=2, start=1, end=2, source_text="See you again tomorrow"),
    ]
    out = translator.translate_segments(segs, source_language="en")
    assert rounds == [[("a", 10), ("b", 10)], [("b", 7)]]
    assert [s.vi_text for s in out] == ["một hai ba"] * 2


def test_inner_pauses_are_shortened_but_kept(tmp_path):
    import subprocess

    src, dst = tmp_path / "a.mp3", tmp_path / "b.mp3"
    graph = "sine=300:d=0.6[a];anullsrc=r=44100:cl=mono,atrim=0:0.9[s];sine=300:d=0.6[b];[a][s][b]concat=n=3:v=0:a=1"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-filter_complex", graph, str(src)], check=True)
    tts_service._shorten_inner_pauses(src, dst)
    before, after = tts_service.probe_audio_duration(src), tts_service.probe_audio_duration(dst)
    assert 0.5 < before - after < 0.8


# ---------------------------------------------------------------------------
# OCR: tìm vị trí phụ đề trước, dừng sớm khi không có chữ
# ---------------------------------------------------------------------------
def test_caption_band_ignores_logo_and_finds_changing_text():
    texts = ["今天可以饱餐一顿了", "没想到这", "近日我发现一处妖市", "三位"]
    rows = [(i, 0.10, 0.14, "logo频道") for i in range(8)]
    rows += [(i, 0.88, 0.94, t) for i, t in enumerate(texts)]
    rows += [(6, 0.40, 0.47, "照山楼")]
    band, distinct, word_by_word = ocr_service._pick_caption_band(rows)
    assert distinct == 4 and not word_by_word
    assert 0.75 < band[0] < 0.88 and band[1] >= 0.94


def test_caption_band_logo_only_means_no_caption():
    assert ocr_service._pick_caption_band([(i, 0.9, 0.94, "logo") for i in range(5)]) == (None, 0, False)
    assert ocr_service._pick_caption_band([]) == (None, 0, False)


def test_caption_band_flags_word_by_word_text():
    words = ["you", "golden", "She", "exact", "backpack"]
    rows = [(i, 0.57, 0.61, w) for i, w in enumerate(words)]
    assert ocr_service._pick_caption_band(rows)[1:] == (5, True)
    rows = [(i, 0.57, 0.61, f"{w} is over there") for i, w in enumerate(words)]
    assert ocr_service._pick_caption_band(rows)[2] is False


def test_same_patch_rejects_new_white_text_with_similar_outline():
    rng = np.random.default_rng(0)
    dark = rng.integers(0, 60, (30, 120), dtype=np.uint8)
    a, b = dark.copy(), dark.copy()
    a[5:25, 5:60] = 255
    b[5:25, 60:115] = 255
    stroke = np.ones_like(a)  # viền trùng hoàn toàn: chỉ phần sáng mới cho thấy chữ đã đổi
    assert not ocr_service._is_same_subtitle_patch(a, b, stroke, stroke)
    moved_background = np.where(a == 255, 255, 180).astype(np.uint8)
    assert ocr_service._is_same_subtitle_patch(a, moved_background, stroke, stroke)


@pytest.fixture
def tiny_video(tmp_path):
    import subprocess

    path = tmp_path / "v.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=6:s=320x180:r=10", str(path)], check=True
    )
    return path


def _ocr(video, **kwargs):
    return ocr_service.extract_ocr_subtitles(video, 320, 180, 6.0, [], "zh", None, None, True, **kwargs)


def test_ocr_stops_early_without_caption_only_when_allowed(monkeypatch, tiny_video):
    calls = []
    monkeypatch.setattr(ocr_service, "_get_ocr_engine", lambda lang: lambda img, **k: (calls.append(1), (None, None))[1])
    assert _ocr(tiny_video, skip_if_no_caption=True) == []
    probe_only = len(calls)
    assert probe_only == ocr_service.PROBE_MIN + ocr_service.JA_PROBE
    assert _ocr(tiny_video) == []
    assert len(calls) > 2 * probe_only  # chế độ chỉ OCR vẫn phải quét hết


def test_ocr_error_midway_raises_instead_of_hanging(monkeypatch, tiny_video):
    monkeypatch.setattr(ocr_service, "_locate_caption_band", lambda *a: (None, -1, False))

    def broken(img, **kwargs):
        raise ValueError("hỏng")

    monkeypatch.setattr(ocr_service, "_get_ocr_engine", lambda lang: broken)
    with pytest.raises(ValueError):
        _ocr(tiny_video)


def test_gemini_stt_gives_up_quickly_when_quota_is_gone(monkeypatch, tmp_path):
    import subprocess
    from types import SimpleNamespace

    clock = [100.0]

    def sleep(sec):
        clock[0] += sec

    monkeypatch.setattr(stt_service, "time", SimpleNamespace(sleep=sleep, monotonic=lambda: clock[0]))
    monkeypatch.setattr(
        stt_service.httpx.Client, "post", lambda self, url, **k: stt_service.httpx.Response(429, text="quota")
    )
    wav = tmp_path / "a.wav"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=40:r=16000", "-ac", "1", str(wav)], check=True
    )
    islands = [(float(i * 2), i * 2 + 1.5) for i in range(20)]
    texts, missed, _ = stt_service._try_gemini_adts_batch_stt(
        wav_path=wav,
        aac_path=tmp_path / "a.aac",
        islands=islands,
        language="auto",
        settings={"gemini_api_key": "test"},
        progress_cb=None,
    )
    assert not texts and len(missed) == 20  # tất cả trả về cho Whisper
    assert clock[0] - 100.0 < 120


# ---------------------------------------------------------------------------
# Giọng VieNeu chạy trên máy
# ---------------------------------------------------------------------------
def test_vieneu_reads_only_the_two_vietnamese_voices(monkeypatch):
    monkeypatch.setattr(vieneu_tts.importlib.util, "find_spec", lambda name: object())
    monkeypatch.delenv("DOUYINDUB_VI_TTS", raising=False)
    assert vieneu_tts.handles("vi-VN-HoaiMyNeural") and vieneu_tts.handles("vi-VN-NamMinhNeural")
    assert not vieneu_tts.handles("zh-CN-XiaoxiaoNeural")
    monkeypatch.setenv("DOUYINDUB_VI_TTS", "edge")
    assert not vieneu_tts.handles("vi-VN-HoaiMyNeural")


def test_changing_the_vieneu_speaker_invalidates_cached_audio(monkeypatch):
    monkeypatch.setattr(vieneu_tts, "handles", lambda v: True)
    before = tts_service._segment_raw_digest("chào", "vi-VN-NamMinhNeural", 0, 0)
    monkeypatch.setitem(vieneu_tts.VOICES, "vi-VN-NamMinhNeural", "Người khác")
    assert tts_service._segment_raw_digest("chào", "vi-VN-NamMinhNeural", 0, 0) != before


def test_whisper_skips_missed_clips_that_already_have_a_subtitle():
    islands = [(0.0, 1.0), (2.0, 3.0), (4.0, 5.0)]
    ocr = [Segment(id="o1", index=1, start=2.3, end=3.0), Segment(id="o2", index=2, start=4.8, end=5.6)]
    assert stt_service._without_subtitled([0, 1, 2], islands, ocr) == [0, 2]


def test_second_male_voice_is_selectable_and_falls_back_on_edge(monkeypatch, tmp_path):
    preset = get_preset("male_vinh")
    assert Segment(id="a", index=1, start=0, end=1, voice_name=preset["voice_name"]).voice_name in vieneu_tts.VOICES
    used = []

    class Communicate:
        def __init__(self, text, voice, **kwargs):
            used.append(voice)

        async def save(self, path):
            Path(path).write_bytes(b"x" * 200)

    monkeypatch.setattr(vieneu_tts, "handles", lambda v: False)
    monkeypatch.setattr(voice_presets.edge_tts, "Communicate", Communicate)
    asyncio.run(synthesize_edge_tts("Xin chào", preset["voice_name"], 0, 0, tmp_path / "a.mp3"))
    assert used == ["vi-VN-NamMinhNeural"]


def test_vieneu_line_becomes_mp3_with_the_requested_speed(monkeypatch, tmp_path):
    class Model:
        def infer(self, text, voice):
            return voice

        def save(self, audio, path):
            with wave.open(path, "wb") as f:
                f.setnchannels(1)
                f.setsampwidth(2)
                f.setframerate(48000)
                f.writeframes(b"\x10\x20" * 48000)  # 1 giây

    monkeypatch.setattr(vieneu_tts, "_model", Model())
    monkeypatch.setattr(vieneu_tts, "handles", lambda v: True)
    out = tmp_path / "a.mp3"
    asyncio.run(synthesize_edge_tts("Xin chào", "vi-VN-HoaiMyNeural", 4, 25, out))
    assert 0.75 < tts_service.probe_audio_duration(out) < 0.9
    assert not out.with_suffix(".wav").exists()


def test_band_filter_in_blocks_matches_whole_signal():
    import numpy as np

    sr = 16000
    audio = np.random.default_rng(1).normal(0, 0.1, sr * 10).astype(np.float32)
    gain = lambda f: ((f >= 180.0) & (f <= 3800.0)).astype(np.float32)
    whole = stt_service._band_filter(audio, sr, gain, n_fft=1 << 19)  # một khối duy nhất
    blocks = stt_service._band_filter(audio, sr, gain, n_fft=1 << 16)  # nhiều khối
    assert float(np.sqrt(np.mean((whole - blocks) ** 2))) < 1e-3

def _ffmpeg(*args):
    import subprocess

    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, args)], check=True, env=config.get_subprocess_env())


def test_ensure_playable_keeps_the_original_video_and_newer_edits(isolated_projects_dir, monkeypatch):
    client = TestClient(main.app)
    pid = "playable01"
    pdir = config.get_project_dir(pid)
    source = pdir / "source.mp4"
    _ffmpeg("-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10", "-c:v", "libx265", "-tag:v", "hev1", source)
    original = source.read_bytes()
    job_manager.save_project(Project(id=pid, title="cũ"))
    url = f"/api/projects/{pid}/source-video"
    assert client.get(url).content == original

    real = main.ensure_browser_compatible_h264

    def convert_while_user_edits(*args, **kwargs):
        done = real(*args, **kwargs)
        job_manager.save_project(Project(id=pid, title="vừa sửa"))
        return done

    monkeypatch.setattr(main, "ensure_browser_compatible_h264", convert_while_user_edits)
    assert client.post(f"/api/projects/{pid}/ensure-playable?force=1").json() == {"transcoded": True}
    assert source.read_bytes() == original
    assert job_manager.load_project(pid).title == "vừa sửa"
    playable = pdir / main.PLAYABLE_VIDEO_NAME
    assert downloader.probe_media(playable)["video_codec"] == "h264"
    assert client.get(url).content == playable.read_bytes()
    assert not list(pdir.glob("*.part.mp4"))
    # Lần sau dùng lại, không chuyển mã nữa
    assert client.post(f"/api/projects/{pid}/ensure-playable?force=1").json() == {"transcoded": False}


def test_converting_a_video_with_odd_sides(tmp_path):
    video = tmp_path / "odd.mp4"
    _ffmpeg("-f", "lavfi", "-i", "testsrc=duration=1:size=161x121:rate=10", "-c:v", "libx264", "-pix_fmt", "yuv444p", video)
    assert downloader.ensure_browser_compatible_h264(video) is True
    meta = downloader.probe_media(video)
    assert (meta["width"], meta["height"], meta["pix_fmt"]) == (160, 120, "yuv420p")


def test_app_stays_responsive_while_an_upload_is_converted(isolated_projects_dir, monkeypatch):
    import threading

    import httpx

    started, release = threading.Event(), threading.Event()

    def slow_import(src, project_dir):
        started.set()
        assert release.wait(10)
        raise RuntimeError("file hỏng")

    monkeypatch.setattr(main, "import_local_video_file", slow_import)

    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
            upload = asyncio.create_task(client.post("/api/projects/upload", files={"file": ("a.mp4", b"x")}))
            try:
                while not started.is_set():
                    await asyncio.sleep(0.01)
                listed = await asyncio.wait_for(client.get("/api/projects"), 5)
            finally:
                release.set()
            return listed, await upload

    listed, upload = asyncio.run(scenario())
    assert listed.status_code == 200
    assert upload.status_code == 400 and "file hỏng" in upload.json()["detail"]
    assert not list(isolated_projects_dir[0].iterdir())


# ---------------------------------------------------------------------------
# Tách lời đủ câu, xưng hô cậu - tôi
# ---------------------------------------------------------------------------
def _lines(prefix, rows):
    return [Segment(id=f"{prefix}{i}", index=i, start=s, end=e, source_text=t) for i, (s, e, t) in enumerate(rows, 1)]


CAPTIONS = [
    (0.0, 1.0, "你换新手机了"), (1.0, 2.0, "旧的卖转转了吗"), (2.2, 3.2, "我对比过了"),
    (3.2, 4.4, "他家价格真挺公道的"), (6.0, 8.0, "五色灵果换灵片换火麟"), (9.0, 11.4, "这么快就熟悉了山海规则"), (15.0, 16.0, "夜露古粉"),
]


def test_every_caption_line_survives_when_captions_match_the_speech():
    heard = _lines("a", [
        (0.1, 1.9, "你换新手机了旧的卖转转了吗"), (2.2, 3.1, "我对比过了，"), (3.2, 4.4, "他家价格真挺公道的，"),
        (6.4, 7.9, "What the fuck?"), (10.6, 11.3, "我吸了山海。"), (12.5, 13.5, "没有字幕的话"),
    ])
    out = stt_service.align_audio_with_ocr_segments(heard, _lines("o", CAPTIONS))
    texts = [s.source_text for s in out]
    assert [t for t in texts if t != "没有字幕的话"] == [t for _, _, t in CAPTIONS]
    assert "没有字幕的话" in texts  # câu nói không có phụ đề vẫn giữ
    assert all(a.end <= b.start for a, b in zip(out, out[1:]))


def test_signs_and_bilingual_captions_do_not_replace_the_speech():
    heard = _lines("a", [(i * 2.0, i * 2.0 + 1.5, t) for i, t in enumerate(["今天天气不错", "我们去吃饭吧", "你想吃什么呢", "随便你来决定"])])
    signs = _lines("o", [(s.start, s.end, "照山楼药材铺") for s in heard])
    bilingual = _lines("o", [(s.start, s.end, s.source_text + " The weather is really nice today") for s in heard])
    assert not stt_service._captions_match_speech(heard, signs)
    assert not stt_service._captions_match_speech(heard, bilingual)


def test_text_copied_from_neighbour_clips_is_asked_again_alone(monkeypatch, tmp_path):
    islands = [(0.0, 1.0), (1.2, 2.0), (2.5, 4.0)]
    copied = "我是本地的吧有趣情报自己送上门了"
    asked = []

    class Client:
        def __init__(self, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *exc): return False

        def post(self, url, json=None):
            clips = sum("inlineData" in p for p in json["contents"][0]["parts"])
            asked.append(clips)
            rows = [{"idx": 0, "text": "几位"}] if clips == 1 else [
                {"idx": 0, "text": "你好"}, {"idx": 1, "text": copied}, {"idx": 2, "text": "不是本地的吧"}]
            body = {"candidates": [{"content": {"parts": [{"text": __import__("json").dumps(rows)}]}}]}
            return SimpleNamespace(status_code=200, text="", json=lambda: body)

    monkeypatch.setattr(stt_service.httpx, "Client", Client)
    monkeypatch.setattr(stt_service, "_encode_adts_aac_16k", lambda *a: b"\0" * 1000)
    monkeypatch.setattr(stt_service, "_parse_adts_frames", lambda b: [(i, 1) for i in range(100)])
    got, missed, _ = stt_service._try_gemini_adts_batch_stt(
        tmp_path / "a.wav", tmp_path / "a.aac", islands, "zh", {"gemini_api_key": "k"})
    assert got == {0: "你好", 1: "几位", 2: "不是本地的吧"}
    assert missed == [] and asked == [3, 1]


def test_friends_style_says_toi_and_cau(isolated_projects_dir):
    cfg = TranslationConfig(style="friends")
    eff = vi_polisher.resolve_effective_pronouns(cfg, title="Ngộ Không")
    say = lambda t: vi_polisher.apply_pronouns_to_text(t, eff)
    assert say("Ta biết rõ các ngươi muốn gì") == "Tôi biết rõ các cậu muốn gì"
    assert say("Ngươi đang làm gì thế?") == "Cậu đang làm gì thế?"
    assert say("Bạn bè của cậu bé") == "Bạn bè của cậu bé"
    prompt = translator._build_llm_system_prompt(eff)
    assert 'Ngôi 2 số ít: "cậu"' in prompt and "'cậu đổi máy mới à?'" in prompt
    # Lưu và mở lại dự án với kiểu mới
    client = TestClient(main.app)
    pid = "friends01"
    config.get_project_dir(pid)
    job_manager.save_project(Project(id=pid, title="x"))
    body = {**client.get(f"/api/projects/{pid}").json(), "translation_config": cfg.model_dump()}
    assert client.put(f"/api/projects/{pid}", json=body).status_code == 200
    assert client.get(f"/api/projects/{pid}").json()["translation_config"]["style"] == "friends"


def test_whisper_echo_of_its_own_prompt_is_not_a_line():
    prompt = "以下是简体中文影视配音对话，请准确添加标点符号。"
    rows = _lines("a", [(0, 1, "请准确添加标点符号。"), (1, 2, "对话"), (2, 3, "我们走吧，请准确添加")])
    assert [s.id for s in stt_service._drop_prompt_echo(rows, prompt)] == ["a2", "a3"]
    assert stt_service._drop_prompt_echo(rows, None) == rows


# ---------------------------------------------------------------------------
# Tiếng Nhật
# ---------------------------------------------------------------------------
def test_japanese_lines_are_never_cut_inside_a_word():
    def cut(text, end=6.0):
        seg = Segment(id="a", index=1, start=0, end=end, source_text=text)
        return [s.source_text for s in stt_service.split_long_source_segments([seg])]

    assert cut("もしかしてあの人が持って行ったんじゃないかと思うんだけど") == ["もしかしてあの人が持って行ったんじゃないかと思うんだけど"]
    assert cut("昨日の夜からずっと雨が降っていたから今日の試合はたぶん中止になると思うんだけどどうかな") == [
        "昨日の夜からずっと雨が降っていたから",
        "今日の試合はたぶん中止になると思うんだけどどうかな",
    ]
    assert cut("他万万没想到眼前这个看似普通的少年竟然就是当年威震三界的人")[1].startswith("竟然")  # tiếng Trung như cũ


def test_everyday_words_do_not_turn_a_video_into_a_costume_drama():
    def fantasy(*lines):
        return vi_polisher.detect_fantasy_context("", "", _lines("a", [(i, i + 1, t) for i, t in enumerate(lines)]))

    assert not fantasy("今日の天気はいいね", "この技術はすごい", "手術は成功した", "お前、どこ行くの", "前辈，手机突破一万了", "宗教")
    assert fantasy("本座今日便要渡劫", "师尊，弟子愿往")


def test_heard_words_stay_when_the_text_on_screen_says_something_else():
    heard = _lines("a", [(0, 2, "傘を見ませんでしたか"), (3, 6, "田中さんはもう帰りましたよ"), (7, 9, "明日また来ます")])
    shown = _lines("o", [(0, 2, "新発売中キャンペーン"), (3, 4.5, "你有没有看到"), (4.5, 6, "那把红色的伞"), (7, 9, "明日、また来ます！")])
    out = stt_service.align_audio_with_ocr_segments(heard, shown)
    assert [s.source_text for s in out] == ["傘を見ませんでしたか", "田中さんはもう帰りましたよ", "明日、また来ます！"]


def test_translation_asks_the_ai_again_and_polishes_only_machine_lines(monkeypatch):
    monkeypatch.setattr(translator, "load_settings", lambda: {"translation_provider": "gemini", "gemini_api_key": "k"})
    asked, polished = [], []
    replies = iter([{"a": "Tanaka về rồi.", "b": "Tớ 本当 không thấy"}, {"b": "Tớ thật sự không thấy."}, {}])

    def gemini(all_segments, batch, *args, **kwargs):
        asked.append([s.id for s in batch])
        return next(replies)

    monkeypatch.setattr(translator, "_translate_batch_gemini", gemini)
    monkeypatch.setattr(translator, "_translate_batch_google_free", lambda *a, **k: {"c": "Không sao"})
    monkeypatch.setattr(translator, "_condense_overbudget_llm", lambda *a: {})
    monkeypatch.setattr(translator, "polish_segment_list", lambda segs, target_ids, **k: (polished.append(target_ids), (segs, 0))[1])
    segs = _lines("x", [(0, 3, "田中さんはもう帰りました"), (3.2, 6, "本当に見てないんだ"), (6.2, 9, "大丈夫")])
    for s, i in zip(segs, "abc"):
        s.id = i
    out = translator.translate_segments(segs, source_language="zh")
    assert asked == [["a", "b", "c"], ["b", "c"], ["c"]]
    assert [s.vi_text for s in out] == ["Tanaka về rồi.", "Tớ thật sự không thấy.", "Không sao"]
    assert polished == [{"c"}]


def test_google_is_told_the_real_source_language(monkeypatch):
    seen = []

    def gtx(text, client, src_lang="auto", target_language="vi"):
        seen.append(src_lang)
        return text.replace("大丈夫", "Không sao").replace("もう帰りましょう", "Về thôi")

    monkeypatch.setattr(translator, "_google_gtx_translate_text", gtx)
    segs = _lines("a", [(0, 3, "大丈夫"), (3, 6, "もう帰りましょう")])
    eff = vi_polisher.resolve_effective_pronouns(TranslationConfig(), segments=segs)
    translator._translate_batch_google_free(segs, segs, eff, source_language="zh")
    assert seen and set(seen) == {"ja"}


def test_japanese_line_budget_follows_the_measured_voice_speed():
    segs = _lines("a", [(0, 3, "x"), (3, 4, "y")])
    b = translator._compute_segment_budget(segs[0], segs[1], "ja")
    assert (b["ideal"], b["max"]) == (17, 20)


def test_source_guide_is_added_to_the_prompt_for_japanese(monkeypatch):
    sent = []
    monkeypatch.setattr(translator, "_call_gemini_generate", lambda **k: sent.append(k["contents"]) or "[]")
    segs = _lines("a", [(0, 3, "田中さんはもう帰りました")])
    eff = vi_polisher.resolve_effective_pronouns(TranslationConfig(), segments=segs)
    translator._translate_batch_gemini(segs, segs, "k", "m", eff)
    assert "source is Japanese" in sent[0] and "romaji" in sent[0]


def test_auto_language_reads_japanese_captions_with_the_japanese_reader(monkeypatch, tiny_video):
    asked = []

    def engine(lang):
        asked.append(lang)
        text = "今日はどこへ行くのかな" if lang == "ja" else "今日行"
        return lambda img, **k: ([[[[0, 0], [1, 0], [1, 1], [0, 1]], text, 0.9]], None)

    monkeypatch.setattr(ocr_service, "_get_ocr_engine", engine)
    monkeypatch.setattr(ocr_service, "_locate_caption_band", lambda *a: (None, 0, False))
    _ocr(tiny_video, skip_if_no_caption=True)
    assert asked == ["ja", "ja"]  # một lần xem thử, một lần để quét


# ---------------------------------------------------------------------------
# Lời nhạy cảm bị Gemini chặn
# ---------------------------------------------------------------------------
def test_one_blocked_line_does_not_spoil_the_translation_of_the_others(monkeypatch):
    monkeypatch.setattr(translator, "load_settings", lambda: {"translation_provider": "gemini", "gemini_api_key": "k"})
    asked, to_google = [], []

    def generate(contents, **kwargs):
        asked.append(contents)
        if "禁句" in contents:
            return ""  # Gemini chặn thì trả về rỗng
        rows = json.loads(contents[contents.index("[{", contents.index("Danh sách câu")) :])
        return json.dumps([{"id": r["id"], "vi_text": f"Câu {r['id'][1:]} đây"} for r in rows if r["translate"]])

    def google(all_segments, batch, *args, **kwargs):
        to_google.extend(s.id for s in batch)
        return {s.id: "Câu nóng" for s in batch}

    monkeypatch.setattr(translator, "_call_gemini_generate", generate)
    monkeypatch.setattr(translator, "_translate_batch_google_free", google)
    segs = _lines("s", [(i * 3, i * 3 + 2.8, "禁句" if i == 12 else f"第{i}句话") for i in range(30)])
    out = translator.translate_segments(segs, source_language="zh")
    assert to_google == ["s13"]
    assert [s.vi_text for s in out] == ["Câu nóng" if s.id == "s13" else f"Câu {s.id[1:]} đây" for s in out]
    assert "never censor" in asked[0] and len(asked) <= 20


def test_masked_ai_lines_are_asked_again_but_real_dialogue_is_kept(monkeypatch):
    for hidden in ("Đồ ***", "Đồ kh*n", "Đồ [bíp]", "Đ.m nó", "vl thật", "I cannot translate this"):
        assert translator._is_censored(hidden), hidden
    for plain in ("Đồ khốn nạn!", "Mẹ kiếp, cút đi!", "Đi đường này.", "Vlad đến rồi.", "3 * 4 = 12", "Che ô đi."):
        assert not translator._is_censored(plain), plain

    monkeypatch.setattr(translator, "load_settings", lambda: {"translation_provider": "gemini", "gemini_api_key": "k"})
    replies = iter([{"a": "Đồ kh*n!", "b": "Tôi không thể dịch câu này."}, {"a": "Đồ khốn!"}, {}])
    monkeypatch.setattr(translator, "_translate_batch_gemini", lambda *a, **k: next(replies))
    monkeypatch.setattr(translator, "_translate_batch_google_free", lambda *a, **k: {"b": "Tôi không thể dịch câu này."})
    segs = _lines("x", [(0, 3, "混蛋"), (3.2, 6, "这句话我没法翻译")])
    for s, i in zip(segs, "ab"):
        s.id = i
    out = translator.translate_segments(segs, source_language="zh")
    assert [s.vi_text for s in out] == ["Đồ khốn!", "Tôi không thể dịch câu này."]


def test_line_answered_with_only_dots_is_asked_again(monkeypatch):
    monkeypatch.setattr(translator, "load_settings", lambda: {"translation_provider": "gemini", "gemini_api_key": "k"})
    replies = iter([{"a": "...", "b": "…"}, {"a": "Sao giờ cậu mới tới?"}])
    monkeypatch.setattr(translator, "_translate_batch_gemini", lambda *a, **k: next(replies))
    segs = _lines("x", [(0, 3, "你怎么现在才来"), (3.2, 6, "……")])
    for s, i in zip(segs, "ab"):
        s.id = i
    out = translator.translate_segments(segs, source_language="zh")
    assert [s.vi_text for s in out] == ["Sao giờ cậu mới tới?", "…"]


def test_blocked_clip_is_left_to_whisper_and_the_others_keep_their_words(monkeypatch, tmp_path):
    islands = [(i * 3.0, i * 3.0 + 1.5) for i in range(20)]
    calls = []

    class Client:
        def __init__(self, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *exc): return False

        def post(self, url, json=None):
            clips = [p["inlineData"]["data"] for p in json["contents"][0]["parts"] if "inlineData" in p]
            calls.append(len(clips))
            rows = [{"idx": i, "text": "你好啊"} for i in range(len(clips))]
            ok = {"candidates": [{"content": {"parts": [{"text": __import__("json").dumps(rows)}]}}]}
            body = {"promptFeedback": {"blockReason": "PROHIBITED_CONTENT"}} if bad in clips else ok
            return SimpleNamespace(status_code=200, text="", json=lambda: body)

    adts = bytes(range(256)) * 4
    monkeypatch.setattr(stt_service.httpx, "Client", Client)
    monkeypatch.setattr(stt_service, "_encode_adts_aac_16k", lambda *a: adts)
    monkeypatch.setattr(stt_service, "_parse_adts_frames", lambda b: [(i, 1) for i in range(1000)])
    first = int((21.0 - 0.08) / (1024 / 16000))
    last = int(np.ceil((22.5 + 0.16) / (1024 / 16000))) + 1
    bad = __import__("base64").b64encode(adts[first:last]).decode()
    got, missed, _ = stt_service._try_gemini_adts_batch_stt(
        tmp_path / "a.wav", tmp_path / "a.aac", islands, "zh", {"gemini_api_key": "k"})
    assert missed == [7] and len(got) == 19
    assert len(calls) <= 10
