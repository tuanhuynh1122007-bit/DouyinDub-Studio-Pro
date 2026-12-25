// Exact 1-to-1 port of edge_tts v7+ Sec-MS-GEC v2 DRM & WebSocket SSML protocol
// + All 20 Neural Voice Presets (VI, ZH, JA, EN)

const BASE_URL = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud'
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM_FULL_VERSION = '143.0.3650.75'
const CHROMIUM_MAJOR_VERSION = '143'
export const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`
export const WSS_BASE_URL = `wss://${BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`

const WIN_EPOCH = 11644473600
const U32 = 0xffffffffn

const SHA256_INITIAL = [
  0x6a09e667n, 0xbb67ae85n, 0x3c6ef372n, 0xa54ff53an,
  0x510e527fn, 0x9b05688cn, 0x1f83d9abn, 0x5be0cd19n,
]
const SHA256_STATE = [
  0xfd9fbea2n, 0x91243ce7n, 0xbe499094n, 0xcd2e1e0an,
  0x6c006f49n, 0x04bd35abn, 0xfeb0a7e4n, 0x03effbd2n,
]
const SHA256_SCHEDULE = [
  0xeb24bf9en, 0x1558691fn, 0xa0c09ee2n, 0x0cfa32ban,
  0xa622ee8cn, 0xd1dd9491n, 0xc0dd25a0n, 0xf9e70ab6n,
  0xf0c31573n, 0x7058ce4en, 0x7188e606n, 0x00e5ab33n,
  0xd258b060n, 0x72766564n,
]
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98n, 0x71374491n, 0xb5c0fbcfn, 0xe9b5dba5n, 0x3956c25bn, 0x59f111f1n, 0x923f82a4n, 0xab1c5ed5n,
  0xd807aa98n, 0x12835b01n, 0x243185ben, 0x550c7dc3n, 0x72be5d74n, 0x80deb1fen, 0x9bdc06a7n, 0xc19bf174n,
  0xe49b69c1n, 0xefbe4786n, 0x0fc19dc6n, 0x240ca1ccn, 0x2de92c6fn, 0x4a7484aan, 0x5cb0a9dcn, 0x76f988dan,
  0x983e5152n, 0xa831c66dn, 0xb00327c8n, 0xbf597fc7n, 0xc6e00bf3n, 0xd5a79147n, 0x06ca6351n, 0x14292967n,
  0x27b70a85n, 0x2e1b2138n, 0x4d2c6dfcn, 0x53380d13n, 0x650a7354n, 0x766a0abbn, 0x81c2c92en, 0x92722c85n,
  0xa2bfe8a1n, 0xa81a664bn, 0xc24b8b70n, 0xc76c51a3n, 0xd192e819n, 0xd6990624n, 0xf40e3585n, 0x106aa070n,
  0x19a4c116n, 0x1e376c08n, 0x2748774cn, 0x34b0bcb5n, 0x391c0cb3n, 0x4ed8aa4an, 0x5b9cca4fn, 0x682e6ff3n,
  0x748f82een, 0x78a5636fn, 0x84c87814n, 0x8cc70208n, 0x90befffan, 0xa4506cebn, 0xbef9a3f7n, 0xc67178f2n,
]
const SHA256_ADJUSTMENT = 0xc9dc06a7n
const SHA256_BLOCK_CONSTANTS = SHA256_ROUND_CONSTANTS.map((v, i) => (i === 14 ? SHA256_ADJUSTMENT : v))
const SHA256_SIGMA0_ADJ = 0x059c0b80n
const SHA256_SIGMA1_ADJ = 0x000b92c0n

const CS64_COEFFICIENTS = [
  [0xe82e91b1n, 0xb32700d0n], [0x44de24c6n, 0x88dff51dn],
  [0x3beb65bcn, 0x29514038n], [0xc89c5933n, 0xb328cbdfn],
  [0x8d1ec211n, 0xd405b4d5n], [0x314ef5d5n, 0x26e55f3cn],
  [0xe92491b1n, 0x607801c6n], [0xf0a5b9d5n, 0x82b2c1fbn],
  [0x06064cf3n, 0xfa51a3dan], [0xda79fa60n, 0x207cc464n],
  [0xbed20560n, 0x3c3c74f3n], [0x89f9c9f8n, 0xd2d14b61n],
  [0x35fa38c6n, 0xbb04a2c1n], [0xcb49e3c6n, 0xc5626167n],
]
const CS64_FACTOR = 0x82893933n
const CS64_ADJ0 = 0xf2f90b1an
const CS64_ADJ1 = 0x0b1a0000n

