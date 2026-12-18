import React from 'react'
import { ChevronLeft, ChevronRight, Film, Trash2, CheckCircle2, Clock } from 'lucide-react'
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
  onToggleCollapse,
  onSelectProject,
  onDeleteProject,
}) {
  if (collapsed) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center border-r border-slate-800 bg-slate-900/70 py-3">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          title="Mở danh sách dự án"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <div className="mt-4 flex flex-col items-center gap-2">
          <Film className="h-4 w-4 text-slate-500" />
          <span className="text-[10px] font-bold text-slate-400">{projects.length}</span>
        </div>
      </aside>
    )
  }

  return (
    <aside className="flex w-56 xl:w-64 shrink-0 flex-col border-r border-slate-800 bg-slate-900/70">
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <Film className="h-4 w-4 text-indigo-400" />
          <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
            Dự án ({projects.length})
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          title="Thu gọn sidebar"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      </div>

      <div
        className={`flex-1 overflow-y-auto p-2 space-y-1.5 ${
          disabled ? 'pointer-events-none opacity-60' : ''
        }`}
      >
        {projects.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-xs text-slate-500">
            Chưa có dự án nào. Hãy dán link Douyin hoặc tải MP4 ở phía trên.
          </div>
        ) : (
          projects.map((p) => {
            const active = p.id === activeProjectId
            return (
              <div
                key={p.id}
                onClick={() => !disabled && onSelectProject(p.id)}
                className={`group relative flex cursor-pointer gap-2.5 rounded-lg border p-2 transition ${
                  active
                    ? 'border-indigo-500/80 bg-indigo-950/40 shadow-sm'
                    : 'border-slate-800/80 bg-slate-900/50 hover:border-slate-700 hover:bg-slate-800/60'
                }`}
              >
                <div className="relative h-14 w-10 shrink-0 overflow-hidden rounded bg-slate-950 border border-slate-800">
                  {p.thumbnail_url ? (
                    <img
                      src={mediaUrls.thumbnail(p.id)}
                      alt={p.title}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-700">
                      <Film className="h-4 w-4" />
                    </div>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="truncate pr-5 text-xs font-semibold text-slate-100" title={p.title}>
                    {p.title}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-slate-300">
                      {p.width}×{p.height}
                    </span>
                    <span className="flex items-center gap-0.5">
                      <Clock className="h-2.5 w-2.5" />
                      {formatDuration(p.duration)}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-[10px]">
                    <span className="text-slate-400">{p.segment_count} câu</span>
                    {p.has_output && (
                      <span className="inline-flex items-center gap-0.5 text-emerald-400 font-medium">
                        <CheckCircle2 className="h-2.5 w-2.5" /> Đã xuất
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
                  className="absolute right-1.5 top-1.5 hidden rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-400 group-hover:block"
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
