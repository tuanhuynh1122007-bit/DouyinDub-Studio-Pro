from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Optional

from models.schemas import Segment, TranslationConfig

TRANSLATION_STYLE_PRESETS: dict[str, dict[str, str]] = {
    "auto_smooth": {
        "label": "Tự nhiên theo ngữ cảnh",
        "first_person": "",
        "first_plural": "",
        "second_person": "",
        "second_plural": "",
        "third_male": "",
        "third_female": "",
        "person_noun": "",
    },
    "xuanhuan": {
        "label": "Cổ trang / Tiên hiệp (Ta · Ngươi · Hắn · Kẻ)",
        "first_person": "ta",
        "first_plural": "chúng ta",
        "second_person": "ngươi",
        "second_plural": "các ngươi",
        "third_male": "hắn",
        "third_female": "nàng",
        "person_noun": "kẻ",
    },
    "modern_natural": {
        "label": "Đời thường / Review (Tôi · Bạn · Anh ta)",
        "first_person": "tôi",
        "first_plural": "chúng tôi",
        "second_person": "bạn",
        "second_plural": "các bạn",
        "third_male": "anh ta",
        "third_female": "cô ấy",
        "person_noun": "người",
    },
    "friends": {
        "label": "Bạn bè (Tôi · Cậu · Anh ta)",
        "first_person": "tôi",
        "first_plural": "chúng ta",
        "second_person": "cậu",
        "second_plural": "các cậu",
        "third_male": "anh ta",
        "third_female": "cô ấy",
        "person_noun": "người",
    },
    "dramatic": {
        "label": "Kịch tính / Thuyết minh (Tôi · Ngươi · Hắn · Kẻ)",
        "first_person": "tôi",
        "first_plural": "chúng ta",
        "second_person": "ngươi",
        "second_plural": "các ngươi",
        "third_male": "hắn",
        "third_female": "cô ta",
        "person_noun": "kẻ",
    },
    "action_gritty": {
        "label": "Giang hồ / Đấu khẩu (Tao · Mày · Hắn · Tên)",
        "first_person": "tao",
        "first_plural": "bọn tao",
        "second_person": "mày",
        "second_plural": "bọn mày",
        "third_male": "hắn",
        "third_female": "ả",
        "person_noun": "tên",
    },
    "custom": {
        "label": "Tùy chỉnh xưng hô",
        "first_person": "ta",
        "first_plural": "chúng ta",
        "second_person": "ngươi",
        "second_plural": "các ngươi",
        "third_male": "hắn",
        "third_female": "cô ta",
        "person_noun": "kẻ",
    },
}

# Phải là từ trọn nghĩa: chữ lẻ như 技, 術, 宗, 殿 có trong 技術, 手術, 宗教 nên video đời thường nào cũng dính.
# Cùng danh sách với FANTASY_CUES trong frontend/src/mobile/mobileTranslator.js
_FANTASY_CJK_CUES = (
    "悟空", "哪吒", "杨戬", "二郎神", "山海经", "封神", "西游", "天庭", "大圣", "太上老君", "修仙", "修炼",
    "修真", "仙尊", "仙人", "仙子", "神仙", "魔尊", "魔族", "魔染", "妖市", "妖怪", "妖孽", "妖兽",
    "异兽", "灵气", "灵石", "灵果", "灵贝", "神力", "真火", "丹药", "法宝", "渡劫", "宗门", "剑宗",
    "老祖", "道友", "道长", "施主", "本尊", "本座", "本王", "老夫", "贫道", "贫僧", "尔等", "蝼蚁",
    "阁下", "在下", "师兄", "师姐", "师弟", "师妹", "师尊", "徒儿", "陛下", "朕", "爱卿", "娘娘",
    "江湖", "武林", "貴様", "拙者", "ござる", "魔王", "魔法", "勇者", "魔物", "妖精", "忍者", "奥義",
    "武士", "殿下",
)

