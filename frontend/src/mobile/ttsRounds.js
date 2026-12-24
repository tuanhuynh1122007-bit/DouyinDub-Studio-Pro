// Cùng quy tắc thử lại với backend/services/tts_service.py: một câu lỗi không làm hỏng cả lượt.
export async function runTtsRounds({
  voices,
  makeLine,
  skipLine,
  onDone,
  concurrency = 12, // máy chủ giọng hay treo; đo trên máy tính: 12 luồng không làm tỉ lệ hỏng tăng
  rounds = 4,
  deadAfter = 6, // hỏng từng này câu mà chưa câu nào được -> coi như mất dịch vụ
}) {
  const ok = {}
  const fail = {}
  let pending = voices.map((_, i) => i)
  for (let round = 0; round < rounds && pending.length; round++) {
    const queue = [...pending]
    const failed = []
    const worker = async () => {
      while (queue.length) {
        const i = queue.shift()
        const voice = voices[i]
        if ((fail[voice] || 0) >= deadAfter && !ok[voice]) {
          skipLine(i)
          failed.push(i)
        } else if (await makeLine(i)) {
          ok[voice] = (ok[voice] || 0) + 1
        } else {
          fail[voice] = (fail[voice] || 0) + 1
          failed.push(i)
        }
        onDone?.(round, queue.length)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
    pending = failed.filter((i) => ok[voices[i]]).sort((a, b) => a - b)
  }
}
