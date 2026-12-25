// 100% Standalone Android Engine for DouyinDub Studio Pro (.APK)
// Runs completely on-device + direct cloud APIs without any PC or local server.

import { Capacitor, registerPlugin } from '@capacitor/core'
import {
  adjustClockSkewFromServerDate,
  buildEdgeTtsRequest,
  getPresetById,
  restoreChosenViVoice,
  VOICE_PRESETS_LIST,
} from './edgeTtsProtocol'
import {
  decodeMediaToMonoPcm,
  detectVocalIslands,
  encodeWav16BitMono,
  estimateSegmentPitchAndGender,
  mixFinalAudioTrack,
  dubPlacements,
  readMonoWav16FromUrl,
  readWav16SamplesFromUrl,
  timeStretchWsola,
  shortenInnerPauses,
  trimOuterSilencePcm,
  uint8ToBase64,
} from './audioDsp'
import {
  polishViLineMobile,
  bareText,
  captionsFirst,
  captionsMatchSpeech,
  resolveEffectivePronounsMobile,
  tightenForBudgetMobile,
  computeSegmentBudget,
  splitLongSourceSegmentsMobile,
  detectTextLanguage,
  transcribeIslandsMobile,
  translateSegmentsMobile,
} from './mobileTranslator'
import { runTtsRounds } from './ttsRounds'
import { renderMp4OnDevice } from './mp4Renderer'

export const isStandaloneNativeApp = () => {
  try {
    return Boolean(Capacitor?.isNativePlatform?.())
  } catch {
    return false
  }
}

const NativeStudio = registerPlugin('NativeStudio')

// ---------------------------------------------------------------------------
// IndexedDB Storage + Synchronous Media URL Registry
// ---------------------------------------------------------------------------
const DB_NAME = 'douyindub_standalone_v1'
const mediaRegistry = new Map() // projectId -> { source, thumb, dub, output, segs: {} }
const jobsMap = new Map()
let localMediaServer = null // { url: 'http://127.0.0.1:PORT', token: '...' }
let mediaServerPromise = null

async function ensureLocalMediaServer() {
  if (localMediaServer?.url) return localMediaServer
  if (!isStandaloneNativeApp() || typeof NativeStudio.getMediaServerInfo !== 'function') return null
  if (!mediaServerPromise) {
    mediaServerPromise = NativeStudio.getMediaServerInfo()
      .then((info) => {
        if (info?.url && info?.token) {
          localMediaServer = { url: info.url, token: info.token }
        }
        return localMediaServer
      })
      .catch(() => null)
      .finally(() => {
        mediaServerPromise = null
      })
  }
  return mediaServerPromise
}

const DEFAULT_SETTINGS = {
  translation_provider: 'auto',
  gemini_api_key: '',
  gemini_model: 'gemini-3.5-flash-lite',
  openai_base_url: 'https://api.openai.com/v1',
  openai_api_key: '',
  openai_model: 'gpt-4o-mini',
  whisper_model: 'small',
  douyin_parser_url: '',
  douyin_parser_token: '',
  cookies_present: true,
  cookies_size: 0,
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('projects')) {
        db.createObjectStore('projects', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbGet(storeName, key) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const req = tx.objectStore(storeName).get(key)
    req.onsuccess = () => resolve(req.result || null)
    req.onerror = () => reject(req.error)
  })
}

async function idbPut(storeName, val) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).put(val)
    tx.oncomplete = () => resolve(val)
    tx.onerror = () => reject(tx.error)
  })
}

async function idbDelete(storeName, key) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).delete(key)
    tx.oncomplete = () => resolve(true)
    tx.onerror = () => reject(tx.error)
  })
}

async function idbGetAll(storeName) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const req = tx.objectStore(storeName).getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}

function toWebViewUrl(absPath, version = '') {
  if (!absPath) return ''
  if (localMediaServer?.url && localMediaServer?.token) {
    const vPart = version ? `&v=${encodeURIComponent(String(version))}` : ''
    return `${localMediaServer.url}/media?token=${localMediaServer.token}&path=${encodeURIComponent(absPath)}${vPart}`
  }
  const converted = Capacitor.convertFileSrc(absPath)
  if (!version) return converted
  return `${converted}${converted.includes('?') ? '&' : '?'}v=${version}`
}

function syncProjectMediaRegistry(proj) {
  if (!proj?.id) return
  const paths = proj._native_paths || {}
  mediaRegistry.set(proj.id, {
    source: paths.source || '',
    playable: paths.playable || '',
    thumb: paths.thumb || '',
    dub: paths.dub || '',
    output: paths.output || '',
    segs: { ...(paths.segs || {}) },
  })
}

async function loadSettingsMobile() {
  const row = await idbGet('kv', 'settings')
  const saved = row?.value || {}
  const merged = { ...DEFAULT_SETTINGS, ...saved }
  if (!merged.gemini_model || merged.gemini_model === 'gemini-2.5-flash') {
    merged.gemini_model = 'gemini-3.5-flash-lite'
  }
  return merged
}

async function saveSettingsMobile(patch) {
  const cur = await loadSettingsMobile()
  const next = { ...cur, ...patch }
  await idbPut('kv', { key: 'settings', value: next })
  return next
}

async function saveProjectMobile(project) {
  const next = {
    ...project,
    updated_at: new Date().toISOString(),
  }
  syncProjectMediaRegistry(next)
  await idbPut('projects', next)
  return next
}

function makeDefaultProject({ id, title, sourceUrl, platform, width, height, duration, nativePaths }) {
  const now = new Date().toISOString()
  const w = width || 1080
  const h = height || 1920
  const isPortrait = h >= w
  const autoFontSize = Math.max(18, Math.min(52, Math.round(h * (isPortrait ? 0.023 : 0.038))))
  const autoMarginV = Math.max(24, Math.min(220, Math.round(h * (isPortrait ? 0.073 : 0.065))))
  return {
    id,
    title: title || 'Video Douyin mới',
    source_url: sourceUrl || '',
    platform: platform || 'douyin',
    created_at: now,
    updated_at: now,
    width: w,
    height: h,
    fps: 30,
    duration: Number((duration || 0).toFixed(3)),
    has_audio: true,
    thumbnail_file: nativePaths?.thumb ? 'thumb.jpg' : null,
    source_video_file: 'source.mp4',
    dub_preview_file: null,
    output_video_file: null,
    language: 'zh',
    target_language: 'vi',
    segments: [],
    blur_boxes: [
      {
        id: Math.random().toString(36).slice(2, 10),
        name: 'Che phụ đề đáy',
        enabled: false,
        mode: 'boxblur',
        x: 0.06,
        y: 0.76,
        w: 0.88,
        h: 0.11,
        strength: 22,
        color: '#000000',
        opacity: 0.75,
      },
    ],
    subtitle_style: {
      enabled: true,
      font_name: 'Be Vietnam Pro',
      font_size: autoFontSize,
      primary_color: '#FFFFFF',
      outline_color: '#000000',
      outline_width: Math.max(2, Math.round(autoFontSize / 15)),
      bg_box: true,
      bg_opacity: 0.55,
      margin_v: autoMarginV,
      pos_x: 0.5,
      pos_y: null,
      align: 'center',
      lock_to_blur: false,
      bold: true,
    },
    audio_mix: {
      original_volume: 0.22,
      dub_volume: 1.05,
      auto_ducking: true,
      ducking_level: 0.25,
      dub_mode: 'multi_speaker',
      single_preset: null,
      single_pitch_hz: null,
      single_rate_pct: null,
      default_male_preset: 'male_natural',
      default_female_preset: 'female_natural',
      pitch_threshold_hz: 165,
    },
    translation_config: {
      style: 'auto_smooth',
      first_person: '',
      first_plural: '',
      second_person: '',
      second_plural: '',
      third_male: '',
      third_female: '',
      person_noun: '',
      context_note: '',
    },
    _native_paths: nativePaths || {},
  }
}