_FANTASY_VI_CUES = (
    "tiên hiệp", "kiếm hiệp", "cổ trang", "tu tiên", "tôn ngộ không", "na tra",
    "dương tiễn", "yêu thú", "ma khí", "thần lực", "yêu thị", "huyền huyễn",
    "bổn tọa", "các hạ", "tại hạ", "bệ hạ", "sư huynh", "sư phụ",
)

# Short standalone CJK utterances that MT engines frequently butcher
CJK_EXACT_UTILITY: dict[str, str] = {
    "嘿嘿": "Hắc hắc",
    "呵呵": "Hề hề",
    "哈哈": "Ha ha",
    "哈哈哈": "Ha ha ha",
    "哈哈哈哈": "Ha ha ha",
    "嗯": "Ừm",
    "嗯嗯": "Ừm ừm",
    "啊": "Á",
    "额": "Ờ...",
    "呃": "Ờ...",
    "无妨": "Không sao",
    "放肆": "Càn rỡ!",
    "找死": "Muốn chết à!",
    "少废话": "Bớt nói nhảm!",
    "岂有此理": "Thật quá đáng!",
    "出发呗": "Xuất phát thôi",
    "那还等啥": "Còn chờ gì nữa!",
    "好胆识": "Quả là gan dạ!",
    "果然好胆识": "Quả nhiên gan dạ!",
    "阁下": "Các hạ",
    "在下": "Tại hạ",
    "道友": "Đạo hữu",
    "师父": "Sư phụ",
    "师兄": "Sư huynh",
    "师弟": "Sư đệ",
    "二哥": "Nhị ca",
    "大哥": "Đại ca",
    "大师兄": "Đại sư huynh",
    "前辈": "Tiền bối",
    "晚辈": "Vãn bối",
    "好了": "Được rồi",
}

# General CJK terms common across Chinese videos (safe in all styles)
CJK_COMMON_GLOSSARY: list[tuple[str, str]] = [
    ("三味真火", "Tam Muội Chân Hỏa"),
    ("三昧真火", "Tam Muội Chân Hỏa"),
    ("大师兄", "Đại sư huynh"),
    ("二哥", "Nhị ca"),
    ("师兄", "sư huynh"),
    ("师姐", "sư tỷ"),
    ("师弟", "sư đệ"),
    ("师妹", "sư muội"),
    ("师父", "sư phụ"),
    ("阁下", "các hạ"),
    ("在下", "tại hạ"),
    ("道友", "đạo hữu"),
    ("本座", "bổn tọa"),
    ("本尊", "bổn tôn"),
    ("贫道", "bần đạo"),
    ("贫僧", "bần tăng"),
    ("施主", "thí chủ"),
    ("老祖", "lão tổ"),
    ("前辈", "tiền bối"),
    ("晚辈", "vãn bối"),
    ("法宝", "pháp bảo"),
    ("丹药", "đan dược"),
    ("灵气", "linh khí"),
    ("灵果", "linh quả"),
    ("灵贝", "linh bối"),
    ("宗门", "tông môn"),
    ("修炼", "tu luyện"),
    ("蝼蚁", "sâu kiến"),
    ("妖孽", "yêu nghiệt"),
    ("无妨", "không sao"),
    ("你算哪根葱", "ngươi tưởng mình là ai"),
    ("你算老几", "ngươi là cái thá gì"),
    ("你算哪", "ngươi tưởng mình là ai"),
]

# Fantasy / ancient Chinese terms (activated when genre is fantasy/xuanhuan/dramatic)
CJK_FANTASY_GLOSSARY: list[tuple[str, str]] = [
    ("照山楼", "Chiếu Sơn Lâu"),
    ("山海规则", "quy tắc Sơn Hải"),
    ("山海", "Sơn Hải"),
    ("魔染源头", "nguồn gốc ma nhiễm"),
    ("魔染", "ma nhiễm"),
    ("妖市", "chợ yêu"),
    ("异兽", "dị thú"),
    ("神力", "thần lực"),
    ("机缘", "cơ duyên"),
    ("掠阵", "trợ trận"),
    ("山纹钢", "Sơn Văn Cương"),
]


