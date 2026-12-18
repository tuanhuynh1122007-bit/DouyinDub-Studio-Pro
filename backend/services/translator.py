from __future__ import annotations

import html
import json
import re
import time
from typing import Callable, Optional

import httpx
from deep_translator import GoogleTranslator

from config import load_settings
from models.schemas import Segment, TranslationConfig
from services.vi_polisher import (
    CJK_COMMON_GLOSSARY,
    CJK_EXACT_UTILITY,
    CJK_FANTASY_GLOSSARY,
    EffectivePronouns,
    polish_segment_list,
    resolve_effective_pronouns,
)

_SENTENCE_END_CHARS = ("。", "！", "？", ".", "!", "?", "…")


def _build_llm_system_prompt(eff: EffectivePronouns) -> str:
    pronoun_lines = (
        f"- Ngôi 1 số ít: \"{eff.first_person}\" (số nhiều: \"{eff.first_plural}\")\n"
        f"- Ngôi 2 số ít: \"{eff.second_person}\" (số nhiều: \"{eff.second_plural}\")\n"
        f"- Ngôi 3 nam: \"{eff.third_male}\" | Ngôi 3 nữ: \"{eff.third_female}\"\n"
        f"- Danh từ chỉ người / đối tượng: \"{eff.person_noun}\" "
        f"(vd dùng \"{eff.person_noun} đó / {eff.person_noun} nào / những {eff.person_noun}\" khi phù hợp)"
    )
    return (
        "Bạn là biên dịch viên và biên kịch lồng tiếng phim / video ngắn Douyin chuyên nghiệp sang tiếng Việt.\n"
        "Yêu cầu BẮT BUỘC:\n"
        "1. Văn phong tự nhiên như phim thuyết minh / lồng tiếng Việt, khẩu ngữ trôi chảy, súc tích vừa miệng theo duration_sec.\n"
        "2. TUYỆT ĐỐI tránh dịch máy móc kiểu Anh-Việt hoặc Hán từng chữ (KHÔNG dùng các cụm thô như "
        "'Đó là về việc...', 'Tôi không thể chờ đợi', 'không mong đợi điều này', 'một chiếc điện thoại di động', "
        "'một cách nhanh chóng', lặp thừa chữ 'của tôi/của ta' trong cùng một câu).\n"
        "3. Nhất quán xưng hô theo cấu hình sau (trừ khi ghi chú riêng từng dòng 'note' chỉ định khác):\n"
        f"{pronoun_lines}\n"
        "4. Nếu một câu bị ngắt qua nhiều dòng liên tiếp, phải dịch liền mạch ngữ pháp giữa các dòng mà vẫn khớp từng dòng.\n"
        "5. Các dòng có \"translate\": false chỉ dùng để đọc ngữ cảnh, KHÔNG đưa vào JSON kết quả.\n"
        "6. Chỉ trả về JSON hợp lệ dạng mảng: "
        '[{"id": "...", "vi_text": "..."}], giữ nguyên chính xác từng "id" của các câu cần dịch, không thêm giải thích.'
    )


def _extract_json_array(raw: str) -> list[dict]:
    text = (raw or "").strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
        if isinstance(data, list):
            return data
        if isinstance(data, dict) and "items" in data and isinstance(data["items"], list):
            return data["items"]
    except Exception:
        pass

    decoder = json.JSONDecoder()
    fallback_list: Optional[list] = None
    pos = 0
    while True:
        idx = text.find("[", pos)
        if idx < 0:
            break
        try:
            obj, _ = decoder.raw_decode(text, idx)
            if isinstance(obj, list):
                if any(isinstance(it, dict) and "id" in it for it in obj):
                    return obj
                if fallback_list is None:
                    fallback_list = obj
        except Exception:
            pass
        pos = idx + 1

    if fallback_list is not None:
        return fallback_list
    raise ValueError("Phản hồi LLM không đúng định dạng JSON mảng.")


