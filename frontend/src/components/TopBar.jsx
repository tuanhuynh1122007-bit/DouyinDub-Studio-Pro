import React, { useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FolderOpen,
  Languages,
  Loader2,
  Mic,
  Moon,
  PlusCircle,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Upload,
  Video,
  Volume2,
  Wand2,
} from 'lucide-react'
import { api, mediaUrls } from '../api/client'
import { getStylePresetsForTarget, TARGET_LANGUAGES } from '../constants/translationStyles'
import { applyTheme, isLightTheme } from '../utils/theme'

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
  onChangeTargetLanguage,
  onChangeTranslationStyle,
  onGenerateTts,
  onRender,
  onOpenFolder,
  onOpenSettings,
}) {
  const [urlInput, setUrlInput] = useState('')
  const [mobileImportOpen, setMobileImportOpen] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [extractOpen, setExtractOpen] = useState(false)
  const [light, setLight] = useState(isLightTheme)
  const fileInputRef = useRef(null)
  const isBusy = Boolean(jobState && (jobState.status === 'queued' || jobState.status === 'running'))

  const stepStats = useMemo(() => {
    const segs = project?.segments || []
    const total = segs.length
    const translated = segs.filter((s) => (s.vi_text || '').trim().length > 0).length
    const hasDub = Boolean(project?.dub_preview_file)
    const hasOut = Boolean(project?.output_video_file)
    return { total, translated, hasDub, hasOut }
  }, [project?.segments, project?.dub_preview_file, project?.output_video_file])

  const activeJobType = isBusy ? jobState?.type || '' : ''

  const handleImportSubmit = (e) => {
    e.preventDefault()
    if (!urlInput.trim() || isBusy) return
    onImportUrl(urlInput.trim())
    setMobileImportOpen(false)
  }

  const triggerLocalVideoPick = () => {
    if (isBusy) return
    if (api.isStandalone) {
      setMobileImportOpen(false)
      onUploadFile(null)
    } else {
      fileInputRef.current?.click()
    }
  }

  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    if (file) {
      onUploadFile(file)
      e.target.value = ''
      setMobileImportOpen(false)
    }
  }

  const targetLangObj =
    TARGET_LANGUAGES.find((t) => t.id === (project?.target_language || 'vi')) || TARGET_LANGUAGES[0]

  // Màn rộng: ô chọn nằm cạnh nút của bước. Màn hẹp: ô chọn nguồn mở ra ngay dưới nút "Tách lời",
  // ô chọn của bước dịch nằm trong khung "Tùy chọn".
  const handleExtractClick = () => {
    if (window.matchMedia('(min-width: 1024px)').matches) return onTranscribe()
    setOptionsOpen(false)
    setExtractOpen((v) => !v)
  }
  const sourceSelects = (cls) => (
    <>
      <select
        value={sourceLang}
        onChange={(e) => setSourceLang(e.target.value)}
        disabled={isBusy}
        className={`${cls} border-white/10 bg-slate-950/80 px-2.5 text-xs font-semibold text-slate-200 focus:outline-none`}
        title="Ngôn ngữ gốc trong video"
      >
        <option value="auto">Tự động</option>
        <option value="zh">Trung (zh)</option>
        <option value="en">Anh (en)</option>
        <option value="ja">Nhật (ja)</option>
        <option value="ko">Hàn (ko)</option>
      </select>
      <select
        value={extractMode}
        onChange={(e) => setExtractMode(e.target.value)}
        disabled={isBusy}
        className={`${cls} lg:max-w-[165px] 2xl:max-w-[205px] border-white/10 bg-slate-950/60 px-2 text-xs font-medium text-amber-300 focus:outline-none`}
        title="Chọn nguồn tách câu thoại & căn nhịp âm thanh"
      >
        <option value="hybrid_audio_ocr">Nghe giọng chuẩn + Khớp chữ</option>
        <option value="whisper_only">Chuyên sâu Nghe giọng (Pro)</option>
        <option value="auto_ocr">Ưu tiên Phụ đề (OCR)</option>
        <option value="ocr_only">Chỉ quét Phụ đề hình</option>
      </select>
    </>
  )

  const targetSelects = (cls) => (
    <>
      <select
        value={project?.target_language || 'vi'}
        onChange={(e) => onChangeTargetLanguage?.(e.target.value)}
        disabled={!project || isBusy}
        className={`${cls} border-white/10 bg-slate-950/80 px-2.5 text-xs font-bold text-emerald-300 focus:outline-none disabled:opacity-50`}
        title="Chọn ngôn ngữ dịch & lồng tiếng đích"
      >
        {TARGET_LANGUAGES.map((t) => (
          <option key={t.id} value={t.id}>
            {t.shortLabel}
          </option>
        ))}
      </select>
      <select
        value={project?.translation_config?.style || 'auto_smooth'}
        onChange={(e) => onChangeTranslationStyle?.(e.target.value)}
        disabled={!project || isBusy}
        className={`${cls} lg:max-w-[130px] 2xl:max-w-[165px] border-white/10 bg-slate-950/60 px-2 text-xs font-medium text-amber-200 focus:outline-none disabled:opacity-50`}
        title="Chọn văn phong & xưng hô tự nhiên"
      >
        {getStylePresetsForTarget(project?.target_language || 'vi').map((p) => (
          <option key={p.id} value={p.id}>
            {p.shortLabel}
          </option>
        ))}
        {(project?.target_language || 'vi') === 'vi' && (
          <option value="custom">Tự chỉnh xưng hô...</option>
        )}
      </select>
    </>
  )

  return (
    <header className="relative z-30 border-b border-white/10 bg-bar/90 px-3 py-2.5 shadow-xl backdrop-blur-xl sm:px-4">
      {/* Row 1: Brand + Import Bar (Desktop always visible; Mobile collapsible when project exists) + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {/* Brand Mark */}
          <div className="flex shrink-0 items-center gap-2.5 rounded-xl bg-gradient-to-br from-indigo-600 via-indigo-500 to-violet-600 px-3 py-2 shadow-lg shadow-indigo-500/20 ring-1 ring-white/15">
            <Sparkles className="h-4 w-4 text-white" />
            <div className="leading-none max-[359px]:hidden">
              <div className="text-[13px] font-extrabold tracking-tight text-white">DouyinDub</div>
              <div className="mt-0.5 text-[10px] font-semibold text-white/90">Studio Pro</div>
            </div>
          </div>

          {/* Mobile compact import toggle when a project is already open */}
          {project && (
            <button
              type="button"
              onClick={() => setMobileImportOpen((v) => !v)}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-slate-900/90 px-3 text-xs font-semibold text-indigo-200 transition hover:bg-slate-800 md:hidden"
            >
              <PlusCircle className="h-3.5 w-3.5 text-indigo-400" />
              <span className="whitespace-nowrap">Video mới</span>
              {mobileImportOpen ? (
                <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              )}
            </button>
          )}

          {/* Desktop URL & File Import */}
          <form
            onSubmit={handleImportSubmit}
            className="hidden min-w-[220px] max-w-2xl flex-1 items-center gap-2 md:flex"
          >
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="Dán link hoặc đoạn share Douyin (vd: 5.89 复制打开抖音... https://v.douyin.com/...)"
              className="h-10 flex-1 rounded-xl border border-white/10 bg-slate-950/85 px-3.5 text-[13px] text-slate-100 placeholder-slate-500 shadow-inner transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!urlInput.trim() || isBusy}
              className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 px-3.5 text-[13px] font-bold text-white shadow-md shadow-indigo-600/20 transition hover:from-indigo-500 hover:to-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Download className="h-4 w-4" />
              <span>Tải không logo</span>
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
            onClick={triggerLocalVideoPick}
            className="hidden h-10 shrink-0 items-center gap-1.5 rounded-xl border border-white/10 bg-slate-800/85 px-3.5 text-[13px] font-semibold text-slate-100 transition hover:border-emerald-400/50 hover:bg-slate-800 disabled:opacity-45 md:flex"
          >
            <Upload className="h-4 w-4 text-emerald-400" />
            <span>Tải MP4 từ máy</span>
          </button>
        </div>

        {/* Right Status, Mobile Connect & Settings */}
        <div className="flex shrink-0 items-center gap-2">
          {health && (
            <div className="hidden 2xl:flex items-center gap-2 rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-xs text-slate-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  health.ffmpeg ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-rose-500'
                }`}
              />
              <span className="font-medium text-slate-300">FFmpeg</span>
              <span className="text-slate-700">·</span>
              <span className="font-bold text-indigo-300">
                {(health.whisper_device || 'cpu').toUpperCase()}
              </span>
              <span className="text-slate-700">·</span>
              <span className={health.cookies_present ? 'text-emerald-400' : 'text-amber-300'}>
                {health.cookies_present ? 'Cookies OK' : 'Chưa nạp Cookies'}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              applyTheme(!light)
              setLight(!light)
            }}
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-slate-800/85 text-slate-300 transition hover:bg-slate-700 sm:h-10 sm:w-10"
            title={light ? 'Chuyển sang giao diện tối' : 'Chuyển sang giao diện sáng'}
          >
            {light ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex h-9 sm:h-10 items-center gap-1.5 rounded-xl border border-white/10 bg-slate-800/85 px-3 text-xs sm:text-[13px] font-semibold text-slate-200 transition hover:bg-slate-700"
            title="Cài đặt API Key, Cookies Douyin & Whisper"
          >
            <Settings className="h-4 w-4 text-slate-300" />
            <span className="hidden md:inline">Cài đặt</span>
          </button>
        </div>
      </div>

      {/* Mobile Expandable URL / File Import Drawer */}
      {(!project || mobileImportOpen) && (
        <div className="mt-2.5 flex flex-col gap-2 rounded-xl border border-white/10 bg-slate-950/80 p-2.5 md:hidden">
          <form onSubmit={handleImportSubmit} className="flex items-center gap-2">
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="Dán link hoặc đoạn share Douyin..."
              className="h-10 min-w-0 flex-1 rounded-xl border border-white/10 bg-slate-900 px-3 text-[16px] text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!urlInput.trim() || isBusy}
              className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 text-xs font-bold text-white disabled:opacity-45"
            >
              <Download className="h-4 w-4" />
              <span>Tải link</span>
            </button>
          </form>
          <button
            type="button"
            disabled={isBusy}
            onClick={triggerLocalVideoPick}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-white/10 bg-slate-800/90 text-xs font-semibold text-slate-100"
          >
            <Upload className="h-4 w-4 text-emerald-400" />
            <span>Chọn file MP4 / MOV từ điện thoại hoặc máy</span>
          </button>
        </div>
      )}

      {/* Row 2: Modern 4-Step Visual Stepper */}
      <div className="mt-2.5 border-t border-white/[0.08] pt-2.5">
        <div className="no-scrollbar flex flex-wrap items-center justify-between gap-2 lg:flex-nowrap lg:overflow-x-auto lg:pb-0.5">
          <div className="grid w-full grid-cols-[repeat(4,minmax(0,1fr))_auto] items-center gap-1.5 lg:flex lg:w-auto lg:shrink-0 lg:gap-2">
            {/* STEP 1: TRANSCRIBE / OCR */}
            <div
              className={`flex shrink-0 items-center overflow-hidden rounded-xl border transition ${
                activeJobType === 'transcribe'
                  ? 'border-sky-400/70 bg-sky-950/35 ring-2 ring-sky-500/20'
                  : stepStats.total > 0
                  ? 'border-emerald-500/35 bg-slate-900/90'
                  : 'border-white/10 bg-slate-900/90'
              }`}
            >
              {sourceSelects('hidden lg:block h-9 border-r')}
              <button
                type="button"
                disabled={!project || isBusy}
                onClick={handleExtractClick}
                aria-expanded={extractOpen}
                className="studio-step flex h-9 items-center gap-1.5 px-3 text-xs sm:text-[13px] font-bold text-slate-100 transition hover:bg-indigo-600/80 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                {activeJobType === 'transcribe' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                ) : stepStats.total > 0 ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <span className="flex h-4 w-4 items-center justify-center rounded-full bg-sky-500/25 text-[10px] font-extrabold text-sky-300">
                    1
                  </span>
                )}
                <Mic className="h-3.5 w-3.5 text-sky-400 hidden lg:inline" />
                <span>Tách lời</span>
                {stepStats.total > 0 && (
                  <span className="hidden rounded-full bg-emerald-500/15 px-1.5 lg:inline py-0.5 text-[10px] font-bold text-emerald-300">
                    {stepStats.total}
                  </span>
                )}
              </button>
            </div>

            <div className="hidden h-[2px] w-3 shrink-0 lg:block rounded-full bg-slate-700" />

            {/* STEP 2: TRANSLATE */}
            <div
              className={`flex shrink-0 items-center overflow-hidden rounded-xl border transition ${
                activeJobType === 'translate'
                  ? 'border-amber-400/70 bg-amber-950/35 ring-2 ring-amber-500/20'
                  : stepStats.translated > 0
                  ? 'border-emerald-500/35 bg-slate-900/90'
                  : 'border-white/10 bg-slate-900/90'
              }`}
            >
              {targetSelects('hidden lg:block h-9 border-r')}
              <button
                type="button"
                disabled={!project || !stepStats.total || isBusy}
                onClick={onTranslate}
                className="studio-step flex h-9 items-center gap-1.5 px-3 text-xs sm:text-[13px] font-bold text-slate-100 transition hover:bg-indigo-600/80 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                {activeJobType === 'translate' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                ) : stepStats.translated > 0 ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <span className="flex h-4 w-4 items-center justify-center rounded-full bg-amber-500/25 text-[10px] font-extrabold text-amber-300">
                    2
                  </span>
                )}
                <Languages className="h-3.5 w-3.5 text-amber-400 hidden lg:inline" />
                <span>{targetLangObj.buttonText.replace(/^2\.\s*/, '')}</span>
                {stepStats.translated > 0 && (
                  <span className="hidden rounded-full bg-emerald-500/15 px-1.5 lg:inline py-0.5 text-[10px] font-bold text-emerald-300">
                    {stepStats.translated}/{stepStats.total}
                  </span>
                )}
              </button>
            </div>

            <div className="hidden h-[2px] w-3 shrink-0 lg:block rounded-full bg-slate-700" />

            {/* STEP 3: GENERATE TTS */}
            <button
              type="button"
              disabled={!project || !stepStats.total || isBusy}
              onClick={onGenerateTts}
              className={`studio-step flex h-9 shrink-0 items-center gap-1.5 rounded-xl border px-3.5 text-xs sm:text-[13px] font-bold text-slate-100 transition disabled:cursor-not-allowed disabled:opacity-40 ${
                activeJobType === 'tts_all'
                  ? 'border-violet-400/70 bg-violet-950/40 ring-2 ring-violet-500/20'
                  : stepStats.hasDub
                  ? 'border-emerald-500/35 bg-slate-900/90 hover:bg-indigo-600/80 hover:text-white'
                  : 'border-white/10 bg-slate-900/90 hover:border-indigo-400/50 hover:bg-indigo-600/80 hover:text-white'
              }`}
            >
              {activeJobType === 'tts_all' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
              ) : stepStats.hasDub ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-violet-500/25 text-[10px] font-extrabold text-violet-300">
                  3
                </span>
              )}
              <Volume2 className="h-3.5 w-3.5 text-violet-400 hidden lg:inline" />
              <span>
                <span className="hidden lg:inline">Tạo </span>
                <span className="max-lg:inline-block max-lg:first-letter:uppercase">lồng tiếng</span>
              </span>
            </button>

            <div className="hidden h-[2px] w-3 shrink-0 lg:block rounded-full bg-slate-700" />

            {/* STEP 4: RENDER MP4 */}
            <button
              type="button"
              disabled={!project || isBusy}
              onClick={onRender}
              className="studio-step flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-gradient-to-r from-emerald-700 to-teal-600 px-4 text-xs sm:text-[13px] font-extrabold text-white shadow-lg shadow-emerald-600/20 transition hover:from-emerald-600 hover:to-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {activeJobType === 'render' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Wand2 className="h-4 w-4" />
              )}
              <span>
                <span className="hidden lg:inline">4. </span>Xuất MP4
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setExtractOpen(false)
                setOptionsOpen((v) => !v)
              }}
              aria-expanded={optionsOpen}
              className={`studio-step flex items-center rounded-xl border font-semibold transition lg:hidden ${
                optionsOpen
                  ? 'border-indigo-400/70 bg-indigo-500/20 text-indigo-200'
                  : 'border-white/10 bg-slate-800/85 text-slate-300'
              }`}
            >
              <SlidersHorizontal className="h-4 w-4" />
              <span>Tùy chọn</span>
            </button>
          </div>

          {/* Right side: Export Ready Buttons */}
          {project?.output_video_file && !isBusy && (
            <div className="flex shrink-0 items-center gap-1.5 pl-2">
              {api.isStandalone ? (
                <button
                  type="button"
                  onClick={() => api.saveOrShareOutputVideo?.(project.id)}
                  className="flex h-9 items-center gap-1.5 rounded-xl border border-emerald-400/50 bg-emerald-500/15 px-3 text-xs sm:text-[13px] font-bold text-emerald-200 transition hover:bg-emerald-500/25"
                >
                  <Video className="h-4 w-4 text-emerald-300" />
                  <span>Lưu / Chia sẻ MP4</span>
                </button>
              ) : (
                <>
                  <a
                    href={mediaUrls.outputVideo(project.id, true, mediaVersion)}
                    download
                    className="flex h-9 items-center gap-1.5 rounded-xl border border-emerald-400/50 bg-emerald-500/15 px-3 text-xs sm:text-[13px] font-bold text-emerald-200 transition hover:bg-emerald-500/25"
                  >
                    <Video className="h-4 w-4 text-emerald-300" />
                    <span>Tải MP4</span>
                  </a>
                  <button
                    type="button"
                    onClick={onOpenFolder}
                    className="hidden sm:flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-slate-800/90 px-3 text-xs font-semibold text-slate-200 transition hover:bg-slate-700"
                    title="Mở thư mục chứa file xuất trên máy tính"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                    <span className="hidden 2xl:inline">Mở thư mục</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {optionsOpen && (
          <div className="mt-2 grid grid-cols-2 gap-2 lg:hidden">
            {targetSelects('h-11 w-full min-w-0 rounded-xl border')}
          </div>
        )}

        {extractOpen && !isBusy && (
          <div className="mt-2 grid grid-cols-2 gap-2 lg:hidden">
            {sourceSelects('h-11 w-full min-w-0 rounded-xl border')}
            <button
              type="button"
              disabled={!project}
              onClick={() => {
                setExtractOpen(false)
                onTranscribe()
              }}
              className="col-span-2 flex h-11 items-center justify-center gap-2 rounded-xl bg-indigo-600 text-sm font-bold text-white disabled:opacity-40"
            >
              <Mic className="h-4 w-4" />
              Bắt đầu tách lời
            </button>
          </div>
        )}

        {/* Live Animated Job Progress Stepper Bar */}
        {isBusy && (
          <div className="mt-2 flex items-center gap-3 rounded-xl border border-indigo-400/35 bg-indigo-950/55 px-3.5 py-2 shadow-inner">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-400" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-semibold text-indigo-100">
                  {jobState.step || 'Đang xử lý tác vụ...'}
                </span>
                <span className="shrink-0 font-mono font-extrabold text-indigo-300">
                  {jobState.progress || 0}%
                </span>
              </div>
              <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-900/90">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-indigo-500 via-violet-500 to-cyan-400 transition-all duration-300"
                  style={{ width: `${Math.max(5, jobState.progress || 5)}%` }}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </header>
  )
}

export default React.memo(TopBar)
