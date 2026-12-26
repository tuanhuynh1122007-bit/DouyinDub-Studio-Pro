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

  // VideoCanvas includes fullscreen, rotation, and double-tap ±10s seek support without remounting <video>
  assert.ok(videoCanvasSrc.includes('toggleFullscreen'), 'VideoCanvas should expose fullscreen toggle')
  assert.ok(videoCanvasSrc.includes('handleRotateFullscreen'), 'VideoCanvas should expose screen rotation toggle')
  assert.ok(videoCanvasSrc.includes('seekByDelta(-10'), 'VideoCanvas should support -10s rewind')
  assert.ok(videoCanvasSrc.includes('seekByDelta(10'), 'VideoCanvas should support +10s fast-forward')
})

// 6. Long marathon sentences auto-split into crisp 1-2 line screen-safe subtitle cards without timestamp overlap
test('splitLongSourceSegmentsMobile and splitOversizedTranslatedSegmentsMobile break full-screen walls into 1-2 line cards', async () => {
  const {
    splitLongSourceSegmentsMobile,
    splitOversizedTranslatedSegmentsMobile,
    countTargetUnits,
  } = await import('../src/mobile/mobileTranslator.js')

  const longSrc = [
    {
      id: 'long1',
      index: 1,
      start: 2.0,
      end: 10.2,
      source_text: '他万万没想到，眼前这个看似普通的少年，竟然就是当年威震三界的九天玄帝，今日一战恐怕在所难免！',
      vi_text: '',
      gender: 'male',
    },
  ]
  const splitSrc = splitLongSourceSegmentsMobile(longSrc)
  assert.ok(splitSrc.length >= 3, `Expected >= 3 short clauses, got ${splitSrc.length}`)
  for (let i = 0; i < splitSrc.length; i++) {
    assert.ok(splitSrc[i].end > splitSrc[i].start)
    if (i > 0) assert.ok(splitSrc[i].start >= splitSrc[i - 1].end)
  }

  const giantTranslated = [
    {
      id: 'tr1',
      index: 1,
      start: 1.0,
      end: 9.6,
      source_text: '他万万没想到眼前这个看似普通的少年竟然就是当年威震三界的九天玄帝今日一战恐怕在所难免',
      vi_text:
        'Hắn vạn lần không ngờ tới thiếu niên nhìn có vẻ bình thường trước mắt này, vậy mà lại chính là Cửu Thiên Huyền Đế từng uy chấn tam giới năm xưa, trận chiến hôm nay e rằng khó lòng tránh khỏi!',
      gender: 'male',
      voice_preset: 'male_story',
      voice_name: 'vi-VN-NamMinhNeural',
    },
  ]
  const splitVi = splitOversizedTranslatedSegmentsMobile(giantTranslated, 'vi')
  assert.ok(splitVi.length >= 3, `Expected >= 3 screen-safe Vietnamese cards, got ${splitVi.length}`)
  for (let i = 0; i < splitVi.length; i++) {
    const words = countTargetUnits(splitVi[i].vi_text, 'vi')
    assert.ok(words <= 17, `Card ${i} still too long (${words} words): ${splitVi[i].vi_text}`)
    assert.equal(splitVi[i].voice_preset, 'male_story')
    if (i > 0) assert.ok(splitVi[i].start >= splitVi[i - 1].end)
  }
})

// 7. Phone landscape rotation must NOT flip isDesktop (unmounting VideoCanvas) or trap z-index below TopBar
test('isDesktopStudioViewport keeps phones in mobile tree across portrait/landscape rotation and avoids z-10 trap', async () => {
  const { isDesktopStudioViewport } = await import('../src/utils/projectWorkflow.js')

  // Phone portrait (393x851) -> mobile
  assert.equal(isDesktopStudioViewport(393, 851, true), false)
  assert.equal(isDesktopStudioViewport(393, 851, false), false)

  // Phone rotated to landscape (851x393, 932x430, even 1080x480 tall phones!) -> MUST stay mobile so VideoCanvas never unmounts!
  assert.equal(isDesktopStudioViewport(851, 393, true), false)
  assert.equal(isDesktopStudioViewport(851, 393, false), false)
  assert.equal(isDesktopStudioViewport(932, 430, true), false)
  assert.equal(isDesktopStudioViewport(1080, 480, true), false)
  assert.equal(isDesktopStudioViewport(1080, 480, false), false)

  // Real laptops & PC monitors (1366x768, 1920x1080) -> desktop 4-pane studio
  assert.equal(isDesktopStudioViewport(1366, 768, false), true)
  assert.equal(isDesktopStudioViewport(1920, 1080, false), true)

  // App.jsx must not trap VideoCanvas inside a relative z-10 container below TopBar (z-30)
  const appSrc = srcFile('App.jsx')
  assert.equal(
    appSrc.includes('relative z-10 flex min-h-0 flex-1'),
    false,
    'App.jsx must not trap fullscreen VideoCanvas inside a z-10 stacking context below TopBar'
  )
})

test('detectTextLanguage matches the backend rules', async () => {
  const { detectTextLanguage } = await import('../src/mobile/mobileTranslator.js')
  assert.equal(detectTextLanguage('In this town, everyone has a guardian angel.'), 'en')
  assert.equal(detectTextLanguage('他说 OK 然后走了'), 'zh')
  assert.equal(detectTextLanguage('お前、何者だ？'), 'ja')
  assert.equal(detectTextLanguage('안녕하세요 여러분'), 'ko')
  assert.equal(detectTextLanguage('OK'), null)
})