def _build_llm_payload_with_neighbors(
    all_segments: list[Segment],
    batch: list[Segment],
) -> list[dict]:
    index_by_id = {s.id: idx for idx, s in enumerate(all_segments)}
    batch_ids = {s.id for s in batch}
    indices = sorted(index_by_id[s.id] for s in batch if s.id in index_by_id)
    if not indices:
        return [
            {
                "id": s.id,
                "duration_sec": round(s.end - s.start, 2),
                "text": s.source_text,
                "translate": True,
                **({"note": s.note} if s.note.strip() else {}),
            }
            for s in batch
        ]

    lo = max(0, indices[0] - 2)
    hi = min(len(all_segments) - 1, indices[-1] + 2)
    payload: list[dict] = []
    for i in range(lo, hi + 1):
        s = all_segments[i]
        is_target = s.id in batch_ids
        if not is_target and not (s.source_text or "").strip():
            continue
        item: dict = {
            "duration_sec": round(s.end - s.start, 2),
            "text": s.source_text,
            "translate": is_target,
        }
        if is_target:
            item["id"] = s.id
        if s.vi_text.strip() and not is_target:
            item["existing_vi"] = s.vi_text.strip()
        if s.note.strip():
            item["note"] = s.note.strip()
        payload.append(item)
    return payload


def _translate_batch_gemini(
    all_segments: list[Segment],
    batch: list[Segment],
    api_key: str,
    model_name: str,
    eff: EffectivePronouns,
) -> dict[str, str]:
    from google import genai

    client = genai.Client(api_key=api_key)
    payload = _build_llm_payload_with_neighbors(all_segments, batch)
    sys_prompt = _build_llm_system_prompt(eff)
    user_prompt = (
        f"Ngữ cảnh bổ sung: {eff.context_note or 'Video ngắn Douyin'}\n"
        f"Danh sách câu (chỉ dịch các mục có translate=true):\n"
        f"{json.dumps(payload, ensure_ascii=False)}"
    )
    resp = client.models.generate_content(
        model=model_name or "gemini-2.5-flash",
        contents=f"{sys_prompt}\n\n{user_prompt}",
    )
    items = _extract_json_array(resp.text or "")
    return {str(it["id"]): str(it["vi_text"]).strip() for it in items if "id" in it and "vi_text" in it}


def _translate_batch_openai(
    all_segments: list[Segment],
    batch: list[Segment],
    base_url: str,
    api_key: str,
    model_name: str,
    eff: EffectivePronouns,
) -> dict[str, str]:
    payload = _build_llm_payload_with_neighbors(all_segments, batch)
    sys_prompt = _build_llm_system_prompt(eff)
    endpoint = base_url.rstrip("/") + "/chat/completions"
    body = {
        "model": model_name or "gpt-4o-mini",
        "temperature": 0.3,
        "messages": [
            {"role": "system", "content": sys_prompt},
            {
                "role": "user",
                "content": (
                    f"Ngữ cảnh bổ sung: {eff.context_note or 'Video ngắn Douyin'}\n"
                    f"Danh sách câu (chỉ dịch các mục có translate=true):\n"
                    f"{json.dumps(payload, ensure_ascii=False)}"
                ),
            },
        ],
    }
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    with httpx.Client(timeout=60.0) as client:
        r = client.post(endpoint, json=body, headers=headers)
        r.raise_for_status()
        data = r.json()
    content = data["choices"][0]["message"]["content"]
    items = _extract_json_array(content)
    return {str(it["id"]): str(it["vi_text"]).strip() for it in items if "id" in it and "vi_text" in it}


def _contains_cjk(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", text or ""))


def _contains_hanzi_only(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or "")) and not bool(
        re.search(r"[\u3040-\u30ff\uac00-\ud7af]", text or "")
    )


def _map_google_lang(lang: str) -> str:
    low = (lang or "").strip().lower()
    if low in ("zh", "zh-cn", "zh_cn", "chinese"):
        return "zh-CN"
    if low in ("zh-tw", "zh_tw"):
        return "zh-TW"
    if low in ("en", "ja", "ko"):
        return low
    return "auto"


def _normalize_source_line(text: str) -> str:
    s = (text or "").replace("\r", " ").replace("\n", " ").strip()
    s = re.sub(r"\s+([?!？！。.,，])", r"\1", s)
    s = re.sub(r"\s{2,}", " ", s)
    return s


