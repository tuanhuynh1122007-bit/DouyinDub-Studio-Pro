/** Sắp xếp và gộp các khoảng [đầu, cuối] chồng nhau để tìm nhị phân luôn đúng. */
export function mergeIntervals(intervals) {
  const out = []
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

export function findActiveSegmentId(segments, currentTime) {
  if (!Array.isArray(segments) || segments.length === 0) return null
  // Fast O(log n) binary search for sorted long-video segment lists (2,000-5,000 lines)
  let lo = 0
  let hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = segments[mid]
    if (currentTime < s.start) {
      hi = mid - 1
    } else if (currentTime > s.end) {
      lo = mid + 1
    } else {
      return s.id
    }
  }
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

const hasSpeakableText = (s) => /[\p{L}\p{N}]/u.test(s.vi_text || s.source_text || '')

export function describeTtsResult(segments = []) {
  const missing = segments.filter((s) => !s.tts_file && hasSpeakableText(s))
  if (!missing.length) return { ok: true, message: '' }
  const names = missing.slice(0, 8).map((s) => `#${s.index}`).join(', ')
  return {
    ok: false,
    message: `${missing.length} câu chưa có giọng (${names}${missing.length > 8 ? '...' : ''}). Bấm tạo giọng lần nữa để chỉ làm các câu này.`,
  }
}
