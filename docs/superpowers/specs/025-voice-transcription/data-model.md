# Phase 1 · 数据模型（025-voice-transcription）

**Date**: 2026-12-12 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

本文件定义本 feature 的**全部状态与数据结构**：客户端语音状态机、下行事件、预览模型、
身份扩展、限流键、审计字段、部署配置、模型包。
**本 feature 不新增数据库表，不持久化音频或转写内容**（FR-030/FR-047）；转写文字进入输入框后
随会话历史按既有业务数据规则留存。

同一字面量只允许出现在一个模块（`LEARNINGS #002-06`）：状态名与错误码集中在
`packages/app/src/ai-session/voice/types.ts`；线格式字段以 stt-server 为准，前端只读不造。

---

## 1. 客户端语音状态机

### 1.1 状态

```text
idle → requesting_permission → connecting → recording → finalizing → idle
         │                        │            │            │
         └──────── error ←────────┴────────────┴────────────┘
```

| 状态 | 进入条件 | 退出条件 | 预览带 |
|---|---|---|---|
| `idle` | 初始 / 收尾完成 | 点击麦克风且 `enabled && supported` | 不渲染 |
| `requesting_permission` | `getUserMedia` 已调用、未返回 | 授权 → `connecting`；拒绝 → `error` | 不渲染 |
| `connecting` | 已授权、WS 未 `open` | `open` → `recording`；失败/超时 → `error` | 不渲染（按钮呈「连接中」） |
| `recording` | WS `open` 且采集已启动 | 再次点击 → `finalizing`；取消/断流 → `idle`/`error` | 40px 预览带 |
| `finalizing` | 已发 `input_done` | `session.closed` → `idle`；超时/断流 → `idle`/`error` | 40px，显示「正在定稿…」 |
| `error` | 任一失败 | 用户关闭提示/下一次点击 → `idle` | 不渲染 |

### 1.2 迁移表（事件 → 动作）

| 当前 | 事件 | 下一状态 | 副作用 |
|---|---|---|---|
| `idle` | `toggle()` | `requesting_permission` | epoch++；`getUserMedia` |
| `requesting_permission` | 授权成功 | `connecting` | 建 WS（URL 带 `?model=`） |
| `requesting_permission` | 拒绝 / 无设备 | `error` | 文案 `voice.error.permission`；不重试 |
| `connecting` | `onopen` | `recording` | 启动 worklet；开始计时；开始发帧 |
| `connecting` | `onerror` / 握手失败 / 3s 超时 | `error` | 文案 `voice.error.unavailable` |
| `recording` | `toggle()` | `finalizing` | 发 `{"type":"input_done"}`；**停止采集**（保留 WS） |
| `recording` | `partial` | `recording` | 更新预览 |
| `recording` | `final(text)` | `recording` | 立即插入当前光标（空串跳过） |
| `recording` | `error(recoverable=false)` | `error` | 按码提示；关闭 |
| `recording` | `session.closed` | `error` | 异常断流：`voice.error.unavailable` |
| `finalizing` | `final(text)` | `finalizing` | 立即插入当前光标 |
| `finalizing` | `session.closed` | `idle` | 清理；预览带卸载、`session-tools` 还原 |
| `finalizing` | `error(timeout)` | `idle` | 文案 `voice.error.timeout`；已插入保留 |
| 任意活动态 | `cancel()` | `idle` | 关 WS（不发 `input_done`）、停采集、丢弃未定稿；epoch++ |
| `error` | `dismiss()` / `toggle()` | `idle` | 清理 |

### 1.3 不变量

1. 同一页面同一时刻**最多一个**活动会话（`epoch` 与状态双重判据；`toggle` 在非 `idle`/`error` 时直接忽略）。
2. 每个异步回调（授权返回、`open`、`message`、`close`）先比对 `epoch`，过期回调**丢弃**。
3. `final` 只在 `recording` / `finalizing` 插入；`cancel` 后到达的 `final` 丢弃（FR-066）。
4. 清理函数**幂等**：停止 track、关闭 AudioContext、关闭 WS、清计时器，各做一次。
5. 输入法组合态：`final` 进入待插队列，`compositionend` 后按到达顺序逐段插入（FR-067）。
6. `final.text.trim() === ""` 不插入、不提示、不动撤销栈（FR-065）。
7. 插入 helper 返回失败时，该段 `final` **留在待插队列**并 Toast 提示可复制；不静默截断、不丢字
   （FR-070 的落地口径：输入框本身无长度上限，见 research D3）。

