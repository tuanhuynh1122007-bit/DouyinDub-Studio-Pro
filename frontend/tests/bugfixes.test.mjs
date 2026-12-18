import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const srcFile = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')

// 1. Live Web Audio graph: remounting video/audio elements must reconnect GainNodes
test('liveAudioGraph reconnects new video and audio elements after remount and applies ducking', async () => {
  const { createLiveAudioController } = await import('../src/utils/liveAudioGraph.js')

  const createdSources = []
  class FakeGain {
    constructor() {
      this.gain = {
        value: 1,
        target: null,
        setTargetAtTime(v) {
          this.target = v
          this.value = v
        },
      }
      this.disconnected = false
    }
    connect(dest) {
      return dest
    }
    disconnect() {
      this.disconnected = true
    }
  }
  class FakeAudioContext {
    constructor() {
      this.state = 'running'
      this.currentTime = 1.0
      this.destination = { kind: 'dest' }
    }
    createMediaElementSource(el) {
      const node = { el, connectedTo: null, disconnected: false }
      node.connect = (dest) => {
        node.connectedTo = dest
        return dest
      }
      node.disconnect = () => {
        node.disconnected = true
      }
      createdSources.push(node)
      return node
    }
    createGain() {
      return new FakeGain()
    }
    resume() {
      return Promise.resolve()
    }
  }

  const ctrl = createLiveAudioController(() => new FakeAudioContext())
  const video1 = { id: 'v1', volume: 1 }
  const video2 = { id: 'v2', volume: 1 }
  const dub1 = { id: 'd1', volume: 1, paused: false, pause() { this.paused = true } }
  const dub2 = { id: 'd2', volume: 1, paused: false, pause() { this.paused = true } }

  // Connect initial video
  ctrl.ensureConnected({ videoEl: video1, dubAudioEl: null, previewMode: 'live' })
  assert.equal(createdSources.length, 1)
  assert.equal(createdSources[0].el, video1)

  // Video remounts (new DOM element) & dub audio mounts for the first time
  ctrl.ensureConnected({ videoEl: video2, dubAudioEl: dub1, previewMode: 'live' })
  assert.equal(createdSources.length, 3)
  assert.equal(createdSources[1].el, video2)
  assert.equal(createdSources[2].el, dub1)

  // Apply live mix with auto-ducking while dub is speaking
  ctrl.applyMix({
    mix: { original_volume: 0.4, dub_volume: 1.2, auto_ducking: true, ducking_level: 0.25 },
    isDubSpeaking: true,
    previewMode: 'live',
    videoEl: video2,
    dubAudioEl: dub1,
  })
  assert.ok(Math.abs(createdSources[1].connectedTo.gain.value - 0.1) < 1e-6)
  assert.ok(Math.abs(createdSources[2].connectedTo.gain.value - 1.2) < 1e-6)

  // Dub audio unmounts (e.g. switched to project without dub), then remounts as dub2
  ctrl.ensureConnected({ videoEl: video2, dubAudioEl: null, previewMode: 'live' })
  ctrl.ensureConnected({ videoEl: video2, dubAudioEl: dub2, previewMode: 'live' })
  assert.equal(createdSources.length, 4)
  assert.equal(createdSources[3].el, dub2)

  // Switching to output mode sets video gain to 1.0 and pauses dub
  ctrl.applyMix({
    mix: { original_volume: 0.2, dub_volume: 1.2, auto_ducking: true, ducking_level: 0.25 },
    isDubSpeaking: true,
    previewMode: 'output',
    videoEl: video2,
    dubAudioEl: dub2,
  })
  assert.equal(createdSources[1].connectedTo.gain.value, 1.0)
  assert.equal(dub2.paused, true)
})

