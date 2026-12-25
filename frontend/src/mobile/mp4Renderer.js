// On-Device Hardware-Accelerated MP4 Renderer for Standalone Android APK
// Renders original video + Blur Boxes (boxblur / frosted_dark / solid) + Burned Subtitles + Auto-Ducked Mixed Audio
// Uses Android Hardware WebCodecs (VideoEncoder H.264 + AudioEncoder AAC) + mp4-muxer,
// with automatic fallback to HTMLCanvasElement.captureStream + MediaRecorder.

import { ArrayBufferTarget, Muxer, StreamTarget } from 'mp4-muxer'
import { uint8ToBase64 } from './audioDsp'

function hexToRgba(hex, alpha = 1) {
  const clean = String(hex || '#000000').replace('#', '')
  const r = parseInt(clean.slice(0, 2) || '00', 16) || 0
  const g = parseInt(clean.slice(2, 4) || '00', 16) || 0
  const b = parseInt(clean.slice(4, 6) || '00', 16) || 0
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`
}

function drawBlurBoxesOnCanvas(ctx, videoEl, blurBoxes, canvasW, canvasH) {
  if (!Array.isArray(blurBoxes)) return
  for (const box of blurBoxes) {
    if (!box || box.enabled === false) continue
    const x = Math.max(0, Math.min(canvasW - 4, Math.round((box.x || 0) * canvasW)))
    const y = Math.max(0, Math.min(canvasH - 4, Math.round((box.y || 0) * canvasH)))
    const w = Math.max(4, Math.min(canvasW - x, Math.round((box.w || 0.2) * canvasW)))
    const h = Math.max(4, Math.min(canvasH - y, Math.round((box.h || 0.1) * canvasH)))

    ctx.save()
    ctx.beginPath()
    ctx.rect(x, y, w, h)
    ctx.clip()

    if (box.mode === 'solid') {
      ctx.fillStyle = hexToRgba(box.color || '#000000', box.opacity ?? 0.92)
      ctx.fillRect(x, y, w, h)
    } else {
      const radiusPx = Math.max(4, Math.round(((box.strength || 20) * canvasH) / 1080))
      ctx.filter = `blur(${radiusPx}px)`
      // Draw slightly expanded region so blur edges never bleed sharp pixels
      const pad = radiusPx * 2
      ctx.drawImage(videoEl, -pad, -pad, canvasW + pad * 2, canvasH + pad * 2)
      ctx.filter = 'none'
      if (box.mode === 'frosted_dark') {
        ctx.fillStyle = hexToRgba(box.color || '#080c18', box.opacity ?? 0.46)
        ctx.fillRect(x, y, w, h)
      }
    }
    ctx.restore()
  }
}

function wrapTextLines(ctx, text, maxWidth) {
  const paragraphs = String(text || '').split('\n')
  const lines = []
  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) continue
    // CJK character-level wrapping vs space-separated wrapping
    const isSpaceLang = /\s/.test(trimmed)
    const tokens = isSpaceLang ? trimmed.split(/\s+/) : Array.from(trimmed)
    let cur = ''
    for (const tok of tokens) {
      const candidate = cur ? (isSpaceLang ? `${cur} ${tok}` : `${cur}${tok}`) : tok
      if (ctx.measureText(candidate).width > maxWidth && cur) {
        lines.push(cur)
        cur = tok
      } else {
        cur = candidate
      }
    }
    if (cur) lines.push(cur)
  }
  return lines
}

function findSegmentBinary(sortedSegments, tSec) {
  let lo = 0
  let hi = sortedSegments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = sortedSegments[mid]
    if (tSec < s.start) {
      hi = mid - 1
    } else if (tSec > s.end) {
      lo = mid + 1
    } else {
      return s
    }
  }
  return null
}

function drawSubtitleOnCanvas(ctx, sortedSegments, style, tSec, canvasW, canvasH) {
  if (!style || style.enabled === false || !Array.isArray(sortedSegments) || !sortedSegments.length) return
  const active = findSegmentBinary(sortedSegments, tSec)
  if (!active) return
  const text = String(active.vi_text || active.source_text || '').trim()
  if (!text) return

  // Match PlayResY = project.height (1:1 WYSIWYG parity with VideoCanvas & FFmpeg ASS renderer!)
  const refH = Math.max(16, canvasH)
  const scale = canvasH / refH
  const fontSize = Math.max(14, Math.round((style.font_size || 44) * scale))
  const fontWeight = style.bold !== false ? '700' : '500'
  const fontFamily = `"${style.font_name || 'Be Vietnam Pro'}", sans-serif`

  ctx.save()
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`
  ctx.textBaseline = 'middle'

  const maxLineW = canvasW * 0.88
  const lines = wrapTextLines(ctx, text, maxLineW)
  if (!lines.length) {
    ctx.restore()
    return
  }

  const lineH = Math.round(fontSize * 1.32)
  const blockH = lines.length * lineH
  const maxMeasuredW = Math.max(...lines.map((l) => ctx.measureText(l).width))

  const posX = Number.isFinite(style.pos_x) ? style.pos_x : 0.5
  const anchorX = Math.round(posX * canvasW)
  let centerY
  if (typeof style.pos_y === 'number' && Number.isFinite(style.pos_y)) {
    centerY = Math.round(style.pos_y * canvasH)
  } else {
    const marginPx = Math.round(((style.margin_v ?? 140) / refH) * canvasH)
    centerY = Math.round(canvasH - marginPx - blockH * 0.5)
  }
  centerY = Math.max(Math.round(blockH * 0.5 + 12), Math.min(canvasH - Math.round(blockH * 0.5 + 12), centerY))

  const align = style.align || 'center'
  ctx.textAlign = align

  let boxLeft = anchorX - maxMeasuredW * 0.5
  if (align === 'left') boxLeft = anchorX
  else if (align === 'right') boxLeft = anchorX - maxMeasuredW

  if (style.bg_box) {
    const padX = Math.round(fontSize * 0.48)
    const padY = Math.round(fontSize * 0.28)
    const rx = Math.round(boxLeft - padX)
    const ry = Math.round(centerY - blockH * 0.5 - padY)
    const rw = Math.round(maxMeasuredW + padX * 2)
    const rh = Math.round(blockH + padY * 2)
    const rad = Math.round(fontSize * 0.28)

    ctx.fillStyle = hexToRgba('#060913', style.bg_opacity ?? 0.58)
    ctx.beginPath()
    if (ctx.roundRect) {
      ctx.roundRect(rx, ry, rw, rh, rad)
    } else {
      ctx.rect(rx, ry, rw, rh)
    }
    ctx.fill()
  }

  const outlineW = Math.max(0, Math.round((style.outline_width ?? 3) * scale * 1.6))
  const startY = centerY - ((lines.length - 1) * lineH) / 2

  for (let i = 0; i < lines.length; i++) {
    const ly = startY + i * lineH
    if (outlineW > 0) {
      ctx.lineJoin = 'round'
      ctx.miterLimit = 2
      ctx.lineWidth = outlineW
      ctx.strokeStyle = style.outline_color || '#000000'
      ctx.strokeText(lines[i], anchorX, ly)
    }
    ctx.fillStyle = style.primary_color || '#FFFFFF'
    ctx.fillText(lines[i], anchorX, ly)
  }
  ctx.restore()
}

