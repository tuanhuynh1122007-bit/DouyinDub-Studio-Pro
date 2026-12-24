import React, { useEffect, useRef, useState } from 'react'
import {
  Eye,
  EyeOff,
  Loader2,
  Plus,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Type,
  Volume2,
} from 'lucide-react'
import { api } from '../api/client'
import {
  buildManualSubtitlePositionPatch,
  resolveSingleVoiceParams,
} from '../utils/controlPanelHelpers'
import { useEnter } from '../utils/useEnter'

function ControlPanel({
  project,
  presets,
  selectedBoxId,
  onSelectBox,
  onChangeProject,
  onAutoDetectSpeakers,
  onOverlaySubtitleOnBlur,
  activeTab: externalTab,
  onTabChange,
  mobileFullWidth = false,
}) {
  const [internalTab, setInternalTab] = useState('audio') // 'audio' | 'blur' | 'sub'
  const activeTab = externalTab || internalTab
  const setActiveTab = (t) => {
    setInternalTab(t)
    onTabChange?.(t)
  }
  const tabBodyRef = useEnter(activeTab)
  const [previewLoadingKey, setPreviewLoadingKey] = useState('')
  const [detecting, setDetecting] = useState(false)
  const previewAudioRef = useRef(null)
  const previewBlobUrlRef = useRef('')

  useEffect(() => {
    return () => {
      if (previewBlobUrlRef.current) {
        URL.revokeObjectURL(previewBlobUrlRef.current)
        previewBlobUrlRef.current = ''
      }
    }
  }, [])

  if (!project) {
    return (
      <aside
        className={`studio-glass flex flex-col items-center justify-center rounded-2xl p-6 text-center text-[13px] leading-relaxed text-slate-400 ${
          mobileFullWidth ? 'w-full flex-1' : 'w-72 xl:w-[336px] shrink-0'
        }`}
      >
        Mở hoặc tải lên một video để tinh chỉnh giọng lồng tiếng, vùng che mờ và kiểu phụ đề.
      </aside>
    )
  }

  const mix = project.audio_mix
  const sub = project.subtitle_style
  const boxes = project.blur_boxes || []

  const updateMix = (patch) => {
    onChangeProject({
      ...project,
      audio_mix: { ...mix, ...patch },
    })
  }

  const updateSub = (patch) => {
    onChangeProject({
      ...project,
      subtitle_style: { ...sub, ...patch },
    })
  }

  const handlePreviewPreset = async (presetId, customPitch = null, customRate = null, key = presetId) => {
    const p = presets.find((x) => x.id === presetId) || presets[0]
    if (!p) return
    setPreviewLoadingKey(key)
    try {
      const url = await api.previewVoiceBlobUrl({
        voiceName: p.voice_name,
        pitchHz: customPitch ?? p.pitch_hz,
        ratePct: customRate ?? p.rate_pct,
      })
      if (previewBlobUrlRef.current) {
        URL.revokeObjectURL(previewBlobUrlRef.current)
      }
      previewBlobUrlRef.current = url
      if (previewAudioRef.current) {
        previewAudioRef.current.src = url
        await previewAudioRef.current.play()
      }
    } catch (e) {
      alert(e.message)
    } finally {
      setPreviewLoadingKey('')
    }
  }

  // Single-voice controls derived cleanly from audio_mix & preset defaults
  const {
    presetId: singlePresetId,
    activePreset: activeSinglePreset,
    pitchHz: effectiveSinglePitch,
    ratePct: effectiveSingleRate,
  } = resolveSingleVoiceParams(mix, presets)

  const applySingleVoiceConfig = (presetId, customPitch = null, customRate = null) => {
    const preset = presets.find((x) => x.id === presetId) || presets[0]
    if (!preset) return
    const pHz = customPitch !== null ? customPitch : preset.pitch_hz
    const rPct = customRate !== null ? customRate : preset.rate_pct
    const nextSegs = (project.segments || []).map((s) => ({
      ...s,
      gender: preset.gender,
      voice_preset: preset.id,
      voice_name: preset.voice_name,
      pitch_hz: pHz,
      rate_pct: rPct,
    }))
    onChangeProject({
      ...project,
      audio_mix: {
        ...mix,
        dub_mode: 'single',
        single_preset: preset.id,
        single_pitch_hz: pHz,
        single_rate_pct: rPct,
      },
      segments: nextSegs,
    })
  }

  const handleApplySingleToAll = () => {
    applySingleVoiceConfig(singlePresetId, effectiveSinglePitch, effectiveSingleRate)
  }

  const handleDetectSpeakers = async () => {
    setDetecting(true)
    try {
      await onAutoDetectSpeakers(mix.pitch_threshold_hz || 165)
    } finally {
      setDetecting(false)
    }
  }

  const addBlurBox = (presetType = 'custom') => {
    const id = Math.random().toString(36).slice(2, 10)
    let newBox = {
      id,
      name: `Vùng che ${boxes.length + 1}`,
      enabled: true,
      mode: 'boxblur',
      x: 0.1,
      y: 0.4,
      w: 0.5,
      h: 0.12,
      strength: 22,
      color: '#000000',
      opacity: 0.75,
    }
    if (presetType === 'bottom_sub') {
      newBox = {
        ...newBox,
        name: 'Che phụ đề đáy',
        x: 0.05,
        y: 0.76,
        w: 0.9,
        h: 0.12,
      }
    } else if (presetType === 'top_logo') {
      newBox = {
        ...newBox,
        name: 'Che logo góc trên',
        x: 0.04,
        y: 0.04,
        w: 0.28,
        h: 0.08,
      }
    }
    onChangeProject({ ...project, blur_boxes: [...boxes, newBox] })
    onSelectBox(id)
  }

  const updateBox = (id, patch) => {
    onChangeProject({
      ...project,
      blur_boxes: boxes.map((b) => (b.id === id ? { ...b, ...patch } : b)),
    })
  }

  const removeBox = (id) => {
    onChangeProject({
      ...project,
      blur_boxes: boxes.filter((b) => b.id !== id),
    })
  }

  const targetLang = project.target_language || 'vi'
  const langFilteredPresets = presets.filter((p) => (p.language || 'vi') === targetLang)
  const displayPresets = langFilteredPresets.length ? langFilteredPresets : presets
  const malePresets = displayPresets.filter((p) => p.gender === 'male')
  const femalePresets = displayPresets.filter((p) => p.gender === 'female')

  return (
    <aside
      className={`studio-glass flex flex-col overflow-hidden rounded-2xl ${
        mobileFullWidth ? 'h-full w-full flex-1' : 'w-72 xl:w-[336px] shrink-0'
      }`}
    >
      <audio ref={previewAudioRef} className="hidden" />

      {/* Tabs */}
      <div className="grid grid-cols-3 gap-1 border-b border-white/10 bg-slate-950/70 p-1.5 text-xs font-bold">
        <button
          type="button"
          onClick={() => setActiveTab('audio')}
          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 transition ${
            activeTab === 'audio'
              ? 'bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-md shadow-indigo-600/25'
              : 'text-slate-400 hover:bg-white/5 hover:text-slate-50'
          }`}
        >
          <Sliders className="h-3.5 w-3.5" />
          <span>Âm & Giọng</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('blur')}
          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 transition ${
            activeTab === 'blur'
              ? 'bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-md shadow-indigo-600/25'
              : 'text-slate-400 hover:bg-white/5 hover:text-slate-50'
          }`}
        >
          <Square className="h-3.5 w-3.5" />
          <span>Che mờ ({boxes.filter((b) => b.enabled).length})</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('sub')}
          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 transition ${
            activeTab === 'sub'
              ? 'bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-md shadow-indigo-600/25'
              : 'text-slate-400 hover:bg-white/5 hover:text-slate-50'
          }`}
        >
          <Type className="h-3.5 w-3.5" />
          <span>Phụ đề</span>
        </button>
      </div>

      <div ref={tabBodyRef} className="flex-1 overflow-y-auto p-3.5 space-y-3.5 text-[13px]">
        {/* TAB 1: AUDIO & VOICE */}
        {activeTab === 'audio' && (
          <>
            <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 space-y-3">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-200">Trộn âm thanh (Mix)</span>
                <span className="text-[10px] text-indigo-400">Live & Render</span>
              </div>

              <div>
                <div className="mb-1 flex justify-between text-[11px]">
                  <span className="text-slate-400">Âm lượng Video gốc</span>
                  <span className="font-mono font-semibold text-slate-200">
                    {Math.round((mix.original_volume ?? 0.22) * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={mix.original_volume ?? 0.22}
                  onChange={(e) => updateMix({ original_volume: parseFloat(e.target.value) })}
                  className="w-full"
                />
              </div>

              <div>
                <div className="mb-1 flex justify-between text-[11px]">
                  <span className="text-slate-400">Âm lượng Lồng tiếng</span>
                  <span className="font-mono font-semibold text-emerald-300">
                    {Math.round((mix.dub_volume ?? 1.05) * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={2.0}
                  step={0.01}
                  value={mix.dub_volume ?? 1.05}
                  onChange={(e) => updateMix({ dub_volume: parseFloat(e.target.value) })}
                  className="w-full"
                />
              </div>

              <div className="border-t border-slate-800/80 pt-2.5 space-y-2">
                <label className="flex cursor-pointer items-center justify-between">
                  <span className="font-medium text-slate-200">Auto-Ducking (tự hạ nền khi đọc)</span>
                  <input
                    type="checkbox"
                    checked={Boolean(mix.auto_ducking)}
                    onChange={(e) => updateMix({ auto_ducking: e.target.checked })}
                    className="h-4 w-4 accent-indigo-500"
                  />
                </label>

                {mix.auto_ducking && (
                  <div>
                    <div className="mb-1 flex justify-between text-[11px]">
                      <span className="text-slate-400">Mức hạ tiếng gốc</span>
                      <span className="font-mono text-amber-300">
                        {Math.round((mix.ducking_level ?? 0.25) * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.05}
                      max={0.8}
                      step={0.01}
                      value={mix.ducking_level ?? 0.25}
                      onChange={(e) => updateMix({ ducking_level: parseFloat(e.target.value) })}
                      className="w-full"
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Dub Mode */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 space-y-3">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-200">Chế độ giọng lồng tiếng</span>
              </div>

              {/* 1-Click Full Nam / Full Nữ */}
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    applySingleVoiceConfig(
                      mix.default_male_preset || 'male_natural',
                      null,
                      null
                    )
                  }
                  className={`rounded-lg border px-2 py-1.5 text-[11px] font-bold transition ${
                    mix.dub_mode === 'single' && activeSinglePreset?.gender === 'male'
                      ? 'border-sky-400 bg-sky-500/25 text-sky-200 shadow'
                      : 'border-sky-500/35 bg-sky-950/30 text-sky-300 hover:bg-sky-900/40'
                  }`}
                  title="Chuyển toàn bộ các câu sang 1 giọng Nam xuyên suốt"
                >
                  Full Nam (Toàn bộ)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    applySingleVoiceConfig(
                      mix.default_female_preset || 'female_natural',
                      null,
                      null
                    )
                  }
                  className={`rounded-lg border px-2 py-1.5 text-[11px] font-bold transition ${
                    mix.dub_mode === 'single' && activeSinglePreset?.gender === 'female'
                      ? 'border-pink-400 bg-pink-500/25 text-pink-200 shadow'
                      : 'border-pink-500/35 bg-pink-950/30 text-pink-300 hover:bg-pink-900/40'
                  }`}
                  title="Chuyển toàn bộ các câu sang 1 giọng Nữ xuyên suốt"
                >
                  Full Nữ (Toàn bộ)
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => applySingleVoiceConfig(singlePresetId, effectiveSinglePitch, effectiveSingleRate)}
                  className={`rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition ${
                    mix.dub_mode === 'single'
                      ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                      : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-50'
                  }`}
                >
                  Cùng 1 giọng (Full)
                </button>
                <button
                  type="button"
                  onClick={() => updateMix({ dub_mode: 'multi_speaker' })}
                  className={`rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition ${
                    mix.dub_mode === 'multi_speaker'
                      ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                      : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-50'
                  }`}
                >
                  Phân vai Nam / Nữ
                </button>
              </div>

              {mix.dub_mode === 'single' ? (
                <div className="space-y-2.5 pt-1">
                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">
                      Chọn sắc thái giọng xuyên suốt (áp dụng cho cả video)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={singlePresetId}
                        onChange={(e) => applySingleVoiceConfig(e.target.value, null, null)}
                        className="h-8 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
                      >
                        {displayPresets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          handlePreviewPreset(
                            singlePresetId,
                            effectiveSinglePitch,
                            effectiveSingleRate,
                            'single'
                          )
                        }
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-indigo-300 hover:bg-slate-700"
                        title="Nghe thử mẫu giọng"
                      >
                        {previewLoadingKey === 'single' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1 flex justify-between text-[11px]">
                      <span className="text-slate-400">Cao độ (Pitch)</span>
                      <span className="font-mono text-slate-200">
                        {effectiveSinglePitch >= 0 ? `+${effectiveSinglePitch}` : effectiveSinglePitch} Hz
                      </span>
                    </div>
                    <input
                      type="range"
                      min={-15}
                      max={15}
                      step={1}
                      value={effectiveSinglePitch}
                      onChange={(e) =>
                        applySingleVoiceConfig(
                          singlePresetId,
                          parseInt(e.target.value, 10),
                          effectiveSingleRate
                        )
                      }
                      className="w-full"
                    />
                  </div>

                  <div>
                    <div className="mb-1 flex justify-between text-[11px]">
                      <span className="text-slate-400">Tốc độ đọc (Rate)</span>
                      <span className="font-mono text-slate-200">
                        {effectiveSingleRate >= 0 ? `+${effectiveSingleRate}` : effectiveSingleRate}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={-25}
                      max={35}
                      step={1}
                      value={effectiveSingleRate}
                      onChange={(e) =>
                        applySingleVoiceConfig(
                          singlePresetId,
                          effectiveSinglePitch,
                          parseInt(e.target.value, 10)
                        )
                      }
                      className="w-full"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleApplySingleToAll}
                    className="w-full rounded-lg bg-indigo-600/90 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                  >
                    Đồng bộ lại cho tất cả câu
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5 pt-1">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-sky-300">
                      Giọng Nam mặc định
                    </label>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={mix.default_male_preset || 'male_natural'}
                        onChange={(e) => updateMix({ default_male_preset: e.target.value })}
                        className="h-8 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
                      >
                        {malePresets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          handlePreviewPreset(
                            mix.default_male_preset || 'male_natural',
                            null,
                            null,
                            'male_def'
                          )
                        }
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-sky-300 hover:bg-slate-700"
                        title="Nghe thử giọng Nam"
                      >
                        {previewLoadingKey === 'male_def' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-pink-300">
                      Giọng Nữ mặc định
                    </label>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={mix.default_female_preset || 'female_natural'}
                        onChange={(e) => updateMix({ default_female_preset: e.target.value })}
                        className="h-8 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
                      >
                        {femalePresets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          handlePreviewPreset(
                            mix.default_female_preset || 'female_natural',
                            null,
                            null,
                            'female_def'
                          )
                        }
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-pink-300 hover:bg-slate-700"
                        title="Nghe thử giọng Nữ"
                      >
                        {previewLoadingKey === 'female_def' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1 flex justify-between text-[11px]">
                      <span className="text-slate-400">Ngưỡng phân biệt F0 (Nam ≤)</span>
                      <span className="font-mono text-amber-300">
                        {mix.pitch_threshold_hz || 165} Hz
                      </span>
                    </div>
                    <input
                      type="range"
                      min={140}
                      max={200}
                      step={1}
                      value={mix.pitch_threshold_hz || 165}
                      onChange={(e) =>
                        updateMix({ pitch_threshold_hz: parseInt(e.target.value, 10) })
                      }
                      className="w-full"
                    />
                  </div>

                  <button
                    type="button"
                    disabled={detecting || !project.segments?.length}
                    onClick={handleDetectSpeakers}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600/90 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-45"
                  >
                    {detecting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>Tự động nhận diện Nam/Nữ từ giọng gốc</span>
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {/* TAB 2: BLUR BOXES */}
        {activeTab === 'blur' && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => addBlurBox('bottom_sub')}
                className="rounded-lg border border-indigo-500/40 bg-indigo-950/50 px-2 py-1.5 text-[11px] font-semibold text-indigo-200 hover:bg-indigo-900/60"
              >
                + Che phụ đề đáy
              </button>
              <button
                type="button"
                onClick={() => addBlurBox('top_logo')}
                className="rounded-lg border border-indigo-500/40 bg-indigo-950/50 px-2 py-1.5 text-[11px] font-semibold text-indigo-200 hover:bg-indigo-900/60"
              >
                + Che logo góc trên
              </button>
            </div>

            <button
              type="button"
              onClick={() => addBlurBox('custom')}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Thêm vùng che mờ tự do</span>
            </button>

            <button
              type="button"
              onClick={onOverlaySubtitleOnBlur}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-sky-600 to-indigo-600 py-2 text-xs font-bold text-white shadow hover:from-sky-500 hover:to-indigo-500"
              title="Bật làm mờ phụ đề gốc và đặt phụ đề tiếng Việt đè chính giữa lên vùng làm mờ"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Ghi đè phụ đề Việt lên vùng che gốc</span>
            </button>

            <div className="space-y-2">
              {boxes.map((box) => {
                const isSel = box.id === selectedBoxId
                return (
                  <div
                    key={box.id}
                    onClick={() => onSelectBox(box.id)}
                    className={`rounded-lg border p-2.5 space-y-2 transition ${
                      isSel
                        ? 'border-amber-500/70 bg-slate-950'
                        : 'border-slate-800 bg-slate-950/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <input
                        type="text"
                        value={box.name}
                        onChange={(e) => updateBox(box.id, { name: e.target.value })}
                        className="min-w-0 flex-1 bg-transparent text-xs font-semibold text-slate-100 focus:outline-none"
                      />
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            updateBox(box.id, { enabled: !box.enabled })
                          }}
                          className={`rounded p-1 ${
                            box.enabled ? 'text-emerald-400' : 'text-slate-500'
                          } hover:bg-slate-800`}
                          title={box.enabled ? 'Đang bật' : 'Đang tắt'}
                        >
                          {box.enabled ? (
                            <Eye className="h-3.5 w-3.5" />
                          ) : (
                            <EyeOff className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            removeBox(box.id)
                          }}
                          className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-400"
                          title="Xóa vùng này"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">Kiểu che</label>
                      <select
                        value={box.mode}
                        onChange={(e) => updateBox(box.id, { mode: e.target.value })}
                        className="h-8 w-full rounded border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
                      >
                        <option value="boxblur">Làm mờ Gaussian (BoxBlur)</option>
                        <option value="frosted_dark">Kính mờ tối (Frosted Dark)</option>
                        <option value="solid">Khối màu đặc</option>
                      </select>
                    </div>

                    {box.mode !== 'solid' && (
                      <div>
                        <div className="mb-1 flex justify-between text-[11px]">
                          <span className="text-slate-400">Độ mờ</span>
                          <span className="font-mono text-slate-200">{box.strength}</span>
                        </div>
                        <input
                          type="range"
                          min={5}
                          max={40}
                          step={1}
                          value={box.strength}
                          onChange={(e) =>
                            updateBox(box.id, { strength: parseInt(e.target.value, 10) })
                          }
                          className="w-full"
                        />
                      </div>
                    )}

                    {box.mode !== 'boxblur' && (
                      <div className="flex items-center gap-2">
                        {box.mode === 'solid' && (
                          <input
                            type="color"
                            value={box.color || '#000000'}
                            onChange={(e) => updateBox(box.id, { color: e.target.value })}
                            className="h-7 w-9 cursor-pointer rounded border border-slate-700 bg-transparent"
                          />
                        )}
                        <div className="flex-1">
                          <div className="mb-0.5 flex justify-between text-[10px] text-slate-400">
                            <span>Độ đục nền</span>
                            <span>{Math.round((box.opacity ?? 0.75) * 100)}%</span>
                          </div>
                          <input
                            type="range"
                            min={0.1}
                            max={1.0}
                            step={0.05}
                            value={box.opacity ?? 0.75}
                            onChange={(e) =>
                              updateBox(box.id, { opacity: parseFloat(e.target.value) })
                            }
                            className="w-full"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* TAB 3: SUBTITLE STYLE */}
        {activeTab === 'sub' && (
          <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 space-y-3">
            <label className="flex cursor-pointer items-center justify-between">
              <span className="font-bold text-slate-200">Đốt phụ đề tiếng Việt vào video</span>
              <input
                type="checkbox"
                checked={Boolean(sub.enabled)}
                onChange={(e) => updateSub({ enabled: e.target.checked })}
                className="h-4 w-4 accent-indigo-500"
              />
            </label>

            <div>
              <label className="mb-1 block text-[11px] text-slate-400">Font chữ tiếng Việt</label>
              <select
                value={sub.font_name || 'Be Vietnam Pro'}
                onChange={(e) => updateSub({ font_name: e.target.value })}
                className="h-8 w-full rounded border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100"
              >
                <option value="Be Vietnam Pro">Be Vietnam Pro</option>
                <option value="Montserrat">Montserrat</option>
                <option value="Arial">Arial</option>
                <option value="Segoe UI">Segoe UI</option>
              </select>
            </div>

            <div>
              <div className="mb-1 flex justify-between text-[11px]">
                <span className="text-slate-400">Cỡ chữ (theo độ phân giải gốc)</span>
                <span className="font-mono text-slate-200">{sub.font_size} px</span>
              </div>
              <input
                type="range"
                min={20}
                max={96}
                step={1}
                value={sub.font_size || 44}
                onChange={(e) => updateSub({ font_size: parseInt(e.target.value, 10) })}
                className="w-full"
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Màu chữ</label>
                <div className="flex items-center gap-2 rounded border border-slate-800 bg-slate-900 px-2 py-1">
                  <input
                    type="color"
                    value={sub.primary_color || '#FFFFFF'}
                    onChange={(e) => updateSub({ primary_color: e.target.value })}
                    className="h-6 w-7 cursor-pointer bg-transparent"
                  />
                  <span className="font-mono text-[11px] text-slate-300">
                    {sub.primary_color}
                  </span>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Màu viền</label>
                <div className="flex items-center gap-2 rounded border border-slate-800 bg-slate-900 px-2 py-1">
                  <input
                    type="color"
                    value={sub.outline_color || '#000000'}
                    onChange={(e) => updateSub({ outline_color: e.target.value })}
                    className="h-6 w-7 cursor-pointer bg-transparent"
                  />
                  <span className="font-mono text-[11px] text-slate-300">
                    {sub.outline_color}
                  </span>
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1 flex justify-between text-[11px]">
                <span className="text-slate-400">Độ dày viền</span>
                <span className="font-mono text-slate-200">{sub.outline_width} px</span>
              </div>
              <input
                type="range"
                min={0}
                max={10}
                step={1}
                value={sub.outline_width ?? 3}
                onChange={(e) => updateSub({ outline_width: parseInt(e.target.value, 10) })}
                className="w-full"
              />
            </div>

            <label className="flex cursor-pointer items-center justify-between pt-1">
              <span className="text-slate-300">Chữ in đậm (Bold)</span>
              <input
                type="checkbox"
                checked={Boolean(sub.bold)}
                onChange={(e) => updateSub({ bold: e.target.checked })}
                className="h-4 w-4 accent-indigo-500"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between">
              <span className="text-slate-300">Bật khung nền mờ sau chữ</span>
              <input
                type="checkbox"
                checked={Boolean(sub.bg_box)}
                onChange={(e) => updateSub({ bg_box: e.target.checked })}
                className="h-4 w-4 accent-indigo-500"
              />
            </label>

            {sub.bg_box && (
              <div>
                <div className="mb-1 flex justify-between text-[11px]">
                  <span className="text-slate-400">Độ đậm khung nền</span>
                  <span className="font-mono text-slate-200">
                    {Math.round((sub.bg_opacity ?? 0.55) * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0.1}
                  max={0.95}
                  step={0.05}
                  value={sub.bg_opacity ?? 0.55}
                  onChange={(e) => updateSub({ bg_opacity: parseFloat(e.target.value) })}
                  className="w-full"
                />
              </div>
            )}

            <div className="border-t border-slate-800/80 pt-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-200">Vị trí phụ đề</span>
                <button
                  type="button"
                  onClick={() =>
                    updateSub({
                      pos_x: 0.5,
                      pos_y: null,
                      align: 'center',
                      lock_to_blur: false,
                      margin_v: Math.max(40, Math.round((project.height || 1920) * 0.10)),
                    })
                  }
                  className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-300 hover:bg-slate-700"
                >
                  Đặt lại mặc định
                </button>
              </div>

              <button
                type="button"
                onClick={onOverlaySubtitleOnBlur}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-sky-600 to-indigo-600 py-1.5 text-[11px] font-bold text-white shadow hover:from-sky-500 hover:to-indigo-500"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Ghi đè lên phụ đề gốc (Làm mờ + Đè chữ)</span>
              </button>

              <label className="flex cursor-pointer items-center justify-between rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5">
                <span className="text-[11px] text-sky-200">Tự động bám đè theo vùng làm mờ</span>
                <input
                  type="checkbox"
                  checked={Boolean(sub.lock_to_blur)}
                  onChange={(e) => {
                    if (e.target.checked) {
                      onOverlaySubtitleOnBlur?.()
                    } else {
                      updateSub({ lock_to_blur: false })
                    }
                  }}
                  className="h-3.5 w-3.5 accent-sky-500"
                />
              </label>

              <p className="text-[10px] text-sky-300/90">
                Mẹo: Bạn có thể bấm và kéo trực tiếp dòng phụ đề ngay trên khung xem video!
              </p>

              {/* Căn nhanh Dọc: Trên / Giữa / Đáy */}
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { label: 'Trên', y: 0.14 },
                  { label: 'Giữa', y: 0.50 },
                  { label: 'Dưới đáy', y: 0.86 },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={() =>
                      updateSub(
                        buildManualSubtitlePositionPatch({
                          pos_y: opt.y,
                          margin_v: Math.max(
                            10,
                            Math.min(800, Math.round((1 - opt.y) * (project.height || 1920)))
                          ),
                        })
                      )
                    }
                    className="rounded border border-slate-700 bg-slate-900 py-1 text-[11px] font-medium text-slate-200 hover:border-indigo-500 hover:bg-indigo-600/20"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {/* Căn lề Ngang */}
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { label: 'Căn Trái', val: 'left', x: 0.08 },
                  { label: 'Căn Giữa', val: 'center', x: 0.50 },
                  { label: 'Căn Phải', val: 'right', x: 0.92 },
                ].map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    onClick={() =>
                      updateSub(buildManualSubtitlePositionPatch({ align: opt.val, pos_x: opt.x }))
                    }
                    className={`rounded border py-1 text-[11px] font-medium transition ${
                      (sub.align || 'center') === opt.val
                        ? 'border-indigo-500 bg-indigo-600/25 text-indigo-200'
                        : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {/* Vị trí dọc (Từ trên xuống %) */}
              {(() => {
                const ph = Math.max(16, project.height || 1920)
                const curY = sub.pos_y ?? Math.max(0.08, Math.min(0.95, 1.0 - (sub.margin_v || 140) / ph))
                const curX = sub.pos_x ?? 0.5
                return (
                  <>
                    <div>
                      <div className="mb-1 flex justify-between text-[11px]">
                        <span className="text-slate-400">Vị trí dọc (Từ trên xuống)</span>
                        <span className="font-mono text-sky-300">{Math.round(curY * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={5}
                        max={95}
                        step={1}
                        value={Math.round(curY * 100)}
                        onChange={(e) => {
                          const ny = parseInt(e.target.value, 10) / 100
                          updateSub(
                            buildManualSubtitlePositionPatch({
                              pos_y: Number(ny.toFixed(4)),
                              margin_v: Math.max(10, Math.min(800, Math.round((1 - ny) * ph))),
                            })
                          )
                        }}
                        className="w-full"
                      />
                    </div>

                    <div>
                      <div className="mb-1 flex justify-between text-[11px]">
                        <span className="text-slate-400">Vị trí ngang (Trái → Phải)</span>
                        <span className="font-mono text-sky-300">{Math.round(curX * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={5}
                        max={95}
                        step={1}
                        value={Math.round(curX * 100)}
                        onChange={(e) => {
                          const nx = parseInt(e.target.value, 10) / 100
                          updateSub(
                            buildManualSubtitlePositionPatch({ pos_x: Number(nx.toFixed(4)) })
                          )
                        }}
                        className="w-full"
                      />
                    </div>
                  </>
                )
              })()}
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}

export default React.memo(ControlPanel)
