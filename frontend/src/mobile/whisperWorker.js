// Whisper chạy ở luồng riêng: chạy thẳng trên luồng giao diện thì cả màn hình đứng im
let asrPromise = null

async function load() {
  const cdnUrl = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.2/+esm'
  const mod = await import(/* @vite-ignore */ cdnUrl)
  mod.env.allowLocalModels = false
  return mod.pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
    dtype: 'q8',
    progress_callback: (info) => {
      if (info?.status === 'progress') self.postMessage({ progress: Math.round(info.progress || 0) })
    },
  })
}

self.onmessage = async ({ data }) => {
  try {
    asrPromise ||= load()
    const asr = await asrPromise
    const out = await asr(data.slice, data.opts)
    self.postMessage({ text: String(out?.text || '') })
  } catch (err) {
    asrPromise = null
    self.postMessage({ error: String(err?.message || err) })
  }
}
