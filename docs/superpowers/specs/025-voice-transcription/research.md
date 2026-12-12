# Phase 0 · 研究（025-voice-transcription）

**Date**: 2026-12-12 | **Spec**: [spec.md](./spec.md) | **设计来源**: [2026-12-12-语音转写集成-design.md](../2026-12-12-语音转写集成-design.md)

本文件回答一个总问题：**「语音转写要新增什么、复用源码里的什么、哪些既有能力只做适配。」**
每一项按 Decision / Rationale / Alternatives considered 记。行号与行为以 2026-12-12 仓库实况及
stt-server 固定 commit `9bd5e41ca54801695006f89eabba2f054f360516` 的实测源码为准。

**总原则（用户硬约束）**：新功能优先复用源码已有能力；已有能力必须**适配**，不新建第二套。
本 feature 的最终形态是：**一个前端语音模块 + 一个复用来的侧车服务 + 部署资产**；
凡输入框、插入配方、控制器、命令注册表、i18n、Toast、菜单浮层、auth 网关已经有的，一律接上；
stt-server **源码零改动**；不新增任何 npm / Bun 依赖；不 vendor Python 源码进本仓。

---

## 复用矩阵（先看这张表）

| 需要的能力 | 源码里已有什么 | 决策 | 理由 |
|---|---|---|---|
| 输入框工具栏放麦克风 | `packages/session-ui/src/v2/components/prompt-input/index.tsx` 的 `PromptInputV2Props` 与工具栏固定簇（198–256） | **加** `leadingActions?: JSX.Element` 槽 | 纯增量 prop，不新建输入框；上游改动面 1 个可选属性 |
| 编辑器元素 | `createPromptInputV2Controller({ onEditor })`（`interaction.ts:67,336-339`） | **直接用** | 控制器已把 `HTMLElement` 交给调用方，voice 无需自找 DOM |
| 定稿插入（可撤销） | `interaction.ts:372-401` 的 `onPaste`：`execCommand("insertText")` → Range 回退 → `InputEvent`（`index.tsx:182` 只是 `onPaste={props.controller.onPaste}` 的转调） | **抽成单点** `prompt-input/insert.ts`，`interaction.ts` 的 `onPaste` 与 voice 共用 | execCommand 插入在源码里有 2 处调用（`interaction.ts:175`、`attachments.ts:175`），但回退语义不同；语音若再抄一遍就是第三处，必漂（`#002-06`） |
| 插入后恢复焦点 | `controller.restoreFocus(cursor)`（`interaction.ts:246-257`） | **直接用** | 已有 rAF + `setEditorCursor`，覆盖 contenteditable 的文本节点定位 |
| 草稿与光标状态 | `createPromptInputV2Store`（`store.ts`）与 `onInput` 回写的 `cursor` | **只读**，不直接写 store | 直接 `addText` 会触发 `replaceChildren`，**毁掉原生撤销栈** |
| 跨面板文本注入 | `session-panel.tsx` 的 `订阅会话输入` | **不动** | 与本 feature 无关；不复用它是为了避免把「语音」混成「跨面板注入」 |
| 右栏常用卡片 | `common-cards.tsx` → `InstructionCardRow`（`instruction-cards.tsx`，`MenuV2` 溢出菜单） | **适配**：空会话展开 / 有消息收起为「常用」按钮 + `MenuV2` 浮层 | `MenuV2` 的溢出交互已被 021 验证；点击仍走同一个 `onPick` |
| Toast | `packages/app/src/utils/toast.tsx` `showToast` | **直接用** | 现有错误提示出口 |
| 命令面板 / 快捷键 | `packages/app/src/context/command.tsx` 的 `command.register(id?, cb)` 与 `keybind` 解析 | **注册一条** `voice.toggle` | 不新建快捷键系统；注册表自动处理冲突告警与持久化键位 |
| 身份与功能开关 | `/openhive/auth/me` 与登录成功回包（`gateway.ts:376-392,420-439`）、前端 `readIdentity`（`app/src/auth/gateway.ts:204-223`）、`useAuthSession()`（`app/src/auth/session-context.ts:41`） | **适配**：回包加 `features.voice`，前端按 fail-closed 读 | 同一条启动请求，零新增端点、零新增轮询；`ai-session-slot` 在 `AuthGate` 子树内（`app.tsx:593`）故能读到 `useAuthSession()`，dev 无网关时 `identity` 为 `undefined` ⇒ 语音关（e2e 必须 mock，见 D13） |
| 条件渲染的用户上下文 | `ai-session-slot.tsx` 是生产组装层；`SessionPanel` 的测试 harness **没有** `AuthSessionProvider` | 在组装层读身份，以 `语音可用` prop 传入 | 沿用 `设置`/`模型控件` 的既有分工，测试不被迫挂 provider |
| 麦克风图标 | `packages/ui/src/v2/components/icon.tsx` 的 `icons` 表 + `IconButtonV2` | **给 `icons` 表加一项** `microphone` | 不引图标库；`IconButtonV2` 是现成按钮基底 |
| 文案 | `packages/app/src/i18n/{en,zh}.ts` | **加 `voice.*` key**（两边都加） | 宪法「仅中文」约束的是用户可见语言；en 是类型源，必须同步 |
| e2e 假后端 | Playwright 1.59.1 的 `page.routeWebSocket` | **直接用** | 不写假服务器、不联网；与真 stt-server 解耦 |
| e2e 假麦克风 | Playwright 的 Chromium 启动参数 `--use-fake-device-for-media-stream` / `--use-fake-ui-for-media-stream` | **加一个 project** | 不影响现有 project 的启动参数 |
| ASR 服务 | stt-server（FastAPI + WS）固定 commit | **原样复用**，只做镜像与配置 | 协议、容量、指标、VAD、断句都已实现；改源码 = 维护分叉 |
| nginx 同源前门 | nginx 官方镜像 + `templates/*.template` 的 envsubst 机制 | **复用机制**，不写启动脚本做模板 | 官方 entrypoint 已有，少一个自维护脚本 |
| 容器健康检查 | stt-server 的 `/healthz`、`/readyz` | **直接用** | 不新增探针端点 |

