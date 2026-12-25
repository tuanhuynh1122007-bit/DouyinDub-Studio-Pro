// Pure JS + Web Audio DSP Engine for Standalone Android APK
// - Hardware AAC/MP4 audio decoding & resampling (16kHz / 24kHz / 48kHz)
// - 180Hz-3800Hz Vocal Bandpass + Dual-Pass Tight VAD + 5ms Onset/Offset Snapping
// - Noise-Immune 68Hz-950Hz McLeod F0 Pitch & Nam/Nu Gender Analyzer
// - Edge-TTS Outer Dead-Silence Trimmer + Pitch-Preserving WSOLA Time-Stretcher (atempo <= 1.32x)
// - Synchronized dub_preview.wav & mixed audio track builder

let sharedAudioCtx = null

function getDecodeContext() {
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    const Ctx = window.AudioContext || window.webkitAudioContext
    sharedAudioCtx = new Ctx()
  }
  return sharedAudioCtx
}

export async function readMonoWav16FromUrl(wavUrl) {
  const pcm = await readWav16SamplesFromUrl(wavUrl)
  const out = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768.0
  return out
}

// Giữ nguyên 16-bit (nhẹ bằng nửa Float32) cho bước xuất video dài
export async function readWav16SamplesFromUrl(wavUrl) {
  const res = await fetch(wavUrl)
  if (!res.ok) throw new Error(`Không thể đọc file WAV âm thanh (${res.status})`)
  const ab = await res.arrayBuffer()
  if (ab.byteLength <= 44) return new Int16Array(0)
  // Find 'data' chunk offset safely (standard 44 bytes, or scan RIFF chunks if extra metadata exists)
  const dv = new DataView(ab)
  let dataOffset = 44
  let dataBytes = ab.byteLength - 44
  if (ab.byteLength >= 44 && dv.getUint32(0, false) === 0x52494646) {
    let pos = 12
    while (pos + 8 <= ab.byteLength) {
      const chunkId = dv.getUint32(pos, false)
      const chunkLen = dv.getUint32(pos + 4, true)
      if (chunkId === 0x64617461) {
        dataOffset = pos + 8
        dataBytes = Math.min(chunkLen, ab.byteLength - dataOffset)
        break
      }
      pos += 8 + chunkLen + (chunkLen % 2)
    }
  }
  // WAV là little-endian như mọi máy Android; khối data luôn bắt đầu ở byte chẵn
  return new Int16Array(ab, dataOffset, Math.floor(dataBytes / 2))
}

export async function decodeMediaToMonoPcm(urlOrArrayBuffer, targetSr = 16000) {
  let arrayBuf = urlOrArrayBuffer
  if (typeof urlOrArrayBuffer === 'string') {
    const res = await fetch(urlOrArrayBuffer)
    if (!res.ok) throw new Error(`Không thể đọc dữ liệu âm thanh (${res.status})`)
    arrayBuf = await res.arrayBuffer()
  } else if (urlOrArrayBuffer instanceof Blob) {
    arrayBuf = await urlOrArrayBuffer.arrayBuffer()
  }

  const ctx = getDecodeContext()
  const decoded = await ctx.decodeAudioData(arrayBuf.slice(0))
  const frameCount = Math.max(1, Math.ceil(decoded.duration * targetSr))
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext
  const offline = new OfflineCtx(1, frameCount, targetSr)
  const src = offline.createBufferSource()
  src.buffer = decoded
  src.connect(offline.destination)
  src.start(0)
  const rendered = await offline.startRendering()
  return rendered.getChannelData(0)
}

// Fast zero-phase-ish bidirectional 2nd-order Biquad bandpass filter
export function bandpassFilterPcm(input, sr, lowHz, highHz) {
  const n = input.length
  if (n < 8) return new Float32Array(input)

  // High-pass at lowHz
  const hp = biquadFilter(input, sr, 'highpass', lowHz, 0.7071)
  // Low-pass at highHz
  return biquadFilter(hp, sr, 'lowpass', highHz, 0.7071)
}

