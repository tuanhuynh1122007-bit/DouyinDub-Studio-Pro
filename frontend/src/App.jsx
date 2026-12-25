import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Film, ListMusic, PlaySquare, Sliders } from 'lucide-react'
import { api } from './api/client'
import { DEFAULT_PRESETS_BY_LANG, TRANSLATION_STYLE_PRESETS } from './constants/translationStyles'
import { describeTtsResult, isDesktopStudioViewport, shouldApplyJobResult } from './utils/projectWorkflow'
import TopBar from './components/TopBar'
import ProjectSidebar from './components/ProjectSidebar'
import VideoCanvas from './components/VideoCanvas'
import ControlPanel from './components/ControlPanel'
import SubtitleEditor from './components/SubtitleEditor'
import SettingsModal from './components/SettingsModal'
import { useEnter } from './utils/useEnter'

export default function App() {
  const [health, setHealth] = useState(null)
  const [presets, setPresets] = useState([])
  const [projects, setProjects] = useState([])
  const [project, setProject] = useState(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [canvasExpanded, setCanvasExpanded] = useState(false)
  const [playerFullscreen, setPlayerFullscreen] = useState(false)
  const [controlTab, setControlTab] = useState('audio')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [mobileTab, setMobileTab] = useState('player') // 'player' | 'subtitles' | 'controls' | 'projects'
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined'
      ? isDesktopStudioViewport(window.innerWidth, window.innerHeight, api.isStandalone)
      : true
  )
  const [sourceLang, setSourceLang] = useState('auto')
  const [extractMode, setExtractMode] = useState('hybrid_audio_ocr')
  const [selectedBoxId, setSelectedBoxId] = useState('')
  const [jobState, setJobState] = useState(null)
  const [toast, setToast] = useState(null) // { type: 'error'|'ok', text: string }
  const toastRef = useEnter(toast, { y: 16 })
  const mobilePaneRef = useEnter(mobileTab)
  const [saving, setSaving] = useState(false)
  const [polishing, setPolishing] = useState(false)
  const [showPronounBar, setShowPronounBar] = useState(false)
  const [mediaVersion, setMediaVersion] = useState(Date.now())

  const playerApiRef = useRef(null)
  const activeProjectIdRef = useRef(null)
  const [activeSegmentId, setActiveSegmentId] = useState(null)

  const isBusy = Boolean(
    jobState && (jobState.status === 'queued' || jobState.status === 'running')
  )

  useEffect(() => {
    activeProjectIdRef.current = project?.id || null
  }, [project?.id])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const updateLayoutMode = () => {
      // Never swap desktop/mobile branches while player is in fullscreen (prevents unmounting <video>)
      setIsDesktop((prev) => {
        if (playerFullscreen) return prev
        return isDesktopStudioViewport(window.innerWidth, window.innerHeight, api.isStandalone)
      })
    }
    updateLayoutMode()
    window.addEventListener('resize', updateLayoutMode)
    window.addEventListener('orientationchange', updateLayoutMode)
    return () => {
      window.removeEventListener('resize', updateLayoutMode)
      window.removeEventListener('orientationchange', updateLayoutMode)
    }
  }, [playerFullscreen])

  const notify = useCallback((text, type = 'ok') => {
    setToast({ text, type })
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev))
    }, 5000)
  }, [])

  const refreshMeta = useCallback(async () => {
    try {
      const [h, pr, list] = await Promise.all([
        api.health(),
        api.getTtsPresets(),
        api.listProjects(),
      ])
      setHealth(h)
      setPresets(pr)
      setProjects(list)
      if (!project && list.length > 0) {
        const full = await api.getProject(list[0].id)
        setProject(full)
        if (full.blur_boxes?.length) setSelectedBoxId(full.blur_boxes[0].id)
      }
    } catch (e) {
      notify(e.message, 'error')
    }
  }, [notify, project])

  useEffect(() => {
    refreshMeta()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // project.language chỉ đáng tin sau khi đã tách câu; dự án mới để Tự động
  useEffect(() => {
    setSourceLang(project?.segments?.length ? project.language || 'auto' : 'auto')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id])

  const refreshProjectList = async () => {
    const list = await api.listProjects()
    setProjects(list)
  }

  const handleSelectProject = useCallback(
    async (id) => {
      if (isBusy) return
      try {
        const full = await api.getProject(id)
        setProject(full)
        setActiveSegmentId(null)
        setMediaVersion(Date.now())
        setSelectedBoxId(full.blur_boxes?.[0]?.id || '')
        setMobileTab('player')
      } catch (e) {
        notify(e.message, 'error')
      }
    },
    [isBusy, notify]
  )

  const handleDeleteProject = useCallback(
    async (id) => {
      if (isBusy) return
      if (!window.confirm('Xóa dự án này khỏi ổ đĩa?')) return
      try {
        await api.deleteProject(id)
        await refreshProjectList()
        setProject((prev) => (prev?.id === id ? null : prev))
      } catch (e) {
        notify(e.message, 'error')
      }
    },
    [isBusy, notify]
  )

  const persistProject = useCallback(
    async (targetProj = project, silent = false) => {
      if (!targetProj) return null
      setSaving(true)
      try {
        const saved = await api.saveProject(targetProj.id, targetProj)
        setProject(saved)
        await refreshProjectList()
        if (!silent) notify('Đã lưu dự án.')
        return saved
      } catch (e) {
        notify(e.message, 'error')
        return null
      } finally {
        setSaving(false)
      }
    },
    [project, notify]
  )

  // Global keyboard shortcuts: Space = Play/Pause, Ctrl+S = Save
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        persistProject()
        return
      }
      if (e.code === 'Space') {
        const tag = (document.activeElement?.tagName || '').toLowerCase()
        if (['input', 'textarea', 'select', 'button'].includes(tag)) return
        e.preventDefault()
        playerApiRef.current?.togglePlay()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [persistProject])

  const runJobAndPoll = async (startFn, onDone, targetProjectId = null) => {
    try {
      const { job_id } = await startFn()
      const finalJob = await api.pollJob(job_id, (j) => setJobState(j))
      setJobState(null)
      if (!shouldApplyJobResult(activeProjectIdRef.current, targetProjectId)) {
        await refreshProjectList()
        return
      }
      await onDone(finalJob)
    } catch (e) {
      setJobState(null)
      notify(e.message, 'error')
    }
  }

  const handleImportUrl = async (urlOrText) => {
    await runJobAndPoll(
      () => api.importUrl(urlOrText),
      async (job) => {
        const p = job.result?.project
        if (p) {
          setProject(p)
          setMediaVersion(Date.now())
          setSelectedBoxId(p.blur_boxes?.[0]?.id || '')
        }
        await refreshProjectList()
        notify('Đã tải video không logo thành công!')
      }
    )
  }

  const handleUploadFile = async (file) => {
    try {
      if (!file && api.isStandalone) {
        const created = await api.pickAndUploadVideoNative((pct, stepMsg) => {
          setJobState({ status: 'running', progress: pct, step: stepMsg })
        })
        if (!created) return
        setProject(created)
        setMediaVersion(Date.now())
        setSelectedBoxId(created.blur_boxes?.[0]?.id || '')
        await refreshProjectList()
        notify('Đã nhập video gốc siêu tốc thành công!')
        return
      }
      if (!file) return
      setJobState({
        status: 'running',
        progress: 8,
        step: api.isStandalone ? 'Đang nạp video từ Bộ sưu tập...' : 'Đang tải video lên...',
      })
      const created = await api.uploadVideo(file, (pct, stepMsg) => {
        setJobState({ status: 'running', progress: pct, step: stepMsg })
      })
      setProject(created)
      setMediaVersion(Date.now())
      setSelectedBoxId(created.blur_boxes?.[0]?.id || '')
      await refreshProjectList()
      notify('Đã nhập video thành công!')
    } catch (e) {
      notify(e.message, 'error')
    } finally {
      setJobState(null)
    }
  }

  const handleTranscribe = async () => {
    if (!project) return
    const pid = project.id
    await persistProject(project, true)
    await runJobAndPoll(
      () => api.transcribe(pid, sourceLang, null, extractMode),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        await refreshProjectList()
        requestAnimationFrame(() => {
          playerApiRef.current?.wakeVideoDecoder?.()
        })
        if (job.result?.warning) notify(job.result.warning, 'error')
        else notify('Đã tách phụ đề/lời thoại & nhận diện giọng Nam/Nữ!')
      },
      pid
    )
  }

  const handleTranslate = async () => {
    if (!project) return
    const pid = project.id
    const tgtLang = project.target_language || 'vi'
    const langName =
      tgtLang === 'zh'
        ? 'tiếng Trung'
        : tgtLang === 'ja'
        ? 'tiếng Nhật'
        : tgtLang === 'en'
        ? 'tiếng Anh'
        : 'tiếng Việt'
    await persistProject(project, true)
    await runJobAndPoll(
      () =>
        api.translate(pid, {
          contextNote: project.translation_config?.context_note || '',
          translationConfig: project.translation_config || null,
          targetLanguage: tgtLang,
        }),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        await refreshProjectList()
        requestAnimationFrame(() => {
          playerApiRef.current?.wakeVideoDecoder?.()
        })
        const untranslated = job.result?.untranslated
        if (untranslated) notify(`Còn ${untranslated} câu chưa dịch được (giữ nguyên lời cũ). Bấm dịch lại sau ít phút.`, 'error')
        else notify(`Đã dịch xong sang ${langName} tự nhiên!`)
      },
      pid
    )
  }

  const handleChangeTargetLanguage = useCallback(
    (lang) => {
      const defaults = DEFAULT_PRESETS_BY_LANG[lang] || DEFAULT_PRESETS_BY_LANG.vi
      const malePreset = presets.find((p) => p.id === defaults.male)
      const femalePreset = presets.find((p) => p.id === defaults.female)
      if (lang !== 'vi') {
        setShowPronounBar(false)
      }
      setProject((prev) => {
        if (!prev) return prev
        const mix = prev.audio_mix || {}
        const singleGender =
          presets.find((p) => p.id === mix.single_preset)?.gender === 'female' ? 'female' : 'male'
        const nextSinglePreset = singleGender === 'female' ? femalePreset : malePreset
        const nextSegs = (prev.segments || []).map((s) => {
          const targetP = s.gender === 'male' ? malePreset : femalePreset
          if (!targetP) return s
          return {
            ...s,
            voice_preset: targetP.id,
            voice_name: targetP.voice_name,
            pitch_hz: targetP.pitch_hz,
            rate_pct: targetP.rate_pct,
          }
        })
        return {
          ...prev,
          target_language: lang,
          audio_mix: {
            ...mix,
            default_male_preset: defaults.male,
            default_female_preset: defaults.female,
            ...(mix.dub_mode === 'single' && nextSinglePreset
              ? {
                  single_preset: nextSinglePreset.id,
                  single_pitch_hz: nextSinglePreset.pitch_hz,
                  single_rate_pct: nextSinglePreset.rate_pct,
                }
              : {}),
          },
          segments: nextSegs,
        }
      })
    },
    [presets]
  )

  const handleSelectTranslationStyle = useCallback((styleId) => {
    if (styleId === 'custom') {
      setShowPronounBar(true)
    }
    const preset = TRANSLATION_STYLE_PRESETS.find((p) => p.id === styleId)
    setProject((prev) => {
      if (!prev) return prev
      const curCfg = prev.translation_config || {}
      return {
        ...prev,
        translation_config: preset
          ? {
              ...curCfg,
              style: preset.id,
              first_person: preset.first_person,
              first_plural: preset.first_plural,
              second_person: preset.second_person,
              second_plural: preset.second_plural,
              third_male: preset.third_male,
              third_female: preset.third_female,
              person_noun: preset.person_noun,
            }
          : {
              ...curCfg,
              style: 'custom',
            },
      }
    })
  }, [])

  const handleUpdateTranslationConfig = useCallback((patch) => {
    setProject((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        translation_config: { ...(prev.translation_config || {}), ...patch },
      }
    })
  }, [])

  const handlePolishSubtitles = async () => {
    if (!project) return
    setPolishing(true)
    try {
      const saved = await persistProject(project, true)
      const targetProj = saved || project
      const res = await api.polishSubtitles(targetProj.id, {
        translationConfig: targetProj.translation_config || null,
      })
      if (res?.project) {
        setProject(res.project)
        await refreshProjectList()
        const ep = res.effective_pronouns
        const summary = ep
          ? `${ep.first_person} · ${ep.second_person} · ${ep.third_male} · ${ep.person_noun}`
          : res.effective_style || ''
        notify(
          summary
            ? `Đã làm mượt lời thoại tự nhiên (${summary})!`
            : 'Đã làm mượt lời thoại tự nhiên!'
        )
      }
    } catch (e) {
      notify(e.message, 'error')
    } finally {
      setPolishing(false)
    }
  }

  const handleGenerateTts = async () => {
    if (!project) return
    const pid = project.id
    await persistProject(project, true)
    await runJobAndPoll(
      () => api.generateAllTts(pid),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        setMediaVersion(Date.now())
        await refreshProjectList()
        const tts = describeTtsResult(job.result?.project?.segments)
        notify(tts.message || 'Đã tạo toàn bộ giọng lồng tiếng & file nghe thử!', tts.ok ? 'ok' : 'error')
      },
      pid
    )
  }

  const handleRender = async () => {
    if (!project) return
    const pid = project.id
    await persistProject(project, true)
    await runJobAndPoll(
      () => api.renderProject(pid),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        setMediaVersion(Date.now())
        await refreshProjectList()
        if (job.result?.downloads_file) {
          notify(`Đã xuất MP4 và lưu vào Downloads: ${job.result.downloads_file}`)
        } else {
          notify('Đã xuất video MP4 thành phẩm sắc nét!')
        }
      },
      pid
    )
  }

  const handleRegenerateSegment = async (seg) => {
    if (!project) return
    try {
      const mergedProject = {
        ...project,
        segments: (project.segments || []).map((s) => (s.id === seg.id ? seg : s)),
      }
      const saved = await persistProject(mergedProject, true)
      if (!saved) return
      const updated = await api.regenerateSegmentTts(project.id, seg.id, seg)
      setProject(updated)
      setMediaVersion(Date.now())
      notify(`Đã tạo lại giọng câu #${seg.index}.`)
    } catch (e) {
      notify(e.message, 'error')
    }
  }

  const handleAutoDetectSpeakers = async (thresholdHz) => {
    if (!project) return
    try {
      await persistProject(project, true)
      const updated = await api.autoDetectSpeakers(project.id, thresholdHz, true)
      setProject(updated)
      notify(`Đã phân tích lại giọng Nam/Nữ (ngưỡng ${thresholdHz}Hz).`)
    } catch (e) {
      notify(e.message, 'error')
    }
  }

  const handleTranslateSegment = async (seg) => {
    if (!project) return
    const pid = project.id
    await persistProject(project, true)
    await runJobAndPoll(
      () =>
        api.translate(pid, {
          segmentIds: [seg.id],
          contextNote: seg.note || project.translation_config?.context_note || '',
          translationConfig: project.translation_config || null,
          targetLanguage: project.target_language || 'vi',
        }),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        await refreshProjectList()
        if (job.result?.untranslated) notify(`Chưa dịch được câu #${seg.index}. Thử lại sau ít phút.`, 'error')
        else notify(`Đã dịch lại câu #${seg.index}.`)
      },
      pid
    )
  }

  const handleUpdateBlurBox = useCallback((boxId, patch) => {
    setProject((prev) => {
      if (!prev) return prev
      const nextBoxes = (prev.blur_boxes || []).map((b) =>
        b.id === boxId ? { ...b, ...patch } : b
      )
      const edited = nextBoxes.find((b) => b.id === boxId)
      let nextSub = prev.subtitle_style
      if (
        prev.subtitle_style?.lock_to_blur &&
        edited &&
        edited.enabled &&
        edited.y >= 0.45 &&
        edited.w >= 0.30
      ) {
        const cx = Math.max(0.05, Math.min(0.95, edited.x + edited.w / 2))
        const cy = Math.max(0.05, Math.min(0.95, edited.y + edited.h / 2))
        const ph = Math.max(16, prev.height || 1920)
        nextSub = {
          ...prev.subtitle_style,
          pos_x: Number(cx.toFixed(4)),
          pos_y: Number(cy.toFixed(4)),
          margin_v: Math.max(10, Math.min(800, Math.round((1 - cy) * ph))),
        }
      }
      return {
        ...prev,
        blur_boxes: nextBoxes,
        subtitle_style: nextSub,
      }
    })
  }, [])

  const handleOverlaySubtitleOnBlur = useCallback(() => {
    setProject((prev) => {
      if (!prev) return prev
      const boxes = prev.blur_boxes || []
      let target = boxes.find((b) => b.y >= 0.45 && b.w >= 0.30)
      let nextBoxes = boxes
      if (!target) {
        target = {
          id: Math.random().toString(36).slice(2, 10),
          name: 'Che phụ đề đáy',
          enabled: true,
          mode: 'frosted_dark',
          x: 0.06,
          y: 0.78,
          w: 0.88,
          h: 0.14,
          strength: 24,
          color: '#000000',
          opacity: 0.55,
        }
        nextBoxes = [...boxes, target]
      } else {
        target = { ...target, enabled: true }
        nextBoxes = boxes.map((b) => (b.id === target.id ? target : b))
      }
      setSelectedBoxId(target.id)
      const cx = Math.max(0.05, Math.min(0.95, target.x + target.w / 2))
      const cy = Math.max(0.05, Math.min(0.95, target.y + target.h / 2))
      const ph = Math.max(16, prev.height || 1920)
      return {
        ...prev,
        blur_boxes: nextBoxes,
        subtitle_style: {
          ...(prev.subtitle_style || {}),
          enabled: true,
          lock_to_blur: true,
          align: 'center',
          pos_x: Number(cx.toFixed(4)),
          pos_y: Number(cy.toFixed(4)),
          margin_v: Math.max(10, Math.min(800, Math.round((1 - cy) * ph))),
        },
      }
    })
    notify('Đã bật làm mờ và đặt phụ đề Việt đè lên vùng phụ đề gốc!')
  }, [notify])

  const handleUpdateSubtitleStyle = useCallback((patch) => {
    setProject((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        subtitle_style: { ...(prev.subtitle_style || {}), ...patch },
      }
    })
  }, [])

  const handlePlaySegment = useCallback(
    (startSec) => {
      if (!isDesktop) {
        setMobileTab('player')
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            playerApiRef.current?.seekAndPlay(startSec)
          })
        })
        return
      }
      playerApiRef.current?.seekAndPlay(startSec)
    },
    [isDesktop]
  )

  const handleExportSrt = async () => {
    if (!project) return
    try {
      await persistProject(project, true)
      const txt = await api.exportSrtText(project.id)
      const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${project.title || project.id}.srt`
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      notify(e.message, 'error')
    }
  }

  const handleImportSrt = async (srtContent) => {
    if (!project) return
    try {
      const saved = await persistProject(project, true)
      if (!saved) return
      const updated = await api.importSrt(project.id, srtContent, true)
      setProject(updated)
      setMediaVersion(Date.now())
      notify('Đã nhập phụ đề từ file .SRT.')
    } catch (e) {
      notify(e.message, 'error')
    }
  }

  const handleActiveSegmentChange = useCallback(
    (segId) => {
      // Trên điện thoại khi đang xem video (không mở tab Phụ đề), không cần re-render toàn bộ App mỗi lần đổi câu
      if (!isDesktop && mobileTab !== 'subtitles') return
      setActiveSegmentId(segId)
    },
    [isDesktop, mobileTab]
  )

  return (
    <div className="flex h-[100dvh] w-screen flex-col overflow-hidden bg-app text-slate-100">
      {/* Subtle Ambient Top Radial Glow (Desktop only to save mobile GPU fill-rate) */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-0 hidden h-56 bg-[radial-gradient(ellipse_65%_50%_at_50%_-15%,rgba(99,102,241,0.22),transparent)] md:block" />

      <div className={playerFullscreen ? 'hidden' : 'contents'}>
        <TopBar
          project={project}
          health={health}
          jobState={jobState}
          mediaVersion={mediaVersion}
          sourceLang={sourceLang}
          setSourceLang={setSourceLang}
          extractMode={extractMode}
          setExtractMode={setExtractMode}
          onImportUrl={handleImportUrl}
          onUploadFile={handleUploadFile}
          onTranscribe={handleTranscribe}
          onTranslate={handleTranslate}
          onChangeTargetLanguage={handleChangeTargetLanguage}
          onChangeTranslationStyle={handleSelectTranslationStyle}
          onGenerateTts={handleGenerateTts}
          onRender={handleRender}
          onOpenFolder={() => project && api.openProjectFolder(project.id)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      </div>

      {toast && (
        <div
          ref={toastRef}
          role="status"
          className={`fixed bottom-20 right-4 z-50 max-w-md rounded-2xl border px-4 py-3 text-[13px] font-bold shadow-2xl backdrop-blur-xl lg:bottom-4 ${
            toast.type === 'error'
              ? 'border-rose-500/50 bg-rose-950/90 text-rose-100'
              : 'border-emerald-500/50 bg-emerald-950/90 text-emerald-100'
          }`}
        >
          {toast.text}
        </div>
      )}

      {isDesktop ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <ProjectSidebar
            projects={projects}
            activeProjectId={project?.id}
            collapsed={sidebarCollapsed}
            disabled={isBusy}
            onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
            onSelectProject={handleSelectProject}
            onDeleteProject={handleDeleteProject}
          />

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Center Canvas + Right Control Panel */}
            <div className="flex min-h-0 flex-1 gap-3 p-3">
              <VideoCanvas
                project={project}
                mediaVersion={mediaVersion}
                isVisible
                onProjectUpdated={setProject}
                selectedBoxId={selectedBoxId}
                onSelectBox={setSelectedBoxId}
                onUpdateBlurBox={handleUpdateBlurBox}
                onUpdateSubtitleStyle={handleUpdateSubtitleStyle}
                showSubtitleGuide={controlTab === 'sub'}
                onUploadFile={handleUploadFile}
                playerApiRef={playerApiRef}
                onActiveSegmentChange={handleActiveSegmentChange}
                canvasExpanded={canvasExpanded}
                onToggleCanvasExpand={() => setCanvasExpanded((v) => !v)}
                onFullscreenChange={setPlayerFullscreen}
              />

              <ControlPanel
                project={project}
                presets={presets}
                selectedBoxId={selectedBoxId}
                onSelectBox={setSelectedBoxId}
                onChangeProject={setProject}
                onAutoDetectSpeakers={handleAutoDetectSpeakers}
                onOverlaySubtitleOnBlur={handleOverlaySubtitleOnBlur}
                activeTab={controlTab}
                onTabChange={setControlTab}
              />
            </div>

            {/* Bottom Subtitle Table */}
            <SubtitleEditor
              project={project}
              presets={presets}
              activeSegmentId={activeSegmentId}
              mediaVersion={mediaVersion}
              saving={saving}
              polishing={polishing}
              showPronounBar={showPronounBar}
              setShowPronounBar={setShowPronounBar}
              hiddenCompact={canvasExpanded}
              onChangeSegments={(nextSegs) =>
                setProject((prev) => (prev ? { ...prev, segments: nextSegs } : prev))
              }
              onSelectTranslationStyle={handleSelectTranslationStyle}
              onUpdateTranslationConfig={handleUpdateTranslationConfig}
              onPolishSubtitles={handlePolishSubtitles}
              onTranslateAll={handleTranslate}
              onSaveProject={() => persistProject()}
              onPlaySegment={handlePlaySegment}
              onRegenerateSegment={handleRegenerateSegment}
              onTranslateSegment={handleTranslateSegment}
              onExportSrt={handleExportSrt}
              onImportSrt={handleImportSrt}
            />
          </div>
        </div>
      ) : (
        /* Mobile & Tablet Tabbed Studio View (< 1024px or Phone Landscape) */
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="landscape-compact-pad relative flex min-h-0 flex-1 flex-col overflow-hidden p-2 sm:p-2.5">
            {/* Keep VideoCanvas laid out in-viewport (never display:none!) so Android WebView NEVER destroys or suspends <video>'s hardware MediaCodec surface across tab switches */}
            <div
              className={
                mobileTab === 'player' || playerFullscreen
                  ? 'flex min-h-0 flex-1 flex-col'
                  : 'pointer-events-none invisible absolute inset-0 -z-10 flex flex-col opacity-0'
              }
            >
              <VideoCanvas
                project={project}
                mediaVersion={mediaVersion}
                isVisible={mobileTab === 'player' || playerFullscreen}
                onProjectUpdated={setProject}
                selectedBoxId={selectedBoxId}
                onSelectBox={setSelectedBoxId}
                onUpdateBlurBox={handleUpdateBlurBox}
                onUpdateSubtitleStyle={handleUpdateSubtitleStyle}
                showSubtitleGuide={controlTab === 'sub'}
                onUploadFile={handleUploadFile}
                playerApiRef={playerApiRef}
                onActiveSegmentChange={handleActiveSegmentChange}
                canvasExpanded={false}
                onToggleCanvasExpand={() => {}}
                onFullscreenChange={setPlayerFullscreen}
              />
            </div>

            {mobileTab === 'subtitles' && (
              <div ref={mobilePaneRef} className="flex min-h-0 flex-1 flex-col">
              <SubtitleEditor
                project={project}
                presets={presets}
                activeSegmentId={activeSegmentId}
                mediaVersion={mediaVersion}
                saving={saving}
                polishing={polishing}
                showPronounBar={showPronounBar}
                setShowPronounBar={setShowPronounBar}
                hiddenCompact={false}
                mobileFullWidth
                onChangeSegments={(nextSegs) =>
                  setProject((prev) => (prev ? { ...prev, segments: nextSegs } : prev))
                }
                onSelectTranslationStyle={handleSelectTranslationStyle}
                onUpdateTranslationConfig={handleUpdateTranslationConfig}
                onPolishSubtitles={handlePolishSubtitles}
                onTranslateAll={handleTranslate}
                onSaveProject={() => persistProject()}
                onPlaySegment={handlePlaySegment}
                onRegenerateSegment={handleRegenerateSegment}
                onTranslateSegment={handleTranslateSegment}
                onExportSrt={handleExportSrt}
                onImportSrt={handleImportSrt}
              />
              </div>
            )}

            {mobileTab === 'controls' && (
              <div ref={mobilePaneRef} className="flex min-h-0 flex-1 flex-col">
              <ControlPanel
                project={project}
                presets={presets}
                selectedBoxId={selectedBoxId}
                onSelectBox={setSelectedBoxId}
                onChangeProject={setProject}
                onAutoDetectSpeakers={handleAutoDetectSpeakers}
                onOverlaySubtitleOnBlur={handleOverlaySubtitleOnBlur}
                activeTab={controlTab}
                onTabChange={setControlTab}
                mobileFullWidth
              />
              </div>
            )}

            {mobileTab === 'projects' && (
              <div ref={mobilePaneRef} className="flex min-h-0 flex-1 flex-col">
              <ProjectSidebar
                projects={projects}
                activeProjectId={project?.id}
                collapsed={false}
                disabled={isBusy}
                mobileFullWidth
                onToggleCollapse={() => {}}
                onSelectProject={handleSelectProject}
                onDeleteProject={handleDeleteProject}
              />
              </div>
            )}
          </div>

          {/* Mobile Bottom Navigation Bar (GPU-light opaque dark surface, hidden in Fullscreen) */}
          <nav className={playerFullscreen ? 'hidden' : 'pb-safe shrink-0 border-t border-white/10 bg-bar px-2 pt-1.5 landscape-compact-nav'}>
            <div className="grid grid-cols-4 gap-1 pb-1.5 landscape-compact-nav-grid">
              {[
                { id: 'player', label: 'Xem & Mờ', icon: PlaySquare },
                {
                  id: 'subtitles',
                  label: `Phụ đề${project?.segments?.length ? ` (${project.segments.length})` : ''}`,
                  icon: ListMusic,
                },
                { id: 'controls', label: 'Tinh chỉnh', icon: Sliders },
                { id: 'projects', label: `Dự án (${projects.length})`, icon: Film },
              ].map((item) => {
                const Icon = item.icon
                const active = mobileTab === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setMobileTab(item.id)}
                    className={`landscape-compact-nav-btn flex flex-col items-center justify-center gap-1 rounded-xl py-2 text-[11px] font-bold transition ${
                      active
                        ? 'bg-indigo-600/25 text-indigo-200 ring-1 ring-indigo-400/40'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Icon className={`h-4 w-4 ${active ? 'text-indigo-300' : 'text-slate-400'}`} />
                    <span className="truncate max-w-full px-1">{item.label}</span>
                  </button>
                )
              })}
            </div>
          </nav>
        </div>
      )}

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => api.health().then(setHealth).catch(() => {})}
      />
    </div>
  )
}
