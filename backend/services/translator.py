from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import html
import json
import re
import time
from typing import Callable, Optional

import httpx
from deep_translator import GoogleTranslator, MyMemoryTranslator

from config import load_settings
from models.schemas import Segment, TranslationConfig
from services.ja_en_polisher import polish_ja_en_segments
from services.stt_service import detect_text_language, ja_breaks, split_text_screen_safe
from services.vi_polisher import (
    CJK_COMMON_GLOSSARY,
    CJK_EXACT_UTILITY,
    CJK_FANTASY_GLOSSARY,
    EffectivePronouns,
    polish_segment_list,
    resolve_effective_pronouns,
)

_SENTENCE_END_CHARS = ("。", "！", "？", ".", "!", "?", "…")
_PUNCT_STRIP_RE = re.compile(r"[\s。、．，,！？!?…・「」『』（）()【】\[\]—\-~～:：;；\"'`]+")

_VI_TIGHTEN_RULES: list[tuple[re.Pattern, str]] = [
    (re.compile(r"\bngay bây giờ\b", re.IGNORECASE), "ngay"),
    (re.compile(r"\bngay lập tức\b", re.IGNORECASE), "lập tức"),
    (re.compile(r"\bquay trở lại\b", re.IGNORECASE), "quay lại"),
    (re.compile(r"\bchuyện gì đang xảy ra vậy\b", re.IGNORECASE), "chuyện gì vậy"),
    (re.compile(r"\bchuyện gì đã xảy ra vậy\b", re.IGNORECASE), "chuyện gì vậy"),
    (re.compile(r"\bphải làm sao bây giờ\b", re.IGNORECASE), "làm sao đây"),
    (re.compile(r"\bkhông thể nào tin được\b", re.IGNORECASE), "khó tin thật"),
    (re.compile(r"\bkhông có cách nào\b", re.IGNORECASE), "hết cách"),
    (re.compile(r"\bcó chuyện gì vậy\b", re.IGNORECASE), "sao vậy"),
    (re.compile(r"\bở ngay tại đây\b", re.IGNORECASE), "ngay đây"),
    (re.compile(r"\bở trong\b", re.IGNORECASE), "trong"),
    (re.compile(r"\bở trên\b", re.IGNORECASE), "trên"),
    (re.compile(r"\bở dưới\b", re.IGNORECASE), "dưới"),
    (re.compile(r"\bbởi vì\b", re.IGNORECASE), "vì"),
    (re.compile(r"\bcho nên\b", re.IGNORECASE), "nên"),
    (re.compile(r"\bnhưng mà\b", re.IGNORECASE), "nhưng"),
    (re.compile(r"\bvậy thì\b", re.IGNORECASE), "vậy"),
    (re.compile(r"\bthực sự là\b", re.IGNORECASE), "thật sự"),
    (re.compile(r"\bcó vẻ như là\b", re.IGNORECASE), "xem ra"),
    (re.compile(r"\bdường như là\b", re.IGNORECASE), "xem ra"),
    (re.compile(r"\bmột cách nhanh chóng\b", re.IGNORECASE), "thật nhanh"),
    (re.compile(r"\bmột cách cẩn thận\b", re.IGNORECASE), "cẩn thận"),
    (re.compile(r"\bđối với\b", re.IGNORECASE), "với"),
]

_EN_TIGHTEN_RULES: list[tuple[re.Pattern, str]] = [
    (re.compile(r"\bat this very moment\b", re.IGNORECASE), "right now"),
    (re.compile(r"\bat this moment\b", re.IGNORECASE), "now"),
    (re.compile(r"\bright now\b", re.IGNORECASE), "now"),
    (re.compile(r"\bin order to\b", re.IGNORECASE), "to"),
    (re.compile(r"\bwhat is going on\b", re.IGNORECASE), "what's happening"),
    (re.compile(r"\bthere is no way\b", re.IGNORECASE), "no way"),
    (re.compile(r"\bdo not\b", re.IGNORECASE), "don't"),
    (re.compile(r"\bcannot\b", re.IGNORECASE), "can't"),
    (re.compile(r"\bwill not\b", re.IGNORECASE), "won't"),
    (re.compile(r"\bI am\b"), "I'm"),
    (re.compile(r"\byou are\b", re.IGNORECASE), "you're"),
    (re.compile(r"\bwe have to\b", re.IGNORECASE), "we must"),
]

_JA_TIGHTEN_RULES: list[tuple[str, str]] = [
    ("のではないでしょうか", "じゃないか"),
    ("なければなりません", "なきゃ"),
    ("ことができます", "できる"),
    ("かもしれません", "かも"),
    ("てしまいます", "てしまう"),
    ("どうすればいいんだ", "どうする"),
    ("いったい何が", "何が"),
]


def _count_target_units(text: str, target_language: str = "vi") -> int:
    clean = (text or "").strip()
    if not clean:
        return 0
    tgt = (target_language or "vi").lower()
    if tgt in ("ja", "zh"):
        return len(_PUNCT_STRIP_RE.sub("", clean))
    if tgt == "en":
        return len([w for w in re.split(r"\s+", re.sub(r"[^\w\s'-]", " ", clean)) if w])
    return len([w for w in re.split(r"[\s\-]+", re.sub(r"[^\w\s\-]", " ", clean)) if w])


def _compute_segment_budget(
    seg: Segment,
    next_seg: Optional[Segment],
    target_language: str = "vi",
) -> dict:
    slot_sec = round(max(0.25, seg.end - seg.start), 2)
    gap_after = (
        round(max(0.0, (next_seg.start - 0.06) - seg.end), 2)
        if next_seg is not None
        else 0.40
    )
    rhythm_sec = round(slot_sec + min(0.40, gap_after), 2)  # bằng khoảng lặng mà bước lồng tiếng được mượn
    tgt = (target_language or "vi").lower()
    if tgt == "en":
        ideal = max(1, round(slot_sec * 2.8))
        max_u = max(ideal, max(2, round(rhythm_sec * 3.5)))
        unit_key = "words"
    elif tgt == "ja":
        # Đo trên 24 câu giọng Nhật của Edge: giây = 0.168 * số chữ + 0.14. max cho phép đọc nhanh tối đa 1.15x.
        ideal = max(3, round((slot_sec - 0.14) / 0.168))
        max_u = max(ideal, 5, round((rhythm_sec * 1.15 - 0.14) / 0.168))
        unit_key = "chars"
    elif tgt == "zh":
        ideal = max(2, round(slot_sec * 4.5))
        max_u = max(ideal, max(3, round(rhythm_sec * 5.6)))
        unit_key = "chars"
    else:
        # Đo trên 63 câu giọng Hoài My: giây = 0.21 * âm tiết + 0.30. max cho phép đọc nhanh tối đa 1.15x.
        ideal = max(2, round((slot_sec - 0.30) / 0.21))
        max_u = max(ideal, 3, round((rhythm_sec * 1.15 - 0.30) / 0.21))
        unit_key = "words"

    return {
        "slot_sec": slot_sec,
        "gap_after": gap_after,
        "rhythm_sec": rhythm_sec,
        "ideal": ideal,
        "max": max_u,
        "unit_key": unit_key,
    }