**没有一项需要新增 npm 依赖、数据库表、内核 HTTP 路由（只在既有的 `/me` 回包上加字段/响应头）或新的前端框架。**

---

## D1 · 前端落点：`session-panel.tsx` 内提升状态，voice 目录只放可测逻辑

**Decision**：语音会话状态在 `SessionPanel` 内创建（`createVoiceSession`），因为：
① 预览带要替换 `session-tools`（在 `PromptInputV2` 之外）；② 插入需要 `草稿`/`controller`/`sessionID`；
③ 取消要挂在既有的「切换会话 / 提交 / 卸载」接缝上。`voice/` 目录只放**不依赖 Solid 渲染**的
状态机、PCM、协议与三个纯展示组件。

**Rationale**：把状态放进 `PromptInputV2` 内部，预览带就必须跨组件 teleport 或用 context 穿透，
两者都比「在 `SessionPanel` 提升一层」更侵入上游文件。`SessionPanel` 本来就是右栏的组装点
（它已经持有 `草稿`、`controller`、`订阅会话输入`、`轮次`）。

命令快捷键同理由组装层传下来：`ai-session-slot` 已持有 `useCommand()`（它本来就为斜杠命令读它），
把 `命令` 作为 prop 传给 `SessionPanel`，后者用 `command.register("voice", …)` 注册 `voice.toggle`
（`mod+shift+v`）。这与 `设置` / `模型控件` 的分工一致——**provider 只在组装层读**，
`SessionPanel` 的测试 harness 不必挂 `CommandProvider`（fake 或省略即可）。

**Alternatives considered**：
- 新建一个 `VoiceProvider` 包住右栏：多一层 provider，且测试 harness 要跟着改。
- 在 `PromptInputV2` 内建语音：违反「侵入是加不是改」，且预览带位置不对。

## D2 · `leadingActions` 槽：上游文件只加一个可选 prop

