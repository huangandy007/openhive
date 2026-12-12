# 契约 · 语音 WS（浏览器 ⇄ nginx ⇄ stt-server）

**来源**：stt-server 固定 commit `9bd5e41c` 的 `src/stt_server/api/native_ws.py`。
**本 feature 不修改该协议**；本文件是前端实现与测试的共同契约。

---

## 1. 连接

```text
wss://<openhive域>/stt/ws/transcribe?model=paraformer-zh-streaming
```

| 项 | 规则 |
|---|---|
| 路径 | 浏览器只允许 `/stt/ws/transcribe`（同源）；不允许直连 `:8000` |
| `model` | **必填**；值 = `configs/openhive.yaml` 的 `models:` 键。缺省时 stt-server 用 `model="mock"`（不出真字） |
| 鉴权 | 仅 Cookie（登录会话）；内部 Bearer 由 nginx 注入，浏览器不可见 |
| Origin | 必须精确等于部署域（含端口）；不匹配 403 |
| 子协议 | 不使用 |
| 二进制帧 | PCM16、16kHz、单声道、小端 |
| 文本帧 | JSON 控制帧 |

---

## 2. 上行

### 2.1 音频

| 项 | 规则 |
|---|---|
| 格式 | PCM16（Int16 小端），无容器、无头 |
| 采样率 | 16000 Hz |
| 声道 | 1 |
| 帧长 | **40ms = 640 samples = 1280 bytes** |
| 节奏 | 连续发送；不等待服务端确认 |
| 背压 | `ws.bufferedAmount > 65536` ⇒ 丢弃本帧并计数；**不得**无限积压（FR-013） |
| 采集参数 | `channelCount:1, echoCancellation:true, noiseSuppression:true, autoGainControl:true` |
| 降采样 | `AudioContext({ sampleRate: 16000 })` 不生效时，在 worklet 内线性降采样到 16kHz（FR-004） |

### 2.2 控制帧

```json
{"type": "input_done"}
```

- 只在用户**正常结束**时发送一次；发送后立即停止采集（不再发音频）。
- 取消 / 切换会话 / 关闭页面 / 提交 / 退出登录：**不发送**，直接关闭 WS（FR-012）。
- 其他控制帧一律不发（服务端会回 `error.bad_request`）。

---

## 3. 下行

### 3.1 事件

```jsonc
{"type":"partial","session_id":"…","utterance_id":"…","seq":12,"audio_time_ms":8400,
 "stable_text":"我们要查一下","volatile_text":"资金流向"}

{"type":"final","session_id":"…","utterance_id":"…","seq":13,"audio_time_ms":9200,
 "text":"我们要查一下资金流向。","latency":0.42}

{"type":"error","code":"capacity","recoverable":false,"message":"max concurrent sessions reached"}

{"type":"session.closed"}
```

- `stable_text` / `volatile_text` / `seq` 只在 `partial` 上。
- `text` 在 `final` 与 `stabilized` 上；本前端**只消费 `final` 的 `text`**。
- `error.code` 取值至少包括：`unauthorized`、`capacity`、`session_timeout`、`backend_unavailable`、`bad_request`。
- `session.closed` 是「所有事件已发完」的收尾信号（`input_done` 路径必然先发 final 再发它）。

### 3.2 必须忽略的事件

`stabilized`、`speech_start`、`speech_end`、未知 `type`、非法 JSON、非对象：
记 debug 日志，**不改变状态、不插入文字**（FR-015）。

### 3.3 关闭码

| 码 | 何时 | 之前是否已发 `error` | 前端处置 |
|---|---|---|---|
| `4401` | 内部 Bearer 缺失/错误 | 是（`unauthorized`） | 提示登录/服务配置异常；不自动重试 |
| `4404` | `model` 未在后端映射 | 是（`backend_unavailable`） | 提示语音不可用 |
| `4408` | 会话超过 `max_session_seconds`（默认 300s） | 是（`session_timeout`） | 提示 5 分钟上限；已插入保留 |
| `4429` | 全局 `max_sessions` 满 | 是（`capacity`） | 提示繁忙，允许重试 |
| `1000` | 正常关闭 | 否 | 若在 `finalizing` ⇒ `idle` |
| `1005` / `1006` / 其他 | 异常/握手失败 | 否 | 提示不可用；丢弃半成品 |

> **注意**：stt-server 在 `accept()` **之后**才校验 token/容量，所以 4401/4429 之前一定能收到对应
> `error` 事件。**nginx 级**拒绝（401/403/429 握手）浏览器拿不到状态码，只能表现为连接失败。

---

## 4. 服务端行为（验收依据）

| 行为 | 判据 |
|---|---|
| 无 token | `error.unauthorized` + `4401`；不创建会话 |
| 容量满 | `error.capacity` + `4429`；不排队 |
| 未知模型 | `error.backend_unavailable` + `4404` |
| 超时 | 在下一条入站消息时检查；`error.session_timeout` + `4408`；**无后台定时器** |
| 正常结束 | `input_done` → 发完剩余 final → `session.closed` → 关闭 |
| 客户端直接断开 | `session.abort()`，释放槽；不发收尾事件 |

**超时的含义**：客户端持续发音频时约等于到点即断；若客户端停止发送，服务端不会主动到点关闭。
前端不得把 4408 当作「停止发送后」的兜底（research D8）。

---

## 5. 前端测试契约

| 用例组 | 注入 | 断言 |
|---|---|---|
| 预览更新 | 3 个 `partial` | 预览带 stable/volatile 分段与文本；输入框 DOM 不变 |
| 定稿插入 | 2 个 `final` | 按到达顺序插入光标处；各一次撤销；不自动发送；无标点/空格 |
| 取消 | 1 final 后取消 | 后续 final 丢弃；第一段保留；WS 收到 close 且**未收到** `input_done` |
| 空 final | `text:""` | 不插入、不动撤销栈 |
| 收尾 | `input_done` 后 `final` + `session.closed` | 状态回 `idle`；预览带卸载 |
| 错误码 | 4401/4404/4408/4429 | 对应 i18n key；状态回 `idle`/`error` |
| 未知事件 | 4 类噪声 | 无状态变化、无插入、有 debug 日志 |

断言文案时断言 **i18n key 或行为**，不断言中文措辞（TDD-007）。