@dataclass
class EffectivePronouns:
    style_resolved: str
    is_fantasy: bool
    first_person: str
    first_plural: str
    second_person: str
    second_plural: str
    third_male: str
    third_female: str
    person_noun: str
    context_note: str


def _nfc(text: str) -> str:
    return unicodedata.normalize("NFC", text or "")


def detect_fantasy_context(title: str, context_note: str, segments: list[Segment]) -> bool:
    """Detect whether the video belongs to ancient/martial/xianxia/mythology genre."""
    blob = " ".join(
        [title or "", context_note or ""]
        + [(s.source_text or "") for s in segments[:60]]
        + [(s.note or "") for s in segments[:60]]
        + [(s.vi_text or "") for s in segments[:60]]
    )
    low = blob.lower()
    if len({k for k in _FANTASY_CJK_CUES if k in blob}) >= 2:
        return True
    if any(k in low for k in _FANTASY_VI_CUES):
        return True
    # Heuristic: if existing Vietnamese lines already lean heavily toward ta/ngươi/hắn
    if len(re.findall(r"\b(?:ta|ngươi|các ngươi|bổn tọa|huynh|đệ)\b", low)) >= 3:
        return True
    return False


def _derive_first_plural(fp: str, base_style: str) -> str:
    low = (fp or "").strip().lower()
    if low == "tao":
        return "bọn tao"
    if low == "ta":
        return "chúng ta"
    if low == "mình":
        return "chúng mình"
    if low == "tôi":
        return "chúng tôi" if base_style == "modern_natural" else "chúng ta"
    return "chúng ta"


def _derive_second_plural(sp: str) -> str:
    low = (sp or "").strip().lower()
    if low == "mày":
        return "bọn mày"
    if low == "ngươi":
        return "các ngươi"
    if low == "cậu":
        return "các cậu"
    if low == "bạn":
        return "các bạn"
    if low == "ngài":
        return "các vị"
    return f"các {low}" if low and not low.startswith(("các ", "bọn ")) else low or "các bạn"


def resolve_effective_pronouns(
    cfg: Optional[TranslationConfig],
    title: str = "",
    segments: Optional[list[Segment]] = None,
    extra_context: str = "",
) -> EffectivePronouns:
    cfg = cfg or TranslationConfig()
    segs = segments or []
    merged_ctx = extra_context or cfg.context_note or title or ""
    is_fantasy = detect_fantasy_context(title, merged_ctx, segs)

    raw_style = (cfg.style or "auto_smooth").strip()
    user_hints = f"{cfg.first_person} {cfg.second_person} {cfg.person_noun}".lower()
    has_fantasy_hint = bool(
        re.search(r"(?<![-\w])(?:ta|ngươi|kẻ|bổn(?:\s+\w+)?|trẫm|tại\s+hạ|các\s+hạ)(?![-\w])", user_hints)
    )
    if raw_style == "auto_smooth":
        if has_fantasy_hint or is_fantasy:
            base_style = "xuanhuan"
        else:
            base_style = "modern_natural"
    elif raw_style == "custom":
        base_style = "xuanhuan" if (has_fantasy_hint or is_fantasy) else "modern_natural"
    elif raw_style in TRANSLATION_STYLE_PRESETS:
        base_style = raw_style
    else:
        base_style = "modern_natural"

    preset = TRANSLATION_STYLE_PRESETS[base_style]
    fp = (cfg.first_person or "").strip() or preset["first_person"]
    sp = (cfg.second_person or "").strip() or preset["second_person"]
    fpl = (cfg.first_plural or "").strip() or (
        _derive_first_plural(fp, base_style) if cfg.first_person.strip() else preset["first_plural"]
    )
    spl = (cfg.second_plural or "").strip() or (
        _derive_second_plural(sp) if cfg.second_person.strip() else preset["second_plural"]
    )
    tm = (cfg.third_male or "").strip() or preset["third_male"]
    tf = (cfg.third_female or "").strip() or preset["third_female"]
    pn = (cfg.person_noun or "").strip() or preset["person_noun"]

    return EffectivePronouns(
        style_resolved=base_style,
        is_fantasy=is_fantasy or base_style in ("xuanhuan", "dramatic"),
        first_person=fp,
        first_plural=fpl,
        second_person=sp,
        second_plural=spl,
        third_male=tm,
        third_female=tf,
        person_noun=pn,
        context_note=merged_ctx,
    )