**Decision**：`PromptInputV2Props` 增加 `leadingActions?: JSX.Element`，渲染在工具栏左侧固定簇的**第一个**位置；
不传时行为逐字不变。

**Rationale**：最小上游冲突面；比「按 variant 特判」「按 id 查 DOM 插入节点」都稳。
**Alternatives considered**：`children` 插槽会改变现有布局语义；CSS `::before` 无法放交互元素。

## D3 · 插入配方单点化（先等价、再复用）

**Decision**：新增 `packages/session-ui/src/v2/components/prompt-input/insert.ts`：
`insertTextIntoPromptEditor(target, text, inputType)`。
① 先 `target.focus({ preventScroll: true })`；② 选择不在 target 内则把光标放到末尾；
③ `document.execCommand("insertText", false, text)`；④ 失败走 Range 删除 + 插入文本节点 +
派发 `InputEvent("input", { bubbles: true, inputType, data: text })`。
**唯一实现点**是 `interaction.ts:372-401` 的 `onPaste`（`index.tsx:182` 只是转调 controller），
改为调用它（`inputType: "insertFromPaste"`）；voice 用 `inputType: "insertText"`。
`attachments.ts:175` 也有 `execCommand("insertText")`，但它的失败回退是 `put()` 写成 part
（附件粘贴语义），**不是**同一配方 ⇒ **不改**，只在计划里注明。

**Rationale**：这是**源码里已经验证过的配方**（execCommand 保撤销栈）。抽单点后：
- 语音与粘贴插入只有一份行为；
- 先为 `onPaste` 写**等价性用例**（插入文本、光标位置、`InputEvent` 的 `inputType`、撤销一次），
  再改调用，重构与新增分离（宪法 §四「重构与新功能分提交」）。

**Alternatives considered**：
- 在 `voice/` 里重写 20 行：第三处拷贝，必漂。
- 直接操作 `draft` store：`setPrompt` 触发 `replaceChildren`，**撤销栈丢失**，且会重排 DOM 光标。

**已知限制**（如实记）：`execCommand` 不可用时的 Range 回退**不产生原生撤销记录**；
目标平台 Chrome/Edge 100+ 上 `execCommand("insertText")` 可用，回退只作兜底，不计入撤销验收。

**FR-070（长度上限）的落地口径**：输入框源码里**没有** `maxLength`/硬上限；`attachments.ts:276`
的 `text.length >= 8000` 是「粘贴转附件」的阈值，与输入长度无关。故**不新增上限**；
`insertTextIntoPromptEditor` 返回失败时，voice 把该段 `final` 留在待插队列并 Toast 提示可复制，
不静默截断、不丢字——这是 FR-070 在当前源码上的可验证含义。

## D4 · 运行时功能开关：`/openhive/auth/me` 的 `features.voice`

**Decision**：内核读环境变量 `OPENHIVE_VOICE_ENABLED`（`"1"` 为开，缺省/其他值一律关），
在 `/openhive/auth/me` **与登录成功回包**里同时返回 `features: { voice: boolean }`；
前端 `Identity` 增加可选 `features`，`readIdentity` 按 **fail-closed**（缺字段 = false）读取；
`ai-session-slot` 以 `语音可用` prop 传给 `SessionPanel`。切换方式：改 env → 重启内核 → 刷新页面。

**Rationale**：
- 同一条启动请求，零新增端点、零轮询；登录与刷新形状一致（`gateway.ts:414-415` 的既有约定）。
- fail-closed：老服务端 / 老回包不给按钮，符合「关闭 = 入口不渲染」。
- 扫到「运行时」的边界如实写：env 不能在进程内热改，**关掉不需要重建前端**（SC-015 的判据），
  但需要重启内核；若连内核也不许重启，**停 stt-server 容器**是更强的硬关闭（所有连接失败、按钮点击只提示不可用）。

**Alternatives considered**：
- 新增 `/openhive/config/features` 端点：多一条请求、多一个失败面。
- 每次请求读配置中心：本仓没有配置中心，属新建基础设施。
- 前端构建期常量：违反 FR-036（不重建前端）。