function biquadFilter(x, sr, type, freq, q) {
  const w0 = (2 * Math.PI * Math.min(sr * 0.48, Math.max(10, freq))) / sr
  const cosw = Math.cos(w0)
  const sinw = Math.sin(w0)
  const alpha = sinw / (2 * q)

  let b0, b1, b2
  if (type === 'highpass') {
    b0 = (1 + cosw) / 2
    b1 = -(1 + cosw)
    b2 = (1 + cosw) / 2
  } else {
    b0 = (1 - cosw) / 2
    b1 = 1 - cosw
    b2 = (1 - cosw) / 2
  }
  const a0 = 1 + alpha
  const a1 = -2 * cosw
  const a2 = 1 - alpha

  const nb0 = b0 / a0
  const nb1 = b1 / a0
  const nb2 = b2 / a0
  const na1 = a1 / a0
  const na2 = a2 / a0

  const out = new Float32Array(x.length)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < x.length; i++) {
    const xi = x[i]
    const yi = nb0 * xi + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2
    out[i] = yi
    x2 = x1
    x1 = xi
    y2 = y1
    y1 = yi
  }
  return out
}

export function detectVocalIslands(pcm16k, sr = 16000) {
  const totalDur = pcm16k.length / Math.max(1, sr)
  if (totalDur <= 0.05) return []

  const vocalClean = bandpassFilterPcm(pcm16k, sr, 180, 3800)
  const win = Math.max(1, Math.floor(0.020 * sr)) // 20ms frame
  const hop = Math.max(1, Math.floor(0.010 * sr)) // 10ms step
  if (vocalClean.length <= win) return [{ start: 0, end: totalDur }]

  const nFrames = Math.floor((vocalClean.length - win) / hop) + 1
  const rms = new Float32Array(nFrames)
  for (let f = 0; f < nFrames; f++) {
    const off = f * hop
    let sumSq = 0
    for (let j = 0; j < win; j++) {
      const v = vocalClean[off + j]
      sumSq += v * v
    }
    rms[f] = Math.sqrt(sumSq / win)
  }

  // Compute local adaptive threshold per 6-second block to catch quiet voices over BGM
  const sortedAll = Array.from(rms).sort((a, b) => a - b)
  const globalNoise = sortedAll[Math.floor(sortedAll.length * 0.18)] || 0.001
  const globalPeak = sortedAll[Math.floor(sortedAll.length * 0.96)] || 0.02
  const baseFloor = Math.max(0.0024, globalNoise * 2.15, globalPeak * 0.075)

  const blockFrames = Math.max(10, Math.floor(6.0 / 0.010))
  const active = new Uint8Array(nFrames)
  for (let b = 0; b < nFrames; b += blockFrames) {
    const endB = Math.min(nFrames, b + blockFrames)
    const slice = Array.from(rms.subarray(b, endB)).sort((x, y) => x - y)
    const locNoise = slice[Math.floor(slice.length * 0.20)] || globalNoise
    const locPeak = slice[Math.floor(slice.length * 0.94)] || locNoise
    const thr = Math.max(baseFloor, locNoise * 2.25, locPeak * 0.12)
    for (let f = b; f < endB; f++) {
      if (rms[f] >= thr) active[f] = 1
    }
  }

  // Group active frames into raw speech intervals (min speech 150ms, min silence 220ms)
  const rawIslands = []
  let inSpeech = false
  let sFrame = 0
  let silentRun = 0
  const minSilenceFrames = 22 // 220ms
  const minSpeechFrames = 15  // 150ms

  for (let f = 0; f < nFrames; f++) {
    if (active[f]) {
      if (!inSpeech) {
        inSpeech = true
        sFrame = f
      }
      silentRun = 0
    } else if (inSpeech) {
      silentRun++
      if (silentRun >= minSilenceFrames) {
        const eFrame = f - silentRun + 1
        if (eFrame - sFrame >= minSpeechFrames) {
          rawIslands.push([
            Math.max(0, (sFrame * hop) / sr - 0.03),
            Math.min(totalDur, ((eFrame * hop + win) / sr) + 0.04),
          ])
        }
        inSpeech = false
        silentRun = 0
      }
    }
  }
  if (inSpeech) {
    const eFrame = nFrames - silentRun
    if (eFrame - sFrame >= minSpeechFrames) {
      rawIslands.push([
        Math.max(0, (sFrame * hop) / sr - 0.03),
        Math.min(totalDur, ((eFrame * hop + win) / sr) + 0.04),
      ])
    }
  }

  if (rawIslands.length === 0) {
    return totalDur > 0.3 ? [{ start: 0, end: Math.min(totalDur, 10.0), vocalClean }] : []
  }

  // Tight merge (<= 0.40s gap, max 8.5s per island) + split any continuous monologue > 8.5s at lowest vocal dip
  const merged = []
  for (const [cs, ce] of rawIslands) {
    if (
      merged.length > 0 &&
      cs <= merged[merged.length - 1][1] + 0.40 &&
      Math.max(merged[merged.length - 1][1], ce) - merged[merged.length - 1][0] <= 8.5
    ) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], ce)
    } else {
      merged.push([cs, ce])
    }
  }

  const finalIslands = []
  // Core vocal formant band (320Hz - 2600Hz) to discard pure bass/explosion SFX transients
  const formantBand = bandpassFilterPcm(pcm16k, sr, 320, 2600)

  const pushValidatedIsland = (snS, snE) => {
    const dur = snE - snS
    if (dur < 0.18) return
    const i0 = Math.max(0, Math.floor(snS * sr))
    const i1 = Math.min(pcm16k.length, Math.ceil(snE * sr))
    if (i1 <= i0 + 32) return
    // Short bursts (<0.32s) must have clear mid-vocal formant energy rather than pure bass thud
    if (dur < 0.32) {
      let fullSq = 0
      let formSq = 0
      for (let k = i0; k < i1; k += 2) {
        fullSq += pcm16k[k] * pcm16k[k]
        formSq += formantBand[k] * formantBand[k]
      }
      if (formSq < fullSq * 0.10) return
    }
    finalIslands.push({ start: snS, end: snE })
  }

  for (const [is0, ie0] of merged) {
    let curS = is0
    while (ie0 - curS > 9.0) {
      // Find quietest breath dip between +4.5s and +8.2s
      const searchLo = curS + 4.5
      const searchHi = Math.min(ie0 - 1.0, curS + 8.2)
      const fLo = Math.max(0, Math.floor((searchLo * sr) / hop))
      const fHi = Math.min(nFrames - 1, Math.floor((searchHi * sr) / hop))
      let bestF = fLo
      let minVal = Infinity
      for (let f = fLo; f <= fHi; f++) {
        if (rms[f] < minVal) {
          minVal = rms[f]
          bestF = f
        }
      }
      const splitT = (bestF * hop + win * 0.5) / sr
      const [snS, snE] = snapBoundsToVocalEnergy(vocalClean, sr, curS, splitT)
      pushValidatedIsland(snS, snE)
      curS = splitT + 0.02
    }
    const [snS, snE] = snapBoundsToVocalEnergy(vocalClean, sr, curS, ie0)
    pushValidatedIsland(snS, snE)
  }

  return finalIslands
}

