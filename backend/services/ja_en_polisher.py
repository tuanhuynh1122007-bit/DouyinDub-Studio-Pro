from __future__ import annotations

import re
from typing import Optional

from models.schemas import Segment, TranslationConfig
from services.vi_polisher import detect_fantasy_context

# Match natural spoken contractions only on unambiguous boundaries
_EN_CONTRACTIONS: list[tuple[str, str]] = [
    (r"\bI am\b", "I'm"),
    (r"\bI have\b(?=\s+(?:got|been|seen|done|heard|found|made|told|never|already|just|to))", "I've"),
    (r"\bI will\b", "I'll"),
    (r"\bI would\b", "I'd"),
    (r"\b[Yy]ou are\b", "you're"),
    (r"\b[Yy]ou will\b", "you'll"),
    (r"\b[Yy]ou have\b(?=\s+(?:got|been|seen|done|heard|found|made|told|never|already|just|to))", "you've"),
    (r"\b[Yy]ou would\b", "you'd"),
    (r"\b[Ww]e are\b", "we're"),
    (r"\b[Ww]e will\b", "we'll"),
    (r"\b[Ww]e have\b(?=\s+(?:got|been|seen|done|heard|found|made|told|never|already|just|to))", "we've"),
    (r"\b[Tt]hey are\b", "they're"),
    (r"\b[Tt]hey will\b", "they'll"),
    (r"\b[Hh]e is\b", "he's"),
    (r"\b[Ss]he is\b", "she's"),
    (r"\b[Ii]t is\b", "it's"),
    (r"\b[Tt]hat is\b", "that's"),
    (r"\b[Tt]here is\b", "there's"),
    (r"\b[Ww]hat is\b", "what's"),
    (r"\b[Ww]ho is\b", "who's"),
    (r"\b[Ll]et us\b", "let's"),
    (r"\b[Cc]annot\b", "can't"),
    (r"\b[Cc]an not\b", "can't"),
    (r"\b[Dd]o not\b", "don't"),
    (r"\b[Dd]oes not\b", "doesn't"),
    (r"\b[Dd]id not\b", "didn't"),
    (r"\b[Ww]ill not\b", "won't"),
    (r"\b[Ww]ould not\b", "wouldn't"),
    (r"\b[Cc]ould not\b", "couldn't"),
    (r"\b[Ss]hould not\b", "shouldn't"),
    (r"\b[Ii]s not\b", "isn't"),
    (r"\b[Aa]re not\b", "aren't"),
    (r"\b[Ww]as not\b", "wasn't"),
    (r"\b[Ww]ere not\b", "weren't"),
    (r"\b[Hh]ave not\b", "haven't"),
    (r"\b[Hh]as not\b", "hasn't"),
    (r"\b[Hh]ad not\b", "hadn't"),
]


def _match_case(repl: str, sample: str) -> str:
    if not repl:
        return repl
    if sample and sample[0].isupper():
        return repl[0].upper() + repl[1:]
    return repl


def _resolve_target_style(cfg: Optional[TranslationConfig], title: str, segments: list[Segment]) -> str:
    raw = (cfg.style if cfg else "auto_smooth") or "auto_smooth"
    if raw in ("auto_smooth", "custom"):
        ctx = cfg.context_note if cfg else ""
        return "xuanhuan" if detect_fantasy_context(title, ctx, segments) else "modern_natural"
    return raw


