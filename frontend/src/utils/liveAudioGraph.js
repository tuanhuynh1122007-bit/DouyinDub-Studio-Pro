function safeDisconnect(node) {
  if (!node) return
  try {
    node.disconnect()
  } catch {
    // ignore already-disconnected node
  }
}

export function createLiveAudioController(createContextFn = null) {
  let audioCtx = null
  let origEl = null
  let origSource = null
  let origGain = null
  let dubEl = null
  let dubSource = null
  let dubGain = null

  const getOrCreateContext = () => {
    if (audioCtx) return audioCtx
    if (createContextFn) {
      audioCtx = createContextFn()
      return audioCtx
    }
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext || window.webkitAudioContext
        : null
    if (!AudioCtx) return null
    audioCtx = new AudioCtx()
    return audioCtx
  }

  const clearOrig = () => {
    safeDisconnect(origSource)
    safeDisconnect(origGain)
    origEl = null
    origSource = null
    origGain = null
  }

  const clearDub = () => {
    safeDisconnect(dubSource)
    safeDisconnect(dubGain)
    dubEl = null
    dubSource = null
    dubGain = null
  }

  const ensureConnected = ({ videoEl, dubAudioEl, previewMode }) => {
    if (!videoEl && origEl) clearOrig()
    if (!dubAudioEl && dubEl) clearDub()
    if (previewMode === 'output') return

    try {
      const ctx = getOrCreateContext()
      if (!ctx) return
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {})
      }

      if (videoEl && videoEl !== origEl) {
        clearOrig()
        const src = ctx.createMediaElementSource(videoEl)
        const gain = ctx.createGain()
        src.connect(gain)
        gain.connect(ctx.destination)
        origEl = videoEl
        origSource = src
        origGain = gain
      }

      if (dubAudioEl && dubAudioEl !== dubEl) {
        clearDub()
        const src2 = ctx.createMediaElementSource(dubAudioEl)
        const gain2 = ctx.createGain()
        src2.connect(gain2)
        gain2.connect(ctx.destination)
        dubEl = dubAudioEl
        dubSource = src2
        dubGain = gain2
      }
    } catch {
      // Fallback gracefully to HTMLMediaElement.volume
    }
  }

  const applyMix = ({ mix, isDubSpeaking, previewMode, videoEl, dubAudioEl }) => {
    if (origEl && videoEl !== origEl) clearOrig()
    if (dubEl && dubAudioEl !== dubEl) clearDub()
    if (!mix) return

    if (previewMode === 'output') {
      if (origGain && origEl === videoEl) {
        origGain.gain.value = 1.0
      } else if (videoEl) {
        videoEl.volume = 1.0
      }
      if (dubAudioEl && typeof dubAudioEl.pause === 'function') {
        dubAudioEl.pause()
      }
      return
    }

    let origVol = Number(mix.original_volume ?? 0.22)
    if (mix.auto_ducking && isDubSpeaking) {
      origVol = origVol * Number(mix.ducking_level ?? 0.25)
    }
    const dubVol = Number(mix.dub_volume ?? 1.05)

    if (origGain && origEl === videoEl) {
      origGain.gain.setTargetAtTime(origVol, audioCtx?.currentTime || 0, 0.04)
    } else if (videoEl) {
      videoEl.volume = Math.max(0, Math.min(1, origVol))
    }

    if (dubGain && dubEl === dubAudioEl) {
      dubGain.gain.setTargetAtTime(dubVol, audioCtx?.currentTime || 0, 0.04)
    } else if (dubAudioEl) {
      dubAudioEl.volume = Math.max(0, Math.min(1, dubVol))
    }
  }

  const dispose = () => {
    clearOrig()
    clearDub()
    if (audioCtx && typeof audioCtx.close === 'function') {
      audioCtx.close().catch(() => {})
    }
    audioCtx = null
  }

  return { ensureConnected, applyMix, dispose }
}
