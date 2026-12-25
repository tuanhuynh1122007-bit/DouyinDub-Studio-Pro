import React, { useEffect, useState } from 'react'
import { CheckCircle2, KeyRound, Save, Upload, X } from 'lucide-react'
import { api } from '../api/client'
import { useEnter } from '../utils/useEnter'

const GEMINI_MODEL_OPTIONS = [
  { id: 'gemini-3.5-flash-lite', label: 'gemini-3.5-flash-lite (Nhanh & ổn định nhất — Khuyên dùng)' },
  { id: 'gemini-4-helium', label: 'gemini-4-helium (Helium — Cân bằng tốc độ & chất lượng)' },
  { id: 'gemini-helium', label: 'gemini-helium (Helium — Bản tự cập nhật)' },
  { id: 'gemini-4-neon', label: 'gemini-4-neon (Neon — Suy luận sâu, cần quota/billing)' },
  { id: 'gemini-3.5-flash', label: 'gemini-3.5-flash (Nhanh, chất lượng tốt)' },
]

export default function SettingsModal({ open, onClose, onSaved }) {
  const [form, setForm] = useState({
    translation_provider: 'auto',
    gemini_api_key: '',
    gemini_model: 'gemini-3.5-flash-lite',
    openai_base_url: 'https://api.openai.com/v1',
    openai_api_key: '',
    openai_model: 'gpt-4o-mini',
    whisper_model: 'small',
    douyin_parser_url: '',
    douyin_parser_token: '',
    cookies_present: false,
    cookies_size: 0,
  })
  const [saving, setSaving] = useState(false)
  const [cookieMsg, setCookieMsg] = useState('')
  const [error, setError] = useState('')
  const [customModelMode, setCustomModelMode] = useState(false)
  const panelRef = useEnter(open, { y: 14 })

  useEffect(() => {
    if (!open) return
    api
      .getSettings()
      .then((s) => setForm((prev) => ({ ...prev, ...s })))
      .catch((e) => setError(e.message))
  }, [open])

  if (!open) return null

  const handleSave = async (e) => {
    e.preventDefault()
    setSaving(true)
    setError('')
    try {
      const updated = await api.updateSettings({
        translation_provider: form.translation_provider,
        gemini_api_key: form.gemini_api_key,
        gemini_model: form.gemini_model,
        openai_base_url: form.openai_base_url,
        openai_api_key: form.openai_api_key,
        openai_model: form.openai_model,
        whisper_model: form.whisper_model,
        douyin_parser_url: form.douyin_parser_url,
        douyin_parser_token: form.douyin_parser_token,
      })
      onSaved?.(updated)
      onClose()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const handleCookieUpload = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setCookieMsg('')
    setError('')
    try {
      const res = await api.uploadCookies(file)
      setForm((prev) => ({ ...prev, cookies_present: true, cookies_size: res.size }))
      setCookieMsg(`Đã nạp cookies.txt thành công (${res.size} bytes).`)
      onSaved?.()
    } catch (err) {
      setError(err.message)
    } finally {
      e.target.value = ''
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-2 sm:p-4 backdrop-blur-sm">
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label="Cài đặt" className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-bold text-slate-50">Cài đặt Hệ thống & API</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng cài đặt"
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-rose-300">
              {error}
            </div>
          )}

          {/* Cookies Douyin (PC only) */}
          {!api.isStandalone && (
            <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-bold text-slate-100">Cookies Douyin (cookies.txt)</h3>
                  <p className="text-[11px] text-slate-400">
                    Khuyên dùng để tải mọi link Douyin không logo ổn định, tránh bị chặn anti-bot.
                  </p>
                </div>
                {form.cookies_present && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" /> Đã nạp ({form.cookies_size} B)
                  </span>
                )}
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold text-slate-200 hover:bg-slate-700">
                <Upload className="h-3.5 w-3.5 text-indigo-400" />
                <span>Chọn file cookies.txt từ máy</span>
                <input type="file" accept=".txt" onChange={handleCookieUpload} className="hidden" />
              </label>
              {cookieMsg && <div className="text-[11px] text-emerald-400">{cookieMsg}</div>}
            </section>
          )}

          {/* Whisper (PC only — Android uses Gemini Audio + ML Kit OCR + Whisper Offline fallback) */}
          {!api.isStandalone ? (
            <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-2.5">
              <h3 className="font-bold text-slate-100">Nhận diện giọng nói (Faster-Whisper)</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-slate-400">Mô hình Whisper</label>
                  <select
                    value={form.whisper_model}
                    onChange={(e) => setForm({ ...form, whisper_model: e.target.value })}
                    className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                  >
                    <option value="tiny">tiny (Rất nhanh)</option>
                    <option value="base">base (Nhanh)</option>
                    <option value="small">small (Cân bằng - Khuyên dùng)</option>
                    <option value="medium">medium (Chính xác cao)</option>
                    <option value="large-v3-turbo">large-v3-turbo (Tốt nhất)</option>
                  </select>
                </div>
              </div>
            </section>
          ) : (
            <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-1">
              <h3 className="font-bold text-slate-100">Tải Douyin & Nhận diện giọng trên Android</h3>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Bản APK tự bóc tách video không logo mà không cần file cookies.txt. Khi tách lời, app kết hợp quét phụ đề ML Kit Offline, nghe AI Gemini và tự dự phòng Whisper cục bộ nếu có câu bị sót.
              </p>
            </section>
          )}

          {/* Dịch thuật AI */}
          <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
            <h3 className="font-bold text-slate-100">Dịch ngữ cảnh tiếng Việt</h3>
            <div>
              <label className="mb-1 block text-slate-400">Bộ dịch ưu tiên</label>
              <select
                value={form.translation_provider}
                onChange={(e) => setForm({ ...form, translation_provider: e.target.value })}
                className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
              >
                <option value="auto">Tự động (Gemini → OpenAI → Google Dịch miễn phí)</option>
                <option value="gemini">Google Gemini API</option>
                <option value="openai">OpenAI / Custom API</option>
                <option value="google_free">Google Dịch miễn phí (không cần Key)</option>
              </select>
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
                Mẹo: Nhập <span className="text-amber-300 font-medium">Gemini API Key</span> (miễn phí tại Google AI Studio) để AI hiểu ngữ cảnh sâu nhất; nếu chưa có key, Studio tự dùng Google Dịch kết hợp Bộ chuẩn hóa xưng hô & làm mượt câu tiếng Việt tích hợp.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-slate-400">Gemini API Key</label>
                <input
                  type="password"
                  value={form.gemini_api_key}
                  onChange={(e) => setForm({ ...form, gemini_api_key: e.target.value })}
                  placeholder="AIza..."
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">Gemini Model</label>
                <select
                  value={
                    !customModelMode && GEMINI_MODEL_OPTIONS.some((o) => o.id === form.gemini_model)
                      ? form.gemini_model
                      : '__custom__'
                  }
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomModelMode(true)
                    } else {
                      setCustomModelMode(false)
                      setForm({ ...form, gemini_model: e.target.value })
                    }
                  }}
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                >
                  {GEMINI_MODEL_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                  <option value="__custom__">Tùy chỉnh (nhập bên dưới)</option>
                </select>
                {(customModelMode || !GEMINI_MODEL_OPTIONS.some((o) => o.id === form.gemini_model)) && (
                  <input
                    type="text"
                    value={form.gemini_model}
                    onChange={(e) => setForm({ ...form, gemini_model: e.target.value })}
                    placeholder="VD: gemini-4-helium"
                    className="mt-1.5 h-8 w-full rounded-lg border border-indigo-500/60 bg-slate-900 px-2.5 text-slate-100"
                  />
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-slate-400">OpenAI Base URL</label>
                <input
                  type="text"
                  value={form.openai_base_url}
                  onChange={(e) => setForm({ ...form, openai_base_url: e.target.value })}
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">OpenAI API Key</label>
                <input
                  type="password"
                  value={form.openai_api_key}
                  onChange={(e) => setForm({ ...form, openai_api_key: e.target.value })}
                  placeholder="sk-..."
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">OpenAI Model</label>
                <input
                  type="text"
                  value={form.openai_model}
                  onChange={(e) => setForm({ ...form, openai_model: e.target.value })}
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                />
              </div>
            </div>
          </section>

          {/* Douyin Parser Tầng 3 */}
          <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
            <h3 className="font-bold text-slate-100">Douyin Parser API tùy chọn (Tầng 3 dự phòng)</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-slate-400">Endpoint Parser URL</label>
                <input
                  type="text"
                  value={form.douyin_parser_url}
                  onChange={(e) => setForm({ ...form, douyin_parser_url: e.target.value })}
                  placeholder="http://localhost:8080/api/hybrid/video_data?url={url}"
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">Bearer Token (nếu có)</label>
                <input
                  type="password"
                  value={form.douyin_parser_token}
                  onChange={(e) => setForm({ ...form, douyin_parser_token: e.target.value })}
                  className="h-9 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-slate-100"
                />
              </div>
            </div>
          </section>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 font-semibold text-slate-300 hover:bg-slate-700"
            >
              Đóng
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{saving ? 'Đang lưu...' : 'Lưu cài đặt'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