// ---------------------------------------------------------------------------
// Background Job Runner (mirrors Backend JobManager)
// ---------------------------------------------------------------------------
function createMobileJob(type, projectId, step = 'Đang xử lý...') {
  const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const job = {
    id,
    project_id: projectId,
    type,
    status: 'running',
    progress: 5,
    step,
    logs: [],
    error: null,
    result: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  jobsMap.set(id, job)
  return job
}

function updateMobileJob(jobId, patch) {
  const cur = jobsMap.get(jobId)
  if (!cur) return
  Object.assign(cur, patch, { updated_at: new Date().toISOString() })
}

function runMobileJob(job, asyncFn) {
  setTimeout(async () => {
    try {
      const res = await asyncFn((progress, step) => {
        updateMobileJob(job.id, { progress, step })
      })
      updateMobileJob(job.id, {
        status: 'completed',
        progress: 100,
        step: 'Hoàn tất!',
        result: res || {},
      })
    } catch (err) {
      updateMobileJob(job.id, {
        status: 'failed',
        error: err?.message || String(err),
        step: 'Thất bại',
      })
    }
  }, 10)
  return job
}

// ---------------------------------------------------------------------------
// Video Probe & Thumbnail Capture + 3-Tier Douyin No-Watermark Downloader
// ---------------------------------------------------------------------------
async function probeVideoAndCreateThumbnail(projectId, absVideoPath) {
  await ensureLocalMediaServer()
  const videoUrl = toWebViewUrl(absVideoPath, Date.now())
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous' // video đến từ http://127.0.0.1: thiếu CORS thì canvas.toDataURL bị chặn, mất ảnh bìa
  video.muted = true
  video.playsInline = true
  video.preload = 'metadata'
  video.src = videoUrl

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Hết thời gian đọc thông tin video.')), 15000)
    video.onloadedmetadata = () => {
      clearTimeout(t)
      resolve()
    }
    video.onerror = () => {
      clearTimeout(t)
      reject(new Error('Định dạng video không hợp lệ hoặc bị hỏng.'))
    }
  })

  const width = video.videoWidth || 1080
  const height = video.videoHeight || 1920
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 10

  let thumbAbsPath = ''
  try {
    await new Promise((resolve) => {
      video.onseeked = () => resolve()
      setTimeout(resolve, 1200)
      video.currentTime = Math.min(1.0, duration * 0.15)
    })
    const tw = 320
    const th = Math.max(180, Math.round((tw * height) / Math.max(1, width)))
    const canvas = document.createElement('canvas')
    canvas.width = tw
    canvas.height = th
    const ctx = canvas.getContext('2d')
    ctx.drawImage(video, 0, 0, tw, th)
    const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.82)
    const saved = await NativeStudio.writeAppFileBase64({
      relPath: `projects/${projectId}/thumb.jpg`,
      base64: jpegDataUrl,
    })
    thumbAbsPath = saved.path
  } catch {
    // non-fatal thumbnail skip
  }

  return { width, height, duration, thumbAbsPath }
}

function extractFirstUrl(rawText) {
  const m = String(rawText || '').match(/https?:\/\/[^\s"'<>]+/i)
  if (!m) throw new Error('Không tìm thấy đường dẫn hợp lệ trong nội dung đã dán.')
  return m[0].replace(/[.,;!?)\]}>]+$/, '')
}

async function resolveAndDownloadDouyinMobile(urlOrText, projectId, settings, onProgress) {
  const cleanUrl = extractFirstUrl(urlOrText)
  const mobileUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
  const relVideo = `projects/${projectId}/source.mp4`

  // Tier 1: Optional Custom Parser URL in Settings
  if ((settings.douyin_parser_url || '').trim()) {
    try {
      onProgress?.(18, 'Đang phân tích link qua Parser tùy chọn...')
      const pUrl = settings.douyin_parser_url.includes('{url}')
        ? settings.douyin_parser_url.replace('{url}', encodeURIComponent(cleanUrl))
        : `${settings.douyin_parser_url}${settings.douyin_parser_url.includes('?') ? '&' : '?'}url=${encodeURIComponent(cleanUrl)}`
      const r = await NativeStudio.httpRequest({ url: pUrl, method: 'GET' })
      if (r.status === 200) {
        const j = JSON.parse(r.text || '{}')
        const dlUrl = j.video_url || j?.data?.play || j?.data?.hdplay || j?.data?.nwm_video_url
        if (dlUrl) {
          onProgress?.(45, 'Đang tải video gốc không logo về điện thoại...')
          const dl = await NativeStudio.downloadToAppFile({
            url: dlUrl,
            relPath: relVideo,
            headers: { 'User-Agent': mobileUa },
          })
          if (dl.size > 15000) {
            return { path: dl.path, title: j.title || j?.data?.title || 'Video Douyin', url: cleanUrl }
          }
        }
      }
    } catch {
      // continue to Tier 2
    }
  }

  // Tier 2: Direct Douyin Shortlink & _ROUTER_DATA No-Watermark Resolver
  try {
    onProgress?.(22, 'Đang bóc tách luồng video gốc không logo...')
    const r1 = await NativeStudio.httpRequest({
      url: cleanUrl,
      method: 'GET',
      headers: { 'User-Agent': mobileUa },
      followRedirects: true,
    })
    const landed = r1.url || cleanUrl
    const idMatch = landed.match(/\/(?:video|note)\/(\d{15,22})/) || landed.match(/modal_id=(\d{15,22})/)
    const awemeId = idMatch ? idMatch[1] : ''

    let html = r1.text || ''
    if (awemeId && !html.includes('_ROUTER_DATA')) {
      const sharePage = await NativeStudio.httpRequest({
        url: `https://www.iesdouyin.com/share/video/${awemeId}/`,
        method: 'GET',
        headers: { 'User-Agent': mobileUa, Referer: 'https://www.douyin.com/' },
      })
      html = sharePage.text || html
    }

    const routerIdx = html.indexOf('window._ROUTER_DATA')
    if (routerIdx >= 0) {
      const eqIdx = html.indexOf('=', routerIdx)
      const scriptEnd = html.indexOf('</script>', eqIdx)
      if (eqIdx > 0 && scriptEnd > eqIdx) {
        const rawJson = html
          .slice(eqIdx + 1, scriptEnd)
          .trim()
          .replace(/;\s*$/, '')
        const data = JSON.parse(rawJson)
        const jsonStr = JSON.stringify(data)
        const urlMatches = jsonStr.match(/https?:\\?\/\\?\/[^"'\s]+play(?:wm)?[^"'\s]*/gi) || []
        // Ưu tiên luồng H.264 (avc1) trước ByteVC1/HEVC (hev1) để WebView <video> luôn giải mã được hình
        urlMatches.sort((a, b) => {
          const score = (u) => (/bytevc1|h265|hevc/i.test(u) ? 2 : /h264/i.test(u) ? 0 : 1)
          return score(a) - score(b)
        })
        const titleMatch = jsonStr.match(/"desc"\s*:\s*"([^"]*)"/)
        const title = titleMatch ? titleMatch[1].slice(0, 80) : 'Video Douyin'

        for (const rawCandidate of urlMatches) {
          const unescaped = rawCandidate.replace(/\\u002F/gi, '/').replace(/\\\//g, '/')
          const noWm = unescaped.replace('/playwm/', '/play/').replace('playwm', 'play')
          onProgress?.(50, 'Đang tải luồng MP4 HD sạch logo...')
          try {
            const dl = await NativeStudio.downloadToAppFile({
              url: noWm,
              relPath: relVideo,
              headers: { 'User-Agent': mobileUa, Referer: 'https://www.douyin.com/' },
            })
            if (dl.size > 20000) {
              return { path: dl.path, title, url: cleanUrl }
            }
          } catch {
            // try next URL
          }
        }
      }
    }
  } catch {
    // continue to Tier 3
  }

  // Tier 3: Public HD Watermark-Free Resolver Fallback (Douyin / TikTok)
  onProgress?.(35, 'Đang kết nối cổng giải mã HD dự phòng...')
  const apiResp = await NativeStudio.httpRequest({
    url: 'https://www.tikwm.com/api/',
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded; charset=utf-8',
    headers: { 'User-Agent': mobileUa },
    body: `url=${encodeURIComponent(cleanUrl)}&hd=1`,
  })
  if (apiResp.status === 200) {
    const parsed = JSON.parse(apiResp.text || '{}')
    const info = parsed?.data || {}
    // Ưu tiên info.play (chuẩn H.264 avc1 sạch logo) trước info.hdplay (thường là ByteVC1 hev1 gây mất hình trên WebView)
    let playUrl = info.play || info.hdplay || ''
    if (playUrl && playUrl.startsWith('/')) {
      playUrl = `https://www.tikwm.com${playUrl}`
    }
    if (playUrl) {
      onProgress?.(58, 'Đang tải MP4 gốc không logo về máy...')
      const dl = await NativeStudio.downloadToAppFile({
        url: playUrl,
        relPath: relVideo,
        headers: { 'User-Agent': mobileUa },
      })
      if (dl.size > 20000) {
        return {
          path: dl.path,
          title: (info.title || 'Video Douyin').slice(0, 80),
          url: cleanUrl,
        }
      }
    }
  }

  throw new Error(
    'Link này đang bị Douyin chặn tải trực tiếp. Bạn hãy bấm "Tải MP4 từ máy" chọn video trong thư viện điện thoại hoặc cấu hình Parser URL trong Cài đặt.'
  )
}

// ---------------------------------------------------------------------------
// Neural Edge-TTS Synthesis + 24kHz Outer-Silence Trim + WSOLA Fit on Android
// ---------------------------------------------------------------------------
async function synthesizeTrimmedPcmMobile({ text, voiceName, pitchHz, ratePct, tempKey }) {
  const clean = String(text || '').trim()
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) {
    return new Float32Array(0)
  }

  const relMp3 = `cache/tts_${tempKey}.mp3`
  let lastErr = null

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const req = buildEdgeTtsRequest({
        text: clean,
        voiceName,
        pitchHz,
        ratePct,
      })
      const res = await NativeStudio.edgeTtsSynthesize({
        ...req,
        relPath: relMp3,
      })
      const mp3Url = toWebViewUrl(res.path, Date.now())
      const rawPcm = await decodeMediaToMonoPcm(mp3Url, 24000)
      return trimOuterSilencePcm(rawPcm, 24000)
    } catch (err) {
      lastErr = err
      const msg = String(err?.message || err)
      const dateMatch = msg.match(/serverDate=([^\n|]+)/)
      if (dateMatch && dateMatch[1]) {
        adjustClockSkewFromServerDate(dateMatch[1].trim())
      }
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
    }
  }
  throw lastErr || new Error('Không thể tạo giọng đọc Edge-TTS.')
}

