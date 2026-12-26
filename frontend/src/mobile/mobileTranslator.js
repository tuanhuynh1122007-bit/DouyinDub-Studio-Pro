// Standalone Mobile Speech-to-Text, Rhythm-Synced Translator & 4-Language Pronoun Polisher
// Runs 100% on Android without any PC server:
// - STT Tier 1: Gemini Multimodal Audio (gemini-3.5-flash-lite) / OpenAI Whisper
// - STT Tier 2 (Zero-Key Free): On-device WebAssembly Whisper (@huggingface/transformers CDN cached)
// - Translation Tier 1: Gemini 3.5 / OpenAI with exact speaking-budget prompts + rhythm tightening
// - Translation Tier 2 (Zero-Key Free): Google GTX via NativeStudio + Vietnamese Pronoun & Fluency Polisher

import { encodeWav16BitMono, uint8ToBase64 } from './audioDsp.js'

const PUNCT_STRIP_RE = /[\s。、．，,！？!?…・「」『』（）()【】[\]—\-~～:：;；"'`]+/g
// Phải là từ trọn nghĩa: chữ lẻ như 天, 道, 法, 王 có trong 今天, 知道, 办法 nên video đời thường nào cũng dính.
// Cùng danh sách với _FANTASY_CJK_CUES trong backend/services/vi_polisher.py
const FANTASY_CUES =
  /悟空|哪吒|杨戬|二郎神|山海经|封神|西游|天庭|大圣|太上老君|修仙|修炼|修真|仙尊|仙人|仙子|神仙|魔尊|魔族|魔染|妖市|妖怪|妖孽|妖兽|异兽|灵气|灵石|灵果|灵贝|神力|真火|丹药|法宝|渡劫|宗门|剑宗|老祖|道友|道长|施主|本尊|本座|本王|老夫|贫道|贫僧|尔等|蝼蚁|阁下|在下|师兄|师姐|师弟|师妹|师尊|徒儿|陛下|朕|爱卿|娘娘|江湖|武林|貴様|拙者|ござる|魔王|魔法|勇者|魔物|妖精|忍者|奥義|武士|殿下/g

const CJK_EXACT_UTILITY = {
  二哥: 'Nhị ca',
  大哥: 'Đại ca',
  三弟: 'Tam đệ',
  师父: 'Sư phụ',
  师傅: 'Sư phụ',
  走: 'Đi thôi!',
  快走: 'Mau đi!',
  住手: 'Dừng tay!',
  小心: 'Coi chừng!',
  不可能: 'Không thể nào!',
  怎么可能: 'Sao có thể chứ!',
  什么: 'Cái gì?',
  为什么: 'Tại sao?',
  到底咋回事: 'Chuyện gì thế?',
  到底怎么回事: 'Rốt cuộc sao vậy?',
  谢谢: 'Cảm ơn',
  对不起: 'Xin lỗi',
  没关系: 'Không sao',
}

// Cùng bảng với JA_EXACT_UTILITY trong backend/services/translator.py
const JA_EXACT_UTILITY = {
  ありがとう: 'Cảm ơn',
  ありがとうございます: 'Cảm ơn rất nhiều',
  こんにちは: 'Xin chào',
  おはよう: 'Chào buổi sáng',
  こんばんは: 'Chào buổi tối',
  ごめん: 'Xin lỗi',
  ごめんなさい: 'Xin lỗi nhé',
  すみません: 'Xin lỗi',
  大丈夫: 'Không sao đâu',
  '大丈夫？': 'Không sao chứ?',
  やめて: 'Dừng lại!',
  くそっ: 'Chết tiệt!',
  くそ: 'Chết tiệt!',
  なるほど: 'Ra là vậy',
  待って: 'Đợi đã!',
  行くぞ: 'Đi thôi!',
  行こう: 'Đi nào!',
  まさか: 'Không thể nào!',
  '何？': 'Cái gì?',
  何だ: 'Chuyện gì vậy?',
  うん: 'Ừ',
  はい: 'Vâng',
  いいえ: 'Không',
  わかった: 'Hiểu rồi',
  わかりました: 'Rõ rồi',
  ふざけるな: 'Đừng có giỡn mặt!',
  やめてくれ: 'Dừng lại đi!',
  逃げるぞ: 'Chạy thôi!',
  諦めるな: 'Đừng bỏ cuộc!',
  気をつけろ: 'Coi chừng!',
  すごい: 'Đỉnh thật!',
  まじか: 'Thật hả?!',
  マジか: 'Thật hả?!',
  嘘だろ: 'Đùa chắc?!',
  本当か: 'Thật sao?',
  任せろ: 'Cứ giao cho ta!',
  俺に任せろ: 'Cứ để ta lo!',
  どうした: 'Sao vậy?',
  どうする: 'Giờ sao đây?',
  待て: 'Khoan đã!',
  おい: 'Này!',
  おいおい: 'Này này!',
  バカ: 'Đồ ngốc!',
  馬鹿: 'Đồ ngốc!',
  ちくしょう: 'Chết tiệt!',
  しょうがない: 'Đành chịu thôi',
  仕方ない: 'Hết cách rồi',
  もちろん: 'Đương nhiên rồi',
  了解: 'Rõ!',
  確かに: 'Đúng thật',
  やっぱり: 'Quả nhiên mà',
  なるほどね: 'Ra là thế',
  よかった: 'May quá!',
  まずい: 'Gay rồi!',
  やばい: 'Tiêu rồi!',
  何者だ: 'Ngươi là ai?',
  'お前、何者だ？': 'Ngươi là kẻ nào?',
  お前何者だ: 'Ngươi là kẻ nào?',
  嘘でしょ: 'Đùa à?',
  本当だよ: 'Thật mà.',
  またか: 'Lại nữa à?',
  どうしよう: 'Làm sao giờ?',
  はいはい: 'Rồi, rồi.',
  気をつけてね: 'Cẩn thận nhé.',
}

const VI_STYLE_DEFAULTS = {
  xuanhuan: {
    first_person: 'ta',
    first_plural: 'chúng ta',
    second_person: 'ngươi',
    second_plural: 'các ngươi',
    third_male: 'hắn',
    third_female: 'nàng',
    person_noun: 'kẻ',
    is_fantasy: true,
  },
  dramatic: {
    first_person: 'tôi',
    first_plural: 'chúng tôi',
    second_person: 'anh',
    second_plural: 'các người',
    third_male: 'hắn',
    third_female: 'cô ấy',
    person_noun: 'kẻ',
    is_fantasy: false,
  },
  action_gritty: {
    first_person: 'tao',
    first_plural: 'tụi tao',
    second_person: 'mày',
    second_plural: 'tụi mày',
    third_male: 'thằng đó',
    third_female: 'con nhỏ đó',
    person_noun: 'kẻ',
    is_fantasy: false,
  },
  friends: {
    first_person: 'tôi',
    first_plural: 'chúng ta',
    second_person: 'cậu',
    second_plural: 'các cậu',
    third_male: 'anh ta',
    third_female: 'cô ấy',
    person_noun: 'người',
    is_fantasy: false,
  },
  modern_natural: {
    first_person: 'tôi',
    first_plural: 'chúng ta',
    second_person: 'bạn',
    second_plural: 'các bạn',
    third_male: 'anh ấy',
    third_female: 'cô ấy',
    person_noun: 'người',
    is_fantasy: false,
  },
}

export function resolveEffectivePronounsMobile(cfg = {}, title = '', segments = []) {
  const sampleText = `${title || ''} ${cfg.context_note || ''} ${segments
    .slice(0, 30)
    .map((s) => s.source_text || '')
    .join(' ')}`
  const detectedFantasy = new Set(sampleText.match(FANTASY_CUES)).size >= 2
  let baseKey = cfg.style || 'auto_smooth'
  if (baseKey === 'auto_smooth' || baseKey === 'custom') {
    baseKey = detectedFantasy ? 'xuanhuan' : 'modern_natural'
  }
  const base = VI_STYLE_DEFAULTS[baseKey] || VI_STYLE_DEFAULTS.modern_natural
  return {
    style_resolved: baseKey,
    first_person: (cfg.first_person || '').trim() || base.first_person,
    first_plural: (cfg.first_plural || '').trim() || base.first_plural,
    second_person: (cfg.second_person || '').trim() || base.second_person,
    second_plural: (cfg.second_plural || '').trim() || base.second_plural,
    third_male: (cfg.third_male || '').trim() || base.third_male,
    third_female: (cfg.third_female || '').trim() || base.third_female,
    person_noun: (cfg.person_noun || '').trim() || base.person_noun,
    context_note: (cfg.context_note || '').trim() || title || 'Video ngắn Douyin',
    is_fantasy: base.is_fantasy || detectedFantasy,
  }
}

export function countTargetUnits(text, targetLanguage = 'vi') {
  const clean = String(text || '').trim()
  if (!clean) return 0
  const tgt = (targetLanguage || 'vi').toLowerCase()
  if (tgt === 'ja' || tgt === 'zh') {
    return clean.replace(PUNCT_STRIP_RE, '').length
  }
  if (tgt === 'en') {
    return clean
      .replace(/[^\w\s'-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean).length
  }
  return clean
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/[\s-]+/)
    .filter(Boolean).length
}

export function computeSegmentBudget(seg, nextSeg, targetLanguage = 'vi') {
  const slotSec = Number(Math.max(0.25, (seg.end || 0) - (seg.start || 0)).toFixed(2))
  const gapAfter = nextSeg
    ? Number(Math.max(0, nextSeg.start - 0.06 - seg.end).toFixed(2))
    : 0.4
  const rhythmSec = Number((slotSec + Math.min(0.4, gapAfter)).toFixed(2))
  const tgt = (targetLanguage || 'vi').toLowerCase()

  if (tgt === 'en') {
    const ideal = Math.max(1, Math.round(slotSec * 2.8))
    return { slotSec, gapAfter, ideal, max: Math.max(ideal, Math.max(2, Math.round(rhythmSec * 3.5))), unitKey: 'words' }
  }
  if (tgt === 'ja') {
    // Cùng công thức với backend: giây = 0.168 * số chữ + 0.14
    const ideal = Math.max(3, Math.round((slotSec - 0.14) / 0.168))
    return { slotSec, gapAfter, ideal, max: Math.max(ideal, 5, Math.round((rhythmSec * 1.15 - 0.14) / 0.168)), unitKey: 'chars' }
  }
  if (tgt === 'zh') {
    const ideal = Math.max(2, Math.round(slotSec * 4.5))
    return { slotSec, gapAfter, ideal, max: Math.max(ideal, Math.max(3, Math.round(rhythmSec * 5.6))), unitKey: 'chars' }
  }
  // Cùng công thức với backend: giây = 0.21 * âm tiết + 0.30
  const ideal = Math.max(2, Math.round((slotSec - 0.3) / 0.21))
  return { slotSec, gapAfter, ideal, max: Math.max(ideal, 3, Math.round((rhythmSec * 1.15 - 0.3) / 0.21)), unitKey: 'words' }
}

const VI_FLUENCY_RULES = [
  [/\bĐó là về việc\s+/gi, 'Đó là chuyện '],
  [/\bTôi không thể chờ đợi để\b/gi, 'Tôi nóng lòng muốn'],
  [/\bkhông mong đợi điều này\b/gi, 'không ngờ lại thế'],
  [/\bmột chiếc điện thoại di động\b/gi, 'điện thoại'],
  [/\bmột cách nhanh chóng\b/gi, 'thật nhanh'],
  [/\bcó chuyện gì đang xảy ra vậy\b/gi, 'chuyện gì thế'],
  [/\bchuyện gì đang xảy ra vậy\b/gi, 'chuyện gì vậy'],
  [/\bphải làm sao bây giờ\b/gi, 'làm sao đây'],
  [/\bngay bây giờ\b/gi, 'ngay'],
  [/\bquay trở lại\b/gi, 'quay lại'],
]

const VI_TIGHTEN_RULES = [
  [/\bngay lập tức\b/gi, 'lập tức'],
  [/\bkhông thể nào tin được\b/gi, 'khó tin thật'],
  [/\bở trong\b/gi, 'trong'],
  [/\bở trên\b/gi, 'trên'],
  [/\bbởi vì\b/gi, 'vì'],
  [/\bcho nên\b/gi, 'nên'],
  [/\bnhưng mà\b/gi, 'nhưng'],
  [/\bvậy thì\b/gi, 'vậy'],
  [/\bđối với\b/gi, 'với'],
]

// Cùng bộ quy tắc với backend/services/vi_polisher.py (_MASTER_PRONOUN_RE): sửa bên này thì sửa cả bên kia
const W0 = '(?<![-\\p{L}\\p{N}_])'
const W1 = '(?![-\\p{L}\\p{N}_])'
const words = (list) => `${W0}(?:${list.replace(/ /g, '\\s+')})${W1}`
const PRONOUN_RE = new RegExp(
  [
    `(?<prot>${words(
      'bạn (?:bè|thân|học|đời|đồng hành|cũ|mới|tốt|gái|trai|hữu|hàng|đọc|nhậu|vàng|chí cốt|tri kỷ)' +
        '|(?:tình|kết|làm|bầu|đôi|người|những người|một người|thằng|con|đứa|nhỏ|nhóm|hội|đám) bạn' +
        '|bạn của (?:tôi|ta|tao|mình|cậu|anh|em|chị|hắn|nàng|nó|họ|ông|bà)' +
        '|(?:vua|bề|làm) tôi|tôi (?:luyện|tớ|đòi|đánh|vôi|thép|tinh)|người ta' +
        '|(?:đất nước|nước|quê|dân tộc|ông cha) ta|ta thán|tao nhã' +
        '|(?:cái|đặt|gọi|ghi|biết|nhớ|quên|hỏi|xưng|mang|có) tên (?:này|kia|đó|ấy|nào)' +
        '|tên (?:này|kia|đó|ấy|nào) (?:là gì|nghe|rất|khá|của|có nghĩa)' +
        '|cậu (?:bé|nhóc|trai|con|út|mợ|hai|ba|tư|năm|sáu|bảy|tám|chín|mười|ấm|chiêu|cả)' +
        '|(?:ông|bà|thằng|con|mấy|nhiều) cậu' +
        '|(?:chân|lông|cau|nhíu|châu|nhăn|mặt|mở) mày|mày (?:râu|mặt|mò|ngài)' +
        '|(?:thằng|con|đứa|cậu|em|bé|mấy|lũ|chú|cô|một) nhóc|nhóc (?:con|này|kia|đó|ấy|tì)' +
        '|nàng (?:tiên|công chúa|thơ)|gã (?:khổng lồ|hề|ăn xin|mù)' +
        '|(?:dòng|cả|tên|một|ba|mấy) họ|họ (?:hàng|tên|tộc|nội|ngoại|nhà)' +
        '|những người (?:thân|dân|làng|hâm mộ|xem|nghe|mua|bán|trong gia đình)'
    )})`,
    `(?<p1>${words('(?:chúng|bọn|tụi) (?:tôi|mình|ta)|(?:bọn|chúng) tao')})`,
    `(?<p2>${words('các (?:bạn|cậu|ngươi|người)|(?:bọn|lũ) ngươi|(?:bọn|chúng|tụi|lũ) mày|tụi bay')})`,
    `(?<p3>${words('(?:bọn|lũ) họ|bọn (?:hắn|nó)')})`,
    `(?<h3>${W0}họ(?=\\s+(?:đang|đã|sẽ|vừa|muốn|nói|bảo|hỏi|kêu|làm|biết|thấy|đều|cũng|chẳng|không|dám|có\\s+lẽ|tưởng|đến|đi|chạy|tới)${W1}))`,
    `(?<m3>${words('(?:anh|cậu|ông) (?:ấy|ta)|(?:hắn|gã|y) ta|(?:gã|tên) (?:đó|kia)|gã này|hắn')}` +
      `|${W0}gã(?=\\s+(?:nói|cười|hét|nhìn|đến|đi|muốn|biết|không|đã|đang|sẽ|cũng|lại|vội|chỉ|bèn)${W1}))`,
    `(?<f3>${words('(?:cô|chị|bà|nàng) (?:ấy|ta)|cô nàng|nàng|ả ta')})`,
    `(?<pnp>${words('những (?:người|kẻ|tên)')})`,
    `(?<pns>${words(
      '(?:người|kẻ|tên) (?:này|kia|đó|ấy|nào|đứng đầu|đầu tiên|cuối cùng|dám|muốn|thấy|làm|gây|phản bội|đến từ|cầm đầu|bí ẩn|lạ mặt|can thiệp|cản đường|xuất hiện|ngại phiền)'
    )})`,
    `(?<s1>${words('tôi|ta|tao|tớ')})`,
    `(?<s2>${words('bạn|ngươi|cậu|mày|nhóc')})`,
  ].join('|'),
  'giu'
)

export function applyPronounsMobile(rawText, eff, sourceText = '') {
  const src = String(sourceText || '')
  const pluralYou = /你们|尔等|诸位|各位/.test(src) && !/你(?!们)/.test(src)
  const pluralWe = /我们|咱们/.test(src) && !/我(?!们)/.test(src)
  const he = eff.third_male
  const they = he === 'anh ta' ? 'bọn họ' : he === 'tên đó' ? 'lũ đó' : he === 'y' ? 'bọn chúng' : `bọn ${he}`
  const likeCase = (rep, sample) => {
    if (!rep || !/^\p{Lu}/u.test(sample)) return rep
    return sample.length > 1 && sample === sample.toUpperCase() ? rep.toUpperCase() : rep[0].toUpperCase() + rep.slice(1)
  }
  return String(rawText || '')
    .normalize('NFC')
    .replace(PRONOUN_RE, (raw, ...rest) => {
      const g = rest[rest.length - 1]
      if (g.prot) return raw
      if (g.p1) return likeCase(eff.first_plural, raw)
      if (g.p2) return likeCase(eff.second_plural, raw)
      if (g.p3 || g.h3) return he === 'anh ta' ? raw : likeCase(they, raw)
      if (g.m3) return likeCase(he, raw)
      if (g.f3) return likeCase(eff.third_female, raw)
      if (g.pnp) return `${raw.split(/\s+/)[0]} ${eff.person_noun}`
      if (g.pns) return raw.replace(/^\S+/, (noun) => likeCase(eff.person_noun, noun))
      if (g.s1) return likeCase(pluralWe ? eff.first_plural : eff.first_person, raw)
      return likeCase(pluralYou ? eff.second_plural : eff.second_person, raw)
    })
}

export function polishViLineMobile(rawText, eff, applyFluency = true, sourceText = '') {
  let text = String(rawText || '').trim()
  if (!text) return ''

  if (applyFluency) {
    for (const [pat, rep] of VI_FLUENCY_RULES) {
      text = text.replace(pat, rep)
    }
  }

  text = applyPronounsMobile(text, eff, sourceText)

  if (text && /^[a-zà-ỹ]/.test(text)) {
    text = text[0].toUpperCase() + text.slice(1)
  }
  return text.replace(/\s{2,}/g, ' ').trim()
}

export function tightenForBudgetMobile(text, maxUnits, targetLanguage = 'vi') {
  let cur = String(text || '').trim()
  if (!cur || countTargetUnits(cur, targetLanguage) <= maxUnits) return cur
  const tgt = (targetLanguage || 'vi').toLowerCase()
  if (tgt === 'vi') {
    for (const [pat, rep] of [...VI_FLUENCY_RULES, ...VI_TIGHTEN_RULES]) {
      if (countTargetUnits(cur, tgt) <= maxUnits) break
      cur = cur.replace(pat, rep)
    }
  } else if (tgt === 'en') {
    const enRules = [
      [/\bin order to\b/gi, 'to'],
      [/\bat this moment\b/gi, 'now'],
      [/\bright now\b/gi, 'now'],
      [/\bdo not\b/gi, "don't"],
      [/\bcannot\b/gi, "can't"],
      [/\bwill not\b/gi, "won't"],
      [/\bI am\b/g, "I'm"],
    ]
    for (const [pat, rep] of enRules) {
      if (countTargetUnits(cur, tgt) <= maxUnits) break
      cur = cur.replace(pat, rep)
    }
  } else if (tgt === 'ja') {
    const jaRules = [
      ['のではないでしょうか', 'じゃないか'],
      ['なければなりません', 'なきゃ'],
      ['ことができます', 'できる'],
      ['かもしれません', 'かも'],
    ]
    for (const [s, r] of jaRules) {
      if (countTargetUnits(cur, tgt) <= maxUnits) break
      cur = cur.split(s).join(r)
    }
  }
  return cur.replace(/\s{2,}/g, ' ').trim()
}

function extractJsonArray(raw) {
  let text = String(raw || '').trim()
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) return parsed
    if (parsed && Array.isArray(parsed.items)) return parsed.items
  } catch {
    // scan brackets
  }
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start >= 0 && end > start) {
    const sub = text.slice(start, end + 1)
    try {
      const arr = JSON.parse(sub)
      if (Array.isArray(arr)) return arr
    } catch {
      // nhặt từng mục ở dưới
    }
  }
  // Câu trả lời bị cụt hoặc hỏng một mục: giữ các mục còn nguyên, phần thiếu sẽ được hỏi lại
  const items = (text.match(/\{[^{}]*\}/g) || []).flatMap((one) => {
    try {
      return [JSON.parse(one)]
    } catch {
      return []
    }
  })
  if (items.length) return items
  throw new Error('Không phân tích được JSON kết quả dịch.')
}