def _match_case(repl: str, sample: str) -> str:
    if not repl:
        return repl
    alpha = [ch for ch in sample if ch.isalpha()]
    if len(alpha) >= 2 and all(ch.isupper() for ch in alpha):
        return repl.upper()
    if sample and sample[0].isupper():
        return repl[0].upper() + repl[1:]
    return repl


def _infer_line_overrides(source_text: str, eff: EffectivePronouns) -> tuple[str, str, str]:
    """Use CJK plural markers so Google EN->VI plural collapses get corrected per line."""
    src = (source_text or "").strip()
    fp_singular = eff.first_person
    sp_singular = eff.second_person
    tm_singular = eff.third_male

    if src:
        if any(tok in src for tok in ("你们", "尔等", "诸位", "各位")) and not re.search(r"你(?!们)", src):
            sp_singular = eff.second_plural
        if any(tok in src for tok in ("我们", "咱们")) and not re.search(r"我(?!们)", src):
            fp_singular = eff.first_plural
    return fp_singular, sp_singular, tm_singular


# Protected Vietnamese collocations (never rewrite inside these phrases)
_PROTECTED_PATTERN = (
    r"\b(?:"
    r"bạn\s+(?:bè|thân|học|đời|đồng\s+hành|cũ|mới|tốt|gái|trai|hữu|hàng|đọc|nhậu|vàng|chí\s+cốt|tri\s+kỷ)"
    r"|(?:tình|kết|làm|bầu|đôi|người|những\s+người|một\s+người|thằng|con|đứa|nhỏ|nhóm|hội|đám)\s+bạn"
    r"|bạn\s+của\s+(?:tôi|ta|tao|mình|cậu|anh|em|chị|hắn|nàng|nó|họ|ông|bà)"
    r"|(?:vua|bề|làm)\s+tôi"
    r"|tôi\s+(?:luyện|tớ|đòi|đánh|vôi|thép|tinh)"
    r"|người\s+ta"
    r"|(?:đất\s+nước|nước|quê|dân\s+tộc|ông\s+cha)\s+ta"
    r"|ta\s+thán"
    r"|tao\s+nhã"
    r"|(?:cái|đặt|gọi|ghi|biết|nhớ|quên|hỏi|xưng|mang|có)\s+tên\s+(?:này|kia|đó|ấy|nào)"
    r"|tên\s+(?:này|kia|đó|ấy|nào)\s+(?:là\s+gì|nghe|rất|khá|của|có\s+nghĩa)"
    r"|cậu\s+(?:bé|nhóc|trai|con|út|mợ|hai|ba|tư|năm|sáu|bảy|tám|chín|mười|ấm|chiêu|cả)"
    r"|(?:ông|bà|thằng|con|mấy|nhiều)\s+cậu"
    r"|(?:chân|lông|cau|nhíu|châu|nhăn|mặt|mở)\s+mày"
    r"|mày\s+(?:râu|mặt|mò|ngài)"
    r"|(?:thằng|con|đứa|cậu|em|bé|mấy|lũ|chú|cô|một)\s+nhóc"
    r"|nhóc\s+(?:con|này|kia|đó|ấy|tì)"
    r"|nàng\s+(?:tiên|công\s+chúa|thơ)"
    r"|gã\s+(?:khổng\s+lồ|hề|ăn\s+xin|mù)"
    r"|(?:dòng|cả|tên|một|ba|mấy)\s+họ"
    r"|họ\s+(?:hàng|tên|tộc|nội|ngoại|nhà)"
    r"|những\s+người\s+(?:thân|dân|làng|hâm\s+mộ|xem|nghe|mua|bán|trong\s+gia\s+đình)"
    r")\b"
)