// 2. Subtitle overlay layout matches ASS bottom-alignment when pos_y is null (default)
test('computeSubtitleOverlayLayout uses bottom anchor for default ASS position and center anchor for custom pos', async () => {
  const { computeSubtitleOverlayLayout } = await import('../src/utils/subtitleLayout.js')

  const defaultLayout = computeSubtitleOverlayLayout(
    { pos_x: 0.5, pos_y: null, align: 'center', margin_v: 192 },
    1920
  )
  assert.equal(defaultLayout.useCustomPos, false)
  assert.equal(defaultLayout.style.bottom, '10%')
  assert.equal(defaultLayout.style.top, undefined)
  assert.equal(defaultLayout.style.transform, 'translate(-50%, 0%)')

  const customLayout = computeSubtitleOverlayLayout(
    { pos_x: 0.5, pos_y: 0.8, align: 'center', margin_v: 384 },
    1920
  )
  assert.equal(customLayout.useCustomPos, true)
  assert.equal(customLayout.style.top, '80%')
  assert.equal(customLayout.style.bottom, undefined)
  assert.equal(customLayout.style.transform, 'translate(-50%, -50%)')
})

// 3. ControlPanel helpers: single voice fallback uses preset pitch/rate, not hardcoded 0; manual position clears lock_to_blur
test('controlPanelHelpers falls back to preset pitch/rate and clears lock_to_blur on manual position change', async () => {
  const { resolveSingleVoiceParams, buildManualSubtitlePositionPatch } = await import(
    '../src/utils/controlPanelHelpers.js'
  )

  const presets = [
    { id: 'male_deep', gender: 'male', voice_name: 'vi-VN-NamMinhNeural', pitch_hz: -14, rate_pct: -5 },
    { id: 'female_natural', gender: 'female', voice_name: 'vi-VN-HoaiMyNeural', pitch_hz: 0, rate_pct: 0 },
  ]
  const resolved = resolveSingleVoiceParams(
    { dub_mode: 'single', single_preset: 'male_deep', single_pitch_hz: null, single_rate_pct: null },
    presets
  )
  assert.equal(resolved.pitchHz, -14)
  assert.equal(resolved.ratePct, -5)

  const posPatch = buildManualSubtitlePositionPatch({ pos_y: 0.5, margin_v: 960 })
  assert.equal(posPatch.lock_to_blur, false)
  assert.equal(posPatch.pos_y, 0.5)
})

// 4. Active segment helper & stale job guard
test('findActiveSegmentId and shouldApplyJobResult work cleanly', async () => {
  const { findActiveSegmentId, shouldApplyJobResult } = await import('../src/utils/projectWorkflow.js')

  const segs = [
    { id: 's1', start: 0.5, end: 2.0 },
    { id: 's2', start: 3.0, end: 4.5 },
  ]
  assert.equal(findActiveSegmentId(segs, 0.2), null)
  assert.equal(findActiveSegmentId(segs, 1.0), 's1')
  assert.equal(findActiveSegmentId(segs, 3.5), 's2')

  assert.equal(shouldApplyJobResult('p1', 'p1'), true)
  assert.equal(shouldApplyJobResult('p2', 'p1'), false)
  assert.equal(shouldApplyJobResult(null, 'p1'), true)
})

// 5. Structural checks on React components for verified regressions
test('VideoCanvas does not remount video via key={videoSrc} and App does not run 60fps currentTime state', () => {
  const videoCanvasSrc = srcFile('components/VideoCanvas.jsx')
  assert.equal(videoCanvasSrc.includes('key={videoSrc}'), false, 'VideoCanvas must not force-remount <video> via key={videoSrc}')

  const appSrc = srcFile('App.jsx')
  assert.equal(appSrc.includes('const [currentTime, setCurrentTime]'), false, 'App should track activeSegmentId instead of 60fps currentTime')

  // handleRegenerateSegment & handleImportSrt must persist unsaved changes first
  const regenIdx = appSrc.indexOf('const handleRegenerateSegment')
  const regenBlock = appSrc.slice(regenIdx, regenIdx + 600)
  assert.ok(regenBlock.includes('persistProject('), 'handleRegenerateSegment must call persistProject before regenerating')

  const srtIdx = appSrc.indexOf('const handleImportSrt')
  const srtBlock = appSrc.slice(srtIdx, srtIdx + 400)
  assert.ok(srtBlock.includes('persistProject('), 'handleImportSrt must call persistProject before importing SRT')

  // TopBar must not call Date.now() in JSX render
  const topBarSrc = srcFile('components/TopBar.jsx')
  assert.equal(topBarSrc.includes('Date.now()'), false, 'TopBar must use mediaVersion prop instead of Date.now()')
})