def _preserve_leading_case(orig: str, updated: str) -> str:
    if orig and updated and orig[0].isupper() and updated[0].islower():
        return updated[0].upper() + updated[1:]
    return updated


def _tighten_text_for_budget(text: str, max_units: int, target_language: str = "vi") -> str:
    cur = re.sub(r"\s{2,}", " ", (text or "").strip())
    if not cur or _count_target_units(cur, target_language) <= max_units:
        return cur

    orig = cur
    tgt = (target_language or "vi").lower()
    if tgt == "vi":
        for pat, rep in _VI_TIGHTEN_RULES:
            if _count_target_units(cur, tgt) <= max_units:
                break
            cur = pat.sub(rep, cur)
    elif tgt == "en":
        for pat, rep in _EN_TIGHTEN_RULES:
            if _count_target_units(cur, tgt) <= max_units:
                break
            cur = pat.sub(rep, cur)
    elif tgt == "ja":
        for src_p, rep_p in _JA_TIGHTEN_RULES:
            if _count_target_units(cur, tgt) <= max_units:
                break
            cur = cur.replace(src_p, rep_p)

    cur = re.sub(r"\s+([,.;:!?？！。])", r"\1", cur)
    cur = re.sub(r"\s{2,}", " ", cur).strip()
    return _preserve_leading_case(orig, cur)

JA_EXACT_UTILITY: dict[str, str] = {
    "ありがとう": "Cảm ơn",
    "ありがとうございます": "Cảm ơn rất nhiều",
    "こんにちは": "Xin chào",
    "おはよう": "Chào buổi sáng",
    "こんばんは": "Chào buổi tối",
    "ごめん": "Xin lỗi",
    "ごめんなさい": "Xin lỗi nhé",
    "すみません": "Xin lỗi",
    "大丈夫": "Không sao đâu",
    "大丈夫？": "Không sao chứ?",
    "やめて": "Dừng lại!",
    "くそっ": "Chết tiệt!",
    "くそ": "Chết tiệt!",
    "なるほど": "Ra là vậy",
    "待って": "Đợi đã!",
    "行くぞ": "Đi thôi!",
    "行こう": "Đi nào!",
    "まさか": "Không thể nào!",
    "何？": "Cái gì?",
    "何だ": "Chuyện gì vậy?",
    "うん": "Ừ",
    "はい": "Vâng",
    "いいえ": "Không",
    "わかった": "Hiểu rồi",
    "わかりました": "Rõ rồi",
    "ふざけるな": "Đừng có giỡn mặt!",
    "やめてくれ": "Dừng lại đi!",
    "逃げるぞ": "Chạy thôi!",
    "諦めるな": "Đừng bỏ cuộc!",
    "気をつけろ": "Coi chừng!",
    "すごい": "Đỉnh thật!",
    "まじか": "Thật hả?!",
    "マジか": "Thật hả?!",
    "嘘だろ": "Đùa chắc?!",
    "本当か": "Thật sao?",
    "任せろ": "Cứ giao cho ta!",
    "俺に任せろ": "Cứ để ta lo!",
    "どうした": "Sao vậy?",
    "どうする": "Giờ sao đây?",
    "待て": "Khoan đã!",
    "おい": "Này!",
    "おいおい": "Này này!",
    "バカ": "Đồ ngốc!",
    "馬鹿": "Đồ ngốc!",
    "ちくしょう": "Chết tiệt!",
    "しょうがない": "Đành chịu thôi",
    "仕方ない": "Hết cách rồi",
    "もちろん": "Đương nhiên rồi",
    "了解": "Rõ!",
    "確かに": "Đúng thật",
    "やっぱり": "Quả nhiên mà",
    "なるほどね": "Ra là thế",
    "よかった": "May quá!",
    "まずい": "Gay rồi!",
    "やばい": "Tiêu rồi!",
    "何者だ": "Ngươi là ai?",
    "お前、何者だ？": "Ngươi là kẻ nào?",
    "お前何者だ": "Ngươi là kẻ nào?",
    "嘘でしょ": "Đùa à?",
    "本当だよ": "Thật mà.",
    "またか": "Lại nữa à?",
    "どうしよう": "Làm sao giờ?",
    "はいはい": "Rồi, rồi.",
    "気をつけてね": "Cẩn thận nhé.",
}


def _spoken_language(segments: list[Segment], fallback: str = "") -> str:
    return detect_text_language(" ".join(s.source_text or "" for s in segments)) or fallback


def _line_language(text: str, video_lang: str) -> str:
    """Dòng toàn kanji như 大丈夫 nhìn riêng thì giống tiếng Trung, nên phải xét theo thứ tiếng của cả video."""
    own = detect_text_language(text)
    return video_lang if own is None or (own == "zh" and video_lang == "ja") else own


def _source_guide(spoken: str, target_language: str) -> str:
    """Luật riêng theo tiếng gốc, dùng chung cho mọi tiếng đích. Giống sourceGuide ở bản điện thoại."""
    latin = target_language in ("vi", "en")
    rules = (
        "\nSay only what each line says: never add ideas, never skip a line, never move content to another id. "
        "When one sentence runs over several lines, translate it as a whole, then share it out over those same ids in natural word order."
        "\nFilm dialogue can be coarse, violent or intimate. Translate all of it in full, at the same strength: "
        "a crude or explicit word becomes the equally crude everyday word, never a euphemism. Write every word out: never censor "
        "(***, đ*t, đ.m, [beep]), soften, skip or comment. If the source itself masks a word (*, X, ○), write the word it clearly stands for."
    )
    if spoken == "ja":
        rules += (
            "\nThe source is Japanese. Subjects are often dropped: work out who speaks to whom from context, politeness level "
            "and endings (よ, ね, ぞ, わ). Verbs and negation come last, so understand the full sentence before translating."
        )
        if latin:
            rules += " Write Japanese names in romaji (田中 → Tanaka), never as Sino-Vietnamese readings."
    elif spoken == "ko":
        rules += "\nThe source is Korean. Subjects are often dropped: work them out from context and speech level."
        if latin:
            rules += " Write Korean names in Latin letters."
    elif spoken == "zh" and target_language == "vi":
        rules += "\nThe source is Chinese. Write Chinese names in Sino-Vietnamese (杨戬 → Dương Tiễn)."
    return rules


