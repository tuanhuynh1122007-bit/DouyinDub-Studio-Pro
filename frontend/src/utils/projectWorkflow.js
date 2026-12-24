export function findActiveSegmentId(segments, currentTime) {
  if (!Array.isArray(segments) || segments.length === 0) return null
  const found = segments.find((s) => currentTime >= s.start && currentTime <= s.end)
  return found ? found.id : null
}

export function shouldApplyJobResult(currentProjectId, jobProjectId) {
  if (!currentProjectId || !jobProjectId) return true
  return currentProjectId === jobProjectId
}

export function isDesktopStudioViewport(width, height, isStandalone = false) {
  const w = Number(width) || 0
  const h = Number(height) || 0
  const shortSide = Math.min(w, h)
  // Phones rotated to landscape have width ~780-960px but shortSide ~360-440px (< 600px):
  // NEVER switch to 4-pane PC desktop layout or unmount VideoCanvas when rotating a phone!
  if (isStandalone && shortSide < 600) return false
  return w >= 1024 && h >= 560
}