async function extractProjectAudioPcm(projectId, targetSr = 16000, read = readMonoWav16FromUrl) {
  const srcRel = `projects/${projectId}/source.mp4`
  const dstRel = `projects/${projectId}/audio_${targetSr}.wav`
  try {
    const res = await NativeStudio.extractAudioToWav16BitMono({
      srcRelPath: srcRel,
      dstRelPath: dstRel,
      targetSampleRate: targetSr,
    })
    return await read(toWebViewUrl(res.path, Date.now()))
  } catch (err) {
    console.warn('Native MediaCodec audio extract fallback to WebAudio:', err)
    const srcUrl = standaloneMediaUrls.sourceVideo(projectId, Date.now())
    return decodeMediaToMonoPcm(srcUrl, targetSr)
  }
}

async function writeUint8ChunkedToAppFile(relPath, bytes) {
  const chunkSize = 1536 * 1024
  let absPath = ''
  if (!bytes || bytes.length === 0) {
    const r = await NativeStudio.writeAppFileBase64({ relPath, base64: '', append: false })
    return r.path
  }
  for (let off = 0; off < bytes.length; off += chunkSize) {
    const slice = bytes.subarray(off, Math.min(bytes.length, off + chunkSize))
    const res = await NativeStudio.writeAppFileBase64({
      relPath,
      base64: uint8ToBase64(slice),
      append: off > 0,
    })
    absPath = res.path
  }
  return absPath
}

async function generateSegmentTtsMobile(project, seg, nextSeg, existingAbsPath = '') {
  const updated = { ...seg }
  const text = String(updated.vi_text || updated.source_text || '').trim()
  if (!text || !/[\p{L}\p{N}]/u.test(text)) {
    updated.tts_file = null
    updated.tts_duration = 0
    updated.applied_tempo = 1.0
    updated.overflow = false
    updated._tts_sig = ''
    return { segment: updated, absPath: '', cacheHit: false }
  }

  const sr = 24000
  const baseSlot = Math.max(0.25, updated.end - updated.start)
  const hardMaxSlot = nextSeg
    ? Math.max(baseSlot, nextSeg.start - 0.05 - updated.start)
    : Math.max(baseSlot, Math.max(updated.end, project.duration || updated.end + 0.5) - updated.start)
  const targetSlot = baseSlot + Math.min(0.4, Math.max(0, hardMaxSlot - baseSlot))
  const ttsSig = `${updated.voice_name}|${updated.pitch_hz}|${updated.rate_pct}|${baseSlot.toFixed(2)}|${hardMaxSlot.toFixed(2)}|${text}`

  // Fast lossless cache hit for unchanged lines (saves 100% network time when re-generating long videos)
  if (
    existingAbsPath &&
    updated._tts_sig === ttsSig &&
    updated.tts_file &&
    updated.tts_duration > 0.05
  ) {
    return { segment: updated, absPath: existingAbsPath, cacheHit: true }
  }

  const rawPcm = await synthesizeTrimmedPcmMobile({
    text,
    voiceName: updated.voice_name,
    pitchHz: updated.pitch_hz,
    ratePct: updated.rate_pct,
    tempKey: `${project.id}_${updated.id}`,
  })
  // Dài hơn khung thì rút quãng nghỉ giữa câu trước, để đỡ phải ép đọc nhanh
  const fitPcm = rawPcm.length / sr > targetSlot ? shortenInnerPauses(rawPcm, sr) : rawPcm
  const rawDur = fitPcm.length / sr

  let finalPcm = fitPcm
  let appliedTempo = 1.0
  let overflow = false

  if (rawDur > targetSlot && rawDur <= hardMaxSlot) {
    appliedTempo = Math.min(1.22, Number((rawDur / Math.max(0.2, targetSlot)).toFixed(3)))
    if (appliedTempo > 1.02) {
      finalPcm = timeStretchWsola(fitPcm, sr, appliedTempo)
    } else {
      appliedTempo = 1.0
    }
  } else if (rawDur > hardMaxSlot) {
    const neededHard = rawDur / Math.max(0.2, hardMaxSlot)
    const neededTarget = rawDur / Math.max(0.2, Math.min(targetSlot, hardMaxSlot))
    appliedTempo = Math.min(1.32, Number(Math.max(neededHard, Math.min(1.22, neededTarget)).toFixed(3)))
    finalPcm = timeStretchWsola(fitPcm, sr, appliedTempo)
    overflow = neededHard > 1.32
  }

  const wavBytes = encodeWav16BitMono(finalPcm, sr)
  const relWav = `projects/${project.id}/tts/seg_${updated.id}.wav`
  const saved = await NativeStudio.writeAppFileBase64({
    relPath: relWav,
    base64: uint8ToBase64(wavBytes),
  })

  updated.tts_file = `tts/seg_${updated.id}.wav`
  updated.tts_duration = Number((finalPcm.length / sr).toFixed(3))
  updated.applied_tempo = appliedTempo
  updated.overflow = overflow
  updated._tts_sig = ttsSig
  return { segment: updated, absPath: saved.path, cacheHit: false }
}

async function rebuildDubPreviewMobile(project) {
  const sr = 24000
  const ordered = [...(project.segments || [])].sort((a, b) => a.start - b.start)
  const totalDur = Math.max(
    1.0,
    project.duration || 0,
    ...ordered.map((s) => s.start + Math.max(s.tts_duration || 0, s.end - s.start))
  )
  const paths = project._native_paths || { segs: {} }
  const dstRelPath = `projects/${project.id}/dub_preview.wav`

  // Fast Native Java Streaming Mixer: < 0.5s & < 2MB RAM even on 1-hour (3,600s) videos!
  if (typeof NativeStudio.buildDubPreviewWavNative === 'function') {
    try {
      const placements = []
      for (const seg of ordered) {
        const segAbs = paths.segs?.[seg.id]
        if (seg.tts_file && segAbs) {
          placements.push({ path: segAbs, start: seg.start })
        }
      }
      const nativeRes = await NativeStudio.buildDubPreviewWavNative({
        dstRelPath,
        totalDurationSec: totalDur,
        sampleRate: sr,
        placements,
      })
      if (nativeRes?.path) {
        return nativeRes.path
      }
    } catch (err) {
      console.warn('Native dub_preview streaming fallback to JS:', err)
    }
  }

  const totalSamples = Math.ceil(totalDur * sr)
  const track = new Float32Array(totalSamples)

  for (const seg of ordered) {
    if (!seg.tts_file) continue
    const segAbs = paths.segs?.[seg.id]
    if (!segAbs) continue
    const pcm = await readMonoWav16FromUrl(toWebViewUrl(segAbs, Date.now())).catch(() => null)
    if (!pcm || !pcm.length) continue
    const sIdx = Math.max(0, Math.round(seg.start * sr))
    const eIdx = Math.min(totalSamples, sIdx + pcm.length)
    for (let i = sIdx; i < eIdx; i++) {
      track[i] = Math.max(-0.96, Math.min(0.96, track[i] + pcm[i - sIdx]))
    }
  }

  const wavBytes = encodeWav16BitMono(track, sr)
  return writeUint8ChunkedToAppFile(dstRelPath, wavBytes)
}