function seekVideoTo(video, timeSec) {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(video.duration || timeSec, timeSec))
    if (Math.abs(video.currentTime - clamped) < 0.004) {
      resolve()
      return
    }
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      video.removeEventListener('seeked', done)
      resolve()
    }
    video.addEventListener('seeked', done, { once: true })
    setTimeout(done, 450)
    video.currentTime = clamped
  })
}

export async function renderMp4OnDevice({
  videoSrcUrl,
  project,
  mixedAudioPcm = null,
  mixedAudioStream = null,
  audioSampleRate = 24000,
  onProgress,
  streamWriter = null,
}) {
  // Compute safe even 1080p/720p dimensions matching original aspect ratio
  const srcW = Math.max(64, project.width || 720)
  const srcH = Math.max(64, project.height || 1280)
  const durationHint = Math.max(1, project.duration || 10)
  // For 10+ minute long videos on mobile, 960p/720p hardware encoding runs ~2.5x faster & cooler while staying crisp on phone screens
  const maxLongEdge = durationHint > 480 ? 960 : 1280
  const downScale = Math.min(1, maxLongEdge / Math.max(srcW, srcH))
  const outW = Math.max(64, Math.floor((srcW * downScale) / 2) * 2)
  const outH = Math.max(64, Math.floor((srcH * downScale) / 2) * 2)
  const fps = Math.min(30, Math.max(15, Math.round(project.fps || 30)))
  const sortedSegments = [...(project.segments || [])].sort((a, b) => a.start - b.start)

  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  video.src = videoSrcUrl

  await new Promise((resolve, reject) => {
    video.onloadeddata = () => resolve()
    video.onerror = () => reject(new Error('Không thể nạp video gốc để kết xuất MP4.'))
  })

  const duration = Math.max(0.5, project.duration || video.duration || 1)
  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d', { alpha: false })

  // Check Hardware WebCodecs H.264 + AAC support (standard on Android Chrome WebView 94+)
  if (typeof window.VideoEncoder !== 'undefined' && typeof window.AudioEncoder !== 'undefined') {
    let chosenCodec = 'avc1.42001f'
    for (const cand of ['avc1.640028', 'avc1.4d0028', 'avc1.42001f', 'avc1.42E01E']) {
      try {
        const sup = await window.VideoEncoder.isConfigSupported({
          codec: cand,
          width: outW,
          height: outH,
          bitrate: 4_500_000,
          framerate: fps,
        })
        if (sup?.supported) {
          chosenCodec = cand
          break
        }
      } catch {
        // try next profile
      }
    }

    const audioSup = await window.AudioEncoder.isConfigSupported({
      codec: 'mp4a.40.2',
      numberOfChannels: 1,
      sampleRate: audioSampleRate,
      bitrate: 128_000,
    }).catch(() => ({ supported: false }))

    if (audioSup?.supported) {
      const totalFramesEst = Math.max(1, Math.ceil(duration * fps))
      const totalAudioSamples = mixedAudioStream?.totalSamples ?? (mixedAudioPcm?.length || 0)
      const totalAudioChunksEst = Math.max(1, Math.ceil(totalAudioSamples / 1024))
      let writeChain = Promise.resolve()
      let target
      let fastStartOpt = 'in-memory'

      if (typeof streamWriter === 'function') {
        await streamWriter({ data: new Uint8Array(0), position: 0, truncate: true })
        target = new StreamTarget({
          chunked: true,
          chunkSize: 2 * 1024 * 1024,
          onData: (data, position) => {
            const copy = new Uint8Array(data)
            writeChain = writeChain.then(() =>
              streamWriter({ data: copy, position, truncate: false })
            )
          },
        })
        fastStartOpt = {
          expectedVideoChunks: totalFramesEst + Math.ceil(duration * 4) + 120,
          expectedAudioChunks: totalAudioChunksEst + 120,
        }
      } else {
        target = new ArrayBufferTarget()
      }

      const muxer = new Muxer({
        target,
        video: { codec: 'avc', width: outW, height: outH },
        audio: { codec: 'aac', numberOfChannels: 1, sampleRate: audioSampleRate },
        fastStart: fastStartOpt,
      })

      let encError = null
      const vEncoder = new window.VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (e) => {
          encError = e
        },
      })
      vEncoder.configure({
        codec: chosenCodec,
        width: outW,
        height: outH,
        bitrate: duration > 480 ? 3_200_000 : 4_500_000,
        framerate: fps,
      })

      const aEncoder = new window.AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (e) => {
          encError = e
        },
      })
      aEncoder.configure({
        codec: 'mp4a.40.2',
        numberOfChannels: 1,
        sampleRate: audioSampleRate,
        bitrate: 128_000,
      })

      // Encode mixed audio track first in 1024-sample AAC frames (streaming chunks keep WebView RAM < 2MB!)
      onProgress?.(12, 'Đang trộn & mã hóa âm thanh AAC Auto-Ducking...')
      const chunkFrames = 1024
      if (mixedAudioStream && typeof mixedAudioStream.readChunk === 'function') {
        const readWin = audioSampleRate * 15
        for (let winOff = 0; winOff < totalAudioSamples; winOff += readWin) {
          const want = Math.min(readWin, totalAudioSamples - winOff)
          const buf = await mixedAudioStream.readChunk(winOff, want)
          if (!buf || !buf.length) break
          for (let off = 0; off < buf.length; off += chunkFrames) {
            if (encError) throw encError
            const slice = buf.subarray(off, Math.min(buf.length, off + chunkFrames))
            const tsUs = Math.round(((winOff + off) / audioSampleRate) * 1_000_000)
            const ad = new window.AudioData({
              format: 'f32',
              sampleRate: audioSampleRate,
              numberOfFrames: slice.length,
              numberOfChannels: 1,
              timestamp: tsUs,
              data: slice,
            })
            aEncoder.encode(ad)
            ad.close()
            if (aEncoder.encodeQueueSize > 32) {
              await new Promise((r) => setTimeout(r, 4))
            }
          }
        }
      } else {
        for (let off = 0; off < mixedAudioPcm.length; off += chunkFrames) {
          if (encError) throw encError
          const slice = mixedAudioPcm.subarray(off, Math.min(mixedAudioPcm.length, off + chunkFrames))
          const tsUs = Math.round((off / audioSampleRate) * 1_000_000)
          const ad = new window.AudioData({
            format: 'f32',
            sampleRate: audioSampleRate,
            numberOfFrames: slice.length,
            numberOfChannels: 1,
            timestamp: tsUs,
            data: slice,
          })
          aEncoder.encode(ad)
          ad.close()
          if (aEncoder.encodeQueueSize > 32) {
            await new Promise((r) => setTimeout(r, 4))
          }
        }
      }
      await aEncoder.flush()
      aEncoder.close()

      // Fast sequential hardware decode via requestVideoFrameCallback for videos > 20s (avoids 36,000 slow GOP seeks!)
      const frameDurUs = Math.round(1_000_000 / fps)
      if (duration > 20 && typeof video.requestVideoFrameCallback === 'function') {
        await seekVideoTo(video, 0)
        let encodedCount = 0
        let lastTsUs = -1
        let lastProgMs = 0

        await new Promise((resolve, reject) => {
          let finished = false
          const finish = () => {
            if (finished) return
            finished = true
            video.pause()
            resolve()
          }

          const onFrame = (_now, meta) => {
            if (finished) return
            if (encError) {
              finished = true
              video.pause()
              reject(encError)
              return
            }

            const tSec = Math.min(duration, Math.max(0, meta?.mediaTime ?? video.currentTime))
            let tsUs = Math.round(tSec * 1_000_000)
            if (tsUs <= lastTsUs) {
              tsUs = lastTsUs + Math.max(1000, Math.round(frameDurUs * 0.5))
            }
            lastTsUs = tsUs

            ctx.drawImage(video, 0, 0, outW, outH)
            drawBlurBoxesOnCanvas(ctx, video, project.blur_boxes, outW, outH)
            drawSubtitleOnCanvas(ctx, sortedSegments, project.subtitle_style, tSec, outW, outH)

            const vf = new window.VideoFrame(canvas, { timestamp: tsUs })
            vEncoder.encode(vf, { keyFrame: encodedCount % (fps * 2) === 0 })
            vf.close()
            encodedCount++

            // Dynamic backpressure: speed up to 2.0x when encoder queue is light, throttle smoothly if busy
            const q = vEncoder.encodeQueueSize
            const desiredRate = q > 12 ? 1.0 : q > 6 ? 1.5 : 2.0
            if (Math.abs(video.playbackRate - desiredRate) > 0.1) {
              try {
                video.playbackRate = desiredRate
              } catch {
                // keep default rate
              }
            }

            const nowMs = performance.now()
            if (nowMs - lastProgMs > 400) {
              lastProgMs = nowMs
              const pct = Math.min(95, Math.round(18 + (tSec / duration) * 76))
              onProgress?.(pct, `Đang xuất MP4 phần cứng tốc độ cao (${pct}%)...`)
            }

            if (video.ended || tSec >= duration - 0.02) {
              finish()
              return
            }
            video.requestVideoFrameCallback(onFrame)
          }

          video.onended = finish
          video.onerror = () => {
            if (!finished) {
              finished = true
              reject(new Error('Lỗi giải mã khung hình khi xuất video.'))
            }
          }
          try {
            video.playbackRate = 2.0
          } catch {
            // fallback 1.0
          }
          video.requestVideoFrameCallback(onFrame)
          video.play().catch((err) => {
            if (!finished) {
              finished = true
              reject(err)
            }
          })
        })
      } else {
        // Frame-exact seek mode for short clips (<= 20s)
        const totalFrames = totalFramesEst
        for (let f = 0; f < totalFrames; f++) {
          if (encError) throw encError
          const tSec = f / fps
          await seekVideoTo(video, tSec)

          ctx.drawImage(video, 0, 0, outW, outH)
          drawBlurBoxesOnCanvas(ctx, video, project.blur_boxes, outW, outH)
          drawSubtitleOnCanvas(ctx, sortedSegments, project.subtitle_style, tSec, outW, outH)

          const vf = new window.VideoFrame(canvas, {
            timestamp: Math.round(tSec * 1_000_000),
            duration: frameDurUs,
          })
          vEncoder.encode(vf, { keyFrame: f % (fps * 2) === 0 })
          vf.close()

          while (vEncoder.encodeQueueSize > 8) {
            await new Promise((r) => setTimeout(r, 5))
          }

          if (f === 0 || f === totalFrames - 1 || f % 10 === 0) {
            const pct = Math.min(95, Math.round(18 + ((f + 1) / totalFrames) * 76))
            onProgress?.(pct, `Đang xuất MP4 phần cứng (${pct}%)...`)
          }
        }
      }

      await vEncoder.flush()
      vEncoder.close()
      muxer.finalize()
      await writeChain

      if (typeof streamWriter === 'function') {
        return {
          streamedToDisk: true,
          bytes: null,
          mimeType: 'video/mp4',
          ext: '.mp4',
        }
      }
      return {
        streamedToDisk: false,
        bytes: new Uint8Array(target.buffer),
        mimeType: 'video/mp4',
        ext: '.mp4',
      }
    }
  }

  // Fallback for older WebViews without WebCodecs: realtime MediaRecorder
  onProgress?.(15, 'Đang xuất video qua trình ghi tích hợp...')
  let fallbackAudioPcm = mixedAudioPcm
  if (!fallbackAudioPcm && mixedAudioStream && typeof mixedAudioStream.readAll === 'function') {
    fallbackAudioPcm = await mixedAudioStream.readAll()
  }
  if (!fallbackAudioPcm) fallbackAudioPcm = new Float32Array(audioSampleRate)
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  const actx = new AudioCtx({ sampleRate: audioSampleRate })
  const audioBuf = actx.createBuffer(1, fallbackAudioPcm.length, audioSampleRate)
  audioBuf.copyToChannel(fallbackAudioPcm, 0)
  const dest = actx.createMediaStreamDestination()
  const bufSrc = actx.createBufferSource()
  bufSrc.buffer = audioBuf
  bufSrc.connect(dest)

  const stream = canvas.captureStream(fps)
  for (const tr of dest.stream.getAudioTracks()) stream.addTrack(tr)

  const mime = MediaRecorder.isTypeSupported('video/mp4')
    ? 'video/mp4'
    : 'video/webm;codecs=vp8,opus'
  const chunks = []
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 })
  rec.ondataavailable = (e) => {
    if (e.data?.size > 0) chunks.push(e.data)
  }

  await seekVideoTo(video, 0)
  rec.start(250)
  bufSrc.start(0)
  await video.play()

  await new Promise((resolve) => {
    const loop = () => {
      if (video.paused || video.ended || video.currentTime >= duration - 0.03) {
        resolve()
        return
      }
      const t = video.currentTime
      ctx.drawImage(video, 0, 0, outW, outH)
      drawBlurBoxesOnCanvas(ctx, video, project.blur_boxes, outW, outH)
      drawSubtitleOnCanvas(ctx, sortedSegments, project.subtitle_style, t, outW, outH)
      const pct = Math.min(94, Math.round(18 + (t / duration) * 75))
      onProgress?.(pct, `Đang ghi video (${pct}%)...`)
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  })

  video.pause()
  bufSrc.stop()
  await new Promise((resolve) => {
    rec.onstop = resolve
    rec.stop()
  })
  await actx.close().catch(() => {})

  const blob = new Blob(chunks, { type: mime })
  const ab = await blob.arrayBuffer()
  return {
    streamedToDisk: false,
    bytes: new Uint8Array(ab),
    mimeType: mime.includes('mp4') ? 'video/mp4' : 'video/webm',
    ext: mime.includes('mp4') ? '.mp4' : '.webm',
  }
}

export { uint8ToBase64 }
