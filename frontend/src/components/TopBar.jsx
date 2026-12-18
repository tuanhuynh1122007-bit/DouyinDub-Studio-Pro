import React, { useRef, useState } from 'react'
import {
  Download,
  FolderOpen,
  Languages,
  Loader2,
  Mic,
  Settings,
  Sparkles,
  Upload,
  Video,
  Volume2,
  Wand2,
} from 'lucide-react'
import { mediaUrls } from '../api/client'
import { TRANSLATION_STYLE_PRESETS } from '../constants/translationStyles'

function TopBar({
  project,
  health,
  jobState,
  mediaVersion,
  sourceLang,
  setSourceLang,
  extractMode,
  setExtractMode,
  onImportUrl,
  onUploadFile,
  onTranscribe,
  onTranslate,
  onChangeTranslationStyle,
  onGenerateTts,
  onRender,
  onOpenFolder,
  onOpenSettings,
}) {
  const [urlInput, setUrlInput] = useState('')
  const fileInputRef = useRef(null)
  const isBusy = Boolean(jobState && (jobState.status === 'queued' || jobState.status === 'running'))

  const handleImportSubmit = (e) => {
    e.preventDefault()
    if (!urlInput.trim() || isBusy) return
    onImportUrl(urlInput.trim())
  }

  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    if (file) {
      onUploadFile(file)
      e.target.value = ''
    }
  }

  return (
    <header className="border-b border-slate-800 bg-slate-900/95 px-3 py-2.5 shadow-lg">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {/* Brand + Import URL / File */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="flex shrink-0 items-center gap-2 rounded-lg bg-gradient-to-br from-indigo-600 to-violet-600 px-2.5 py-1.5 shadow">
            <Sparkles className="h-4 w-4 text-white" />
            <div className="leading-none">
              <div className="text-xs font-extrabold tracking-tight text-white">DouyinDub</div>
              <div className="text-[10px] font-medium text-indigo-100">Studio Pro</div>
            </div>
          </div>

          <form onSubmit={handleImportSubmit} className="flex min-w-[260px] flex-1 max-w-2xl items-center gap-1.5">
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="Dán link hoặc đoạn share Douyin (vd: 5.89 复制打开抖音... https://v.douyin.com/...)"
              className="h-9 flex-1 rounded-lg border border-slate-700 bg-slate-950/80 px-3 text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!urlInput.trim() || isBusy}
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Download className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Tải Douyin không logo</span>
              <span className="sm:hidden">Tải link</span>
            </button>
          </form>

          <input
            ref={fileInputRef}
            type="file"
            accept="video/mp4,video/quicktime,video/x-matroska,.mp4,.mov,.mkv"
            onChange={handleFileChange}
            className="hidden"
          />
          <button
            type="button"
            disabled={isBusy}
            onClick={() => fileInputRef.current?.click()}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 text-xs font-semibold text-slate-200 transition hover:border-slate-500 hover:bg-slate-700 disabled:opacity-45"
          >
            <Upload className="h-3.5 w-3.5 text-emerald-400" />
            <span>Tải MP4 từ máy</span>
          </button>
        </div>

        {/* Status & Settings */}
        <div className="flex shrink-0 items-center gap-2">
          {health && (
            <div className="hidden xl:flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-[11px] text-slate-400">
              <span className={`h-2 w-2 rounded-full ${health.ffmpeg ? 'bg-emerald-400' : 'bg-rose-500'}`} />
              <span>FFmpeg</span>
              <span className="text-slate-700">|</span>
              <span className="font-medium text-indigo-300">{(health.whisper_device || 'cpu').toUpperCase()}</span>
              <span className="text-slate-700">|</span>
              <span className={health.cookies_present ? 'text-emerald-400' : 'text-amber-400'}>
                {health.cookies_present ? 'Cookies OK' : 'Chưa có Cookies'}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className="flex h-9 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
            title="Cài đặt API Key, Cookies Douyin & Whisper"
          >
            <Settings className="h-4 w-4 text-slate-300" />
            <span className="hidden md:inline">Cài đặt</span>
          </button>
        </div>
      </div>

      {/* Pipeline 4 steps bar + Progress */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center overflow-hidden rounded-lg border border-slate-700 bg-slate-950">
            <select
              value={sourceLang}
              onChange={(e) => setSourceLang(e.target.value)}
              disabled={isBusy}
              className="h-8 bg-slate-900 px-2 text-xs font-medium text-slate-300 focus:outline-none border-r border-slate-800"
              title="Ngôn ngữ gốc trong video"
            >
              <option value="zh">Trung (zh)</option>
              <option value="en">Anh (en)</option>
              <option value="ja">Nhật (ja)</option>
              <option value="ko">Hàn (ko)</option>
              <option value="auto">Tự động</option>
            </select>
            <select
              value={extractMode}
              onChange={(e) => setExtractMode(e.target.value)}
              disabled={isBusy}
              className="h-8 bg-slate-900 px-2 text-xs font-medium text-amber-300 focus:outline-none border-r border-slate-800"
              title="Chọn nguồn tách câu thoại"
            >
              <option value="auto_ocr">Ưu tiên Phụ đề có sẵn (OCR)</option>
              <option value="ocr_only">Chỉ đọc Phụ đề trên hình</option>
              <option value="whisper_only">Chỉ nghe giọng (Whisper)</option>
            </select>
            <button
              type="button"
              disabled={!project || isBusy}
              onClick={onTranscribe}
              className="flex h-8 items-center gap-1.5 bg-slate-800 px-2.5 text-xs font-semibold text-slate-100 transition hover:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Mic className="h-3.5 w-3.5 text-sky-400" />
              <span>1. Tách lời / Phụ đề</span>
            </button>
          </div>

          <span className="text-slate-600">→</span>

          <div className="flex items-center overflow-hidden rounded-lg border border-slate-700 bg-slate-950">
            <select
              value={project?.translation_config?.style || 'auto_smooth'}
              onChange={(e) => onChangeTranslationStyle?.(e.target.value)}
              disabled={!project || isBusy}
              className="h-8 max-w-[175px] bg-slate-900 px-2 text-xs font-medium text-amber-300 focus:outline-none border-r border-slate-800 disabled:opacity-50"
              title="Chọn văn phong & xưng hô tiếng Việt"
            >
              {TRANSLATION_STYLE_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.shortLabel}
                </option>
              ))}
              <option value="custom">Tự chỉnh xưng hô...</option>
            </select>
            <button
              type="button"
              disabled={!project || !project.segments?.length || isBusy}
              onClick={onTranslate}
              className="flex h-8 items-center gap-1.5 bg-slate-800 px-3 text-xs font-semibold text-slate-100 transition hover:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Languages className="h-3.5 w-3.5 text-amber-400" />
              <span>2. Dịch Việt</span>
            </button>
          </div>

          <span className="text-slate-600">→</span>

          <button
            type="button"
            disabled={!project || !project.segments?.length || isBusy}
            onClick={onGenerateTts}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 text-xs font-semibold text-slate-100 transition hover:border-indigo-500 hover:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Volume2 className="h-3.5 w-3.5 text-violet-400" />
            <span>3. Tạo lồng tiếng</span>
          </button>

          <span className="text-slate-600">→</span>

          <button
            type="button"
            disabled={!project || isBusy}
            onClick={onRender}
            className="flex h-8 items-center gap-1.5 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 px-3.5 text-xs font-bold text-white shadow transition hover:from-emerald-500 hover:to-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Wand2 className="h-3.5 w-3.5" />
            <span>4. Xuất MP4</span>
          </button>
        </div>

        {/* Progress or Export Ready */}
        <div className="flex items-center gap-2">
          {jobState && (jobState.status === 'queued' || jobState.status === 'running') && (
            <div className="flex items-center gap-2 rounded-lg border border-indigo-500/40 bg-indigo-950/50 px-3 py-1">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
              <span className="max-w-[240px] truncate text-xs font-medium text-indigo-200">
                {jobState.step || 'Đang xử lý...'}
              </span>
              <div className="h-1.5 w-24 overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full bg-indigo-500 transition-all duration-300"
                  style={{ width: `${jobState.progress || 5}%` }}
                />
              </div>
              <span className="text-[11px] font-bold text-indigo-300">{jobState.progress || 0}%</span>
            </div>
          )}

          {project?.output_video_file && !isBusy && (
            <div className="flex items-center gap-1.5">
              <a
                href={mediaUrls.outputVideo(project.id, true, mediaVersion)}
                download
                className="flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600/20 border border-emerald-500/50 px-2.5 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-600/30"
              >
                <Video className="h-3.5 w-3.5" />
                <span>Tải MP4 thành phẩm</span>
              </a>
              <button
                type="button"
                onClick={onOpenFolder}
                className="flex h-8 items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                title="Mở thư mục chứa file xuất"
              >
                <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                <span className="hidden sm:inline">Mở thư mục</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}

export default React.memo(TopBar)