**已核对**：`readIdentity` 逐字段挑值，忽略多余字段 ⇒ 加 `features` 对旧前端**向后兼容**；
`sessionIdentity()` 是共享 auth 类型，**不改它**，只在网关回包处展开，避免动 `packages/auth` 契约。

## D5 · `X-User-Id` 取 `policeNo`（警号），不是 UUID

**Decision**：nginx `auth_request` 成功后从 `/me` 的响应头 `X-User-Id` 取用户标识，
值为 `identity.policeNo`；nginx 把它注入上游请求头并写入审计日志。

**Rationale**：
- `policeNo` 在迁移中有 UNIQUE 约束，登录用它，前端展示用它；`auth.user` 没有改警号的路径
  （`account-admin.ts` 只有读/展示，2026-12-12 核对）。
- 审计与排障要能直接对上人；UUID 还要再查一次库。
- 与内核**请求**头 `x-user-id`（UUID，`middleware/user-identity.ts`）**值域不同**：
  那个头是「网关 → 内核」的身份载体，本 header 是「网关 → nginx → stt-server」的审计/限流载体。
  **两处都写进契约文档**，避免后来者以为可以互换。

**Alternatives considered**：UUID `id` 更贴合内核请求头，但审计不可读、且无法直接回答「谁在用语音」。
不采用「两者都发」——多一个头就多一处漂移。

## D6 · nginx 限流的相位问题：`limit_conn`/`limit_req` 不能用 `auth_request_set` 的变量

**Decision**：**新增一个签名 cookie `openhive_uid`**（`<policeNo>.<HMAC-SHA256(secret, policeNo)>`，
`HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`），由网关在登录成功与 `/me` 回包时下发；
nginx 用 `map` 取 `$cookie_openhive_uid` 作为 `limit_conn` / `limit_req` 的键；
`X-User-Id` 仍由 `auth_request` 从 `/me` 响应头取，用于上游注入与审计。

**闭环（不可轮换）**：nginx 的 `/_auth` 子请求带内部头 `X-Openhive-Voice-Auth: 1`，
内核只在看到该头时把 cookie 的 `<policeNo>.<hmac>` 与当前会话身份做恒定时间比较，
缺失/不符直接 401；普通 `/me` 不验签。否则攻击者每次握手换一个随机 uid 就换一个限流桶，
「每用户 1 路 / 10 次每分」全部失效。`/openhive/` 公开路径由 nginx 清空该内部头。

**Rationale（关键实测/源码事实）**：
- `ngx_http_limit_conn_module` 与 `limit_req` 的 handler 注册在 **`NGX_HTTP_PREACCESS_PHASE`**；
  `auth_request` 在 **`NGX_HTTP_ACCESS_PHASE`**，`auth_request_set` 在子请求返回后才赋值。
  ⇒ 设计文档 §5.6 里 `limit_conn_zone $openhive_user` 在限流那一刻**是空串**；
  而 nginx 文档明确「空 key 的请求不计入」⇒ **限流会静默失效**（不是误伤，是完全不生效）。
- cookie 在请求解析早期就可用，preaccess 阶段能读到；同一用户所有标签页/设备持有同一个
  `policeNo` 派生值 ⇒ 能表达「同一警号 1 路」。
- 加 HMAC 是为了让键**不可被脚本随手伪造**；它**不是授权凭证**——授权仍由 `/me` 与上游 Bearer 决定。

**Alternatives considered**：
- 用 `$cookie_openhive_session`（JWT）作键：JWT 每次 `/me` 都换发，值会变；且不能跨设备对齐警号。
- 在内核里维护「语音连接计数」：内核看不到 WS 关闭事件，必须加心跳/租约端点 ⇒ 新基础设施。
- 只用全局 `max_sessions`：无法表达「同一人第二路」，且一人可占满全部槽。
- Lua/OpenResty：引入新运行时，超出「最小开发」。

**副作用与约束**：cookie 值稳定 ⇒ 每次下发同一个值，不制造 `Set-Cookie` 抖动；不下发 `Secure`
（与现有 `sessionCookie` 默认一致，D-09 的 `Secure` 开关仍属部署缺口，不在此 feature 夹带修）。