### 1.4 计时

从 `recording` 进入时刻起算，`setInterval(1000)` 更新 `elapsedMs`；`finalizing` 期间继续显示；
清理时清定时器。显示格式 `mm:ss`（等宽数字）。上限提示由服务端 4408 驱动，不在前端硬截断。

---

## 2. 下行事件（线格式，只读）

前端消费的最小字段集合（其余字段忽略）：

```ts
type PartialEvent = {
  type: "partial"
  stable_text: string
  volatile_text: string
  seq: number
  audio_time_ms?: number
}
type FinalEvent = { type: "final"; text: string; latency?: number | null }
type ErrorEvent = {
  type: "error"
  code: "unauthorized" | "capacity" | "session_timeout" | "backend_unavailable" | string
  recoverable: boolean
  message?: string
}
type ClosedEvent = { type: "session.closed" }
```

解析规则：`JSON.parse` 失败 / 非对象 / `type` 不是上述四类 ⇒ 记 debug、忽略（FR-015）。
`stabilized`、`speech_start`、`speech_end` 一律忽略。

### 2.1 关闭码映射

| 关闭码 | 触发 | 前端文案 key |
|---|---|---|
| `4401` | 内部 Bearer 缺失/错误（先收 `error.unauthorized`） | `voice.error.unauthorized` |
| `4404` | `?model=` 未配置（先收 `error.backend_unavailable`） | `voice.error.unavailable` |
| `4408` | 单次会话超 5 分钟（先收 `error.session_timeout`） | `voice.error.timeout` |
| `4429` | 全局容量满（先收 `error.capacity`） | `voice.error.busy` |
| `1000` / `1005` / `1006` / 其他 | 正常关闭 / 异常断开 / 握手失败 | `voice.error.unavailable`（若未收到 `error` 事件） |

---

## 3. 预览带模型

```ts
type PreviewState = {
  phase: "recording" | "finalizing"
  stable: string
  volatile: string
  elapsedMs: number
  announcement: string   // 只在 stable 变化时更新，供 aria-live
}
```

- `partial` → `{ stable: stable_text, volatile: volatile_text }`；`seq` 小于等于已处理值时丢弃（防乱序）。
- 进入 `finalizing` → `stable = ""`、`volatile = ""`（FR-009「不显示旧半成品」）。
- `announcement` 只取 `stable`；`volatile` 不进 `aria-live`（FR-007）。
- 视觉：40px 高、左侧 8px 呼吸圆点 + 文案 + 计时，右侧单行 `stable`（`text-text-strong`）+
  `volatile`（`text-text-muted`）；`overflow-x: auto`，新内容到达时 `scrollLeft = scrollWidth`。
  **只用现有语义 token**，不新增 hex。
- **显式取消**（FR-012）：预览带最右侧固定一个「取消」按钮（`IconButtonV2`，`aria-label` 走 i18n），
  点击 = `cancel()`（关 WS、不发 `input_done`、丢弃未定稿、已插入保留）；它是键盘可达的
  `button`，不是只挂点击的 `div`。

---

## 4. 身份扩展与功能开关

### 4.1 服务端回包（`/openhive/auth/me` 与登录成功，两者同形状）

```jsonc
{
  "id": "<uuid>",
  "policeNo": "<警号>",
  "name": "<姓名>",
  "isAdmin": false,
  "mustChangePw": false,
  "governance": ["..."],
  "features": { "voice": true }        // 新增；缺省 = false
}
```

响应头新增：

```text
X-User-Id: <policeNo>                  // 仅 /me；供 nginx auth_request_set 读取
Set-Cookie: openhive_uid=<policeNo>.<hmac>; Max-Age=2592000; HttpOnly; SameSite=Lax; Path=/
```

- `features.voice` = `process.env.OPENHIVE_VOICE_ENABLED === "1"`，每次请求求值（改 env 需重启进程）。
- **`policeNo` 前置**：必须非空且唯一（登录主键）。缺失/空 ⇒ 不签发 `features.voice`、`X-User-Id`、
  `openhive_uid`（fail-closed）；若身份系统允许重复警号，限流键改用 `identity.id`（UUID）。
  详见 [contracts/auth-me.md](./contracts/auth-me.md) §3。