// ---------------------------------------------------------------------------
// Public Standalone API & Media URLs (100% Drop-in Compatible with client.js)
// ---------------------------------------------------------------------------
export const standaloneMediaUrls = {
  sourceVideo: (id, v = '') => {
    const entry = mediaRegistry.get(id)
    return toWebViewUrl(entry?.playable || entry?.source, v)
  },
  dubPreview: (id, v = '') => toWebViewUrl(mediaRegistry.get(id)?.dub, v),
  segmentAudio: (id, segId, v = '') => toWebViewUrl(mediaRegistry.get(id)?.segs?.[segId], v),
  outputVideo: (id, _download = false, v = '') => toWebViewUrl(mediaRegistry.get(id)?.output, v),
  thumbnail: (id) => toWebViewUrl(mediaRegistry.get(id)?.thumb, ''),
}

function determineSubtitleCropNorm(project) {
  const isPortrait = (project?.height || 1920) > (project?.width || 1080)
  let y0 = isPortrait ? 0.64 : 0.72
  let y1 = 0.98
  const x0 = 0.06
  const x1 = 0.94

  for (const b of project?.blur_boxes || []) {
    if (b && b.enabled && (b.w || 0) >= 0.30 && (b.y || 0) >= 0.45) {
      y0 = Math.min(y0, Math.max(0.40, b.y - 0.03))
      y1 = Math.max(y1, Math.min(1.0, b.y + (b.h || 0.1) + 0.03))
    }
  }
  return { normX0: x0, normY0: y0, normX1: x1, normY1: y1 }
}