def _mask_glossary_terms(text: str, eff: EffectivePronouns) -> tuple[str, dict[str, str]]:
    """Replace CJK fantasy/cultivation terms with stable placeholders before Google GTX."""
    if not _contains_hanzi_only(text):
        return text, {}

    terms = list(CJK_COMMON_GLOSSARY)
    if eff.is_fantasy:
        terms.extend(CJK_FANTASY_GLOSSARY)
    # Match longest CJK terms first to prevent substring partial collisions
    terms.sort(key=lambda kv: len(kv[0]), reverse=True)

    tokens: dict[str, str] = {}
    masked = text
    idx = 0
    for src_term, vi_term in terms:
        if src_term in masked:
            tok = f"KGL{idx}K"
            masked = masked.replace(src_term, tok)
            tokens[tok] = vi_term
            idx += 1
    return masked, tokens


def _unmask_glossary_terms(text: str, tokens: dict[str, str]) -> str:
    out = text
    for tok, vi_term in tokens.items():
        out = re.sub(re.escape(tok), lambda _: vi_term, out, flags=re.IGNORECASE)
    return out


def _google_gtx_translate_text(text: str, client: httpx.Client, src_lang: str = "auto") -> str:
    resp = client.post(
        "https://translate.googleapis.com/translate_a/single",
        params={"client": "gtx", "sl": src_lang, "tl": "vi", "dt": "t"},
        data={"q": text},
    )
    resp.raise_for_status()
    data = resp.json()
    chunks = data[0] if isinstance(data, list) and data else []
    return "".join(str(part[0]) for part in chunks if isinstance(part, list) and part and part[0])


def _clean_html_fragment(raw: str) -> str:
    txt = html.unescape(raw or "")
    txt = re.sub(r"<[^>]+>", "", txt)
    return re.sub(r"\s{2,}", " ", txt).strip()


def _should_group_clauses(cur: Segment, nxt: Segment) -> bool:
    cur_t = _normalize_source_line(cur.source_text)
    nxt_t = _normalize_source_line(nxt.source_text)
    if not cur_t or not nxt_t:
        return False
    if cur_t in CJK_EXACT_UTILITY or nxt_t in CJK_EXACT_UTILITY:
        return False
    if (nxt.start - cur.end) > 0.85:
        return False
    if cur_t.endswith(_SENTENCE_END_CHARS):
        return False
    if len(cur_t) > 32:
        return False
    return True


def _translate_single_line_gtx(
    clean_src: str,
    client: httpx.Client,
    src_lang: str,
    eff: EffectivePronouns,
) -> str:
    if clean_src in CJK_EXACT_UTILITY:
        return CJK_EXACT_UTILITY[clean_src]

    eff_lang = "zh-CN" if (src_lang == "auto" and _contains_hanzi_only(clean_src)) else src_lang
    masked, tokens = _mask_glossary_terms(clean_src, eff)

    out = _google_gtx_translate_text(masked, client, eff_lang).strip()
    out = _unmask_glossary_terms(out, tokens)

    # Fallback if token leaked or Hanzi left untranslated
    if re.search(r"KGL\d+K", out, re.IGNORECASE) or (_contains_cjk(out) and _contains_cjk(clean_src)):
        out = _google_gtx_translate_text(clean_src, client, eff_lang).strip()
    return out or clean_src