function rol16(val) {
  const v = val & U32
  return ((v << 16n) | (v >> 16n)) & U32
}

function rotr32(v, n) {
  const x = v & U32
  return ((x >> n) | (x << (32n - n))) & U32
}

function sigma0(v) {
  const x = v & U32
  return (rotr32(x, 7n) ^ rotr32(x, 18n) ^ (x >> 3n)) & U32
}

function sigma1(v) {
  const x = v & U32
  return (rotr32(x, 17n) ^ rotr32(x, 19n) ^ (x >> 10n)) & U32
}

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS
  for (let i = firstRound; i < 64; i++) {
    const S1 = rotr32(e, 6n) ^ rotr32(e, 11n) ^ rotr32(e, 25n)
    const ch = (e & f) ^ ((~e & U32) & g)
    const t1 = (h + S1 + ch + constants[i] + words[i]) & U32
    const S0 = rotr32(a, 2n) ^ rotr32(a, 13n) ^ rotr32(a, 22n)
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const t2 = (S0 + maj) & U32
    h = g
    g = f
    f = e
    e = (d + t1) & U32
    d = c
    c = b
    b = a
    a = (t1 + t2) & U32
  }
  return [a, b, c, d, e, f, g, h]
}

function expandSha256Schedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) & U32
  }
}

function readU32BE(bytes, offset) {
  return (
    (BigInt(bytes[offset]) << 24n) |
    (BigInt(bytes[offset + 1]) << 16n) |
    (BigInt(bytes[offset + 2]) << 8n) |
    BigInt(bytes[offset + 3])
  ) & U32
}

function readU32LE(bytes, offset) {
  return (
    BigInt(bytes[offset]) |
    (BigInt(bytes[offset + 1]) << 8n) |
    (BigInt(bytes[offset + 2]) << 16n) |
    (BigInt(bytes[offset + 3]) << 24n)
  ) & U32
}

function sha256Init(data7) {
  const words = new Array(64).fill(0n)
  words[14] = ((BigInt(data7[0]) << 16n) | (BigInt(data7[1]) << 8n) | BigInt(data7[2])) & U32
  words[15] = readU32BE(data7, 3)
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16]
    if (i - 2 >= 14) {
      val += i === 16 ? (sigma1(words[i - 2]) ^ SHA256_SIGMA1_ADJ) : sigma1(words[i - 2])
    }
    if (i - 7 >= 14) {
      val += words[i - 7]
    }
    if (i - 15 >= 14) {
      val += i === 29 ? (sigma0(words[i - 15]) ^ SHA256_SIGMA0_ADJ) : sigma0(words[i - 15])
    }
    words[i] = val & U32
  }
  words[30] = (
    sigma1(words[28]) +
    words[23] +
    sigma0(words[15]) +
    words[14] +
    SHA256_ADJUSTMENT -
    SHA256_ROUND_CONSTANTS[14] +
    0x100000000n
  ) & U32
  expandSha256Schedule(words, 31)
  const working = sha256Rounds(SHA256_STATE, words, 14)
  return SHA256_INITIAL.map((x, idx) => (x + working[idx]) & U32)
}

function sha256Digest(data) {
  const length = 57 + data.length
  const tailLen = data.length - 7
  const padZeroCount = (((55 - length) % 64) + 64) % 64
  const paddedLen = tailLen + 1 + padZeroCount + 8
  const padded = new Uint8Array(paddedLen)
  padded.set(data.subarray(7), 0)
  padded[tailLen] = 0x80
  const bitLen = BigInt(length) * 8n
  const dv = new DataView(padded.buffer)
  dv.setBigUint64(paddedLen - 8, bitLen, false)

  let state = sha256Init(data.subarray(0, 7))
  for (let off = 0; off < paddedLen; off += 64) {
    const words = new Array(64).fill(0n)
    for (let j = 0; j < 16; j++) {
      words[j] = readU32BE(padded, off + j * 4)
    }
    expandSha256Schedule(words, 16)
    const working = sha256Rounds(state, words, 0)
    state = state.map((x, idx) => (x + working[idx]) & U32)
  }

  const out = new Uint8Array(32)
  const outDv = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) {
    outDv.setUint32(i * 4, Number(state[i]), false)
  }
  return out
}

function wordsLe4Even(data) {
  const rem = (4 - (data.length % 4)) % 4
  const padded = new Uint8Array(data.length + rem)
  padded.set(data, 0)
  const words = []
  for (let i = 0; i < padded.length; i += 4) {
    words.push(readU32LE(padded, i))
  }
  if (words.length % 2 === 1) {
    words.push(0n)
  }
  return words
}