test('describeTtsResult names lines without a voice', async () => {
  const { describeTtsResult } = await import('../src/utils/projectWorkflow.js')
  const ok = { index: 1, vi_text: 'Chào', tts_file: 'tts/a.mp3', voice_name: 'vi-VN-HoaiMyNeural' }
  assert.deepEqual(describeTtsResult([ok, { index: 2, vi_text: '...' }]), { ok: true, message: '' })
  const bad = describeTtsResult([ok, { index: 3, vi_text: 'Đi', tts_file: null }])
  assert.equal(bad.ok, false)
  assert.match(bad.message, /1 câu chưa có giọng \(#3\)/)
})

test('mobile Vietnamese line budget matches the backend formula', async () => {
  const { computeSegmentBudget } = await import('../src/mobile/mobileTranslator.js')
  const b = computeSegmentBudget({ start: 0, end: 2.2 }, { start: 2.2, end: 3 }, 'vi')
  assert.deepEqual([b.ideal, b.max], [9, 11])
})

test('mobile re-translation reports lines that failed instead of claiming success', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js')
  const failed = []
  const out = await translateSegmentsMobile({
    segments: [{ id: 'a', index: 1, start: 0, end: 2, source_text: 'See you again tomorrow', vi_text: 'Mai gặp lại nhé' }],
    sourceLanguage: 'en',
    nativeHttp: async () => {
      throw new Error('HTTP 429')
    },
    failed,
  })
  assert.deepEqual(failed, ['a'])
  assert.ok(out[0].vi_text)
})

test('mobile cloud listening splits a short video across four parallel batches', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js')
  const sizes = []
  const segs = await transcribeIslandsMobile({
    islands: Array.from({ length: 40 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 })),
    settings: { gemini_api_key: 'test-key' },
    nativeGeminiAudioBatch: async ({ slices }) => {
      sizes.push(slices.length)
      const out = slices.map((_, idx) => ({ idx, text: `line ${slices[idx].start}` }))
      return { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }) }
    },
  })
  assert.deepEqual(sizes, [10, 10, 10, 10])
  assert.equal(segs.length, 40)
})

test('mobile dubbing retries flaky lines, gives up early on a dead voice and keeps the other voice', async () => {
  const { runTtsRounds } = await import('../src/mobile/ttsRounds.js')
  const calls = []
  const made = new Set()
  const voices = [...Array(30).fill('A'), 'B', 'B', 'B']
  await runTtsRounds({
    voices,
    concurrency: 4,
    skipLine: () => {},
    makeLine: async (i) => {
      calls.push(i)
      const firstTry = calls.filter((x) => x === i).length === 1
      if (voices[i] === 'A' || (i === 31 && firstTry)) return false
      made.add(i)
      return true
    },
  })
  assert.deepEqual([...made].sort(), [30, 31, 32])
  assert.ok(calls.filter((i) => i < 30).length <= 6 + 4)
})

test('mobile shortens long pauses inside a line but keeps the speech', async () => {
  const { shortenInnerPauses } = await import('../src/mobile/audioDsp.js')
  const sr = 1000
  const tone = new Float32Array(500).fill(0.3)
  const pcm = new Float32Array([...tone, ...new Float32Array(1000), ...tone])
  assert.equal(shortenInnerPauses(pcm, sr).length, 1220)
})

test('mobile translation falls back to MyMemory when Google fails', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js')
  const failed = []
  const out = await translateSegmentsMobile({
    segments: [{ id: 'a', index: 1, start: 0, end: 3, source_text: '我们走吧', vi_text: '' }],
    sourceLanguage: 'zh',
    nativeHttp: async ({ url }) => {
      if (!url.includes('mymemory')) throw new Error('HTTP 429')
      return { status: 200, text: JSON.stringify({ responseData: { translatedText: 'Chúng ta đi thôi. "<x id="6"/> ' } }) }
    },
    failed,
  })
  assert.deepEqual(failed, [])
  assert.match(out[0].vi_text, /đi thôi/)
  assert.doesNotMatch(out[0].vi_text, /[<"]/)
})

test('mobile listening with a rejected key fails fast with a clear message', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js')
  let calls = 0
  await assert.rejects(
    transcribeIslandsMobile({
      islands: Array.from({ length: 80 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 })),
      settings: { gemini_api_key: 'bad' },
      nativeGeminiAudioBatch: async () => {
        calls++
        return { status: 400, text: 'API key not valid' }
      },
    }),
    /Khóa Gemini không dùng được/,
  )
  assert.equal(calls, 4)
})

test('mobile offline listening runs in a worker, not on the screen thread', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js')
  const RealWorker = globalThis.Worker
  globalThis.Worker = class {
    postMessage() {
      queueMicrotask(() => this.onmessage({ data: { text: '我们走吧' } }))
    }
    terminate() {}
  }
  try {
    const segs = await transcribeIslandsMobile({
      islands: [{ start: 0, end: 1 }],
      pcm16k: new Float32Array(32000),
      settings: {},
    })
    assert.equal(segs[0].source_text, '我们走吧')
  } finally {
    globalThis.Worker = RealWorker
  }
})

test('transcribeIslandsMobile reports lines lost when Gemini rejects some batches', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js')
  const islands = Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 1 }))
  let missing = 0
  const segs = await transcribeIslandsMobile({
    islands,
    settings: { gemini_api_key: 'k' },
    nativeGeminiAudioBatch: async ({ slices }) =>
      slices[0].start === 0
        ? { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"idx":0,"text":"你好"}]' }] } }] }) }
        : { status: 403, text: 'denied' },
    onMissing: (n) => (missing = n),
  })
  assert.equal(segs.length, 1)
  assert.equal(missing, 30)
})

test('mixFinalAudioTrack gives the same result for 16-bit and float input, with ducking and limiter', async () => {
  const { mixFinalAudioTrack } = await import('../src/mobile/audioDsp.js')
  const i16 = Int16Array.from({ length: 4000 }, (_, i) => Math.round(30000 * Math.sin(i / 7)))
  const f32 = Float32Array.from(i16, (v) => v / 32768)
  const run = (orig, dub) =>
    mixFinalAudioTrack({ originalPcm: orig, dubSegmentsPcm: [{ start: 0.1, pcm: dub }], totalDurationSec: 0.5, sr: 8000, audioMix: { original_volume: 0.9 } })
  const a = run(i16, i16.subarray(0, 800))
  assert.deepEqual(a, run(f32, f32.subarray(0, 800)))
  assert.ok(a.every((v) => Math.abs(v) <= 0.9601))
})

test('transcribeIslandsMobile stops early when Gemini cannot be reached at all', async (t) => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const firstClips = new Set()
  let settled = false
  let loaded = false // mất mạng không được lẳng lặng chuyển cả video sang Whisper
  const run = transcribeIslandsMobile({
    islands: Array.from({ length: 400 }, (_, i) => ({ start: i, end: i + 1 })),
    settings: { gemini_api_key: 'k' },
    loadFallbackPcm: async () => ((loaded = true), new Float32Array(16000)),
    nativeGeminiAudioBatch: async ({ slices }) => {
      firstClips.add(slices[0].start)
      throw new Error('Unable to resolve host')
    },
  }).then(() => null, (e) => e).finally(() => (settled = true))
  for (let i = 0; i < 400 && !settled; i++) {
    for (let k = 0; k < 30; k++) await Promise.resolve()
    t.mock.timers.tick(2000)
  }
  const err = await run
  assert.match(err.message, /Không kết nối được/)
  assert.equal(loaded, false)
  assert.equal(firstClips.size, 4) // 4 lô đầu chạy song song, 8 lô còn lại không được gửi
})