def _polish_fluency_ja(text: str, style: str) -> str:
    """Turn stiff textbook/Google-GTX Japanese into natural spoken dubbing Japanese."""
    s = (text or "").strip()
    if not s:
        return s

    # Clean stray spaces around Japanese text and punctuation
    s = re.sub(r"\s*([、。！？…])\s*", r"\1", s)
    s = re.sub(r"(?<=[\u3040-\u30ff\u4e00-\u9fff])\s+(?=[\u3040-\u30ff\u4e00-\u9fff])", "", s)

    # Remove stiff textbook pronoun "あなたは" at start of sentence / clause
    s = re.sub(r"(?:^|(?<=[、。！？]))あなたは", "", s)
    s = re.sub(r"(?:^|(?<=[、。！？]))君たちは", "", s)

    # Natural spoken softening for awkward MT endings
    s = re.sub(r"することができます", "できます", s)
    s = re.sub(r"することができません", "できません", s)
    s = re.sub(r"することができる", "できる", s)
    s = re.sub(r"することができない", "できない", s)
    s = re.sub(r"しなければなりません", "しないといけません", s)
    s = re.sub(r"しなければならない", "しないと", s)
    s = re.sub(r"についてです$", "のことだ", s)
    s = re.sub(r"最優先事項", "一番大事なこと", s)
    s = re.sub(r"待ちきれません", "もう待ちきれない", s)

    # Apply natural spoken register by style
    if style in ("xuanhuan", "dramatic", "action_gritty"):
        # Convert polite textbook endings to crisp dramatic/casual Japanese
        s = re.sub(r"食べられます(?=[。！？]?$)", "食える", s)
        s = re.sub(r"できます(?=[。！？]?$)", "できる", s)
        s = re.sub(r"できません(?=[。！？]?$)", "できない", s)
        s = re.sub(r"思います(?=[。！？]?$)", "思う", s)
        s = re.sub(r"わかります(?=[。！？]?$)", "わかる", s)
        s = re.sub(r"わかりました(?=[。！？]?$)", "わかった", s)
        s = re.sub(r"知っています(?=[。！？]?$)", "知っている", s)
        s = re.sub(r"ありません(?=[。！？]?$)", "ない", s)
        s = re.sub(r"ではありません(?=[。！？]?$)", "じゃない", s)
        s = re.sub(r"じゃないですか", "じゃないか", s)
        s = re.sub(r"でしょう(?=[。！？]?$)", "だろう", s)
        s = re.sub(r"ですか(?=[？]?$)", "か？", s)
        s = re.sub(r"ますか(?=[？]?$)", "るか？", s)
        s = re.sub(r"ください(?=[。！？]?$)", "くれ", s)
        s = re.sub(r"ありがとうございます(?=[。！？]?$)", "ありがとう", s)
        s = re.sub(r"ごめんなさい(?=[。！？]?$)", "すまん", s)
        s = re.sub(r"ことです(?=[。！？]?$)", "ことだ", s)
        s = re.sub(r"のです(?=[。！？]?$)", "んだ", s)
        s = re.sub(r"んです(?=[。！？]?$)", "んだ", s)
        s = re.sub(r"です(?=[。！？]?$)", "だ", s)

        # Register pronouns (replace plural forms BEFORE singular forms!)
        if style == "action_gritty":
            s = (
                s.replace("私たち", "俺たち")
                .replace("僕たち", "俺たち")
                .replace("あなたたち", "お前ら")
                .replace("皆さん", "お前ら")
                .replace("私", "俺")
                .replace("僕", "俺")
                .replace("あなた", "てめえ")
            )
        elif style == "xuanhuan":
            s = (
                s.replace("私たち", "我ら")
                .replace("僕たち", "我ら")
                .replace("あなたたち", "お前たち")
                .replace("皆さん", "お前たち")
                .replace("私", "我")
                .replace("あなた", "お前")
            )
        else:
            s = (
                s.replace("私たち", "俺たち")
                .replace("僕たち", "俺たち")
                .replace("あなたたち", "お前たち")
                .replace("皆さん", "お前たち")
                .replace("私", "俺")
                .replace("あなた", "お前")
            )
    else:
        # Polite / modern conversational natural Japanese (still drop robotic literalisms)
        s = re.sub(r"あなた(?=(?:は|が|を|に|の))", "", s)
        s = re.sub(r"待ちきれません", "楽しみですね", s)
        s = re.sub(r"ありがとうございます", "ありがとうございます", s)

    return s.strip()


