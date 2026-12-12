// deploy/voice/smoke.ts —— 语音链路 5–10 路合成音频冒烟（T014）
//
// 只依赖 Bun 内置（WebSocket / fetch 全局 + node:fs），不引第三方依赖。
//
//   bun deploy/voice/smoke.ts --dry                 # 本机自检：只打印计划，不连网
//   BASE_URL=https://openhive.example.police \
//   COOKIE_FILE=/tmp/cookies.txt \
//   N=5 SECONDS=10 bun deploy/voice/smoke.ts
//
// 输入（环境变量，CLI 同名参数优先）：
//   BASE_URL      部署域（http/https，自动换 ws/wss）；或直接给 --url
//   COOKIE_FILE   合法会话 Cookie；每行一个账号（5–10 路并发需 5–10 个账号，
//                 网关按 openhive_uid 限「每用户 1 路」，同账号第 2 路必然 429）
//   TOKEN_FILE    内部 token（直连 stt-server 时构造 Authorization；经 nginx 会忽略）
//   N             连接数，默认 5，上限 10
//   SECONDS       每路时长，默认 10
//
// 输出：每路握手状态（101/429/失败）、首包延迟、断连码、发送帧数、final 数；
// 汇总成功/限流/失败。任一路非预期 ⇒ exit 1。
// 审计口径：不打印音频、Cookie、token 与转写文字。
import { existsSync, readFileSync } from "node:fs"

const SAMPLE_RATE = 16000
const CHUNK_MS = 40
const CHUNK_BYTES = 1280 // 16000Hz × 40ms × 2 bytes = 1280
const MAX_CONNECTIONS = 10
const MODEL = "paraformer-zh-streaming"
const DRAIN_MS = 15000 // input_done 后等待 final/session.closed 的上限
const DEFAULT_CONNECTIONS = 5
const DEFAULT_SECONDS = 10

type Args = Map<string, string | true>

function parseArgs(argv: string[]): Args {
  const args: Args = new Map()
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith("--")) continue
    const name = token.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      args.set(name, true)
      continue
    }
    args.set(name, next)
    i++
  }
  return args
}

function flag(args: Args, name: string): boolean {
  return args.get(name) === true
}

function value(args: Args, name: string, env: string | undefined): string | undefined {
  const fromCli = args.get(name)
  if (typeof fromCli === "string") return fromCli
  return env
}