## D7 · 429 的可观测性：握手拒绝浏览器看不见，应用级拒绝能看见

**Decision**：错误文案分两类：
- **应用级**（stt-server 先发 `error` 事件再关闭）：`unauthorized`→4401、`capacity`→4429、
  `session_timeout`→4408、后端不可用→4404。前端按事件 + 关闭码给出**精确**文案。
- **网关级**（nginx `limit_conn`/`limit_req`/`auth_request` 拒绝握手）：浏览器 WebSocket API
  **拿不到 HTTP 状态码**，只能看到连接失败/异常关闭 ⇒ 统一提示「语音服务繁忙或不可用，
  另一个窗口可能正在使用」，并允许重试。

**Rationale**：这是浏览器 API 的事实，不是实现选择；把网关级拒绝伪装成精确 429 会撒谎。
**Alternatives considered**：先 `fetch` 探测再连 WS——多一次往返，且探测与真正握手之间仍有竞态，不解决根因。

**实测线格式**（stt-server `native_ws.py`，固定 commit）：
`await ws.accept()` **之后**才校验 token/容量，所以 4401/4429 之前浏览器已能收到
`{"type":"error","code":"unauthorized"|"capacity","recoverable":false,...}`；
`model` 查询参数缺省值是 **`"mock"`** ⇒ 客户端 URL **必须**带 `?model=<配置里的模型名>`，
否则静默跑 mock 后端（本地看到「能连上但不出字」的头号原因）。

## D8 · 下行事件与收尾语义（以源码为准）

**Decision**：前端只依赖四类事件；状态机的 `finalizing` 以 **`session.closed`** 结束，不用定时器猜。

| 事件 | 关键字段 | 前端动作 |
|---|---|---|
| `partial` | `stable_text`、`volatile_text`、`seq`、`audio_time_ms` | 只更新预览带 |
| `final` | `text`、`latency` | 立即插入光标处；空串跳过 |
| `error` | `code`、`recoverable`、`message` | 按码提示；`recoverable=false` 直接收尾 |
| `session.closed` | 无 | `finalizing` → `idle`；`recording` 中收到 = 异常断流 |

`stabilized`（也带 `text`）、`speech_start`、`speech_end`、未知事件：忽略 + debug 日志（FR-015）。

**Rationale**：`input_done` 的源码路径是 `session.end_input()` → 等 `send_task`（发完 `session.closed`）
→ `ws.close()`，所以 `session.closed` 是「最后一段 final 已发完」的**可靠信号**。
**超时期限只在收到消息时检查**（源码注释明说没有后台定时器）⇒ 客户端持续上行时约等于到点即断；
若客户端不再发音频，超时不会触发——前端不能依赖服务端 4408 作为「停止发送后」的兜底。
半开连接占用的槽位由 nginx `proxy_read_timeout 300s` 释放（FR-071），这也是用户被 429 后的
最坏等待上限；前端提示必须允许重试。

## D9 · 启动失败 ≠ `readyz` 不 ready：健康判据改成「容器在跑 + readyz ready」

**Decision**：部署验收用两条一起判：① 容器 `running`（不是 restart loop）；② `/readyz` 返回 `ready`。
镜像入口**先校验模型文件与校验和**，不一致就退出（fail fast），不进入「半启动」。
`/healthz` 只用于 liveness。

**Rationale**：stt-server 的 lifespan 在任一后端初始化失败时会 **stop 已启动的后端并 re-raise** ⇒
进程直接退出，根本走不到「`/readyz` 返回 not_ready」。FR-060 的字面判据在**当前源码上不可能发生**；
如实改成进程级判据，并把模型校验放在入口脚本里。**不修改 stt-server**。

**Alternatives considered**：改 stt-server 的 lifespan 吞异常 ⇒ 违反 FR-043「第一版不改源码」，
且会让「带病接流」成为可能。

## D10 · 模型离线：FunASR 用本地目录，silero 用只读挂载