_PLURAL_1P = r"(?<![-\w])(?:chúng\s+tôi|chúng\s+mình|bọn\s+tôi|bọn\s+mình|tụi\s+tôi|tụi\s+mình|chúng\s+ta|bọn\s+ta|tụi\s+ta|bọn\s+tao|chúng\s+tao)(?![-\w])"
_PLURAL_2P = r"(?<![-\w])(?:các\s+bạn|các\s+cậu|các\s+ngươi|bọn\s+ngươi|lũ\s+ngươi|các\s+người|bọn\s+mày|chúng\s+mày|tụi\s+mày|lũ\s+mày|tụi\s+bay)(?![-\w])"
_PLURAL_3P = r"(?<![-\w])(?:bọn\s+họ|lũ\s+họ|bọn\s+hắn|bọn\s+nó)(?![-\w])"
_HỌ_SUBJ_3P = (
    r"(?<![-\w])họ(?=\s+(?:đang|đã|sẽ|vừa|muốn|nói|bảo|hỏi|kêu|làm|biết|thấy|đều|cũng|chẳng|không|dám|có\s+lẽ|tưởng|đến|đi|chạy|tới))(?![-\w])"
)
_3M_MULTI = r"(?<![-\w])(?:anh\s+ấy|anh\s+ta|cậu\s+ấy|cậu\s+ta|ông\s+ấy|ông\s+ta|hắn\s+ta|gã\s+ta|gã\s+đó|gã\s+kia|gã\s+này|y\s+ta|tên\s+đó|tên\s+kia)(?![-\w])"
_3M_SINGLE = r"(?<![-\w])(?:hắn|gã(?=\s+(?:nói|cười|hét|nhìn|đến|đi|muốn|biết|không|đã|đang|sẽ|cũng|lại|vội|chỉ|bèn)))(?![-\w])"
_3F_ALL = r"(?<![-\w])(?:cô\s+ấy|cô\s+ta|cô\s+nàng|chị\s+ấy|chị\s+ta|bà\s+ấy|bà\s+ta|nàng\s+ta|nàng\s+ấy|nàng|ả\s+ta)(?![-\w])"

_PN_MODIFIERS = (
    r"này|kia|đó|ấy|nào|đứng\s+đầu|đầu\s+tiên|cuối\s+cùng|dám|muốn|thấy|làm|gây|phản\s+bội|"
    r"đến\s+từ|cầm\s+đầu|bí\s+ẩn|lạ\s+mặt|can\s+thiệp|cản\s+đường|xuất\s+hiện|ngại\s+phiền"
)
_PN_PLURAL = r"(?<![-\w])những\s+(?:người|kẻ|tên)(?![-\w])"
_PN_SINGLE = rf"(?<![-\w])(?:người|kẻ|tên)\s+({_PN_MODIFIERS})(?![-\w])"

_SINGULAR_1P = r"(?<![-\w])(?:tôi|ta|tao|tớ)(?![-\w])"
_SINGULAR_2P = r"(?<![-\w])(?:bạn|ngươi|cậu|mày|nhóc)(?![-\w])"

_MASTER_PRONOUN_RE = re.compile(
    "|".join(
        [
            f"(?P<prot>{_PROTECTED_PATTERN})",
            f"(?P<p1>{_PLURAL_1P})",
            f"(?P<p2>{_PLURAL_2P})",
            f"(?P<p3>{_PLURAL_3P})",
            f"(?P<h3>{_HỌ_SUBJ_3P})",
            f"(?P<m3>{_3M_MULTI}|{_3M_SINGLE})",
            f"(?P<f3>{_3F_ALL})",
            f"(?P<pnp>{_PN_PLURAL})",
            f"(?P<pns>{_PN_SINGLE})",
            f"(?P<s1>{_SINGULAR_1P})",
            f"(?P<s2>{_SINGULAR_2P})",
        ]
    ),
    re.IGNORECASE,
)