test('transcribeIslandsMobile lazily invokes Whisper fallback when Gemini drops tail batches', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?lazy=1')
  const RealWorker = globalThis.Worker
  globalThis.Worker = class {
    postMessage() {
      queueMicrotask(() => this.onmessage({ data: { text: '救回来的台词' } }))
    }
    terminate() {}
  }
  let loaded = false
  let missing = 0
  try {
    const islands = Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 1 }))
    const segs = await transcribeIslandsMobile({
      islands,
      settings: { gemini_api_key: 'k' },
      loadFallbackPcm: async () => {
        loaded = true
        return new Float32Array(40 * 16000)
      },
      nativeGeminiAudioBatch: async ({ slices }) =>
        slices[0].start === 0
          ? { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"idx":0,"text":"你好"}]' }] } }] }) }
          : { status: 403, text: 'denied' },
      onMissing: (n) => (missing = n),
    })
    assert.equal(loaded, true)
    assert.equal(missing, 0)
    assert.equal(segs.length, 31)
    assert.equal(segs[1].source_text, '救回来的台词')
  } finally {
    globalThis.Worker = RealWorker
  }
})

test('translateSegmentsMobile cross-falls back from Gemini to custom OpenAI-compatible router', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?cross=1')
  const called = []
  const failed = []
  const out = await translateSegmentsMobile({
    segments: [{ id: 's1', index: 1, start: 0, end: 3, source_text: '我们走吧', vi_text: '' }],
    sourceLanguage: 'zh',
    settings: {
      translation_provider: 'auto',
      gemini_api_key: 'g-key',
      openai_api_key: 'o-key',
      openai_base_url: 'https://my-router.example.com/v1',
    },
    nativeHttp: async ({ url }) => {
      called.push(url)
      if (url.includes('generativelanguage')) return { status: 403, text: 'quota disabled' }
      return {
        status: 200,
        text: JSON.stringify({
          choices: [{ message: { content: '[{"id":0,"vi_text":"Chúng ta đi thôi"}]' } }],
        }),
      }
    },
    failed,
  })
  assert.deepEqual(failed, [])
  assert.ok(called.some((u) => u.includes('my-router.example.com')))
  assert.match(out[0].vi_text, /đi thôi/i)
})

test('restoreChosenViVoice restores legacy backup voices and preset id has no typo space', async () => {
  const { restoreChosenViVoice, VOICE_PRESETS_LIST } = await import('../src/mobile/edgeTtsProtocol.js')
  assert.ok(VOICE_PRESETS_LIST.some((p) => p.id === 'zh_female_lively'))
  const restored = restoreChosenViVoice(
    { id: '1', gender: 'male', voice_name: 'en-US-AndrewMultilingualNeural', voice_preset: 'male_story' },
    { default_male_preset: 'male_natural' }
  )
  assert.equal(restored.voice_name, 'vi-VN-NamMinhNeural')
  assert.equal(restored.voice_preset, 'male_story')
})

test('transcribeIslandsMobile reports a bad Gemini key instead of sending every line to Whisper', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?badkey=1')
  let loaded = false
  await assert.rejects(
    transcribeIslandsMobile({
      islands: Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 1 })),
      settings: { gemini_api_key: 'sai' },
      loadFallbackPcm: async () => ((loaded = true), new Float32Array(16000)),
      nativeGeminiAudioBatch: async () => ({ status: 403, text: 'denied' }),
    }),
    /Khóa Gemini không dùng được/
  )
  assert.equal(loaded, false)
})

test('translateSegmentsMobile moves to Gemini when the OpenAI router answers with an HTTP error', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?oaerr=1')
  const out = await translateSegmentsMobile({
    segments: [{ id: 's1', index: 1, start: 0, end: 3, source_text: '我们走吧' }],
    sourceLanguage: 'zh',
    settings: { translation_provider: 'openai', openai_api_key: 'o', gemini_api_key: 'g', openai_base_url: 'https://r.example/v1' },
    nativeHttp: async ({ url }) =>
      url.includes('generativelanguage')
        ? { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"id":0,"vi_text":"Chúng ta đi thôi"}]' }] } }] }) }
        : { status: 500, text: '{"error":"x"}' },
    failed: [],
  })
  assert.match(out[0].vi_text, /đi thôi/i)
})

test('dubPlacements leaves out the old audio of lines that no longer have a dub', async () => {
  const { dubPlacements } = await import('../src/mobile/audioDsp.js')
  const segments = [{ id: 'a', start: 1, tts_file: 'tts/a.wav' }, { id: 'b', start: 2, tts_file: null }, { id: 'c', start: 3, tts_file: 'tts/c.wav' }]
  assert.deepEqual(dubPlacements(segments, { a: '/x/a.wav', b: '/x/b.wav' }), [{ path: '/x/a.wav', start: 1 }])
})

test('transcribeIslandsMobile packs long videos up to 56 clips / 120s audio per batch', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?batchcap=1')
  const sizes = []
  const durs = []
  const islands = Array.from({ length: 240 }, (_, i) => ({ start: i * 3, end: i * 3 + 2.5 }))
  await transcribeIslandsMobile({
    islands,
    settings: { gemini_api_key: 'k' },
    nativeGeminiAudioBatch: async ({ slices }) => {
      sizes.push(slices.length)
      durs.push(slices.reduce((sum, s) => sum + (s.end - s.start), 0))
      const out = slices.map((_, idx) => ({ idx, text: `line ${idx}` }))
      return { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }) }
    },
  })
  assert.ok(sizes.every((n) => n <= 56))
  assert.ok(durs.every((d) => d <= 120.01))
  assert.equal(sizes.reduce((a, b) => a + b, 0), 240)
})

test('transcribeIslandsMobile reports large tail losses (>30 clips) instead of launching whisper-tiny', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?capwhisper=1')
  let loaded = false
  let missing = 0
  const islands = Array.from({ length: 240 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }))
  const segs = await transcribeIslandsMobile({
    islands,
    settings: { gemini_api_key: 'k' },
    loadFallbackPcm: async () => ((loaded = true), new Float32Array(16000)),
    nativeGeminiAudioBatch: async ({ slices }) =>
      slices[0].start === 0
        ? { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"idx":0,"text":"你好"}]' }] } }] }) }
        : { status: 403, text: 'denied' },
    onMissing: (n) => (missing = n),
  })
  assert.equal(segs.length, 1)
  assert.equal(loaded, false)
  assert.equal(missing, 184)
})