**Decision**：
- `configs/openhive.yaml` 里 `backends.funasr.options.model` **填容器内本地目录**
  （如 `/app/models/funasr/paraformer-zh-streaming`），不填 `paraformer-zh-streaming` 这个
  ModelScope 名字；`models:` 映射的**键**仍是 `paraformer-zh-streaming`（客户端 `?model=` 用它）。
- `vad.kind: silero`，`vad.model_path: /app/models/silero_vad.onnx`，只读卷挂载。
- 模型在外网机器上准备（FunASR 官方 `AutoModel` 下载 + silero 官方 onnx），
  `sha256sum` 每个文件写入目标机的 `models.sha256`（**唯一哈希源**），
  `MODELS.md` 只记来源/许可并引用它；生产启动只读挂载，**运行期零外网请求**。
- 模型权重**不进 git**。

**Rationale**：`FunasrBackend._build_model` 是 `AutoModel(model=self._model_name)`；
填 ModelScope 名会在**运行期**解析/下载，离线内网直接启动失败。FunASR 支持本地目录，
配置即可切换，无需改 Python 代码。

**Alternatives considered**：把 ModelScope 缓存目录烘进镜像 —— 可行（`MODELSCOPE_CACHE`），
但镜像会带上不可审计的缓存布局；本地目录 + 校验和更可控。两者在 quickstart 里都给出替换路径。

## D11 · 线程配置：`pool_workers` 是线程数，`OMP_NUM_THREADS=1` 防超订

**Decision**：`OMP_NUM_THREADS=1`、`MKL_NUM_THREADS=1` 进容器环境；
FunASR 起步 `pool_workers=16`（32 核机器，预留一半给 nginx/openhive/系统与 PG 客户端），
按 FR-053 在目标硬件实测拐点后调整；sherpa 保持 `num_threads=1`、`pool_workers=8`。

**Rationale**：源码里 `pool_workers` 只是 `ThreadPoolExecutor(max_workers=...)`，**共享一个模型**
（单份权重内存）；若不限制 torch/OMP 的每调用线程数，16 个解码线程 × 每线程开满 32 核 =
严重超订，延迟反而更差。FR-052 的原话「不能让每路流各自开满线程」正是这一条。

**Alternatives considered**：`pool_workers=32`（字面「核数」）→ 与同机 openhive 抢核，且超订；
sherpa 与 FunASR 混测 → 首版只启用一个后端。

## D12 · AudioWorklet 资产：自包含 ES module + 类型声明 + 单测

**Decision**：`packages/app/src/ai-session/voice/pcm-worklet.js` 为**自包含**（无 import）的
ES module：导出纯函数（`downsample`、`floatToPcm16`、`sliceFrames`）并**守卫** `registerProcessor`
（`typeof registerProcessor === "function"` 时才注册）；同目录 `.d.ts` 声明导出；
单元测试直接 `import` 它验证正弦波降采样、Int16 编码、40ms 帧长；
组件用 `import workletUrl from "./pcm-worklet.js?url"` 交给 `audioWorklet.addModule`。

**采样率**：优先 `new AudioContext({ sampleRate: 16000, latencyHint: "interactive" })`；
不支持 16k 时抛 `NotSupportedError` ⇒ 回退默认采样率（通常 48k）并在 worklet 里 `downsample` 到 16k。
两条路径输出同一格式（16k / Int16 小端 / 40ms=1280 字节），前端不依赖「浏览器一定给 16k」。

**Rationale**：AudioWorklet 传统上不能 import，若把 DSP 写两份（组件 TS + worklet JS）必然漂
（`#002-06`）。写成模块时 `addModule` 按 module script 加载，`export` 合法；守卫让同一份文件
在 Bun 测试环境里可 import。`?url` 让 Vite 在 dev/build 都产出可加载的 URL。

**Alternatives considered**：
- `new URL(..., import.meta.url)`：对 `.ts` 资产不稳定，且会走 bundler 的 worker 假设。
- `Blob` + 字符串拼接：无法单测、Content-Security-Policy 下更脆。
- `ScriptProcessorNode`：已废弃，且 FR-034 明确按 AudioWorklet 判定基线。