def _translate_batch_google_free(
    all_segments: list[Segment],
    batch: list[Segment],
    eff: EffectivePronouns,
    source_language: str = "zh",
) -> dict[str, str]:
    """Translate via Google GTX with sentence clause grouping and CJK term preservation."""
    result: dict[str, str] = {}
    non_empty = [s for s in batch if (s.source_text or "").strip()]
    if not non_empty:
        return result

    mapped_lang = _map_google_lang(source_language)
    id_to_full_idx = {s.id: i for i, s in enumerate(all_segments)}

    # Build groups preserving original segment index; include neighbor context for small single re-translates
    is_small_retranslate = len(non_empty) <= 3 and len(all_segments) > len(non_empty)
    groups: list[list[tuple[Segment, bool, str, dict[str, str]]]] = []

    if is_small_retranslate:
        for seg in non_empty:
            clean_src = _normalize_source_line(seg.source_text)
            if clean_src in CJK_EXACT_UTILITY:
                result[seg.id] = CJK_EXACT_UTILITY[clean_src]
                continue
            pos = id_to_full_idx.get(seg.id)
            if pos is not None:
                chain_indices = [pos]
                # Pull left neighbors if part of same incomplete sentence
                cur_pos = pos
                for _ in range(2):
                    if cur_pos > 0 and _should_group_clauses(all_segments[cur_pos - 1], all_segments[cur_pos]):
                        chain_indices.insert(0, cur_pos - 1)
                        cur_pos -= 1
                    else:
                        break
                # Pull right neighbors if current line doesn't end a sentence
                cur_pos = pos
                for _ in range(2):
                    if cur_pos + 1 < len(all_segments) and _should_group_clauses(
                        all_segments[cur_pos], all_segments[cur_pos + 1]
                    ):
                        chain_indices.append(cur_pos + 1)
                        cur_pos += 1
                    else:
                        break
                grp: list[tuple[Segment, bool, str, dict[str, str]]] = []
                for idx in chain_indices:
                    s_obj = all_segments[idx]
                    c_txt = _normalize_source_line(s_obj.source_text)
                    masked, toks = _mask_glossary_terms(c_txt, eff)
                    grp.append((s_obj, s_obj.id == seg.id, masked, toks))
                groups.append(grp)
            else:
                masked, toks = _mask_glossary_terms(clean_src, eff)
                groups.append([(seg, True, masked, toks)])
    else:
        i = 0
        while i < len(non_empty):
            cur = non_empty[i]
            cur_clean = _normalize_source_line(cur.source_text)
            if cur_clean in CJK_EXACT_UTILITY:
                result[cur.id] = CJK_EXACT_UTILITY[cur_clean]
                i += 1
                continue

            chain = [cur]
            while (
                len(chain) < 4
                and i + 1 < len(non_empty)
                and _should_group_clauses(non_empty[i], non_empty[i + 1])
            ):
                i += 1
                chain.append(non_empty[i])

            grp = []
            for s_obj in chain:
                c_txt = _normalize_source_line(s_obj.source_text)
                masked, toks = _mask_glossary_terms(c_txt, eff)
                grp.append((s_obj, True, masked, toks))
            groups.append(grp)
            i += 1

    if not groups:
        return result

    sub_group_limit = 8
    with httpx.Client(
        timeout=20.0,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
            )
        },
    ) as client:
        for start in range(0, len(groups), sub_group_limit):
            sub_groups = groups[start : start + sub_group_limit]
            # Assign globally unique span data-i keys inside this HTTP request
            item_lookup: dict[int, tuple[Segment, bool, dict[str, str]]] = {}
            payload_lines: list[str] = []
            next_span_id = 0
            for grp in sub_groups:
                parts: list[str] = []
                for s_obj, is_target, masked, toks in grp:
                    sid = next_span_id
                    next_span_id += 1
                    item_lookup[sid] = (s_obj, is_target, toks)
                    parts.append(f'<span data-i="{sid}">{masked}</span>')
                payload_lines.append(" ".join(parts))

            joined = "\n".join(payload_lines)
            eff_lang = (
                "zh-CN"
                if (mapped_lang == "auto" and _contains_hanzi_only(joined))
                else mapped_lang
            )

            extracted: dict[int, str] = {}
            for attempt in range(3):
                try:
                    raw_out = _google_gtx_translate_text(joined, client, eff_lang)
                    matches = re.findall(
                        r'<span[^>]*data-i=["\']?(\d+)["\']?[^>]*>(.*?)</span>',
                        raw_out,
                        re.S | re.IGNORECASE,
                    )
                    if matches:
                        for k_str, inner in matches:
                            k_int = int(k_str)
                            if k_int in item_lookup and k_int not in extracted:
                                _, _, toks = item_lookup[k_int]
                                val = _unmask_glossary_terms(_clean_html_fragment(inner), toks)
                                if val and not re.search(r"KGL\d+K", val, re.IGNORECASE):
                                    extracted[k_int] = val
                        break
                except Exception:
                    if attempt < 2:
                        time.sleep(0.6 * (attempt + 1))

            # Assign extracted targets and fall back line-by-line for any missing or CJK-leaked lines
            for sid, (s_obj, is_target, _) in item_lookup.items():
                if not is_target:
                    continue
                val = extracted.get(sid, "").strip()
                clean_src = _normalize_source_line(s_obj.source_text)
                if not val or (_contains_cjk(val) and _contains_cjk(clean_src)):
                    try:
                        time.sleep(0.12)
                        val = _translate_single_line_gtx(clean_src, client, mapped_lang, eff)
                    except Exception:
                        try:
                            gt = GoogleTranslator(source=mapped_lang, target="vi")
                            val = (gt.translate(clean_src) or "").strip()
                        except Exception as exc:
                            raise RuntimeError(f"Không thể kết nối dịch miễn phí: {exc}") from exc
                result[s_obj.id] = val or clean_src

    return result