test('transcribeIslandsMobile does not split batches on HTTP 429', async (t) => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?nosplit429=1')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const seenSizes = []
  let settled = false
  const islands = Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 1 }))
  const run = transcribeIslandsMobile({
    islands,
    settings: { gemini_api_key: 'k' },
    nativeGeminiAudioBatch: async ({ slices }) => {
      seenSizes.push(slices.length)
      return { status: 429, text: 'RESOURCE_EXHAUSTED PerDay' }
    },
  }).then(() => null, (e) => e).finally(() => (settled = true))
  for (let i = 0; i < 60 && !settled; i++) {
    for (let k = 0; k < 20; k++) await Promise.resolve()
    t.mock.timers.tick(5000)
  }
  await run
  assert.ok(seenSizes.length > 0)
  assert.ok(seenSizes.every((n) => n === 10))
})

test('VideoCanvas avoids hijacking native video audio before dub exists and recovers on playback errors', async () => {
  const src = srcFile('components/VideoCanvas.jsx')
  assert.match(src, /if \(!hasDubPreview && previewMode === 'live'\) return/)
  assert.match(src, /preload="metadata"/)
  assert.match(src, /onError=\{\(\) =>/)
  assert.match(src, /recoverAndPlayVideo/)
  const { findActiveSegmentId } = await import('../src/utils/projectWorkflow.js')
  const big = Array.from({ length: 3000 }, (_, i) => ({ id: `s${i}`, start: i * 1.2, end: i * 1.2 + 1.0 }))
  assert.equal(findActiveSegmentId(big, 2400 * 1.2 + 0.5), 's2400')
  assert.equal(findActiveSegmentId(big, 2400 * 1.2 + 1.1), null)
})

test('transcribeIslandsMobile recovery pass packs up to 48 clips and stops fast on daily quota', async (t) => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?recfast=1')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 })
  const statuses = []
  let recCalls = 0
  let missing = 0
  const islands = Array.from({ length: 240 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }))
  let settled = false
  const run = transcribeIslandsMobile({
    islands,
    settings: { gemini_api_key: 'k' },
    nativeGeminiAudioBatch: async ({ slices }) => {
      if (slices[0].start === 0) {
        return { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"idx":0,"text":"はい"}]' }] } }] }) }
      }
      recCalls++
      return { status: 429, text: 'RESOURCE_EXHAUSTED PerDay' }
    },
    onProgress: (p, m) => statuses.push(`${p}:${m}`),
    onMissing: (n) => (missing = n),
  }).finally(() => (settled = true))
  for (let i = 0; i < 60 && !settled; i++) {
    for (let k = 0; k < 20; k++) await Promise.resolve()
    t.mock.timers.tick(5000)
  }
  const segs = await run
  assert.equal(segs.length, 1)
  assert.equal(missing, 184)
  assert.equal(statuses.some((s) => s.startsWith('81:')), false, 'should skip recovery pass completely on PerDay quota')
  assert.ok(recCalls <= 12, `expected no recovery retries beyond initial 4 batches x 3 models, got ${recCalls}`)
})

test('transcribeIslandsMobile scales 4 -> 6 work-stealing streams and overflows across sibling models in 0ms on HTTP 429', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?turboscale=1')
  // 480 islands x 2.5s = 1200s -> 10 batches of 48 clips (120s each)
  const islands = Array.from({ length: 480 }, (_, i) => ({ start: i * 3, end: i * 3 + 2.5 }))
  let inFlight = 0
  let peakInFlight = 0
  const usedModels = new Set()

  const t0 = Date.now()
  const segs = await transcribeIslandsMobile({
    islands,
    settings: { gemini_api_key: 'k', gemini_model: 'gemini-3.5-flash-lite' },
    nativeGeminiAudioBatch: async ({ modelId, slices }) => {
      usedModels.add(modelId)
      // Simulate first model hitting per-minute 429 on later batches while sibling flash model has quota:
      // must fail over immediately in 0ms without sleeping!
      if (modelId === 'gemini-3.5-flash-lite' && slices[0].start >= 900) {
        return { status: 429, text: '{"error":{"details":[{"retryDelay":"25s"}]}}' }
      }
      inFlight++
      peakInFlight = Math.max(peakInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 15))
      inFlight--
      const out = slices.map((_, idx) => ({ idx, text: `câu ${slices[idx].start}` }))
      return { status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }) }
    },
  })
  const elapsedMs = Date.now() - t0
  assert.equal(segs.length, 480)
  assert.equal(peakInFlight, 6, `expected dynamic scale-up to 6 concurrent streams, got ${peakInFlight}`)
  assert.ok(usedModels.has('gemini-3.5-flash'), 'expected instant failover to sibling gemini-3.5-flash bucket')
  assert.ok(elapsedMs < 1500, `expected zero-sleep multi-model failover (<1.5s), took ${elapsedMs}ms`)
})

test('VideoCanvas and App prevent frozen-video-only-subtitles bug after translation', () => {
  const vcSrc = srcFile('components/VideoCanvas.jsx')
  const appSrc = srcFile('App.jsx')
  const seSrc = srcFile('mobile/standaloneEngine.js')

  // 1. Mobile player container must NEVER use display:none ('hidden') which suspends/destroys WebView video SurfaceLayer
  assert.equal(
    appSrc.includes("mobileTab === 'player' || playerFullscreen ? 'flex min-h-0 flex-1 flex-col' : 'hidden'"),
    false,
    'App.jsx must not hide VideoCanvas with display:none on mobile tab switches'
  )
  assert.match(appSrc, /wakeVideoDecoder/)

  // 2. Standalone APK must keep <video> on native hardware audio/video pipeline and monitor decoded video frames
  assert.match(vcSrc, /videoEl:\s*api\.isStandalone\s*\?\s*null\s*:\s*videoRef\.current/)
  assert.match(vcSrc, /readDecodedVideoFrames/)
  assert.match(vcSrc, /zeroFramesWhileClockRuns/)
  assert.match(vcSrc, /ensurePlayableVideo/)
  assert.match(vcSrc, /translateZ\(0\)/)

  // 3. Standalone Douyin resolver prioritizes H.264 (info.play / play_addr_h264) over ByteVC1 hev1
  assert.match(seSrc, /info\.play \|\| info\.hdplay/)
  assert.match(seSrc, /ensurePlayableVideoNative/)
})

