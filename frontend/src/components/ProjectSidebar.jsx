import React from 'react'
import { CheckCircle2, ChevronLeft, ChevronRight, Clock, Film, Trash2, Volume2 } from 'lucide-react'
import { mediaUrls } from '../api/client'

function formatDuration(sec) {
  if (!sec || sec <= 0) return '00:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function ProjectSidebar({
  projects,
  activeProjectId,
  collapsed,
  disabled = false,
  mobileFullWidth = false,
  onToggleCollapse,
  onSelectProject,
  onDeleteProject,
}) {
  if (collapsed && !mobileFullWidth) {
    return (
      <aside className="studio-glass flex w-12 shrink-0 flex-col items-center border-r border-white/10 py-3">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="rounded-xl p-2 text-slate-400 transition hover:bg-white/10 hover:text-slate-50"
          title="Mở danh sách dự án"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <div className="mt-4 flex flex-col items-center gap-1.5">
          <Film className="h-4 w-4 text-indigo-400" />
          <span className="rounded-full bg-indigo-500/20 px-1.5 py-0.5 text-[11px] font-bold text-indigo-200">
            {projects.length}
          </span>
        </div>
      </aside>
    )
  }

  return (
    <aside
      className={`studio-glass flex flex-col ${
        mobileFullWidth
          ? 'h-full w-full flex-1 rounded-2xl'
          : 'w-60 xl:w-64 shrink-0 border-r border-white/10'
      }`}
    >
      <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-300">
            <Film className="h-4 w-4" />
          </div>
          <span className="text-[13px] font-bold tracking-wide text-slate-100">
            Dự án ({projects.length})
          </span>
        </div>
        {!mobileFullWidth && (
          <button
            type="button"
            onClick={onToggleCollapse}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-slate-50"
            title="Thu gọn danh sách dự án"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        )}
      </div>

      <div
        className={`flex-1 overflow-y-auto p-2.5 space-y-2 ${
          disabled ? 'pointer-events-none opacity-60' : ''
        }`}
      >
        {projects.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 bg-slate-950/40 p-6 text-center text-[13px] leading-relaxed text-slate-400">
            Chưa có dự án nào. Hãy dán link Douyin hoặc tải MP4 ở thanh trên cùng.
          </div>
        ) : (
          projects.map((p) => {
            const active = p.id === activeProjectId
            return (
              <div
                key={p.id}
                onClick={() => !disabled && onSelectProject(p.id)}
                className={`group relative flex cursor-pointer gap-3 rounded-2xl border p-2.5 transition ${
                  active
                    ? 'border-indigo-400/70 bg-gradient-to-br from-indigo-950/70 to-slate-900/90 shadow-lg shadow-indigo-950/40'
                    : 'border-white/[0.08] bg-slate-900/55 hover:border-white/20 hover:bg-slate-800/70'
                }`}
              >
                <div className="relative h-16 w-12 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-slate-950">
                  {p.thumbnail_url ? (
                    <img
                      src={mediaUrls.thumbnail(p.id)}
                      alt={p.title}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-600">
                      <Film className="h-5 w-5" />
                    </div>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div
                    className="truncate pr-6 text-[13px] font-bold text-slate-100"
                    title={p.title}
                  >
                    {p.title}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                    <span className="rounded-md bg-slate-800/90 px-1.5 py-0.5 font-mono font-medium text-slate-200">
                      {p.width}×{p.height}
                    </span>
                    <span className="inline-flex items-center gap-1 text-slate-300">
                      <Clock className="h-3 w-3 text-slate-400" />
                      {formatDuration(p.duration)}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="font-medium text-slate-300">{p.segment_count} câu</span>
                    {p.has_dub_preview && !p.has_output && (
                      <span className="inline-flex items-center gap-0.5 font-semibold text-violet-300">
                        <Volume2 className="h-3 w-3" /> Đã lồng
                      </span>
                    )}
                    {p.has_output && (
                      <span className="inline-flex items-center gap-0.5 font-semibold text-emerald-400">
                        <CheckCircle2 className="h-3 w-3" /> Đã xuất
                      </span>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (!disabled) onDeleteProject(p.id)
                  }}
                  className="absolute right-2 top-2 rounded-lg p-1.5 text-slate-400 opacity-100 transition hover:bg-rose-500/20 hover:text-rose-300 lg:opacity-0 lg:group-hover:opacity-100"
                  title="Xóa dự án"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}

export default React.memo(ProjectSidebar)
