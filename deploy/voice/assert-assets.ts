// deploy/voice 部署资产静态断言（T013）
//
// 只使用 node/bun 内置模块（fs / node:path / node:child_process），不依赖 yq，
// 不引入任何第三方依赖。用法（仓库根）：
//
//   bun deploy/voice/assert-assets.ts
//
// 断言覆盖 5 类：
//   1. docker-compose.yaml：stt-server 段存在且无 ports:，secrets: 挂载存在；
//   2. stt/openhive.yaml：逐键存在且值等于 data-model.md §7.3；
//   3. nginx 模板：必需指令齐全（/stt/ WS 的 Origin 403 先于 auth、cookie 限流键、
//      内部头开关、审计格式；/stt/diarization/ 只读 GET 不设 Origin 403），且不配置 location /metrics；
//   4. models.sha256.example：sha256sum 文本格式；真实 models.sha256 不入仓；
//   5. 两个 entrypoint .sh：LF 行尾 + `sh -n` 语法检查（sh 不可用则明确失败）。
//
// 任一失败：逐条打印「哪个文件、缺哪一条」，最后 process.exit(1)。
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "../..")

const failures: string[] = []
let passed = 0

function expect(cond: boolean, file: string, message: string) {
  if (cond) {
    passed++
    console.log(`PASS ${file}: ${message}`)
    return
  }
  failures.push(`${file}: ${message}`)
  console.log(`FAIL ${file}: ${message}`)
}

function read(rel: string): string | null {
  const abs = resolve(ROOT, rel)
  if (!existsSync(abs)) {
    expect(false, rel, "文件不存在")
    return null
  }
  const text = readFileSync(abs, "utf8")
  // 空文件必须报失败：否则调用方 `if (x)` 会静默跳过该文件的全部断言（不计失败）。
  if (text === "") {
    expect(false, rel, "文件存在但为空")
    return null
  }
  return text
}

/**
 * 判某个仓库相对路径是否被 git 跟踪。
 * 返回 true=已跟踪，false=未跟踪，null=git 或仓库不可用（调用方退回 existsSync）。
 * `git ls-files --error-unmatch` 退出码：0 已跟踪、1 未跟踪、128 不在仓库内/工具缺失。
 */
function gitTracked(rel: string): boolean | null {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], {
    cwd: ROOT,
    encoding: "utf8",
  })
  if (result.error || result.status === null) return null
  if (result.status === 0) return true
  if (result.status === 1) return false
  return null
}

function toLines(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
}

/** 取 compose 中某个 service 段（2 空格缩进的服务名，缩进大于 2 的行归入该段）。 */
function serviceBlock(text: string, name: string): string | null {
  const all = toLines(text)
  const pattern = new RegExp(`^ {2}${name}:\\s*$`)
  const start = all.findIndex((line) => pattern.test(line))
  if (start < 0) return null
  const out: string[] = []
  for (let i = start + 1; i < all.length; i++) {
    const line = all[i]!
    if (line.trim() === "") {
      out.push(line)
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent <= 2) break
    out.push(line)
  }
  return out.join("\n")
}

/** 取 nginx `{ ... }` 块内容：header 正则需匹配到左花括号为止。 */
function nginxBlock(text: string, header: RegExp): string | null {
  const match = header.exec(text)
  if (!match) return null
  const open = match.index + match[0].length
  let depth = 1
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++
    else if (text[i] === "}") {
      depth--
      if (depth === 0) return text.slice(open, i)
    }
  }
  return text.slice(open)
}