test('a bad Gemini key is reported even when audio clips can be read on the phone', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?badkeyclips=1')
  let clipReads = 0
  await assert.rejects(
    transcribeIslandsMobile({
      islands: Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 1 })),
      settings: { gemini_api_key: 'sai' },
      readWavBatch: async (c) => (clipReads++, c.map(() => '')),
      nativeGeminiAudioBatch: async () => ({ status: 400, text: 'API_KEY_INVALID' }),
    }),
    /Khóa Gemini không dùng được/
  )
  assert.equal(clipReads, 0)
})

test('listening without a key reads a few clips at a time and falls back to the full audio', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?nokeychunks=1')
  const RealWorker = globalThis.Worker
  globalThis.Worker = class {
    postMessage({ slice }) {
      queueMicrotask(() => this.onmessage({ data: { text: `câu ${Math.round(slice[0] * 1000)}` } }))
    }
    terminate() {}
  }
  const islands = Array.from({ length: 40 }, (_, i) => ({ start: i, end: i + 1 }))
  const wavOf = (i) => {
    const buf = Buffer.alloc(44 + 32000)
    buf.writeInt16LE(Math.round((i / 1000) * 32768), 44)
    return buf.toString('base64')
  }
  try {
    const sizes = []
    const segs = await transcribeIslandsMobile({
      islands,
      settings: {},
      readWavBatch: async (c) => (sizes.push(c.length), c.map((x) => wavOf(x.start))),
    })
    assert.deepEqual(sizes, [16, 16, 8])
    assert.deepEqual(segs.map((s) => s.source_text), islands.map((x) => `câu ${x.start}`))

    let loads = 0
    const viaFull = await transcribeIslandsMobile({
      islands,
      settings: {},
      readWavBatch: async () => {
        throw new Error('hỏng')
      },
      loadFallbackPcm: async () => (loads++, new Float32Array(40 * 16000)),
    })
    assert.equal(viaFull.length, 40)
    assert.equal(loads, 1)

    // Không đọc được âm thanh thì phải báo lỗi, không trả về danh sách rỗng
    await assert.rejects(transcribeIslandsMobile({ islands, settings: {} }), /Không đọc được âm thanh/)
  } finally {
    globalThis.Worker = RealWorker
  }
})

test('mergeIntervals sorts and joins overlapping dub lines', async () => {
  const { mergeIntervals } = await import('../src/utils/projectWorkflow.js')
  const input = [[5, 6], [0, 4], [1, 2], [3, 4.5], [8, 9]]
  assert.deepEqual(mergeIntervals(input), [[0, 4.5], [5, 6], [8, 9]])
  assert.deepEqual(input[1], [0, 4])
  assert.deepEqual(mergeIntervals([]), [])
})

test('media from the phone media server is loaded with CORS wherever pixels or samples are read', () => {
  const vc = srcFile('components/VideoCanvas.jsx')
  const dubAudio = vc.slice(vc.indexOf('ref={dubAudioRef}'), vc.indexOf('mediaUrls.dubPreview('))
  assert.match(dubAudio, /crossOrigin="anonymous"/)
  const engine = srcFile('mobile/standaloneEngine.js')
  const probe = engine.slice(engine.indexOf('async function probeVideoAndCreateThumbnail'), engine.indexOf('toDataURL('))
  assert.ok(probe.indexOf("video.crossOrigin = 'anonymous'") > 0)
  assert.ok(probe.indexOf('video.crossOrigin') < probe.indexOf('video.src ='))
})


const lines = (prefix, rows) =>
  rows.map(([start, end, source_text], i) => ({ id: `${prefix}${i}`, index: i + 1, start, end, source_text }))

test('phone keeps every caption line when captions match the speech', async () => {
  const { captionsFirst, captionsMatchSpeech, bareText } = await import('../src/mobile/mobileTranslator.js')
  assert.equal(bareText('你好，Tôi！ 3'), '你好tôi3') // \W của JavaScript từng xóa sạch chữ Hán ở đây
  const captions = lines('o', [
    [0, 1, '你换新手机了'], [1, 2, '旧的卖转转了吗'], [2.2, 3.2, '我对比过了'], [3.2, 4.4, '他家价格真挺公道的'],
    [6, 8, '五色灵果换灵片换火麟'], [9, 11.4, '这么快就熟悉了山海规则'], [15, 16, '夜露古粉'],
  ])
  const heard = lines('a', [
    [0.1, 1.9, '你换新手机了旧的卖转转了吗'], [2.2, 3.1, '我对比过了，'], [3.2, 4.4, '他家价格真挺公道的，'],
    [6.4, 7.9, 'What the fuck?'], [10.6, 11.3, '我吸了山海。'], [12.5, 13.5, '没有字幕的话'],
  ])
  assert.equal(captionsMatchSpeech(heard, captions), true)
  const out = captionsFirst(heard, captions).sort((a, b) => a.start - b.start).map((s) => s.source_text)
  assert.deepEqual(out.filter((t) => t !== '没有字幕的话'), captions.map((c) => c.source_text))
  assert.ok(out.includes('没有字幕的话'))
  const signs = heard.map((a) => ({ ...a, source_text: '照山楼药材铺' }))
  assert.equal(captionsMatchSpeech(heard, signs), false)
  const bilingual = captions.map((c) => ({ ...c, source_text: `${c.source_text} The weather is really nice today` }))
  assert.equal(captionsMatchSpeech(heard, bilingual), false)
})

test('phone asks again alone when a clip carries its neighbours text', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?crowded=1')
  const reply = (rows) => ({ status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(rows) }] } }] }) })
  const asked = []
  const segs = await transcribeIslandsMobile({
    islands: [{ start: 0, end: 1 }, { start: 1.2, end: 2 }, { start: 2.5, end: 4 }],
    settings: { gemini_api_key: 'k' },
    nativeGeminiAudioBatch: async ({ slices }) => {
      asked.push(slices.length)
      return slices.length === 1
        ? reply([{ idx: 0, text: '几位' }])
        : reply([{ idx: 0, text: '你好' }, { idx: 1, text: '我是本地的吧有趣情报自己送上门了' }, { idx: 2, text: '不是本地的吧' }])
    },
  })
  assert.deepEqual(asked, [3, 1])
  assert.deepEqual(segs.map((s) => s.source_text), ['你好', '几位', '不是本地的吧'])
})

