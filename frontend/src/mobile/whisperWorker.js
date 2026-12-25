// Whisper chạy ở luồng riêng: chạy thẳng trên luồng giao diện thì cả màn hình đứng im
let asrPromise = null
let Tensor = null

async function load() {
  const cdnUrl = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.2/+esm'
  const mod = await import(/* @vite-ignore */ cdnUrl)
  mod.env.allowLocalModels = false
  Tensor = mod.Tensor
  return mod.pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
    dtype: 'q8',
    progress_callback: (info) => {
      if (info?.status === 'progress') self.postMessage({ progress: Math.round(info.progress || 0) })
    },
  })
}

/** Không báo thứ tiếng thì thư viện mặc định là tiếng Anh rồi bịa lời. Hỏi mô hình một bước xem đang nghe tiếng gì. */
async function detectLanguage(asr, slice) {
  const { input_features } = await asr.processor(slice)
  const cfg = asr.model.generation_config
  const { logits } = await asr.model({
    input_features,
    decoder_input_ids: new Tensor('int64', [BigInt(cfg.decoder_start_token_id)], [1, 1]),
  })
  const score = (lang) => logits.data[cfg.lang_to_id[`<|${lang}|>`]]
  return ['zh', 'ja', 'en', 'ko'].sort((a, b) => score(b) - score(a))[0]
}

self.onmessage = async ({ data }) => {
  try {
    asrPromise ||= load()
    const asr = await asrPromise
    if (data.opts.detect) return self.postMessage({ text: await detectLanguage(asr, data.slice) })
    const out = await asr(data.slice, data.opts)
    self.postMessage({ text: String(out?.text || '') })
  } catch (err) {
    asrPromise = null
    self.postMessage({ error: String(err?.message || err) })
  }
}
