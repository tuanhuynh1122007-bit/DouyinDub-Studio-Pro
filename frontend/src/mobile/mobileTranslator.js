// Standalone Mobile Speech-to-Text, Rhythm-Synced Translator & 4-Language Pronoun Polisher
// Runs 100% on Android without any PC server:
// - STT Tier 1: Gemini Multimodal Audio (gemini-3.5-flash-lite) / OpenAI Whisper
// - STT Tier 2 (Zero-Key Free): On-device WebAssembly Whisper (@huggingface/transformers CDN cached)
// - Translation Tier 1: Gemini 3.5 / OpenAI with exact speaking-budget prompts + rhythm tightening
// - Translation Tier 2 (Zero-Key Free): Google GTX via NativeStudio + Vietnamese Pronoun & Fluency Polisher

import { encodeWav16BitMono, uint8ToBase64 } from './audioDsp.js'

const PUNCT_STRIP_RE = /[\s。、．，,！？!?…・「」『』（）()【】[\]—\-~～:：;；"'`]+/g
const FANTASY_HINTS_RE =
  /(선|仙|魔|神|妖|尊|帝|宗|剑|刀|道|灵|魂|修|劫|丹|阵|法|皇|王|圣|殿|宫|天|界|悟空|哪吒|二郎|师父|师兄|徒儿|老夫|本座|贫道|施主)/i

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
  const detectedFantasy = FANTASY_HINTS_RE.test(sampleText)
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
  const rhythmSec = Number((slotSec + Math.min(0.3, gapAfter)).toFixed(2))
  const tgt = (targetLanguage || 'vi').toLowerCase()

  if (tgt === 'en') {
    const ideal = Math.max(1, Math.round(slotSec * 2.8))
    return { slotSec, gapAfter, ideal, max: Math.max(ideal, Math.max(2, Math.round(rhythmSec * 3.5))), unitKey: 'words' }
  }
  if (tgt === 'ja') {
    const ideal = Math.max(3, Math.round(slotSec * 6.6))
    return { slotSec, gapAfter, ideal, max: Math.max(ideal, Math.max(5, Math.round(rhythmSec * 8.2))), unitKey: 'chars' }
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

export function polishViLineMobile(rawText, eff, applyFluency = true) {
  let text = String(rawText || '').trim()
  if (!text) return ''

  if (applyFluency) {
    for (const [pat, rep] of VI_FLUENCY_RULES) {
      text = text.replace(pat, rep)
    }
  }

  // Protect collocations ('cái tên', 'tao nhã', 'đất nước ta', 'chúng ta')
  const protectedMap = []
  const protect = (re) => {
    text = text.replace(re, (m) => {
      const tok = `__PRT${protectedMap.length}__`
      protectedMap.push([tok, m])
      return tok
    })
  }
  protect(/\b(cái tên|họ tên|tên là|tên gọi|tao nhã|thanh tao|đất nước ta|nước ta|dân ta|ông ta|bà ta)\b/gi)
  protect(/\b(chúng tôi|chúng ta|chúng mình|các bạn|các ngươi|các người|anh ấy|cô ấy|anh ta|cô ta)\b/gi)

  // Single-pass pronoun swap
  if (eff.first_person && eff.first_person.toLowerCase() !== 'tôi') {
    text = text.replace(/\b(tôi|mình|tớ)\b/gi, (m) =>
      m[0] === m[0].toUpperCase()
        ? eff.first_person[0].toUpperCase() + eff.first_person.slice(1)
        : eff.first_person
    )
  }
  if (eff.second_person && eff.second_person.toLowerCase() !== 'bạn') {
    text = text.replace(/\b(bạn|cậu)\b/gi, (m) =>
      m[0] === m[0].toUpperCase()
        ? eff.second_person[0].toUpperCase() + eff.second_person.slice(1)
        : eff.second_person
    )
  }

  for (let i = protectedMap.length - 1; i >= 0; i--) {
    const [tok, orig] = protectedMap[i]
    text = text.split(tok).join(orig)
  }

  if (eff.first_plural) {
    text = text.replace(/\b(chúng tôi|chúng mình)\b/gi, (m) =>
      m[0] === m[0].toUpperCase()
        ? eff.first_plural[0].toUpperCase() + eff.first_plural.slice(1)
        : eff.first_plural
    )
  }
  if (eff.second_plural) {
    text = text.replace(/\b(các bạn)\b/gi, (m) =>
      m[0] === m[0].toUpperCase()
        ? eff.second_plural[0].toUpperCase() + eff.second_plural.slice(1)
        : eff.second_plural
    )
  }
  if (eff.third_male) {
    text = text.replace(/\b(anh ấy|anh ta)\b/gi, (m) =>
      m[0] === m[0].toUpperCase()
        ? eff.third_male[0].toUpperCase() + eff.third_male.slice(1)
        : eff.third_male
    )
  }
  if (eff.third_female) {
    text = text.replace(/\b(cô ấy|cô ta)\b/gi, (m) =>
      m[0] === m[0].toUpperCase()
        ? eff.third_female[0].toUpperCase() + eff.third_female.slice(1)
        : eff.third_female
    )
  }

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
    const arr = JSON.parse(sub)
    if (Array.isArray(arr)) return arr
  }
  throw new Error('Không phân tích được JSON kết quả dịch.')
}

let _geminiGlobalCooldownUntil = 0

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

async function waitGeminiCooldown() {
  const now = Date.now()
  if (_geminiGlobalCooldownUntil > now) {
    await new Promise((r) => setTimeout(r, _geminiGlobalCooldownUntil - now))
  }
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
  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const modelId = models[mIdx]
    // Resilient retry on 429/503 with global RPM cooldown so long 20-60 min videos NEVER stop halfway!
    const maxTries = modelId.includes('flash') ? 6 : 2
    for (let attempt = 0; attempt < maxTries; attempt++) {
      await waitGeminiCooldown()
      let resp
      try {
        resp = await sendForModel(modelId)
      } catch (netErr) {
        lastErr = netErr
        if (Date.now() > deadline) throw lastErr
        onStatus?.('Chưa kết nối được Gemini, đang thử lại (kiểm tra mạng)...')
        const netDelay = Math.round(1500 * Math.pow(1.7, attempt) + Math.random() * 500)
        await new Promise((r) => setTimeout(r, Math.min(18000, netDelay)))
        continue
      }
      if (resp.status >= 200 && resp.status < 300) {
        const data = JSON.parse(resp.text || '{}')
        const parts = data?.candidates?.[0]?.content?.parts || []
        return parts.map((p) => p.text || '').join('')
      }
      lastErr = new Error(`Gemini HTTP ${resp.status}: ${(resp.text || '').slice(0, 180)}`)
      if (![404, 429, 500, 502, 503, 504].includes(resp.status)) throw lastErr
      if (resp.status === 404) break
      if (resp.status === 429 && /PerDay/i.test(resp.text || '')) break // hết lượt trong ngày: chờ vô ích, đổi model

      const serverHintMs = parseGeminiRetryDelayMs(resp.text, resp.headers)
      const backoffMs =
        resp.status === 429
          ? Math.max(serverHintMs, Math.min(32000, Math.round(2800 * Math.pow(1.9, attempt))))
          : Math.min(15000, Math.round(1400 * Math.pow(1.8, attempt)))
      const jitterMs = Math.round(Math.random() * 600)
      const waitMs = backoffMs + jitterMs
      if (Date.now() + waitMs > deadline) throw lastErr

      if (resp.status === 429) {
        _geminiGlobalCooldownUntil = Math.max(_geminiGlobalCooldownUntil, Date.now() + waitMs)
        onStatus?.(`Gemini tạm giới hạn tốc độ, tự chờ ${Math.ceil(waitMs / 1000)}s rồi tiếp tục (không dừng giữa chừng)...`)
      }
      await new Promise((r) => setTimeout(r, waitMs))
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
const CJK_BREAK_TOKENS = ['但是', '不过', '因为', '所以', '如果', '虽然', '而且', '然后', '可是', '竟然', '却', 'から', 'けど', 'しかし', 'そして']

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

export function splitLongSourceSegmentsMobile(segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) return segments
  const out = []
  for (const seg of segments) {
    const src = String(seg.source_text || '').trim()
    const dur = Math.max(0.2, (seg.end || 0) - (seg.start || 0))
    const isCjk = CJK_DETECT_RE.test(src)
    const targetUnits = isCjk ? 13 : 10
    const hardMaxUnits = isCjk ? 19 : 14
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

  let failedIslands = [...islands]
  const geminiSegments = []
  let sttError = null
  // Khóa sai hoặc bị từ chối: thử lại hay chia nhỏ lô đều vô ích
  const isFatal = (e) => /HTTP (400|401|403)\b/.test(String(e?.message))

  // Tier 1: Turbo 4-Worker Native ADTS AAC 16kHz Batch, tối đa 36 cụm/lô (10.8x smaller upload, 0MB JS bridge overhead)
  if (geminiKey) {
    const validIslands = islands.filter((isl) => (isl.end - isl.start) >= 0.16)
    const useNativeAacBatch = typeof nativeGeminiAudioBatch === 'function'
    // Chia đều cho 4 luồng: video ngắn thì lô nhỏ, trả về nhanh hơn hẳn một lô 36
    const batchSize = useNativeAacBatch ? Math.max(10, Math.min(36, Math.ceil(validIslands.length / 4))) : 18
    const batches = []
    for (let b = 0; b < validIslands.length; b += batchSize) {
      batches.push(validIslands.slice(b, b + batchSize))
    }

    const promptHeader =
      `Transcribe EVERY numbered audio clip VERBATIM in its ORIGINAL spoken language (${language === 'auto' ? 'detect it' : `probably ${language}, but follow the audio`}).\n` +
      '- Do NOT translate into another language. Do NOT invent or summarize words.\n' +
      '- Keep short spoken interjections accurate (e.g. 啊, 嗯, 好的, 二哥, はい, yeah).\n' +
      '- Clips are consecutive lines from the same speaker/video so keep character names & terms consistent.\n' +
      '- If a clip contains ONLY background music/SFX/silence with NO human voice, set "text" to "".\n' +
      'Return ONLY a valid JSON array: [{"idx": 0, "text": "..."}].'

    const transcribeChunkGroup = async (chunkIslands) => {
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
              promptText: promptHeader,
              slices: chunkIslands.map((c) => ({ start: c.start, end: c.end })),
            }),
          statusCb
        )
      } else {
        const wavB64List = await getWavBase64List(chunkIslands)
        const parts = [{ text: promptHeader }]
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
    let completedBatches = 0
    const concurrency = Math.min(4, batches.length)
    let anySucceeded = false
    let offline = false // cả lượt thử đầu không tới được Gemini: chạy tiếp các lô còn lại chỉ tốn hàng chục phút

    const runBatchIsolated = async (chunkIslands) => {
      try {
        const res = await transcribeChunkGroup(chunkIslands)
        anySucceeded = true
        return res
      } catch (err) {
        sttError = err
        if (!anySucceeded && !/HTTP \d/.test(String(err?.message))) offline = true
        if (chunkIslands.length > 4 && !isFatal(err) && !offline) {
          const mid = Math.ceil(chunkIslands.length / 2)
          const res = []
          try {
            res.push(...(await transcribeChunkGroup(chunkIslands.slice(0, mid))))
          } catch {
            unrecoveredIslands.push(...chunkIslands.slice(0, mid))
          }
          try {
            res.push(...(await transcribeChunkGroup(chunkIslands.slice(mid))))
          } catch {
            unrecoveredIslands.push(...chunkIslands.slice(mid))
          }
          return res
        }
        console.warn('Gemini audio batch isolated fallback:', err)
        unrecoveredIslands.push(...chunkIslands)
        return []
      }
    }

    const sttWorker = async (workerIdx) => {
      for (let bIdx = workerIdx; bIdx < batches.length; bIdx += concurrency) {
        if (offline || (sttError && isFatal(sttError))) unrecoveredIslands.push(...batches[bIdx])
        else batchResults[bIdx] = await runBatchIsolated(batches[bIdx])
        completedBatches++
        const doneClips = Math.min(validIslands.length, completedBatches * batchSize)
        onProgress?.(
          Math.round(22 + (completedBatches / batches.length) * 56),
          `Đang nghe AI Turbo AAC 16kHz (${doneClips}/${validIslands.length} cụm thoại)...`
        )
      }
    }

    await Promise.all(Array.from({ length: concurrency }, (_, w) => sttWorker(w)))
    geminiSegments.push(...batchResults.flat().filter(Boolean))

    // Recovery pass: NEVER drop the second half of a long video on temporary RPM limits!
    let stillMissing = unrecoveredIslands
    // Chưa lô nào thành công thì dịch vụ đang hỏng hẳn, không nghe bù nữa
    for (let pass = 1; pass <= 2 && stillMissing.length > 0 && geminiSegments.length > 0 && !isFatal(sttError); pass++) {
      onProgress?.(
        78 + pass * 3,
        `Đang nghe bù ${stillMissing.length} cụm thoại còn sót để đủ 100% video (lượt ${pass})...`
      )
      await new Promise((r) => setTimeout(r, 8000 * pass))
      const nextMissing = []
      for (let i = 0; i < stillMissing.length; i += 10) {
        const sub = stillMissing.slice(i, i + 10)
        try {
          const recovered = await transcribeChunkGroup(sub)
          geminiSegments.push(...recovered)
        } catch {
          nextMissing.push(...sub)
        }
      }
      stillMissing = nextMissing
    }
    failedIslands = stillMissing
    // If Gemini succeeded on >= 92% of clips, don't force a 75MB WASM download for a few pure-noise clips
    if (geminiSegments.length > 0 && failedIslands.length <= Math.max(2, Math.floor(validIslands.length * 0.08))) {
      failedIslands = []
    }
  }

  // Tier 2 (Zero-Key Free or Lazy Fallback for remaining failed clips on 15m+ videos): On-Device Whisper ONNX
  const fallbackSegments = []
  let activePcm16k = pcm16k
  // Chỉ nghe bù khi Gemini đã nghe được một phần. Hỏng hẳn (khóa sai, mất mạng) thì báo lỗi ngay,
  // không lẳng lặng bắt điện thoại chạy Whisper cho cả video
  if (failedIslands.length > 0 && geminiSegments.length > 0 && (!activePcm16k || activePcm16k.length === 0) && typeof loadFallbackPcm === 'function') {
    try {
      onProgress?.(82, `Đang nạp âm thanh cục bộ để Whisper nghe bù ${failedIslands.length} đoạn còn sót...`)
      activePcm16k = await loadFallbackPcm()
    } catch (loadErr) {
      console.warn('Could not load fallback PCM for Whisper:', loadErr)
    }
  }

  let unrecoveredAfterWhisper = failedIslands.length
  if (failedIslands.length > 0 && activePcm16k && activePcm16k.length > 0) {
    try {
      onProgress?.(failedIslands.length < islands.length ? 84 : 24, 'Đang chạy bộ nghe giọng Whisper trực tiếp trên thiết bị...')
      const asr = await getOnDeviceWhisperPipeline((msg) => onProgress?.(failedIslands.length < islands.length ? 85 : 26, msg))
      const langMap = { zh: 'chinese', ja: 'japanese', en: 'english', ko: 'korean' }
      const whisperLang = langMap[language] || undefined

      unrecoveredAfterWhisper = 0
      for (let i = 0; i < failedIslands.length; i++) {
        const isl = failedIslands[i]
        onProgress?.(
          Math.round(30 + ((i + 1) / Math.max(1, failedIslands.length)) * 48),
          `Đang nghe Offline câu ${i + 1}/${failedIslands.length}...`
        )
        const i0 = Math.max(0, Math.floor(isl.start * sr))
        const i1 = Math.min(activePcm16k.length, Math.ceil(isl.end * sr))
        const slice = activePcm16k.slice(i0, i1)
        if (slice.length < sr * 0.16) continue

        const out = await asr(slice, {
          ...(whisperLang ? { language: whisperLang } : {}),
          task: 'transcribe',
        })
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
  if (unrecoveredAfterWhisper > 0 && geminiSegments.length > 0) {
    onMissing?.(unrecoveredAfterWhisper)
  }

  const all = [...geminiSegments, ...fallbackSegments]
  if (!all.length && sttError) throw new Error(describeSttError(sttError))
  all.sort((a, b) => a.start - b.start)
  all.forEach((s, idx) => {
    s.index = idx + 1
  })
  return all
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
    await new Promise((r) => setTimeout(r, 900 * (attempt + 1) + Math.round(Math.random() * 400)))
  }
  return null
}

async function translateGoogleGtxMobile(nativeHttp, segments, targetIds, eff, sourceLang, targetLang) {
  const tlMap = { vi: 'vi', zh: 'zh-CN', ja: 'ja', en: 'en' }
  const slMap = { zh: 'zh-CN', ja: 'ja', en: 'en', ko: 'ko', auto: 'auto' }
  const tl = tlMap[targetLang] || 'vi'
  const sl = slMap[sourceLang] || 'auto'

  const targets = segments.filter(
    (s) => (!targetIds || targetIds.has(s.id)) && String(s.source_text || '').trim()
  )
  const outMap = {}
  const chunkSize = 14

  for (let i = 0; i < targets.length; i += chunkSize) {
    const sub = targets.slice(i, i + chunkSize)
    const pending = []
    for (const seg of sub) {
      const clean = String(seg.source_text || '').trim()
      if (targetLang === 'vi' && CJK_EXACT_UTILITY[clean]) {
        outMap[seg.id] = CJK_EXACT_UTILITY[clean]
      } else {
        pending.push(seg)
      }
    }
    if (pending.length === 0) continue

    const spanLines = pending
      .map((s, idx) => `<span data-i="${idx}">${String(s.source_text || '').trim()}</span>`)
      .join('\n')
    const body = `q=${encodeURIComponent(spanLines)}`
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t`

    const data = await fetchGoogleGtxSafe(nativeHttp, url, body, 4)
    if (data) {
      const joined = Array.isArray(data?.[0])
        ? data[0].map((part) => (Array.isArray(part) ? part[0] || '' : '')).join('')
        : ''

      const re = /<span[^>]*data-i=["']?(\d+)["']?[^>]*>([\s\S]*?)<\/span>/gi
      let m
      while ((m = re.exec(joined)) !== null) {
        const idx = Number(m[1])
        const val = String(m[2] || '').replace(/<[^>]+>/g, '').trim()
        if (pending[idx] && val) {
          outMap[pending[idx].id] = val
        }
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
        if (sTxt.trim()) {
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
    const lang = detectTextLanguage(src) || sourceLanguage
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

  const translatedMap = {}
  let usedGoogleFallback = useProvider === 'google_free'

  if (useProvider === 'gemini' || useProvider === 'openai') {
    const segIdxMap = new Map(segments.map((s, idx) => [s.id, idx]))
    // Turbo 50-line batches x 4 workers = 200 segments translated per wave!
    const batchSize = 50
    const batches = []
    for (let i = 0; i < targets.length; i += batchSize) {
      batches.push(targets.slice(i, i + batchSize))
    }

    const pronounGuide =
      tgt === 'vi'
        ? `Xưng hô bắt buộc: ngôi 1 "${eff.first_person}", ngôi 2 "${eff.second_person}", ngôi 3 "${eff.third_male}/${eff.third_female}", chỉ người "${eff.person_noun}".`
        : `Natural spoken dubbing style (${translationConfig?.style || 'auto_smooth'}).`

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

    const translateOneBatch = async (batch) => {
      const batchIdSet = new Set(batch.map((s) => s.id))
      const firstGlobalIdx = segIdxMap.get(batch[0].id) ?? 0
      const lastGlobalIdx = segIdxMap.get(batch[batch.length - 1].id) ?? firstGlobalIdx
      const lo = Math.max(0, firstGlobalIdx - 2)
      const hi = Math.min(segments.length - 1, lastGlobalIdx + 2)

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
          item.id = s.id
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
        `Context: ${eff.context_note}\n` +
        `Return ONLY a JSON array for translate=true items: [{"id":"...","vi_text":"..."}]\n` +
        `Items:\n${JSON.stringify(payload)}`

      try {
        if (aiOffline) throw new Error('offline')
        let rawText = ''
        if (useProvider === 'gemini') {
          try {
            rawText = await callGeminiPrompt(prompt)
          } catch (gemErr) {
            if (canCrossFallbackOpenAi) {
              rawText = await callOpenAiPrompt(prompt)
            } else {
              throw gemErr
            }
          }
        } else {
          try {
            rawText = await callOpenAiPrompt(prompt)
          } catch (oaErr) {
            if (geminiKey) {
              rawText = await callGeminiPrompt(prompt)
            } else {
              throw oaErr
            }
          }
        }
        anyAiSucceeded = true
        const arr = extractJsonArray(rawText)
        const batchOut = {}
        for (const it of arr) {
          if (it?.id && it?.vi_text) batchOut[String(it.id)] = String(it.vi_text).trim()
        }
        Object.assign(translatedMap, batchOut)

        const missing = batch.filter((s) => !batchOut[s.id])
        if (missing.length > 0) {
          usedGoogleFallback = true
          const fb = await translateGoogleGtxMobile(nativeHttp, missing, null, eff, sourceLanguage, tgt).catch(() => ({}))
          Object.assign(translatedMap, fb)
        }
      } catch (err) {
        if (!anyAiSucceeded && !/HTTP \d/.test(String(err?.message)) && err?.message !== 'offline') {
          aiOffline = true
        }
        console.warn('AI batch translate fallback to Google GTX:', err)
        usedGoogleFallback = true
        if (!aiOffline) {
          const fb = await translateGoogleGtxMobile(nativeHttp, batch, null, eff, sourceLanguage, tgt).catch(() => ({}))
          Object.assign(translatedMap, fb)
        }
      }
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
        const fb = await translateGoogleGtxMobile(nativeHttp, gChunks[cIdx], null, eff, sourceLanguage, tgt).catch(() => ({}))
        Object.assign(translatedMap, fb)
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
    usedGoogleFallback = true
    const rescue = await translateGoogleGtxMobile(
      nativeHttp,
      stillUntranslated,
      null,
      eff,
      sourceLanguage,
      tgt
    ).catch(() => ({}))
    Object.assign(translatedMap, rescue)
  }
  // Nguồn cuối như bản máy tính, không cần khóa
  const afterGoogle = targets.filter((s) => !String(translatedMap[s.id] || '').trim())
  if (afterGoogle.length > 0) {
    usedGoogleFallback = true
    Object.assign(translatedMap, await translateMyMemoryMobile(nativeHttp, afterGoogle, sourceLanguage, tgt))
  }
  failed.push(...targets.filter((s) => !String(translatedMap[s.id] || '').trim()).map((s) => s.id))

  const mappedSegments = segments.map((seg, idx) => {
    const isTarget = !targetSet || targetSet.has(seg.id)
    if (!isTarget) return seg
    let vi = translatedMap[seg.id] || seg.vi_text || ''
    if (!vi) return seg
    if (tgt === 'vi') {
      vi = polishViLineMobile(vi, eff, usedGoogleFallback)
    }
    const nxt = idx + 1 < segments.length ? segments[idx + 1] : null
    const bgt = computeSegmentBudget(seg, nxt, tgt)
    vi = tightenForBudgetMobile(vi, bgt.max, tgt)
    return { ...seg, vi_text: vi }
  })

  // Auto-split any long multi-clause translated paragraph into crisp 1-2 line screen-safe subtitle cards!
  if (!targetSet) {
    return splitOversizedTranslatedSegmentsMobile(mappedSegments, tgt)
  }
  return mappedSegments
}