def apply_pronouns_to_text(
    text: str,
    eff: EffectivePronouns,
    source_text: str = "",
) -> str:
    """Apply pronoun profile safely in a single left-to-right regex pass."""
    out = _nfc(text)
    if not out.strip():
        return out

    fp_line, sp_line, tm_line = _infer_line_overrides(source_text, eff)
    third_plural = (
        f"bọn {tm_line}" if tm_line in ("hắn", "gã", "nó") else "bọn họ" if tm_line == "anh ta" else f"bọn {tm_line}"
    )
    if tm_line == "tên đó":
        third_plural = "lũ đó"
    elif tm_line == "y":
        third_plural = "bọn chúng"

    def _sub(m: re.Match[str]) -> str:
        raw = m.group(0)
        kind = m.lastgroup
        if kind == "prot":
            return raw
        if kind == "p1":
            return _match_case(eff.first_plural, raw)
        if kind == "p2":
            return _match_case(eff.second_plural, raw)
        if kind in ("p3", "h3"):
            if kind == "h3" and eff.third_male in ("anh ta", "hắn", "gã", "y", "nó", "tên đó"):
                # For "họ đang...", switch only if style uses hắn/gã/tên đó/nó; keep "họ" for anh ta
                if eff.third_male == "anh ta":
                    return raw
                return _match_case(third_plural, raw)
            return _match_case(third_plural, raw) if eff.third_male != "anh ta" else raw
        if kind == "m3":
            # Guard "tên đó" if user actually chose "người/tên" separately
            return _match_case(tm_line, raw)
        if kind == "f3":
            return _match_case(eff.third_female, raw)
        if kind == "pnp":
            head = "những"
            if raw and raw[0].isupper():
                head = "Những"
            return f"{head} {eff.person_noun.lower()}"
        if kind == "pns":
            parts = raw.split(None, 1)
            noun_word = _match_case(eff.person_noun, parts[0])
            rest = parts[1] if len(parts) > 1 else ""
            return f"{noun_word} {rest}".strip()
        if kind == "s1":
            return _match_case(fp_line, raw)
        if kind == "s2":
            return _match_case(sp_line, raw)
        return raw

    return _MASTER_PRONOUN_RE.sub(_sub, out)