def _build_llm_system_prompt(
    eff: EffectivePronouns,
    target_language: str = "vi",
    style_id: str = "auto_smooth",
) -> str:
    tgt = (target_language or "vi").lower()
    st = (style_id or "auto_smooth").lower()
    if tgt == "zh":
        zh_style_guide = {
            "xuanhuan": "古风仙侠/武侠口语风格（自然克制，符合江湖/仙侠气质，不生硬堆砌文言）。",
            "dramatic": "电影/短剧张力十足的中文配音口语（句短有力、情绪鲜明）。",
            "action_gritty": "硬朗接地气的口语风格（干脆利落、真实自然）。",
            "modern_natural": "清晰自然、接地气的现代中文口语（像真人配音一样顺畅）。",
        }.get(st, "根据剧情氛围使用最自然、地道、鲜活的现代中文口语。")
        return (
            "你是顶级的短视频与电影中文配音编剧。\n"
            "必须遵守:\n"
            f"1. 语言风格: {zh_style_guide}\n"
            "2. 严格匹配说话时长与节奏: 参考 d(秒)、ideal 与 max(字数)，尽量贴近 ideal 且绝不超过 max（单条最多22字，适合竖屏1-2行字幕），确保配音与角色口型同步。\n"
            "3. 多行连成一句时，保持上下文语法连贯自然。\n"
            "4. \"translate\": false 的行仅用于参考语境，不要输出到JSON。\n"
            "5. 只输出合法JSON数组，不加任何解释: "
            '[{"id": "...", "vi_text": "..."}]（完整保留每个 "id"）。'
        )
    if tgt == "ja":
        ja_style_guide = {
            "xuanhuan": "古風・時代劇・ファンタジー調（一人称「我」または「俺」、二人称「お前／貴様」、力強く簡潔な口語）。",
            "dramatic": "映画・アニメの熱い吹き替え調（一人称「俺」、二人称「お前」、無駄な敬語や教科書表現は排除）。",
            "action_gritty": "荒っぽいアクション・ヤンキー調（短く鋭い言い切り、「俺／てめえ」など生きた口語）。",
            "modern_natural": "自然でクリアな現代の話し言葉（過度な「あなたは／私は」を省略し、聞き取りやすい日本語に）。",
        }.get(st, "映像の雰囲気に合わせて最も自然でリアルな話し言葉の日本語（不自然な「あなたは／〜することができます」等の直訳表現を排除）。")
        return (
            "あなたはショート動画・映画の吹き替え専門のトップ日本語翻訳者です。\n"
            "必須ルール:\n"
            f"1. 口調・スタイル: {ja_style_guide}\n"
            "2. 発話タイミング厳守: 各セリフの d(秒)・ideal・max(文字数) に合わせ、文字数を ideal 前後（最大でも max・22文字以内の1〜2行字幕）に収めて口パクとテンポを完全一致させてください。\n"
            "3. 機械翻訳臭い直訳（「それは〜についてです」「私は〜と思う」「あなたは〜」「〜することができます」の連発）は絶対禁止。\n"
            "4. 連続する複数行で1つの文になる場合は、文脈を保ったまま自然につながるよう割り振ってください。\n"
            "5. \"translate\": false の行は文脈把握専用なのでJSON出力に含めないでください。\n"
            "6. 説明を一切書かず、有効なJSON配列のみ返してください: "
            '[{"id": "...", "vi_text": "..."}] (各 "id" を完全に維持すること)。'
        )
    if tgt == "en":
        en_style_guide = {
            "xuanhuan": "Epic, dramatic mythic cinema tone — powerful, clear, timeless lines without modern slang.",
            "dramatic": "Sharp, emotional movie dubbing tone — punchy spoken rhythm with natural contractions.",
            "action_gritty": "Raw, direct street-level spoken English — short punchy lines and realistic casual phrasing.",
            "modern_natural": "Clean, warm, natural everyday spoken English — effortless contractions (I'm, don't, can't, it's).",
        }.get(st, "Match the video genre with authentic, lifelike spoken English (use natural contractions like I'm, don't, won't, can't, it's).")
        return (
            "You are a top-tier film & short-video dubbing scriptwriter translating into natural spoken English.\n"
            "Mandatory rules:\n"
            f"1. Tone & style: {en_style_guide}\n"
            "2. Exact lip-sync & screen-safe length: Match duration d (sec) by targeting 'ideal' words and NEVER exceeding 'max' words (keep every subtitle concise <= 14 words for 1-2 lines on screen).\n"
            "3. Avoid stiff literal translations ('It is about...', 'do not' instead of 'don't', 'in order to', 'Our top priority is to...').\n"
            "4. When a single sentence spans consecutive lines, keep the grammar and pacing seamlessly coherent across lines.\n"
            "5. Lines with \"translate\": false are context-only; DO NOT include them in the output JSON.\n"
            "6. Return ONLY a valid JSON array with no explanation: "
            '[{"id": "...", "vi_text": "..."}], preserving every target "id" exactly.'
        )

    pronoun_lines = (
        f"- Ngôi 1 số ít: \"{eff.first_person}\" (số nhiều: \"{eff.first_plural}\")\n"
        f"- Ngôi 2 số ít: \"{eff.second_person}\" (số nhiều: \"{eff.second_plural}\")\n"
        f"- Ngôi 3 nam: \"{eff.third_male}\" | Ngôi 3 nữ: \"{eff.third_female}\"\n"
        f"- Danh từ chỉ người / đối tượng: \"{eff.person_noun}\" "
        f"(vd dùng \"{eff.person_noun} đó / {eff.person_noun} nào / những {eff.person_noun}\" khi phù hợp)"
    )
    pronoun_rule = "3. Nhất quán xưng hô theo cấu hình sau (trừ khi ghi chú riêng từng dòng 'note' chỉ định khác):\n"
    if st == "auto_smooth":
        pronoun_rule = (
            "3. Xưng hô: nhìn quan hệ và giọng điệu mà chọn (anh – em, cậu – tớ, bố – con, sếp – em, ta – ngươi trong phim cổ trang...), "
            "mỗi cặp nhân vật giữ một kiểu từ đầu đến cuối. Không rõ quan hệ, hoặc người dùng đã chọn riêng, thì theo bảng này:\n"
        )
    return (
        "Bạn là biên dịch viên và đạo diễn lồng tiếng phim / video ngắn Douyin chuyên nghiệp sang tiếng Việt.\n"
        "Yêu cầu BẮT BUỘC:\n"
        "1. Khớp tuyệt đối nhịp miệng & gọn đẹp 1–2 dòng trên màn hình: Mỗi câu có d (giây), ideal (số từ lý tưởng) và max (trần từ tối đa). "
        "Hãy viết câu thoại khẩu ngữ gọn đắt (mỗi dòng tối đa <= 14 từ để hiển thị vừa vặn 1–2 dòng, KHÔNG viết dài tràn màn hình), số âm tiết bám sát ideal và TUYỆT ĐỐI KHÔNG vượt quá max (câu ngắn < 0.9s chỉ dùng 2–4 từ dứt khoát).\n"
        "2. Văn phong tự nhiên như diễn viên lồng tiếng thật, TUYỆT ĐỐI tránh dịch máy móc từng chữ (KHÔNG dùng các cụm thô rườm rà như "
        "'Đó là về việc...', 'Tôi không thể chờ đợi', 'không mong đợi điều này', 'một chiếc điện thoại di động', "
        "'một cách nhanh chóng', lặp thừa chữ 'của tôi/của ta' trong cùng một câu). "
        "Đọc cả đoạn để biết ai đang nói với ai rồi mới dịch. Mỗi dòng phải là câu người Việt nói thật: trọn ý, thêm từ đệm (à, nhé, đấy, chứ, thôi) khi hợp, "
        f"hỏi hay bảo người đối diện thì có gọi họ (vd 'Đổi máy mới à' nên là '{eff.second_person} đổi máy mới à?'), không cắt cụt thành mẩu chữ rời. "
        "Giữ đúng ý phủ định, con số và tên riêng.\n"
        f"{pronoun_rule}"
        f"{pronoun_lines}\n"
        "4. Nếu một câu bị ngắt qua nhiều dòng liên tiếp, phải dịch liền mạch ngữ pháp giữa các dòng mà vẫn khớp độ dài từng dòng.\n"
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
    target_language: str = "vi",
) -> list[dict]:
    index_by_id = {s.id: idx for idx, s in enumerate(all_segments)}
    batch_ids = {s.id for s in batch}
    indices = sorted(index_by_id[s.id] for s in batch if s.id in index_by_id)
    if not indices:
        fallback_payload: list[dict] = []
        for idx_b, s in enumerate(batch):
            nxt_s = batch[idx_b + 1] if idx_b + 1 < len(batch) else None
            bgt = _compute_segment_budget(s, nxt_s, target_language)
            fallback_payload.append(
                {
                    "id": s.id,
                    "d": bgt["slot_sec"],
                    "ideal": bgt["ideal"],
                    "max": bgt["max"],
                    "t": s.source_text,
                    "translate": True,
                    **({"note": s.note} if s.note.strip() else {}),
                }
            )
        return fallback_payload

    lo = max(0, indices[0] - 6)
    hi = min(len(all_segments) - 1, indices[-1] + 3)
    payload: list[dict] = []
    for i in range(lo, hi + 1):
        s = all_segments[i]
        nxt_s = all_segments[i + 1] if i + 1 < len(all_segments) else None
        is_target = s.id in batch_ids
        if not is_target and not (s.source_text or "").strip():
            continue
        bgt = _compute_segment_budget(s, nxt_s, target_language)
        item: dict = {
            "d": bgt["slot_sec"],
            "t": s.source_text,
            "translate": is_target,
        }
        if is_target:
            item["id"] = s.id
            item["ideal"] = bgt["ideal"]
            item["max"] = bgt["max"]
        if s.vi_text.strip() and not is_target:
            item["ctx_vi"] = s.vi_text.strip()
        if s.note.strip():
            item["note"] = s.note.strip()
        payload.append(item)
    return payload


