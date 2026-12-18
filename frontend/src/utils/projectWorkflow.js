export function findActiveSegmentId(segments, currentTime) {
  if (!Array.isArray(segments) || segments.length === 0) return null
  const found = segments.find((s) => currentTime >= s.start && currentTime <= s.end)
  return found ? found.id : null
}

export function shouldApplyJobResult(currentProjectId, jobProjectId) {
  if (!currentProjectId || !jobProjectId) return true
  return currentProjectId === jobProjectId
}
