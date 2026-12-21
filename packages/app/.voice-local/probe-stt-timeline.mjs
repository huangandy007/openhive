// 临时探针：量「停止 → final → session.closed」的真服务端时间线（不是校对，是它前面那段）。
import { spawn } from "bun"

const 音频 = "D:/project/study/openhive/tmp/stt-servers-voices/12月13日.m4a"
const 秒 = Number(process.env.PROBE_SECONDS ?? 15)

const ff = spawn(["ffmpeg", "-v", "error", "-i", 音频, "-t", String(秒), "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"])
const chunks = []
for await (const b of ff.stdout) chunks.push(Buffer.from(b))
const code = await ff.exited
if (code !== 0) throw new Error(`ffmpeg ${code}`)
const pcm = Buffer.concat(chunks)
console.log("pcm bytes", pcm.length, "≈", (pcm.length / 32000).toFixed(1), "s")

const ws = new WebSocket("ws://127.0.0.1:8002/ws/transcribe?model=paraformer-zh-streaming")
let 停止时刻 = 0
const 最终 = []
const 事件 = []
ws.onopen = async () => {
  const 帧长 = 1280 // 40ms @16k PCM16
  for (let i = 0; i < pcm.length; i += 帧长) {
    ws.send(pcm.subarray(i, Math.min(i + 帧长, pcm.length)))
    await Bun.sleep(40)
  }
  停止时刻 = performance.now()
  ws.send(JSON.stringify({ type: "input_done" }))
  console.log("input_done 已发")
}
ws.onmessage = (e) => {
  const t = performance.now() - 停止时刻
  if (typeof e.data !== "string") return
  const m = JSON.parse(e.data)
  事件.push({ t: Math.round(t), type: m.type })
  if (m.type === "final") {
    最终.push(m.text ?? "")
    console.log(`final  +${Math.round(t)}ms  len=${(m.text ?? "").length}  text=${JSON.stringify(m.text ?? "")}`)
  }
  else if (m.type === "session.closed") {
    console.log(`closed +${Math.round(t)}ms`)
    setTimeout(async () => {
      console.log("事件线", JSON.stringify(事件))
      const fs = await import("node:fs")
      fs.writeFileSync("D:/project/study/openhive/openhive/packages/app/.voice-local/stt-transcript.json", JSON.stringify({ finals: 最终, events: 事件 }, null, 1), "utf-8")
      ws.close()
      process.exit(0)
    }, 200)
  } else console.log(`其他 +${Math.round(t)}ms ${m.type}`)
}
ws.onerror = (e) => {
  console.error("ws error", e.message ?? e)
  process.exit(1)
}
setTimeout(() => {
  console.error("30s 超时未收尾")
  process.exit(1)
}, 90_000)