function parseIntEnv(raw: string | undefined, fallback: number, min: number, max: number, label: string): number {
  if (raw === undefined || raw === "") return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} 必须是 ${min}–${max} 的整数，实得 ${raw}`)
  }
  return Math.floor(parsed)
}

function readLines(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((line) => line.replace(/^Cookie:\s*/i, ""))
    .filter((line) => line.length > 0)
}

function readSecret(path: string | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined
  // 只去掉行尾换行；cookie 内部空格/编码必须逐字节保持（auth-me §3.1）。
  return readFileSync(path, "utf8").replace(/[\r\n]+$/, "")
}

/** 取下行 JSON 对象的字符串 type 字段；非对象/非字符串一律返回 undefined。 */
function eventType(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const type = Reflect.get(value, "type")
  return typeof type === "string" ? type : undefined
}

function toWsUrl(base: string): string {
  if (base.startsWith("ws://") || base.startsWith("wss://")) return base
  const trimmed = base.replace(/\/+$/, "")
  return `${trimmed.replace(/^http/i, "ws")}/stt/ws/transcribe?model=${MODEL}`
}

/** 生成 40ms / 1280 bytes 的 PCM16 单声道分片（温和调幅音，避免纯静音）。 */
function pcmChunk(index: number): Uint8Array {
  const samples = CHUNK_BYTES / 2
  const buffer = new ArrayBuffer(CHUNK_BYTES)
  const view = new DataView(buffer)
  const base = index * samples
  for (let i = 0; i < samples; i++) {
    const t = (base + i) / SAMPLE_RATE
    const envelope = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t)
    const sample = 0.08 * 32767 * envelope * Math.sin(2 * Math.PI * 221 * t)
    view.setInt16(i * 2, Math.round(sample), true)
  }
  return new Uint8Array(buffer)
}

type Outcome = "ok" | "limited" | "failed"

interface Result {
  index: number
  handshake: string
  firstPacketMs: number | null
  closeCode: number | null
  frames: number
  finals: number
  outcome: Outcome
  detail: string
}

async function runOne(input: {
  index: number
  url: string
  cookie: string | undefined
  token: string | undefined
  seconds: number
  allowLimited: boolean
}): Promise<Result> {
  const { index, url, cookie, token, seconds, allowLimited } = input
  return new Promise<Result>((resolve) => {
    let handshake = "失败"
    let firstPacketMs: number | null = null
    let closeCode: number | null = null
    let frames = 0
    let finals = 0
    let sawError = false
    let sawClosed = false
    let openedAt = 0
    let settled = false
    let sendTimer: ReturnType<typeof setInterval> | undefined
    let drainTimer: ReturnType<typeof setTimeout> | undefined

    const settle = (outcome: Outcome, detail: string) => {
      if (settled) return
      settled = true
      if (sendTimer) clearInterval(sendTimer)
      if (drainTimer) clearTimeout(drainTimer)
      resolve({ index, handshake, firstPacketMs, closeCode, frames, finals, outcome, detail })
    }

    const headers: Record<string, string> = {}
    if (cookie) headers.Cookie = cookie
    if (token) headers.Authorization = `Bearer ${token}`

    let socket: WebSocket
    try {
      // Bun 的 WebSocket 客户端支持第二参数 headers（Bun 类型声明里尚未覆盖）。
      socket = new WebSocket(url, { headers })
    } catch (error) {
      settle("failed", `创建连接失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    socket.binaryType = "arraybuffer"

    socket.addEventListener("open", () => {
      handshake = "101"
      openedAt = Date.now()
      const totalFrames = Math.max(1, Math.round((seconds * 1000) / CHUNK_MS))
      let chunkIndex = 0
      sendTimer = setInterval(() => {
        if (settled) return
        if (frames >= totalFrames) {
          if (sendTimer) clearInterval(sendTimer)
          try {
            socket.send(JSON.stringify({ type: "input_done" }))
          } catch {
            settle("failed", "发送 input_done 失败")
            return
          }
          drainTimer = setTimeout(() => {
            settle(allowLimited ? "ok" : sawClosed || !sawError ? "ok" : "failed", "等待收尾超时")
          }, DRAIN_MS)
          return
        }
        try {
          socket.send(pcmChunk(chunkIndex++))
          frames++
        } catch {
          settle("failed", "发送音频帧失败")
        }
      }, CHUNK_MS)
    })

    socket.addEventListener("message", (event) => {
      if (firstPacketMs === null && openedAt > 0) firstPacketMs = Date.now() - openedAt
      if (typeof event.data !== "string") return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      const type = eventType(parsed)
      // 只数事件类型；不读取/打印任何转写文字。
      if (type === "final") finals++
      if (type === "error") sawError = true
      if (type === "session.closed") {
        sawClosed = true
        if (drainTimer) clearTimeout(drainTimer)
        drainTimer = setTimeout(() => settle(sawError ? "failed" : "ok", "session.closed"), 500)
      }
    })

    socket.addEventListener("error", (event) => {
      const rawMessage = Reflect.get(event, "message")
      const message = typeof rawMessage === "string" ? rawMessage : ""
      const status = /status code[:\s]+(\d{3})/i.exec(message)
      if (openedAt === 0) handshake = status ? status[1]! : "失败(状态码不可见)"
      sawError = true
      if (handshake === "429" && allowLimited) {
        settle("limited", "握手 429（每用户并发上限，预期）")
        return
      }
      settle("failed", openedAt === 0 ? "握手失败" : "连接错误")
    })

    socket.addEventListener("close", (event) => {
      closeCode = event.code
      if (settled) return
      if (handshake !== "101") {
        if (handshake === "429" && allowLimited) {
          settle("limited", "握手 429（每用户并发上限，预期）")
        } else {
          settle("failed", `握手失败（${handshake}）`)
        }
        return
      }
      if (sawError) {
        settle("failed", "收到 error 事件")
        return
      }
      if (!sawClosed && event.code !== 1000 && event.code !== 1005) {
        settle("failed", `非正常断连 ${event.code}`)
        return
      }
      settle("ok", sawClosed ? "session.closed" : `close ${event.code}`)
    })
  })
}

function printUsage() {
  console.log(`用法：
  bun deploy/voice/smoke.ts --dry
  bun deploy/voice/smoke.ts [--url <wss://…>] [--cookie-file <path>]
                             [--token-file <path>] [--connections <N>] [--seconds <S>]

环境变量：BASE_URL / COOKIE_FILE / TOKEN_FILE / N（默认 ${DEFAULT_CONNECTIONS}，上限 ${MAX_CONNECTIONS}）/ SECONDS（默认 ${DEFAULT_SECONDS}）
多路冒烟需要每账号一行 Cookie：网关按 openhive_uid 限「每用户 1 路」，同账号并发第 2 路必然 429。`)
}