const _geminiModelCooldownUntil = new Map()

function parseGeminiRetryDelayMs(respText, headers = {}) {
  const retryAfter = Number(headers?.['retry-after'])
  if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 90) {
    return Math.round(retryAfter * 1000)
  }
  const m = String(respText || '').match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i)
  if (m) {
    const sec = Number(m[1])
    if (Number.isFinite(sec) && sec > 0 && sec <= 90) {
      return Math.round(sec * 1000)
    }
  }
  return 0
}

async function executeGeminiWithChain(preferredModel, sendForModel, onStatus = null) {
  const pref = (preferredModel || '').trim()
  const chain = [pref]
  if (pref.toLowerCase().includes('neon')) {
    chain.push('gemini-4-helium', 'gemini-helium')
  } else if (pref.toLowerCase().includes('helium') && pref.toLowerCase() !== 'gemini-helium') {
    chain.push('gemini-helium')
  }
  chain.push('gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash-lite')

  const models = []
  for (const m of chain) {
    const clean = (m || '').trim()
    if (clean && !models.includes(clean) && clean !== 'gemini-2.5-flash') {
      models.push(clean)
    }
  }
  if (models.length === 0) models.push('gemini-3.5-flash-lite')

  let lastErr = null
  const deadline = Date.now() + 90_000 // quá mốc này thì báo lỗi, không để thanh tiến trình đứng mãi
  const deadModels = new Set()
  const triesByModel = new Map()
  const maxTriesFor = (m) => (m.toLowerCase().includes('flash') ? 6 : 2)

  // Per-model RPM cooldown + 0ms instant overflow across flash-lite / flash / 2.5-flash-lite buckets
  // (~3x RPM throughput on 1-hour videos without getting stuck sleeping when sibling models have quota!)
  while (Date.now() <= deadline) {
    const active = models.filter((m) => !deadModels.has(m) && (triesByModel.get(m) || 0) < maxTriesFor(m))
    if (active.length === 0) break

    const now = Date.now()
    let modelId = active.find((m) => (_geminiModelCooldownUntil.get(m) || 0) <= now)
    if (!modelId) {
      let earliest = active[0]
      let earliestAt = _geminiModelCooldownUntil.get(earliest) || 0
      for (let i = 1; i < active.length; i++) {
        const t = _geminiModelCooldownUntil.get(active[i]) || 0
        if (t < earliestAt) {
          earliest = active[i]
          earliestAt = t
        }
      }
      const sleepMs = Math.max(0, earliestAt - now)
      if (now + sleepMs > deadline) throw lastErr || new Error('Gemini API thất bại')
      if (sleepMs > 0) {
        await new Promise((r) => setTimeout(r, sleepMs))
      }
      continue
    }

    const attempt = triesByModel.get(modelId) || 0
    triesByModel.set(modelId, attempt + 1)

    let resp
    try {
      resp = await sendForModel(modelId)
    } catch (netErr) {
      lastErr = netErr
      if (Date.now() > deadline) throw lastErr
      onStatus?.('Chưa kết nối được Gemini, đang thử lại (kiểm tra mạng)...')
      const netDelay = Math.min(18000, Math.round(1500 * Math.pow(1.7, attempt) + Math.random() * 500))
      if (Date.now() + netDelay > deadline) throw lastErr
      await new Promise((r) => setTimeout(r, netDelay))
      continue
    }

    if (resp.status >= 200 && resp.status < 300) {
      _geminiModelCooldownUntil.delete(modelId)
      const data = JSON.parse(resp.text || '{}')
      const parts = data?.candidates?.[0]?.content?.parts || []
      return parts.map((p) => p.text || '').join('')
    }

    lastErr = new Error(`Gemini HTTP ${resp.status}: ${(resp.text || '').slice(0, 180)}`)
    if (
      resp.status === 400 &&
      !modelId.toLowerCase().includes('flash') &&
      !/API[_ ]?KEY/i.test(resp.text || '') &&
      models.length > 1
    ) {
      deadModels.add(modelId)
      continue
    }
    if (![404, 429, 500, 502, 503, 504].includes(resp.status)) throw lastErr
    if (resp.status === 404 || (resp.status === 429 && /PerDay/i.test(resp.text || ''))) {
      deadModels.add(modelId) // hết lượt trong ngày hoặc model không tồn tại: đổi model ngay trong 0ms
      continue
    }

    const serverHintMs = parseGeminiRetryDelayMs(resp.text, resp.headers)
    const backoffMs =
      resp.status === 429
        ? Math.max(serverHintMs, Math.min(32000, Math.round(2800 * Math.pow(1.9, attempt))))
        : Math.min(15000, Math.round(1400 * Math.pow(1.8, attempt)))
    const jitterMs = Math.round(Math.random() * 600)
    const waitMs = backoffMs + jitterMs
    _geminiModelCooldownUntil.set(modelId, Math.max(_geminiModelCooldownUntil.get(modelId) || 0, Date.now() + waitMs))

    const hasReadySibling = models.some(
      (m) =>
        !deadModels.has(m) &&
        (triesByModel.get(m) || 0) < maxTriesFor(m) &&
        (_geminiModelCooldownUntil.get(m) || 0) <= Date.now()
    )
    if (!hasReadySibling) {
      if (Date.now() + waitMs > deadline) throw lastErr
      if (resp.status === 429) {
        onStatus?.(`Gemini tạm giới hạn tốc độ, tự chờ ${Math.ceil(waitMs / 1000)}s rồi tiếp tục (không dừng giữa chừng)...`)
      }
    }
  }
  throw lastErr || new Error('Gemini API thất bại')
}