function cs64Digest(data, digest) {
  const keyA = readU32LE(digest, 0) | 1n
  const keyB = readU32LE(digest, 4) | 1n
  const factors = [(keyA * CS64_FACTOR) & U32, (keyB * CS64_FACTOR) & U32]
  const terms = CS64_COEFFICIENTS.map(([c], idx) => (c * factors[idx % 2]) & U32)
  const offsets = CS64_COEFFICIENTS.map(([, o]) => o)

  const prefixed = new Uint8Array(1 + data.length)
  prefixed.set(data, 1)
  const dataWords = wordsLe4Even(prefixed)

  for (let idx = 0; idx < dataWords.length; idx++) {
    const word = dataWords[idx]
    let term = word * (idx % 2 === 0 ? keyA : keyB)
    let offset = rol16(word) * (idx % 2 === 0 ? 0xef0569fbn : 0xc31713dbn)
    if (idx === 0) {
      term += CS64_ADJ0 * factors[0]
      offset += CS64_ADJ1
    }
    terms.push(term & U32)
    offsets.push(offset & U32)
  }

  let swapAcc = 0n
  let swapLast = 0n
  let state = 0n
  let acc = 0n

  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]
    const y = terms[i + 1]
    let t = rol16((offsets[i] + x) & U32)
    let q = (t * 0x76f50f34n) & U32
    swapAcc += (rol16(q) * 0xc3efea97n + q) & U32

    t = rol16((offsets[i + 1] + y) & U32)
    q = (t * 0x1881ce3cn) & U32
    swapLast = (rol16(q) * 0x35bd1ec9n + q) & U32
    swapAcc = (swapAcc + swapLast) & U32

    state = (state * keyA + x) & U32
    state = (rol16(state) * 0xcf98b111n) & U32
    state = (rol16(state) * 0x87085b9fn) & U32
    state = (rol16(state) * 0x12ceb96dn) & U32
    state = (rol16(state) * 0x257e1d83n) & U32
    acc += state

    t = (state * keyB + y) & U32
    t = (rol16(t) * 0xa27416f5n) & U32
    t = (rol16(t) * 0xd38396ffn) & U32
    state = (rol16((rol16(t) * 0x7c932b89n) & U32) * 0xbfa49f69n) & U32
    acc = (acc + state) & U32
  }

  return [(swapLast ^ state) & U32, (swapAcc ^ acc) & U32]
}

function bytesToUpperHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out.toUpperCase()
}

let clockSkewSeconds = 0

export function adjustClockSkewFromServerDate(dateStr) {
  if (!dateStr) return false
  const parsedMs = Date.parse(dateStr)
  if (!Number.isFinite(parsedMs)) return false
  const clientSec = Date.now() / 1000 + clockSkewSeconds
  clockSkewSeconds += parsedMs / 1000 - clientSec
  return true
}

export function generateSecMsGecV2(unixTimestampSec = null) {
  let ticks = unixTimestampSec !== null ? Number(unixTimestampSec) : Date.now() / 1000 + clockSkewSeconds
  ticks += WIN_EPOCH
  ticks -= ticks % 300
  const ticks100ns = Math.round(ticks * 1e7)
  const strToHash = `${ticks100ns}${TRUSTED_CLIENT_TOKEN}`
  const ascii = new Uint8Array(strToHash.length)
  for (let i = 0; i < strToHash.length; i++) {
    ascii[i] = strToHash.charCodeAt(i)
  }
  const digest = sha256Digest(ascii)
  const [cs0, cs1] = cs64Digest(ascii, digest)
  const csBytes = new Uint8Array(8)
  const dv = new DataView(csBytes.buffer)
  dv.setUint32(0, Number(cs0), true)
  dv.setUint32(4, Number(cs1), true)
  return `${bytesToUpperHex(csBytes)}-${bytesToUpperHex(digest)}`
}

export function randomHex(bytesLen = 16) {
  const arr = new Uint8Array(bytesLen)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(arr)
  } else {
    for (let i = 0; i < bytesLen; i++) arr[i] = Math.floor(Math.random() * 256)
  }
  return bytesToUpperHex(arr)
}

export function formatSignedRate(n) {
  const v = Math.max(-50, Math.min(100, Math.round(Number(n) || 0)))
  return `${v >= 0 ? '+' : ''}${v}%`
}

export function formatSignedPitch(n) {
  const v = Math.max(-50, Math.min(50, Math.round(Number(n) || 0)))
  return `${v >= 0 ? '+' : ''}${v}Hz`
}