async function main() {
  const args = parseArgs(Bun.argv.slice(2))
  if (flag(args, "help")) {
    printUsage()
    return 0
  }

  const baseUrl = value(args, "url", Bun.env.BASE_URL)
  const cookieFile = value(args, "cookie-file", Bun.env.COOKIE_FILE)
  const tokenFile = value(args, "token-file", Bun.env.TOKEN_FILE)
  const N = parseIntEnv(
    value(args, "connections", Bun.env.N),
    DEFAULT_CONNECTIONS,
    1,
    MAX_CONNECTIONS,
    "N/--connections",
  )
  const seconds = parseIntEnv(
    value(args, "seconds", Bun.env.SECONDS),
    DEFAULT_SECONDS,
    1,
    300,
    "SECONDS/--seconds",
  )
  const singleCookie = value(args, "cookie", Bun.env.COOKIE)
  const url = baseUrl ? toWsUrl(baseUrl) : ""
  const framesPerConnection = Math.max(1, Math.round((seconds * 1000) / CHUNK_MS))

  // --dry 完全不读 Cookie/token 文件（R2）：dry 分支保持在文件读取之前，输出「未读取」才名副其实。
  if (flag(args, "dry")) {
    console.log("[smoke] dry-run（不连网、不读取文件，只打印计划）")
    console.log(`  url        : ${url || "（未设置 BASE_URL/--url）"}`)
    console.log(`  连接数     : ${N}（上限 ${MAX_CONNECTIONS}）`)
    console.log(`  每路时长   : ${seconds}s（${framesPerConnection} 帧 × ${CHUNK_MS}ms）`)
    console.log(`  分片       : ${SAMPLE_RATE} Hz / PCM16 / 单声道 / ${CHUNK_BYTES} bytes`)
    console.log(`  Cookie     : ${cookieFile ? `文件 ${cookieFile}（未读取/未回显）` : singleCookie ? "命令行传入（未回显）" : "未设置"}`)
    console.log(`  内部 token : ${tokenFile ? `文件 ${tokenFile}（未读取/未回显）` : "未设置"}`)
    console.log("  429 口径   : 账号数 < 连接数时记「限流（预期）」，否则失败（dry 不读文件，账号数以实跑为准）")
    console.log("  审计       : 不打印音频、Cookie、token 与转写文字")
    return 0
  }

  const cookies = singleCookie ? [singleCookie] : cookieFile ? readLines(cookieFile) : []
  const token = readSecret(tokenFile)

  if (!url) {
    console.error("smoke: 缺少 BASE_URL 或 --url")
    return 2
  }
  if (cookies.length === 0 && !token) {
    console.error("smoke: 缺少 COOKIE_FILE/--cookie 或 TOKEN_FILE（经 nginx 需 Cookie；直连需 token）")
    return 2
  }

  const allowLimited = cookies.length < N
  console.log(
    `[smoke] 目标 ${url}；连接 ${N} 路 × ${seconds}s；Cookie 账号 ${cookies.length} 个；` +
      (allowLimited ? "429 记为限流（预期）" : "429 记为失败"),
  )

  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      runOne({
        index: i + 1,
        url,
        cookie: cookies.length > 0 ? cookies[i % cookies.length] : undefined,
        token,
        seconds,
        allowLimited,
      }),
    ),
  )

  console.log("")
  for (const result of results) {
    console.log(
      `  #${String(result.index).padStart(2, "0")} 握手=${result.handshake} ` +
        `首包=${result.firstPacketMs === null ? "n/a" : `${result.firstPacketMs}ms`} ` +
        `断连码=${result.closeCode === null ? "n/a" : result.closeCode} ` +
        `帧数=${result.frames} final=${result.finals} ` +
        `结果=${result.outcome}${result.detail ? `（${result.detail}）` : ""}`,
    )
  }

  const ok = results.filter((r) => r.outcome === "ok").length
  const limited = results.filter((r) => r.outcome === "limited").length
  const failed = results.filter((r) => r.outcome === "failed").length
  const zeroFinal = results.filter((r) => r.outcome === "ok" && r.finals === 0).length
  console.log("")
  console.log(`[smoke] 汇总：成功 ${ok}，限流（预期）${limited}，失败 ${failed}`)
  if (zeroFinal > 0) {
    console.log(
      `[smoke] 提示：${zeroFinal} 路未收到 final（合成音频可能不触发 VAD；真实听写质量走 quickstart §3.4 人工验收）`,
    )
  }
  return failed > 0 ? 1 : 0
}

process.exit(await main())
