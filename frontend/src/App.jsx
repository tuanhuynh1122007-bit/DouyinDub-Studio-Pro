import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api/client'
import { TRANSLATION_STYLE_PRESETS } from './constants/translationStyles'
import { shouldApplyJobResult } from './utils/projectWorkflow'
import TopBar from './components/TopBar'
import ProjectSidebar from './components/ProjectSidebar'
import VideoCanvas from './components/VideoCanvas'
import ControlPanel from './components/ControlPanel'
import SubtitleEditor from './components/SubtitleEditor'
import SettingsModal from './components/SettingsModal'

export default function App() {
  const [health, setHealth] = useState(null)
  const [presets, setPresets] = useState([])
  const [projects, setProjects] = useState([])
  const [project, setProject] = useState(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [canvasExpanded, setCanvasExpanded] = useState(false)
  const [controlTab, setControlTab] = useState('audio')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sourceLang, setSourceLang] = useState('zh')
  const [extractMode, setExtractMode] = useState('auto_ocr')
  const [selectedBoxId, setSelectedBoxId] = useState('')
  const [jobState, setJobState] = useState(null)
  const [toast, setToast] = useState(null) // { type: 'error'|'ok', text: string }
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
        if (full.language) setSourceLang(full.language)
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
        if (full.language) setSourceLang(full.language)
        setMediaVersion(Date.now())
        setSelectedBoxId(full.blur_boxes?.[0]?.id || '')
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
    setJobState({ status: 'running', progress: 40, step: 'Đang tải video lên máy chủ...' })
    try {
      const created = await api.uploadVideo(file)
      setProject(created)
      setMediaVersion(Date.now())
      setSelectedBoxId(created.blur_boxes?.[0]?.id || '')
      await refreshProjectList()
      notify('Đã nhập video từ máy.')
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
        setMediaVersion(Date.now())
        await refreshProjectList()
        notify('Đã tách phụ đề/lời thoại & nhận diện giọng Nam/Nữ!')
      },
      pid
    )
  }

  const handleTranslate = async () => {
    if (!project) return
    const pid = project.id
    await persistProject(project, true)
    await runJobAndPoll(
      () =>
        api.translate(pid, {
          contextNote: project.translation_config?.context_note || '',
          translationConfig: project.translation_config || null,
        }),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        await refreshProjectList()
        notify('Đã dịch xong tiếng Việt tự nhiên & đúng xưng hô!')
      },
      pid
    )
  }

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
          : ''
        notify(`Đã đổi xưng hô (${summary}) & làm mượt lời thoại!`)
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
        notify('Đã tạo toàn bộ giọng lồng tiếng & file nghe thử!')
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
        }),
      async (job) => {
        if (job.result?.project) setProject(job.result.project)
        await refreshProjectList()
        notify(`Đã dịch lại câu #${seg.index}.`)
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

  const handlePlaySegment = useCallback((startSec) => {
    playerApiRef.current?.seekAndPlay(startSec)
  }, [])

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

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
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
        onChangeTranslationStyle={handleSelectTranslationStyle}
        onGenerateTts={handleGenerateTts}
        onRender={handleRender}
        onOpenFolder={() => project && api.openProjectFolder(project.id)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {toast && (
        <div
          className={`fixed bottom-4 right-4 z-50 max-w-md rounded-xl border px-4 py-2.5 text-xs font-semibold shadow-2xl ${
            toast.type === 'error'
              ? 'border-rose-500/50 bg-rose-950/95 text-rose-200'
              : 'border-emerald-500/50 bg-emerald-950/95 text-emerald-200'
          }`}
        >
          {toast.text}
        </div>
      )}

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
          <div className="flex min-h-0 flex-1 gap-2.5 p-2.5">
            <VideoCanvas
              project={project}
              mediaVersion={mediaVersion}
              selectedBoxId={selectedBoxId}
              onSelectBox={setSelectedBoxId}
              onUpdateBlurBox={handleUpdateBlurBox}
              onUpdateSubtitleStyle={handleUpdateSubtitleStyle}
              showSubtitleGuide={controlTab === 'sub'}
              onUploadFile={handleUploadFile}
              playerApiRef={playerApiRef}
              onActiveSegmentChange={setActiveSegmentId}
              canvasExpanded={canvasExpanded}
              onToggleCanvasExpand={() => setCanvasExpanded((v) => !v)}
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

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => api.health().then(setHealth).catch(() => {})}
      />
    </div>
  )
}