function escapeXml(str) {
  return String(str || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function resolveCompatibleVoice(voiceName, cleanText) {
  let eff = voiceName || 'vi-VN-HoaiMyNeural'
  if ((eff.startsWith('vi-') || eff.startsWith('en-')) && !/[A-Za-zÀ-ỹ0-9]/.test(cleanText)) {
    const isMale = /NamMinh|Guy|Andrew|Christopher|Keita|Yunxi|Yunjian/.test(eff)
    if (/[\u3040-\u30ff]/.test(cleanText)) {
      eff = isMale ? 'ja-JP-KeitaNeural' : 'ja-JP-NanamiNeural'
    } else if (/[\u4e00-\u9fff]/.test(cleanText)) {
      eff = isMale ? 'zh-CN-YunxiNeural' : 'zh-CN-XiaoxiaoNeural'
    }
  }
  return eff
}

export function buildEdgeTtsRequest({ text, voiceName, pitchHz = 0, ratePct = 0 }) {
  const connId = randomHex(16).toLowerCase()
  const muid = randomHex(16)
  const gec = generateSecMsGecV2()
  const wssUrl = `${WSS_BASE_URL}&ConnectionId=${connId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
  const timestamp = new Date().toUTCString()

  const headers = {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
    'Accept-Language': 'en-US,en;q=0.9',
    Cookie: `muid=${muid};`,
  }

  const configMsg =
    `X-Timestamp:${timestamp}\r\n` +
    'Content-Type:application/json; charset=utf-8\r\n' +
    'Path:speech.config\r\n\r\n' +
    '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"true","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n'

  const effVoice = resolveCompatibleVoice(voiceName, text)
  const pitchStr = formatSignedPitch(pitchHz)
  const rateStr = formatSignedRate(ratePct)
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${effVoice}'>` +
    `<prosody pitch='${pitchStr}' rate='${rateStr}' volume='+0%'>` +
    `${escapeXml(text)}` +
    `</prosody></voice></speak>`

  const ssmlMsg =
    `X-RequestId:${connId}\r\n` +
    'Content-Type:application/ssml+xml\r\n' +
    `X-Timestamp:${timestamp}Z\r\n` +
    'Path:ssml\r\n\r\n' +
    ssml

  return { wssUrl, headers, configMsg, ssmlMsg }
}

export const VOICE_PRESETS_LIST = [
  // VI (8)
  { id: 'female_natural', label: 'Nữ tự nhiên (Hoài My)', language: 'vi', gender: 'female', voice_name: 'vi-VN-HoaiMyNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nữ chuẩn, sáng rõ, tự nhiên cho mọi thể loại' },
  { id: 'female_review', label: 'Nữ review năng động', language: 'vi', gender: 'female', voice_name: 'vi-VN-HoaiMyNeural', pitch_hz: 4, rate_pct: 10, description: 'Nhịp nhanh, tươi tắn hợp review phim / sản phẩm Douyin' },
  { id: 'female_warm', label: 'Nữ trầm ấm kể chuyện', language: 'vi', gender: 'female', voice_name: 'vi-VN-HoaiMyNeural', pitch_hz: -6, rate_pct: -4, description: 'Giọng nữ sâu lắng, truyền cảm cho vlog & tâm sự' },
  { id: 'female_high', label: 'Nữ trẻ / dễ thương', language: 'vi', gender: 'female', voice_name: 'vi-VN-HoaiMyNeural', pitch_hz: 10, rate_pct: 6, description: 'Cao độ tươi sáng cho nhân vật nữ trẻ / hoạt hình' },
  { id: 'male_natural', label: 'Nam tự nhiên (Nam Minh)', language: 'vi', gender: 'male', voice_name: 'vi-VN-NamMinhNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nam cân bằng, rõ chữ, tự nhiên' },
  { id: 'male_story', label: 'Nam trầm kể chuyện', language: 'vi', gender: 'male', voice_name: 'vi-VN-NamMinhNeural', pitch_hz: -8, rate_pct: -3, description: 'Trầm ấm, đĩnh đạc cho thuyết minh phim / lịch sử' },
  { id: 'male_review', label: 'Nam review dứt khoát', language: 'vi', gender: 'male', voice_name: 'vi-VN-NamMinhNeural', pitch_hz: 2, rate_pct: 10, description: 'Nhịp nhanh, gọn khỏe hợp tin tức / công nghệ / review' },
  { id: 'male_deep', label: 'Nam trầm uy lực', language: 'vi', gender: 'male', voice_name: 'vi-VN-NamMinhNeural', pitch_hz: -14, rate_pct: -5, description: 'Giọng nam trầm sâu cho nhân vật nam chính / hành động' },
  // ZH (4)
  { id: 'zh_female_natural', label: 'Nữ Trung tự nhiên (Xiaoxiao)', language: 'zh', gender: 'female', voice_name: 'zh-CN-XiaoxiaoNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nữ phổ thông chuẩn xác, tự nhiên giàu cảm xúc' },
  { id: 'zh_female_lively', label: 'Nữ Trung trẻ trung (Xiaoyi)', language: 'zh', gender: 'female', voice_name: 'zh-CN-XiaoyiNeural', pitch_hz: 2, rate_pct: 6, description: 'Giọng nữ sáng, hoạt bát hợp phim ngắn & hoạt hình' },
  { id: 'zh_male_natural', label: 'Nam Trung tự nhiên (Yunxi)', language: 'zh', gender: 'male', voice_name: 'zh-CN-YunxiNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nam phổ thông ấm áp, cực chuẩn thoại phim/Douyin' },
  { id: 'zh_male_deep', label: 'Nam Trung trầm hùng (Yunjian)', language: 'zh', gender: 'male', voice_name: 'zh-CN-YunjianNeural', pitch_hz: -6, rate_pct: -2, description: 'Giọng nam khí chất điện ảnh, tiên hiệp & hành động' },
  // JA (4)
  { id: 'ja_female_natural', label: 'Nữ Nhật tự nhiên (Nanami)', language: 'ja', gender: 'female', voice_name: 'ja-JP-NanamiNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nữ Nhật trong trẻo, tự nhiên' },
  { id: 'ja_female_anime', label: 'Nữ Nhật trẻ / Anime', language: 'ja', gender: 'female', voice_name: 'ja-JP-NanamiNeural', pitch_hz: 8, rate_pct: 6, description: 'Sáng, giàu biểu cảm phong cách nhân vật nữ Anime' },
  { id: 'ja_male_natural', label: 'Nam Nhật tự nhiên (Keita)', language: 'ja', gender: 'male', voice_name: 'ja-JP-KeitaNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nam Nhật rõ ràng, đĩnh đạc' },
  { id: 'ja_male_deep', label: 'Nam Nhật trầm ngầu (Shonen)', language: 'ja', gender: 'male', voice_name: 'ja-JP-KeitaNeural', pitch_hz: -10, rate_pct: -3, description: 'Giọng nam trầm uy lực phong cách phim / Anime hành động' },
  // EN (4)
  { id: 'en_female_natural', label: 'Nữ Anh-Mỹ tự nhiên (Ava)', language: 'en', gender: 'female', voice_name: 'en-US-AvaNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nữ tiếng Anh hiện đại, cực kỳ tự nhiên' },
  { id: 'en_female_expressive', label: 'Nữ Anh năng động (Aria)', language: 'en', gender: 'female', voice_name: 'en-US-AriaNeural', pitch_hz: 3, rate_pct: 8, description: 'Giọng nữ sắc nét hợp review & kể chuyện kịch tính' },
  { id: 'en_male_natural', label: 'Nam Anh-Mỹ tự nhiên (Andrew)', language: 'en', gender: 'male', voice_name: 'en-US-AndrewNeural', pitch_hz: 0, rate_pct: 0, description: 'Giọng nam tiếng Anh ấm áp, chân thực như người thật' },
  { id: 'en_male_deep', label: 'Nam Anh trầm điện ảnh (Christopher)', language: 'en', gender: 'male', voice_name: 'en-US-ChristopherNeural', pitch_hz: -8, rate_pct: -3, description: 'Giọng nam trầm sâu cho trailer / phim hành động' },
]

const LEGACY_BACKUP_VOICES = new Set([
  'en-US-AvaMultilingualNeural',
  'en-US-AndrewMultilingualNeural',
])

export function restoreChosenViVoice(seg, audioMix = {}) {
  if (!seg || !LEGACY_BACKUP_VOICES.has(seg.voice_name)) return seg
  const presetId =
    seg.voice_preset ||
    (seg.gender === 'male' ? audioMix.default_male_preset || 'male_natural' : audioMix.default_female_preset || 'female_natural')
  const preset = getPresetById(presetId)
  return {
    ...seg,
    voice_preset: preset.id,
    voice_name: preset.voice_name,
    _tts_sig: '',
  }
}

export function getPresetById(id) {
  return VOICE_PRESETS_LIST.find((p) => p.id === id) || VOICE_PRESETS_LIST[0]
}