## D13 · 测试分层：假 WS / 假麦克风 / 真栈各归其位

**Decision**：
- **单元**（bun）：PCM 纯函数、状态机迁移、错误码映射、事件解析、`features` 读取、插入 helper。
- **组件**（bun + happy-dom）：注入假 WS / 假 `getUserMedia` / 假 `AudioContext`；
  预设 `leadingActions`、预览带、`CommonCards` 收起、错误文案（断言 i18n key）。
- **e2e**（Playwright）：新增 `chromium-voice` project（假麦克风参数）；
  用 `page.routeWebSocket("/stt/ws/transcribe*")` 回放 `partial`/`final`/`error`/`closed`；
  身份用 `page.route("**/openhive/auth/me")` 伪造（`features.voice=true`；关闭态用例置 `false`）——
  `bun run dev` 的鉴权网关默认关闭，不 mock 则按钮不渲染，测试会「空跑变绿」；
  断言真实 DOM、真实撤销（`Control+z`）、40px 预览带替换与还原、1280×800 几何。
- **真栈**：`deploy/voice/check.sh`（状态码矩阵）+ `deploy/voice/smoke.ts`（5–10 路合成音频）。

**Rationale**：几何与撤销归真浏览器（`#005-32` 的 happy-dom 零矩形；`#013-12` 的假绿）；
协议回放不依赖 Python 进程，e2e 可在 CI/本机稳定跑；真栈只验「nginx + 真 stt-server」。
**Alternatives considered**：组件测试里量高度 —— happy-dom 无布局，必然假绿。

## D14 · 右栏空间的测量口径（如实改写不可直接测的「整合前」）

**Decision**：
- 「净增 ≥70px」的**可测代理** = 同一 1280×800 视口下，比较 **0 轮会话**与 **≥1 轮会话**的
  `[data-slot="session-turns"]` 的 `clientHeight`：后者 − 前者 ≥70px。
  该元素是 `flex-1`（`session-panel.tsx:937-946`），下方 `session-tools` 与输入框高度固定
  ⇒ 卡片收起释放的高度全部转成消息区高度，这个差值就是「AI 结果展示区可用高度净增」。
- **不量 `session-tools` 上沿**：它被底部固定块钉住，卡片收起时位置不变，量它恒为 0，不能作为代理。
- 「预览带不留常驻高度」= 录音前 / 中 / 后量 **PromptInputV2 输入框上沿 y**，三者必须**相等**；
  录音中预览带高 40px、`session-tools` 不在 DOM；结束后 `session-tools` 回到 DOM。
  消息区在录音中可能少 12px（40px 带 vs 约 28px 工具条），这是 FR-040 允许的——只要输入框不动。
- 全部在 e2e 真浏览器量，组件测试不量几何。

**Rationale**：「整合前」的构建在改动后不存在，无法同页 A/B；用「被释放的块高」度量同一件事，
且能钉住回归（谁把卡片行高改小，用例会红）。这一改写**写进契约**，不冒充原始口径。
**Alternatives considered**：留一个 CSS 开关同时渲染两种布局 —— 生产代码为测试加分支，不做。

## D15 · 明确不做（YAGNI / 防造轮子）

- 不新增 npm / Bun 依赖（无录音库、无 PCM 库、无 WS 库）。
- 不 vendor `stt-server` 源码；不维护 Python 分叉；升级只换镜像。
- 不写 Bun 语音网关；不把语音塞进 opencode 内核。
- 不改 `packages/opencode/src/**/sql.ts` 等上游高频文件；不新增数据库表。
- 不碰 `colors.css`；不新建视觉 token；呼吸点动效只用现有语义色。
- 不做热词/标点/数字规范化/大模型纠错（第二期，spec Out of Scope）。
- 不把 openhive 容器化本身当作本 feature 交付物（FR-064 的前置任务）。

---

## 复核过的源码事实（用于契约与任务拆分）