def translate_segments(
    segments: list[Segment],
    segment_ids: Optional[list[str]] = None,
    context_note: str = "",
    translation_config: Optional[TranslationConfig] = None,
    source_language: str = "zh",
    title: str = "",
    log: Optional[Callable[[str], None]] = None,
) -> list[Segment]:
    if not segments:
        return segments

    settings = load_settings()
    provider_pref = (settings.get("translation_provider") or "auto").strip()
    gemini_key = (settings.get("gemini_api_key") or "").strip()
    openai_key = (settings.get("openai_api_key") or "").strip()

    use_provider = "google_free"
    if provider_pref == "gemini" and gemini_key:
        use_provider = "gemini"
    elif provider_pref == "openai" and openai_key:
        use_provider = "openai"
    elif provider_pref == "auto":
        if gemini_key:
            use_provider = "gemini"
        elif openai_key:
            use_provider = "openai"

    cfg = translation_config or TranslationConfig()
    eff = resolve_effective_pronouns(cfg, title=title, segments=segments, extra_context=context_note)

    target_set = set(segment_ids) if segment_ids else None
    to_translate = [
        s for s in segments if (target_set is None or s.id in target_set) and (s.source_text or "").strip()
    ]
    if not to_translate:
        return segments

    if log:
        log(
            f"Đang dịch {len(to_translate)} câu ({use_provider}) · Xưng hô: "
            f"{eff.first_person} / {eff.second_person} / {eff.third_male} / {eff.person_noun}..."
        )

    translated_map: dict[str, str] = {}
    used_google_fallback = False
    batch_size = 25
    for i in range(0, len(to_translate), batch_size):
        batch = to_translate[i : i + batch_size]
        batch_num = i // batch_size + 1
        try:
            if use_provider == "gemini":
                res = _translate_batch_gemini(
                    segments,
                    batch,
                    gemini_key,
                    settings.get("gemini_model") or "gemini-2.5-flash",
                    eff,
                )
            elif use_provider == "openai":
                res = _translate_batch_openai(
                    segments,
                    batch,
                    settings.get("openai_base_url") or "https://api.openai.com/v1",
                    openai_key,
                    settings.get("openai_model") or "gpt-4o-mini",
                    eff,
                )
            else:
                res = _translate_batch_google_free(segments, batch, eff, source_language=source_language)
            translated_map.update(res)
            if use_provider != "google_free":
                missing = [s for s in batch if not (res.get(s.id) or "").strip()]
                if missing:
                    used_google_fallback = True
                    if log:
                        log(
                            f"Lô {batch_num} thiếu {len(missing)}/{len(batch)} câu từ {use_provider} -> bổ sung bằng Google Dịch."
                        )
                    fb = _translate_batch_google_free(segments, missing, eff, source_language=source_language)
                    translated_map.update(fb)
            if log:
                log(f"Đã dịch xong lô {batch_num} ({len(res)}/{len(batch)} câu).")
        except Exception as exc:
            if use_provider == "google_free":
                raise
            used_google_fallback = True
            if log:
                log(f"Cảnh báo dịch lô {batch_num} bằng {use_provider} lỗi ({exc}) -> fallback Google Dịch.")
            res = _translate_batch_google_free(segments, batch, eff, source_language=source_language)
            translated_map.update(res)

    updated: list[Segment] = []
    for seg in segments:
        copy = seg.model_copy()
        if seg.id in translated_map and translated_map[seg.id]:
            copy.vi_text = translated_map[seg.id]
        updated.append(copy)

    # Polish fluency + enforce pronoun consistency when using Google Free or explicit non-auto style
    translated_ids = {s.id for s in to_translate}
    need_fluency = use_provider == "google_free" or used_google_fallback
    has_explicit_pronoun = bool(
        (cfg.style and cfg.style != "auto_smooth")
        or cfg.first_person.strip()
        or cfg.second_person.strip()
        or cfg.third_male.strip()
        or cfg.person_noun.strip()
    )
    if need_fluency or has_explicit_pronoun:
        updated, _ = polish_segment_list(
            updated,
            cfg=cfg,
            title=title,
            target_ids=translated_ids,
            extra_context=context_note,
            apply_fluency=need_fluency,
        )

    return updated