/** 极简 YAML 标量解析：只支持「缩进 + key: value」，足够校验本任务的扁平配置。 */
function yamlScalars(text: string): Map<string, string> {
  const map = new Map<string, string>()
  const stack: Array<{ indent: number; key: string }> = []
  for (const raw of toLines(text)) {
    const trimmed = raw.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const match = /^(\s*)([^#\s][^:]*?):\s*(.*)$/.exec(raw)
    if (!match) continue
    const indent = match[1]!.length
    const key = match[2]!.trim()
    let value = match[3]!.trim()
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
    const path = [...stack.map((item) => item.key), key].join(".")
    if (value === "") {
      stack.push({ indent, key })
      map.set(path, "")
      continue
    }
    value = value.replace(/\s+#.*$/, "").trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    map.set(path, value)
  }
  return map
}

// ─────────────────────────── 1. docker-compose.yaml ───────────────────────────
const COMPOSE = "deploy/voice/docker-compose.yaml"
const compose = read(COMPOSE)
if (compose) {
  const stt = serviceBlock(compose, "stt-server")
  expect(stt !== null, COMPOSE, "存在 services.stt-server 段")
  if (stt !== null) {
    expect(!/^\s+ports\s*:/m.test(stt), COMPOSE, "[FR-026][FR-058] stt-server 段内不写 ports:（不发布宿主端口）")
    expect(/^\s+secrets\s*:/m.test(stt), COMPOSE, "stt-server 段挂载 secrets:")
    expect(
      /image:\s*openhive\/stt-server:9bd5e41c/.test(stt),
      COMPOSE,
      "[FR-043] 镜像为 openhive/stt-server:9bd5e41c",
    )
    expect(
      /entrypoint:\s*\[\s*"\/bin\/sh"\s*,\s*"\/app\/entrypoint\.sh"\s*\]/.test(stt),
      COMPOSE,
      "entrypoint 指向 /app/entrypoint.sh",
    )
    expect(
      /\.\/models\.sha256:\/app\/models\.sha256:ro/.test(stt),
      COMPOSE,
      "models.sha256 只读挂载",
    )
    expect(
      /\.\/stt\/2pass:\/app\/2pass:ro/.test(stt),
      COMPOSE,
      "[FR-013] 2pass 启动层代码与配置只读挂载到 /app/2pass（不派生新镜像）",
    )
    expect(
      /STT__LIMITS__MAX_SESSION_SECONDS:\s*"10800"/.test(stt),
      COMPOSE,
      "[FR-024] STT__LIMITS__MAX_SESSION_SECONDS=\"10800\"（≥2h 长会话）",
    )
    expect(
      /MODELSCOPE_CACHE:\s*"\/app\/models"/.test(stt),
      COMPOSE,
      "MODELSCOPE_CACHE 指向 /app/models（2pass 模型缓存根）",
    )
  }
  expect(/^ {2}nginx:\s*$/m.test(compose), COMPOSE, "存在 nginx 段")
  expect(
    /^secrets:\s*\n {2}stt_internal_token:\s*\n {4}file:\s*\.\/secrets\/stt_internal_token\.txt/m.test(
      compose,
    ),
    COMPOSE,
    "顶层 secrets.stt_internal_token 指向 ./secrets/stt_internal_token.txt",
  )
  expect(
    /STT_UPSTREAM:\s*"http:\/\/stt-server:8000"/.test(compose),
    COMPOSE,
    "STT_UPSTREAM=http://stt-server:8000",
  )
}

// ─────────────────────────── 2. stt/openhive.yaml ───────────────────────────
const STT_YAML = "deploy/voice/stt/openhive.yaml"
const sttYaml = read(STT_YAML)
if (sttYaml) {
  const values = yamlScalars(sttYaml)
  const expected: Array<[string, string]> = [
    ["vad.kind", "silero"],
    ["vad.model_path", "/app/models/silero_vad.onnx"],
    ["vad.threshold", "0.5"],
    ["endpointing.pre_roll_ms", "300"],
    ["endpointing.min_silence_ms", "500"],
    ["endpointing.max_utterance_ms", "30000"],
    ["stabilizer.min_partials", "2"],
    ["stabilizer.min_stable_ms", "400"],
    ["backends.funasr.type", "funasr"],
    ["backends.funasr.options.model", "/app/models/funasr/paraformer-zh-streaming"],
    ["backends.funasr.options.pool_workers", "16"],
    ["backends.funasr.options.chunk_size", "[0, 10, 5]"],
    ["models.paraformer-zh-streaming", "funasr"],
    ["limits.max_sessions", "24"],
    ["limits.max_session_seconds", "10800"],
    ["limits.audio_queue_chunks", "64"],
    ["limits.audio_overflow_policy", "drop_oldest"],
  ]
  // TDD-001 追溯：配置项对应的 FR 标签（只进断言消息，不参与判定）。
  const FR_TAGS: Record<string, string> = {
    "vad.kind": "[FR-051]",
    "vad.model_path": "[FR-051]",
    "vad.threshold": "[FR-051]",
    "endpointing.pre_roll_ms": "[FR-051]",
    "endpointing.min_silence_ms": "[FR-051]",
    "endpointing.max_utterance_ms": "[FR-051]",
    "backends.funasr.options.pool_workers": "[FR-052]",
    "limits.max_sessions": "[FR-049][FR-053]",
    "limits.max_session_seconds": "[FR-025]",
    "limits.audio_queue_chunks": "[FR-050]",
    "limits.audio_overflow_policy": "[FR-050]",
  }
  for (const [key, want] of expected) {
    const got = values.get(key)
    const tag = FR_TAGS[key] ?? ""
    expect(
      got === want,
      STT_YAML,
      `${tag}${tag ? " " : ""}${key} = ${want}${got === want ? "" : `（实得 ${got ?? "缺失"}）`}`,
    )
  }
  expect(
    !/^\s*auth\s*:/m.test(sttYaml),
    STT_YAML,
    "不硬编码 auth.tokens（token 只经 secret/env 注入）",
  )
}

// ─────────────── 2b. 2pass 启动层与 cam++ / 长会话配置（031） ───────────────
const TWOPASS_DIR = "deploy/voice/stt/2pass"
const twopassLaunch = read(`${TWOPASS_DIR}/stt_2pass.py`)
for (const rel of [
  `${TWOPASS_DIR}/diarization.py`,
  `${TWOPASS_DIR}/zh_numbers.py`,
  `${TWOPASS_DIR}/speaker_diarization.py`,
  `${TWOPASS_DIR}/wespeaker_model.py`,
]) read(rel)
if (twopassLaunch) {
  expect(
    /DiarizationMiddleware/.test(twopassLaunch),
    `${TWOPASS_DIR}/stt_2pass.py`,
    "入口用 DiarizationMiddleware 包装 ASGI 应用",
  )
}
const TWOPASS_YAML = `${TWOPASS_DIR}/configs/2pass.yaml`
const twopassYaml = read(TWOPASS_YAML)
if (twopassYaml) {
  const values = yamlScalars(twopassYaml)
  expect(
    values.get("backends.funasr.type") === "funasr-2pass",
    TWOPASS_YAML,
    "backends.funasr.type = funasr-2pass",
  )
  expect(
    values.get("backends.funasr.options.spk_model") === "cam++",
    TWOPASS_YAML,
    "[FR-013] backends.funasr.options.spk_model = cam++（说话人 embedding）",
  )
  expect(
    values.get("backends.funasr.options.diarization_model") === "wespeaker",
    TWOPASS_YAML,
    "[FR-013] backends.funasr.options.diarization_model = wespeaker（混合分离，缺资产 fail-open）",
  )
  const limit = Number(values.get("limits.max_session_seconds") ?? NaN)
  expect(
    limit >= 10800,
    TWOPASS_YAML,
    `[FR-024] limits.max_session_seconds ≥ 10800（实得 ${values.get("limits.max_session_seconds") ?? "缺失"}；契约 ≥7200）`,
  )
}

// ─────────────────── 3. nginx 同源前门模板 ───────────────────
const CONF = "deploy/voice/nginx/templates/voice.conf.template"
const conf = read(CONF)
if (conf) {
  expect(!/location\s+\/metrics\b/.test(conf), CONF, "[FR-061] 不配置 location /metrics")
  expect(/map\s+\$http_origin\s+\$voice_origin_ok/.test(conf), CONF, "声明 map $http_origin $voice_origin_ok")
  expect(
    /"\$\{OPENHIVE_ORIGIN\}"\s+1;/.test(conf),
    CONF,
    "Origin 精确匹配 ${OPENHIVE_ORIGIN}（模板占位）",
  )
  expect(
    /map\s+\$cookie_openhive_uid\s+\$voice_user/.test(conf),
    CONF,
    "限流键映射自 $cookie_openhive_uid（鉴权前即可用）",
  )
  expect(
    /limit_conn_zone\s+\$voice_user\s+zone=voice_conn:10m;/.test(conf),
    CONF,
    "limit_conn_zone 以 $voice_user（源自 cookie）为键",
  )
  expect(
    /limit_req_zone\s+\$voice_user\s+zone=voice_req:10m\s+rate=10r\/m;/.test(conf),
    CONF,
    "[FR-024] limit_req_zone 以 $voice_user（源自 cookie）为键",
  )
  expect(/limit_conn_status\s+429;/.test(conf), CONF, "limit_conn_status 429")
  expect(/limit_req_status\s+429;/.test(conf), CONF, "limit_req_status 429")
  expect(/log_format\s+stt_meta\s+'/.test(conf), CONF, "[FR-027] 定义 log_format stt_meta")
  // nginx 在解析 log_format 时就编译其中的变量，未知变量会致 `nginx -t` 失败。
  // 因此 $openhive_user 必须先在 http 层注册（首处 auth_request_set）且早于 log_format。
  const userRegisteredAt = conf.indexOf("auth_request_set $openhive_user $upstream_http_x_user_id;")
  const logFormatAt = conf.indexOf("log_format stt_meta")
  expect(
    userRegisteredAt >= 0 && logFormatAt >= 0 && userRegisteredAt < logFormatAt,
    CONF,
    `$openhive_user 在 log_format 之前注册（auth_request_set@${userRegisteredAt} 须早于 log_format@${logFormatAt}）`,
  )

  const auth = nginxBlock(conf, /location\s+=\s+\/_auth\s*\{/)
  expect(auth !== null, CONF, "存在 location = /_auth")
  if (auth !== null) {
    expect(/\binternal;/.test(auth), CONF, "/_auth 是 internal")
    expect(
      /proxy_pass\s+\$\{OPENHIVE_UPSTREAM\}\/openhive\/auth\/me;/.test(auth),
      CONF,
      "[FR-020] /_auth 转发到 ${OPENHIVE_UPSTREAM}/openhive/auth/me",
    )
    expect(/proxy_pass_request_body\s+off;/.test(auth), CONF, "/_auth 不透传请求体")
    expect(/proxy_set_header\s+Cookie\s+\$http_cookie;/.test(auth), CONF, "/_auth 透传 Cookie")
    expect(
      /proxy_set_header\s+X-Openhive-Voice-Auth\s+"1";/.test(auth),
      CONF,
      "/_auth 注入内部头 X-Openhive-Voice-Auth: 1",
    )
  }

  const stt = nginxBlock(conf, /location\s+\/stt\/\s*\{/)
  expect(stt !== null, CONF, "存在 location /stt/")
  if (stt !== null) {
    expect(
      /if\s*\(\$voice_origin_ok\s*=\s*0\)\s*\{\s*return\s+403;\s*\}/.test(stt),
      CONF,
      "[FR-019] /stt/ 在 rewrite 阶段先判 Origin：if ($voice_origin_ok = 0) return 403",
    )
    expect(/limit_conn\s+voice_conn\s+1;/.test(stt), CONF, "[FR-023] /stt/ limit_conn voice_conn 1")
    expect(
      /limit_req\s+zone=voice_req\s+burst=5\s+nodelay;/.test(stt),
      CONF,
      "/stt/ limit_req zone=voice_req burst=5 nodelay",
    )
    expect(/auth_request\s+\/_auth;/.test(stt), CONF, "[FR-018] /stt/ auth_request /_auth")
    expect(
      /auth_request_set\s+\$openhive_user\s+\$upstream_http_x_user_id;/.test(stt),
      CONF,
      "/stt/ auth_request_set 取 X-User-Id",
    )
    expect(
      /proxy_pass\s+\$\{STT_UPSTREAM\}\/;/.test(stt),
      CONF,
      "/stt/ proxy_pass ${STT_UPSTREAM}/（剥掉 /stt/ 前缀）",
    )
    expect(
      /proxy_set_header\s+Authorization\s+"Bearer\s+\$\{STT_INTERNAL_TOKEN\}";/.test(stt),
      CONF,
      "[FR-021] /stt/ 注入内部 Bearer（覆盖客户端值）",
    )
    expect(/proxy_read_timeout\s+300s;/.test(stt), CONF, "[FR-071] /stt/ proxy_read_timeout 300s（半开兜底）")
    expect(
      /access_log\s+\/var\/log\/nginx\/stt-access\.log\s+stt_meta;/.test(stt),
      CONF,
      "/stt/ 使用 stt_meta 审计格式",
    )
  }

  const diar = nginxBlock(conf, /location\s+\/stt\/diarization\/\s*\{/)
  expect(diar !== null, CONF, "存在 location /stt/diarization/（说话人分离查询独立入口）")
  const diarAt = conf.search(/location\s+\/stt\/diarization\/\s*\{/)
  const sttAt = conf.search(/location\s+\/stt\/\s*\{/)
  expect(
    diarAt >= 0 && sttAt >= 0 && diarAt < sttAt,
    CONF,
    "/stt/diarization/ 位于 /stt/ 之前（最长前缀匹配同时明确顺序）",
  )
  if (diar !== null) {
    // 浏览器同源 GET（fetch credentials:"same-origin"）不发送 Origin 头；若在此套 Origin 403，
    // 生产环境所有说话人分离查询都会 403。只读且已鉴权的 GET 不设 Origin 门；WS /stt/ 仍需 Origin。
    expect(
      !/\$voice_origin_ok/.test(diar) && !/return\s+403;/.test(diar),
      CONF,
      "[031] /stt/diarization/ 不设 Origin 403 门（浏览器同源 GET 不带 Origin；保留 auth_request/Bearer/限流/审计）",
    )
    expect(
      !/limit_conn\s+voice_conn\s+1;/.test(diar),
      CONF,
      "[FR-023] /stt/diarization/ 不套 /stt/ 的单连接限流（浏览器 WS 关闭握手期间查询不撞 429）",
    )
    expect(
      /limit_conn\s+voice_diarization_conn\s+\d+;/.test(diar),
      CONF,
      "/stt/diarization/ 使用独立连接限流桶 voice_diarization_conn",
    )
    expect(
      /limit_req\s+zone=voice_diarization_req\s+burst=\d+\s+nodelay;/.test(diar),
      CONF,
      "/stt/diarization/ 使用独立请求限流桶 voice_diarization_req",
    )
    expect(/auth_request\s+\/_auth;/.test(diar), CONF, "/stt/diarization/ auth_request /_auth")
    expect(
      /auth_request_set\s+\$openhive_user\s+\$upstream_http_x_user_id;/.test(diar),
      CONF,
      "/stt/diarization/ auth_request_set 取 X-User-Id",
    )
    expect(
      /proxy_pass\s+\$\{STT_UPSTREAM\}\/diarization\/;/.test(diar),
      CONF,
      "/stt/diarization/ proxy_pass ${STT_UPSTREAM}/diarization/（映射到上游 /diarization/）",
    )
    expect(
      /proxy_set_header\s+Authorization\s+"Bearer\s+\$\{STT_INTERNAL_TOKEN\}";/.test(diar),
      CONF,
      "[FR-021] /stt/diarization/ 注入内部 Bearer（覆盖客户端值）",
    )
    expect(
      /access_log\s+\/var\/log\/nginx\/stt-access\.log\s+stt_meta;/.test(diar),
      CONF,
      "/stt/diarization/ 使用 stt_meta 审计格式",
    )
  }
  expect(
    /limit_conn_zone\s+\$voice_user\s+zone=voice_diarization_conn:10m;/.test(conf),
    CONF,
    "limit_conn_zone voice_diarization_conn 以 $voice_user（源自 cookie）为键",
  )
  expect(
    /limit_req_zone\s+\$voice_user\s+zone=voice_diarization_req:10m\s+rate=\d+r\/m;/.test(conf),
    CONF,
    "limit_req_zone voice_diarization_req 以 $voice_user（源自 cookie）为键",
  )

  const openhive = nginxBlock(conf, /location\s+\/openhive\/\s*\{/)
  expect(openhive !== null, CONF, "存在 location /openhive/")
  if (openhive !== null) {
    expect(
      /proxy_set_header\s+X-Openhive-Voice-Auth\s+"";/.test(openhive),
      CONF,
      "/openhive/ 剥掉客户端自带的 X-Openhive-Voice-Auth",
    )
    expect(!/auth_request/.test(openhive), CONF, "/openhive/ 不套 auth_request（避免递归）")
    expect(
      /proxy_pass\s+\$\{OPENHIVE_UPSTREAM\};/.test(openhive),
      CONF,
      "/openhive/ 反向代理到 ${OPENHIVE_UPSTREAM}",
    )
  }

  expect(/location\s+\/\s*\{/.test(conf), CONF, "存在 SPA location /")
}

// ─────────────────────── 4. models.sha256.example ───────────────────────
const MODELS_EXAMPLE = "deploy/voice/models.sha256.example"
const MODELS_SHA = "deploy/voice/models.sha256"
const modelsShaTracked = gitTracked(MODELS_SHA)
if (modelsShaTracked === null) {
  // fail-closed：git/仓库不可用时退回文件存在性判定。
  expect(
    !existsSync(resolve(ROOT, MODELS_SHA)),
    MODELS_SHA,
    "真实哈希文件不入仓（git 不可用，退回 existsSync：仓库内不得存在该文件）",
  )
} else {
  expect(
    !modelsShaTracked,
    MODELS_SHA,
    "真实哈希文件不被 git 跟踪（判据：git ls-files --error-unmatch 退出码非 0；目标机本地生成的文件允许存在）",
  )
}
const modelsExample = read(MODELS_EXAMPLE)
if (modelsExample) {
  const rows = toLines(modelsExample)
  const data = rows.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
  expect(data.length >= 4, MODELS_EXAMPLE, "至少 4 行 <64 hex>  <相对路径> 样例")
  const bad = data.filter((line) => !/^[0-9a-f]{64} {2}\S+$/.test(line))
  expect(
    bad.length === 0,
    MODELS_EXAMPLE,
    `每行形如 <64 hex>  <相对路径>${bad.length === 0 ? "" : `（不合规：${bad.join(" | ")}）`}`,
  )
  expect(rows.some((line) => line.trim().startsWith("#")), MODELS_EXAMPLE, "含注释说明（非真实哈希）")
  expect(
    modelsExample.includes("funasr/paraformer-zh-streaming/model.pt"),
    MODELS_EXAMPLE,
    "样例含 FunASR 模型相对路径",
  )
  expect(modelsExample.includes("silero_vad.onnx"), MODELS_EXAMPLE, "样例含 silero_vad.onnx")
  expect(
    modelsExample.includes(
      "models/iic/speech_campplus_sv_zh-cn_16k-common/campplus_cn_common.bin",
    ),
    MODELS_EXAMPLE,
    "[FR-013] 样例含 cam++ 模型相对路径（speech_campplus_sv_zh-cn_16k-common/campplus_cn_common.bin）",
  )
}

// ─────────────────────── 5. 两个 entrypoint（LF + sh -n） ───────────────────────
const SCRIPTS = ["deploy/voice/entrypoint.sh", "deploy/voice/nginx/entrypoint.sh"]
for (const rel of SCRIPTS) {
  const text = read(rel)
  if (!text) continue
  expect(!text.includes("\r"), rel, "LF 行尾（无 CR，Windows 上不写 CRLF）")
  expect(/^set -eu$/m.test(text), rel, "包含 set -eu")
  expect(/\[ -n "\$TOKEN" \]/.test(text), rel, "[FR-022] token 为空则拒绝启动")
  if (rel === "deploy/voice/entrypoint.sh") {
    expect(/TOKEN_FILE=\/run\/secrets\/stt_internal_token/.test(text), rel, "从 /run/secrets/stt_internal_token 读 token")
    expect(/export STT__AUTH__TOKENS=/.test(text), rel, "导出 STT__AUTH__TOKENS")
    expect(/\/app\/models\.sha256/.test(text), rel, "启动前逐文件校验 models.sha256")
    expect(
      /exec python3 \/app\/2pass\/stt_2pass\.py --config \/app\/2pass\/configs\/2pass\.yaml --host 0\.0\.0\.0/.test(
        text,
      ),
      rel,
      "[FR-013] 模型校验后 exec 2pass 启动层（/app/2pass/stt_2pass.py + 2pass.yaml + 0.0.0.0）",
    )
    // cam++ 硬闸门：必须完整保留守卫表达式，且在 sys.exit(1) 与 exec 之前
    // （防止「if spk_model and False ...」这类文本仍在、逻辑被短路却假绿）。
    const camppGate =
      /if spk_model and spk_model\.lower\(\) not in \("null", "~", "none", "false"\):[\s\S]*?if not any\(rel == campp or rel\.endswith\("\/" \+ campp\) for rel in checked\):[\s\S]*?bad\.append\(/.test(
        text,
      ) && /speech_campplus_sv_zh-cn_16k-common\/campplus_cn_common\.bin/.test(text)
    const camppGateAt = text.search(/if spk_model and spk_model\.lower\(\) not in/)
    const exitAt = text.indexOf("sys.exit(1)")
    const execAt = text.indexOf("exec python3 /app/2pass/stt_2pass.py")
    expect(
      camppGate,
      rel,
      "[FR-013] spk_model 非空时完整校验表达式要求 models.sha256 含 cam++ 并加入 bad（拒绝启动）",
    )
    expect(
      camppGateAt >= 0 && exitAt > camppGateAt && execAt > exitAt,
      rel,
      `[FR-013] cam++ 校验闸门先于 sys.exit(1) 且先于 exec 2pass 启动层（gate@${camppGateAt}, exit@${exitAt}, exec@${execAt}）`,
    )
  } else {
    expect(/export STT_INTERNAL_TOKEN="\$TOKEN"/.test(text), rel, "导出 STT_INTERNAL_TOKEN 供 envsubst 渲染")
    expect(
      /exec \/docker-entrypoint\.sh nginx -g 'daemon off;'/.test(text),
      rel,
      "exec 官方 /docker-entrypoint.sh（同进程继承 env）",
    )
  }
  const result = spawnSync("sh", ["-n", resolve(ROOT, rel)], { encoding: "utf8" })
  if (result.error) {
    expect(false, rel, `无法执行 sh -n（${result.error.message}）；不静默跳过`)
  } else {
    const stderr = (result.stderr ?? "").trim()
    expect(result.status === 0, rel, `sh -n 通过${result.status === 0 ? "" : `（status=${result.status}，stderr=${stderr}）`}`)
  }
}

// ─────────────────────────── T014 验收工具与交付文档 ───────────────────────────
// 覆盖 deploy/voice/{check.sh,smoke.ts,.env.example,MODELS.md,README.md}。
// 运行期行为（11 项矩阵、真实冒烟）在本机无 nginx/docker，只做静态兜底。
const CHECK_SH = "deploy/voice/check.sh"
const checkSh = read(CHECK_SH)
if (checkSh) {
  expect(!checkSh.includes("\r"), CHECK_SH, "LF 行尾（无 CR，Windows 上不写 CRLF）")
  expect(/^set -euo pipefail$/m.test(checkSh), CHECK_SH, "包含 set -euo pipefail（失败退出）")
  expect(!/set -x/.test(checkSh), CHECK_SH, "不启用运行时命令回显（避免 token 泄露）")
  const markers = new Set<number>()
  for (const match of checkSh.matchAll(/\[(\d{1,2})\/11\]/g)) markers.add(Number(match[1]))
  const missingMarkers: number[] = []
  for (let i = 1; i <= 11; i++) if (!markers.has(i)) missingMarkers.push(i)
  expect(
    missingMarkers.length === 0,
    CHECK_SH,
    `11 项编号标记 [1/11]…[11/11] 齐全${missingMarkers.length === 0 ? "" : `（缺 ${missingMarkers.join(",")}）`}`,
  )
  for (const key of ["BASE_URL", "COOKIE_FILE", "TOKEN_FILE", "STT_HOST", "STT_PORT", "KERNEL_URL"]) {
    expect(checkSh.includes(key), CHECK_SH, `输入走环境变量 ${key}`)
  }
  expect(/--max-time/.test(checkSh), CHECK_SH, "curl 带 --max-time（不无限等待）")
  expect(/未跑/.test(checkSh), CHECK_SH, "运行期项在脚本头部注明本机未跑")
  const result = spawnSync("sh", ["-n", resolve(ROOT, CHECK_SH)], { encoding: "utf8" })
  if (result.error) {
    expect(false, CHECK_SH, `无法执行 sh -n（${result.error.message}）；不静默跳过`)
  } else {
    const stderr = (result.stderr ?? "").trim()
    expect(result.status === 0, CHECK_SH, `sh -n 通过${result.status === 0 ? "" : `（status=${result.status}，stderr=${stderr}）`}`)
  }

  // ── T014 fix round 1 回归探针 ──────────────────────────────────────────
  // R3：缺 content-type 头时 grep 返回 1，pipefail ⇒ 函数非 0 ⇒ 赋值触发 set -e，
  //     整个 11 项矩阵提前退出（无汇总）。函数必须自行吞掉失败（|| true）。
  const contentFn = /content_type_of\(\)\s*\{([\s\S]*?)\n\}/.exec(checkSh)
  expect(contentFn !== null, CHECK_SH, "存在 content_type_of 函数（R3 回归探针）")
  expect(
    contentFn !== null && /\|\| true/.test(contentFn[1]!),
    CHECK_SH,
    "content_type_of 吞掉 grep 失败（|| true）：缺 content-type 时返回空串而非触发 set -e 早停",
  )
  // R2：第 9 项按审计日志字段内容匹配 cookie 头（cookie:，大小写不敏感），
  //     不得用整行裸词 *Cookie*（User-Agent 含 Cookie 会误报）。
  const check09 = /check_09\(\)\s*\{([\s\S]*?)\n\}/.exec(checkSh)
  expect(check09 !== null, CHECK_SH, "存在 check_09 函数（R2 回归探针）")
  if (check09) {
    expect(!/\*Cookie\*/.test(check09[1]!), CHECK_SH, "第 9 项不按整行裸词 *Cookie* 判定")
    expect(/cookie:/.test(check09[1]!), CHECK_SH, "第 9 项按字段内容匹配 cookie: 头（大小写不敏感）")
  }
  // 注意：skip 行本来就含完整文案，因此还需断言残缺文案「审计日志抽查）」已不存在。
  expect(!checkSh.includes('"审计日志抽查）"'), CHECK_SH, "第 9 项无残缺文案「审计日志抽查）」")
  expect(
    checkSh.includes('"审计日志抽查（8 列 / 无 query / 无 Cookie）"'),
    CHECK_SH,
    "第 9 项失败文案完整（审计日志抽查（8 列 / 无 query / 无 Cookie））",
  )

  // ── 终审 M2/M3：假证据闸（第 7/8/10 项）────────────────────────────
  // 同机执行时探测目标本就不可达，旧逻辑却计 PASS；第 10 项回落 COOKIE_FILE 复用
  // 第 3/5 项已消耗的令牌桶。两者都必须改记 SKIP，不得伪造成通过。
  const gate07 = /check_07\(\)\s*\{([\s\S]*?)\n\}/.exec(checkSh)
  const gate08 = /check_08\(\)\s*\{([\s\S]*?)\n\}/.exec(checkSh)
  expect(gate07 !== null && gate08 !== null, CHECK_SH, "存在 check_07/check_08 函数（假证据闸探针）")
  for (const [name, body] of [
    ["第 7 项", gate07?.[1] ?? ""],
    ["第 8 项", gate08?.[1] ?? ""],
  ] as const) {
    expect(/EXTERNAL_HOST/.test(body), CHECK_SH, `${name}以 EXTERNAL_HOST=1 为证据前提`)
    expect(
      /if \[ "\$EXTERNAL_HOST" != "1" \][\s\S]*?\bskip "\[/.test(body),
      CHECK_SH,
      `${name}未设 EXTERNAL_HOST 时 SKIP（不计 PASS）`,
    )
  }
  const gate10 = /check_10\(\)\s*\{([\s\S]*?)\n\}/.exec(checkSh)
  expect(gate10 !== null, CHECK_SH, "存在 check_10 函数（假证据闸探针）")
  if (gate10) {
    expect(/RATE_COOKIE_FILE_EXPLICIT/.test(gate10[1]!), CHECK_SH, "第 10 项以显式 RATE_COOKIE_FILE 为前提")
    expect(
      /if \[ -z "\$RATE_COOKIE_FILE_EXPLICIT" \][\s\S]*?\bskip "\[/.test(gate10[1]!),
      CHECK_SH,
      "未显式设 RATE_COOKIE_FILE 时 SKIP（不回落 COOKIE_FILE 冒充 PASS）",
    )
  }

  // ── 终审 I-7：SKIP 不得混作全过 ──────────────────────────────────────────
  // 旧结尾只在 FAIL 时 exit 1、SKIP 不进退出码，却无条件打印「11 项矩阵通过」，
  // 与 README/quickstart「SKIP 不计全过」矛盾。SKIP>0 必须 exit 2。
  const skipGateAt = checkSh.indexOf('if [ "$SKIPS" -gt 0 ]')
  expect(skipGateAt >= 0, CHECK_SH, '含 SKIP 闸 if [ "$SKIPS" -gt 0 ]')
  const skipGate = /if \[ "\$SKIPS" -gt 0 \]([\s\S]*?)\bfi\b/.exec(checkSh)
  expect(
    skipGate !== null && /\bexit 2\b/.test(skipGate[1]!),
    CHECK_SH,
    "SKIP 闸分支内 exit 2（存在 SKIP 即未全过）",
  )
  const passMsgAt = checkSh.indexOf("11 项矩阵通过（无 SKIP、无 FAIL）")
  expect(
    skipGateAt >= 0 && passMsgAt > skipGateAt,
    CHECK_SH,
    "「矩阵通过」文案只在 SKIP 闸之后、无 SKIP 无 FAIL 时打印",
  )

  const skipReadme = "deploy/voice/README.md"
  const skipReadmeText = read(skipReadme)
  if (skipReadmeText) {
    expect(
      /SKIP[^\n]*退出码 2|退出码 2[^\n]*SKIP/.test(skipReadmeText) && skipReadmeText.includes("不计入全过"),
      skipReadme,
      "写明 SKIP ⇒ 退出码 2 且不计入全过",
    )
  }
  const skipQuickstart = "docs/superpowers/specs/025-voice-transcription/quickstart.md"
  const skipQuickstartText = read(skipQuickstart)
  if (skipQuickstartText) {
    expect(
      /SKIP[^\n]*退出码 2|退出码 2[^\n]*SKIP/.test(skipQuickstartText) && skipQuickstartText.includes("不计全过"),
      skipQuickstart,
      "写明 SKIP ⇒ 退出码 2 且不计全过",
    )
  }
}

const SMOKE_TS = "deploy/voice/smoke.ts"
const smokeTs = read(SMOKE_TS)
if (smokeTs) {
  const specifiers = [...smokeTs.matchAll(/^\s*import\s+(?:[^"';\n]*?\sfrom\s+)?["']([^"']+)["']/gm)].map((m) => m[1]!)
  const thirdParty = specifiers.filter(
    (spec) => !spec.startsWith("node:") && spec !== "bun" && !spec.startsWith("bun:"),
  )
  expect(
    thirdParty.length === 0,
    SMOKE_TS,
    `只依赖 node:/bun 内置模块${thirdParty.length === 0 ? "" : `（第三方：${thirdParty.join(", ")}）`}`,
  )
  expect(/CHUNK_BYTES\s*=\s*1280/.test(smokeTs), SMOKE_TS, "40ms 分片常量 CHUNK_BYTES = 1280")
  expect(/MAX_CONNECTIONS\s*=\s*10/.test(smokeTs), SMOKE_TS, "并发上限常量 MAX_CONNECTIONS = 10")
  expect(/--dry/.test(smokeTs), SMOKE_TS, "支持 --dry（本机只打印计划、不连网）")
  expect(/16000/.test(smokeTs), SMOKE_TS, "采样率 16000 Hz")
  expect(/input_done/.test(smokeTs), SMOKE_TS, "结束发送 input_done 控制帧")
  // --dry：dry 分支必须在读取 Cookie/token 文件之前，否则输出「未读取」与实际（已读取）不符。
  const dryAt = smokeTs.indexOf('flag(args, "dry")')
  const readCookiesAt = smokeTs.indexOf("readLines(cookieFile)")
  const readTokenAt = smokeTs.indexOf("readSecret(tokenFile)")
  expect(
    dryAt >= 0 && readCookiesAt > dryAt && readTokenAt > dryAt,
    SMOKE_TS,
    "--dry 分支在读 Cookie/token 文件之前（dry 不读文件，输出「未读取」名副其实）",
  )
}

const ENV_EXAMPLE = "deploy/voice/.env.example"
const envExample = read(ENV_EXAMPLE)
if (envExample) {
  for (const key of ["OPENHIVE_ORIGIN", "OPENHIVE_UPSTREAM", "STT__SERVER__PORT"]) {
    expect(new RegExp(`^${key}=`, "m").test(envExample), ENV_EXAMPLE, `包含 ${key}=（与 deployment-config env 表同键）`)
  }
  expect(!/[0-9a-fA-F]{64}/.test(envExample), ENV_EXAMPLE, "不含 64 位 token 值（token 只走 secrets/）")
  expect(
    !/^\s*STT_INTERNAL_TOKEN\s*=/m.test(envExample),
    ENV_EXAMPLE,
    "[FR-059] 不含 STT_INTERNAL_TOKEN= 赋值（内部 token 不进 .env）",
  )
}

const MODELS_MD = "deploy/voice/MODELS.md"
const modelsMd = read(MODELS_MD)
if (modelsMd) {
  expect(modelsMd.includes("models.sha256"), MODELS_MD, "[FR-048] 引用唯一哈希源 models.sha256")
  expect(
    !/\b[0-9a-f]{64}\b/.test(modelsMd),
    MODELS_MD,
    "不含 64 位十六进制哈希（只引用 models.sha256，不复制哈希）",
  )
  expect(/许可|license/i.test(modelsMd), MODELS_MD, "记录来源/许可")
  expect(modelsMd.includes("paraformer-zh-streaming"), MODELS_MD, "记录 FunASR 模型 paraformer-zh-streaming")
  expect(modelsMd.includes("silero"), MODELS_MD, "记录 silero_vad")
  expect(
    /cam\+\+/.test(modelsMd) && modelsMd.includes("speech_campplus_sv_zh-cn_16k-common"),
    MODELS_MD,
    "[FR-013] 记录 cam++ 说话人模型 speech_campplus_sv_zh-cn_16k-common",
  )
  expect(
    modelsMd.includes("campplus_cn_common.bin") &&
      modelsMd.includes("models/iic/speech_campplus_sv_zh-cn_16k-common/"),
    MODELS_MD,
    "[FR-013] 记录 cam++ 模型文件路径示例（MODELSCOPE_CACHE/models/iic/...）",
  )
}

const README_MD = "deploy/voice/README.md"
const readmeMd = read(README_MD)
if (readmeMd) {
  expect(
    /contracts\/nginx-security\.md/.test(readmeMd) && readmeMd.includes("§6"),
    README_MD,
    "引用 contracts/nginx-security.md §6（11 项判据权威来源）",
  )
  expect(readmeMd.includes("check.sh"), README_MD, "引用 check.sh")
  expect(readmeMd.includes("smoke.ts"), README_MD, "引用 smoke.ts")
  expect(readmeMd.includes("MODELS.md"), README_MD, "引用 MODELS.md")
  expect(readmeMd.includes("目标机"), README_MD, "运行期项写明「目标机执行」")
  expect(readmeMd.includes("未跑"), README_MD, "本机跑不了的项如实标注「未跑」")
  expect(
    readmeMd.includes("stt_2pass.py") || readmeMd.includes("stt/2pass"),
    README_MD,
    "[FR-013] 记录 2pass 启动层入口与挂载路径",
  )
  expect(readmeMd.includes("cam++"), README_MD, "[FR-013] 记录 cam++ 说话人模型与长会话验收")
  expect(readmeMd.includes("10800"), README_MD, "[FR-024] 记录长会话上限 10800（≥2h 验收）")
  expect(
    readmeMd.includes("同源 GET") && /不发送 Origin|不带 Origin/.test(readmeMd),
    README_MD,
    "[031] 说明浏览器同源 GET 不发送 Origin、/stt/diarization/ 不做 Origin 403",
  )
  expect(
    readmeMd.includes("nginx -t") && readmeMd.includes("/stt/diarization/sessions/"),
    README_MD,
    "[031] 记录目标机 nginx -t 与 /stt/diarization/ GET 检查命令",
  )
}

// ─────────────────────────── 汇总 ───────────────────────────
console.log("")
if (failures.length > 0) {
  console.log(`断言失败：${failures.length} 项（通过 ${passed} 项）`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log(`全部通过：${passed} 项静态断言`)
console.log("运行期项（docker compose config / 起容器 / 11 项状态码矩阵）本机无 docker/nginx，未跑。")
