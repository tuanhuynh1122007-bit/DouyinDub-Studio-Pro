from __future__ import annotations

import json
import threading
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from config import PROJECTS_DIR, get_project_dir
from models.schemas import JobStatus, Project, ProjectSummary, utc_now_iso


class JobManager:
    def __init__(self) -> None:
        self._jobs: dict[str, JobStatus] = {}
        self._lock = threading.Lock()
        self._project_locks: dict[str, threading.Lock] = {}

    def get_project_lock(self, project_id: str) -> threading.Lock:
        with self._lock:
            if project_id not in self._project_locks:
                self._project_locks[project_id] = threading.Lock()
            return self._project_locks[project_id]

    def load_project(self, project_id: str) -> Project:
        pfile = get_project_dir(project_id, create=False) / "project.json"
        if not pfile.exists():
            raise FileNotFoundError(f"Project {project_id} not found")
        raw = json.loads(pfile.read_text(encoding="utf-8"))
        return Project.model_validate(raw)

    def save_project(self, project: Project) -> Project:
        lock = self.get_project_lock(project.id)
        with lock:
            project.updated_at = utc_now_iso()
            pfile = get_project_dir(project.id) / "project.json"
            pfile.write_text(
                project.model_dump_json(indent=2),
                encoding="utf-8",
            )
            return project

    def list_projects(self) -> list[ProjectSummary]:
        items: list[ProjectSummary] = []
        if not PROJECTS_DIR.exists():
            return items
        for d in PROJECTS_DIR.iterdir():
            if not d.is_dir():
                continue
            pfile = d / "project.json"
            if not pfile.exists():
                continue
            try:
                p = Project.model_validate_json(pfile.read_text(encoding="utf-8"))
                thumb_url = (
                    f"/api/projects/{p.id}/thumbnail"
                    if p.thumbnail_file and (d / p.thumbnail_file).exists()
                    else None
                )
                dub_ok = bool(p.dub_preview_file and (d / p.dub_preview_file).exists())
                out_ok = bool(p.output_video_file and (d / p.output_video_file).exists())
                items.append(
                    ProjectSummary(
                        id=p.id,
                        title=p.title,
                        platform=p.platform,
                        created_at=p.created_at,
                        updated_at=p.updated_at,
                        width=p.width,
                        height=p.height,
                        fps=p.fps,
                        duration=p.duration,
                        segment_count=len(p.segments),
                        has_dub_preview=dub_ok,
                        has_output=out_ok,
                        thumbnail_url=thumb_url,
                    )
                )
            except Exception:
                continue
        items.sort(key=lambda x: x.updated_at, reverse=True)
        return items

    def create_job(self, job_type: str, project_id: Optional[str] = None, step: str = "Đang chờ...") -> JobStatus:
        job_id = uuid.uuid4().hex[:12]
        job = JobStatus(
            id=job_id,
            project_id=project_id,
            type=job_type,
            status="queued",
            progress=0,
            step=step,
        )
        with self._lock:
            self._jobs[job_id] = job
            if len(self._jobs) > 200:
                finished = [
                    jid
                    for jid, j in self._jobs.items()
                    if j.status in ("completed", "failed")
                ]
                for old_id in finished[:-100]:
                    self._jobs.pop(old_id, None)
        return job

    def get_job(self, job_id: str) -> Optional[JobStatus]:
        with self._lock:
            j = self._jobs.get(job_id)
            return j.model_copy() if j else None

    def update_job(
        self,
        job_id: str,
        *,
        status: Optional[str] = None,
        progress: Optional[int] = None,
        step: Optional[str] = None,
        log_line: Optional[str] = None,
        error: Optional[str] = None,
        result: Optional[dict] = None,
        project_id: Optional[str] = None,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            if status is not None:
                job.status = status  # type: ignore
            if progress is not None:
                job.progress = max(0, min(100, int(progress)))
            if step is not None:
                job.step = step
            if log_line:
                job.logs.append(log_line)
                if len(job.logs) > 60:
                    job.logs = job.logs[-60:]
            if error is not None:
                job.error = error
            if result is not None:
                job.result = result
            if project_id is not None:
                job.project_id = project_id
            job.updated_at = utc_now_iso()

    def run_in_background(self, job_id: str, fn: Callable[[Callable[[str], None]], Any]) -> None:
        def _worker() -> None:
            def _log(msg: str) -> None:
                self.update_job(job_id, log_line=msg)

            self.update_job(job_id, status="running", progress=2)
            try:
                res = fn(_log)
                self.update_job(
                    job_id,
                    status="completed",
                    progress=100,
                    step="Hoàn tất",
                    result=res if isinstance(res, dict) else {"ok": True},
                )
            except Exception as exc:
                self.update_job(
                    job_id,
                    status="failed",
                    step="Lỗi",
                    error=str(exc),
                    log_line=f"ERROR: {exc}",
                )

        t = threading.Thread(target=_worker, daemon=True)
        t.start()


job_manager = JobManager()