_GEMINI_HTTP_CLIENT: Optional[httpx.Client] = None


def _get_gemini_http_client() -> httpx.Client:
    global _GEMINI_HTTP_CLIENT
    if _GEMINI_HTTP_CLIENT is None or _GEMINI_HTTP_CLIENT.is_closed:
        _GEMINI_HTTP_CLIENT = httpx.Client(
            timeout=90.0,
            limits=httpx.Limits(max_connections=12, max_keepalive_connections=8),
        )
    return _GEMINI_HTTP_CLIENT


def _call_gemini_generate(api_key: str, preferred_model: str, contents: str, json_mode: bool = True) -> str:
    pref = (preferred_model or "").strip()
    candidates: list[str] = []
    chain = [pref]
    if "neon" in pref.lower():
        chain.extend(["gemini-4-helium", "gemini-helium"])
    elif "helium" in pref.lower() and pref.lower() != "gemini-helium":
        chain.append("gemini-helium")
    chain.extend(["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-2.5-flash-lite"])
    for m in chain:
        m_clean = (m or "").strip()
        if m_clean and m_clean not in candidates and m_clean != "gemini-2.5-flash":
            candidates.append(m_clean)

    http_client = _get_gemini_http_client()
    last_exc: Optional[Exception] = None
    for idx, model_id in enumerate(candidates):
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent?key={api_key}"
        gen_cfg: dict = {"temperature": 0.25}
        if json_mode and "flash" in model_id.lower():
            gen_cfg["responseMimeType"] = "application/json"
        req_body = {
            "contents": [{"role": "user", "parts": [{"text": contents}]}],
            "generationConfig": gen_cfg,
        }
        max_tries = 4 if "flash" in model_id.lower() else 2
        for attempt in range(max_tries):
            try:
                resp = http_client.post(url, json=req_body)
                if 200 <= resp.status_code < 300:
                    cand = (resp.json().get("candidates") or [{}])[0]
                    parts = (cand.get("content") or {}).get("parts", [])
                    return "".join(p.get("text", "") for p in parts)
                if resp.status_code == 404:
                    last_exc = RuntimeError(f"Gemini 404 on {model_id}")
                    break
                if resp.status_code not in (429, 500, 502, 503, 504):
                    raise RuntimeError(f"Gemini HTTP {resp.status_code}: {resp.text[:180]}")
                last_exc = RuntimeError(f"Gemini HTTP {resp.status_code}")
                if attempt < max_tries - 1:
                    delay = min(25.0, (2.5 * (1.9 ** attempt)) if resp.status_code == 429 else (1.2 * (1.7 ** attempt)))
                    time.sleep(delay)
                elif idx == len(candidates) - 1:
                    raise last_exc
            except Exception as exc:
                last_exc = exc
                msg = str(exc).upper()
                is_404 = "404" in msg or "NOT_FOUND" in msg
                if is_404:
                    break
                if attempt < max_tries - 1:
                    time.sleep(min(15.0, 1.4 * (1.7 ** attempt)))
                elif idx == len(candidates) - 1:
                    raise
    if last_exc:
        raise last_exc
    return ""


def _translate_batch_gemini(
    all_segments: list[Segment],
    batch: list[Segment],
    api_key: str,
    model_name: str,
    eff: EffectivePronouns,
    target_language: str = "vi",
    style_id: str = "auto_smooth",
) -> dict[str, str]:
    payload = _build_llm_payload_with_neighbors(all_segments, batch, target_language=target_language)
    sys_prompt = _build_llm_system_prompt(eff, target_language=target_language, style_id=style_id)
    sys_prompt += _source_guide(_spoken_language(all_segments), target_language)
    user_prompt = (
        f"Ngữ cảnh bổ sung: {eff.context_note or 'Video ngắn Douyin'}\n"
        f"Danh sách câu (chỉ dịch các mục có translate=true):\n"
        f"{json.dumps(payload, ensure_ascii=False)}"
    )
    raw_text = _call_gemini_generate(
        api_key=api_key,
        preferred_model=model_name or "gemini-3.5-flash-lite",
        contents=f"{sys_prompt}\n\n{user_prompt}",
    )
    items = _extract_json_array(raw_text)
    return {str(it["id"]): str(it["vi_text"]).strip() for it in items if "id" in it and "vi_text" in it}


def _translate_batch_openai(
    all_segments: list[Segment],
    batch: list[Segment],
    base_url: str,
    api_key: str,
    model_name: str,
    eff: EffectivePronouns,
    target_language: str = "vi",
    style_id: str = "auto_smooth",
) -> dict[str, str]:
    payload = _build_llm_payload_with_neighbors(all_segments, batch, target_language=target_language)
    sys_prompt = _build_llm_system_prompt(eff, target_language=target_language, style_id=style_id)
    sys_prompt += _source_guide(_spoken_language(all_segments), target_language)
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