test('phone friends style says tôi and cậu, and leaves fixed phrases alone', async () => {
  const { applyPronounsMobile, resolveEffectivePronounsMobile } = await import('../src/mobile/mobileTranslator.js')
  const { TRANSLATION_STYLE_PRESETS } = await import('../src/constants/translationStyles.js')
  const eff = resolveEffectivePronounsMobile({ style: 'friends' }, 'Ngộ Không')
  const preset = TRANSLATION_STYLE_PRESETS.find((p) => p.id === 'friends')
  for (const k of ['first_person', 'first_plural', 'second_person', 'second_plural', 'third_male', 'third_female', 'person_noun']) {
    assert.equal(preset[k], eff[k])
  }
  assert.equal(applyPronounsMobile('Ta biết rõ các ngươi muốn gì', eff), 'Tôi biết rõ các cậu muốn gì')
  assert.equal(applyPronounsMobile('Bạn bè của cậu bé', eff), 'Bạn bè của cậu bé')
  assert.equal(applyPronounsMobile('Ngươi thấy anh ấy chưa?', eff), 'Cậu thấy anh ta chưa?')
})

test('phone trusts the AI pronouns in automatic mode and enforces a chosen style', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?pronounmode=1')
  const run = (translationConfig) =>
    translateSegmentsMobile({
      segments: [{ id: 'a', index: 1, start: 0, end: 3, source_text: '你好吗' }],
      translationConfig,
      settings: { gemini_api_key: 'k' },
      nativeHttp: async () => ({
        status: 200,
        text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"id":0,"vi_text":"Anh có khỏe không, bạn tôi?"}]' }] } }] }),
      }),
    })
  assert.equal((await run({}))[0].vi_text, 'Anh có khỏe không, bạn tôi?')
  assert.equal((await run({ style: 'xuanhuan' }))[0].vi_text, 'Anh có khỏe không, ngươi ta?')
})

// ---------------------------------------------------------------------------
// Tiếng Nhật
// ---------------------------------------------------------------------------
const geminiReply = (rows) => ({
  status: 200,
  text: JSON.stringify({ candidates: [{ content: { parts: [{ text: typeof rows === 'string' ? rows : JSON.stringify(rows) }] } }] }),
})

test('phone never cuts a Japanese line in the middle of a word', async () => {
  const { splitLongSourceSegmentsMobile, splitOversizedTranslatedSegmentsMobile, joinBrokenJapaneseMobile } = await import(
    '../src/mobile/mobileTranslator.js'
  )
  const cut = (source_text) =>
    splitLongSourceSegmentsMobile([{ id: 'a', start: 0, end: 6, source_text }]).map((s) => s.source_text)
  assert.deepEqual(cut('もしかしてあの人が持って行ったんじゃないかと思うんだけど'), ['もしかしてあの人が持って行ったんじゃないかと思うんだけど'])
  assert.deepEqual(cut('昨日の夜からずっと雨が降っていたから今日の試合はたぶん中止になると思うんだけどどうかな'), [
    '昨日の夜からずっと雨が降っていたから',
    '今日の試合はたぶん中止になると思うんだけどどうかな',
  ])
  const cards = splitOversizedTranslatedSegmentsMobile(
    [{ id: 'a', start: 0, end: 6, source_text: '我以为你昨天已经把那件事告诉他了', vi_text: '昨日もうあの話を彼に伝えてくれたものだとばかり思っていたのに' }],
    'ja'
  ).map((s) => s.vi_text)
  assert.equal(cards.join(''), '昨日もうあの話を彼に伝えてくれたものだとばかり思っていたのに')
  assert.ok(cards.slice(0, -1).every((c) => /[ぁ-んァ-ン]$/.test(c)))

  const joined = joinBrokenJapaneseMobile([
    { start: 0, end: 1.2, source_text: '私はそれを' },
    { start: 1.4, end: 2.4, source_text: '見ていません。' },
    { start: 2.6, end: 3.4, source_text: '本当です。' },
    { start: 9, end: 10, source_text: '我知道了' },
    { start: 10.01, end: 11, source_text: '走吧' },
  ])
  assert.deepEqual(joined.map((s) => s.source_text), ['私はそれを見ていません。', '本当です。', '我知道了', '走吧'])
  assert.equal(joined[0].end, 2.4)
})

test('everyday words do not turn a video into a costume drama', async () => {
  const { resolveEffectivePronounsMobile } = await import('../src/mobile/mobileTranslator.js')
  const first = (...lines) => resolveEffectivePronounsMobile({}, '', lines.map((source_text) => ({ source_text }))).first_person
  assert.equal(first('今日の天気はいいね', '世界で一番好き', '神社に行こう', 'この技術はすごい'), 'tôi')
  assert.equal(first('今天天气不错', '我知道没办法', '他姓王', '修一下手机'), 'tôi')
  assert.equal(first('本座今日便要渡劫', '师尊，弟子愿往'), 'ta')
})

test('phone listens again to clips the AI left empty, and filters made-up words under music', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?again=1')
  // Câu ở giây 10 bị nhạc cắt làm ba mảnh: nghe riêng chỉ ra mảnh đầu, nghe cả cụm mới đủ
  const whole = 'おかしいな、さっきまでここにあったのに'
  const said = { 0: '昨日は眠れなかった', 3: '本当に大丈夫なの', 6: '早く帰ろうよ', 10: 'おかしい', 20: '小さい声で話してる', 23: 'ご視聴ください', 26: 'ご視聴ください', 29: 'ご視聴ください', 32: '早く帰ろうよ', 35: 'please subscribe to this channel' }
  const asked = []
  const segs = await transcribeIslandsMobile({
    islands: [
      ...[0, 3, 6].map((start) => ({ start, end: start + 1.5 })),
      { start: 10, end: 10.4 },
      { start: 10.5, end: 12, faint: true },
      { start: 12.1, end: 12.4 },
      { start: 15, end: 17 },
      ...[20, 23, 26, 29, 35].map((start) => ({ start, end: start + 1.5, faint: true })),
    ],
    settings: { gemini_api_key: 'k' },
    nativeGeminiAudioBatch: async ({ slices, promptText }) => {
      const strict = /mostly background music/.test(promptText)
      asked.push(`${slices.map((s) => s.start)}${strict ? ' nhỏ' : ''}`)
      const first = asked.length <= 2
      return geminiReply(
        slices.flatMap((s, idx) => (first && s.start === 3 ? [] : [{ idx, text: s.end - s.start > 2.3 ? whole : said[s.start] || '' }]))
      )
    },
  })
  assert.deepEqual(asked, ['0,3,6,10,12.1,15', '10.5,20,23,26,29,35 nhỏ', '3,10,15'])
  assert.deepEqual(segs.map((s) => s.source_text), ['昨日は眠れなかった', '本当に大丈夫なの', '早く帰ろうよ', whole, '小さい声で話してる'])
  assert.deepEqual([segs[3].start, segs[3].end], [10, 12.4])
  assert.ok(segs.every((s) => s.faint === undefined))
})