export function snapBoundsToVocalEnergy(vocalClean, sr, rawStart, rawEnd, minFloor = 0) {
  const totalDur = vocalClean.length / Math.max(1, sr)
  const s0 = Math.max(0, minFloor, rawStart)
  const e0 = Math.min(totalDur, Math.max(s0 + 0.18, rawEnd))
  const ctxS = Math.max(0, s0 - 0.08)
  const ctxE = Math.min(totalDur, e0 + 0.08)
  const i0 = Math.floor(ctxS * sr)
  const i1 = Math.floor(ctxE * sr)
  const win = Math.max(1, Math.floor(0.015 * sr)) // 15ms
  const hop = Math.max(1, Math.floor(0.005 * sr)) // 5ms
  if (i1 - i0 <= win * 2) return [Number(s0.toFixed(3)), Number(e0.toFixed(3))]

  const nF = Math.floor((i1 - i0 - win) / hop) + 1
  const rms = new Float32Array(nF)
  const times = new Float32Array(nF)
  for (let f = 0; f < nF; f++) {
    const p = i0 + f * hop
    let sq = 0
    for (let j = 0; j < win; j++) {
      const v = vocalClean[p + j]
      sq += v * v
    }
    rms[f] = Math.sqrt(sq / win)
    times[f] = (p + win * 0.5) / sr
  }

  const sorted = Array.from(rms).sort((a, b) => a - b)
  const noise = sorted[Math.floor(sorted.length * 0.15)] || 0.001
  const peak = sorted[Math.floor(sorted.length * 0.95)] || 0.01
  if (peak < 0.0018) return [Number(s0.toFixed(3)), Number(e0.toFixed(3))]

  const onThr = Math.max(0.0022, noise * 2.05, peak * 0.13)
  const offThr = Math.max(0.0019, noise * 1.85, peak * 0.10)

  let snappedS = s0
  for (let f = 0; f < nF - 1; f++) {
    if (times[f] >= s0 && times[f] <= e0 - 0.12 && rms[f] >= onThr && rms[f + 1] >= onThr) {
      snappedS = Math.max(s0, times[f] - 0.025)
      break
    }
  }

  let snappedE = e0
  for (let f = nF - 1; f >= 1; f--) {
    if (times[f] <= e0 && times[f] >= snappedS + 0.14 && rms[f] >= offThr && rms[f - 1] >= offThr) {
      snappedE = Math.min(totalDur, Math.min(e0 + 0.04, times[f] + 0.045))
      break
    }
  }

  snappedS = Math.max(minFloor, snappedS)
  snappedE = Math.max(snappedS + 0.18, snappedE)
  return [Number(snappedS.toFixed(3)), Number(snappedE.toFixed(3))]
}