_CENSORED_RE = re.compile(
    r"\*{2,}|[^\W\d_]\*|\*[^\W\d_]|[■█●○]{2,}|_{2,}"
    r"|[\[(（【]\s*(?:bíp|beep|bleep|censored|(?:đã |bị )?che|nhạy cảm)\s*[\])）】]"
    r"|(?<!\w)(?:đ\.\s?m|đm|đ[ck]m|v[ck]?l|clgt)(?!\w)"
    r"|không thể dịch|(?:can't|cannot) translate",
    re.IGNORECASE,
)


def _is_censored(out_text: str) -> bool:
    """AI che chữ (***, đ*t, [bíp], đ.m) hoặc từ chối. Chỉ xét câu của AI: lời thoại thật cũng có thể là "tôi không thể dịch".
    Giống isCensored ở bản điện thoại."""
    return bool(_CENSORED_RE.search(out_text or ""))


def _has_untranslated_source(out_text: str, src_text: str, target_language: str) -> bool:
    # AI hay trả "..." cho câu nó đã gộp vào câu bên cạnh: nhận thì câu đó câm mà không ai biết
    if re.search(r"[^\W_]", src_text or "") and not re.search(r"[^\W_]", out_text or ""):
        return True
    tgt = (target_language or "vi").lower()
    if tgt in ("ja", "zh"):
        # Japanese/Chinese outputs naturally contain CJK characters
        return False
    if tgt == "en":
        return _contains_cjk(out_text) and _contains_cjk(src_text)
    return _contains_cjk(out_text) and _contains_cjk(src_text)