def _polish_fluency_en(text: str, style: str) -> str:
    """Turn stiff textbook/Google-GTX English into crisp, lifelike spoken English dubbing."""
    s = (text or "").strip()
    if not s:
        return s

    # Clean punctuation spacing
    s = re.sub(r"\s+([,.;:!?])", r"\1", s)
    s = re.sub(r"([,.;:!?])(?=[A-Za-z0-9])", r"\1 ", s)
    s = re.sub(r"[ \t]{2,}", " ", s)

    # Fix robotic machine-translation phrasings
    s = re.sub(r"\bin order to\b", lambda m: _match_case("to", m.group(0)), s, flags=re.IGNORECASE)
    s = re.sub(r"\bat this moment\b", lambda m: _match_case("right now", m.group(0)), s, flags=re.IGNORECASE)
    s = re.sub(r"\bIt is about\b", "It's all about", s)
    s = re.sub(r"\bOur top priority is to\b", "First, we need to", s, flags=re.IGNORECASE)
    s = re.sub(r"\bI did not expect this\b", "I didn't see that coming", s, flags=re.IGNORECASE)
    s = re.sub(r"\bhave a full meal\b", "eat like a king", s, flags=re.IGNORECASE)
    s = re.sub(r"\bIt seems like\b", "Looks like", s, flags=re.IGNORECASE)
    s = re.sub(r"\bWhat is the matter\b", "What's wrong", s, flags=re.IGNORECASE)
    s = re.sub(r"\bWho do you think you are\b", "Who do you think you are", s, flags=re.IGNORECASE)
    s = re.sub(r"\bDo not worry\b", "Don't worry", s, flags=re.IGNORECASE)

    # Natural spoken contractions make Edge-TTS sound dramatically more human
    if style != "xuanhuan":
        for pat, repl in _EN_CONTRACTIONS:
            s = re.sub(pat, lambda m, r=repl: _match_case(r, m.group(0)), s)
        if style == "action_gritty":
            s = re.sub(r"\bgoing to\b", "gonna", s, flags=re.IGNORECASE)
            s = re.sub(r"\bwant to\b", "wanna", s, flags=re.IGNORECASE)
            s = re.sub(r"\bgot to\b", "gotta", s, flags=re.IGNORECASE)
    else:
        # Epic/mythic style: keep crisp contractions only on negatives/common spoken lines
        for pat, repl in _EN_CONTRACTIONS:
            if repl in ("can't", "don't", "won't", "didn't", "couldn't", "wouldn't", "it's", "that's"):
                s = re.sub(pat, lambda m, r=repl: _match_case(r, m.group(0)), s)

    # Capitalize first character safely
    if s and s[0].islower():
        s = s[0].upper() + s[1:]
    return re.sub(r"[ \t]{2,}", " ", s).strip()


def _polish_fluency_zh(text: str, style: str) -> str:
    """Turn stiff literal Chinese into natural spoken dubbing Chinese."""
    s = (text or "").strip()
    if not s:
        return s

    s = re.sub(r"\s*([，。！？…；：])\s*", r"\1", s)
    s = re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", s)
    if style == "xuanhuan":
        s = s.replace("非常感谢", "多谢").replace("没问题", "无妨").replace("别担心", "不必担心")
    else:
        s = s.replace("这都是关于", "说白了就是")
        s = s.replace("在这一刻", "此刻")
        s = s.replace("我们的首要任务是", "眼下最重要的是")
    return s.strip()


def polish_ja_en_segments(
    segments: list[Segment],
    target_language: str,
    cfg: Optional[TranslationConfig] = None,
    title: str = "",
    target_ids: Optional[set[str]] = None,
) -> tuple[list[Segment], str]:
    style = _resolve_target_style(cfg, title, segments)
    tgt = (target_language or "en").lower()
    updated: list[Segment] = []
    for seg in segments:
        copy = seg.model_copy()
        if (target_ids is None or seg.id in target_ids) and (copy.vi_text or "").strip():
            if tgt == "ja":
                copy.vi_text = _polish_fluency_ja(copy.vi_text, style)
            elif tgt == "en":
                copy.vi_text = _polish_fluency_en(copy.vi_text, style)
            elif tgt == "zh":
                copy.vi_text = _polish_fluency_zh(copy.vi_text, style)
        updated.append(copy)
    return updated, style