export function estimateSegmentPitchAndGender(pcm16k, sr, startSec, endSec, thresholdHz = 165) {
  const i0 = Math.max(0, Math.floor(startSec * sr))
  const i1 = Math.min(pcm16k.length, Math.floor(endSec * sr))
  if (i1 - i0 < Math.floor(0.08 * sr)) {
    return { pitchHz: null, detectedGender: 'unknown', gender: 'female' }
  }

  const rawSlice = pcm16k.subarray(i0, i1)
  const filtered = bandpassFilterPcm(rawSlice, sr, 68, 950)
  const frameLen = Math.min(filtered.length, Math.max(256, Math.floor(0.04 * sr)))
  const hopLen = Math.max(128, Math.floor(0.015 * sr))
  const minLag = Math.max(2, Math.floor(sr / 350))
  const maxLag = Math.min(frameLen - 2, Math.floor(sr / 75))
  if (maxLag <= minLag) {
    return { pitchHz: null, detectedGender: 'unknown', gender: 'female' }
  }

  let sumSq = 0
  for (let i = 0; i < filtered.length; i++) sumSq += filtered[i] * filtered[i]
  const globalRms = Math.sqrt(sumSq / filtered.length) + 1e-9
  const energyFloor = Math.max(0.0035, globalRms * 0.28)

  const win = new Float32Array(frameLen)
  for (let i = 0; i < frameLen; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, frameLen - 1)))
  }

  const f0List = []
  const centered = new Float32Array(frameLen)
  const acf = new Float32Array(maxLag + 2)

  for (let pos = 0; pos <= filtered.length - frameLen; pos += hopLen) {
    let fSq = 0
    let mean = 0
    for (let i = 0; i < frameLen; i++) {
      const v = filtered[pos + i]
      fSq += v * v
      mean += v
    }
    if (Math.sqrt(fSq / frameLen) < energyFloor) continue
    mean /= frameLen

    let r0 = 0
    for (let i = 0; i < frameLen; i++) {
      const c = (filtered[pos + i] - mean) * win[i]
      centered[i] = c
      r0 += c * c
    }
    if (r0 <= 1e-8) continue

    let maxPeak = 0
    for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
      let s = 0
      const lim = frameLen - lag
      for (let i = 0; i < lim; i++) {
        s += centered[i] * centered[i + lag]
      }
      const norm = s / r0
      acf[lag] = norm
      if (lag >= minLag && lag <= maxLag && norm > maxPeak) {
        maxPeak = norm
      }
    }
    if (maxPeak < 0.32) continue

    let chosenLag = -1
    const firstPeakFloor = Math.max(0.32, maxPeak * 0.88)
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (acf[lag] >= acf[lag - 1] && acf[lag] > acf[lag + 1] && acf[lag] >= firstPeakFloor) {
        chosenLag = lag
        break
      }
    }
    if (chosenLag < 0) {
      let bestVal = -1
      for (let lag = minLag; lag <= maxLag; lag++) {
        if (acf[lag] > bestVal) {
          bestVal = acf[lag]
          chosenLag = lag
        }
      }
    }

    let lagF = chosenLag
    if (chosenLag > minLag && chosenLag < maxLag) {
      const y0 = acf[chosenLag - 1]
      const y1 = acf[chosenLag]
      const y2 = acf[chosenLag + 1]
      const denom = 2 * (y0 - 2 * y1 + y2)
      if (Math.abs(denom) > 1e-7) {
        const delta = (y0 - y2) / denom
        if (Math.abs(delta) < 1) lagF = chosenLag + delta
      }
    }

    const freq = sr / lagF
    if (freq >= 75 && freq <= 350) {
      f0List.push(freq)
    }
  }

  if (f0List.length === 0) {
    return { pitchHz: null, detectedGender: 'unknown', gender: 'female' }
  }
  f0List.sort((a, b) => a - b)
  const median = Number(f0List[Math.floor(f0List.length / 2)].toFixed(1))
  const gender = median <= thresholdHz ? 'male' : 'female'
  return { pitchHz: median, detectedGender: gender, gender }
}

