import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Eye,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Sparkles,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { mediaUrls } from '../api/client'
import { createLiveAudioController } from '../utils/liveAudioGraph'
import { computeSubtitleOverlayLayout } from '../utils/subtitleLayout'
import { findActiveSegmentId } from '../utils/projectWorkflow'

function formatClock(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = Math.floor(s % 60)
  const ms = Math.floor((s - Math.floor(s)) * 10)
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}.${ms}`
}

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

function handleCursor(h) {
  switch (h) {
    case 'nw':
    case 'se':
      return 'nwse-resize'
    case 'ne':
    case 'sw':
      return 'nesw-resize'
    case 'n':
    case 's':
      return 'ns-resize'
    case 'e':
    case 'w':
      return 'ew-resize'
    default:
      return 'move'
  }
}

export default function VideoCanvas({
  project,
  mediaVersion,
  selectedBoxId,
  onSelectBox,
  onUpdateBlurBox,
  onUpdateSubtitleStyle,
  showSubtitleGuide,
  onUploadFile,
  playerApiRef,
  onActiveSegmentChange,
  canvasExpanded,
  onToggleCanvasExpand,
}) {
  const videoRef = useRef(null)
  const dubAudioRef = useRef(null)
  const outerBoxRef = useRef(null)
  const stageRef = useRef(null)

  const [previewMode, setPreviewMode] = useState('live') // 'live' | 'output'
  const [containerSize, setContainerSize] = useState({ width: 640, height: 360 })
  const [dragState, setDragState] = useState(null)
  const [subDragState, setSubDragState] = useState(null)
  const [dragOverUpload, setDragOverUpload] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)

  // Web Audio GainNode controller that cleanly tracks DOM element lifecycles
  const audioCtrlRef = useRef(null)
  if (!audioCtrlRef.current) {
    audioCtrlRef.current = createLiveAudioController()
  }

  useEffect(() => {
    const ctrl = audioCtrlRef.current
    return () => {
      ctrl?.dispose()
    }
  }, [])

  const hasDubPreview = Boolean(project?.dub_preview_file)
  const hasOutput = Boolean(project?.output_video_file)

  useEffect(() => {
    setCurrentTime(0)
    setIsPlaying(false)
    videoRef.current?.pause()
    dubAudioRef.current?.pause()
  }, [project?.id])

  useEffect(() => {
    if (!hasOutput && previewMode === 'output') {
      setPreviewMode('live')
    }
  }, [hasOutput, previewMode])

  useEffect(() => {
    setIsPlaying(false)
    videoRef.current?.pause()
    dubAudioRef.current?.pause()
  }, [previewMode])

  // Track outer container size so the inner stage fills maximum space with exact aspect ratio
  useEffect(() => {
    if (!outerBoxRef.current) return
    const obs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect
        if (width > 0 && height > 0) {
          setContainerSize({ width, height })
        }
      }
    })
    obs.observe(outerBoxRef.current)
    return () => obs.disconnect()
  }, [project?.id, previewMode, canvasExpanded])

  // 60fps local currentTime sync while playing so subtitles appear and vanish immediately
  useEffect(() => {
    if (!isPlaying) return
    let rafId = 0
    const tick = () => {
      const v = videoRef.current
      if (v && !v.paused) {
        setCurrentTime(v.currentTime)
      }
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [isPlaying])

  const stageSize = useMemo(() => {
    const pw = Math.max(16, project?.width || 1080)
    const ph = Math.max(16, project?.height || 1920)
    const availW = Math.max(120, containerSize.width - 8)
    const availH = Math.max(120, containerSize.height - 8)
    const scale = Math.min(availW / pw, availH / ph)
    return {
      width: Math.max(100, Math.floor(pw * scale)),
      height: Math.max(100, Math.floor(ph * scale)),
    }
  }, [containerSize.width, containerSize.height, project?.width, project?.height])

  const ensureAudioGraph = useCallback(() => {
    audioCtrlRef.current?.ensureConnected({
      videoEl: videoRef.current,
      dubAudioEl: dubAudioRef.current,
      previewMode,
    })
  }, [previewMode])

  // Active segment at exact currentTime
  const activeSegmentId = useMemo(
    () => findActiveSegmentId(project?.segments, currentTime),
    [project?.segments, currentTime]
  )

  const activeSegment = useMemo(() => {
    if (!activeSegmentId || !project?.segments?.length) return null
    return project.segments.find((s) => s.id === activeSegmentId) || null
  }, [project?.segments, activeSegmentId])

  useEffect(() => {
    onActiveSegmentChange?.(activeSegmentId)
  }, [activeSegmentId, onActiveSegmentChange])

  // Is dub currently speaking (for live auto-ducking)?
  const isDubSpeaking = useMemo(() => {
    if (!project?.segments?.length || !hasDubPreview) return false
    return project.segments.some((s) => {
      if (!s.tts_file) return false
      const speakEnd = Math.max(s.end, s.start + (s.tts_duration || 0))
      return currentTime >= s.start && currentTime <= speakEnd
    })
  }, [project?.segments, hasDubPreview, currentTime])

  // Reconnect Web Audio graph cleanly when media elements mount/unmount (e.g. dub_preview generated)
  useEffect(() => {
    if (!project) {
      audioCtrlRef.current?.ensureConnected({
        videoEl: null,
        dubAudioEl: null,
        previewMode: 'live',
      })
      return
    }
    if (isPlaying) {
      ensureAudioGraph()
    }
  }, [project, hasDubPreview, previewMode, isPlaying, ensureAudioGraph])

  // Apply live audio mix volumes + auto-ducking
  useEffect(() => {
    audioCtrlRef.current?.applyMix({
      mix: project?.audio_mix,
      isDubSpeaking,
      previewMode,
      videoEl: videoRef.current,
      dubAudioEl: dubAudioRef.current,
    })
  }, [project?.audio_mix, isDubSpeaking, previewMode, hasDubPreview, project?.id])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    ensureAudioGraph()
    audioCtrlRef.current?.applyMix({
      mix: project?.audio_mix,
      isDubSpeaking,
      previewMode,
      videoEl: v,
      dubAudioEl: dubAudioRef.current,
    })
    if (v.paused) {
      v.play().catch(() => {})
      if (previewMode === 'live' && hasDubPreview && dubAudioRef.current) {
        if (Math.abs(dubAudioRef.current.currentTime - v.currentTime) > 0.12) {
          dubAudioRef.current.currentTime = v.currentTime
        }
        dubAudioRef.current.play().catch(() => {})
      }
      setIsPlaying(true)
    } else {
      v.pause()
      dubAudioRef.current?.pause()
      setIsPlaying(false)
    }
  }, [ensureAudioGraph, hasDubPreview, isDubSpeaking, previewMode, project?.audio_mix])

  const seekAndPlay = useCallback(
    (startSec) => {
      const v = videoRef.current
      if (!v) return
      ensureAudioGraph()
      v.currentTime = startSec
      if (dubAudioRef.current) {
        dubAudioRef.current.currentTime = startSec
      }
      setCurrentTime(startSec)
      audioCtrlRef.current?.applyMix({
        mix: project?.audio_mix,
        isDubSpeaking,
        previewMode,
        videoEl: v,
        dubAudioEl: dubAudioRef.current,
      })
      v.play().catch(() => {})
      if (previewMode === 'live' && hasDubPreview && dubAudioRef.current) {
        dubAudioRef.current.play().catch(() => {})
      }
      setIsPlaying(true)
    },
    [ensureAudioGraph, hasDubPreview, isDubSpeaking, previewMode, project?.audio_mix]
  )

  useEffect(() => {
    if (!playerApiRef) return
    playerApiRef.current = { togglePlay, seekAndPlay }
    return () => {
      playerApiRef.current = null
    }
  }, [playerApiRef, togglePlay, seekAndPlay])

  const handleVideoPlay = () => {
    ensureAudioGraph()
    audioCtrlRef.current?.applyMix({
      mix: project?.audio_mix,
      isDubSpeaking,
      previewMode,
      videoEl: videoRef.current,
      dubAudioEl: dubAudioRef.current,
    })
    setIsPlaying(true)
    if (previewMode === 'live' && hasDubPreview && dubAudioRef.current && videoRef.current) {
      if (Math.abs(dubAudioRef.current.currentTime - videoRef.current.currentTime) > 0.15) {
        dubAudioRef.current.currentTime = videoRef.current.currentTime
      }
      dubAudioRef.current.play().catch(() => {})
    }
  }

  const handleVideoPause = () => {
    setIsPlaying(false)
    dubAudioRef.current?.pause()
  }

  const handleSeek = (val) => {
    const t = Number(val)
    if (videoRef.current) {
      videoRef.current.currentTime = t
    }
    if (dubAudioRef.current) {
      dubAudioRef.current.currentTime = t
    }
    setCurrentTime(t)
  }

  useEffect(() => {
    if (!dragState) return
    const onMove = (e) => {
      if (!stageRef.current) return
      const rect = stageRef.current.getBoundingClientRect()
      const dx = (e.clientX - dragState.startX) / rect.width
      const dy = (e.clientY - dragState.startY) / rect.height
      const { origBox, handle } = dragState

      let x = origBox.x
      let y = origBox.y
      let w = origBox.w
      let h = origBox.h

      if (handle === 'move') {
        x = Math.max(0, Math.min(1 - w, origBox.x + dx))
        y = Math.max(0, Math.min(1 - h, origBox.y + dy))
      } else {
        if (handle.includes('w')) {
          const newX = Math.max(0, Math.min(origBox.x + origBox.w - 0.04, origBox.x + dx))
          w = origBox.w + (origBox.x - newX)
          x = newX
        }
        if (handle.includes('e')) {
          w = Math.max(0.04, Math.min(1 - origBox.x, origBox.w + dx))
        }
        if (handle.includes('n')) {
          const newY = Math.max(0, Math.min(origBox.y + origBox.h - 0.03, origBox.y + dy))
          h = origBox.h + (origBox.y - newY)
          y = newY
        }
        if (handle.includes('s')) {
          h = Math.max(0.03, Math.min(1 - origBox.y, origBox.h + dy))
        }
      }

      onUpdateBlurBox(origBox.id, {
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        w: Number(w.toFixed(4)),
        h: Number(h.toFixed(4)),
      })
    }
    const onUp = () => setDragState(null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [dragState, onUpdateBlurBox])

  useEffect(() => {
    if (!subDragState || !onUpdateSubtitleStyle) return
    const onMove = (e) => {
      if (!stageRef.current) return
      const rect = stageRef.current.getBoundingClientRect()
      const dx = (e.clientX - subDragState.startX) / rect.width
      const dy = (e.clientY - subDragState.startY) / rect.height
      const nx = Math.max(0.05, Math.min(0.95, subDragState.origX + dx))
      const ny = Math.max(0.05, Math.min(0.95, subDragState.origY + dy))
      const ph = Math.max(16, project?.height || 1920)
      onUpdateSubtitleStyle({
        pos_x: Number(nx.toFixed(4)),
        pos_y: Number(ny.toFixed(4)),
        margin_v: Math.max(10, Math.min(800, Math.round((1 - ny) * ph))),
        lock_to_blur: false,
      })
    }
    const onUp = () => setSubDragState(null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [subDragState, onUpdateSubtitleStyle, project?.height])

  if (!project) {
    return (
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragOverUpload(true)
        }}
        onDragLeave={() => setDragOverUpload(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragOverUpload(false)
          const f = e.dataTransfer.files?.[0]
          if (f) onUploadFile(f)
        }}
        className={`flex flex-1 flex-col items-center justify-center rounded-xl border-2 border-dashed p-6 text-center transition ${
          dragOverUpload
            ? 'border-indigo-400 bg-indigo-950/30'
            : 'border-slate-800 bg-slate-900/40'
        }`}
      >
        <div className="mb-3 rounded-2xl bg-indigo-600/15 p-4 text-indigo-400">
          <Sparkles className="h-8 w-8" />
        </div>
        <h3 className="text-sm font-bold text-slate-100">Chào mừng đến với DouyinDub Studio Pro</h3>
        <p className="mt-1.5 max-w-sm text-xs text-slate-400">
          Dán link Douyin không logo ở thanh trên hoặc kéo thả trực tiếp file MP4 / MOV / MKV vào đây để bắt đầu.
        </p>
        <label className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500">
          <Upload className="h-4 w-4" />
          <span>Chọn video từ máy</span>
          <input
            type="file"
            accept="video/mp4,video/quicktime,video/x-matroska,.mp4,.mov,.mkv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) onUploadFile(f)
            }}
          />
        </label>
      </div>
    )
  }

  const videoSrc =
    previewMode === 'output' && hasOutput
      ? mediaUrls.outputVideo(project.id, false, mediaVersion)
      : mediaUrls.sourceVideo(project.id, mediaVersion)

  const scaleFactor = stageSize.height / Math.max(1, project.height || 1920)
  const subStyle = project.subtitle_style || {}
  const scaledFontPx = Math.max(11, Math.round((subStyle.font_size || 44) * scaleFactor))
  const scaledOutline = Math.max(1, Math.round((subStyle.outline_width || 3) * scaleFactor))

  const subLayout = computeSubtitleOverlayLayout(subStyle, project.height)
  const { posX, posY } = subLayout

  const activeText = (activeSegment?.vi_text || activeSegment?.source_text || '').trim()
  const displaySubText = activeText || (showSubtitleGuide ? 'Phụ đề mẫu (Kéo để đặt vị trí)' : '')

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-slate-800 bg-slate-900/70 p-2">
      {/* Top Info Bar */}
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono font-semibold text-indigo-300">
            {project.width}×{project.height} · {project.fps} FPS
          </span>
          {previewMode === 'live' && hasDubPreview && (
            <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
              <Volume2 className="h-3 w-3" /> Live Mix
              {project.audio_mix?.auto_ducking && isDubSpeaking ? ' (Đang Ducking)' : ''}
            </span>
          )}
          {previewMode === 'live' && !project.has_audio && (
            <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 text-amber-300">
              <VolumeX className="h-3 w-3" /> Video gốc không có tiếng
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {hasOutput && (
            <div className="flex overflow-hidden rounded-lg border border-slate-700 bg-slate-950 p-0.5">
              <button
                type="button"
                onClick={() => setPreviewMode('live')}
                className={`rounded px-2 py-0.5 text-[11px] font-semibold transition ${
                  previewMode === 'live'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Xem Live Mix
              </button>
              <button
                type="button"
                onClick={() => {
                  dubAudioRef.current?.pause()
                  setPreviewMode('output')
                }}
                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold transition ${
                  previewMode === 'output'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Eye className="h-3 w-3" /> Thành phẩm MP4
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={onToggleCanvasExpand}
            className="flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
            title={canvasExpanded ? 'Thu gọn khung video' : 'Phóng to khung xem video'}
          >
            {canvasExpanded ? (
              <Minimize2 className="h-3 w-3 text-indigo-400" />
            ) : (
              <Maximize2 className="h-3 w-3 text-indigo-400" />
            )}
            <span>{canvasExpanded ? 'Thu gọn' : 'Phóng to video'}</span>
          </button>
        </div>
      </div>

      {/* Video Stage fitted to exact pixel aspect ratio */}
      <div
        ref={outerBoxRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-lg bg-black/90"
      >
        <div
          ref={stageRef}
          className="relative overflow-hidden rounded shadow-2xl"
          style={{
            width: `${stageSize.width}px`,
            height: `${stageSize.height}px`,
          }}
        >
          <video
            ref={videoRef}
            src={videoSrc}
            playsInline
            onClick={togglePlay}
            onPlay={handleVideoPlay}
            onPause={handleVideoPause}
            onEnded={() => {
              setIsPlaying(false)
              dubAudioRef.current?.pause()
            }}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime
              setCurrentTime(t)
              if (
                previewMode === 'live' &&
                hasDubPreview &&
                dubAudioRef.current &&
                !e.currentTarget.paused
              ) {
                const drift = Math.abs(dubAudioRef.current.currentTime - t)
                if (drift > 0.25) {
                  dubAudioRef.current.currentTime = t
                }
              }
            }}
            className="h-full w-full cursor-pointer object-contain"
          />

          {hasDubPreview && (
            <audio
              ref={dubAudioRef}
              src={mediaUrls.dubPreview(project.id, mediaVersion)}
              preload="auto"
              className="hidden"
            />
          )}

          {/* Interactive Blur Boxes (Live Mode Only) */}
          {previewMode === 'live' &&
            (project.blur_boxes || []).map((box) => {
              if (!box.enabled) return null
              const isSel = box.id === selectedBoxId
              const resScale = Math.min(project.width || 1080, project.height || 1920) / 720
              const blurPx = Math.max(
                1.5,
                Number(((box.strength || 20) * 0.65 * resScale * scaleFactor).toFixed(1))
              )
              const boxStyle = {
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                width: `${box.w * 100}%`,
                height: `${box.h * 100}%`,
              }
              if (box.mode === 'boxblur') {
                boxStyle.backdropFilter = `blur(${blurPx}px)`
                boxStyle.WebkitBackdropFilter = `blur(${blurPx}px)`
              } else if (box.mode === 'frosted_dark') {
                boxStyle.backdropFilter = `blur(${blurPx}px)`
                boxStyle.WebkitBackdropFilter = `blur(${blurPx}px)`
                boxStyle.backgroundColor = `rgba(0, 0, 0, ${box.opacity ?? 0.55})`
              } else {
                boxStyle.backgroundColor = box.color || '#000000'
                boxStyle.opacity = box.opacity ?? 0.85
              }

              return (
                <div
                  key={box.id}
                  style={boxStyle}
                  onPointerDown={(e) => {
                    e.stopPropagation()
                    onSelectBox(box.id)
                    setDragState({
                      handle: 'move',
                      startX: e.clientX,
                      startY: e.clientY,
                      origBox: { ...box },
                    })
                  }}
                  className={`absolute z-10 select-none cursor-move transition-shadow ${
                    isSel
                      ? 'ring-2 ring-amber-400 shadow-lg'
                      : 'ring-1 ring-white/40 hover:ring-indigo-400'
                  }`}
                >
                  <span className="pointer-events-none absolute -top-5 left-0 whitespace-nowrap rounded bg-amber-500/90 px-1.5 py-0.5 text-[9px] font-bold text-slate-950">
                    {box.name}
                  </span>
                  {HANDLES.map((h) => {
                    const pos = {
                      nw: '-top-1.5 -left-1.5',
                      n: '-top-1.5 left-1/2 -translate-x-1/2',
                      ne: '-top-1.5 -right-1.5',
                      e: 'top-1/2 -right-1.5 -translate-y-1/2',
                      se: '-bottom-1.5 -right-1.5',
                      s: '-bottom-1.5 left-1/2 -translate-x-1/2',
                      sw: '-bottom-1.5 -left-1.5',
                      w: 'top-1/2 -left-1.5 -translate-y-1/2',
                    }[h]
                    return (
                      <div
                        key={h}
                        onPointerDown={(e) => {
                          e.stopPropagation()
                          onSelectBox(box.id)
                          setDragState({
                            handle: h,
                            startX: e.clientX,
                            startY: e.clientY,
                            origBox: { ...box },
                          })
                        }}
                        style={{ cursor: handleCursor(h) }}
                        className={`absolute h-2.5 w-2.5 rounded-full border border-slate-950 bg-amber-300 ${pos}`}
                      />
                    )
                  })}
                </div>
              )
            })}

          {/* Live Draggable Subtitle Overlay */}
          {previewMode === 'live' && subStyle.enabled && displaySubText && (
            <div
              onPointerDown={(e) => {
                if (!onUpdateSubtitleStyle) return
                e.stopPropagation()
                setSubDragState({
                  startX: e.clientX,
                  startY: e.clientY,
                  origX: posX,
                  origY: posY,
                })
              }}
              style={subLayout.style}
              title="Kéo trực tiếp để chỉnh vị trí phụ đề"
              className={`absolute z-20 cursor-move select-none rounded px-1.5 py-0.5 transition-shadow ${
                subDragState || showSubtitleGuide
                  ? 'ring-1 ring-dashed ring-sky-400/90 bg-sky-500/5'
                  : 'hover:ring-1 hover:ring-dashed hover:ring-sky-400/70'
              }`}
            >
              {(subDragState || showSubtitleGuide) && (
                <span className="pointer-events-none absolute -top-5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-sky-500/90 px-1.5 py-0.5 text-[9px] font-bold text-slate-950">
                  X: {Math.round(posX * 100)}% · Y: {Math.round(posY * 100)}%
                </span>
              )}
              <span
                style={{
                  display: 'inline-block',
                  fontFamily: `"${subStyle.font_name || 'Be Vietnam Pro'}", sans-serif`,
                  fontSize: `${scaledFontPx}px`,
                  fontWeight: subStyle.bold ? 700 : 500,
                  color: subStyle.primary_color || '#FFFFFF',
                  lineHeight: 1.28,
                  padding: subStyle.bg_box ? '3px 8px' : '0px',
                  borderRadius: subStyle.bg_box ? '6px' : '0px',
                  backgroundColor: subStyle.bg_box
                    ? `rgba(0,0,0,${subStyle.bg_opacity ?? 0.55})`
                    : 'transparent',
                  textShadow: `0 0 ${scaledOutline * 2}px ${subStyle.outline_color || '#000'}, 1px 1px 0 ${subStyle.outline_color || '#000'}, -1px -1px 0 ${subStyle.outline_color || '#000'}`,
                }}
              >
                {displaySubText}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Transport Scrubber */}
      <div className="mt-1.5 flex items-center gap-2.5">
        <button
          type="button"
          onClick={togglePlay}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-500"
          title="Phát / Tạm dừng (Space)"
        >
          {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </button>

        <span className="w-12 text-right font-mono text-[11px] text-slate-300">
          {formatClock(currentTime)}
        </span>

        <input
          type="range"
          min={0}
          max={Math.max(0.1, project.duration || 10)}
          step={0.02}
          value={Math.min(currentTime, project.duration || 10)}
          onChange={(e) => handleSeek(e.target.value)}
          className="h-1.5 flex-1 cursor-pointer accent-indigo-500"
        />

        <span className="w-12 font-mono text-[11px] text-slate-500">
          {formatClock(project.duration)}
        </span>
      </div>
    </div>
  )
}