function alignAudioWithOcrMobile(audioSegs, ocrSegs) {
  if (!ocrSegs || !ocrSegs.length) return audioSegs
  if (!audioSegs || !audioSegs.length) return ocrSegs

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
      if (oNorm && ratio >= 0.50 && ratio <= 1.85) {
        copy.source_text = String(oSeg.source_text || '').trim()
        usedOcr.add(oSeg.id)
      }
      fused.push(copy)
    } else if (strong.length >= 2 && strong.length <= 4) {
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

export const standaloneApi = {
  async health() {
    const [settings] = await Promise.all([loadSettingsMobile(), ensureLocalMediaServer()])
    return {
      status: 'ok',
      standalone_apk: true,
      ffmpeg: true,
      ffprobe: true,
      whisper_device: (settings.gemini_api_key || '').trim() ? 'gemini-audio' : 'on-device',
      whisper_model: settings.whisper_model || 'small',
      cookies_present: true,
      cookies_size: 0,
    }
  },

  getSettings: () => loadSettingsMobile(),
  updateSettings: (payload) => saveSettingsMobile(payload),
  uploadCookies: async (file) => {
    const text = await file.text()
    await idbPut('kv', { key: 'cookies', value: text })
    return { ok: true, size: text.length }
  },

  async listProjects() {
    await ensureLocalMediaServer()
    const all = await idbGetAll('projects')
    all.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    for (const p of all) syncProjectMediaRegistry(p)
    return all.map((p) => ({
      id: p.id,
      title: p.title,
      platform: p.platform,
      created_at: p.created_at,
      updated_at: p.updated_at,
      width: p.width,
      height: p.height,
      fps: p.fps,
      duration: p.duration,
      segment_count: (p.segments || []).length,
      has_dub_preview: Boolean(p.dub_preview_file),
      has_output: Boolean(p.output_video_file),
      thumbnail_url: p._native_paths?.thumb ? toWebViewUrl(p._native_paths.thumb) : null,
    }))
  },

  async getProject(id) {
    await ensureLocalMediaServer()
    const proj = await idbGet('projects', id)
    if (!proj) throw new Error('Không tìm thấy dự án trên điện thoại.')
    syncProjectMediaRegistry(proj)
    return proj
  },

  async ensurePlayableVideo(id, { force = false, onProgress = null } = {}) {
    await standaloneApi.getProject(id)
    if (typeof NativeStudio.ensurePlayableVideoNative !== 'function') {
      return { playable: '', transcoded: false }
    }
    let listenerHandle = null
    try {
      if (onProgress && typeof NativeStudio.addListener === 'function') {
        listenerHandle = await NativeStudio.addListener('videoCompatProgress', (ev) => {
          if (ev && typeof ev.progress === 'number') {
            onProgress(ev.progress, ev.step || 'Đang đồng bộ hình H.264 tương thích...')
          }
        }).catch(() => null)
      }
      const res = await NativeStudio.ensurePlayableVideoNative({
        srcRelPath: `projects/${id}/source.mp4`,
        dstRelPath: `projects/${id}/playable_h264.mp4`,
        force: Boolean(force),
      })
      if (res?.path && res.isDistinctFile) {
        // Chuyển mã mất hàng phút: đọc lại bản mới nhất rồi mới ghi, không đè lên chỉnh sửa vừa lưu
        const proj = await standaloneApi.getProject(id)
        await saveProjectMobile({ ...proj, _native_paths: { ...(proj._native_paths || {}), playable: res.path } })
        return { playable: res.path, transcoded: Boolean(res.transcoded) }
      }
      return { playable: '', transcoded: false }
    } finally {
      if (listenerHandle && typeof listenerHandle.remove === 'function') {
        await listenerHandle.remove().catch(() => {})
      }
    }
  },

  async saveProject(id, project) {
    const existing = await idbGet('projects', id)
    const merged = {
      ...(existing || {}),
      ...project,
      id,
      _native_paths: project._native_paths || existing?._native_paths || {},
    }
    return saveProjectMobile(merged)
  },

  async deleteProject(id) {
    await idbDelete('projects', id)
    mediaRegistry.delete(id)
    await NativeStudio.deleteAppPath({ relPath: `projects/${id}` }).catch(() => {})
    return { ok: true }
  },

  async importUrl(urlOrText, title = null) {
    const projectId = Math.random().toString(36).slice(2, 12)
    const job = createMobileJob('import_url', projectId, 'Đang phân tích link Douyin...')
    runMobileJob(job, async (prog) => {
      const settings = await loadSettingsMobile()
      const dl = await resolveAndDownloadDouyinMobile(urlOrText, projectId, settings, prog)
      prog(82, 'Đang trích xuất độ phân giải & ảnh thu nhỏ...')
      const meta = await probeVideoAndCreateThumbnail(projectId, dl.path)
      const project = makeDefaultProject({
        id: projectId,
        title: title || dl.title,
        sourceUrl: dl.url,
        platform: 'douyin',
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
        nativePaths: { source: dl.path, thumb: meta.thumbAbsPath, segs: {} },
      })
      await saveProjectMobile(project)
      return { project_id: projectId, project }
    })
    return { job_id: job.id, project_id: projectId }
  },

  async pickAndUploadVideoNative(onProgress = null) {
    await ensureLocalMediaServer()
    let listenerHandle = null
    try {
      if (onProgress && typeof NativeStudio.addListener === 'function') {
        listenerHandle = await NativeStudio.addListener('importProgress', (ev) => {
          if (ev && typeof ev.progress === 'number') {
            onProgress(ev.progress, ev.step || 'Đang nhập video siêu tốc...')
          }
        })
      }
      const res = await NativeStudio.pickAndImportVideo()
      if (!res || res.cancelled) {
        return null
      }
      const project = makeDefaultProject({
        id: res.projectId,
        title: res.title || 'Video từ điện thoại',
        sourceUrl: '',
        platform: 'local',
        width: res.width || 1080,
        height: res.height || 1920,
        duration: res.duration || 10,
        nativePaths: {
          source: res.path,
          thumb: res.thumbPath || '',
          segs: {},
        },
      })
      project.has_audio = res.hasAudio !== false
      return saveProjectMobile(project)
    } finally {
      if (listenerHandle && typeof listenerHandle.remove === 'function') {
        await listenerHandle.remove().catch(() => {})
      }
    }
  },

  async uploadVideo(file, onProgress = null) {
    await ensureLocalMediaServer()
    if (!file) {
      return standaloneApi.pickAndUploadVideoNative(onProgress)
    }
    const projectId = Math.random().toString(36).slice(2, 12)
    const relPath = `projects/${projectId}/source.mp4`
    const totalSize = Number(file.size) || 0
    if (totalSize <= 0) {
      throw new Error('File video rỗng hoặc không đọc được từ Bộ sưu tập.')
    }
    // Stream via File.slice() in 2MB chunks so 20-60 min videos (hundreds of MB / GB) NEVER spike RAM or crash WebView
    const chunkSize = 2048 * 1024
    let absPath = ''
    const sizeMb = (totalSize / (1024 * 1024)).toFixed(1)
    for (let off = 0; off < totalSize; off += chunkSize) {
      const end = Math.min(totalSize, off + chunkSize)
      const sliceAb = await file.slice(off, end).arrayBuffer()
      const chunkBytes = new Uint8Array(sliceAb)
      const res = await NativeStudio.writeAppFileBase64({
        relPath,
        base64: uint8ToBase64(chunkBytes),
        append: off > 0,
      })
      absPath = res.path
      if (onProgress) {
        const pct = Math.min(90, Math.max(5, Math.round((end / totalSize) * 90)))
        onProgress(pct, `Đang nạp video từ Bộ sưu tập (${pct}% · ${sizeMb} MB)...`)
      }
    }
    onProgress?.(94, 'Đang đọc độ phân giải & tạo ảnh thu nhỏ...')
    const meta = await probeVideoAndCreateThumbnail(projectId, absPath)
    const title = String(file.name || 'Video từ điện thoại').replace(/\.[^.]+$/, '')
    const project = makeDefaultProject({
      id: projectId,
      title,
      sourceUrl: '',
      platform: 'local',
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      nativePaths: { source: absPath, thumb: meta.thumbAbsPath, segs: {} },
    })
    return saveProjectMobile(project)
  },

  async transcribe(id, language = 'auto', _whisperModel = null, mode = 'hybrid_audio_ocr') {
    const proj = await standaloneApi.getProject(id)
    const effMode = mode || 'hybrid_audio_ocr'
    const stepInit =
      effMode === 'ocr_only' || effMode === 'auto_ocr'
        ? 'Đang quét phụ đề cứng siêu tốc (ML Kit On-Device)...'
        : 'Đang phân tích giọng nói & căn nhịp 5ms đa nhân...'
    const job = createMobileJob('transcribe', id, stepInit)

    runMobileJob(job, async (prog) => {
      const settings = await loadSettingsMobile()
      const srcRelPath = `projects/${id}/source.mp4`
      const pcmRelPath = `projects/${id}/audio_16k.pcm`
      const threshold = proj.audio_mix?.pitch_threshold_hz || 165
      const malePreset = getPresetById(proj.audio_mix?.default_male_preset || 'male_natural')
      const femalePreset = getPresetById(proj.audio_mix?.default_female_preset || 'female_natural')
      const cropNorm = determineSubtitleCropNorm(proj)

      let listenerHandle = null
      // Nghe giọng và quét chữ chạy cùng lúc: chỉ cho quét chữ ghi lên thanh tiến trình sau khi nghe xong
      let muteNative = false
      let sttDone = false
      if (typeof NativeStudio.addListener === 'function') {
        listenerHandle = await NativeStudio.addListener('transcribeProgress', (ev) => {
          if (!muteNative && ev && typeof ev.progress === 'number') {
            const pct = sttDone ? 80 + Math.round(ev.progress / 10) : ev.progress
            prog(pct, sttDone ? `Đã nghe xong, đang khớp chữ: ${ev.step}` : ev.step || 'Đang xử lý...')
          }
        }).catch(() => null)
      }

      try {
        const attachPresetsAndGender = (segs, pitchResults = null) =>
          segs.map((s, idx) => {
            const pr = pitchResults?.[idx]
            const gender = pr?.gender || s.gender || 'female'
            const detectedGender = pr?.detectedGender || s.detectedGender || s.detected_gender || 'unknown'
            const pitchHz = pr?.pitchHz !== undefined ? pr.pitchHz : (s.pitchHz ?? s.detected_pitch_hz ?? null)
            const preset = gender === 'male' ? malePreset : femalePreset
            return {
              id: s.id || Math.random().toString(36).slice(2, 10),
              index: idx + 1,
              start: s.start,
              end: s.end,
              source_text: s.source_text || '',
              vi_text: '',
              note: '',
              gender,
              detected_gender: detectedGender,
              detected_pitch_hz: pitchHz,
              voice_preset: preset.id,
              voice_name: preset.voice_name,
              pitch_hz: preset.pitch_hz,
              rate_pct: preset.rate_pct,
              tts_file: null,
              tts_duration: 0,
              applied_tempo: 1.0,
              overflow: false,
            }
          })

        const runNativeOcr = async (speechIntervals = null, budgetMs = 0) => {
          const ocrRes = await NativeStudio.extractOcrSubtitlesNative({
            srcRelPath,
            language: language || proj.language || 'zh',
            ...cropNorm,
            ...(budgetMs ? { budgetMs } : {}),
            ...(Array.isArray(speechIntervals) && speechIntervals.length > 0
              ? { speechIntervals: speechIntervals.map((c) => ({ start: c.start, end: c.end })) }
              : {}),
          })
          return Array.isArray(ocrRes?.segments) ? ocrRes.segments : []
        }

        let finalAnalyzed = []
        let warning = ''
        let missingSttCount = 0

        const transcribeAnalyzedIslands = async (audioAnalysis) => {
          const nativeIslands = Array.isArray(audioAnalysis?.islands) ? audioAnalysis.islands : []
          if (nativeIslands.length === 0) return []

          const adtsRelPath = audioAnalysis?.adtsRelPath || pcmRelPath.replace(/\.pcm$/, '.aac')
          const geminiKey = (settings.gemini_api_key || '').trim()
          const hasGeminiKey = Boolean(geminiKey)
          // Không giải mã sẵn toàn bộ 115MB PCM vào WebView RAM: transcribeIslandsMobile sẽ cắt trực tiếp
          // từng đoạn nhỏ qua readWavBatch từ cache audio_16k.pcm (nhanh hơn ~100x, <2MB RAM).
          const rawSegs = await transcribeIslandsMobile({
            pcm16k: null,
            loadFallbackPcm: () => extractProjectAudioPcm(id, 16000),
            nativeGeminiAudioBatch: hasGeminiKey
              ? ({ modelId, promptText, slices }) =>
                  NativeStudio.transcribeGeminiBatchNative({
                    pcmRelPath,
                    adtsRelPath,
                    apiKey: geminiKey,
                    modelId,
                    promptText,
                    slices,
                  })
              : null,
            readWavBatch: async (chunkIslands) => {
              const r = await NativeStudio.readAudioSlicesWavBase64({
                pcmRelPath,
                slices: chunkIslands.map((c) => ({ start: c.start, end: c.end })),
              })
              return r?.clips || []
            },
            islands: nativeIslands,
            language,
            settings,
            nativeHttp: (opts) => NativeStudio.httpRequest(opts),
            onProgress: prog,
            onMissing: (n) => {
              missingSttCount = n
              warning = `Còn ${n}/${nativeIslands.length} đoạn thoại chưa nghe được do Gemini lỗi hoặc hết lượt. Bấm Tách lời lại sau ít phút.`
            },
          })
          return splitLongSourceSegmentsMobile(rawSegs)
        }

        const runNativeAudioStt = async () => {
          const audioAnalysis = await NativeStudio.analyzeAudioNative({
            srcRelPath,
            pcmRelPath,
            pitchThresholdHz: threshold,
          })
          muteNative = true
          try {
            return await transcribeAnalyzedIslands(audioAnalysis)
          } finally {
            muteNative = false
          }
        }

        if (effMode === 'ocr_only' || effMode === 'auto_ocr') {
          prog(8, 'Đang quét phụ đề trên khung hình bằng phần cứng (ML Kit Offline)...')
          const ocrSegsRaw = await runNativeOcr()
          const ocrSegs = splitLongSourceSegmentsMobile(ocrSegsRaw)
          if (effMode === 'ocr_only' || ocrSegs.length >= 2) {
            prog(92, 'Đang nhận diện giọng Nam / Nữ đa nhân...')
            let pitchList = null
            if (ocrSegs.length > 0 && proj.has_audio !== false) {
              const pRes = await NativeStudio.detectPitchBatchNative({
                srcRelPath,
                pcmRelPath,
                pitchThresholdHz: threshold,
                intervals: ocrSegs.map((s) => ({ start: s.start, end: s.end })),
              }).catch(() => null)
              pitchList = pRes?.results || null
            }
            finalAnalyzed = attachPresetsAndGender(ocrSegs, pitchList)
          } else {
            prog(15, 'Video không có phụ đề cứng -> chuyển sang Nghe giọng AI siêu tốc...')
            const audioSegs = await runNativeAudioStt()
            finalAnalyzed = attachPresetsAndGender(audioSegs)
          }
        } else if (effMode === 'hybrid_audio_ocr') {
          // Stage 1 (~1.2s, zero CPU contention): Decode 16kHz PCM + detect 5ms vocal islands + F0 gender + ADTS cache
          const audioAnalysis = await NativeStudio.analyzeAudioNative({
            srcRelPath,
            pcmRelPath,
            pitchThresholdHz: threshold,
          })
          const speechHints = Array.isArray(audioAnalysis?.islands) ? audioAnalysis.islands : []
          // Stage 2 (100% overlapped): Cloud ADTS HTTP/2 STT runs while Speech-Guided Hardware OCR jumps silent gaps!
          let sttError = null
          // Chữ phụ đề chỉ là phần phụ: quá giờ thì lấy phần đã quét, không bắt người dùng đợi
          const ocrBudgetMs = Math.round(Math.min(90, Math.max(30, (proj.duration || 60) * 0.4))) * 1000
          const ocrStarted = Date.now()
          // Quét chỗ có tiếng nói trước, còn giờ thì quét nốt khoảng trống: câu nói nhỏ dưới nhạc bộ dò giọng hay bỏ qua
          // (khoảng ngắn hơn 2,7 giây thì lượt đầu đã quét luôn: xem coalesceSpeechWindowsUs)
          const scanCaptions = async () => {
            const first = await runNativeOcr(speechHints, ocrBudgetMs)
            const gaps = []
            let cursor = 0
            for (const h of [...speechHints, { start: proj.duration || 0, end: 0 }]) {
              if (h.start - cursor > 2.7) gaps.push({ start: cursor, end: h.start })
              cursor = Math.max(cursor, h.end)
            }
            const left = ocrBudgetMs - (Date.now() - ocrStarted)
            if (!first.length || !gaps.length || left < 5000) return first
            const more = await runNativeOcr(gaps, left).catch(() => [])
            const fresh = more.filter(
              (m) =>
                !first.some(
                  (f) =>
                    Math.min(f.end, m.end) - Math.max(f.start, m.start) > 0.3 * (m.end - m.start) ||
                    (bareText(f.source_text) === bareText(m.source_text) && m.start < f.end + 0.6 && m.end > f.start - 0.6)
                )
            )
            return [...first, ...fresh].sort((x, y) => x.start - y.start)
          }
          muteNative = true
          let [audioSegs, ocrSegsRaw] = await Promise.all([
            transcribeAnalyzedIslands(audioAnalysis)
              .catch((e) => {
                sttError = e
                return []
              })
              .finally(() => {
                muteNative = false
                sttDone = true
              }),
            speechHints.length > 0 ? scanCaptions().catch(() => []) : Promise.resolve([]),
          ])
          const ocrHitCap = Date.now() - ocrStarted >= ocrBudgetMs - 1000
          // Nghe không ra gì hoặc còn thiếu đoạn ở video dài mà OCR bị chạm trần -> quét lại phụ đề cả video
          if ((!audioSegs.length && (!ocrSegsRaw.length || ocrHitCap)) || (missingSttCount > 0 && ocrHitCap)) {
            sttDone = false // chỉ còn quét chữ: hiện tiến trình thật
            prog(80, 'Đang quét bù phụ đề cho toàn bộ video...')
            ocrSegsRaw = await runNativeOcr().catch(() => ocrSegsRaw)
          }
          // Ném lỗi ở đây để không ghi đè lời thoại cũ bằng danh sách rỗng
          if (!audioSegs.length && !ocrSegsRaw.length) {
            throw sttError || new Error('Không tìm thấy lời thoại hay phụ đề trong video này.')
          }
          if (sttError) {
            warning = warning ? `${warning} · Chỉ lấy được chữ phụ đề. ${sttError.message}` : `Chỉ lấy được chữ phụ đề. ${sttError.message}`
          }
          const ocrSegs = splitLongSourceSegmentsMobile(ocrSegsRaw)
          const fused = splitLongSourceSegmentsMobile(alignAudioWithOcrMobile(audioSegs, ocrSegs))
          finalAnalyzed = attachPresetsAndGender(fused)
        } else {
          // whisper_only ("Chuyên sâu Nghe giọng (Pro)")
          const audioSegs = await runNativeAudioStt()
          finalAnalyzed = attachPresetsAndGender(audioSegs)
        }

        const fresh = await standaloneApi.getProject(id)
        const spoken = detectTextLanguage(finalAnalyzed.map((s) => s.source_text || '').join(' '))
        fresh.language = spoken || (language === 'auto' ? 'zh' : language)
        fresh.segments = finalAnalyzed
        fresh.dub_preview_file = null
        if (fresh._native_paths) {
          fresh._native_paths.dub = ''
          fresh._native_paths.segs = {}
        }
        const saved = await saveProjectMobile(fresh)
        return { project: saved, warning }
      } finally {
        if (listenerHandle && typeof listenerHandle.remove === 'function') {
          await listenerHandle.remove().catch(() => {})
        }
      }
    })
    return { job_id: job.id }
  },

  async translate(id, { segmentIds = null, contextNote = '', translationConfig = null, targetLanguage = null } = {}) {
    const proj = await standaloneApi.getProject(id)
    const tgt = targetLanguage || proj.target_language || 'vi'
    const job = createMobileJob('translate', id, 'Đang dịch ngữ cảnh & căn nhịp thời lượng...')
    runMobileJob(job, async (prog) => {
      const settings = await loadSettingsMobile()
      const fresh = await standaloneApi.getProject(id)
      const cfg = translationConfig || fresh.translation_config || {}
      if (translationConfig) fresh.translation_config = translationConfig
      fresh.target_language = tgt

      const failed = []
      const updatedSegs = await translateSegmentsMobile({
        failed,
        segments: fresh.segments,
        segmentIds,
        contextNote: contextNote || cfg.context_note || fresh.title,
        translationConfig: cfg,
        sourceLanguage: fresh.language || 'zh',
        targetLanguage: tgt,
        title: fresh.title,
        settings,
        nativeHttp: (opts) => NativeStudio.httpRequest(opts),
        onProgress: prog,
      })

      // Auto-match TTS voice preset language when switching target language
      const expectedPrefix = { vi: 'vi-', zh: 'zh-', ja: 'ja-', en: 'en-' }[tgt] || 'vi-'
      const maleDef = { vi: 'male_natural', zh: 'zh_male_natural', ja: 'ja_male_natural', en: 'en_male_natural' }[tgt]
      const femDef = { vi: 'female_natural', zh: 'zh_female_natural', ja: 'ja_female_natural', en: 'en_female_natural' }[tgt]

      fresh.segments = updatedSegs.map((s) => {
        if ((s.voice_name || '').startsWith(expectedPrefix)) return s
        const p = getPresetById(s.gender === 'male' ? maleDef : femDef)
        return {
          ...s,
          voice_preset: p.id,
          voice_name: p.voice_name,
          pitch_hz: p.pitch_hz,
          rate_pct: p.rate_pct,
        }
      })

      const saved = await saveProjectMobile(fresh)
      return { project: saved, untranslated: failed.length }
    })
    return { job_id: job.id }
  },

  async polishSubtitles(id, { segmentIds = null, translationConfig = null } = {}) {
    const fresh = await standaloneApi.getProject(id)
    const cfg = translationConfig || fresh.translation_config || {}
    if (translationConfig) fresh.translation_config = translationConfig
    const tgt = fresh.target_language || 'vi'
    const eff = resolveEffectivePronounsMobile(cfg, fresh.title, fresh.segments)
    const idSet = segmentIds?.length ? new Set(segmentIds) : null

    fresh.segments = fresh.segments.map((s, idx) => {
      if (idSet && !idSet.has(s.id)) return s
      let txt = s.vi_text || ''
      if (tgt === 'vi') txt = polishViLineMobile(txt, eff, true, s.source_text)
      const nxt = idx + 1 < fresh.segments.length ? fresh.segments[idx + 1] : null
      const bgt = computeSegmentBudget(s, nxt, tgt)
      txt = tightenForBudgetMobile(txt, bgt.max, tgt)
      return { ...s, vi_text: txt }
    })
    const saved = await saveProjectMobile(fresh)
    return { project: saved, effective_pronouns: eff }
  },

  async autoDetectSpeakers(id, pitchThresholdHz = 165, applyPresets = true) {
    const fresh = await standaloneApi.getProject(id)
    const maleP = getPresetById(fresh.audio_mix?.default_male_preset || 'male_natural')
    const femP = getPresetById(fresh.audio_mix?.default_female_preset || 'female_natural')
    const segs = fresh.segments || []

    let pitchResults = null
    if (segs.length > 0 && fresh.has_audio !== false) {
      const pRes = await NativeStudio.detectPitchBatchNative({
        srcRelPath: `projects/${id}/source.mp4`,
        pcmRelPath: `projects/${id}/audio_16k.pcm`,
        pitchThresholdHz,
        intervals: segs.map((s) => ({ start: s.start, end: s.end })),
      }).catch(() => null)
      pitchResults = pRes?.results || null
    }

    fresh.audio_mix = { ...(fresh.audio_mix || {}), pitch_threshold_hz: pitchThresholdHz }
    fresh.segments = segs.map((s, idx) => {
      const g = pitchResults?.[idx] || { pitchHz: s.detected_pitch_hz, detectedGender: s.detected_gender, gender: s.gender }
      const next = { ...s, detected_pitch_hz: g.pitchHz, detected_gender: g.detectedGender, gender: g.gender }
      if (applyPresets) {
        const p = g.gender === 'male' ? maleP : femP
        next.voice_preset = p.id
        next.voice_name = p.voice_name
        next.pitch_hz = p.pitch_hz
        next.rate_pct = p.rate_pct
      }
      return next
    })
    return saveProjectMobile(fresh)
  },

  getTtsPresets: async () => VOICE_PRESETS_LIST,

  async previewVoiceBlobUrl({ voiceName, pitchHz, ratePct, text }) {
    const localePrefix = String(voiceName || 'vi-VN').split('-').slice(0, 2).join('-')
    const samples = {
      'zh-CN': '你好！这是DouyinDub手机版的配音试听，声音清晰自然。',
      'ja-JP': 'こんにちは！スマートフォン版DouyinDubの音声プレビューです。',
      'en-US': 'Hello! This is a standalone voice preview right on your Android phone.',
      'vi-VN': 'Xin chào! Đây là giọng lồng tiếng chạy trực tiếp trên ứng dụng Android của bạn.',
    }
    const sampleText = (text || '').trim() || samples[localePrefix] || samples['vi-VN']
    const cacheKey = `${voiceName}|${pitchHz}|${ratePct}|${sampleText}`
    if (!standaloneApi._previewCache) standaloneApi._previewCache = new Map()
    const cached = standaloneApi._previewCache.get(cacheKey)
    if (cached) return URL.createObjectURL(cached)

    let h = 0
    for (let i = 0; i < cacheKey.length; i++) h = ((h << 5) - h + cacheKey.charCodeAt(i)) | 0
    const pcm = await synthesizeTrimmedPcmMobile({
      text: sampleText,
      voiceName,
      pitchHz,
      ratePct,
      tempKey: `preview_${(h >>> 0).toString(36)}`,
    })
    const wav = encodeWav16BitMono(pcm, 24000)
    const blob = new Blob([wav], { type: 'audio/wav' })
    standaloneApi._previewCache.set(cacheKey, blob)
    return URL.createObjectURL(blob)
  },

  async generateAllTts(id) {
    const proj = await standaloneApi.getProject(id)
    const job = createMobileJob('tts', id, 'Đang chuẩn bị tạo giọng lồng tiếng...')
    runMobileJob(job, async (prog) => {
      const fresh = await standaloneApi.getProject(id)
      let ordered = [...(fresh.segments || [])]
        .sort((a, b) => a.start - b.start)
        .map((s) => restoreChosenViVoice(s, fresh.audio_mix))

      if (fresh.audio_mix?.dub_mode === 'single') {
        const p = getPresetById(
          fresh.audio_mix.single_preset || fresh.audio_mix.default_female_preset || 'male_natural'
        )
        const sPitch = fresh.audio_mix.single_pitch_hz ?? p.pitch_hz
        const sRate = fresh.audio_mix.single_rate_pct ?? p.rate_pct
        ordered = ordered.map((s) => ({
          ...s,
          gender: p.gender,
          voice_preset: p.id,
          voice_name: p.voice_name,
          pitch_hz: sPitch,
          rate_pct: sRate,
        }))
      }

      const segPaths = { ...(fresh._native_paths?.segs || {}) }
      const results = new Array(ordered.length)
      let done = 0
      let lastErr = null

      async function makeLine(i) {
        const seg = ordered[i]
        const nxt = i + 1 < ordered.length ? ordered[i + 1] : null
        try {
          const out = await generateSegmentTtsMobile(fresh, seg, nxt, segPaths[seg.id] || '')
          results[i] = { ...out.segment, index: i + 1 }
          if (out.absPath) segPaths[seg.id] = out.absPath
          return true
        } catch (err) {
          lastErr = err
          skipLine(i)
          return false
        }
      }
      function skipLine(i) {
        results[i] = {
          ...ordered[i],
          index: i + 1,
          tts_file: null,
          tts_duration: 0,
          applied_tempo: 1.0,
          overflow: false,
          _tts_sig: '',
        }
      }

      await runTtsRounds({
        voices: ordered.map((s) => s.voice_name),
        makeLine,
        skipLine,
        onDone: (round, left) => {
          if (round === 0) done++
          prog(
            Math.round(8 + (done / Math.max(1, ordered.length)) * 78),
            round === 0
              ? `Đang tạo giọng & cắt khoảng lặng câu ${done}/${ordered.length}...`
              : `Máy chủ giọng đang chập chờn, thử lại (còn ${left} câu)...`
          )
        },
      })
      if (lastErr && !results.some((s) => s.tts_file)) throw lastErr

      fresh.segments = results
      fresh._native_paths = { ...(fresh._native_paths || {}), segs: segPaths }
      prog(90, 'Đang ghép track nghe thử dub_preview...')
      const dubAbsPath = await rebuildDubPreviewMobile(fresh)
      fresh.dub_preview_file = 'dub_preview.wav'
      fresh._native_paths.dub = dubAbsPath
      const saved = await saveProjectMobile(fresh)
      return { project: saved }
    })
    return { job_id: job.id }
  },

  async regenerateSegmentTts(id, segId, segmentPayload) {
    const fresh = await standaloneApi.getProject(id)
    const ordered = [...(fresh.segments || [])].sort((a, b) => a.start - b.start)
    const idx = ordered.findIndex((s) => s.id === segId)
    if (idx < 0) throw new Error('Không tìm thấy câu thoại.')
    ordered[idx] = { ...ordered[idx], ...(segmentPayload || {}), _tts_sig: '' }
    const nxt = idx + 1 < ordered.length ? ordered[idx + 1] : null

    const out = await generateSegmentTtsMobile(fresh, ordered[idx], nxt, '')
    ordered[idx] = out.segment
    fresh.segments = ordered
    const segPaths = { ...(fresh._native_paths?.segs || {}) }
    if (out.absPath) segPaths[segId] = out.absPath
    fresh._native_paths = { ...(fresh._native_paths || {}), segs: segPaths }

    const dubAbsPath = await rebuildDubPreviewMobile(fresh)
    fresh.dub_preview_file = 'dub_preview.wav'
    fresh._native_paths.dub = dubAbsPath
    return saveProjectMobile(fresh)
  },

  async renderProject(id) {
    const job = createMobileJob('render', id, 'Đang chuẩn bị kết xuất MP4 trực tiếp trên điện thoại...')
    runMobileJob(job, async (prog) => {
      const fresh = await standaloneApi.getProject(id)
      const srcUrl = standaloneMediaUrls.sourceVideo(id, Date.now())
      const sr = 24000

      prog(5, 'Đang tách & trộn âm thanh gốc + lồng tiếng Auto-Ducking (streaming RAM thấp)...')
      let mixedAudioPcm = null
      let mixedAudioStream = null
      const origWavRel = `projects/${id}/audio_${sr}.wav`
      const mixedWavRel = `projects/${id}/mixed_${sr}.wav`
      const placements = dubPlacements(fresh.segments, fresh._native_paths?.segs)

      const wantOrigAudio = fresh.has_audio !== false && Number(fresh.audio_mix?.original_volume ?? 0.22) > 0

      if (typeof NativeStudio.mixFinalAudioWavNative === 'function' && typeof NativeStudio.readAudioWavChunkBase64 === 'function') {
        try {
          if (wantOrigAudio) {
            await NativeStudio.extractAudioToWav16BitMono({
              srcRelPath: `projects/${id}/source.mp4`,
              dstRelPath: origWavRel,
              targetSampleRate: sr,
            })
          }
          const mixRes = await NativeStudio.mixFinalAudioWavNative({
            origRelPath: wantOrigAudio ? origWavRel : '',
            dstRelPath: mixedWavRel,
            totalDurationSec: fresh.duration || 10,
            sampleRate: sr,
            originalVolume: Number(fresh.audio_mix?.original_volume ?? 0.22),
            dubVolume: Number(fresh.audio_mix?.dub_volume ?? 1.05),
            autoDucking: fresh.audio_mix?.auto_ducking !== false,
            duckingLevel: Number(fresh.audio_mix?.ducking_level ?? 0.25),
            placements,
          })
          const decodePcm16Chunk = (b64) => {
            if (!b64) return new Float32Array(0)
            const bin = atob(b64)
            const n = Math.floor(bin.length / 2)
            const f32 = new Float32Array(n)
            for (let i = 0; i < n; i++) {
              let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)
              if (v >= 0x8000) v -= 0x10000
              f32[i] = v / 32768.0
            }
            return f32
          }
          mixedAudioStream = {
            totalSamples: Number(mixRes?.totalSamples || Math.ceil((fresh.duration || 10) * sr)),
            readChunk: async (sampleOffset, sampleCount) => {
              const r = await NativeStudio.readAudioWavChunkBase64({
                relPath: mixedWavRel,
                sampleOffset,
                sampleCount,
              })
              return decodePcm16Chunk(r?.base64 || '')
            },
            readAll: () => readMonoWav16FromUrl(toWebViewUrl(mixRes.path, Date.now())),
          }
        } catch (mixErr) {
          console.warn('Native streaming mix fallback to JS:', mixErr)
        }
      }

      if (!mixedAudioStream) {
        const origPcm = await extractProjectAudioPcm(id, sr, readWav16SamplesFromUrl).catch((e) => {
          if (fresh.has_audio === false || Number(fresh.audio_mix?.original_volume ?? 0.22) <= 0) return new Float32Array(0)
          throw new Error(`Không tách được tiếng gốc của video (${e?.message || e}). Muốn xuất chỉ có giọng lồng thì đặt âm lượng gốc về 0.`)
        })
        const dubSegsPcm = []
        for (const seg of fresh.segments || []) {
          const segAbs = fresh._native_paths?.segs?.[seg.id]
          if (seg.tts_file && segAbs) {
            const p = await readWav16SamplesFromUrl(toWebViewUrl(segAbs, Date.now())).catch(() => null)
            if (p?.length) dubSegsPcm.push({ start: seg.start, pcm: p })
          }
        }
        mixedAudioPcm = mixFinalAudioTrack({
          originalPcm: origPcm,
          dubSegmentsPcm: dubSegsPcm,
          totalDurationSec: fresh.duration || 10,
          sr,
          audioMix: fresh.audio_mix,
        })
      }

      const relOutStream = `projects/${id}/output.mp4`
      let streamedAbsPath = ''
      const rendered = await renderMp4OnDevice({
        videoSrcUrl: srcUrl,
        project: fresh,
        mixedAudioPcm,
        mixedAudioStream,
        audioSampleRate: sr,
        onProgress: prog,
        streamWriter: async ({ data, position, truncate }) => {
          const r = await NativeStudio.writeAppFileAtPosition({
            relPath: relOutStream,
            position,
            base64: data && data.length > 0 ? uint8ToBase64(data) : '',
            truncate: Boolean(truncate),
          })
          streamedAbsPath = r.path
        },
      })

      prog(96, 'Đang lưu MP4 vào thư mục Download/DouyinDub của điện thoại...')
      let relOut = relOutStream
      let outAbsPath = streamedAbsPath
      if (!rendered.streamedToDisk && rendered.bytes) {
        relOut = `projects/${id}/output${rendered.ext}`
        outAbsPath = await writeUint8ChunkedToAppFile(relOut, rendered.bytes)
      }

      const safeTitle = String(fresh.title || id)
        .replace(/[\\/:*?"<>|\r\n]+/g, '_')
        .slice(0, 48)
      const pubName = `DouyinDub_${safeTitle}_${Date.now().toString().slice(-5)}${rendered.ext}`
      const pubSaved = await NativeStudio.saveFileToPublicDownloads({
        relPath: relOut,
        fileName: pubName,
        mimeType: rendered.mimeType,
        share: false,
      })

      fresh.output_video_file = `output${rendered.ext}`
      fresh._native_paths = {
        ...(fresh._native_paths || {}),
        output: outAbsPath,
        outputRel: relOut,
        outputMime: rendered.mimeType,
        outputPubName: pubName,
      }
      const saved = await saveProjectMobile(fresh)
      return {
        project: saved,
        output_file: fresh.output_video_file,
        downloads_file: pubSaved?.displayPath || `Download/DouyinDub/${pubName}`,
      }
    })
    return { job_id: job.id }
  },

  async saveOrShareOutputVideo(id) {
    const fresh = await standaloneApi.getProject(id)
    const relOut = fresh._native_paths?.outputRel || `projects/${id}/${fresh.output_video_file || 'output.mp4'}`
    const pubName = fresh._native_paths?.outputPubName || `DouyinDub_${id}.mp4`
    return NativeStudio.saveFileToPublicDownloads({
      relPath: relOut,
      fileName: pubName,
      mimeType: fresh._native_paths?.outputMime || 'video/mp4',
      share: true,
    })
  },

  async openProjectFolder(id) {
    return standaloneApi.saveOrShareOutputVideo(id)
  },

  async setPlayerFullscreen({ fullscreen = false, orientation = 'sensor' } = {}) {
    if (typeof NativeStudio.setPlayerFullscreen === 'function') {
      return NativeStudio.setPlayerFullscreen({ fullscreen, orientation }).catch(() => ({ ok: false }))
    }
    return { ok: false }
  },

  async exportSrtText(id) {
    const proj = await standaloneApi.getProject(id)
    const fmt = (sec) => {
      const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000))
      const h = String(Math.floor(ms / 3600000)).padStart(2, '0')
      const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')
      const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')
      const r = String(ms % 1000).padStart(3, '0')
      return `${h}:${m}:${s},${r}`
    }
    return [...(proj.segments || [])]
      .sort((a, b) => a.start - b.start)
      .map((s, i) => `${i + 1}\n${fmt(s.start)} --> ${fmt(s.end)}\n${(s.vi_text || s.source_text || '').trim()}\n`)
      .join('\n')
  },

  async importSrt(id, srtContent, replaceExisting = true) {
    const proj = await standaloneApi.getProject(id)
    const blocks = String(srtContent || '')
      .replace(/\r\n/g, '\n')
      .trim()
      .split(/\n\s*\n/)
    const toSec = (ts) => {
      const m = String(ts || '').trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/)
      if (!m) return 0
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000
    }
    const parsed = []
    for (const blk of blocks) {
      const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean)
      if (lines.length < 2) continue
      const tIdx = lines[1].includes('-->') ? 1 : lines[0].includes('-->') ? 0 : -1
      if (tIdx < 0) continue
      const [a, b] = lines[tIdx].split('-->')
      const st = toSec(a)
      const en = Math.max(st + 0.2, toSec(b))
      parsed.push([st, en, lines.slice(tIdx + 1).join(' ').trim()])
    }
    if (!parsed.length) throw new Error('File SRT không hợp lệ.')
    if (replaceExisting || !proj.segments?.length) {
      proj.segments = parsed.map(([st, en, txt], idx) => {
        const old = proj.segments?.[idx]
        return {
          id: old?.id || Math.random().toString(36).slice(2, 10),
          index: idx + 1,
          start: st,
          end: en,
          source_text: old?.source_text || '',
          vi_text: txt,
          note: old?.note || '',
          gender: old?.gender || 'female',
          detected_gender: old?.detected_gender || 'unknown',
          detected_pitch_hz: old?.detected_pitch_hz ?? null,
          voice_preset: old?.voice_preset || 'female_natural',
          voice_name: old?.voice_name || 'vi-VN-HoaiMyNeural',
          pitch_hz: old?.pitch_hz || 0,
          rate_pct: old?.rate_pct || 0,
          tts_file: null,
          tts_duration: 0,
          applied_tempo: 1.0,
          overflow: false,
        }
      })
      proj.dub_preview_file = null
      if (proj._native_paths) proj._native_paths.dub = ''
    } else {
      parsed.forEach(([, , txt], idx) => {
        if (proj.segments[idx]) proj.segments[idx].vi_text = txt
      })
    }
    return saveProjectMobile(proj)
  },

  getJob: async (jobId) => {
    const j = jobsMap.get(jobId)
    if (!j) throw new Error('Không tìm thấy tiến trình.')
    return { ...j }
  },

  async pollJob(jobId, onUpdate) {
    while (true) {
      const job = await standaloneApi.getJob(jobId)
      onUpdate?.(job)
      if (job.status === 'completed') return job
      if (job.status === 'failed') throw new Error(job.error || 'Tác vụ thất bại')
      await new Promise((r) => setTimeout(r, 450))
    }
  },
}