export function trimOuterSilencePcm(pcm, sr = 24000) {
  if (!pcm || pcm.length < Math.floor(0.12 * sr)) return pcm
  let peak = 0
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i])
    if (a > peak) peak = a
  }
  if (peak < 0.002) return pcm

  const win = Math.max(1, Math.floor(0.010 * sr))
  const hop = Math.max(1, Math.floor(0.003 * sr))
  if (pcm.length <= win) return pcm

  const onThr = Math.max(0.0012, peak * 0.0055)
  const offThr = Math.max(0.0010, peak * 0.0045)
  const nF = Math.floor((pcm.length - win) / hop) + 1

  let firstF = -1
  let lastF = -1
  for (let f = 0; f < nF; f++) {
    const p = f * hop
    let sumAbs = 0
    for (let j = 0; j < win; j++) sumAbs += Math.abs(pcm[p + j])
    const meanAbs = sumAbs / win
    if (firstF < 0 && meanAbs >= onThr) firstF = f
    if (meanAbs >= offThr) lastF = f
  }
  if (firstF < 0 || lastF < 0) return pcm

  const leadPad = Math.floor(0.022 * sr)
  const tailPad = Math.floor(0.045 * sr)
  const i0 = Math.max(0, firstF * hop - leadPad)
  const i1 = Math.min(pcm.length, lastF * hop + win + tailPad)
  if (i1 - i0 < Math.floor(0.12 * sr)) return pcm

  const out = pcm.slice(i0, i1)
  const fadeIn = Math.min(Math.floor(0.008 * sr), Math.floor(out.length / 4))
  const fadeOut = Math.min(Math.floor(0.012 * sr), Math.floor(out.length / 4))
  for (let i = 0; i < fadeIn; i++) out[i] *= i / fadeIn
  for (let i = 0; i < fadeOut; i++) out[out.length - 1 - i] *= i / fadeOut
  return out
}

// Pitch-preserving WSOLA time-stretcher (equivalent to FFmpeg atempo without pitch shift)
export function timeStretchWsola(pcm, sr, tempo) {
  if (!pcm || pcm.length === 0 || Math.abs(tempo - 1.0) <= 0.02) return pcm
  const clampedTempo = Math.max(0.5, Math.min(1.45, tempo))
  const winLen = Math.floor(0.030 * sr) // 30ms grain
  const synHop = Math.floor(0.015 * sr) // 15ms 50% overlap
  const anaHop = Math.max(1, Math.round(synHop * clampedTempo))
  const seekMax = Math.floor(0.008 * sr) // +-8ms waveform correlation search

  if (pcm.length <= winLen * 2) return pcm
  const outLen = Math.max(winLen, Math.floor(pcm.length / clampedTempo))
  const out = new Float32Array(outLen)
  const norm = new Float32Array(outLen)

  const hann = new Float32Array(winLen)
  for (let i = 0; i < winLen; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winLen - 1)))
  }

  let anaPos = 0
  let synPos = 0
  let prevEndPos = -1

  while (synPos + winLen < outLen && anaPos + winLen < pcm.length) {
    let bestPos = anaPos
    if (prevEndPos >= 0) {
      const lo = Math.max(0, anaPos - seekMax)
      const hi = Math.min(pcm.length - winLen, anaPos + seekMax)
      let bestCorr = -Infinity
      const cmpLen = Math.min(synHop, pcm.length - prevEndPos)
      for (let cand = lo; cand <= hi; cand += 2) {
        let corr = 0
        for (let k = 0; k < cmpLen; k += 2) {
          corr += pcm[prevEndPos + k] * pcm[cand + k]
        }
        if (corr > bestCorr) {
          bestCorr = corr
          bestPos = cand
        }
      }
    }

    for (let i = 0; i < winLen; i++) {
      const w = hann[i]
      out[synPos + i] += pcm[bestPos + i] * w
      norm[synPos + i] += w
    }
    prevEndPos = bestPos + synHop
    anaPos = bestPos + anaHop
    synPos += synHop
  }

  for (let i = 0; i < outLen; i++) {
    if (norm[i] > 1e-4) out[i] /= norm[i]
  }
  return out
}

