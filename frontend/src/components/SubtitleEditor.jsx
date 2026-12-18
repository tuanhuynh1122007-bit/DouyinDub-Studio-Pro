import React, { useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Download,
  FileUp,
  Languages,
  Loader2,
  Maximize2,
  Merge,
  Minimize2,
  Play,
  Plus,
  RefreshCw,
  Replace,
  Save,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Users,
  Volume2,
  X,
} from 'lucide-react'
import { mediaUrls } from '../api/client'
import { PRONOUN_OPTIONS, TRANSLATION_STYLE_PRESETS } from '../constants/translationStyles'

function PronounField({ label, value, options, defaultHint = 'Theo kiểu', onChange }) {
  const [customMode, setCustomMode] = useState(false)
  const isCustomVal = Boolean(value && !options.includes(value))

  if (customMode || isCustomVal) {
    return (
      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-slate-400">{label}</span>
        <div className="flex items-center gap-0.5">
          <input
            type="text"
            value={value || ''}
            onChange={(e) => onChange(e.target.value)}
            placeholder={defaultHint}
            className="h-7 w-24 rounded border border-amber-500/60 bg-slate-900 px-2 text-xs text-amber-200 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => {
              setCustomMode(false)
              if (isCustomVal) onChange('')
            }}
            className="flex h-7 w-6 items-center justify-center rounded border border-slate-700 bg-slate-800 text-slate-400 hover:text-white"
            title="Chọn lại từ danh sách"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </label>
    )
  }

  return (
    <label className="flex flex-col gap-0.5">
      <span className="text-[10px] font-medium text-slate-400">{label}</span>
      <select
        value={value || ''}
        onChange={(e) => {
          if (e.target.value === '__custom__') {
            setCustomMode(true)
          } else {
            onChange(e.target.value)
          }
        }}
        className="h-7 min-w-[92px] rounded border border-slate-700 bg-slate-900 px-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
      >
        <option value="">{defaultHint}</option>
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
        <option value="__custom__">+ Tự gõ...</option>
      </select>
    </label>
  )
}

function formatShortTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = (s % 60).toFixed(1).padStart(4, '0')
  return `${String(m).padStart(2, '0')}:${r}`
}

