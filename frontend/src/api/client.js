import {
  isStandaloneNativeApp,
  standaloneApi,
  standaloneMediaUrls,
} from '../mobile/standaloneEngine'

const API_BASE = '/api'

async function request(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options)
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const data = await res.json()
      detail = data.detail || data.message || detail
    } catch {
      try {
        detail = await res.text()
      } catch {
        // ignore
      }
    }
    throw new Error(detail)
  }
  const ctype = res.headers.get('content-type') || ''
  if (ctype.includes('application/json')) {
    return res.json()
  }
  return res
}

const desktopApi = {
  isStandalone: false,
  health: () => request('/health'),

  getSettings: () => request('/settings'),
  updateSettings: (payload) =>
    request('/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  uploadCookies: async (file) => {
    const fd = new FormData()
    fd.append('file', file)
    return request('/settings/cookies', { method: 'POST', body: fd })
  },

  listProjects: () => request('/projects'),
  getProject: (id) => request(`/projects/${id}`),
  ensurePlayableVideo: (id, { force = false } = {}) =>
    request(`/projects/${id}/ensure-playable?force=${force ? 1 : 0}`, { method: 'POST' }),
  saveProject: (id, project) =>
    request(`/projects/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),
  deleteProject: (id) => request(`/projects/${id}`, { method: 'DELETE' }),

  importUrl: (urlOrText, title = null) =>
    request('/projects/import-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url_or_text: urlOrText, title }),
    }),

  uploadVideo: async (file, _onProgress = null) => {
    const fd = new FormData()
    fd.append('file', file)
    return request('/projects/upload', { method: 'POST', body: fd })
  },

  transcribe: (id, language = 'auto', whisperModel = null, mode = 'auto_ocr') =>
    request(`/projects/${id}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language, whisper_model: whisperModel, mode }),
    }),

  translate: (
    id,
    { segmentIds = null, contextNote = '', translationConfig = null, targetLanguage = null } = {}
  ) =>
    request(`/projects/${id}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segment_ids: segmentIds,
        context_note: contextNote,
        translation_config: translationConfig,
        target_language: targetLanguage,
      }),
    }),

  polishSubtitles: (id, { segmentIds = null, translationConfig = null } = {}) =>
    request(`/projects/${id}/polish-subtitles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segment_ids: segmentIds,
        translation_config: translationConfig,
      }),
    }),

  autoDetectSpeakers: (id, pitchThresholdHz = 165, applyPresets = true) =>
    request(`/projects/${id}/auto-detect-speakers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pitch_threshold_hz: pitchThresholdHz,
        apply_presets: applyPresets,
      }),
    }),

  getTtsPresets: () => request('/tts/presets'),

  previewVoiceBlobUrl: async ({ voiceName, pitchHz, ratePct, text }) => {
    const res = await fetch(`${API_BASE}/tts/preview-voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice_name: voiceName,
        pitch_hz: pitchHz,
        rate_pct: ratePct,
        text: text || null,
      }),
    })
    if (!res.ok) {
      let msg = 'Không thể tạo âm thanh nghe thử'
      try {
        const j = await res.json()
        msg = j.detail || msg
      } catch {
        // ignore
      }
      throw new Error(msg)
    }
    const blob = await res.blob()
    return URL.createObjectURL(blob)
  },

  generateAllTts: (id) =>
    request(`/projects/${id}/tts/generate-all`, { method: 'POST' }),

  regenerateSegmentTts: (id, segId, segmentPayload) =>
    request(`/projects/${id}/tts/segment/${segId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(segmentPayload),
    }),

  renderProject: (id) => request(`/projects/${id}/render`, { method: 'POST' }),

  openProjectFolder: (id) =>
    request(`/projects/${id}/open-folder`, { method: 'POST' }),

  setPlayerFullscreen: async ({ fullscreen = false, orientation = 'sensor' } = {}) => {
    try {
      if (fullscreen && orientation && orientation !== 'sensor' && orientation !== 'unspecified') {
        await window.screen?.orientation?.lock?.(orientation)
      } else if (!fullscreen) {
        window.screen?.orientation?.unlock?.()
      }
    } catch {
      // Desktop browsers ignore screen.orientation.lock; safe to ignore
    }
    return { ok: true }
  },

  exportSrtText: async (id) => {
    const res = await fetch(`${API_BASE}/projects/${id}/export-srt`)
    if (!res.ok) throw new Error('Không thể xuất SRT')
    return res.text()
  },

  importSrt: (id, srtContent, replaceExisting = true) =>
    request(`/projects/${id}/import-srt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        srt_content: srtContent,
        replace_existing: replaceExisting,
      }),
    }),

  getJob: (jobId) => request(`/jobs/${jobId}`),

  async pollJob(jobId, onUpdate) {
    while (true) {
      const job = await request(`/jobs/${jobId}`)
      if (onUpdate) onUpdate(job)
      if (job.status === 'completed') return job
      if (job.status === 'failed') {
        throw new Error(job.error || 'Tác vụ thất bại')
      }
      await new Promise((r) => setTimeout(r, 750))
    }
  },
}

const desktopMediaUrls = {
  sourceVideo: (id, v = '') => `${API_BASE}/projects/${id}/source-video?v=${v}`,
  dubPreview: (id, v = '') => `${API_BASE}/projects/${id}/dub-preview?v=${v}`,
  segmentAudio: (id, segId, v = '') =>
    `${API_BASE}/projects/${id}/segment-audio/${segId}?v=${v}`,
  outputVideo: (id, download = false, v = '') =>
    `${API_BASE}/projects/${id}/output-video?download=${download ? 1 : 0}&v=${v}`,
  thumbnail: (id) => `${API_BASE}/projects/${id}/thumbnail`,
}

export const api = isStandaloneNativeApp()
  ? { ...standaloneApi, isStandalone: true }
  : desktopApi

export const mediaUrls = isStandaloneNativeApp()
  ? standaloneMediaUrls
  : desktopMediaUrls