- `openhive_uid` 的值是 `HMAC-SHA256(JWT secret, policeNo)` 的十六进制，**确定性**：同一用户永远同值，
  避免 Set-Cookie 抖动；密钥复用 `AUTH_JWT_SECRET`（已要求 ≥32 字符）。
- **验签状态**：nginx 的 `/_auth` 子请求带 `X-Openhive-Voice-Auth: 1`；内核只在这条子请求上
  校验 `openhive_uid` 与当前会话身份一致（恒定时间比较），缺失/不符 ⇒ 401。普通 `/me` 不验签、
  照常重发 cookie。详见 [contracts/auth-me.md](./contracts/auth-me.md) §3.1。

### 4.2 前端身份

```ts
interface Identity {
  // …既有字段
  features?: { voice?: boolean }
}
```

读取规则（fail-closed）：`features` 不是对象 → `{}`；`voice !== true` → 关闭。
不认识的 `features` 子键忽略。

### 4.3 可用性判定（渲染前）

```text
可用 = 服务端 features.voice === true
     && typeof navigator.mediaDevices?.getUserMedia === "function"
     && typeof AudioContext === "function"
     && typeof AudioWorkletNode === "function"
```

任一不满足：不渲染按钮；控制台 `console.info("[voice] disabled: <reason>")`（FR-034）。

---

## 5. 限流键与网关配置模型

| 名称 | 值 | 用途 |
|---|---|---|
| `$voice_user` | `map $cookie_openhive_uid`（缺失 → `""`） | `limit_conn` / `limit_req` 的键 |
| `$openhive_user` | `auth_request_set … $upstream_http_x_user_id` | 注入上游 `X-User-Id`、审计日志 |
| `$voice_origin_ok` | `map $http_origin`，仅精确匹配部署域 | 403 判定，在 auth 之前 |

**为什么是两个变量**：限流在 preaccess、鉴权在 access（见 research D6）。
`$voice_user` 只用于**资源限制**，不是授权；`$openhive_user` 才是身份。
`$voice_user` 为空（无 cookie）时 nginx 对空 key 不计入限流，但请求随后会在 `auth_request`
被 401，不会创建会话。

**不可轮换的闭环**：cookie 的 `<policeNo>.<hmac>` 由内核在 `/_auth` 子请求上（内部头
`X-Openhive-Voice-Auth: 1`）与当前会话身份做恒定时间比较；缺失/不符 ⇒ 401。
因此只有「当前会话的正确 uid」能建立会话，脚本换随机 uid 不会得到新限流桶
（`check.sh` 第 6 项连换 10 个随机值仍须 401）。注入上游的 `X-User-Id` 仅供排障，
**stt-server 源码不消费该头**，任何服务端判定都不得依赖它。

限流参数（可部署调整）：

| 项 | 值 | 超限 |
|---|---|---|
| `limit_conn voice_conn 1` | 每 `$voice_user` 1 路 | `limit_conn_status 429` |
| `limit_req zone=voice_req rate=10r/m burst=5 nodelay` | 每 `$voice_user` 握手频率 | `limit_req_status 429` |
| `limit_conn voice_global 64` | 每来源 IP 兜底（可选） | 429 |

---

## 6. 审计记录（`/stt/` access log，仅元数据）

一行一条 WS 连接，字段固定：

| 字段 | nginx 变量 | 说明 |
|---|---|---|
| 时间 | `$time_iso8601` | |
| 用户 | `$openhive_user` | 警号；鉴权失败时为 `-` |
| 来源 IP | `$remote_addr` | 可用 `$realip_remote_addr` 若前置可信代理 |
| 方法/路径 | `$request_method $uri` | **不含 query**；模型名不进日志（最保守） |
| 状态 | `$status` | 101 / 401 / 403 / 429 / 502 |
| 耗时 | `$request_time` | 秒，3 位小数 |
| 发送字节 | `$bytes_sent` | |
| UA | `$http_user_agent` | |

**禁止**：`$http_cookie`、`$args`、请求体、任何音频或转写文字（FR-027/SC-013）。
日志落 `deploy/voice/logs/`（宿主只读/轮转由部署方定），保留期由部署方策略决定。