def _polish_fluency_vi(text: str, eff: EffectivePronouns) -> str:
    """Fix awkward English/Chinese machine-translation artifacts for natural VN dubbing."""
    s = _nfc(text).strip()
    if not s:
        return s

    # Clean spacing around punctuation
    s = re.sub(r"\s+([,.;:!?])", r"\1", s)
    s = re.sub(r"([,.;:!?])(?=[A-Za-zÀ-ỹ0-9])", r"\1 ", s)
    s = re.sub(r"[ \t]{2,}", " ", s)

    # Laugh normalization
    if re.fullmatch(r"(?:he\s*){2,3}[!?.]*", s, re.IGNORECASE):
        return "Hắc hắc" if eff.is_fantasy else "He he"
    if re.fullmatch(r"(?:ha\s*){2,4}[!?.]*", s, re.IGNORECASE):
        return "Ha ha ha" if len(s) >= 6 else "Ha ha"

    # Strip awkward robotic "Đó là về việc ..."
    def _clean_ve_viec(m: re.Match[str]) -> str:
        tail = m.group(1)
        lead = "Chính là " if m.group(0)[0].isupper() else "chính là "
        return lead + tail.lower()

    s = re.sub(r"^(?:Đó|đó)\s+là\s+về\s+việc\s+([A-Za-zÀ-ỹ])", _clean_ve_viec, s)

    # Fix literal "không mong đợi điều này" / "tôi không thể chờ đợi"
    s = re.sub(
        r"\b(?:không\s+thể\s+chờ\s+đợi(?:\s+để|\s+được)?|nóng\s+lòng\s+chờ\s+đợi(?:\s+được|\s+để)?)\b",
        lambda m: _match_case("nóng lòng lắm rồi" if eff.is_fantasy else "không thể chờ thêm nữa", m.group(0)),
        s,
        flags=re.IGNORECASE,
    )
    s = re.sub(
        r"\b(?:không\s+mong\s+đợi\s+điều\s+này|chưa\s+từng\s+mong\s+đợi\s+điều\s+này)\b",
        lambda m: _match_case("chẳng ngờ lại vậy" if eff.is_fantasy else "không ngờ lại thế", m.group(0)),
        s,
        flags=re.IGNORECASE,
    )

    # Remove stiff "Hãy để ...", "Hãy nghe ...", "Hãy xem ..."
    s = re.sub(
        r"\b[Hh]ãy\s+(để\s+(?:tôi|ta|tao|mình|hắn|nàng|anh\s+ta|cô\s+ta|chúng\s+ta|chúng\s+tôi|bọn\s+ta|ngươi|bạn)|"
        r"nghe|xem|nhìn|nói|cút|biến|dừng|chờ|đợi|tha|tránh)\b",
        lambda m: m.group(1)[0].upper() + m.group(1)[1:] if m.group(0)[0].isupper() else m.group(1),
        s,
    )

    # Replace stiff "Không vấn đề gì" in dialogue
    if eff.is_fantasy:
        s = re.sub(
            r"\bKhông\s+vấn\s+đề\s+gì\b",
            "Không sao",
            s,
            flags=re.IGNORECASE,
        )

    # Trim stiff "một chiếc điện thoại di động", "một cách ..."
    s = re.sub(r"\bmột\s+chiếc\s+điện\s+thoại\s+di\s+động\b", "chiếc điện thoại", s, flags=re.IGNORECASE)
    s = re.sub(r"\bđiện\s+thoại\s+di\s+động\b", "điện thoại", s, flags=re.IGNORECASE)
    s = re.sub(r"\bmột\s+bữa\s+đầy\s+đủ\b", "một bữa no nê", s, flags=re.IGNORECASE)
    s = re.sub(
        r"\bmột\s+cách\s+(nhanh\s+chóng|dễ\s+dàng|im\s+lặng|kỳ\s+lạ|thận\s+trọng|bất\s+ngờ|tàn\s+nhẫn|đơn\s+giản|tự\s+nhiên)\b",
        r"\1",
        s,
        flags=re.IGNORECASE,
    )

    # "cảm thấy X của ta/tôi đã trở nên Y" -> "thấy X trở nên Y"
    s = re.sub(
        r"\b(cảm\s+thấy|thấy)\s+([^,.;!?]{2,32}?)\s+của\s+(?:tôi|ta|tao|mình)\s+(?:đã\s+)?trở\s+nên\b",
        r"thấy \2 trở nên",
        s,
        flags=re.IGNORECASE,
    )

    # "Ngươi nghĩ ngươi là ai" -> "Ngươi tưởng mình là ai"
    s = re.sub(
        r"\b([Bb]ạn|[Cc]ậu|[Mm]ày|[Nn]gươi)\s+nghĩ\s+(?:bạn|cậu|mày|ngươi)\s+là\s+ai\b",
        r"\1 tưởng mình là ai",
        s,
    )

    # "Miễn là ngươi..." -> "Chỉ cần ngươi..."
    s = re.sub(
        r"^([Mm])iễn\s+là\b",
        lambda m: "Chỉ cần" if m.group(1) == "M" else "chỉ cần",
        s,
    )

    # "Ưu tiên hàng đầu của chúng ta là..." -> "Chuyện cấp bách của chúng ta là..." (when ancient)
    if eff.is_fantasy:
        s = re.sub(
            r"\b[Ưư]u\s+tiên\s+hàng\s+đầu\s+của\s+(?:chúng\s+)?(?:ta|tôi)\b",
            lambda m: ("Chuyện cấp bách của " if m.group(0)[0].isupper() else "chuyện cấp bách của ") + eff.first_plural,
            s,
        )

    # Natural JA->VI & EN->VI calque fixes (removes stiff literal phrasing)
    s = re.sub(
        r"\b[Tt]ôi\s+không\s+thể\s+tin\s+được\s+(?:rằng|là)\b",
        lambda m: _match_case("không thể tin nổi", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Đđ]iều\s+đó\s+có\s+nghĩa\s+là\b",
        lambda m: _match_case("nghĩa là", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Cc]ó\s+vẻ\s+như\s+là\b",
        lambda m: _match_case("có vẻ", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Đđ]iều\s+gì\s+đang\s+xảy\s+ra\b",
        lambda m: _match_case("chuyện gì đang xảy ra", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Bb]ạn\s+có\s+nghiêm\s+túc\s+không\b",
        lambda m: _match_case("nói thật đấy à", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Đđ]ừng\s+lo\s+lắng\b",
        lambda m: _match_case("đừng lo", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Xx]in\s+hãy\s+nhanh\s+lên\b|\b[Hh]ãy\s+nhanh\s+lên\b",
        lambda m: _match_case("nhanh lên", m.group(0)),
        s,
    )
    s = re.sub(
        r"\bvào\s+lúc\s+này\b",
        "lúc này",
        s,
        flags=re.IGNORECASE,
    )
    s = re.sub(
        r"\b[Tt]ôi\s+sẽ\s+không\s+bao\s+giờ\s+để\b",
        lambda m: _match_case("tôi quyết không để", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Tt]ôi\s+hiểu\s+điều\s+đó\b",
        lambda m: _match_case("tôi hiểu rồi", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Tt]ôi\s+nghĩ\s+rằng\b",
        lambda m: _match_case("tôi nghĩ", m.group(0)),
        s,
    )
    s = re.sub(
        r"\b[Cc]ảm\s+ơn\s+bạn\s+rất\s+nhiều\b",
        lambda m: _match_case("đa tạ" if eff.is_fantasy else "cảm ơn nhiều nhé", m.group(0)),
        s,
    )

    # Remove leftover lone trailing period if inside very short phrase? Keep ? ! ..., drop dangling "." after spaces
    s = re.sub(r"\s+\.\s*$", ".", s)
    s = re.sub(r"[ \t]{2,}", " ", s).strip()
    return s