def _google_gtx_translate_text(
    text: str,
    client: httpx.Client,
    src_lang: str = "auto",
    target_language: str = "vi",
) -> str:
    tl_map = {"vi": "vi", "zh": "zh-CN", "ja": "ja", "en": "en"}
    tl = tl_map.get((target_language or "vi").lower(), "vi")
    resp = client.post(
        "https://translate.googleapis.com/translate_a/single",
        params={"client": "gtx", "sl": src_lang, "tl": tl, "dt": "t"},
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


def _lookup_exact_utility(clean_src: str, target_language: str) -> Optional[str]:
    if (target_language or "vi").lower() != "vi":
        return None
    clean_src = clean_src.rstrip("。.！!、，, ")
    if clean_src in CJK_EXACT_UTILITY:
        return CJK_EXACT_UTILITY[clean_src]
    if clean_src in JA_EXACT_UTILITY:
        return JA_EXACT_UTILITY[clean_src]
    return None


def _should_group_clauses(cur: Segment, nxt: Segment, target_language: str = "vi") -> bool:
    cur_t = _normalize_source_line(cur.source_text)
    nxt_t = _normalize_source_line(nxt.source_text)
    if not cur_t or not nxt_t:
        return False
    if _lookup_exact_utility(cur_t, target_language) or _lookup_exact_utility(nxt_t, target_language):
        return False
    if (nxt.start - cur.end) > 0.85:
        return False
    if cur_t.endswith(_SENTENCE_END_CHARS):
        return False
    if len(cur_t) > 48:
        return False
    return True


def _translate_single_line_gtx(
    clean_src: str,
    client: httpx.Client,
    src_lang: str,
    eff: EffectivePronouns,
    target_language: str = "vi",
) -> str:
    exact = _lookup_exact_utility(clean_src, target_language)
    if exact:
        return exact

    eff_lang = "zh-CN" if (src_lang == "auto" and _contains_hanzi_only(clean_src)) else src_lang
    use_glossary = (target_language or "vi").lower() == "vi"
    masked, tokens = _mask_glossary_terms(clean_src, eff) if use_glossary else (clean_src, {})

    out = _google_gtx_translate_text(masked, client, eff_lang, target_language=target_language).strip()
    out = _unmask_glossary_terms(out, tokens) if tokens else out

    # Fallback if token leaked or source CJK left untranslated
    if (tokens and re.search(r"KGL\d+K", out, re.IGNORECASE)) or _has_untranslated_source(
        out, clean_src, target_language
    ):
        out = _google_gtx_translate_text(clean_src, client, eff_lang, target_language=target_language).strip()
    return out or clean_src


def _translate_batch_google_free(
    all_segments: list[Segment],
    batch: list[Segment],
    eff: EffectivePronouns,
    source_language: str = "zh",
    target_language: str = "vi",
) -> dict[str, str]:
    """Translate via Google GTX with sentence clause grouping and CJK term preservation."""
    result: dict[str, str] = {}
    non_empty = [s for s in batch if (s.source_text or "").strip()]
    if not non_empty:
        return result

    tgt_lang = (target_language or "vi").lower()
    use_glossary = tgt_lang == "vi"
    source_language = _spoken_language(all_segments, source_language)
    # Báo sai thứ tiếng nguồn thì Google dịch bừa: lô lẫn nhiều thứ tiếng thì để Google tự nhận
    langs = {_line_language(s.source_text, source_language) for s in non_empty}
    mapped_lang = _map_google_lang(langs.pop() if len(langs) == 1 else "auto")
    id_to_full_idx = {s.id: i for i, s in enumerate(all_segments)}

    # Build groups preserving original segment index; include neighbor context for small single re-translates
    is_small_retranslate = len(non_empty) <= 3 and len(all_segments) > len(non_empty)
    groups: list[list[tuple[Segment, bool, str, dict[str, str]]]] = []

    if is_small_retranslate:
        for seg in non_empty:
            clean_src = _normalize_source_line(seg.source_text)
            exact = _lookup_exact_utility(clean_src, tgt_lang)
            if exact:
                result[seg.id] = exact
                continue
            pos = id_to_full_idx.get(seg.id)
            if pos is not None:
                chain_indices = [pos]
                cur_pos = pos
                for _ in range(2):
                    if cur_pos > 0 and _should_group_clauses(all_segments[cur_pos - 1], all_segments[cur_pos], tgt_lang):
                        chain_indices.insert(0, cur_pos - 1)
                        cur_pos -= 1
                    else:
                        break
                cur_pos = pos
                for _ in range(2):
                    if cur_pos + 1 < len(all_segments) and _should_group_clauses(
                        all_segments[cur_pos], all_segments[cur_pos + 1], tgt_lang
                    ):
                        chain_indices.append(cur_pos + 1)
                        cur_pos += 1
                    else:
                        break
                grp: list[tuple[Segment, bool, str, dict[str, str]]] = []
                for idx in chain_indices:
                    s_obj = all_segments[idx]
                    c_txt = _normalize_source_line(s_obj.source_text)
                    masked, toks = _mask_glossary_terms(c_txt, eff) if use_glossary else (c_txt, {})
                    grp.append((s_obj, s_obj.id == seg.id, masked, toks))
                groups.append(grp)
            else:
                masked, toks = _mask_glossary_terms(clean_src, eff) if use_glossary else (clean_src, {})
                groups.append([(seg, True, masked, toks)])
    else:
        i = 0
        while i < len(non_empty):
            cur = non_empty[i]
            cur_clean = _normalize_source_line(cur.source_text)
            exact = _lookup_exact_utility(cur_clean, tgt_lang)
            if exact:
                result[cur.id] = exact
                i += 1
                continue

            chain = [cur]
            while (
                len(chain) < 4
                and i + 1 < len(non_empty)
                and _should_group_clauses(non_empty[i], non_empty[i + 1], tgt_lang)
            ):
                i += 1
                chain.append(non_empty[i])

            grp = []
            for s_obj in chain:
                c_txt = _normalize_source_line(s_obj.source_text)
                masked, toks = _mask_glossary_terms(c_txt, eff) if use_glossary else (c_txt, {})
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
                    raw_out = _google_gtx_translate_text(joined, client, eff_lang, target_language=tgt_lang)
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
                                if val and not (toks and re.search(r"KGL\d+K", val, re.IGNORECASE)):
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
                if not val or _has_untranslated_source(val, clean_src, tgt_lang):
                    try:
                        time.sleep(0.12)
                        val = _translate_single_line_gtx(
                            clean_src, client, mapped_lang, eff, target_language=tgt_lang
                        )
                    except Exception:
                        try:
                            gt_tgt = "zh-CN" if tgt_lang == "zh" else tgt_lang
                            gt = GoogleTranslator(source=mapped_lang, target=gt_tgt)
                            val = (gt.translate(clean_src) or "").strip()
                        except Exception:
                            # Google không phản hồi: trả phần đã dịch, nguồn kế tiếp lo các câu còn thiếu
                            return result
                if val:
                    result[s_obj.id] = val

    return result


def _translate_batch_mymemory(batch: list[Segment], source_language: str, target_language: str) -> dict[str, str]:
    """Nguồn cuối, không cần khóa. shortcut: MyMemory giới hạn khoảng 5000 ký tự/ngày, đổi nguồn khác nếu hay chạm trần."""
    codes = {"vi": "vi-VN", "zh": "zh-CN", "ja": "ja-JP", "en": "en-US", "ko": "ko-KR"}
    result: dict[str, str] = {}
    for seg in batch:
        src = _normalize_source_line(seg.source_text)
        lang = _line_language(src, source_language)
        if lang not in codes or lang == target_language:
            continue
        try:
            val = MyMemoryTranslator(source=codes[lang], target=codes[target_language]).translate(src) or ""
        except Exception:
            break
        if "MYMEMORY WARNING" in val.upper():
            break
        if val.strip() and not _has_untranslated_source(val, src, target_language):
            result[seg.id] = _clean_html_fragment(val)
    return result


def _condense_overbudget_llm(
    over_items: list[dict],
    provider: str,
    settings: dict,
    eff: EffectivePronouns,
    target_language: str = "vi",
) -> dict[str, str]:
    """Micro-pass cô đọng riêng các câu dịch còn dài hơn khung phát âm thực tế (chỉ gọi khi vượt ngân sách nhịp)."""
    if not over_items:
        return {}
    tgt = (target_language or "vi").lower()
    lang_name = {"vi": "Vietnamese", "en": "English", "ja": "Japanese", "zh": "Simplified Chinese"}.get(tgt, "Vietnamese")
    pronoun_rule = ""
    if tgt == "vi":
        pronoun_rule = (
            f"Giữ nguyên xưng hô: ngôi 1 '{eff.first_person}', ngôi 2 '{eff.second_person}', "
            f"ngôi 3 '{eff.third_male}/{eff.third_female}'. "
        )

    prompt = (
        f"You are a film dubbing timing editor for {lang_name}.\n"
        "Each item below is too long for the actor's actual speaking slot (duration_sec): "
        "it has current_units words/characters, cut at least current_units - max_units of them.\n"
        "Rewrite 'current_text' so it fits <= max_units (words for VI/EN, characters for JA/ZH) while keeping 100% of the core meaning, natural spoken tone, and emotional punch. "
        "Keep crude or intimate words as strong as they are, written in full.\n"
        f"{pronoun_rule}"
        "Return ONLY a valid JSON array: [{\"id\": \"...\", \"vi_text\": \"...\"}].\n\n"
        f"Items:\n{json.dumps(over_items, ensure_ascii=False)}"
    )

    if provider == "gemini":
        raw_text = _call_gemini_generate(
            api_key=(settings.get("gemini_api_key") or "").strip(),
            preferred_model=settings.get("gemini_model") or "gemini-3.5-flash-lite",
            contents=prompt,
        )
        arr = _extract_json_array(raw_text)
        return {str(it["id"]): str(it["vi_text"]).strip() for it in arr if "id" in it and "vi_text" in it}

    if provider == "openai":
        base_url = (settings.get("openai_base_url") or "https://api.openai.com/v1").rstrip("/")
        api_key = (settings.get("openai_api_key") or "").strip()
        body = {
            "model": settings.get("openai_model") or "gpt-4o-mini",
            "temperature": 0.2,
            "messages": [{"role": "user", "content": prompt}],
        }
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
        with httpx.Client(timeout=45.0) as client:
            r = client.post(f"{base_url}/chat/completions", json=body, headers=headers)
            r.raise_for_status()
            data = r.json()
        arr = _extract_json_array(data["choices"][0]["message"]["content"])
        return {str(it["id"]): str(it["vi_text"]).strip() for it in arr if "id" in it and "vi_text" in it}

    return {}


def translate_segments(
    segments: list[Segment],
    segment_ids: Optional[list[str]] = None,
    context_note: str = "",
    translation_config: Optional[TranslationConfig] = None,
    source_language: str = "zh",
    target_language: str = "vi",
    title: str = "",
    log: Optional[Callable[[str], None]] = None,
    failed: Optional[list[int]] = None,
) -> list[Segment]:
    """`failed` (nếu có) nhận số thứ tự các câu không nguồn nào dịch được; các câu đó giữ nguyên lời cũ."""
    if not segments:
        return segments

    tgt_lang = (target_language or "vi").lower()
    if tgt_lang not in ("vi", "zh", "ja", "en"):
        tgt_lang = "vi"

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

    # Chuỗi dự phòng: nguồn chính -> LLM còn lại -> Google -> MyMemory.
    # api.openai.com tính tiền nên không bao giờ tự chuyển sang; endpoint tương thích khác (vd FreeLLMAPI) thì được.
    openai_url = settings.get("openai_base_url") or "https://api.openai.com/v1"
    providers = [use_provider]
    if use_provider == "openai" and gemini_key:
        providers.append("gemini")
    elif use_provider == "gemini" and openai_key and "api.openai.com" not in openai_url:
        providers.append("openai")
    providers += [p for p in ("google_free", "mymemory") if p not in providers]

    cfg = translation_config or TranslationConfig()
    eff = resolve_effective_pronouns(cfg, title=title, segments=segments, extra_context=context_note)

    target_set = set(segment_ids) if segment_ids else None
    to_translate = [
        s for s in segments if (target_set is None or s.id in target_set) and (s.source_text or "").strip()
    ]
    if not to_translate:
        return segments

    if log:
        if tgt_lang == "vi":
            log(
                f"Đang dịch {len(to_translate)} câu sang VI ({use_provider}) · Xưng hô: "
                f"{eff.first_person} / {eff.second_person} / {eff.third_male} / {eff.person_noun}..."
            )
        else:
            log(f"Đang dịch {len(to_translate)} câu sang {tgt_lang.upper()} ({use_provider})...")

    translated_map: dict[str, str] = {}
    machine_ids: set[str] = set()  # câu do máy dịch thường làm, cần làm mượt thêm
    batch_size = 50 if use_provider in ("gemini", "openai") else 25
    batches: list[tuple[int, list[Segment]]] = [
        (i // batch_size + 1, to_translate[i : i + batch_size])
        for i in range(0, len(to_translate), batch_size)
    ]

    def _call_provider(provider: str, batch: list[Segment], alone: bool = False) -> dict[str, str]:
        style_id = cfg.style or "auto_smooth"
        around = batch if alone else segments
        if provider == "gemini":
            return _translate_batch_gemini(
                around,
                batch,
                gemini_key,
                settings.get("gemini_model") or "gemini-3.5-flash-lite",
                eff,
                target_language=tgt_lang,
                style_id=style_id,
            )
        if provider == "openai":
            return _translate_batch_openai(
                around,
                batch,
                openai_url,
                openai_key,
                settings.get("openai_model") or "gpt-4o-mini",
                eff,
                target_language=tgt_lang,
                style_id=style_id,
            )
        if provider == "mymemory":
            return _translate_batch_mymemory(batch, _spoken_language(segments, source_language), tgt_lang)
        g_kwargs = {"source_language": source_language}
        if tgt_lang != "vi":
            g_kwargs["target_language"] = tgt_lang
        return _translate_batch_google_free(segments, batch, eff, **g_kwargs)

    working: set[str] = set()

    def _process_one_batch(batch_num: int, batch: list[Segment]) -> tuple[int, dict[str, str], set[str]]:
        local_map: dict[str, str] = {}
        local_machine: set[str] = set()
        missing = batch
        # AI bỏ sót hoặc dịch dở thì hỏi lại chính nó theo nhóm nhỏ dần, rồi mới tới nguồn kế tiếp. Một câu nhạy cảm bị chặn
        # làm hỏng cả nhóm, kể cả khi chỉ nằm trong ngữ cảnh, nên lúc đó hỏi không kèm câu xung quanh.
        steps: list[tuple[str, int, int]] = []
        for p in providers:
            sizes = [len(batch)]
            if p in ("gemini", "openai"):
                sizes += [15] + [n for n in (4, 1) if n < len(batch)]
            steps += [(p, turn, n) for turn, n in enumerate(sizes)]
        given_up: set[str] = set()
        stuck = False
        for step, (provider, turn, size) in enumerate(steps):
            if provider in given_up or (size == 1 and len(batch) > 1 and len(missing) > 16):
                continue
            res = {}
            try:
                for i in range(0, len(missing), size):
                    try:
                        res.update(_call_provider(provider, missing[i : i + size], turn > 0 and (stuck or turn >= 2)))
                    except ValueError:
                        pass  # câu trả lời rỗng hoặc hỏng: chia nhỏ hỏi lại
            except Exception as exc:
                given_up.add(provider)
                if log:
                    # Lỗi httpx có thể chứa URL kèm khóa API
                    reason = re.sub(r"key=[^&\s'\"]+", "key=***", str(exc))
                    log(f"Lô {batch_num}: {provider} lỗi ({reason}).")
            got = {
                s.id: res[s.id]
                for s in missing
                if (res.get(s.id) or "").strip()
                and not _has_untranslated_source(res[s.id], s.source_text, tgt_lang)
                and not (provider in ("gemini", "openai") and _is_censored(res[s.id]))
            }
            stuck = not got
            if stuck and turn >= 2:
                given_up.add(provider)
            local_map.update(got)
            if got:
                working.add(provider)
            if got and provider in ("google_free", "mymemory"):
                local_machine.update(got)
            missing = [s for s in missing if s.id not in got]
            if not missing:
                break
            if log and step + 1 < len(steps):
                log(f"Lô {batch_num}: {provider} thiếu {len(missing)}/{len(batch)} câu -> thử nguồn kế tiếp.")
        if log:
            log(f"Đã dịch xong lô {batch_num}/{len(batches)} ({len(local_map)}/{len(batch)} câu).")
        return batch_num, local_map, local_machine

    if len(batches) <= 1:
        for b_num, b_segs in batches:
            _, b_map, b_machine = _process_one_batch(b_num, b_segs)
            translated_map.update(b_map)
            machine_ids |= b_machine
    else:
        max_workers = min(4 if use_provider in ("gemini", "openai") else 3, len(batches))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = [pool.submit(_process_one_batch, b_num, b_segs) for b_num, b_segs in batches]
            for fut in as_completed(futures):
                _, b_map, b_machine = fut.result()
                translated_map.update(b_map)
                machine_ids |= b_machine

    if not translated_map:
        raise RuntimeError("Mọi nguồn dịch đều lỗi. Kiểm tra mạng và khóa API rồi thử lại.")
    untranslated = [s.index for s in to_translate if s.id not in translated_map]
    if failed is not None:
        failed.extend(untranslated)
    if untranslated and log:
        log(f"CẢNH BÁO: {len(untranslated)} câu chưa dịch được: {', '.join(f'#{i}' for i in untranslated)}.")

    updated: list[Segment] = []
    for seg in segments:
        copy = seg.model_copy()
        if seg.id in translated_map and translated_map[seg.id]:
            copy.vi_text = translated_map[seg.id]
        updated.append(copy)

    # Always polish fluency + enforce consistent natural register for VI, JA, and EN
    translated_ids = {s.id for s in to_translate}
    if tgt_lang == "vi":
        has_explicit_pronoun = bool(
            (cfg.style and cfg.style != "auto_smooth")
            or cfg.first_person.strip()
            or cfg.second_person.strip()
            or cfg.third_male.strip()
            or cfg.person_noun.strip()
        )
        for ids, fluency in ((machine_ids, True), (translated_ids - machine_ids, False)):
            if ids and (fluency or has_explicit_pronoun):
                updated, _ = polish_segment_list(
                    updated,
                    cfg=cfg,
                    title=title,
                    target_ids=ids,
                    extra_context=context_note,
                    apply_fluency=fluency,
                )
    elif tgt_lang in ("zh", "ja", "en"):
        polish_ids = translated_ids if cfg.style and cfg.style != "auto_smooth" else machine_ids
        if polish_ids:
            updated, _ = polish_ja_en_segments(
                updated,
                target_language=tgt_lang,
                cfg=cfg,
                title=title,
                target_ids=polish_ids,
            )

    # Rhythm-Sync Tightening: rút gọn tự nhiên các cụm từ thừa khi câu dịch dài hơn khung phát âm thực tế
    over_llm_candidates: list[dict] = []
    for idx_u, seg_u in enumerate(updated):
        if seg_u.id not in translated_ids or not (seg_u.vi_text or "").strip():
            continue
        nxt_u = updated[idx_u + 1] if idx_u + 1 < len(updated) else None
        bgt = _compute_segment_budget(seg_u, nxt_u, tgt_lang)
        seg_u.vi_text = _tighten_text_for_budget(seg_u.vi_text, bgt["max"], tgt_lang)
        cur_units = _count_target_units(seg_u.vi_text, tgt_lang)
        if (
            use_provider in ("gemini", "openai")
            and cur_units > bgt["max"]
        ):
            over_llm_candidates.append(
                {
                    "id": seg_u.id,
                    "duration_sec": bgt["slot_sec"],
                    "max_units": bgt["max"],
                    "source_text": seg_u.source_text,
                    "current_text": seg_u.vi_text,
                    "current_units": cur_units,
                }
            )

    # LLM vừa lỗi cả lượt thì không gọi nó thêm. Vòng 2 chỉ cho câu vẫn còn dài hơn khung.
    for _ in range(2):
        if not over_llm_candidates or use_provider not in working:
            break
        if log:
            log(f"Đang cô đọng nhịp thoại song song cho {len(over_llm_candidates)} câu dài...")
        condensed_map: dict[str, str] = {}
        over_chunks = [over_llm_candidates[j : j + 30] for j in range(0, len(over_llm_candidates), 30)]
        with ThreadPoolExecutor(max_workers=min(3, len(over_chunks))) as c_pool:
            futs = [
                c_pool.submit(
                    _condense_overbudget_llm,
                    sub_over,
                    use_provider,
                    settings,
                    eff,
                    tgt_lang,
                )
                for sub_over in over_chunks
            ]
            for f in as_completed(futs):
                try:
                    condensed_map.update(f.result())
                except Exception:
                    pass
        if not condensed_map:
            break
        by_id = {seg_u.id: seg_u for seg_u in updated}
        still_over: list[dict] = []
        for item in over_llm_candidates:
            seg_u = by_id[item["id"]]
            cand = (condensed_map.get(seg_u.id) or "").strip()
            cand_units = _count_target_units(cand, tgt_lang)
            if (
                cand_units
                and not _has_untranslated_source(cand, seg_u.source_text, tgt_lang)
                and not _is_censored(cand)
                and cand_units < item["current_units"]
            ):
                seg_u.vi_text = cand
                item = {**item, "current_text": cand, "current_units": cand_units}
            if item["current_units"] > item["max_units"]:
                still_over.append(item)
        over_llm_candidates = still_over

    # Auto-split any oversized translated paragraph into crisp 1-2 line screen-safe subtitle cards!
    if target_set is None:
        updated = split_oversized_translated_segments(updated, target_language=tgt_lang, log=log)

    return updated


def _split_source_into_k(src_text: str, k: int) -> list[str]:
    clean = (src_text or "").strip()
    if not clean or k <= 1:
        return [clean]
    is_cjk = bool(re.search(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", clean))
    pieces = [m.group(0).strip() for m in re.finditer(r"[^。！？；，、.!?;:—–]+[。！？；，、.!?;:—–]*", clean) if m.group(0).strip()]
    if len(pieces) == k:
        return pieces
    if is_cjk:
        spots = [
            pos
            for pos, _ in ja_breaks(clean)
            if re.search(r"[\u3040-\u30ff]", clean) or re.search(r"[。！？；，、!?;,]$", clean[:pos])
        ]
        if len(spots) >= k - 1:
            cuts = [0]
            for i in range(1, k):
                free = [p for at, p in enumerate(spots) if p > cuts[-1] and len(spots) - at >= k - i]
                cuts.append(min(free, key=lambda p: abs(p - i * len(clean) / k)))
            return [clean[c : (cuts + [len(clean)])[i + 1]].strip() for i, c in enumerate(cuts)]
        n = len(clean)
        return [clean[round(i * n / k) : max(round(i * n / k) + 1, round((i + 1) * n / k))].strip() for i in range(k)]
    words = clean.split()
    n = len(words)
    return [" ".join(words[round(i * n / k) : max(round(i * n / k) + 1, round((i + 1) * n / k))]).strip() for i in range(k)]


def split_oversized_translated_segments(
    segments: list[Segment],
    target_language: str = "vi",
    log: Optional[Callable[[str], None]] = None,
) -> list[Segment]:
    """Tự động ngắt các câu đã dịch quá dài (> 15 từ VI/EN hoặc > 24 chữ ZH/JA) thành các thẻ 1-2 dòng gọn trên màn hình."""
    if not segments:
        return segments
    import uuid

    tgt = (target_language or "vi").lower()
    is_cjk = tgt in ("zh", "ja")
    target_u = 16 if is_cjk else 11
    hard_max_u = 24 if is_cjk else 15

    out: list[Segment] = []
    split_count = 0
    for seg in segments:
        vi = (seg.vi_text or "").strip()
        dur = max(0.20, seg.end - seg.start)
        units = _count_target_units(vi, tgt)
        char_triggered = (not is_cjk) and len(vi) > 78
        max_parts = max(1, int((dur + 0.02) // 0.55))

        if not vi or (units <= hard_max_u and not char_triggered) or max_parts <= 1:
            out.append(seg)
            continue

        clauses = split_text_screen_safe(vi, target_u=target_u, hard_max_u=hard_max_u, is_cjk=is_cjk)
        while len(clauses) > max_parts and len(clauses) > 1:
            best_i = min(range(len(clauses) - 1), key=lambda i: len(clauses[i]) + len(clauses[i + 1]))
            sep = "" if is_cjk else " "
            clauses[best_i : best_i + 2] = [f"{clauses[best_i]}{sep}{clauses[best_i + 1]}".strip()]
        if len(clauses) <= 1:
            out.append(seg)
            continue

        split_count += 1
        src_parts = _split_source_into_k(seg.source_text, len(clauses))
        weights = [
            max(2, _count_target_units(c, tgt)) + (1.1 if re.search(r"[。！？.!?]$", c) else 0.3)
            for c in clauses
        ]
        tot_w = sum(weights)
        usable_dur = max(0.25 * len(clauses), dur - 0.02 * (len(clauses) - 1))
        cur_s = seg.start

        for idx_c, clause in enumerate(clauses):
            is_last = idx_c == len(clauses) - 1
            part_dur = usable_dur * (weights[idx_c] / tot_w)
            seg_e = seg.end if is_last else min(seg.end - 0.18 * (len(clauses) - 1 - idx_c), cur_s + part_dur)
            cp = seg.model_copy()
            cp.id = seg.id if idx_c == 0 else uuid.uuid4().hex[:8]
            cp.start = round(cur_s, 3)
            cp.end = round(max(cur_s + 0.22, seg_e), 3)
            cp.source_text = src_parts[idx_c] if idx_c < len(src_parts) and src_parts[idx_c] else seg.source_text
            cp.vi_text = clause
            cp.tts_file = None
            cp.tts_duration = 0.0
            cp.applied_tempo = 1.0
            cp.overflow = False
            out.append(cp)
            cur_s = round(seg_e + 0.02, 3)

    if split_count and log:
        log(f"Đã tự động ngắt {split_count} câu dài thành các thẻ phụ đề 1–2 dòng gọn đẹp trên màn hình.")
    for idx_f, s_f in enumerate(out, start=1):
        s_f.index = idx_f
    return out