async function callGeminiHttp(
  nativeHttp,
  apiKey,
  preferredModel,
  contentsPayload,
  onStatus = null,
  generationConfig = null
) {
  return executeGeminiWithChain(
    preferredModel,
    (modelId) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`
      const reqBody = { contents: contentsPayload }
      if (generationConfig) {
        reqBody.generationConfig = modelId.includes('flash')
          ? generationConfig
          : { temperature: generationConfig.temperature ?? 0.25 }
      }
      return nativeHttp({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
      })
    },
    onStatus
  )
}

// ---------------------------------------------------------------------------
// Smart Screen-Safe Sentence & Clause Splitters (Prevents Full-Screen Subtitle Walls!)
// ---------------------------------------------------------------------------
const CJK_DETECT_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/
const VI_EN_BREAK_WORDS = new Set([
  'nhưng', 'mà', 'vì', 'nên', 'rồi', 'khi', 'nếu', 'để', 'thì', 'và', 'còn', 'hoặc', 'bởi',
  'and', 'but', 'so', 'because', 'when', 'while', 'if', 'that', 'which', 'before', 'after', 'until',
])
const CJK_BREAK_TOKENS = ['但是', '不过', '因为', '所以', '如果', '虽然', '而且', '然后', '可是', '竟然', '却']
const KANA_RE = /[\u3040-\u30ff]/

/**
 * Những chỗ cắt được mà không đứt giữa từ tiếng Nhật: sau dấu câu (0), sau đuôi vế câu (1), sau trợ từ (2),
 * luôn với điều kiện chữ kế tiếp là kanji hoặc katakana. Trả về [[vị trí, hạng]].
 */
function jaBreaks(text) {
  const out = []
  for (let i = 1; i < text.length; i++) {
    if (/[。！？!?、，,…」』）]/.test(text[i])) continue
    const before = text.slice(0, i)
    if (/[。！？!?、，,…]$/.test(before)) out.push([i, 0])
    else if (!/[\u4e00-\u9fff\u30a1-\u30fa]/.test(text[i])) continue
    else if (/(?:けど|けれど|から|ので|のに|たら|なら|れば|って|し|て|が|ね|よ)$/.test(before)) out.push([i, 1])
    else if (/[はをにでともへや]$/.test(before)) out.push([i, 2])
  }
  return out
}

const VI_EN_COMPOUND_PREFIX = new Set(['vậy', 'thế', 'nhưng', 'cho', 'bởi', 'mặc', 'dù', 'ngay', 'chẳng'])

function splitRunOnClause(clauseText, targetUnits, hardMaxUnits, isCjk) {
  const clean = String(clauseText || '').trim()
  if (!clean) return []
  const countFn = (s) =>
    isCjk
      ? s.replace(PUNCT_STRIP_RE, '').length
      : s.split(/\s+/).filter(Boolean).length

  // Give natural punctuation-terminated clauses a +2 unit grace margin before splitting mid-phrase
  const graceMax = /[，、；。！？,;:!?.]["”’')]*$/.test(clean) ? hardMaxUnits + 2 : hardMaxUnits
  if (countFn(clean) <= graceMax) return [clean]

  if (!isCjk) {
    const words = clean.split(/\s+/).filter(Boolean)
    if (words.length <= graceMax) return [clean]
    const mid = Math.min(targetUnits, Math.ceil(words.length / 2))
    const lo = Math.max(4, Math.floor(words.length * 0.34))
    const hi = Math.min(words.length - 4, Math.ceil(words.length * 0.68))
    let bestSplit = mid
    let bestDist = 999
    for (let i = lo; i <= hi; i++) {
      const wNorm = words[i].toLowerCase().replace(/[^\p{L}]/gu, '')
      if (VI_EN_BREAK_WORDS.has(wNorm)) {
        const prevNorm = words[i - 1].toLowerCase().replace(/[^\p{L}]/gu, '')
        const candidateIdx = VI_EN_COMPOUND_PREFIX.has(prevNorm) && i - 1 >= 3 ? i - 1 : i
        const d = Math.abs(candidateIdx - mid)
        if (d < bestDist) {
          bestDist = d
          bestSplit = candidateIdx
        }
      }
    }
    const left = words.slice(0, bestSplit).join(' ')
    const right = words.slice(bestSplit).join(' ')
    return [
      ...splitRunOnClause(left, targetUnits, hardMaxUnits, false),
      ...splitRunOnClause(right, targetUnits, hardMaxUnits, false),
    ]
  }

  if (KANA_RE.test(clean)) {
    const mid = clean.length / 2
    const cost = ([pos, rank]) => Math.abs(pos - mid) + 2 * rank
    const [best] = jaBreaks(clean)
      .filter(([pos]) => pos >= clean.length * 0.25 && pos <= clean.length * 0.75)
      .sort((a, b) => cost(a) - cost(b))
    if (!best) return [clean] // thà dài một chút còn hơn đứt giữa từ
    return [clean.slice(0, best[0]), clean.slice(best[0])].flatMap((part) =>
      splitRunOnClause(part, targetUnits, hardMaxUnits, true)
    )
  }

  // CJK run-on clause without punctuation
  const chars = Array.from(clean)
  if (chars.length <= hardMaxUnits) return [clean]
  const mid = Math.min(targetUnits, Math.ceil(chars.length / 2))
  const lo = Math.max(4, Math.floor(chars.length * 0.34))
  const hi = Math.min(chars.length - 4, Math.ceil(chars.length * 0.68))
  let bestIdx = mid
  for (const tok of CJK_BREAK_TOKENS) {
    const pos = clean.indexOf(tok, lo)
    if (pos >= lo && pos <= hi) {
      bestIdx = pos
      break
    }
  }
  const left = clean.slice(0, bestIdx).trim()
  const right = clean.slice(bestIdx).trim()
  return [
    ...splitRunOnClause(left, targetUnits, hardMaxUnits, true),
    ...splitRunOnClause(right, targetUnits, hardMaxUnits, true),
  ]
}

export function splitTextIntoScreenSafeClauses(text, { targetUnits = 11, hardMaxUnits = 15, isCjk = null } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const useCjk = isCjk !== null ? isCjk : CJK_DETECT_RE.test(clean)
  const unitCount = (s) =>
    useCjk
      ? String(s || '').replace(PUNCT_STRIP_RE, '').length
      : String(s || '').split(/\s+/).filter(Boolean).length

  if (unitCount(clean) <= hardMaxUnits) {
    // Also split if there are >= 2 full sentences (。！？.!?) and total length is already long (>= 75% of hardMax)
    const hasInnerSentenceEnd = /[。！？.!?]\s*[^\s。！？.!?]/.test(clean)
    if (!hasInnerSentenceEnd || unitCount(clean) < Math.ceil(hardMaxUnits * 0.72)) {
      return [clean]
    }
  }

  const rawPieces =
    clean.match(/[^。！？；，、.!?;:—–]+[。！？；，、.!?;:—–"”’')]*/g)?.map((p) => p.trim()).filter(Boolean) || [clean]

  const expanded = []
  for (const p of rawPieces) {
    expanded.push(...splitRunOnClause(p, targetUnits, hardMaxUnits, useCjk))
  }

  const merged = []
  for (const piece of expanded) {
    if (!merged.length) {
      merged.push(piece)
      continue
    }
    const prev = merged[merged.length - 1]
    const prevU = unitCount(prev)
    const curU = unitCount(piece)
    const prevEndsStrong = /[。！？.!?]["”’')]*$/.test(prev)
    const prevEndsPunct = /[。！？；，、.!?;:,]["”’')]*$/.test(prev)
    const minStrongCard = useCjk ? 7 : 5

    if (prevU + curU <= targetUnits && !(prevEndsStrong && prevU >= minStrongCard)) {
      merged[merged.length - 1] = useCjk ? `${prev}${piece}` : `${prev} ${piece}`.replace(/\s+/g, ' ')
    } else if (!prevEndsPunct && curU <= (useCjk ? 3 : 2) && prevU + curU <= hardMaxUnits + 2) {
      merged[merged.length - 1] = useCjk ? `${prev}${piece}` : `${prev} ${piece}`.replace(/\s+/g, ' ')
    } else {
      merged.push(piece)
    }
  }
  return merged.filter(Boolean)
}

function splitSourceRoughlyIntoK(srcText, k) {
  const clean = String(srcText || '').trim()
  if (!clean || k <= 1) return [clean]
  const isCjk = CJK_DETECT_RE.test(clean)
  const pieces =
    clean.match(/[^。！？；，、.!?;:—–]+[。！？；，、.!?;:—–]*/g)?.map((x) => x.trim()).filter(Boolean) || [clean]
  if (pieces.length === k) return pieces
  const spots = isCjk
    ? KANA_RE.test(clean)
      ? jaBreaks(clean).map(([pos]) => pos)
      : [...clean.matchAll(/[。！？；，、!?;,](?![。！？；，、!?;,]|$)/g)].map((m) => m.index + 1)
    : []
  if (spots.length >= k - 1) {
    const cuts = [0]
    for (let i = 1; i < k; i++) {
      const want = (i * clean.length) / k
      const free = spots.filter((pos, at) => pos > cuts[i - 1] && spots.length - at >= k - i)
      cuts.push(free.sort((a, b) => Math.abs(a - want) - Math.abs(b - want))[0])
    }
    return cuts.map((from, i) => clean.slice(from, cuts[i + 1]).trim())
  }
  if (isCjk) {
    const chars = Array.from(clean)
    const out = []
    for (let i = 0; i < k; i++) {
      const a = Math.round((i * chars.length) / k)
      const b = Math.round(((i + 1) * chars.length) / k)
      out.push(chars.slice(a, Math.max(a + 1, b)).join('').trim())
    }
    return out
  }
  const words = clean.split(/\s+/).filter(Boolean)
  const out = []
  for (let i = 0; i < k; i++) {
    const a = Math.round((i * words.length) / k)
    const b = Math.round(((i + 1) * words.length) / k)
    out.push(words.slice(a, Math.max(a + 1, b)).join(' ').trim())
  }
  return out
}

function collapseClausesToMaxCount(clauses, maxCount, isCjk) {
  const list = [...clauses]
  while (list.length > maxCount && list.length > 1) {
    let bestIdx = 0
    let bestLen = Infinity
    for (let i = 0; i < list.length - 1; i++) {
      const combinedLen = list[i].length + list[i + 1].length
      if (combinedLen < bestLen) {
        bestLen = combinedLen
        bestIdx = i
      }
    }
    const sep = isCjk ? '' : ' '
    list.splice(bestIdx, 2, `${list[bestIdx]}${sep}${list[bestIdx + 1]}`.trim())
  }
  return list
}

/**
 * Tiếng Nhật để động từ và phủ định ở cuối câu: câu bị bộ dò giọng chặt đôi mà dịch từng nửa thì sai nghĩa.
 * Nối lại khi nửa đầu còn dang dở và hai nửa sát nhau.
 */
export function joinBrokenJapaneseMobile(segments = []) {
  const out = []
  for (const seg of segments) {
    const prev = out[out.length - 1]
    const text = String(seg.source_text || '').trim()
    if (
      prev &&
      KANA_RE.test(prev.source_text + text) &&
      prev.gender === seg.gender &&
      seg.start - prev.end <= 0.35 &&
      seg.end - prev.start <= 6.5 &&
      bareText(prev.source_text + text).length <= 34 &&
      (seg.start - prev.end <= 0.03
        ? !/[。！？!?]$/.test(prev.source_text)
        : /(?:[、，はがをにへ]|なくて|たら|なら|れば|ので)$/.test(prev.source_text))
    ) {
      prev.source_text += text
      prev.end = seg.end
    } else {
      out.push({ ...seg, source_text: text })
    }
  }
  return out
}

export function splitLongSourceSegmentsMobile(segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) return segments
  const out = []
  for (const seg of segments) {
    const src = String(seg.source_text || '').trim()
    const dur = Math.max(0.2, (seg.end || 0) - (seg.start || 0))
    const isCjk = CJK_DETECT_RE.test(src)
    // Cùng một ý, tiếng Nhật cần gấp rưỡi số chữ của tiếng Trung
    const isJa = KANA_RE.test(src)
    const targetUnits = isJa ? 22 : isCjk ? 13 : 10
    const hardMaxUnits = isJa ? 34 : isCjk ? 19 : 14
    const maxAllowedParts = Math.max(1, Math.floor((dur + 0.02) / 0.55))

    if (!src || maxAllowedParts <= 1) {
      out.push({ ...seg })
      continue
    }

    let clauses = splitTextIntoScreenSafeClauses(src, { targetUnits, hardMaxUnits, isCjk })
    if (clauses.length <= 1) {
      out.push({ ...seg })
      continue
    }
    clauses = collapseClausesToMaxCount(clauses, maxAllowedParts, isCjk)
    if (clauses.length <= 1) {
      out.push({ ...seg })
      continue
    }

    const gap = 0.02
    const usableDur = Math.max(0.25 * clauses.length, dur - gap * (clauses.length - 1))
    const weights = clauses.map((c) => {
      const u = isCjk ? c.replace(PUNCT_STRIP_RE, '').length : c.split(/\s+/).filter(Boolean).length
      return Math.max(2, u) + (/[。！？.!?]$/.test(c) ? 1.1 : 0.3)
    })
    const totalW = weights.reduce((a, b) => a + b, 0)
    let cursor = seg.start

    clauses.forEach((clause, idx) => {
      const isLast = idx === clauses.length - 1
      const partDur = usableDur * (weights[idx] / totalW)
      const partEnd = isLast ? seg.end : Math.min(seg.end - 0.18 * (clauses.length - 1 - idx), cursor + partDur)
      out.push({
        ...seg,
        id: idx === 0 ? seg.id : Math.random().toString(36).slice(2, 10),
        start: Number(cursor.toFixed(3)),
        end: Number(Math.max(cursor + 0.22, partEnd).toFixed(3)),
        source_text: clause,
        vi_text: '',
        tts_file: null,
        tts_duration: 0,
        applied_tempo: 1.0,
        overflow: false,
      })
      cursor = partEnd + gap
    })
  }
  return out.map((s, idx) => ({ ...s, index: idx + 1 }))
}

export function splitOversizedTranslatedSegmentsMobile(segments = [], targetLanguage = 'vi') {
  if (!Array.isArray(segments) || segments.length === 0) return segments
  const tgt = (targetLanguage || 'vi').toLowerCase()
  const isCjk = tgt === 'zh' || tgt === 'ja'
  const targetUnits = isCjk ? 16 : 11
  const hardMaxUnits = isCjk ? 24 : 15

  const out = []
  for (const seg of segments) {
    const vi = String(seg.vi_text || '').trim()
    const dur = Math.max(0.2, (seg.end || 0) - (seg.start || 0))
    const units = countTargetUnits(vi, tgt)
    const charTriggered = !isCjk && vi.length > 78
    const maxAllowedParts = Math.max(1, Math.floor((dur + 0.02) / 0.55))

    if (!vi || (units <= hardMaxUnits && !charTriggered) || maxAllowedParts <= 1) {
      out.push({ ...seg })
      continue
    }

    let viClauses = splitTextIntoScreenSafeClauses(vi, { targetUnits, hardMaxUnits, isCjk })
    if (viClauses.length <= 1) {
      out.push({ ...seg })
      continue
    }
    viClauses = collapseClausesToMaxCount(viClauses, maxAllowedParts, isCjk)
    if (viClauses.length <= 1) {
      out.push({ ...seg })
      continue
    }

    const srcParts = splitSourceRoughlyIntoK(seg.source_text, viClauses.length)
    const gap = 0.02
    const usableDur = Math.max(0.25 * viClauses.length, dur - gap * (viClauses.length - 1))
    const weights = viClauses.map(
      (c) => Math.max(2, countTargetUnits(c, tgt)) + (/[。！？.!?]$/.test(c) ? 1.1 : 0.3)
    )
    const totalW = weights.reduce((a, b) => a + b, 0)
    let cursor = seg.start

    viClauses.forEach((clause, idx) => {
      const isLast = idx === viClauses.length - 1
      const partDur = usableDur * (weights[idx] / totalW)
      const partEnd = isLast ? seg.end : Math.min(seg.end - 0.18 * (viClauses.length - 1 - idx), cursor + partDur)
      out.push({
        ...seg,
        id: idx === 0 ? seg.id : Math.random().toString(36).slice(2, 10),
        start: Number(cursor.toFixed(3)),
        end: Number(Math.max(cursor + 0.22, partEnd).toFixed(3)),
        source_text: srcParts[idx] || seg.source_text || '',
        vi_text: clause,
        tts_file: null,
        tts_duration: 0,
        applied_tempo: 1.0,
        overflow: false,
        _tts_sig: '',
      })
      cursor = partEnd + gap
    })
  }
  return out.map((s, idx) => ({ ...s, index: idx + 1 }))
}

// ---------------------------------------------------------------------------
// 1. Standalone Mobile Speech-to-Text (Gemini Audio / OpenAI / On-Device Whisper WASM)
// ---------------------------------------------------------------------------
let whisperWorker = null

async function getOnDeviceWhisperPipeline(onProgress) {
  return (slice, opts) =>
    new Promise((resolve, reject) => {
      const worker = (whisperWorker ||= new Worker(new URL('./whisperWorker.js', import.meta.url), { type: 'module' }))
      let timer
      const fail = (msg) => {
        clearTimeout(timer)
        worker.terminate()
        whisperWorker = null
        reject(new Error(msg))
      }
      const arm = () => {
        clearTimeout(timer)
        timer = setTimeout(() => fail('Bộ nghe giọng Offline không phản hồi. Hãy nhập khóa Gemini trong Cài đặt.'), 90_000)
      }
      arm()
      worker.onmessage = ({ data }) => {
        if (data.progress != null) {
          arm()
          onProgress?.(`Đang tải mô hình nghe giọng Offline (${data.progress}%)...`)
          return
        }
        if (data.error) return fail(data.error)
        clearTimeout(timer)
        resolve({ text: data.text })
      }
      worker.onerror = (e) => fail(e?.message || 'Không khởi động được bộ nghe giọng Offline.')
      worker.postMessage({ slice, opts })
    })
}

// Bản JS của detect_text_language trong backend/services/stt_service.py
export function detectTextLanguage(text) {
  const count = (re) => (text.match(re) || []).length
  const kana = count(/[\u3040-\u30ff]/g)
  const hangul = count(/[\uac00-\ud7af]/g)
  const han = count(/[\u4e00-\u9fff]/g)
  const latin = count(/[A-Za-z]{2,}/g)
  if (latin >= 3 && latin > kana + hangul + han) return 'en'
  if (hangul > kana + han) return 'ko'
  if (kana && kana >= 0.1 * (kana + han)) return 'ja'
  return han ? 'zh' : null
}

function describeSttError(err) {
  const msg = String(err?.message || err)
  const why = /HTTP (400|401|403)\b/.test(msg)
    ? 'Khóa Gemini không dùng được. Vào Cài đặt kiểm tra hoặc nhập khóa mới.'
    : /HTTP 429/.test(msg)
      ? 'Khóa Gemini đã hết lượt dùng. Đợi một lúc rồi bấm Tách lời lại.'
      : 'Không kết nối được máy chủ nghe giọng. Kiểm tra mạng rồi bấm Tách lời lại.'
  return `${why} (${msg.slice(0, 90)})`
}

/** Gom các đoạn thành lô, mỗi lô tối đa `maxClips` đoạn và `maxSec` giây. */
function packClips(clips, maxClips, maxSec) {
  const batches = []
  let sec = Infinity
  for (const c of clips) {
    const dur = Math.max(0.2, (c.end || 0) - (c.start || 0))
    if (sec + dur > maxSec || batches[batches.length - 1].length >= maxClips) {
      batches.push([])
      sec = 0
    }
    batches[batches.length - 1].push(c)
    sec += dur
  }
  return batches
}

/**
 * Đoạn không ra lời thường là mảnh của một câu bị nhạc cắt rời, nghe riêng thì không ai hiểu.
 * Gom các đoạn sát nhau có mảnh như vậy thành cụm để nghe lại cả câu; quá 5 giây thì tách ở khoảng lặng dài nhất.
 */
export function brokenSentences(islands, heardStarts) {
  const gap = (list, i) => list[i].start - list[i - 1].end
  const fit = (list) => {
    if (list.length < 2 || list[list.length - 1].end - list[0].start <= 5) return [list]
    let cut = 1
    for (let i = 2; i < list.length; i++) if (gap(list, i) > gap(list, cut)) cut = i
    return [...fit(list.slice(0, cut)), ...fit(list.slice(cut))]
  }
  // Câu đã nghe trọn thì để yên, trừ khi mảnh dính liền vào nó
  const whole = (isl) => heardStarts.has(isl.start) && isl.end - isl.start >= 2
  const chains = []
  let voice = null
  for (const isl of [...islands].sort((a, b) => a.start - b.start)) {
    const last = chains[chains.length - 1]
    const own = isl.faint || !heardStarts.has(isl.start) ? null : isl.gender // giọng của mảnh mờ đo không chắc
    const prev = last?.[last.length - 1]
    const reach = prev && (whole(prev) || whole(isl)) ? 0.15 : 0.7
    if (prev && isl.start - prev.end <= reach && !(own && voice && own !== voice)) {
      last.push(isl)
      voice = own || voice
    } else {
      chains.push([isl])
      voice = own
    }
  }
  return chains.flatMap(fit).filter((list) => {
    const mute = list.filter((isl) => !heardStarts.has(isl.start))
    return list.length > 1 ? mute.length > 0 : mute.some((isl) => !isl.faint && isl.end - isl.start >= 0.45)
  })
}

/**
 * Lượt nghe phụ lấy cả những đoạn gần như chỉ có nhạc, nên phải lọc lời bịa: quá dày hay quá thưa so với thời lượng,
 * khác thứ tiếng của video, lặp đi lặp lại, hoặc chép lại câu ngay cạnh.
 */
export function believableFaint(faint, main) {
  const lang = detectTextLanguage(main.map((s) => s.source_text).join(' '))
  const times = new Map()
  for (const s of faint) times.set(bareText(s.source_text), (times.get(bareText(s.source_text)) || 0) + 1)
  return faint.filter((s) => {
    const text = bareText(s.source_text)
    const own = detectTextLanguage(s.source_text)
    const dur = s.end - s.start
    if (text.length < 2 || times.get(text) >= 3 || isTooDense(s)) return false
    if (lang && own !== lang && !(lang === 'ja' && own === 'zh')) return false
    if (dur > 2.5 && text.length < 0.8 * dur) return false
    const near = main.filter((m) => m.start < s.end + 1.5 && m.end > s.start - 1.5)
    return !near.some((m) => sharedChars(text, bareText(m.source_text)) >= 0.8 * text.length)
  })
}

/** Hơn 12 chữ Hán mỗi giây là nhanh hơn người nói được. */
function isTooDense(seg) {
  const units = (String(seg.source_text || '').match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length
  return units >= 10 && units / Math.max(0.2, seg.end - seg.start) > 12
}

// \W trong JavaScript coi chữ Hán, Nhật, Hàn là ký hiệu nên phải lọc theo \p{L}
export const bareText = (text) => String(text || '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()

/** Số chữ chung theo đúng thứ tự (dãy con chung dài nhất). */
export function sharedChars(a, b) {
  let row = new Array(b.length + 1).fill(0)
  for (const ch of a) {
    const next = [0]
    for (let j = 1; j <= b.length; j++) next[j] = ch === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1])
    row = next
  }
  return row[b.length]
}

const overlapSec = (a, b) => Math.min(a.end, b.end) - Math.max(a.start, b.start)

/** Chữ trên hình có đúng là phụ đề của lời đang nói không. Cùng tiêu chí với _captions_match_speech ở backend. */
export function captionsMatchSpeech(audioSegs, ocrSegs) {
  let heard = 0
  let shared = 0
  let lines = 0
  const shown = new Map()
  for (const a of audioSegs) {
    const near = ocrSegs.filter((o) => overlapSec(a, o) > 0.1)
    const text = bareText(a.source_text)
    if (!near.length || !text) continue
    lines++
    heard += text.length
    shared += sharedChars(text, near.map((o) => bareText(o.source_text)).join(''))
    near.forEach((o) => shown.set(o.id, bareText(o.source_text).length))
  }
  const shownTotal = [...shown.values()].reduce((x, y) => x + y, 0)
  return lines >= 4 && shared >= 0.6 * heard && shownTotal <= 1.6 * heard
}

/** Phụ đề đã khớp lời nói thì giữ đủ từng dòng; giọng nói chỉnh mốc giờ và bù câu không có phụ đề. */
export function captionsFirst(audioSegs, ocrSegs) {
  const nearest = (times, t) =>
    times.filter((x) => Math.abs(x - t) <= 0.3).sort((x, y) => Math.abs(x - t) - Math.abs(y - t))[0] ?? t
  const out = ocrSegs.map((o) => {
    const start = nearest(audioSegs.map((a) => a.start), o.start)
    const end = Math.max(start + 0.25, nearest(audioSegs.map((a) => a.end), o.end))
    return { ...o, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)) }
  })
  for (const a of audioSegs) {
    const covered = ocrSegs.reduce((sum, o) => sum + Math.max(0, overlapSec(a, o)), 0)
    if (covered >= 0.4 * (a.end - a.start)) continue
    const text = bareText(a.source_text)
    const near = ocrSegs
      .filter((o) => o.start < a.end + 1.5 && o.end > a.start - 1.5)
      .map((o) => bareText(o.source_text))
      .join('')
    if (text && sharedChars(text, near) < 0.7 * text.length) out.push({ ...a })
  }
  return out
}

export function alignAudioWithOcrMobile(audioSegs, ocrSegs) {
  if (!ocrSegs || !ocrSegs.length) return audioSegs
  if (!audioSegs || !audioSegs.length) return ocrSegs

  // Chữ trên hình có thể là tiêu đề, logo hoặc phụ đề tiếng khác: chỉ thay lời nghe được khi hai bên giống nhau
  const sameWords = (ocr, aSeg) => {
    const shown = ocr.map((o) => bareText(o.source_text)).join('')
    const heard = bareText(aSeg.source_text)
    return sharedChars(shown, heard) >= 0.5 * Math.min(shown.length, heard.length)
  }
  const usedOcr = new Set()
  const trusted = captionsMatchSpeech(audioSegs, ocrSegs)
  const fused = trusted ? captionsFirst(audioSegs, ocrSegs) : []

  for (const aSeg of trusted ? [] : audioSegs) {
    const aDur = Math.max(0.18, aSeg.end - aSeg.start)
    const strong = []
    for (const oSeg of ocrSegs) {
      if (usedOcr.has(oSeg.id)) continue
      const ov = Math.min(aSeg.end + 0.12, oSeg.end) - Math.max(aSeg.start - 0.12, oSeg.start)
      if (ov <= 0.14) continue
      const oDur = Math.max(0.18, oSeg.end - oSeg.start)
      if (ov / oDur >= 0.42 || ov / aDur >= 0.48) {
        strong.push(oSeg)
      }
    }
    strong.sort((x, y) => x.start - y.start)

    if (strong.length === 1) {
      const oSeg = strong[0]
      const aNorm = bareText(aSeg.source_text)
      const oNorm = bareText(oSeg.source_text)
      const ratio = oNorm.length / Math.max(1, aNorm.length)
      const copy = { ...aSeg }
      if (oNorm && ratio >= 0.50 && ratio <= 1.85 && sameWords([oSeg], aSeg)) {
        copy.source_text = String(oSeg.source_text || '').trim()
        usedOcr.add(oSeg.id)
      }
      fused.push(copy)
    } else if (strong.length >= 2 && strong.length <= 4 && sameWords(strong, aSeg)) {
      let curS = aSeg.start
      for (let i = 0; i < strong.length; i++) {
        const oSeg = strong[i]
        usedOcr.add(oSeg.id)
        const isLast = i === strong.length - 1
        let segE = aSeg.end
        if (!isLast) {
          const nxtO = strong[i + 1]
          const rawB = 0.5 * (oSeg.end + nxtO.start)
          const minB = curS + 0.20
          const maxB = Math.max(minB, aSeg.end - 0.20 * (strong.length - 1 - i))
          segE = Number(Math.max(minB, Math.min(maxB, rawB)).toFixed(3))
        }
        fused.push({
          ...aSeg,
          id: Math.random().toString(36).slice(2, 10),
          start: Number(curS.toFixed(3)),
          end: Number(Math.max(curS + 0.18, segE).toFixed(3)),
          source_text: String(oSeg.source_text || aSeg.source_text || '').trim(),
          vi_text: '',
        })
        curS = Number((segE + 0.02).toFixed(3))
      }
    } else {
      fused.push({ ...aSeg })
    }
  }

  fused.sort((a, b) => a.start - b.start || a.end - b.end)
  const cleaned = []
  for (const s of fused) {
    if (!String(s.source_text || '').trim()) continue
    const sc = { ...s }
    if (cleaned.length > 0 && sc.start < cleaned[cleaned.length - 1].end + 0.015) {
      sc.start = Number((cleaned[cleaned.length - 1].end + 0.02).toFixed(3))
      sc.end = Number(Math.max(sc.start + 0.18, sc.end).toFixed(3))
    }
    sc.index = cleaned.length + 1
    cleaned.push(sc)
  }
  return cleaned
}

export async function transcribeIslandsMobile({
  pcm16k = null,
  loadFallbackPcm = null,
  readWavBatch = null,
  nativeGeminiAudioBatch = null,
  islands,
  language = 'zh',
  settings = {},
  nativeHttp,
  onProgress,
  onMissing = null,
}) {
  const sr = 16000
  const geminiKey = (settings.gemini_api_key || '').trim()
  const geminiModel = (settings.gemini_model || 'gemini-3.5-flash-lite').trim()
  if (!islands || islands.length === 0) return []

  const getWavBase64List = async (chunkIslands) => {
    if (typeof readWavBatch === 'function') {
      return readWavBatch(chunkIslands)
    }
    return chunkIslands.map((isl) => {
      const i0 = Math.max(0, Math.floor(isl.start * sr))
      const i1 = Math.min(pcm16k.length, Math.ceil(isl.end * sr))
      return uint8ToBase64(encodeWav16BitMono(pcm16k.subarray(i0, i1), sr))
    })
  }

  // Đoạn `faint`: tiếng nhỏ dưới nhạc, chỉ Gemini mới phân biệt được lời với nhạc nên không đưa cho Whisper
  const faintIslands = islands.filter((isl) => isl.faint)
  islands = islands.filter((isl) => !isl.faint)
  let failedIslands = [...islands]
  let givenUp = 0 // số đoạn bỏ luôn, vẫn phải báo cho người dùng
  let whisperAnyway = false
  const geminiSegments = []
  let sttError = null
  // Khóa sai, bị từ chối hoặc hết lượt trong ngày: thử lại hay chia nhỏ lô đều vô ích
  const isFatal = (e) => /HTTP (400|401|403)\b/.test(String(e?.message))
  const isRateLimit = (e) => /HTTP 429\b/.test(String(e?.message))
  const isDailyQuota = (e) => /PerDay/i.test(String(e?.message || ''))

  // Tier 1: Turbo 4-Worker Native ADTS AAC 16kHz Batch
  // Giới hạn an toàn tối đa 56 cụm HOẶC ~120s âm thanh/lô để giảm mạnh bão 429 trên video 1 tiếng
  // mà vẫn giữ độ chính xác đánh số idx tuyệt đối (không trôi số, không cụt JSON).
  if (geminiKey) {
    const validIslands = islands.filter((isl) => (isl.end - isl.start) >= 0.16)
    const useNativeAacBatch = typeof nativeGeminiAudioBatch === 'function'
    // Lô càng dài Gemini càng dễ bỏ đoạn hoặc lệch số; chỉ video rất dài mới cần lô lớn để đỡ tốn lượt gọi
    const maxClips = validIslands.length >= 240 ? 56 : 28
    const batchSize = useNativeAacBatch ? Math.max(10, Math.min(maxClips, Math.ceil(validIslands.length / 4))) : 18
    const maxBatchAudioSec = useNativeAacBatch ? 120 : 70
    const batches = [
      ...packClips(validIslands, batchSize, maxBatchAudioSec),
      ...packClips(faintIslands, batchSize, maxBatchAudioSec),
    ]

    const promptHeader =
      `Transcribe EVERY numbered audio clip VERBATIM in its ORIGINAL spoken language (${language === 'auto' ? 'detect it' : `probably ${language}, but follow the audio`}).\n` +
      '- Do NOT translate into another language. Do NOT invent or summarize words.\n' +
      '- Use the normal script of that language: Japanese in kanji + kana, Korean in Hangul. Never romaji, pinyin or another language.\n' +
      '- Write only the words heard INSIDE each clip, never words of the clip before or after it. A clip may stop mid-sentence: write just that part, without a final full stop.\n' +
      '- Return one item for EVERY idx, also when "text" is "".\n' +
      '- Write swearing and intimate words exactly as spoken: never censor them, never use ***.\n' +
      '- Keep short spoken interjections accurate (e.g. 啊, 嗯, 好的, 二哥, はい, yeah).\n' +
      '- Clips are consecutive lines from the same speaker/video so keep character names & terms consistent.\n' +
      '- If a clip contains ONLY background music/SFX/silence with NO human voice, set "text" to "".\n' +
      'Return ONLY a valid JSON array: [{"idx": 0, "text": "..."}].'

    const faintPrompt =
      promptHeader +
      '\nThese clips are mostly background music or noise. Write text ONLY where you clearly hear a person talking; for singing, music, noise or doubt "text" must be "". Never guess.'

    const transcribeChunkGroup = async (chunkIslands) => {
      const promptText = chunkIslands[0]?.faint ? faintPrompt : promptHeader
      const statusCb = (statusMsg) =>
        onProgress?.(
          Math.min(76, Math.round(22 + (completedBatches / Math.max(1, batches.length)) * 54)),
          statusMsg
        )

      let rawOut = ''
      if (useNativeAacBatch) {
        rawOut = await executeGeminiWithChain(
          geminiModel,
          (modelId) =>
            nativeGeminiAudioBatch({
              modelId,
              promptText,
              slices: chunkIslands.map((c) => ({ start: c.start, end: c.end })),
            }),
          statusCb
        )
      } else {
        const wavB64List = await getWavBase64List(chunkIslands)
        const parts = [{ text: promptText }]
        chunkIslands.forEach((isl, localIdx) => {
          const dur = Math.max(0.2, (isl.end || 0) - (isl.start || 0)).toFixed(1)
          parts.push({ text: `Clip idx=${localIdx} (${dur}s):` })
          parts.push({
            inlineData: {
              mimeType: 'audio/wav',
              data: wavB64List[localIdx],
            },
          })
        })
        rawOut = await callGeminiHttp(
          nativeHttp,
          geminiKey,
          geminiModel,
          [{ role: 'user', parts }],
          statusCb
        )
      }
      const parsed = extractJsonArray(rawOut)
      const outSegs = []
      for (const item of parsed) {
        const idx = Number(item.idx)
        const txt = String(item.text || '').trim()
        if (
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < chunkIslands.length &&
          txt &&
          !/(字幕|谢谢观看|ご視聴ありがとう|thanks for watching)/i.test(txt)
        ) {
          const isl = chunkIslands[idx]
          outSegs.push({
            ...isl,
            id: Math.random().toString(36).slice(2, 10),
            index: 0,
            start: isl.start,
            end: isl.end,
            source_text: txt,
            vi_text: '',
          })
        }
      }
      return outSegs
    }

    const batchResults = new Array(batches.length)
    const unrecoveredIslands = []
    const blocked = new Set() // Gemini không chịu trả lời riêng các đoạn này (thường do lời nhạy cảm)
    let halvings = 40
    let completedBatches = 0
    const baseConcurrency = Math.min(4, batches.length)
    let anySucceeded = false
    let succeededBatches = 0
    let seen429 = false
    let offline = false // cả lượt thử đầu không tới được Gemini: chạy tiếp các lô còn lại chỉ tốn hàng chục phút

    // Gemini có trả lời nhưng rỗng hoặc hỏng: bị chặn hoặc bị cụt, không phải mất mạng
    const isNoAnswer = (err) => /JSON/.test(String(err?.message)) && !/HTTP \d/.test(String(err?.message))

    const runBatchIsolated = async (chunkIslands) => {
      try {
        const res = await transcribeChunkGroup(chunkIslands)
        anySucceeded = true
        succeededBatches++
        return res
      } catch (err) {
        if (isRateLimit(err)) seen429 = true
        if (chunkIslands[0]?.faint && validIslands.length) return [] // nghe thêm được thì tốt, không được thì thôi
        sttError = err
        if (!anySucceeded && !/HTTP \d/.test(String(err?.message)) && !isNoAnswer(err)) offline = true
        // Không chia đôi lô khi gặp HTTP 429 (tránh nhân đôi số request và kéo dài thời gian chờ);
        // chỉ chia đôi khi lỗi JSON/cụt câu/5xx để nghe kỹ lại từng nửa.
        return listenInHalves(chunkIslands, err, true)
      }
    }

    // Một đoạn bị chặn làm hỏng câu trả lời của cả lô: chia đôi dần tới khi chỉ còn đúng đoạn đó, các đoạn khác vẫn có lời
    const listenInHalves = async (clips, err, first = false) => {
      const noAnswer = isNoAnswer(err)
      const splittable = noAnswer ? clips.length > 1 : first && clips.length > 6
      if (!splittable || halvings-- <= 0 || isFatal(err) || isRateLimit(err) || offline) {
        console.warn('Gemini audio batch isolated fallback:', err)
        unrecoveredIslands.push(...clips)
        if (noAnswer && clips.length === 1) blocked.add(clips[0].start)
        return []
      }
      const mid = Math.ceil(clips.length / 2)
      const res = []
      for (const half of [clips.slice(0, mid), clips.slice(mid)]) {
        try {
          res.push(...(await transcribeChunkGroup(half)))
          anySucceeded = true
        } catch (halfErr) {
          if (isRateLimit(halfErr)) seen429 = true
          res.push(...(await listenInHalves(half, halfErr)))
        }
      }
      return res
    }

    // Hàng đợi chung tự động chia việc (work-stealing) + tự nâng 4 -> 6 luồng HTTP/2 trên video dài khi mạng mượt
    let doneClipsTotal = 0
    let nextBatchIdx = 0
    let extraSpawned = false
    const workerPromises = []
    const shouldAbortRemaining = () =>
      offline || Boolean(sttError && (isFatal(sttError) || isDailyQuota(sttError)))

    const sttWorker = async (isExtraWorker = false) => {
      while (nextBatchIdx < batches.length) {
        if (isExtraWorker && (seen429 || shouldAbortRemaining())) return
        const bIdx = nextBatchIdx++
        if (bIdx >= batches.length) break
        if (shouldAbortRemaining()) {
          if (!batches[bIdx][0].faint) unrecoveredIslands.push(...batches[bIdx])
        } else {
          batchResults[bIdx] = await runBatchIsolated(batches[bIdx])
          if (
            !extraSpawned &&
            useNativeAacBatch &&
            batches.length > 5 &&
            succeededBatches >= 2 &&
            !seen429 &&
            !shouldAbortRemaining()
          ) {
            extraSpawned = true
            const extraCount = Math.min(2, batches.length - nextBatchIdx)
            for (let e = 0; e < extraCount; e++) {
              workerPromises.push(sttWorker(true))
            }
          }
        }
        completedBatches++
        doneClipsTotal += batches[bIdx].length
        onProgress?.(
          Math.round(22 + (completedBatches / batches.length) * 56),
          `Đang nghe AI Turbo AAC 16kHz (${doneClipsTotal}/${validIslands.length + faintIslands.length} cụm thoại)...`
        )
      }
    }

    for (let w = 0; w < baseConcurrency; w++) {
      workerPromises.push(sttWorker(false))
    }
    while (workerPromises.length > 0) {
      const snapshot = workerPromises.splice(0, workerPromises.length)
      await Promise.all(snapshot)
    }
    const heard = batchResults.flat().filter(Boolean)
    const faintHeard = heard.filter((s) => s.faint)
    geminiSegments.push(...heard.filter((s) => !s.faint))

    geminiSegments.push(...believableFaint(faintHeard, geminiSegments).map(({ faint: _faint, ...seg }) => seg))

    // Lô chạy xong mà vẫn có đoạn trống: nghe lại cả cụm quanh nó, theo nhóm nhỏ vì nhiều đoạn một lúc Gemini hay bỏ sót
    const failedStarts = new Set(unrecoveredIslands.map((s) => s.start))
    const heardStarts = new Set(geminiSegments.map((s) => s.start))
    const windows = brokenSentences([...validIslands, ...faintIslands].filter((isl) => !failedStarts.has(isl.start)), heardStarts)
      .slice(0, 96)
      .map((parts) => {
        const { faint: _faint, ...first } = parts.find((p) => heardStarts.has(p.start)) || parts.find((p) => !p.faint) || parts[0]
        return { ...first, start: parts[0].start, end: parts[parts.length - 1].end }
      })
    if (geminiSegments.length > 0 && windows.length > 0 && !isFatal(sttError) && !isDailyQuota(sttError)) {
      onProgress?.(79, `Đang nghe kỹ lại ${windows.length} chỗ chưa rõ lời...`)
      const groups = packClips(windows, 8, 40)
      for (let i = 0; i < groups.length; i += 4) {
        const again = (await Promise.all(groups.slice(i, i + 4).map((g) => transcribeChunkGroup(g).catch(() => [])))).flat()
        if (!again.length) break // cả lượt đều trống thì đúng là nhạc
        for (const seg of again) {
          const inside = geminiSegments.filter((s) => s.start >= seg.start - 0.01 && s.end <= seg.end + 0.01)
          const old = bareText(inside.map((s) => s.source_text).join(''))
          const now = bareText(seg.source_text)
          // Chỉ thay khi nghe thêm được chữ mà vẫn giữ những gì đã nghe
          if (now.length < old.length + 2 || sharedChars(old, now) < 0.6 * old.length || isTooDense(seg)) continue
          for (const s of inside) geminiSegments.splice(geminiSegments.indexOf(s), 1)
          geminiSegments.push(seg)
        }
      }
    }

    // Recovery pass: gom tối đa 48 cụm / 105s thoại (ít request hơn hẳn 24 cụm -> đỡ dính 429),
    // có cập nhật % thực từng lô, và dừng NGAY nếu hết lượt trong ngày / lỗi mạng / lượt 1 không cứu được cụm nào.
    let stillMissing = unrecoveredIslands.filter((s) => !blocked.has(s.start))
    for (let pass = 1; pass <= 2 && stillMissing.length > 0 && geminiSegments.length > 0 && !isFatal(sttError) && !isDailyQuota(sttError); pass++) {
      const basePct = 78 + pass * 3 // pass 1: 81%, pass 2: 84%
      onProgress?.(
        basePct,
        `Đang nghe bù ${stillMissing.length} cụm thoại còn sót (lượt ${pass})...`
      )
      // _geminiGlobalCooldownUntil đã giữ đúng Retry-After từ server nên chỉ nghỉ ngắn
      await new Promise((r) => setTimeout(r, 1500 * pass))
      const recMaxClips = useNativeAacBatch ? 48 : 16
      const recMaxAudioSec = useNativeAacBatch ? 105 : 65
      const recBatches = packClips(stillMissing, recMaxClips, recMaxAudioSec)

      const nextMissing = []
      const recWorkers = Math.min(3, recBatches.length)
      let nextRecIdx = 0
      let recDone = 0
      let recoveredInPass = 0
      let stopPass = false
      const recWorker = async () => {
        while (nextRecIdx < recBatches.length) {
          const i = nextRecIdx++
          if (i >= recBatches.length) break
          const sub = recBatches[i]
          if (stopPass) {
            nextMissing.push(...sub)
            recDone++
            continue
          }
          try {
            const recovered = await transcribeChunkGroup(sub)
            geminiSegments.push(...recovered)
            recoveredInPass += recovered.length
          } catch (recErr) {
            sttError = recErr
            nextMissing.push(...sub)
            if (isFatal(recErr) || isDailyQuota(recErr) || (recoveredInPass === 0 && !/HTTP \d/.test(String(recErr?.message)))) {
              stopPass = true
            }
          }
          recDone++
          onProgress?.(
            Math.min(basePct + 2, basePct + Math.round((recDone / recBatches.length) * 2)),
            `Đang nghe bù lô ${recDone}/${recBatches.length} (còn ${stillMissing.length} cụm, lượt ${pass})...`
          )
        }
      }
      await Promise.all(Array.from({ length: recWorkers }, () => recWorker()))
      stillMissing = nextMissing
      if (stopPass || recoveredInPass === 0) break
    }
    // Nghe cả lô, Gemini đôi khi chép luôn lời của đoạn kế bên: chữ dày quá mức người nói được thì hỏi lại riêng đoạn đó
    if (!seen429 && !isFatal(sttError)) {
      const crowded = geminiSegments.filter(isTooDense).slice(0, 12)
      for (let i = 0; i < crowded.length; i += 4) {
        await Promise.all(
          crowded.slice(i, i + 4).map(async (seg) => {
            const [alone] = await transcribeChunkGroup([{ start: seg.start, end: seg.end }]).catch(() => [])
            if (alone && alone.source_text.length < seg.source_text.length) seg.source_text = alone.source_text
          })
        )
      }
    }
    const refused = unrecoveredIslands.filter((s) => blocked.has(s.start))
    whisperAnyway = refused.length > 0
    failedIslands = stillMissing
    // If Gemini succeeded on >= 92% of clips, don't force a 75MB WASM download for a few pure-noise clips
    if (geminiSegments.length > 0 && failedIslands.length <= Math.max(2, Math.floor(validIslands.length * 0.08))) {
      givenUp = failedIslands.length
      failedIslands = []
    }
    // Trên video dài, nếu còn sót > 30 cụm do hết quota Gemini thì báo cảnh báo ngay thay vì
    // tự bắt điện thoại chạy whisper-tiny 30-50 phút với độ chính xác thấp hơn.
    if (geminiSegments.length > 0 && failedIslands.length > 30) {
      givenUp = failedIslands.length
      failedIslands = []
    }
    // Đoạn bị chặn chắc chắn có lời: bộ nghe trên máy không kiểm duyệt nên giao cho nó
    failedIslands = [...failedIslands, ...refused].sort((a, b) => a.start - b.start)
  }

  // Tier 2 (Zero-Key Free or Lazy Fallback for remaining failed clips): On-Device Whisper ONNX
  // Cắt trực tiếp đúng các cụm còn sót từ cache audio_16k.pcm thay vì giải mã lại cả video 1 tiếng!
  const fallbackSegments = []
  let activePcm16k = pcm16k
  // Mỗi lần chỉ giữ vài đoạn trong RAM: video 1 tiếng mà lấy hết một lượt là hơn 100MB qua cầu nối WebView
  const CLIP_CHUNK = 16
  let clipChunk = []
  let clipChunkStart = -1
  let canReadClips = typeof readWavBatch === 'function'

  const decodeWavB64ToFloat32 = (b64) => {
    if (!b64) return new Float32Array(0)
    const bin = atob(b64)
    const off = bin.length > 44 ? 44 : 0
    const count = Math.floor((bin.length - off) / 2)
    const out = new Float32Array(count)
    for (let k = 0; k < count; k++) {
      let v = bin.charCodeAt(off + k * 2) | (bin.charCodeAt(off + k * 2 + 1) << 8)
      if (v >= 0x8000) v -= 0x10000
      out[k] = v / 32768.0
    }
    return out
  }

  const readClip = async (i) => {
    if (!activePcm16k?.length && canReadClips) {
      const from = i - (i % CLIP_CHUNK)
      try {
        if (clipChunkStart !== from) {
          const want = failedIslands.slice(from, from + CLIP_CHUNK)
          const clipsB64 = await readWavBatch(want)
          if (!Array.isArray(clipsB64) || clipsB64.length !== want.length) throw new Error('thiếu đoạn âm thanh')
          clipChunk = clipsB64.map(decodeWavB64ToFloat32)
          clipChunkStart = from
        }
        return clipChunk[i - from]
      } catch (sliceErr) {
        console.warn('Direct WAV slice read failed, falling back to full PCM load:', sliceErr)
        canReadClips = false
      }
    }
    if (!activePcm16k?.length && typeof loadFallbackPcm === 'function') activePcm16k = await loadFallbackPcm()
    if (!activePcm16k?.length) throw new Error('Không đọc được âm thanh của video để nghe trên máy.')
    const i0 = Math.max(0, Math.floor(failedIslands[i].start * sr))
    const i1 = Math.min(activePcm16k.length, Math.ceil(failedIslands[i].end * sr))
    return activePcm16k.slice(i0, i1)
  }

  let unrecoveredAfterWhisper = failedIslands.length
  // Có khóa mà Gemini hỏng hẳn (khóa sai, hết lượt, mất mạng) thì báo lỗi ngay ở dưới,
  // không lẳng lặng bắt điện thoại chạy Whisper cho cả video
  if (failedIslands.length > 0 && (!geminiKey || geminiSegments.length > 0 || whisperAnyway)) {
    try {
      onProgress?.(failedIslands.length < islands.length ? 84 : 24, 'Đang chạy bộ nghe giọng Whisper trực tiếp trên thiết bị...')
      const asr = await getOnDeviceWhisperPipeline((msg) => onProgress?.(failedIslands.length < islands.length ? 85 : 26, msg))
      const langMap = { zh: 'chinese', ja: 'japanese', en: 'english', ko: 'korean' }
      let spoken = detectTextLanguage(geminiSegments.map((s) => s.source_text).join(' ')) || (langMap[language] ? language : null)
      if (!spoken) {
        // Ghép vài đoạn đầu cho đủ một cửa sổ 30 giây của Whisper rồi đoán một lần
        const parts = []
        let samples = 0
        for (let i = 0; i < Math.min(CLIP_CHUNK, failedIslands.length) && samples < sr * 24; i++) {
          parts.push(await readClip(i))
          samples += parts[i].length
        }
        const joined = new Float32Array(samples)
        let at = 0
        for (const p of parts) {
          joined.set(p, at)
          at += p.length
        }
        spoken = (await asr(joined, { detect: true })).text
      }
      const whisperLang = langMap[spoken]

      for (let i = 0; i < failedIslands.length; i++) {
        const isl = failedIslands[i]
        onProgress?.(
          Math.round(30 + ((i + 1) / Math.max(1, failedIslands.length)) * 48),
          `Đang nghe Offline câu ${i + 1}/${failedIslands.length}...`
        )
        const slice = await readClip(i)
        const out =
          slice.length < sr * 0.16
            ? null
            : await asr(slice, {
                language: whisperLang,
                task: 'transcribe',
              })
        unrecoveredAfterWhisper--
        const txt = String(out?.text || '').trim()
        if (!txt || /(字幕|谢谢观看|ご視聴ありがとう|thanks for watching)/i.test(txt)) continue
        fallbackSegments.push({
          ...isl,
          id: Math.random().toString(36).slice(2, 10),
          index: 0,
          start: isl.start,
          end: isl.end,
          source_text: txt,
          vi_text: '',
        })
      }
    } catch (whisperErr) {
      console.warn('Whisper fallback failed:', whisperErr)
      if (!geminiSegments.length) throw whisperErr
    }
  }
  if (givenUp + unrecoveredAfterWhisper > 0 && geminiSegments.length > 0) {
    onMissing?.(givenUp + unrecoveredAfterWhisper)
  }

  const all = [...geminiSegments, ...fallbackSegments]
  if (!all.length && sttError) throw new Error(describeSttError(sttError))
  all.sort((a, b) => a.start - b.start)
  const joined = joinBrokenJapaneseMobile(all)
  joined.forEach((s, idx) => {
    s.index = idx + 1
  })
  return joined
}

// ---------------------------------------------------------------------------
// 2. Standalone Context & Rhythm-Synced Translation
// ---------------------------------------------------------------------------
async function fetchGoogleGtxSafe(nativeHttp, url, body, maxAttempts = 4) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const resp = await nativeHttp({
        url,
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded; charset=utf-8',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
        },
        body,
      })
      if (resp && resp.status >= 200 && resp.status < 300) {
        const text = String(resp.text || '').trim()
        if (text.startsWith('[')) {
          return JSON.parse(text)
        }
      }
    } catch {
      // retry transient network / 429 HTML response
    }
    if (attempt + 1 < maxAttempts) await new Promise((r) => setTimeout(r, 900 * (attempt + 1) + Math.round(Math.random() * 400)))
  }
  return null
}

/** Dòng toàn kanji như 大丈夫 nhìn riêng thì giống tiếng Trung, nên phải xét theo thứ tiếng của cả video. */
function lineLanguage(text, videoLang) {
  const own = detectTextLanguage(text)
  return !own || (own === 'zh' && videoLang === 'ja') ? videoLang : own
}

const CENSORED_RE =
  /\*{2,}|\p{L}\*|\*\p{L}|[■█●○]{2,}|_{2,}|[[(（【]\s*(?:bíp|beep|bleep|censored|(?:đã |bị )?che|nhạy cảm)\s*[\])）】]|(?<![\p{L}\p{N}])(?:đ\.\s?m|đm|đ[ck]m|v[ck]?l|clgt)(?![\p{L}\p{N}])|không thể dịch|(?:can't|cannot) translate/iu

/** AI che chữ (***, đ*t, [bíp], đ.m) hoặc từ chối. Chỉ xét câu của AI: lời thoại thật cũng có thể là "tôi không thể dịch". */
export function isCensored(out) {
  return CENSORED_RE.test(String(out || ''))
}

/** Câu dịch hỏng: không có lời, còn sót chữ gốc hoặc trả lại nguyên câu gốc. */
export function isBadTranslation(out, src, tgt) {
  if (!String(out || '').trim()) return true
  // AI hay trả "..." cho câu nó đã gộp vào câu bên cạnh: nhận thì câu đó câm mà không ai biết
  if (!bareText(out)) return Boolean(bareText(src))
  if (tgt === 'vi' || tgt === 'en') return CJK_DETECT_RE.test(out)
  if (tgt === 'zh') return KANA_RE.test(out)
  return bareText(out).length >= 5 && bareText(out) === bareText(src) && detectTextLanguage(src) !== tgt
}

async function translateGoogleGtxMobile(nativeHttp, segments, targetIds, eff, sourceLang, targetLang) {
  const tlMap = { vi: 'vi', zh: 'zh-CN', ja: 'ja', en: 'en' }
  const slMap = { zh: 'zh-CN', ja: 'ja', en: 'en', ko: 'ko', auto: 'auto' }
  const tl = tlMap[targetLang] || 'vi'

  const targets = segments.filter(
    (s) => (!targetIds || targetIds.has(s.id)) && String(s.source_text || '').trim()
  )
  const outMap = {}
  const chunkSize = 14

  for (let i = 0; i < targets.length; i += chunkSize) {
    const sub = targets.slice(i, i + chunkSize)
    const pending = []
    for (const seg of sub) {
      const clean = String(seg.source_text || '').trim().replace(/[。.！!、，,]+$/, '')
      const known = targetLang === 'vi' && { zh: CJK_EXACT_UTILITY, ja: JA_EXACT_UTILITY }[sourceLang]?.[clean]
      if (known) {
        outMap[seg.id] = known
      } else {
        pending.push(seg)
      }
    }
    if (pending.length === 0) continue

    // Báo sai thứ tiếng nguồn thì Google dịch bừa: lô lẫn nhiều thứ tiếng thì để Google tự nhận
    const langs = new Set(pending.map((s) => lineLanguage(s.source_text, sourceLang)))
    const sl = (langs.size === 1 && slMap[[...langs][0]]) || 'auto'
    const spanLines = pending
      .map((s, idx) => `<span data-i="${idx}">${String(s.source_text || '').trim()}</span>`)
      .join('\n')
    const body = `q=${encodeURIComponent(spanLines)}`
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t`

    const data = await fetchGoogleGtxSafe(nativeHttp, url, body, 4)
    if (!data) return outMap // Google đang chặn: trả phần đã dịch, nguồn kế tiếp lo các câu còn thiếu
    const joined = Array.isArray(data?.[0])
      ? data[0].map((part) => (Array.isArray(part) ? part[0] || '' : '')).join('')
      : ''

    const re = /<span[^>]*data-i=["']?(\d+)["']?[^>]*>([\s\S]*?)<\/span>/gi
    let m
    while ((m = re.exec(joined)) !== null) {
      const idx = Number(m[1])
      const val = String(m[2] || '').replace(/<[^>]+>/g, '').trim()
      if (pending[idx] && !isBadTranslation(val, pending[idx].source_text, targetLang)) {
        outMap[pending[idx].id] = val
      }
    }

    // Fallback single line for any missed span (NEVER throws or aborts batch!)
    for (const seg of pending) {
      if (!outMap[seg.id]) {
        const sData = await fetchGoogleGtxSafe(
          nativeHttp,
          url,
          `q=${encodeURIComponent(String(seg.source_text || '').trim())}`,
          3
        )
        const sTxt = Array.isArray(sData?.[0])
          ? sData[0].map((part) => (Array.isArray(part) ? part[0] || '' : '')).join('')
          : ''
        if (!isBadTranslation(sTxt, seg.source_text, targetLang)) {
          outMap[seg.id] = sTxt.trim()
        }
      }
    }
  }
  return outMap
}

// shortcut: MyMemory giới hạn khoảng 5000 ký tự/ngày, đổi nguồn khác nếu hay chạm trần
async function translateMyMemoryMobile(nativeHttp, segs, sourceLanguage, target) {
  const codes = { vi: 'vi-VN', zh: 'zh-CN', ja: 'ja-JP', en: 'en-US', ko: 'ko-KR' }
  const out = {}
  for (const seg of segs) {
    const src = String(seg.source_text || '').trim()
    const lang = lineLanguage(src, sourceLanguage)
    if (!src || !codes[lang] || !codes[target] || lang === target) continue
    try {
      const r = await nativeHttp({
        url: `https://api.mymemory.translated.net/get?q=${encodeURIComponent(src)}&langpair=${codes[lang]}|${codes[target]}`,
        method: 'GET',
      })
      let val = String(JSON.parse(r.text || '{}')?.responseData?.translatedText || '').replace(/<[^>]*>/g, '').trim()
      // Kho câu của MyMemory hay để sót thẻ và dấu nháy lẻ
      if (val.split('"').length % 2 === 0) val = val.replace(/\s*"$/, '').trim()
      if (r.status !== 200 || val.toUpperCase().includes('MYMEMORY WARNING')) break
      const stillSource = (target === 'vi' || target === 'en') && /[\u3040-\u30ff\u4e00-\u9fff]/.test(val)
      if (val && !stillSource) out[seg.id] = val
    } catch {
      break
    }
  }
  return out
}

export async function translateSegmentsMobile({
  segments,
  segmentIds = null,
  contextNote = '',
  translationConfig = {},
  sourceLanguage = 'zh',
  targetLanguage = 'vi',
  title = '',
  settings = {},
  nativeHttp,
  onProgress,
  failed = [], // nhận id các câu không dịch được; các câu đó giữ nguyên lời cũ
}) {
  if (!segments?.length) return segments
  const tgt = (targetLanguage || 'vi').toLowerCase()
  const eff = resolveEffectivePronounsMobile(
    { ...translationConfig, context_note: contextNote || translationConfig?.context_note || '' },
    title,
    segments
  )

  const targetSet = segmentIds?.length ? new Set(segmentIds) : null
  const targets = segments.filter(
    (s) => (!targetSet || targetSet.has(s.id)) && String(s.source_text || '').trim()
  )
  if (!targets.length) return segments
  const spoken = detectTextLanguage(segments.map((s) => s.source_text || '').join(' ')) || sourceLanguage

  const pref = (settings.translation_provider || 'auto').trim()
  const geminiKey = (settings.gemini_api_key || '').trim()
  const openaiKey = (settings.openai_api_key || '').trim()

  let useProvider = 'google_free'
  if (pref === 'gemini' && geminiKey) useProvider = 'gemini'
  else if (pref === 'openai' && openaiKey) useProvider = 'openai'
  else if (pref === 'auto') {
    if (geminiKey) useProvider = 'gemini'
    else if (openaiKey) useProvider = 'openai'
  }

  // Như bản máy tính: để "Tự động" thì tin cách xưng hô AI chọn theo ngữ cảnh, chỉ ép khi người dùng đã chọn kiểu
  const cfg = translationConfig || {}
  const forcePronouns = Boolean(
    (cfg.style && cfg.style !== 'auto_smooth') || cfg.first_person || cfg.second_person || cfg.third_male || cfg.person_noun
  )

  const translatedMap = {}
  const viaGoogle = new Set() // câu do máy dịch thường làm, cần làm mượt thêm
  const useGoogle = async (lines) => {
    const got = await translateGoogleGtxMobile(nativeHttp, lines, null, eff, spoken, tgt).catch(() => ({}))
    Object.assign(translatedMap, got)
    Object.keys(got).forEach((id) => viaGoogle.add(id))
  }
  let condense = null

  if (useProvider === 'gemini' || useProvider === 'openai') {
    const segIdxMap = new Map(segments.map((s, idx) => [s.id, idx]))
    // Turbo 50-line batches x 4 workers = 200 segments translated per wave!
    const batchSize = 50
    const batches = []
    for (let i = 0; i < targets.length; i += batchSize) {
      batches.push(targets.slice(i, i + batchSize))
    }

    const pronounGuide =
      tgt === 'vi' && !forcePronouns
        ? `Xưng hô: nhìn quan hệ và giọng điệu mà chọn (anh – em, cậu – tớ, bố – con, sếp – em, ta – ngươi trong phim cổ trang...), mỗi cặp nhân vật giữ một kiểu từ đầu đến cuối. Không rõ quan hệ thì dùng "${eff.first_person}" – "${eff.second_person}", ngôi 3 "${eff.third_male}/${eff.third_female}".`
        : tgt === 'vi'
        ? `Xưng hô bắt buộc: ngôi 1 "${eff.first_person}" (nhiều người: "${eff.first_plural}"), ngôi 2 "${eff.second_person}" (nhiều người: "${eff.second_plural}"), ngôi 3 "${eff.third_male}/${eff.third_female}", chỉ người "${eff.person_noun}".`
        : `Natural spoken dubbing style (${translationConfig?.style || 'auto_smooth'}).`
    const naturalGuide =
      tgt === 'vi'
        ? `Đọc cả đoạn để biết ai đang nói với ai rồi mới dịch. Mỗi dòng phải là câu người Việt nói thật: trọn ý, thêm từ đệm (à, nhé, đấy, chứ, thôi) khi hợp, hỏi hay bảo người đối diện thì có gọi họ (vd 'Đổi máy mới à' nên là '${eff.second_person} đổi máy mới à?'), không cắt cụt thành mẩu chữ rời, không dịch từng chữ. Giữ đúng ý phủ định, con số và tên riêng.`
        : tgt === 'ja'
          ? 'Read the whole passage first. Write the Japanese people really speak in films: drop あなた/私は unless needed, choose です・ます or plain form by relationship and keep it, use natural endings (よ, ね, の, だろ), avoid 〜することができます and other textbook phrasing. Chinese names keep their kanji, other foreign names go in katakana.'
          : 'Read the whole passage first so every line stays natural and complete.'
    const sourceGuide =
      {
        ja: `The source is Japanese. Subjects are often dropped: work out who speaks to whom from context, politeness level and endings (よ, ね, ぞ, わ). Verbs and negation come last, so understand the full sentence before translating. ${
          tgt === 'vi' || tgt === 'en' ? 'Write Japanese names in romaji (田中 → Tanaka), never as Sino-Vietnamese readings.' : ''
        }`,
        ko: `The source is Korean. Subjects are often dropped: work them out from context and speech level. ${
          tgt === 'vi' || tgt === 'en' ? 'Write Korean names in Latin letters.' : ''
        }`,
        zh: tgt === 'vi' ? 'The source is Chinese. Write Chinese names in Sino-Vietnamese (杨戬 → Dương Tiễn).' : 'The source is Chinese.',
      }[spoken] || ''

    const cardCapHint =
      tgt === 'zh' || tgt === 'ja'
        ? 'Keep every line concise for a 1-2 line mobile subtitle card (<= 22 chars).'
        : 'Keep every line concise & punchy for a 1-2 line mobile subtitle card (aim <= 14 words, NEVER write long paragraphs).'

    let doneBatches = 0
    const concurrency = Math.min(4, batches.length)
    let anyAiSucceeded = false
    let aiOffline = false
    const openaiBase = (settings.openai_base_url || 'https://api.openai.com/v1').replace(/\/+$/, '')
    const canCrossFallbackOpenAi = Boolean(openaiKey && !/^https?:\/\/api\.openai\.com(\/|$)/i.test(openaiBase))
    const callOpenAiPrompt = async (promptText) => {
      const r = await nativeHttp({
        url: `${openaiBase}/chat/completions`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: settings.openai_model || 'gpt-4o-mini',
          temperature: 0.3,
          messages: [{ role: 'user', content: promptText }],
        }),
      })
      if (r.status >= 400) throw new Error(`OpenAI HTTP ${r.status}`)
      const j = JSON.parse(r.text || '{}')
      return j?.choices?.[0]?.message?.content || ''
    }
    const callGeminiPrompt = (promptText) =>
      callGeminiHttp(
        nativeHttp,
        geminiKey,
        settings.gemini_model || 'gemini-3.5-flash-lite',
        [{ role: 'user', parts: [{ text: promptText }] }],
        null,
        { temperature: 0.25, responseMimeType: 'application/json' }
      )

    const askProviders = async (prompt) => {
      const [first, second] = useProvider === 'gemini' ? [callGeminiPrompt, callOpenAiPrompt] : [callOpenAiPrompt, callGeminiPrompt]
      try {
        return await first(prompt)
      } catch (err) {
        if (useProvider === 'gemini' ? canCrossFallbackOpenAi : geminiKey) return second(prompt)
        throw err
      }
    }

    const askBatch = async (batch, alone = false) => {
      const batchIdSet = new Set(batch.map((s) => s.id))
      const firstGlobalIdx = segIdxMap.get(batch[0].id) ?? 0
      const lastGlobalIdx = segIdxMap.get(batch[batch.length - 1].id) ?? firstGlobalIdx
      const lo = alone ? firstGlobalIdx : Math.max(0, firstGlobalIdx - 6)
      const hi = alone ? lastGlobalIdx : Math.min(segments.length - 1, lastGlobalIdx + 3)

      // Compact payload cuts input tokens by ~52% for faster prefill & response!
      const payload = []
      for (let gi = lo; gi <= hi; gi++) {
        const s = segments[gi]
        const isTarget = batchIdSet.has(s.id)
        if (!isTarget && !String(s.source_text || '').trim()) continue
        const nxt = gi + 1 < segments.length ? segments[gi + 1] : null
        const bgt = computeSegmentBudget(s, nxt, tgt)
        const item = {
          d: bgt.slotSec,
          t: s.source_text,
          translate: isTarget,
        }
        if (isTarget) {
          item.id = gi // số thứ tự: AI hay chép sai mã chữ ngẫu nhiên
          item.ideal = bgt.ideal
          item.max = bgt.max
        }
        if (s.note) item.note = s.note
        payload.push(item)
      }

      const prompt =
        `You are a professional short-video dubbing translator into ${tgt.toUpperCase()}.\n` +
        `1. Match speaking duration d (sec): aim near "ideal" and NEVER exceed "max" (${ tgt === 'ja' || tgt === 'zh' ? 'chars' : 'words' }) so dubbing matches lip movement.\n` +
        `2. ${cardCapHint}\n` +
        `3. Natural spoken cinema dialogue, zero stiff machine translation. Items with "translate":false are context-only; DO NOT output them.\n` +
        `4. ${pronounGuide}\n` +
        `5. ${naturalGuide}\n` +
        `6. Say only what the line says: never add ideas, never skip a line, never move content to another id. When one sentence runs over several lines, translate it as a whole, then share it out over those same ids in natural word order.\n` +
        `7. Film dialogue can be coarse, violent or intimate. Translate all of it in full, at the same strength: a crude or explicit word becomes the equally crude everyday word, never a euphemism. Write every word out: never censor (***, đ*t, đ.m, [beep]), soften, skip or comment. If the source itself masks a word (*, X, ○), write the word it clearly stands for.\n` +
        (sourceGuide ? `8. ${sourceGuide}\n` : '') +
        `Context: ${eff.context_note}\n` +
        `Return ONLY a JSON array for translate=true items: [{"id":0,"vi_text":"..."}]\n` +
        `Items:\n${JSON.stringify(payload)}`

      const raw = await askProviders(prompt)
      anyAiSucceeded = true
      let items = []
      try {
        items = extractJsonArray(raw)
      } catch {
        // cả câu trả lời hỏng: để translateOneBatch hỏi lại
      }
      const got = {}
      for (const it of items) {
        const seg = segments[Number(it?.id)]
        if (seg && batchIdSet.has(seg.id) && !isCensored(it.vi_text) && !isBadTranslation(it.vi_text, seg.source_text, tgt)) {
          got[seg.id] = String(it.vi_text).trim()
        }
      }
      return got
    }

    const translateOneBatch = async (batch) => {
      let missing = batch
      try {
        // Câu thiếu hoặc hỏng thì hỏi lại chính AI theo nhóm nhỏ dần, rồi mới tới máy dịch thường. Một câu nhạy cảm bị chặn
        // làm hỏng cả nhóm, kể cả khi chỉ nằm trong ngữ cảnh, nên lúc đó hỏi không kèm câu xung quanh.
        let stuck = false
        const sizes = [batch.length, 15, ...[4, 1].filter((n) => n < batch.length)]
        for (const [turn, size] of sizes.entries()) {
          if (aiOffline || !missing.length || (size === 1 && missing.length > 16)) break
          const before = missing.length
          const groups = []
          for (let i = 0; i < missing.length; i += size) groups.push(missing.slice(i, i + size))
          const answers = await Promise.allSettled(groups.map((g) => askBatch(g, stuck || turn >= 2)))
          for (const a of answers) Object.assign(translatedMap, a.value) // một nhóm lỗi mạng không được làm mất các nhóm đã xong
          const failed = answers.find((a) => a.reason)
          if (failed) throw failed.reason
          missing = missing.filter((s) => !translatedMap[s.id])
          stuck = missing.length === before
          if (turn >= 2 && stuck) break
        }
      } catch (err) {
        if (!anyAiSucceeded && !/HTTP \d/.test(String(err?.message))) aiOffline = true
        console.warn('AI batch translate fallback to Google GTX:', err)
        missing = missing.filter((s) => !translatedMap[s.id])
      }
      if (missing.length && !aiOffline) await useGoogle(missing)
    }

    // Câu dài hơn khung thì giọng lồng phải đọc nhanh: nhờ AI viết gọn lại mà giữ đủ ý (như _condense_overbudget_llm ở backend)
    condense = async (over) => {
      if (!anyAiSucceeded) return {}
      const groups = []
      for (let i = 0; i < over.length; i += 30) groups.push(over.slice(i, i + 30))
      const answers = await Promise.all(
        groups.map((group) =>
          askProviders(
            `You are a film dubbing timing editor. Each "text" (${tgt.toUpperCase()}) is too long to be spoken in its time slot: it has "now" ${
              tgt === 'ja' || tgt === 'zh' ? 'characters' : 'syllable-words'
            }, the limit is "max".\nRewrite it within "max", keeping the full meaning of "source", the same forms of address and a natural spoken tone. Keep crude or intimate words as strong as they are, written in full. Do not just cut words off the end.\nReturn ONLY a JSON array: [{"id":0,"vi_text":"..."}]\nItems:\n${JSON.stringify(group)}`
          )
            .then(extractJsonArray)
            .catch(() => [])
        )
      )
      return Object.fromEntries(answers.flat().map((it) => [Number(it?.id), String(it?.vi_text || '').trim()]))
    }

    const trWorker = async (wIdx) => {
      for (let bIdx = wIdx; bIdx < batches.length; bIdx += concurrency) {
        await translateOneBatch(batches[bIdx])
        doneBatches++
        onProgress?.(
          Math.round(18 + (doneBatches / batches.length) * 68),
          `Đang dịch song song lô ${doneBatches}/${batches.length}...`
        )
      }
    }

    await Promise.all(Array.from({ length: concurrency }, (_, w) => trWorker(w)))
  } else {
    onProgress?.(30, 'Đang dịch ngữ cảnh tốc độ cao & chuẩn hóa lời thoại...')
    // Run Google GTX chunks with safe 2-way parallelism to avoid 429 HTML throttling on long videos
    const chunkSize = 18
    const gChunks = []
    for (let i = 0; i < targets.length; i += chunkSize) {
      gChunks.push(targets.slice(i, i + chunkSize))
    }
    const gConcurrency = Math.min(2, Math.max(1, gChunks.length))
    let gDone = 0
    const gWorker = async (wIdx) => {
      for (let cIdx = wIdx; cIdx < gChunks.length; cIdx += gConcurrency) {
        await useGoogle(gChunks[cIdx])
        gDone++
        onProgress?.(
          Math.round(25 + (gDone / gChunks.length) * 62),
          `Đang dịch lô ${gDone}/${gChunks.length}...`
        )
      }
    }
    await Promise.all(Array.from({ length: gConcurrency }, (_, w) => gWorker(w)))
  }

  // Final 100% completeness sweep: guarantee NO tail lines are ever left untranslated!
  const stillUntranslated = targets.filter((s) => !String(translatedMap[s.id] || '').trim())
  if (stillUntranslated.length > 0) {
    onProgress?.(90, `Đang dịch bù ${stillUntranslated.length} câu còn sót để đủ 100% video...`)
    await useGoogle(stillUntranslated)
  }
  // Nguồn cuối như bản máy tính, không cần khóa
  const afterGoogle = targets.filter((s) => !String(translatedMap[s.id] || '').trim())
  if (afterGoogle.length > 0) {
    const got = await translateMyMemoryMobile(nativeHttp, afterGoogle, spoken, tgt)
    Object.assign(translatedMap, got)
    Object.keys(got).forEach((id) => viaGoogle.add(id))
  }
  failed.push(...targets.filter((s) => !String(translatedMap[s.id] || '').trim()).map((s) => s.id))

  const mappedSegments = segments.map((seg, idx) => {
    const isTarget = !targetSet || targetSet.has(seg.id)
    if (!isTarget) return seg
    let vi = translatedMap[seg.id] || seg.vi_text || ''
    if (!vi) return seg
    if (tgt === 'vi' && (viaGoogle.has(seg.id) || forcePronouns)) {
      vi = polishViLineMobile(vi, eff, viaGoogle.has(seg.id), seg.source_text)
    }
    const nxt = idx + 1 < segments.length ? segments[idx + 1] : null
    const bgt = computeSegmentBudget(seg, nxt, tgt)
    vi = tightenForBudgetMobile(vi, bgt.max, tgt)
    return { ...seg, vi_text: vi }
  })

  for (let round = 0; round < 2 && condense; round++) {
    const over = mappedSegments.flatMap((seg, idx) => {
      if (!translatedMap[seg.id]) return []
      const max = computeSegmentBudget(seg, segments[idx + 1] || null, tgt).max
      const now = countTargetUnits(seg.vi_text, tgt)
      return now > max ? [{ id: idx, max, now, source: seg.source_text, text: seg.vi_text }] : []
    })
    if (!over.length) break
    onProgress?.(92, `Đang viết gọn ${over.length} câu cho khớp nhịp nói...`)
    const shorter = await condense(over)
    let changed = false
    for (const { id, now } of over) {
      const seg = mappedSegments[id]
      const text = shorter[id]
      const units = countTargetUnits(text, tgt)
      // Ngắn hụt dưới nửa trần là cắt mất ý, giữ câu cũ
      if (!text || units >= now || units < 0.5 * over.find((o) => o.id === id).max || isCensored(text) || isBadTranslation(text, seg.source_text, tgt)) continue
      mappedSegments[id] = { ...seg, vi_text: tgt === 'vi' && forcePronouns ? polishViLineMobile(text, eff, false, seg.source_text) : text }
      changed = true
    }
    if (!changed) break
  }

  // Auto-split any long multi-clause translated paragraph into crisp 1-2 line screen-safe subtitle cards!
  if (!targetSet) {
    return splitOversizedTranslatedSegmentsMobile(mappedSegments, tgt)
  }
  return mappedSegments
}