def polish_segment_list(
    segments: list[Segment],
    cfg: Optional[TranslationConfig] = None,
    title: str = "",
    target_ids: Optional[set[str]] = None,
    extra_context: str = "",
    apply_fluency: bool = True,
) -> tuple[list[Segment], EffectivePronouns]:
    """Apply Vietnamese fluency polish & pronoun normalization across segments."""
    eff = resolve_effective_pronouns(cfg, title=title, segments=segments, extra_context=extra_context)
    updated: list[Segment] = []

    for idx, seg in enumerate(segments):
        copy = seg.model_copy()
        if (target_ids is None or seg.id in target_ids) and (copy.vi_text or "").strip():
            txt = copy.vi_text
            if apply_fluency:
                txt = _polish_fluency_vi(txt, eff)
            txt = apply_pronouns_to_text(txt, eff, source_text=seg.source_text)
            if apply_fluency:
                txt = _polish_fluency_vi(txt, eff)

            # Smart sentence-start capitalization when NOT continuing an unpunctuated previous segment
            prev = segments[idx - 1] if idx > 0 else None
            prev_src = (prev.source_text or "").strip() if prev else ""
            prev_vi = (prev.vi_text or "").strip() if prev else ""
            prev_looks_complete = (
                prev_src.endswith(("。", "！", "？", ".", "!", "?", "…", "了", "吗", "呢", "吧", "啊", "呀", "啦", "嘛"))
                or prev_vi.endswith((".", "!", "?", "…"))
            )
            is_continuation = (
                prev is not None
                and (seg.start - prev.end) < 0.85
                and not prev_looks_complete
            )
            if not is_continuation and txt and txt[0].islower():
                txt = txt[0].upper() + txt[1:]

            copy.vi_text = txt
        updated.append(copy)

    return updated, eff
