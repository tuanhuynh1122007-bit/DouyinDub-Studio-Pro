import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronsLeft,
  ChevronsRight,
  Eye,
  Maximize,
  Maximize2,
  Minimize,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Smartphone,
  Sparkles,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { api, mediaUrls } from '../api/client'
import { createLiveAudioController } from '../utils/liveAudioGraph'
import { computeSubtitleOverlayLayout } from '../utils/subtitleLayout'
import { findActiveSegmentId, mergeIntervals } from '../utils/projectWorkflow'

function formatClock(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = Math.floor(s % 60)
  const ms = Math.floor((s - Math.floor(s)) * 10)
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}.${ms}`
}

export function clampSeekTime(baseTime, deltaSec, duration) {
  const maxDur = Math.max(0.1, Number(duration) || 0.1)
  const next = (Number(baseTime) || 0) + (Number(deltaSec) || 0)
  return Math.max(0, Math.min(maxDur, Number(next.toFixed(3))))
}

function readDecodedVideoFrames(v) {
  if (!v) return null
  if (typeof v.getVideoPlaybackQuality === 'function') {
    const q = v.getVideoPlaybackQuality()
    if (q && typeof q.totalVideoFrames === 'number') return q.totalVideoFrames
  }
  if (typeof v.webkitDecodedFrameCount === 'number') {
    return v.webkitDecodedFrameCount
  }
  return null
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
  isVisible = true,
  onProjectUpdated,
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
  onFullscreenChange,
}) {
  const playerRootRef = useRef(null)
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
  const [playbackError, setPlaybackError] = useState('')
  const [compatSyncMsg, setCompatSyncMsg] = useState('')
  const [sourceNonce, setSourceNonce] = useState(1)
  const [videoResetKey, setVideoResetKey] = useState(0)
  const [useInProcessUrl, setUseInProcessUrl] = useState(false)
  const recoverAttemptRef = useRef(false)
  const frozenHealStepRef = useRef(0)
  const errorHealStepRef = useRef(0)
  const lastErrorCodeRef = useRef(0)
  const pendingAutoResumeRef = useRef(null)
  const compatBusyRef = useRef(false)
  // Trạng thái mới nhất cho việc chạy nền kéo dài hàng phút (chuyển mã H.264)
  const viewRef = useRef({})
  viewRef.current = { projectId: project?.id, previewMode, isVisible }

  // Fullscreen, Screen Rotation & Double-Tap ±10s Seek State
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [fullscreenOrientation, setFullscreenOrientation] = useState('sensor') // 'landscape' | 'portrait' | 'sensor'
  const [viewRotationDeg, setViewRotationDeg] = useState(0) // Explicit or fallback 0/90/180/270
  const [hudVisible, setHudVisible] = useState(true)
  const [seekFeedback, setSeekFeedback] = useState(null) // { side: 'left' | 'right', totalSec: number }

  const isFullscreenRef = useRef(false)
  const fallbackRotTimerRef = useRef(null)
  const hudTimerRef = useRef(null)
  const pointerDownRef = useRef(null)
  const tapStateRef = useRef({
    lastTapAt: 0,
    lastTapSide: null,
    singleTapTimer: null,
    lastSeekAt: 0,
    lastSeekSide: null,
    streakSec: 0,
    feedbackTimer: null,
  })

  // Web Audio GainNode controller that cleanly tracks DOM element lifecycles
  const audioCtrlRef = useRef(null)
  if (!audioCtrlRef.current) {
    audioCtrlRef.current = createLiveAudioController()
  }

  useEffect(() => {
    isFullscreenRef.current = isFullscreen
    onFullscreenChange?.(isFullscreen)
  }, [isFullscreen, onFullscreenChange])

  useEffect(() => {
    const ctrl = audioCtrlRef.current
    const tapState = tapStateRef.current
    return () => {
      ctrl?.dispose()
      if (tapState.singleTapTimer) clearTimeout(tapState.singleTapTimer)
      if (tapState.feedbackTimer) clearTimeout(tapState.feedbackTimer)
      if (hudTimerRef.current) clearTimeout(hudTimerRef.current)
      if (fallbackRotTimerRef.current) clearTimeout(fallbackRotTimerRef.current)
      if (isFullscreenRef.current) {
        api.setPlayerFullscreen?.({ fullscreen: false, orientation: 'unspecified' })
      }
    }
  }, [])

  const hasDubPreview = Boolean(project?.dub_preview_file)
  const hasOutput = Boolean(project?.output_video_file)

  useEffect(() => {
    setCurrentTime(0)
    setIsPlaying(false)
    setPlaybackError('')
    setCompatSyncMsg('')
    setUseInProcessUrl(false)
    recoverAttemptRef.current = false
    frozenHealStepRef.current = 0
    errorHealStepRef.current = 0
    lastErrorCodeRef.current = 0
    pendingAutoResumeRef.current = null
    compatBusyRef.current = false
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

  const wakeFullscreenHud = useCallback(() => {
    setHudVisible(true)
    if (hudTimerRef.current) {
      clearTimeout(hudTimerRef.current)
      hudTimerRef.current = null
    }
    if (isFullscreen && isPlaying) {
      hudTimerRef.current = setTimeout(() => {
        setHudVisible(false)
      }, 3200)
    }
  }, [isFullscreen, isPlaying])

  useEffect(() => {
    if (!isFullscreen || !isPlaying) {
      setHudVisible(true)
      if (hudTimerRef.current) {
        clearTimeout(hudTimerRef.current)
        hudTimerRef.current = null
      }
      return
    }
    wakeFullscreenHud()
  }, [isFullscreen, isPlaying, wakeFullscreenHud])

  const scheduleOrientationFallbackCheck = useCallback((targetOrient) => {
    if (fallbackRotTimerRef.current) {
      clearTimeout(fallbackRotTimerRef.current)
      fallbackRotTimerRef.current = null
    }
    if (targetOrient !== 'landscape') {
      setViewRotationDeg(0)
      return
    }
    // Wait 380ms for Android Activity physical rotation; if window is locked in portrait (e.g. split-screen), apply smooth 90deg CSS rotation
    fallbackRotTimerRef.current = setTimeout(() => {
      if (!isFullscreenRef.current) return
      if (typeof window !== 'undefined' && window.innerWidth < window.innerHeight) {
        setViewRotationDeg(90)
      } else {
        setViewRotationDeg(0)
      }
    }, 380)
  }, [])

  const exitFullscreen = useCallback((fromPopState = false) => {
    if (fallbackRotTimerRef.current) {
      clearTimeout(fallbackRotTimerRef.current)
      fallbackRotTimerRef.current = null
    }
    isFullscreenRef.current = false
    setIsFullscreen(false)
    setFullscreenOrientation('sensor')
    setViewRotationDeg(0)
    setHudVisible(true)
    api.setPlayerFullscreen?.({ fullscreen: false, orientation: 'unspecified' })
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {})
    }
    if (!fromPopState && window.history.state?.douyinVideoFullscreen) {
      try {
        window.history.back()
      } catch {
        // ignore
      }
    }
  }, [])

  const enterFullscreen = useCallback(
    (forcedOrientation = null) => {
      const isLandscapeVideo = (project?.width || 1080) > (project?.height || 1920)
      const targetOrient = forcedOrientation || (isLandscapeVideo ? 'landscape' : 'portrait')
      isFullscreenRef.current = true
      setIsFullscreen(true)
      setFullscreenOrientation(targetOrient)
      setViewRotationDeg(0)
      setHudVisible(true)

      if (api.isStandalone) {
        try {
          if (!window.history.state?.douyinVideoFullscreen) {
            window.history.pushState({ douyinVideoFullscreen: true }, '')
          }
        } catch {
          // ignore
        }
        api.setPlayerFullscreen?.({
          fullscreen: true,
          orientation: forcedOrientation || (isLandscapeVideo ? 'landscape' : 'sensor'),
        })
        scheduleOrientationFallbackCheck(targetOrient)
      } else {
        playerRootRef.current?.requestFullscreen?.().catch(() => {})
        api.setPlayerFullscreen?.({
          fullscreen: true,
          orientation: targetOrient,
        })
        if (forcedOrientation === 'landscape' && typeof window !== 'undefined' && window.innerWidth < window.innerHeight) {
          setViewRotationDeg(90)
        }
      }
    },
    [project?.height, project?.width, scheduleOrientationFallbackCheck]
  )

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      exitFullscreen(false)
    } else {
      enterFullscreen(null)
    }
  }, [enterFullscreen, exitFullscreen, isFullscreen])

  const handleRotateFullscreen = useCallback(() => {
    wakeFullscreenHud()
    if (!isFullscreen) {
      enterFullscreen('landscape')
      return
    }
    if (api.isStandalone) {
      const isCurrentlyHorizontal =
        fullscreenOrientation === 'landscape' ||
        (typeof window !== 'undefined' && window.innerWidth > window.innerHeight && viewRotationDeg === 0)
      const nextOrient = isCurrentlyHorizontal ? 'portrait' : 'landscape'
      setFullscreenOrientation(nextOrient)
      setViewRotationDeg(0)
      api.setPlayerFullscreen?.({ fullscreen: true, orientation: nextOrient })
      scheduleOrientationFallbackCheck(nextOrient)
    } else {
      const nextDeg = (viewRotationDeg + 90) % 360
      setViewRotationDeg(nextDeg)
      const nextOrient = nextDeg === 90 || nextDeg === 270 ? 'landscape' : 'portrait'
      setFullscreenOrientation(nextOrient)
      api.setPlayerFullscreen?.({ fullscreen: true, orientation: nextOrient })
    }
  }, [enterFullscreen, fullscreenOrientation, isFullscreen, scheduleOrientationFallbackCheck, viewRotationDeg, wakeFullscreenHud])

  // Sync browser native fullscreen Esc exit & Android hardware Back gesture
  useEffect(() => {
    const onFsChange = () => {
      if (!api.isStandalone && !document.fullscreenElement && isFullscreen) {
        setIsFullscreen(false)
        setViewRotationDeg(0)
        setHudVisible(true)
      }
    }
    const onPopState = () => {
      if (isFullscreen) {
        exitFullscreen(true)
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    window.addEventListener('popstate', onPopState)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      window.removeEventListener('popstate', onPopState)
    }
  }, [exitFullscreen, isFullscreen])

  // Track outer container size & post-rotation Android viewport settles cleanly
  useEffect(() => {
    if (!outerBoxRef.current) return
    const measureNow = () => {
      if (api.isStandalone && isFullscreenRef.current && window.innerWidth > window.innerHeight) {
        // Physical landscape succeeded -> clear any portrait fallback CSS rotation
        setViewRotationDeg((prev) => (prev === 90 ? 0 : prev))
        setFullscreenOrientation('landscape')
      }
      if (isFullscreenRef.current && typeof window !== 'undefined') {
        const vw = window.innerWidth
        const vh = window.innerHeight
        if (vw > 0 && vh > 0) {
          setContainerSize({ width: vw, height: vh })
          return
        }
      }
      if (!outerBoxRef.current) return
      const r = outerBoxRef.current.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        setContainerSize({ width: r.width, height: r.height })
      }
    }
    measureNow()
    const t1 = setTimeout(measureNow, 80)
    const t2 = setTimeout(measureNow, 220)
    const t3 = setTimeout(measureNow, 420)
    const obs = new ResizeObserver(() => measureNow())
    obs.observe(outerBoxRef.current)
    window.addEventListener('resize', measureNow)
    window.addEventListener('orientationchange', measureNow)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
      clearTimeout(t3)
      obs.disconnect()
      window.removeEventListener('resize', measureNow)
      window.removeEventListener('orientationchange', measureNow)
    }
  }, [project?.id, previewMode, canvasExpanded, isFullscreen, fullscreenOrientation, viewRotationDeg])

  // Adaptive playback clock: instant (0ms) update on subtitle boundary, ~10fps clock tick in-between (zero lag on 5,000+ lines)
  useEffect(() => {
    if (!isPlaying) return
    let rafId = 0
    let lastEmitMs = 0
    let lastSegId = findActiveSegmentId(project?.segments, videoRef.current?.currentTime || 0)
    const tick = (now) => {
      const v = videoRef.current
      if (v && !v.paused) {
        const t = v.currentTime
        const segId = findActiveSegmentId(project?.segments, t)
        if (segId !== lastSegId || now - lastEmitMs >= 110) {
          lastSegId = segId
          lastEmitMs = now
          setCurrentTime(t)
        }
      }
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [isPlaying, project?.segments])

  const stageSize = useMemo(() => {
    const pw = Math.max(16, project?.width || 1080)
    const ph = Math.max(16, project?.height || 1920)
    const pad = isFullscreen ? 0 : 8
    const availW = Math.max(60, containerSize.width - pad)
    const availH = Math.max(60, containerSize.height - pad)
    const quarterTurn = viewRotationDeg === 90 || viewRotationDeg === 270
    const scale = quarterTurn
      ? Math.min(availW / ph, availH / pw)
      : Math.min(availW / pw, availH / ph)
    return {
      width: Math.max(1, Math.floor(pw * scale)),
      height: Math.max(1, Math.floor(ph * scale)),
    }
  }, [containerSize.width, containerSize.height, isFullscreen, project?.width, project?.height, viewRotationDeg])

  const ensureAudioGraph = useCallback(() => {
    // Chỉ móc Web Audio khi thực sự có track lồng tiếng để nghe trộn (Live Mix / boost > 100%).
    // Trên Android APK, luôn giữ <video> chạy trên pipeline phần cứng gốc (dùng videoEl.volume cho Auto-Ducking)
    // để WebView AudioContext không bao giờ chiếm hay làm treo bộ giải mã hình ảnh.
    if (!hasDubPreview && previewMode === 'live') return
    audioCtrlRef.current?.ensureConnected({
      videoEl: api.isStandalone ? null : videoRef.current,
      dubAudioEl: dubAudioRef.current,
      previewMode,
    })
  }, [hasDubPreview, previewMode])

  const wakeVideoDecoder = useCallback(() => {
    const v = videoRef.current
    if (!v || !v.paused || compatBusyRef.current) return
    if (v.error || v.readyState === 0 || (v.readyState >= 1 && v.videoWidth === 0)) {
      pendingAutoResumeRef.current = null
      setSourceNonce((n) => n + 1)
      setVideoResetKey((k) => k + 1)
    } else if (v.readyState >= 1) {
      try {
        v.preload = 'auto'
      } catch {
        // ignore
      }
    }
  }, [])

  // Pause cleanly when switching to another mobile tab; wake hardware video surface on return
  useEffect(() => {
    if (!isVisible) {
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause()
      }
      dubAudioRef.current?.pause()
      setIsPlaying(false)
      return
    }
    wakeVideoDecoder()
  }, [isVisible, wakeVideoDecoder])

  const runCompatTranscode = useCallback(
    async (resumeAt = null, force = true) => {
      const pid = viewRef.current.projectId
      if (!pid || compatBusyRef.current || typeof api.ensurePlayableVideo !== 'function') return
      compatBusyRef.current = true
      const stillOpen = () => viewRef.current.projectId === pid
      videoRef.current?.pause()
      dubAudioRef.current?.pause()
      setIsPlaying(false)
      setPlaybackError('')
      setCompatSyncMsg('Đang chuyển định dạng video sang chuẩn H.264/AAC tương thích cho máy...')
      try {
        const res = await api.ensurePlayableVideo(pid, {
          force,
          onProgress: (pct, msg) => {
            if (stillOpen()) {
              setCompatSyncMsg(msg || `Đang đồng bộ chuẩn hình H.264/AAC (${pct}%)...`)
            }
          },
        })
        if (!stillOpen()) return
        if (typeof res?.playable === 'string') {
          onProjectUpdated?.((p) =>
            p?.id === pid ? { ...p, _native_paths: { ...(p._native_paths || {}), playable: res.playable } } : p
          )
        } else if (res?.project) {
          onProjectUpdated?.(res.project)
        }
        setCompatSyncMsg('')
        setPlaybackError('')
        setSourceNonce((n) => n + 1)
        if (typeof resumeAt === 'number' && Number.isFinite(resumeAt) && viewRef.current.previewMode === 'live') {
          pendingAutoResumeRef.current = resumeAt
        }
        setVideoResetKey((k) => k + 1)
      } catch (err) {
        if (stillOpen()) {
          setCompatSyncMsg('')
          setPlaybackError(
            `Không giải mã được định dạng video này (${err?.message || 'mã 4'}). Hãy thử chọn file MP4 chuẩn H.264.`
          )
        }
      } finally {
        if (stillOpen()) compatBusyRef.current = false
      }
    },
    [onProjectUpdated]
  )

  // Real-time Watchdog against "chỉ chạy mỗi chữ" (audio/clock & subtitles advancing while 0 video frames decode/render)
  useEffect(() => {
    if (!isPlaying || !project?.id || previewMode !== 'live') return
    const v = videoRef.current
    if (!v) return

    let cancelled = false
    let timer = 0
    let baseTime = 0
    let baseFrames = null
    let rVfcCount = 0
    let rVfcId = 0
    const hasRvfc = typeof v.requestVideoFrameCallback === 'function'
    const onFramePresented = () => {
      if (cancelled) return
      rVfcCount++
      if (rVfcCount >= 3) {
        frozenHealStepRef.current = 0
      }
      if (rVfcCount < 4 && hasRvfc) {
        try {
          rVfcId = v.requestVideoFrameCallback(onFramePresented)
        } catch {
          // ignore
        }
      }
    }
    const cancelFrameCallback = () => {
      if (!hasRvfc || !rVfcId || typeof v.cancelVideoFrameCallback !== 'function') return
      try {
        v.cancelVideoFrameCallback(rVfcId)
      } catch {
        // ignore
      }
    }

    const check = async () => {
      if (cancelled || compatBusyRef.current) return
      const curV = videoRef.current
      if (!curV || curV.paused || curV.ended || curV.seeking) return

      const curTime = curV.currentTime || 0
      const timeAdvanced = curTime - baseTime
      const curFrames = readDecodedVideoFrames(curV)
      const framesDelta =
        curFrames !== null && baseFrames !== null ? curFrames - baseFrames : null

      if ((framesDelta !== null && framesDelta >= 3) || rVfcCount >= 3) {
        frozenHealStepRef.current = 0
        return
      }

      const noVideoTrack = curV.readyState >= 1 && curV.videoWidth === 0
      const zeroFramesWhileClockRuns =
        timeAdvanced >= 0.25 &&
        (noVideoTrack ||
          (hasRvfc
            ? rVfcCount === 0 && (framesDelta === null || framesDelta <= 0)
            : framesDelta !== null && framesDelta <= 0))
      const stalledPipeline = timeAdvanced < 0.02 && curV.readyState < 3

      if (!zeroFramesWhileClockRuns && !stalledPipeline) return

      // Chỉ là đang chờ nạp dữ liệu (máy/ổ đĩa chậm): canh tiếp, không chuyển mã cả video
      if (!zeroFramesWhileClockRuns && frozenHealStepRef.current > 0) {
        timer = setTimeout(check, 850)
        return
      }

      const resumeAt = curTime > 0.05 ? curTime : baseTime

      // Tier 1 (<0.25s): Hard-remount <video> DOM node & fresh stream URL to recreate evicted MediaCodecVideoDecoder surface
      if (frozenHealStepRef.current === 0 && !noVideoTrack) {
        frozenHealStepRef.current = 1
        curV.pause()
        dubAudioRef.current?.pause()
        pendingAutoResumeRef.current = resumeAt
        setSourceNonce((n) => n + 1)
        setVideoResetKey((k) => k + 1)
        return
      }

      // Tier 2: Source video uses unsupported WebView codec (e.g. ByteVC1 hev1 / 10-bit HEVC / 4K profile) -> Hardware H.264 sync
      if (frozenHealStepRef.current <= 1 && typeof api.ensurePlayableVideo === 'function') {
        frozenHealStepRef.current = 2
        await runCompatTranscode(resumeAt)
      }
    }

    // Trình duyệt ngừng vẽ hình khi tab bị ẩn/thu nhỏ trong lúc tiếng vẫn chạy: đó không phải lỗi hình.
    // Mỗi lần ẩn/hiện thì đo lại từ đầu.
    const arm = () => {
      clearTimeout(timer)
      cancelFrameCallback()
      if (document.hidden) return
      baseTime = v.currentTime || 0
      baseFrames = readDecodedVideoFrames(v)
      rVfcCount = 0
      if (hasRvfc) {
        try {
          rVfcId = v.requestVideoFrameCallback(onFramePresented)
        } catch {
          // ignore
        }
      }
      timer = setTimeout(check, 850)
    }
    arm()
    document.addEventListener('visibilitychange', arm)

    return () => {
      cancelled = true
      clearTimeout(timer)
      cancelFrameCallback()
      document.removeEventListener('visibilitychange', arm)
    }
  }, [isPlaying, project?.id, videoResetKey, previewMode, hasDubPreview, runCompatTranscode])

  // Pre-index segments by ID once per edit (O(1) lookup instead of scanning 5,000+ items 15x/sec)
  const segmentById = useMemo(() => {
    const map = new Map()
    for (const s of project?.segments || []) {
      map.set(s.id, s)
    }
    return map
  }, [project?.segments])

  // Active segment at exact currentTime (O(log n) binary search + O(1) Map lookup)
  const activeSegmentId = useMemo(
    () => findActiveSegmentId(project?.segments, currentTime),
    [project?.segments, currentTime]
  )

  const activeSegment = useMemo(() => {
    if (!activeSegmentId) return null
    return segmentById.get(activeSegmentId) || null
  }, [segmentById, activeSegmentId])

  useEffect(() => {
    onActiveSegmentChange?.(activeSegmentId)
  }, [activeSegmentId, onActiveSegmentChange])

  // Pre-sort dub intervals once so auto-ducking check is fast O(log n) instead of scanning 5,000+ segments every frame
  const dubIntervals = useMemo(() => {
    if (!hasDubPreview || !project?.segments?.length) return []
    const out = []
    for (const s of project.segments) {
      if (s.tts_file) {
        out.push([s.start, Math.max(s.end, s.start + (s.tts_duration || 0))])
      }
    }
    return mergeIntervals(out)
  }, [project?.segments, hasDubPreview])

  const isDubSpeaking = useMemo(() => {
    if (!dubIntervals.length) return false
    let lo = 0
    let hi = dubIntervals.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const [st, en] = dubIntervals[mid]
      if (currentTime < st) hi = mid - 1
      else if (currentTime > en) lo = mid + 1
      else return true
    }
    return false
  }, [dubIntervals, currentTime])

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
    if (isPlaying && hasDubPreview) {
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

  const recoverAndPlayVideo = useCallback(
    (v, resumeTime = null) => {
      const targetTime =
        typeof resumeTime === 'number' && Number.isFinite(resumeTime)
          ? resumeTime
          : v.currentTime || 0
      try {
        v.load()
      } catch {
        setIsPlaying(false)
        setPlaybackError('Không tải lại được video. Hãy thử mở lại dự án.')
        return
      }
      const cleanup = () => {
        v.removeEventListener('loadeddata', onReady)
        v.removeEventListener('canplay', onReady)
        v.removeEventListener('error', onFail)
      }
      const onFail = () => {
        cleanup()
        const code = v.error?.code || 0
        setIsPlaying(false)
        setPlaybackError(`Không tải lại được video (mã ${code || 'decode'}). Hãy thử mở lại dự án.`)
      }
      const onReady = () => {
        cleanup()
        if (targetTime > 0.05) {
          try {
            v.currentTime = Math.min(targetTime, Math.max(0, (v.duration || targetTime) - 0.05))
          } catch {
            // ignore seek error before duration settles
          }
        }
        v.play()
          .then(() => {
            setPlaybackError('')
            setIsPlaying(true)
            if (previewMode === 'live' && hasDubPreview && dubAudioRef.current) {
              dubAudioRef.current.currentTime = v.currentTime
              dubAudioRef.current.play().catch(() => {})
            }
          })
          .catch(() => {
            setIsPlaying(false)
            setPlaybackError('Thiết bị không phát được video lúc này. Hãy đóng bớt app hoặc mở lại dự án.')
          })
      }
      v.addEventListener('loadeddata', onReady, { once: true })
      v.addEventListener('canplay', onReady, { once: true })
      v.addEventListener('error', onFail, { once: true })
    },
    [hasDubPreview, previewMode]
  )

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
      if (v.error || v.readyState === 0) {
        recoverAndPlayVideo(v, currentTime)
        return
      }
      v.play()
        .then(() => {
          setPlaybackError('')
          recoverAttemptRef.current = false
          setIsPlaying(true)
          if (previewMode === 'live' && hasDubPreview && dubAudioRef.current) {
            if (Math.abs(dubAudioRef.current.currentTime - v.currentTime) > 0.12) {
              dubAudioRef.current.currentTime = v.currentTime
            }
            dubAudioRef.current.play().catch(() => {})
          }
        })
        .catch(() => {
          if (!recoverAttemptRef.current) {
            recoverAttemptRef.current = true
            recoverAndPlayVideo(v, currentTime)
          } else {
            setIsPlaying(false)
            setPlaybackError('Không phát được video. Hãy bấm "Tải lại" hoặc mở lại dự án.')
          }
        })
    } else {
      v.pause()
      dubAudioRef.current?.pause()
      setIsPlaying(false)
    }
  }, [currentTime, ensureAudioGraph, hasDubPreview, isDubSpeaking, previewMode, project?.audio_mix, recoverAndPlayVideo])

  const seekByDelta = useCallback(
    (deltaSec, explicitSide = null) => {
      const v = videoRef.current
      if (!v && !project) return
      const liveTime = v ? v.currentTime : currentTime
      const maxDur = Math.max(0.1, v?.duration || project?.duration || 10)
      const nextT = clampSeekTime(liveTime, deltaSec, maxDur)

      if (v) {
        v.currentTime = nextT
      }
      if (dubAudioRef.current) {
        dubAudioRef.current.currentTime = nextT
      }
      setCurrentTime(nextT)

      const side = explicitSide || (deltaSec < 0 ? 'left' : 'right')
      const now = performance.now()
      const ts = tapStateRef.current
      if (now - ts.lastSeekAt <= 700 && ts.lastSeekSide === side) {
        ts.streakSec += Math.abs(deltaSec)
      } else {
        ts.streakSec = Math.abs(deltaSec)
      }
      ts.lastSeekAt = now
      ts.lastSeekSide = side

      setSeekFeedback({ side, totalSec: ts.streakSec })
      if (ts.feedbackTimer) clearTimeout(ts.feedbackTimer)
      ts.feedbackTimer = setTimeout(() => {
        setSeekFeedback(null)
        ts.streakSec = 0
      }, 720)
    },
    [currentTime, project]
  )

  // Keyboard shortcuts in Fullscreen (Esc to exit, Left/Right ±10s)
  useEffect(() => {
    if (!isFullscreen) return
    const onKeyDown = (e) => {
      const tag = (e.target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return
      if (e.key === 'Escape') {
        e.preventDefault()
        exitFullscreen(false)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        seekByDelta(-10, 'left')
        wakeFullscreenHud()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        seekByDelta(10, 'right')
        wakeFullscreenHud()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [exitFullscreen, isFullscreen, seekByDelta, wakeFullscreenHud])

  const seekAndPlay = useCallback(
    (startSec) => {
      const v = videoRef.current
      if (!v) return
      ensureAudioGraph()
      if (v.error || v.readyState === 0) {
        setCurrentTime(startSec)
        recoverAndPlayVideo(v, startSec)
        return
      }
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
      v.play()
        .then(() => {
          setPlaybackError('')
          setIsPlaying(true)
          if (previewMode === 'live' && hasDubPreview && dubAudioRef.current) {
            dubAudioRef.current.play().catch(() => {})
          }
        })
        .catch(() => {
          if (!recoverAttemptRef.current) {
            recoverAttemptRef.current = true
            recoverAndPlayVideo(v, startSec)
          } else {
            setIsPlaying(false)
            setPlaybackError('Không phát được đoạn video này. Hãy bấm "Tải lại".')
          }
        })
    },
    [ensureAudioGraph, hasDubPreview, isDubSpeaking, previewMode, project?.audio_mix, recoverAndPlayVideo]
  )

  useEffect(() => {
    if (!playerApiRef) return
    playerApiRef.current = { togglePlay, seekAndPlay, seekByDelta, toggleFullscreen, wakeVideoDecoder }
    return () => {
      playerApiRef.current = null
    }
  }, [playerApiRef, togglePlay, seekAndPlay, seekByDelta, toggleFullscreen, wakeVideoDecoder])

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
    wakeFullscreenHud()
  }

  const handleStagePointerDown = (e) => {
    if (e.button && e.button !== 0) return
    if (e.target?.closest?.('[data-no-stage-tap="true"]')) return
    pointerDownRef.current = {
      x: e.clientX,
      y: e.clientY,
      at: performance.now(),
    }
  }

  const handleStagePointerUp = (e) => {
    const down = pointerDownRef.current
    pointerDownRef.current = null
    if (!down) return
    if (e.target?.closest?.('[data-no-stage-tap="true"]')) return

    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y)
    const heldMs = performance.now() - down.at
    if (moved > 18 || heldMs > 420) return

    const boxEl = outerBoxRef.current
    if (!boxEl) return
    const rect = boxEl.getBoundingClientRect()
    const relX = (e.clientX - rect.left) / Math.max(1, rect.width)
    const side = relX < 0.5 ? 'left' : 'right'
    const delta = side === 'left' ? -10 : 10
    const now = performance.now()
    const ts = tapStateRef.current

    wakeFullscreenHud()

    // Rapid tap streak continuation (-10s -> -20s -> -30s / +10s -> +20s -> +30s)
    if (now - ts.lastSeekAt <= 650 && ts.lastSeekSide === side) {
      if (ts.singleTapTimer) {
        clearTimeout(ts.singleTapTimer)
        ts.singleTapTimer = null
      }
      seekByDelta(delta, side)
      return
    }

    // Double-tap on left half (-10s) or right half (+10s)
    if (now - ts.lastTapAt <= 300 && ts.lastTapSide === side) {
      if (ts.singleTapTimer) {
        clearTimeout(ts.singleTapTimer)
        ts.singleTapTimer = null
      }
      ts.lastTapAt = 0
      seekByDelta(delta, side)
      return
    }

    // First tap: wait briefly for possible 2nd tap before toggling Play/Pause
    ts.lastTapAt = now
    ts.lastTapSide = side
    if (ts.singleTapTimer) clearTimeout(ts.singleTapTimer)
    ts.singleTapTimer = setTimeout(() => {
      ts.singleTapTimer = null
      togglePlay()
    }, 170)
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
        className={`studio-glass flex flex-1 flex-col items-center justify-center rounded-2xl border-2 border-dashed p-6 text-center transition ${
          dragOverUpload
            ? 'border-indigo-400 bg-indigo-950/35'
            : 'border-white/10'
        }`}
      >
        <div className="mb-3.5 rounded-2xl bg-gradient-to-br from-indigo-500/20 to-violet-500/20 p-4 text-indigo-300 ring-1 ring-indigo-400/30">
          <Sparkles className="h-9 w-9" />
        </div>
        <h3 className="text-base font-extrabold text-slate-100">Chào mừng đến với DouyinDub Studio Pro</h3>
        <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-slate-400">
          Dán link Douyin không logo ở thanh trên hoặc chọn trực tiếp file MP4 / MOV / MKV từ máy tính hoặc điện thoại để bắt đầu.
        </p>
        {api.isStandalone ? (
          <button
            type="button"
            onClick={() => onUploadFile(null)}
            className="mt-5 inline-flex cursor-pointer items-center gap-2 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 px-5 py-2.5 text-[13px] font-bold text-white shadow-lg shadow-indigo-600/25 transition hover:from-indigo-500 hover:to-violet-500"
          >
            <Upload className="h-4 w-4" />
            <span>Chọn video từ thiết bị</span>
          </button>
        ) : (
          <label className="mt-5 inline-flex cursor-pointer items-center gap-2 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 px-5 py-2.5 text-[13px] font-bold text-white shadow-lg shadow-indigo-600/25 transition hover:from-indigo-500 hover:to-violet-500">
            <Upload className="h-4 w-4" />
            <span>Chọn video từ thiết bị</span>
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
        )}
      </div>
    )
  }

  const videoSrc =
    previewMode === 'output' && hasOutput
      ? useInProcessUrl && typeof mediaUrls.outputVideoInProcess === 'function'
        ? mediaUrls.outputVideoInProcess(project.id, mediaVersion)
        : mediaUrls.outputVideo(project.id, false, mediaVersion)
      : useInProcessUrl && typeof mediaUrls.sourceVideoInProcess === 'function'
      ? mediaUrls.sourceVideoInProcess(project.id, sourceNonce)
      : mediaUrls.sourceVideo(project.id, sourceNonce)

  const scaleFactor = stageSize.height / Math.max(1, project.height || 1920)
  const subStyle = project.subtitle_style || {}
  const scaledFontPx = Math.max(11, Math.round((subStyle.font_size || 44) * scaleFactor))
  const scaledOutline = Math.max(1, Math.round((subStyle.outline_width || 3) * scaleFactor))

  const subLayout = computeSubtitleOverlayLayout(subStyle, project.height)
  const { posX, posY } = subLayout

  const activeText = (activeSegment?.vi_text || activeSegment?.source_text || '').trim()
  const displaySubText = activeText || (!isFullscreen && showSubtitleGuide ? 'Phụ đề mẫu (Kéo để đặt vị trí)' : '')

  return (
    <div
      ref={playerRootRef}
      onMouseMove={isFullscreen ? wakeFullscreenHud : undefined}
      className={
        isFullscreen
          ? 'on-video fixed inset-0 z-[200] flex h-[100dvh] w-[100dvw] flex-col bg-black select-none'
          : 'studio-glass flex min-h-0 flex-1 flex-col rounded-2xl p-2 sm:p-3'
      }
    >
      {/* Top Info Bar */}
      <div
        data-no-stage-tap="true"
        className={
          isFullscreen
            ? `fs-safe-top absolute top-0 right-0 left-0 z-40 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-b from-black/85 via-black/45 to-transparent pb-6 text-xs transition-opacity duration-300 ${
                hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`
            : 'mb-1.5 sm:mb-2 flex flex-wrap items-center justify-between gap-1.5 text-xs'
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {isFullscreen && (
            <span className="max-w-[200px] truncate text-[13px] font-bold text-white sm:max-w-sm">
              {project.title}
            </span>
          )}
          <span className="rounded-lg border border-white/10 bg-slate-900/90 px-2.5 py-1 font-mono text-xs font-bold text-indigo-300">
            {project.width}×{project.height}
            <span className={isFullscreen ? '' : 'hidden sm:inline'}> · {project.fps} FPS</span>
          </span>
          {previewMode === 'live' && hasDubPreview && (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-1 font-semibold text-emerald-300">
              <Volume2 className="h-3.5 w-3.5" /> Live Mix
              {project.audio_mix?.auto_ducking && isDubSpeaking ? ' · Ducking' : ''}
            </span>
          )}
          {previewMode === 'live' && !project.has_audio && (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/15 px-2.5 py-1 font-semibold text-amber-300">
              <VolumeX className="h-3.5 w-3.5" /> Video gốc không tiếng
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {hasOutput && (
            <div className="flex overflow-hidden rounded-xl border border-white/10 bg-slate-950/90 p-0.5">
              <button
                type="button"
                onClick={() => setPreviewMode('live')}
                className={`rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                  previewMode === 'live'
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Live Mix
              </button>
              <button
                type="button"
                onClick={() => {
                  dubAudioRef.current?.pause()
                  setPreviewMode('output')
                }}
                className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                  previewMode === 'output'
                    ? 'bg-emerald-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Eye className="h-3.5 w-3.5" /> Thành phẩm
              </button>
            </div>
          )}

          {!isFullscreen && (
            <button
              type="button"
              onClick={onToggleCanvasExpand}
              className="hidden lg:flex items-center gap-1.5 rounded-xl border border-white/10 bg-slate-800/90 px-2.5 py-1 text-xs font-semibold text-slate-200 transition hover:bg-slate-700"
              title={canvasExpanded ? 'Thu gọn khung video' : 'Mở rộng khung chỉnh sửa'}
            >
              {canvasExpanded ? (
                <Minimize2 className="h-3.5 w-3.5 text-indigo-400" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5 text-indigo-400" />
              )}
              <span>{canvasExpanded ? 'Thu gọn' : 'Mở rộng'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleRotateFullscreen}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition ${
              isFullscreen
                ? 'border-indigo-400/40 bg-indigo-600/85 text-white shadow-lg backdrop-blur-md hover:bg-indigo-500'
                : 'border-white/15 bg-slate-800/90 text-slate-200 hover:border-indigo-400/50 hover:bg-slate-700'
            }`}
            title="Xoay ngang / dọc màn hình xem video"
          >
            <Smartphone
              className={`h-3.5 w-3.5 text-indigo-300 transition-transform duration-300 ${
                isFullscreen && fullscreenOrientation === 'landscape' ? 'rotate-90 text-white' : 'rotate-90'
              }`}
            />
            <span>
              {isFullscreen
                ? fullscreenOrientation === 'landscape'
                  ? 'Xoay dọc'
                  : 'Xoay ngang'
                : 'Xoay ngang'}
            </span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            className={`items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition ${
              isFullscreen
                ? 'inline-flex border-white/20 bg-slate-900/90 text-white hover:bg-slate-800'
                : 'hidden border-indigo-500/35 bg-indigo-600/20 text-indigo-200 hover:bg-indigo-600/35 sm:inline-flex'
            }`}
            title={isFullscreen ? 'Thoát toàn màn hình (Esc)' : 'Phóng to toàn màn hình'}
          >
            {isFullscreen ? (
              <>
                <Minimize className="h-3.5 w-3.5 text-rose-300" />
                <span>Thoát Full</span>
              </>
            ) : (
              <>
                <Maximize className="h-3.5 w-3.5 text-indigo-300" />
                <span>Full màn hình</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Video Stage fitted to exact pixel aspect ratio (Double-tap Left = -10s, Right = +10s) */}
      <div
        ref={outerBoxRef}
        onPointerDown={handleStagePointerDown}
        onPointerUp={handleStagePointerUp}
        className={`on-video relative flex flex-1 items-center justify-center overflow-hidden bg-black/95 ${
          isFullscreen
            ? 'min-h-0 w-full'
            : 'min-h-[120px] sm:min-h-[190px] [@media(max-height:520px)]:min-h-0 rounded-xl border border-white/[0.06]'
        }`}
      >
        <div
          ref={stageRef}
          className="relative overflow-hidden rounded shadow-2xl transition-transform duration-200"
          style={{
            width: `${stageSize.width}px`,
            height: `${stageSize.height}px`,
            transform: viewRotationDeg ? `rotate(${viewRotationDeg}deg)` : undefined,
          }}
        >
          <video
            key={`${project.id}_${videoResetKey}`}
            ref={videoRef}
            src={videoSrc || undefined}
            preload="metadata"
            playsInline
            webkit-playsinline="true"
            style={{ transform: 'translateZ(0)', WebkitTransform: 'translateZ(0)' }}
            onPlay={handleVideoPlay}
            onPause={handleVideoPause}
            onLoadedMetadata={(e) => {
              if (isVisible) {
                try {
                  e.currentTarget.preload = 'auto'
                } catch {
                  // ignore
                }
              }
            }}
            onLoadedData={(e) => {
              setPlaybackError('')
              recoverAttemptRef.current = false
              lastErrorCodeRef.current = 0
              const resumeAt = pendingAutoResumeRef.current
              if (resumeAt !== null) {
                pendingAutoResumeRef.current = null
                const v = e.currentTarget
                if (resumeAt > 0.05) {
                  try {
                    v.currentTime = Math.min(resumeAt, Math.max(0, (v.duration || resumeAt) - 0.05))
                  } catch {
                    // ignore seek before duration settles
                  }
                }
                if (!isVisible) return
                ensureAudioGraph()
                audioCtrlRef.current?.applyMix({
                  mix: project?.audio_mix,
                  isDubSpeaking,
                  previewMode,
                  videoEl: v,
                  dubAudioEl: dubAudioRef.current,
                })
                v.play()
                  .then(() => {
                    setIsPlaying(true)
                    if (previewMode === 'live' && hasDubPreview && dubAudioRef.current) {
                      dubAudioRef.current.currentTime = v.currentTime
                      dubAudioRef.current.play().catch(() => {})
                    }
                  })
                  .catch(() => {
                    setIsPlaying(false)
                  })
              }
            }}
            onError={() => {
              if (!videoSrc || compatBusyRef.current) return
              const v = videoRef.current
              const code = v?.error?.code || 0
              const wasPlaying = isPlaying
              const resumeAt = wasPlaying ? (v?.currentTime || currentTime || 0) : null
              lastErrorCodeRef.current = code
              setIsPlaying(false)
              dubAudioRef.current?.pause()

              // Bước 1 (<30ms): Nếu cổng loopback http://127.0.0.1 bị chặn bởi VPN / PNA / tường lửa (gây mã 4 hoặc mã 2),
              // tự chuyển sang luồng nội bộ cùng-origin https://localhost/_capacitor_file_/ ngay lập tức!
              if (
                api.isStandalone &&
                !useInProcessUrl &&
                typeof mediaUrls.sourceVideoInProcess === 'function'
              ) {
                errorHealStepRef.current = 1
                pendingAutoResumeRef.current = resumeAt
                setUseInProcessUrl(true)
                setSourceNonce((n) => n + 1)
                setVideoResetKey((k) => k + 1)
                return
              }

              // Bước 2: Lỗi mã 4 (MEDIA_ERR_SRC_NOT_SUPPORTED) hoặc mã 3 (MEDIA_ERR_DECODE) do container/codec
              // (HEVC 10-bit / ByteVC1 hev1 / MKV / MOV / âm thanh AC3-Opus-MP3) -> tự chuyển sang H.264/AAC phần cứng!
              if (
                previewMode === 'live' &&
                errorHealStepRef.current < 3 &&
                (code === 4 || code === 3 || code === 0) &&
                typeof api.ensurePlayableVideo === 'function'
              ) {
                // Lượt đầu để máy tự xét: video H.264 chuẩn chỉ cần nạp lại, đừng bắt chờ chuyển mã hàng phút.
                // Số lượt không tính lại khi video lên hình, nếu không file hỏng giữa chừng sẽ chuyển mã mãi.
                errorHealStepRef.current = Math.max(2, errorHealStepRef.current + 1)
                runCompatTranscode(resumeAt, errorHealStepRef.current === 3)
                return
              }

              if (v && !recoverAttemptRef.current) {
                recoverAttemptRef.current = true
                const t = v.currentTime || currentTime || 0
                const onRecovered = () => {
                  v.removeEventListener('loadeddata', onRecovered)
                  setPlaybackError('')
                  if (t > 0.05) {
                    try {
                      v.currentTime = Math.min(t, Math.max(0, (v.duration || t) - 0.05))
                    } catch {
                      // ignore seek before ready
                    }
                  }
                }
                v.addEventListener('loadeddata', onRecovered, { once: true })
                try {
                  v.load()
                } catch {
                  v.removeEventListener('loadeddata', onRecovered)
                  setPlaybackError(`Không nạp được video (mã ${code}). Hãy bấm "Tải lại".`)
                }
                return
              }
              setPlaybackError(`Không nạp được video (mã ${code || 'decode'}). Hãy bấm "Tải lại".`)
            }}
            onEnded={() => {
              setIsPlaying(false)
              dubAudioRef.current?.pause()
            }}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime
              // Khi đang phát, vòng rAF đã cập nhật mượt — chỉ cập nhật ở đây lúc tạm dừng/tua
              if (e.currentTarget.paused) {
                setCurrentTime(t)
              }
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
            className="block h-full w-full cursor-pointer bg-black object-contain"
          />

          {hasDubPreview && (
            <audio
              ref={dubAudioRef}
              crossOrigin="anonymous" // trên APK tiếng đến từ http://127.0.0.1 (khác origin): thiếu CORS thì Web Audio phát ra câm
              src={
                useInProcessUrl && typeof mediaUrls.dubPreviewInProcess === 'function'
                  ? mediaUrls.dubPreviewInProcess(project.id, mediaVersion)
                  : mediaUrls.dubPreview(project.id, mediaVersion)
              }
              preload="auto"
              className="hidden"
            />
          )}

          {/* Interactive Blur Boxes (Live Mode Only — clean borderless blur while watching Fullscreen) */}
          {previewMode === 'live' &&
            (project.blur_boxes || []).map((box) => {
              if (!box.enabled) return null
              const isSel = box.id === selectedBoxId
              const resScale = Math.min(project.width || 1080, project.height || 1920) / 720
              // Android WebView thực hiện readback phần mềm nếu blur() quá lớn trực tiếp trên <video>,
              // gây giật/đơ cảm ứng nặng. Giới hạn bán kính blur live nhẹ trên APK (file MP4 xuất ra vẫn mờ chuẩn gốc!).
              const rawBlurPx = Math.max(
                1.5,
                Number(((box.strength || 20) * 0.65 * resScale * scaleFactor).toFixed(1))
              )
              const blurPx = api.isStandalone ? Math.min(4, rawBlurPx) : rawBlurPx
              const boxStyle = {
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                width: `${box.w * 100}%`,
                height: `${box.h * 100}%`,
              }
              if (box.mode === 'boxblur') {
                if (api.isStandalone && isPlaying) {
                  boxStyle.backgroundColor = 'rgba(15, 23, 42, 0.72)'
                } else {
                  boxStyle.backdropFilter = `blur(${blurPx}px)`
                  boxStyle.WebkitBackdropFilter = `blur(${blurPx}px)`
                }
              } else if (box.mode === 'frosted_dark') {
                if (api.isStandalone && isPlaying) {
                  boxStyle.backgroundColor = `rgba(0, 0, 0, ${Math.min(0.85, (box.opacity ?? 0.55) + 0.18)})`
                } else {
                  boxStyle.backdropFilter = `blur(${blurPx}px)`
                  boxStyle.WebkitBackdropFilter = `blur(${blurPx}px)`
                  boxStyle.backgroundColor = `rgba(0, 0, 0, ${box.opacity ?? 0.55})`
                }
              } else {
                boxStyle.backgroundColor = box.color || '#000000'
                boxStyle.opacity = box.opacity ?? 0.85
              }

              if (isFullscreen) {
                return (
                  <div
                    key={box.id}
                    style={boxStyle}
                    className="pointer-events-none absolute z-10 select-none"
                  />
                )
              }

              return (
                <div
                  key={box.id}
                  data-no-stage-tap="true"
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
                  className={`absolute z-10 touch-none select-none cursor-move transition-shadow ${
                    isSel
                      ? 'ring-2 ring-amber-400 shadow-lg'
                      : 'ring-1 ring-white/40 hover:ring-indigo-400'
                  }`}
                >
                  <span className="pointer-events-none absolute -top-5 left-0 whitespace-nowrap rounded bg-amber-500/95 px-1.5 py-0.5 text-[10px] font-bold text-slate-950">
                    {box.name}
                  </span>
                  {HANDLES.map((h) => {
                    const pos = {
                      nw: '-top-2 -left-2 lg:-top-1.5 lg:-left-1.5',
                      n: '-top-2 left-1/2 -translate-x-1/2 lg:-top-1.5',
                      ne: '-top-2 -right-2 lg:-top-1.5 lg:-right-1.5',
                      e: 'top-1/2 -right-2 -translate-y-1/2 lg:-right-1.5',
                      se: '-bottom-2 -right-2 lg:-bottom-1.5 lg:-right-1.5',
                      s: '-bottom-2 left-1/2 -translate-x-1/2 lg:-bottom-1.5',
                      sw: '-bottom-2 -left-2 lg:-bottom-1.5 lg:-left-1.5',
                      w: 'top-1/2 -left-2 -translate-y-1/2 lg:-left-1.5',
                    }[h]
                    return (
                      <div
                        key={h}
                        data-no-stage-tap="true"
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
                        className={`absolute h-4 w-4 touch-none rounded-full border border-slate-950 bg-amber-300 shadow lg:h-3 lg:w-3 ${pos}`}
                      />
                    )
                  })}
                </div>
              )
            })}

          {/* Live Subtitle Overlay */}
          {previewMode === 'live' && subStyle.enabled && displaySubText && (
            <div
              data-no-stage-tap={isFullscreen ? undefined : 'true'}
              onPointerDown={(e) => {
                if (isFullscreen || !onUpdateSubtitleStyle) return
                e.stopPropagation()
                setSubDragState({
                  startX: e.clientX,
                  startY: e.clientY,
                  origX: posX,
                  origY: posY,
                })
              }}
              style={subLayout.style}
              title={isFullscreen ? undefined : 'Kéo trực tiếp để chỉnh vị trí phụ đề'}
              className={`absolute z-20 select-none rounded px-1.5 py-0.5 transition-shadow ${
                isFullscreen
                  ? 'pointer-events-none'
                  : `touch-none cursor-move ${
                      subDragState || showSubtitleGuide
                        ? 'ring-1 ring-dashed ring-sky-400/90 bg-sky-500/5'
                        : 'hover:ring-1 hover:ring-dashed hover:ring-sky-400/70'
                    }`
              }`}
            >
              {!isFullscreen && (subDragState || showSubtitleGuide) && (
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
                  textShadow: api.isStandalone
                    ? `1px 1px 0 ${subStyle.outline_color || '#000'}, -1px -1px 0 ${subStyle.outline_color || '#000'}`
                    : `0 0 ${scaledOutline * 2}px ${subStyle.outline_color || '#000'}, 1px 1px 0 ${subStyle.outline_color || '#000'}, -1px -1px 0 ${subStyle.outline_color || '#000'}`,
                }}
              >
                {displaySubText}
              </span>
            </div>
          )}
        </div>

        {/* Hardware H.264 Compatibility Sync Progress Banner */}
        {compatSyncMsg && (
          <div
            data-no-stage-tap="true"
            className="absolute inset-x-3 top-3 z-40 flex items-center gap-2.5 rounded-xl border border-indigo-400/50 bg-slate-950/92 px-3.5 py-2.5 text-xs font-semibold text-indigo-100 shadow-2xl"
          >
            <span className="h-2.5 w-2.5 shrink-0 animate-ping rounded-full bg-indigo-400" />
            <span className="min-w-0 leading-snug">{compatSyncMsg}</span>
          </div>
        )}

        {/* Playback Error Recovery Banner */}
        {playbackError && (
          <div
            data-no-stage-tap="true"
            className="absolute inset-x-3 bottom-3 z-40 flex items-center justify-between gap-2 rounded-xl border border-rose-500/50 bg-slate-950/92 px-3 py-2 text-xs text-rose-100 shadow-2xl backdrop-blur-md"
          >
            <span className="min-w-0 leading-snug">{playbackError}</span>
            <button
              type="button"
              onClick={() => {
                const prevCode = lastErrorCodeRef.current
                recoverAttemptRef.current = false
                frozenHealStepRef.current = 0
                errorHealStepRef.current = 0
                setPlaybackError('')
                if (
                  previewMode === 'live' &&
                  (prevCode === 4 || prevCode === 3) &&
                  typeof api.ensurePlayableVideo === 'function'
                ) {
                  runCompatTranscode(currentTime)
                  return
                }
                pendingAutoResumeRef.current = currentTime
                setSourceNonce((n) => n + 1)
                setVideoResetKey((k) => k + 1)
              }}
              className="shrink-0 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-indigo-500"
            >
              Tải lại
            </button>
          </div>
        )}

        {/* Double-Tap ±10s Seek Ripple Feedback Overlay */}
        {seekFeedback && (
          <div
            className={`pointer-events-none absolute top-1/2 z-30 flex -translate-y-1/2 flex-col items-center justify-center rounded-2xl border border-white/20 bg-black/70 px-5 py-3.5 text-white shadow-2xl backdrop-blur-md ${
              seekFeedback.side === 'left'
                ? 'left-4 sm:left-10'
                : 'right-4 sm:right-10'
            }`}
          >
            {seekFeedback.side === 'left' ? (
              <ChevronsLeft className="h-7 w-7 animate-pulse text-indigo-300" />
            ) : (
              <ChevronsRight className="h-7 w-7 animate-pulse text-indigo-300" />
            )}
            <span className="mt-1 font-mono text-xs font-extrabold tracking-wide text-white">
              {seekFeedback.side === 'left'
                ? `-${seekFeedback.totalSec} giây`
                : `+${seekFeedback.totalSec} giây`}
            </span>
          </div>
        )}
      </div>

      {/* Transport Scrubber + Quick ±10s & Fullscreen Controls */}
      <div
        data-no-stage-tap="true"
        className={
          isFullscreen
            ? `fs-safe-bottom absolute right-0 bottom-0 left-0 z-40 flex items-center gap-2 bg-gradient-to-t from-black/90 via-black/55 to-transparent pt-6 transition-opacity duration-300 sm:gap-3 ${
                hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`
            : 'mt-2 flex items-center gap-2 sm:mt-2.5 sm:gap-2.5'
        }
      >
        <button
          type="button"
          onClick={() => {
            seekByDelta(-10, 'left')
            wakeFullscreenHud()
          }}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-slate-900/90 text-slate-200 transition hover:border-indigo-400/40 hover:bg-slate-800 hover:text-white"
          title="Tua lùi 10 giây (Đúp bên trái màn hình)"
        >
          <RotateCcw className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => {
            togglePlay()
            wakeFullscreenHud()
          }}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white shadow-md shadow-indigo-600/25 transition hover:from-indigo-500 hover:to-violet-500"
          title="Phát / Tạm dừng (Space)"
        >
          {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </button>

        <button
          type="button"
          onClick={() => {
            seekByDelta(10, 'right')
            wakeFullscreenHud()
          }}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-slate-900/90 text-slate-200 transition hover:border-indigo-400/40 hover:bg-slate-800 hover:text-white"
          title="Tua tới 10 giây (Đúp bên phải màn hình)"
        >
          <RotateCw className="h-4 w-4" />
        </button>

        <span className="w-13 shrink-0 text-right font-mono text-[11px] font-semibold text-slate-200 sm:w-14 sm:text-xs">
          {formatClock(currentTime)}
        </span>

        <input
          type="range"
          min={0}
          max={Math.max(0.1, project.duration || 10)}
          step={0.02}
          value={Math.min(currentTime, project.duration || 10)}
          onChange={(e) => handleSeek(e.target.value)}
          className="h-2 min-w-[60px] flex-1 cursor-pointer accent-indigo-500"
        />

        <span className="w-13 shrink-0 font-mono text-[11px] text-slate-400 sm:w-14 sm:text-xs">
          {formatClock(project.duration)}
        </span>

        {isFullscreen && (
          <button
            type="button"
            onClick={handleRotateFullscreen}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-indigo-400/40 bg-indigo-600/80 text-white transition hover:bg-indigo-500"
            title="Xoay ngang / dọc màn hình"
          >
            <Smartphone
              className={`h-4 w-4 transition-transform duration-300 ${
                fullscreenOrientation === 'landscape' ? 'rotate-90' : ''
              }`}
            />
          </button>
        )}

        <button
          type="button"
          onClick={toggleFullscreen}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-slate-900/90 text-indigo-300 transition hover:border-indigo-400/50 hover:bg-slate-800 hover:text-white"
          title={isFullscreen ? 'Thu nhỏ màn hình' : 'Phóng to toàn màn hình & xoay xem video'}
        >
          {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
        </button>
      </div>
    </div>
  )
}