| 事实 | 出处 |
|---|---|
| `PromptInputV2` 工具栏左侧固定簇、`onPaste` 只转调 controller、`localInput` 跳过重渲染 | `packages/session-ui/src/v2/components/prompt-input/index.tsx:198-256,182` |
| `onPaste` 插入配方（execCommand→Range→InputEvent）**唯一实现点** | `interaction.ts:372-401` |
| `attachments.ts:175` 同族 execCommand 的失败回退是 `put()` 写成 part（语义不同，不改） | `attachments.ts:166-176` |
| `onEditor` / `restoreFocus` / `setEditorCursor` | `interaction.ts:67,246-257,336-340` |
| 直接写 store 会 `replaceChildren`（撤销栈丢失） | `index.tsx` 的渲染 effect（读 `draft.state.prompt`） |
| `MenuV2` 溢出菜单先例 | `packages/app/src/ai-session/instruction-cards.tsx` |
| 命令注册与快捷键解析 | `packages/app/src/context/command.tsx:426-442` |
| `/me` 与登录回包同形状、`jsonUnsafe(body, { headers })` | `packages/opencode/src/server/openhive/gateway.ts:376-392,420-439` |
| 前端 `readIdentity` 逐字段挑值、`governance` fail-closed 先例 | `packages/app/src/auth/gateway.ts:204-223` |
| `SessionPanel` 的 `轮次`、`草稿`、`session-tools`、`CommonCards`、`restoreFocus` 接缝 | `packages/app/src/ai-session/session-panel.tsx:319,899-903,1056-1114` |
| stt-server 先 accept 再校验；`model` 缺省 `"mock"`；4401/4404/4408/4429；`session.closed` | `src/stt_server/api/native_ws.py`（固定 commit） |
| 会话超时**只在收到入站消息时检查**（无后台定时器）⇒ 半开连接靠 nginx read timeout 兜底 | `native_ws.py`（固定 commit） |
| 指标名：`stt_sessions_active`、`stt_audio_dropped_total`、`stt_final_latency_ms` 等 | `src/stt_server/metrics/registry.py`（2026-12-12 拉取核对） |
| `pool_workers` = `ThreadPoolExecutor(max_workers)`；`AutoModel(model=self._model_name)` | `src/stt_server/backends/funasr/backend.py:209,215-220` |
| 后端初始化失败会 re-raise ⇒ 进程退出 | `src/stt_server/api/app.py` lifespan |
| 配置前缀 `STT__`、嵌套 `__`；`max_sessions=100`、`max_session_seconds=3600` 默认 | `src/stt_server/config/settings.py` |
| nginx `limit_conn` / `limit_req` 在 `NGX_HTTP_PREACCESS_PHASE`、`auth_request` 在 `NGX_HTTP_ACCESS_PHASE` | nginx 1.27 源码 `ngx_http_limit_conn_module.c:750`、`ngx_http_limit_req_module.c:1094`、`ngx_http_auth_request_module.c:351`（2026-12-12 拉取核对）；本机无 nginx 可做行为实测，见缺口 |

---

## 缺口（不在本 plan 内闭合，如实记）

1. **本机无 nginx / 无 docker**（`deploy-todo.md` D-08）⇒ nginx 配置与容器编排只能交目标环境验收；
   `limit_conn` 相位问题依据 nginx 源码相位，未在本机实测。`check.sh` 是目标环境的验收脚本。
2. **无目标硬件（32 核/64GB）** ⇒ 20 路压测与 `max_sessions=24` 的拐点不可在本机得出（TDD-009）。
3. **无真实民警录音（50–100 句）** ⇒ 盲测与 CER 不可完成；MVP 开发/试点不阻塞，正式推广阻塞。
4. **内网证书与 DNS 未定** ⇒ HTTPS 安全上下文、Origin 白名单取值只能以占位符交付。
5. **openhive 容器化未完成** ⇒ nginx 的 `/openhive/` upstream 在试点期可能指向宿主进程；
   这是 FR-064 的前置任务，本 plan 只写两种接法并标注缺口。
6. **stt-server 的 token 轮换**只验证「同时重启两端」路径；无优雅切换（spec 已接受）。