export function encodeWav16BitMono(pcm, sr = 16000) {
  const numSamples = pcm.length
  const buf = new ArrayBuffer(44 + numSamples * 2)
  const dv = new DataView(buf)

  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i))
  }

  writeStr(0, 'RIFF')
  dv.setUint32(4, 36 + numSamples * 2, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true) // PCM
  dv.setUint16(22, 1, true) // Mono
  dv.setUint32(24, sr, true)
  dv.setUint32(28, sr * 2, true)
  dv.setUint16(32, 2, true)
  dv.setUint16(34, 16, true)
  writeStr(36, 'data')
  dv.setUint32(40, numSamples * 2, true)

  let offset = 44
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]))
    dv.setInt16(offset, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true)
    offset += 2
  }
  return new Uint8Array(buf)
}

// Câu đã mất giọng lồng (tts_file rỗng) vẫn còn đường dẫn file cũ trong dự án: không được trộn vào
export function dubPlacements(segments, segPaths = {}) {
  return (segments || [])
    .filter((s) => s.tts_file && segPaths[s.id])
    .map((s) => ({ path: segPaths[s.id], start: Number(s.start) || 0 }))
}

export function mixFinalAudioTrack({
  originalPcm,
  dubSegmentsPcm,
  totalDurationSec,
  sr = 24000,
  audioMix = {},
}) {
  const totalSamples = Math.max(1, Math.ceil(totalDurationSec * sr))
  // Một mảng ra duy nhất (cộng giọng lồng vào trước, trộn tại chỗ) để video dài không làm WebView hết bộ nhớ
  const out = new Float32Array(totalSamples)
  const dubActiveMask = new Uint8Array(totalSamples)

  for (const item of dubSegmentsPcm) {
    const startIdx = Math.max(0, Math.round(item.start * sr))
    const pcm = item.pcm
    if (!pcm || !pcm.length) continue
    const endIdx = Math.min(totalSamples, startIdx + pcm.length)
    const scale = pcm instanceof Int16Array ? 1 / 32768 : 1
    for (let i = startIdx; i < endIdx; i++) {
      out[i] += pcm[i - startIdx] * scale
      dubActiveMask[i] = 1
    }
  }

  // Smooth auto-ducking envelope (25ms attack, 120ms release)
  const origVol = Number(audioMix.original_volume ?? 0.22)
  const dubVol = Number(audioMix.dub_volume ?? 1.05)
  const autoDuck = audioMix.auto_ducking !== false
  const duckLvl = Number(audioMix.ducking_level ?? 0.25)

  const origScale = originalPcm instanceof Int16Array ? 1 / 32768 : 1
  let env = 0
  const atk = 1 - Math.exp(-1 / Math.max(1, 0.025 * sr))
  const rel = 1 - Math.exp(-1 / Math.max(1, 0.140 * sr))

  for (let i = 0; i < totalSamples; i++) {
    const target = dubActiveMask[i]
    env += (target - env) * (target > env ? atk : rel)
    const duckFactor = autoDuck ? 1 - env * (1 - duckLvl) : 1.0
    const origSample = originalPcm && i < originalPcm.length ? originalPcm[i] * origScale * origVol * duckFactor : 0
    const mixed = origSample + out[i] * dubVol
    // Soft limiter at 0.95
    out[i] = Math.max(-0.96, Math.min(0.96, mixed))
  }
  return out
}

export function uint8ToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

// Rút quãng nghỉ giữa câu còn tối đa maxPauseSec (như silenceremove bên máy tính, ngưỡng khoảng -42 dB)
export function shortenInnerPauses(pcm, sr, maxPauseSec = 0.22, threshold = 0.008) {
  const win = Math.max(1, Math.round(sr * 0.01))
  const keep = Math.round(maxPauseSec / 0.01)
  const out = new Float32Array(pcm.length)
  let n = 0
  let quiet = 0
  for (let p = 0; p < pcm.length; p += win) {
    const chunk = pcm.subarray(p, p + win)
    let sum = 0
    for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i]
    quiet = Math.sqrt(sum / chunk.length) < threshold ? quiet + 1 : 0
    if (quiet > keep) continue
    out.set(chunk, n)
    n += chunk.length
  }
  return out.slice(0, n)
}