test('phone keeps the heard words when the text on screen says something else', async () => {
  const { alignAudioWithOcrMobile } = await import('../src/mobile/mobileTranslator.js')
  const heard = [
    { id: 'a', start: 0, end: 2, source_text: '傘を見ませんでしたか' },
    { id: 'b', start: 3, end: 6, source_text: '田中さんはもう帰りましたよ' },
    { id: 'c', start: 7, end: 9, source_text: '明日また来ます' },
  ]
  const shown = [
    { id: 'o1', start: 0, end: 2, source_text: '新発売中キャンペーン' },
    { id: 'o2', start: 3, end: 4.5, source_text: '你有没有看到' },
    { id: 'o3', start: 4.5, end: 6, source_text: '那把红色的伞' },
    { id: 'o4', start: 7, end: 9, source_text: '明日、また来ます！' },
  ]
  assert.deepEqual(alignAudioWithOcrMobile(heard, shown).map((s) => s.source_text), [
    '傘を見ませんでしたか', '田中さんはもう帰りましたよ', '明日、また来ます！',
  ])
})

test('phone translation asks the AI again for missing or half-translated lines before using Google', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?retry=1')
  const prompts = []
  const out = await translateSegmentsMobile({
    segments: [
      { id: 'x1', start: 0, end: 3, source_text: '田中さんはもう帰りました' },
      { id: 'x2', start: 3.2, end: 6, source_text: '本当に見てないんだ' },
      { id: 'x3', start: 6.2, end: 9, source_text: '大丈夫' },
    ],
    settings: { gemini_api_key: 'k' },
    nativeHttp: async ({ url, bodyBase64, body }) => {
      assert.ok(url.includes('generativelanguage'), 'không được gọi máy dịch thường')
      prompts.push(JSON.parse(body ?? Buffer.from(bodyBase64, 'base64').toString('utf8')).contents[0].parts[0].text)
      return prompts.length === 1
        ? geminiReply('[{"id":0,"vi_text":"Tanaka về rồi."},{"id":1,"vi_text":"Tớ 本当 không thấy"},{"id":2,"vi_te')
        : geminiReply([{ id: 1, vi_text: 'Tớ thật sự không thấy.' }, { id: 2, vi_text: 'Không sao.' }, { id: 0, vi_text: 'sai câu' }])
    },
  })
  assert.equal(prompts.length, 2)
  assert.match(prompts[0], /source is Japanese/)
  assert.match(prompts[0], /romaji/)
  assert.deepEqual(out.map((s) => s.vi_text), ['Tanaka về rồi.', 'Tớ thật sự không thấy.', 'Không sao.'])
})

test('phone shortens only the lines that are too long to be spoken in time', async () => {
  const { translateSegmentsMobile, computeSegmentBudget, countTargetUnits } = await import('../src/mobile/mobileTranslator.js?condense=1')
  const segments = [
    { id: 'a', start: 0, end: 1.2, source_text: '早く逃げろ' },
    { id: 'b', start: 1.3, end: 4, source_text: 'もう間に合わないよ' },
  ]
  let sent = ''
  const out = await translateSegmentsMobile({
    segments,
    settings: { gemini_api_key: 'k' },
    nativeHttp: async ({ bodyBase64, body }) => {
      const prompt = JSON.parse(body ?? Buffer.from(bodyBase64, 'base64').toString('utf8')).contents[0].parts[0].text
      if (!/timing editor/.test(prompt)) {
        return geminiReply([{ id: 0, vi_text: 'Mọi người hãy mau chóng chạy trốn khỏi nơi này đi' }, { id: 1, vi_text: 'Không kịp nữa đâu.' }])
      }
      sent = prompt
      return geminiReply([{ id: 0, vi_text: 'Mau chạy đi!' }])
    },
  })
  assert.ok(!sent.includes('間に合わない'))
  assert.deepEqual(out.map((s) => s.vi_text), ['Mau chạy đi!', 'Không kịp nữa đâu.'])
  assert.ok(countTargetUnits(out[0].vi_text, 'vi') <= computeSegmentBudget(segments[0], segments[1], 'vi').max)
})

test('Google is told the real source language, not the one left in the project', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?sl=1')
  const urls = []
  await translateSegmentsMobile({
    segments: [{ id: 'a', start: 0, end: 3, source_text: '大丈夫' }, { id: 'b', start: 3, end: 6, source_text: 'もう帰りましょう' }],
    sourceLanguage: 'zh',
    nativeHttp: async ({ url }) => {
      urls.push(url)
      throw new Error('HTTP 400')
    },
    failed: [],
  }).catch(() => {})
  const google = urls.filter((u) => u.includes('translate.googleapis'))
  assert.ok(google.length && google.every((u) => u.includes('sl=ja')), google[0])
})

test('Japanese line budget follows the measured voice speed', async () => {
  const { computeSegmentBudget } = await import('../src/mobile/mobileTranslator.js')
  const b = computeSegmentBudget({ start: 0, end: 3 }, { start: 3, end: 4 }, 'ja')
  assert.deepEqual([b.ideal, b.max], [17, 20])
})

// ---------------------------------------------------------------------------
// Lời nhạy cảm bị Gemini chặn
// ---------------------------------------------------------------------------
const geminiBlocked = { status: 200, text: JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }) }