function SubtitleEditor({
  project,
  presets,
  activeSegmentId,
  mediaVersion,
  saving,
  polishing,
  showPronounBar,
  setShowPronounBar,
  hiddenCompact,
  onChangeSegments,
  onSelectTranslationStyle,
  onUpdateTranslationConfig,
  onPolishSubtitles,
  onTranslateAll,
  onSaveProject,
  onPlaySegment,
  onRegenerateSegment,
  onTranslateSegment,
  onExportSrt,
  onImportSrt,
}) {
  const [showFindReplace, setShowFindReplace] = useState(false)
  const [findText, setFindText] = useState('')
  const [replaceText, setReplaceText] = useState('')
  const [onlyOverflow, setOnlyOverflow] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [regenId, setRegenId] = useState('')
  const [transId, setTransId] = useState('')
  const [popoverSegId, setPopoverSegId] = useState('')
  const segAudioRef = useRef(null)
  const srtInputRef = useRef(null)

  const segments = project?.segments || []
  const tCfg = project?.translation_config || { style: 'auto_smooth' }

  const filteredSegments = useMemo(() => {
    if (!onlyOverflow) return segments
    return segments.filter((s) => s.overflow)
  }, [segments, onlyOverflow])

  const overflowCount = useMemo(
    () => segments.filter((s) => s.overflow).length,
    [segments]
  )

  if (!project) {
    return null
  }

  const updateSeg = (segId, patch) => {
    onChangeSegments(
      segments.map((s) => (s.id === segId ? { ...s, ...patch } : s))
    )
  }

  const toggleGender = (seg) => {
    const nextGender = seg.gender === 'male' ? 'female' : 'male'
    const presetId =
      nextGender === 'male'
        ? project.audio_mix?.default_male_preset || 'male_natural'
        : project.audio_mix?.default_female_preset || 'female_natural'
    const preset = presets.find((p) => p.id === presetId) || presets[0]
    updateSeg(seg.id, {
      gender: nextGender,
      voice_preset: preset.id,
      voice_name: preset.voice_name,
      pitch_hz: preset.pitch_hz,
      rate_pct: preset.rate_pct,
    })
  }

  const changePresetForSeg = (seg, presetId) => {
    const preset = presets.find((p) => p.id === presetId)
    if (!preset) return
    updateSeg(seg.id, {
      gender: preset.gender,
      voice_preset: preset.id,
      voice_name: preset.voice_name,
      pitch_hz: preset.pitch_hz,
      rate_pct: preset.rate_pct,
    })
  }

  const handleFindReplaceAll = () => {
    if (!findText) return
    const next = segments.map((s) => ({
      ...s,
      vi_text: (s.vi_text || '').split(findText).join(replaceText),
    }))
    onChangeSegments(next)
  }

  const handleMergeBelow = (idx) => {
    if (idx >= segments.length - 1) return
    const cur = segments[idx]
    const nxt = segments[idx + 1]
    const merged = {
      ...cur,
      end: Math.max(cur.end, nxt.end),
      source_text: [cur.source_text, nxt.source_text].filter(Boolean).join(' '),
      vi_text: [cur.vi_text, nxt.vi_text].filter(Boolean).join(' '),
    }
    const next = [...segments.slice(0, idx), merged, ...segments.slice(idx + 2)].map(
      (s, i) => ({ ...s, index: i + 1 })
    )
    onChangeSegments(next)
  }

  const handleInsertAfter = (idx) => {
    const cur = segments[idx]
    const nxt = segments[idx + 1]
    const start = cur ? cur.end : 0
    const end = nxt ? Math.max(start + 0.5, Math.min(start + 2.0, nxt.start)) : start + 2.0
    const newSeg = {
      id: Math.random().toString(36).slice(2, 10),
      index: idx + 2,
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      source_text: '',
      vi_text: '',
      note: '',
      gender: 'female',
      detected_gender: 'unknown',
      detected_pitch_hz: null,
      voice_preset: project.audio_mix?.default_female_preset || 'female_natural',
      voice_name: 'vi-VN-HoaiMyNeural',
      pitch_hz: 0,
      rate_pct: 0,
      tts_file: null,
      tts_duration: 0,
      applied_tempo: 1.0,
      overflow: false,
    }
    const next = [
      ...segments.slice(0, idx + 1),
      newSeg,
      ...segments.slice(idx + 1),
    ].map((s, i) => ({ ...s, index: i + 1 }))
    onChangeSegments(next)
  }

  const handleDeleteSeg = (segId) => {
    const next = segments
      .filter((s) => s.id !== segId)
      .map((s, i) => ({ ...s, index: i + 1 }))
    onChangeSegments(next)
  }

  const handleRegenerateClick = async (seg) => {
    setRegenId(seg.id)
    try {
      await onRegenerateSegment(seg)
    } finally {
      setRegenId('')
    }
  }

  const playSegAudio = (seg) => {
    if (!seg.tts_file || !segAudioRef.current) return
    segAudioRef.current.src = mediaUrls.segmentAudio(
      project.id,
      seg.id,
      `${mediaVersion}-${seg.tts_duration}`
    )
    segAudioRef.current.play().catch(() => {})
  }

  return (
    <section
      className={`flex shrink-0 flex-col border-t border-slate-800 bg-slate-900/95 transition-all ${
        hiddenCompact
          ? 'h-11 overflow-hidden'
          : expanded
          ? 'h-[56vh]'
          : showPronounBar
          ? 'h-[45vh] min-h-[290px]'
          : 'h-56 xl:h-64'
      }`}
    >
      <audio ref={segAudioRef} className="hidden" />

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-bold text-slate-200">
            Bảng phụ đề & Phân vai ({segments.length} câu)
          </span>

          <button
            type="button"
            onClick={() => handleInsertAfter(segments.length - 1)}
            className="flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          >
            <Plus className="h-3 w-3 text-emerald-400" />
            <span>Thêm câu</span>
          </button>

          <button
            type="button"
            onClick={() => setShowFindReplace((v) => !v)}
            className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition ${
              showFindReplace
                ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <Replace className="h-3 w-3" />
            <span>Tìm & Thay thế</span>
          </button>

          <button
            type="button"
            onClick={() => setShowPronounBar?.((v) => !v)}
            className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition ${
              showPronounBar
                ? 'border-amber-500 bg-amber-500/20 text-amber-200'
                : 'border-slate-700 bg-slate-800 text-amber-300 hover:bg-slate-700'
            }`}
            title="Chỉnh xưng hô (ta, ngươi, tôi, hắn, kẻ...) & làm mượt câu dịch"
          >
            <Users className="h-3 w-3 text-amber-400" />
            <span>Xưng hô & Làm mượt</span>
          </button>

          <button
            type="button"
            onClick={onExportSrt}
            disabled={!segments.length}
            className="flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-700 disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            <span>Xuất .SRT</span>
          </button>

          <input
            ref={srtInputRef}
            type="file"
            accept=".srt,text/plain"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0]
              if (f) {
                const txt = await f.text()
                onImportSrt(txt)
                e.target.value = ''
              }
            }}
          />
          <button
            type="button"
            onClick={() => srtInputRef.current?.click()}
            className="flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-700"
          >
            <FileUp className="h-3 w-3" />
            <span>Nhập .SRT</span>
          </button>

          <button
            type="button"
            onClick={() => setOnlyOverflow((v) => !v)}
            className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition ${
              onlyOverflow
                ? 'border-rose-500 bg-rose-500/20 text-rose-300'
                : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <AlertTriangle className="h-3 w-3 text-amber-400" />
            <span>Chỉ hiện câu tràn ({overflowCount})</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden xl:inline text-[11px] text-slate-500">
            Space = Phát/Dừng · Ctrl+S = Lưu
          </span>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
            title={expanded ? 'Thu gọn bảng' : 'Mở rộng bảng để dễ sửa văn bản'}
          >
            {expanded ? (
              <Minimize2 className="h-3 w-3 text-indigo-400" />
            ) : (
              <Maximize2 className="h-3 w-3 text-indigo-400" />
            )}
            <span>{expanded ? 'Thu gọn' : 'Mở rộng bảng'}</span>
          </button>
          <button
            type="button"
            onClick={onSaveProject}
            disabled={saving}
            className="flex items-center gap-1 rounded-lg bg-indigo-600/90 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Save className="h-3 w-3" />
            <span>{saving ? 'Đang lưu...' : 'Lưu (Ctrl+S)'}</span>
          </button>
        </div>
      </div>

      {/* Pronoun & Translation Style Bar */}
      {showPronounBar && (
        <div className="space-y-1.5 border-b border-slate-800 bg-slate-950/85 px-3 py-1.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-amber-300">Kiểu xưng hô:</span>
              {TRANSLATION_STYLE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectTranslationStyle?.(p.id)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition ${
                    (tCfg.style || 'auto_smooth') === p.id
                      ? 'border-amber-500 bg-amber-500/20 text-amber-200'
                      : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {p.pillLabel}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!segments.length || polishing}
                onClick={onPolishSubtitles}
                className="flex h-7 items-center gap-1 rounded-md bg-amber-600 px-2.5 text-[11px] font-bold text-white transition hover:bg-amber-500 disabled:opacity-40"
                title="Đổi xưng hô & sửa câu thô ngay trên phụ đề tiếng Việt hiện tại (tức thì)"
              >
                {polishing ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                <span>Áp dụng xưng hô & Làm mượt</span>
              </button>
              <button
                type="button"
                disabled={!segments.length || polishing}
                onClick={onTranslateAll}
                className="flex h-7 items-center gap-1 rounded-md border border-indigo-500/60 bg-indigo-600/20 px-2.5 text-[11px] font-semibold text-indigo-200 transition hover:bg-indigo-600/35 disabled:opacity-40"
                title="Dịch lại toàn bộ từ phụ đề gốc theo cấu hình xưng hô & ngữ cảnh này"
              >
                <Languages className="h-3 w-3" />
                <span>Dịch lại toàn bộ</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-2.5">
            <PronounField
              label="Ngôi 1 (mình)"
              value={tCfg.first_person || ''}
              options={PRONOUN_OPTIONS.first_person}
              defaultHint="Theo kiểu"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', first_person: v })
              }
            />
            <PronounField
              label="Ngôi 1 nhiều"
              value={tCfg.first_plural || ''}
              options={PRONOUN_OPTIONS.first_plural}
              defaultHint="Tự động"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', first_plural: v })
              }
            />
            <PronounField
              label="Ngôi 2 (đối phương)"
              value={tCfg.second_person || ''}
              options={PRONOUN_OPTIONS.second_person}
              defaultHint="Theo kiểu"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', second_person: v })
              }
            />
            <PronounField
              label="Ngôi 2 nhiều"
              value={tCfg.second_plural || ''}
              options={PRONOUN_OPTIONS.second_plural}
              defaultHint="Tự động"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', second_plural: v })
              }
            />
            <PronounField
              label="Ngôi 3 (Nam)"
              value={tCfg.third_male || ''}
              options={PRONOUN_OPTIONS.third_male}
              defaultHint="Theo kiểu"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', third_male: v })
              }
            />
            <PronounField
              label="Ngôi 3 (Nữ)"
              value={tCfg.third_female || ''}
              options={PRONOUN_OPTIONS.third_female}
              defaultHint="Theo kiểu"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', third_female: v })
              }
            />
            <PronounField
              label="Chỉ người (kẻ/người)"
              value={tCfg.person_noun || ''}
              options={PRONOUN_OPTIONS.person_noun}
              defaultHint="Theo kiểu"
              onChange={(v) =>
                onUpdateTranslationConfig?.({ style: 'custom', person_noun: v })
              }
            />
            <label className="flex min-w-[210px] flex-1 flex-col gap-0.5">
              <span className="text-[10px] font-medium text-slate-400">
                Ngữ cảnh phim (tùy chọn)
              </span>
              <input
                type="text"
                value={tCfg.context_note || ''}
                onChange={(e) =>
                  onUpdateTranslationConfig?.({ context_note: e.target.value })
                }
                placeholder="VD: Phim tiên hiệp Dương Tiễn đánh yêu thú, xưng ta-ngươi..."
                className="h-7 w-full rounded border border-slate-700 bg-slate-900 px-2 text-xs text-slate-200 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </label>
          </div>
        </div>
      )}

      {/* Find & Replace Bar */}
      {showFindReplace && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-950/70 px-3 py-1.5 text-xs">
          <input
            type="text"
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            placeholder="Tìm từ cần sửa..."
            className="h-7 w-48 rounded border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
          />
          <input
            type="text"
            value={replaceText}
            onChange={(e) => setReplaceText(e.target.value)}
            placeholder="Thay bằng..."
            className="h-7 w-48 rounded border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
          />
          <button
            type="button"
            onClick={handleFindReplaceAll}
            disabled={!findText}
            className="h-7 rounded bg-indigo-600 px-3 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            Thay tất cả
          </button>
        </div>
      )}

      {/* Table */}
      <div className="flex-1 overflow-auto">
        {filteredSegments.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-slate-500">
            {segments.length === 0
              ? 'Chưa có câu thoại. Bấm "1. Tách lời (Whisper)" ở thanh trên hoặc "+ Thêm câu".'
              : 'Không có câu nào bị tràn thời gian.'}
          </div>
        ) : (
          <table className="w-full min-w-[960px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-slate-950/95 text-[11px] uppercase text-slate-400">
              <tr>
                <th className="w-9 px-2 py-2 text-center">#</th>
                <th className="w-28 px-2 py-2">Thời gian (giây)</th>
                <th className="w-[24%] min-w-[180px] px-2 py-2">Phụ đề gốc & Ghi chú</th>
                <th className="w-[34%] min-w-[270px] px-2.5 py-2 text-indigo-300">
                  Tiếng Việt (Chỉnh sửa)
                </th>
                <th className="w-48 px-2 py-2">Giọng / Nhân vật</th>
                <th className="w-24 px-2 py-2">Khớp nhịp</th>
                <th className="w-36 px-2 py-2 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredSegments.map((seg) => {
                const origIdx = segments.findIndex((x) => x.id === seg.id)
                const isActive = seg.id === activeSegmentId
                const slot = Math.max(0.1, seg.end - seg.start)
                const hasTts = Boolean(seg.tts_file)
                let rhythmBadgeClass = 'text-slate-400 bg-slate-800/60'
                let rhythmLabel = `${slot.toFixed(1)}s`
                if (hasTts) {
                  rhythmLabel = `${seg.tts_duration.toFixed(1)}s / ${slot.toFixed(1)}s`
                  if (seg.overflow) {
                    rhythmBadgeClass = 'bg-rose-500/15 text-rose-300 border border-rose-500/40'
                  } else if (seg.applied_tempo > 1.02) {
                    rhythmBadgeClass = 'bg-amber-500/15 text-amber-300 border border-amber-500/40'
                  } else {
                    rhythmBadgeClass = 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'
                  }
                }

                return (
                  <tr
                    key={seg.id}
                    className={`align-top transition ${
                      isActive ? 'bg-indigo-950/45' : 'hover:bg-slate-800/40'
                    }`}
                  >
                    <td className="px-2 py-2.5 text-center font-mono text-[11px] font-bold text-slate-400">
                      {seg.index}
                    </td>

                    <td className="px-2 py-2">
                      <div className="flex flex-col gap-1">
                        <label className="flex items-center gap-1">
                          <span className="w-6 text-[10px] font-medium text-slate-500">Đầu</span>
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            value={seg.start}
                            onWheel={(e) => e.currentTarget.blur()}
                            onChange={(e) => {
                              const st = Math.max(0, parseFloat(e.target.value) || 0)
                              updateSeg(seg.id, {
                                start: st,
                                end: Math.max(st + 0.1, seg.end),
                              })
                            }}
                            title="Thời gian bắt đầu (giây)"
                            className="h-6 w-16 rounded border border-slate-700 bg-slate-950 px-1.5 font-mono text-[11px] text-slate-200 focus:border-indigo-500 focus:outline-none"
                          />
                        </label>
                        <label className="flex items-center gap-1">
                          <span className="w-6 text-[10px] font-medium text-slate-500">Cuối</span>
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            value={seg.end}
                            onWheel={(e) => e.currentTarget.blur()}
                            onChange={(e) =>
                              updateSeg(seg.id, {
                                end: Math.max(seg.start + 0.1, parseFloat(e.target.value) || 0.2),
                              })
                            }
                            title="Thời gian kết thúc (giây)"
                            className="h-6 w-16 rounded border border-slate-700 bg-slate-950 px-1.5 font-mono text-[11px] text-slate-400 focus:border-indigo-500 focus:outline-none"
                          />
                        </label>
                        <span className="pl-7 font-mono text-[10px] text-slate-500">
                          {formatShortTime(seg.start)}
                        </span>
                      </div>
                    </td>

                    <td className="px-2 py-2">
                      <div className="space-y-1.5">
                        <div className="flex items-start gap-1">
                          <textarea
                            rows={Math.max(1, Math.min(3, Math.ceil((seg.source_text || '').length / 22)))}
                            value={seg.source_text}
                            onChange={(e) => updateSeg(seg.id, { source_text: e.target.value })}
                            placeholder="Phụ đề gốc..."
                            className="w-full resize-none rounded border border-slate-800 bg-slate-950/70 px-2 py-1 text-xs leading-snug text-slate-300 placeholder-slate-600 focus:border-indigo-500 focus:outline-none"
                          />
                          {onTranslateSegment && (
                            <button
                              type="button"
                              disabled={transId === seg.id || !seg.source_text?.trim()}
                              onClick={async () => {
                                setTransId(seg.id)
                                try {
                                  await onTranslateSegment(seg)
                                } finally {
                                  setTransId('')
                                }
                              }}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-700 bg-slate-800 text-amber-400 hover:bg-slate-700 disabled:opacity-35"
                              title="Dịch lại riêng câu này theo phụ đề gốc & ghi chú"
                            >
                              {transId === seg.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Languages className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                        <input
                          type="text"
                          value={seg.note || ''}
                          onChange={(e) => updateSeg(seg.id, { note: e.target.value })}
                          placeholder="Ghi chú (nhân vật, ngữ cảnh)..."
                          className="h-6 w-full rounded border border-slate-800/80 bg-slate-900/80 px-2 text-[11px] text-amber-200/90 placeholder-slate-600 focus:border-amber-500/60 focus:outline-none"
                        />
                      </div>
                    </td>

                    <td className="px-2.5 py-2">
                      <textarea
                        rows={Math.max(2, Math.min(4, Math.ceil((seg.vi_text || '').length / 42)))}
                        value={seg.vi_text}
                        onChange={(e) => updateSeg(seg.id, { vi_text: e.target.value })}
                        placeholder="Nhập lời thoại tiếng Việt..."
                        className="w-full min-h-[48px] resize-y rounded-lg border border-slate-700 bg-slate-950/90 px-2.5 py-1.5 text-[13px] leading-relaxed text-slate-100 placeholder-slate-600 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/40 focus:outline-none"
                      />
                    </td>

                    <td className="relative px-2 py-2">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => toggleGender(seg)}
                          className={`h-7 shrink-0 rounded px-2 text-[11px] font-bold transition ${
                            seg.gender === 'male'
                              ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40 hover:bg-sky-500/30'
                              : 'bg-pink-500/20 text-pink-300 border border-pink-500/40 hover:bg-pink-500/30'
                          }`}
                          title="Bấm để đảo nhanh Nam / Nữ"
                        >
                          {seg.gender === 'male' ? 'Nam' : 'Nữ'}
                        </button>

                        <select
                          value={seg.voice_preset}
                          onChange={(e) => changePresetForSeg(seg, e.target.value)}
                          className="h-7 min-w-0 flex-1 rounded border border-slate-700 bg-slate-950 px-1.5 text-[11px] text-slate-200"
                        >
                          {presets.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.label}
                            </option>
                          ))}
                        </select>

                        <button
                          type="button"
                          onClick={() =>
                            setPopoverSegId(popoverSegId === seg.id ? '' : seg.id)
                          }
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700"
                          title="Chỉnh riêng Pitch / Rate câu này"
                        >
                          <SlidersHorizontal className="h-3 w-3" />
                        </button>
                      </div>

                      {seg.detected_pitch_hz && (
                        <div className="mt-1 text-[10px] text-slate-500">
                          Gốc: {seg.detected_gender === 'male' ? 'Nam' : 'Nữ'} · {seg.detected_pitch_hz}Hz
                        </div>
                      )}

                      {popoverSegId === seg.id && (
                        <div className="absolute right-2 top-10 z-30 w-52 rounded-lg border border-slate-700 bg-slate-900 p-2.5 shadow-xl space-y-2">
                          <div className="flex justify-between text-[11px]">
                            <span className="text-slate-400">Pitch</span>
                            <span className="font-mono text-slate-200">
                              {seg.pitch_hz >= 0 ? `+${seg.pitch_hz}` : seg.pitch_hz}Hz
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-15}
                            max={15}
                            value={seg.pitch_hz}
                            onChange={(e) =>
                              updateSeg(seg.id, { pitch_hz: parseInt(e.target.value, 10) })
                            }
                            className="w-full"
                          />
                          <div className="flex justify-between text-[11px]">
                            <span className="text-slate-400">Rate</span>
                            <span className="font-mono text-slate-200">
                              {seg.rate_pct >= 0 ? `+${seg.rate_pct}` : seg.rate_pct}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-25}
                            max={35}
                            value={seg.rate_pct}
                            onChange={(e) =>
                              updateSeg(seg.id, { rate_pct: parseInt(e.target.value, 10) })
                            }
                            className="w-full"
                          />
                          <button
                            type="button"
                            onClick={() => setPopoverSegId('')}
                            className="w-full rounded bg-slate-800 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
                          >
                            Đóng
                          </button>
                        </div>
                      )}
                    </td>

                    <td className="px-2 py-2.5">
                      <span
                        className={`inline-block rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${rhythmBadgeClass}`}
                      >
                        {rhythmLabel}
                      </span>
                      {hasTts && seg.applied_tempo > 1.01 && (
                        <div className="mt-0.5 text-[10px] text-amber-300">
                          {seg.applied_tempo.toFixed(2)}x{seg.overflow ? ' · TRÀN' : ''}
                        </div>
                      )}
                    </td>

                    <td className="px-2 py-2 text-right">
                      <div className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => onPlaySegment(seg.start)}
                          className="rounded p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white"
                          title="Phát đoạn video này"
                        >
                          <Play className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={!seg.tts_file}
                          onClick={() => playSegAudio(seg)}
                          className="rounded p-1.5 text-violet-300 hover:bg-slate-700 disabled:opacity-30"
                          title="Nghe riêng giọng đọc câu này"
                        >
                          <Volume2 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={regenId === seg.id}
                          onClick={() => handleRegenerateClick(seg)}
                          className="rounded p-1.5 text-emerald-300 hover:bg-slate-700 disabled:opacity-40"
                          title="Tạo lại giọng riêng câu này"
                        >
                          {regenId === seg.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={origIdx >= segments.length - 1}
                          onClick={() => handleMergeBelow(origIdx)}
                          className="rounded p-1.5 text-slate-400 hover:bg-slate-700 hover:text-white disabled:opacity-25"
                          title="Gộp với câu dưới"
                        >
                          <Merge className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleInsertAfter(origIdx)}
                          className="rounded p-1.5 text-slate-400 hover:bg-slate-700 hover:text-white"
                          title="Chèn câu mới bên dưới"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteSeg(seg.id)}
                          className="rounded p-1.5 text-slate-500 hover:bg-rose-500/20 hover:text-rose-400"
                          title="Xóa câu"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  )
}

export default React.memo(SubtitleEditor)