---

## 7. 部署配置模型

### 7.1 内核（openhive）环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `OPENHIVE_VOICE_ENABLED` | 未设 = 关 | `"1"` 开；其他值关 |

### 7.2 nginx 模板变量（`deploy/voice/nginx/templates/voice.conf.template`）

| 变量 | 示例 | 说明 |
|---|---|---|
| `OPENHIVE_ORIGIN` | `https://openhive.example.police` | 精确 Origin（含端口） |
| `OPENHIVE_UPSTREAM` | `http://openhive:4096` | 内核地址 |
| `STT_UPSTREAM` | `http://stt-server:8000` | 语音服务地址 |
| `STT_INTERNAL_TOKEN` | `<64 hex>` | 由 secret 文件在 entrypoint 注入 |

### 7.3 stt-server 配置（`deploy/voice/stt/openhive.yaml` + env 覆盖）

| 键 | 值 | 依据 |
|---|---|---|
| `backends.funasr.type` | `funasr` | FR-045 默认 |
| `backends.funasr.options.model` | `/app/models/funasr/paraformer-zh-streaming` | D10 本地目录 |
| `backends.funasr.options.pool_workers` | `16`（起步，实测调） | D11 |
| `backends.funasr.options.chunk_size` | `[0, 10, 5]` | 上游默认 |
| `vad.kind` | `silero` | FR-051 |
| `vad.model_path` | `/app/models/silero_vad.onnx` | D10 |
| `vad.threshold` | `0.5` | 上游默认 |
| `endpointing.pre_roll_ms` | `300` | FR-051 |
| `endpointing.min_silence_ms` | `500` | FR-051 |
| `endpointing.max_utterance_ms` | `30000` | FR-051 |
| `stabilizer.min_partials` / `min_stable_ms` | `2` / `400` | 上游默认 |
| `models.paraformer-zh-streaming` | `funasr` | 客户端 `?model=` 的键 |
| `limits.max_sessions` | `24` | FR-053 起步 |
| `limits.max_session_seconds` | `300` | FR-025 |
| `limits.audio_queue_chunks` | `64` | 2.56s 缓冲 |
| `limits.audio_overflow_policy` | `drop_oldest` | FR-050 |
| `auth.tokens` | `["<token>"]` | 由 secret 注入；**空列表 = 放行一切**，部署脚本必须判非空 |

---

## 8. 模型包清单（`MODELS.md` + `models.sha256`）

**唯一哈希源 = 目标机生成的 `models.sha256`**；`MODELS.md` 只记来源/许可并引用它，不复制十六进制。

```text
MODELS.md（人读；无哈希）
name:       paraformer-zh-streaming
source:     https://modelscope.cn/models/iic/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch
local_dir:  /app/models/funasr/paraformer-zh-streaming
license:    Apache-2.0（以模型卡为准，核对结果写这里）
checksums:  models.sha256（同目录，目标机生成）
name:       silero_vad
source:     https://github.com/snakers4/silero-vad（onnx 导出）
local_path: /app/models/silero_vad.onnx
license:    MIT
checksums:  models.sha256

models.sha256（机读；sha256sum 文本，唯一哈希源）
<64 hex>  funasr/paraformer-zh-streaming/model.pt
<64 hex>  funasr/paraformer-zh-streaming/config.yaml
<64 hex>  funasr/paraformer-zh-streaming/tokens.json
<64 hex>  silero_vad.onnx
```

规则：权重**不进 git**；仓库只放 `models.sha256.example`（格式样例，不是真实哈希）；
真实 `models.sha256` 由目标机按 quickstart §3.1 生成，容器入口按它**逐文件**校验，不一致即退出。

---

## 9. 不持久化的声明

| 数据 | 位置 | 生命周期 |
|---|---|---|
| 音频帧 | 浏览器内存 → WS → stt-server 进程内存 | 解完即弃；不落盘、不入库、不进日志 |
| 半成品文本 | 浏览器内存（预览带） | 会话结束即丢 |
| 定稿文本 | 输入框 → 用户确认后进入会话历史 | 按既有会话数据规则 |
| 审计 | nginx access log | 部署方保留期 |
| 指标 | stt-server `/metrics` | 进程内存，内部网络 |