test('one blocked line does not spoil the translation of the others', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?blocked=1')
  const segments = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, start: i * 3, end: i * 3 + 2.8, source_text: i === 12 ? '禁句' : `第${i}句话` }))
  const toGoogle = []
  const masked = { 3: 'Đồ ***', 20: 'Đồ kh*n', 22: 'Đồ [bíp]', 24: 'Đ.m nó' } // lần đầu AI che chữ, hỏi lại mới viết đủ
  let calls = 0
  const out = await translateSegmentsMobile({
    segments,
    sourceLanguage: 'zh',
    settings: { gemini_api_key: 'k' },
    nativeHttp: async ({ url, body, bodyBase64 }) => {
      const text = body ?? Buffer.from(bodyBase64, 'base64').toString('utf8')
      if (url.includes('translate.googleapis')) {
        const q = decodeURIComponent(text.slice(2))
        toGoogle.push(q)
        return { status: 200, text: JSON.stringify([[[q.replace('禁句', 'câu nóng')]]]) }
      }
      calls++
      const prompt = JSON.parse(text).contents[0].parts[0].text
      assert.match(prompt, /never censor/)
      if (prompt.includes('禁句')) return geminiBlocked
      return geminiReply([...prompt.matchAll(/"t":"第(\d+)句话","translate":true/g)].map((m) => {
        const hidden = masked[m[1]]
        delete masked[m[1]]
        return { id: Number(m[1]), vi_text: hidden || `Câu số ${m[1]}` }
      }))
    },
  })
  assert.ok(out.every((s, i) => (i === 12 ? /câu nóng/i.test(s.vi_text) : s.vi_text === `Câu số ${i}`)), JSON.stringify(out.map((s) => s.vi_text)))
  assert.equal(toGoogle.length, 1)
  assert.ok(calls <= 20, `${calls} lượt gọi`)
})

test('a blocked clip goes to the on-device listener, the clips around it keep their words', async () => {
  const { transcribeIslandsMobile } = await import('../src/mobile/mobileTranslator.js?blockedclip=1')
  const RealWorker = globalThis.Worker
  const heardOffline = []
  globalThis.Worker = class {
    postMessage({ opts }) {
      heardOffline.push(opts.language)
      queueMicrotask(() => this.onmessage({ data: { text: '聞こえた言葉' } }))
    }
    terminate() {}
  }
  let calls = 0
  let missing = 0
  try {
    const segs = await transcribeIslandsMobile({
      islands: Array.from({ length: 20 }, (_, i) => ({ start: i * 3, end: i * 3 + 1.5 })),
      settings: { gemini_api_key: 'k' },
      loadFallbackPcm: async () => new Float32Array(60 * 16000),
      nativeGeminiAudioBatch: async ({ slices }) => {
        calls++
        return slices.some((s) => s.start === 21)
          ? geminiBlocked
          : geminiReply(slices.map((s, idx) => ({ idx, text: `これは${s.start}番目です。` })))
      },
      onMissing: (n) => (missing = n),
    })
    assert.equal(segs.length, 20)
    assert.equal(segs[7].source_text, '聞こえた言葉')
    assert.deepEqual(heardOffline, ['japanese'])
    assert.equal(missing, 0)
    assert.ok(calls <= 10, `${calls} lượt gọi`)
  } finally {
    globalThis.Worker = RealWorker
  }
})

test('masked words are caught, but a real line saying "I cannot translate" is never left empty', async () => {
  const { isCensored, translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?masked=1')
  for (const hidden of ['Đồ ***', 'Đồ kh*n', 'Đồ [bíp]', 'Đ.m nó', 'vl thật', 'I cannot translate this']) assert.ok(isCensored(hidden), hidden)
  for (const plain of ['Đồ khốn nạn!', 'Mẹ kiếp, cút đi!', 'Đi đường này.', 'Vlad đến rồi.', '3 * 4 = 12', 'Che ô đi.']) assert.ok(!isCensored(plain), plain)

  const out = await translateSegmentsMobile({
    segments: [{ id: 'a', start: 0, end: 3, source_text: '这句话我没法翻译' }],
    sourceLanguage: 'zh',
    settings: { gemini_api_key: 'k' },
    nativeHttp: async ({ url }) =>
      url.includes('translate.googleapis')
        ? { status: 200, text: JSON.stringify([[['Tôi không thể dịch câu này.']]]) }
        : geminiReply([{ id: 0, vi_text: 'Tôi không thể dịch câu này.' }]),
  })
  assert.equal(out[0].vi_text, 'Tôi không thể dịch câu này.')
})

test('VideoCanvas auto-recovers from MEDIA_ERR_SRC_NOT_SUPPORTED (code 4) via in-process stream failover and H.264/AAC sync', () => {
  const vcSrc = srcFile('components/VideoCanvas.jsx')
  const seSrc = srcFile('mobile/standaloneEngine.js')

  // 1. Standalone engine exposes same-origin in-process fallback URL & native metadata probe fallback
  assert.match(seSrc, /sourceVideoInProcess/)
  assert.match(seSrc, /probeMediaFileNative/)

  // 2. VideoCanvas onError switches to in-process stream first, then triggers hardware H.264/AAC sync on code 4 / code 3
  const errIdx = vcSrc.indexOf('onError={() => {')
  assert.ok(errIdx > 0)
  const errBlock = vcSrc.slice(errIdx, errIdx + 2400)
  assert.match(errBlock, /setUseInProcessUrl\(true\)/)
  assert.match(errBlock, /code === 4 \|\| code === 3/)
  assert.match(errBlock, /runCompatTranscode\(/)
})


test('a line the AI answers with only "..." is asked again instead of staying silent', async () => {
  const { translateSegmentsMobile } = await import('../src/mobile/mobileTranslator.js?dots=1')
  let calls = 0
  const failed = []
  const out = await translateSegmentsMobile({
    segments: ['你怎么现在才来', '……', '我等了你三个小时'].map((source_text, i) => ({ id: `s${i}`, start: i * 3, end: i * 3 + 2.5, source_text })),
    sourceLanguage: 'zh',
    settings: { gemini_api_key: 'k' },
    failed,
    nativeHttp: async () => geminiReply([0, 1, 2].map((id) => ({ id, vi_text: calls++ < 3 || id === 1 ? '...' : `Câu số ${id}` }))),
  })
  assert.deepEqual(out.map((s) => s.vi_text), ['Câu số 0', '...', 'Câu số 2'])
  assert.deepEqual(failed, [])
})

test('a converted video that will not play is thrown away, not handed back again', () => {
  const block = srcFile('mobile/standaloneEngine.js').split('async ensurePlayableVideo(')[1].split('async saveProject(')[0]
  assert.ok(block.indexOf('deleteAppPath') > 0 && block.indexOf('deleteAppPath') < block.indexOf('ensurePlayableVideoNative({'))
})
