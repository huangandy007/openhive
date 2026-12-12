# Implementation Plan: 语音转写集成（STT → AI 会话）

**Branch**: `025-voice-transcription`（setup-plan 标识＝特征目录名；当前 git 分支 `multi-tenant`，未创建专属分支） | **Date**: 2026-12-12 | **Spec**: [spec.md](./spec.md)

**Input**: `docs/superpowers/specs/025-voice-transcription/spec.md`
（设计来源：`docs/superpowers/specs/2026-12-12-语音转写集成-design.md`；所有澄清已并入 spec 的 Clarifications）

## Summary

让民警在右栏 AI 会话里**点一下麦克风、说话、文字落进输入框**：浏览器采集 16kHz PCM16 →
同源 nginx 鉴权/限流 → 原样复用的 stt-server（FunASR `paraformer-zh-streaming`，CPU）→
`partial/final` 回放 → 40px 预览带 + 逐段插入（可撤销、不自动发送）。

**交付形态 = 一个前端语音模块 + 一套部署资产 + 一处网关回包扩展**，stt-server **源码零改动**。
MVP（M1）范围按 spec 裁定：US1 + US2 + US3、真实 FunASR、nginx + HTTPS、右栏 P0 + P2，
5–10 路冒烟、1–5 名试点用户；US5/US6 的 20–40 路与完整告警属 M2。

**复用优先（用户硬约束）**：输入框、插入配方、控制器、命令注册表、i18n、Toast、菜单浮层、
auth 网关、Playwright 假麦克风/假 WS 全部接既有能力；**不新增 npm 依赖、不建 Bun 网关、
不 vendor Python 源码、不改上游高频文件**。逐项见 [research.md](./research.md) 的复用矩阵。

## Technical Context

**Language/Version**: TypeScript 5.8（SolidJS 1.9.10，非 React）；nginx 配置（1.27-alpine）；
Python 3.12 **仅存在于上游 stt-server 镜像内，不修改**。

**Primary Dependencies**: `@opencode-ai/session-ui`、`@opencode-ai/ui`（`IconButtonV2`/`MenuV2`）、
Hono 4.10.7（网关既有）、Playwright 1.59.1（既有）、stt-server 固定 commit `9bd5e41c`（Apache-2.0）。
**不新增依赖**。

**Storage**: **无**。不建表、不写库、不落盘音频；转写文字进入会话历史后按既有业务数据治理。
nginx access log 只记元数据。

**Testing**: `bun test`（session-ui / app / opencode，受影响包内跑）；Playwright e2e（假麦克风 +
`page.routeWebSocket`）；`deploy/voice/check.sh`（状态码矩阵）与 `smoke.ts`（5–10 路）。
根目录 `bun test` 禁止。

**Target Platform**: 浏览器 Chrome/Edge 100+，页面 HTTPS（`localhost` 例外）；
服务端 Linux 容器（单机 32 核/64GB 起步），离线内网。

**Project Type**: Web 应用（SolidJS 前端 + Hono/Effect 内核）+ 独立侧车服务 + 部署资产。

**Performance Goals**（客户端可观察点）: 首个可见 `partial` p95 ≤1.5s；单路结束→最后 `final`
渲染 p95 ≤0.8s；20 路并发下后者 p95 ≤1.2s；零丢帧（`stt_audio_dropped_total` 增量 0）。

**Constraints**:
- stt-server **原样复用**、不改源码；升级只换镜像。
- 语音端口不发布；内部 Bearer 浏览器不可见；`/metrics` 仅内部网络。
- 功能开关**不重建前端**即可关闭（env + 内核重启；停容器为硬关闭）。
- 最小化上游合并冲突：上游文件只做**可选 prop / 单点抽取 / 一个图标项**级别的增量。
- 仅中文、仅浅色；颜色引用 `theme.css` 语义 token，不新增 hex。
- 模型权重不进 git；生产启动不联网。

**Scale/Scope**: 800 注册用户、峰值约 200 在线、20–40 路同时说话；单实例 `max_sessions=24`
起步，按实测拐点调整；扩容只加副本 + upstream。

## Constitution Check

*GATE: Phase 0 前通过；Phase 1 设计后复核。*

| 宪法条款 | 本 plan 的落实 | 结论 |
|---|---|---|
| §一 边界：openhive 是 fork，持续合并上游 | 上游文件改动收敛为：`prompt-input/index.tsx` 一个可选 prop、`interaction.ts` 一处 `onPaste` 改调 helper、`icon.tsx` 一个图标项、`package.json` 一条 export；`attachments.ts` 的同族调用语义不同，**不动** | PASS |
| §一 边界：MUST NOT 引入 WebSocket（实时协同） | **条款原意是「实时协同编辑 / CRDT / presence」**（同句列举）。本 feature 的 WS 是浏览器→**独立 ASR 侧车**的单向音频流，不共享文档、不产生 presence、不进入内核、不与任何用户协同 | PASS（宪法 §一 已修订 v1.3.1） |
| §二-I 最小化上游冲突 | 见上；新增逻辑全部落 fork 文件或新目录 | PASS |
| §二-II 品牌化走配置 | 语音开关走 env；部署域走模板变量；无硬编码域名 | PASS |
| §二-III 物理隔离 | 音频只在 stt-server 进程内存；不触 PG/MinIO；无跨用户数据 | PASS |
| §二-IV 权限下沉执行层 | 鉴权在 nginx（`auth_request`）+ stt-server Bearer；**不是**前端隐藏按钮 | PASS |
| §二-V 侵入是「加」不是「改」 | 加 prop、加字段、加 header、加 cookie、加文件；唯一「改」是把 `onPaste` 的插入配方收敛成可复用 helper（行为等价，先测后改；`attachments.ts` 语义不同，不动） | PASS |
| §三 依赖方向 | 前端不 import 内核内部实现；网关客户端仍走同源 HTTP | PASS |
| §三 数据分类 | 无新增存储；不把音频/转写塞进 SQLite | PASS |
| §四 禁止模式 | 不碰 `sql.ts`、不硬编码品牌、不以隐藏代权限、不混「重构+新功能」（拆两个提交） | PASS |
| §五 质量门禁 | 受影响包 `bun test` + `bun run typecheck` + `bun run lint`；隔离测试（401/403/429/直连） | PASS |
| §八 前端设计 | SolidJS 原生换皮；`theme.css` token；浅色；仅中文；不引 React | PASS |
| §八 仅中文 | 只复用既有 i18n 机制做中文文案集中；`en.ts` 同步仅作类型源，不新增对外英文界面 | PASS（宪法 §八 已修订 v1.3.1） |
| §六 治理 | 本表即 Constitution Compliance 自查 | PASS |

**结论**：无 CRITICAL 违规，无需 Complexity Tracking 的豁免。

**裁定记录（2026-12-12，维护者按 `/speckit-analyze` 建议批准）**：

- **WS**：宪法 §一 的 WebSocket 禁令按同句列举限定为「实时协同编辑」用途；本 feature 的单向音频 WS 不共享文档、不产生 presence，不属于该条禁止对象。宪法 §一 已按此裁定修订（v1.3.1，2026-12-12）。
- **i18n**：只复用既有 i18n 机制集中中文文案；`en.ts` 仅类型源，不提供英文界面。宪法 §八 已同步修订（v1.3.1）。
- **上游分支口径**：宪法 §一 仍写「合并 upstream/dev」，而本 feature 在 `multi-tenant`（1.x 线，只并 `upstream/v1`）实现；该漂移非本 feature 引入，另开宪法修订。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/025-voice-transcription/
├── spec.md                 # 已完成（含 5 条澄清）
├── plan.md                 # 本文件
├── research.md             # Phase 0：15 条决策 + 复用矩阵 + 缺口
├── data-model.md           # Phase 1：状态机 / 事件 / 开关 / 审计 / 配置 / 模型包
├── contracts/
│   ├── ws-transcript.md    # WS 线格式、关闭码、服务端行为、测试契约
│   ├── nginx-security.md   # 位置表、相位顺序、限流、状态码、审计、check.sh 判据
│   ├── auth-me.md          # /me 回包 + X-User-Id + openhive_uid cookie
│   └── deployment-config.md# compose / 模板变量 / stt yaml / 健康 / 回滚
├── quickstart.md           # 单元→假麦克风 e2e→真栈试点→回滚
└── checklists/requirements.md
```

### Source Code（逐文件改动类型）

```text
packages/session-ui/
├── package.json                                          [改] +1 条 exports（insert）
└── src/v2/components/prompt-input/
    ├── insert.ts                                         [新] 插入配方单点（execCommand→Range→InputEvent）
    ├── insert.test.ts                                    [新] FR-010 等价性/撤销/空串/光标/失败保字
    ├── index.tsx                                         [改] +leadingActions prop（`onPaste` 只是转调 controller，不动）
    ├── interaction.ts                                    [改] onPaste 改调 helper（行为等价；**唯一实现点**）
    └── attachments.ts                                    [不改] 175 行同族 execCommand 的失败回退是「写成 part」，语义不同

packages/app/src/ai-session/voice/
├── types.ts                                              [新] 状态/错误码/事件类型（字面量单点）
├── controller.ts                                         [新] 状态机 + WS + 采集编排（依赖注入）
├── controller.test.ts                                    [新] 迁移/竞态/错误码/取消/组合态
├── pcm-worklet.js                                        [新] 自包含 AudioWorklet（导出纯函数 + 守卫注册）
├── pcm-worklet.d.ts                                      [新] 导出声明
├── pcm-worklet.test.ts                                   [新] 降采样/Int16/40ms 帧
├── insert-queue.ts                                       [新] 组合态队列 + 调 session-ui helper（避免与 session-ui 的 insert.ts 同名）
├── insert-queue.test.ts                                  [新] 组合态/插入失败保文字
├── voice-button.tsx                                      [新] 麦克风按钮（aria-pressed/键盘）
├── voice-button.test.tsx                                 [新] FR-001/034
├── voice-preview-strip.tsx                               [新] 40px 预览带 + aria-live + 右侧「取消」按钮
└── voice-preview-strip.test.tsx                          [新] FR-005~007 / FR-012 取消入口

packages/app/src/ai-session/
├── session-panel.tsx                                     [改] 接语音状态、槽位、P0 收起、取消接缝、+命令 prop；controller 传 `onEditor` 捕获编辑器元素
├── session-panel.test.tsx                                [改/新] FR-005/010/012/037/040
├── ai-session-slot.tsx                                   [改] 读身份 → 传 语音可用；传 useCommand()
├── common-cards.tsx                                      [不改]（由 session-panel 条件渲染）
└── instruction-cards.tsx                                 [不改]（复用其 MenuV2 先例）

packages/app/src/
├── auth/gateway.ts                                       [改] Identity.features（可选，fail-closed）
├── auth/gateway.test.ts                                  [改] FR-036
├── i18n/en.ts / i18n/zh.ts                               [改] voice.* keys
└── ai-session/voice/support.ts                           [新] 能力探测（getUserMedia/AudioWorklet）

packages/ui/src/v2/components/icon.tsx                    [改] +microphone 一项

packages/opencode/src/server/openhive/gateway.ts          [改] features.voice + X-User-Id + openhive_uid
packages/opencode/test/server/openhive-gateway.test.ts    [改] FR-020/023/036

packages/app/e2e/voice/
├── voice.spec.ts                                         [新] 假麦克风 + routeWebSocket 全流程
└── voice-geometry.spec.ts                                [新] 1280×800 净增与预览带替换
packages/app/playwright.config.ts                         [改] +chromium-voice project

deploy/voice/                                             [新]
├── docker-compose.yaml
├── entrypoint.sh                                         # stt-server 包装入口：token 非空 + 模型校验后 exec（不派生镜像）
├── models.sha256.example                                 # 校验和格式样例；真实清单目标机生成（唯一哈希源）
├── stt/openhive.yaml
├── nginx/templates/voice.conf.template
├── nginx/entrypoint.sh                                   # 包装入口：export token 后再 exec 官方 entrypoint
├── assert-assets.ts                                      # 静态断言（不依赖 yq）：无 ports、secret 挂载、stt 配置逐键
├── check.sh
├── smoke.ts
├── MODELS.md
├── .env.example
└── README.md
```

**Structure Decision**：语音逻辑集中在新目录 `packages/app/src/ai-session/voice/`，
与右栏既有模块（`context-usage.tsx`、`model-control.tsx`、`session-docks.tsx`）同级；
唯一进入上游 `session-ui` 的能力是**可复用的插入配方**与**一个可选槽**；
服务端只在 fork 专属 `gateway.ts` 增字段/头/cookie；部署资产独立在 `deploy/voice/`，
不与 openhive 主栈混编排（同机、共享网络），便于单独停服回滚。
stt-server **直接使用上游镜像**，只用挂载的 entrypoint 做「token 非空 + 模型校验」与换配置；
nginx 同理，只用包装 entrypoint 导出 secret ⇒ 不派生任何镜像层（升级只换 tag）。

## 实现顺序（M1，按 TDD；每步先红后绿）

| 步 | 范围 | 完成判据（命令 → 结果） |
|---|---|---|
| M1-0 | 插入配方单点化（重构提交） | `packages/session-ui` 新用例先红；改调用后绿；`onPaste` 行为用例全绿；`attachments.ts` 未改；`bun run typecheck` 绿 |
| M1-1 | 网关：`features.voice` + `X-User-Id` + `openhive_uid` + 内部头验签 | `gateway.test.ts` 新用例红→绿；登录与 `/me` 键集合一致；伪造 cookie 不影响普通 `/me`；内部头下 uid 缺失/伪造 ⇒ 401 |
| M1-2 | 前端身份读取 + 能力探测 + 按钮渲染 | `auth/gateway.test.ts`、`voice-button.test.tsx` 红→绿；关闭/不支持时不渲染 |
| M1-3 | 状态机 + PCM + WS 协议 + 预览带 | `controller.test.ts`、`pcm-worklet.test.ts`、`voice-preview-strip.test.tsx` 红→绿；变异：拆插入/拆 `input_done`/拆 epoch 必红 |
| M1-4 | `session-panel` 接线（槽位/替换/取消/组合态） | 组件用例红→绿；提交/切会话/卸载均取消；已插入 final 保留 |
| M1-5 | 右栏 P0：空会话展开、有消息收起为「常用」 | 组件用例红→绿；菜单项=卡片；1280×800 由 e2e 量 |
| M1-6 | e2e（假麦克风 + routeWebSocket + `/auth/me` mock + 几何） | `--project=chromium-voice --list` 只列 voice/*（新 project 配 `testMatch`/`testIgnore`）；跑全绿；真实撤销与几何 |
| M1-7 | 部署资产 + 真栈验收 | 目标机 `check.sh` 11 项全过、冒烟 5 路、9 步演练；本机跑不了的记「未跑」 |

**提交拆分**：M1-0 单独一个重构提交；M1-1…M1-5 按用户故事/范围分开；部署资产单独一个；
每个提交信息标注「这是要保留的定制」并引用命中的 `LEARNINGS` 条目。

## 关键实现决策（详见 research）

1. **插入**复用 `execCommand("insertText")` 配方（保撤销栈）；**禁止**直接写 `draft` store
   （会 `replaceChildren` 毁撤销）。
2. **限流键**用签名 cookie `openhive_uid`，**不是** `auth_request_set` 的变量——后者在
   `limit_conn`/`limit_req` 的 preaccess 相位还是空串，nginx 不计空 key ⇒ 设计草图的限流会静默失效。
   该 cookie 必须**由内核验签**：`/_auth` 子请求带内部头 `X-Openhive-Voice-Auth: 1`，内核据此把
   cookie 的 `<policeNo>.<hmac>` 与当前会话做恒定时间比较，缺失/不符 401；否则换随机 cookie 就换
   限流桶，1 路/10 次每分的上限形同虚设。普通 `/me`（无内部头）不验签，避免影响既有调用方。
3. **429 文案分两类**：网关级握手拒绝浏览器看不到状态码（组合文案）；stt-server 先发
   `error` 再关闭（精确文案）。
4. **`?model=` 必填**：stt-server 缺省 `model="mock"`，漏参表现为「连上了但不出字」。
5. **`finalizing` 以 `session.closed` 收尾**，不用定时器猜；超时只在下一条入站消息时检查。
6. **模型失败 = 进程退出**，不是 `readyz: not_ready`；部署门禁 = 容器 running + readyz ready，
   模型校验放**挂载的容器入口脚本**（不派生新镜像）。
7. **FunASR 用本地模型目录**（`options.model=/app/models/...`），避免运行期 ModelScope 下载；
   `OMP/MKL_NUM_THREADS=1`，`pool_workers=16` 起步。
8. **e2e 假后端**用 Playwright `routeWebSocket`，不写假服务器；几何与撤销只在真浏览器验。
9. **e2e 身份**由 spec 内 `page.route("**/openhive/auth/me")` 伪造（`features.voice=true`）——
   `bun run dev` 鉴权网关默认关闭，不 mock 则麦克风按钮根本不渲染；现有 e2e 无 auth 夹具可复用
   （`e2e/utils/mock-server.ts` 对 `/openhive/*` 走 `route.fallback()`），暂不新建共享夹具。
10. **插入失败不丢字**：输入框**没有**长度上限（源码核对：无 `maxLength`；`attachments.ts:276`
   的 8000 是「粘贴转附件」阈值，不是硬上限）⇒ 不新增上限。FR-070 已按此口径改写为
   「插入失败时文字保留在预览带/待插队列 + Toast 提示可复制」，绝不静默截断或丢弃 `final`。
11. **半开连接清理**靠 nginx `proxy_read_timeout 300s`；stt-server 的 `max_session_seconds` 只在
   收到入站消息时检查（无后台定时器）⇒ 浏览器崩溃后不再发音频时，服务端不会自己超时（FR-071）。

## 风险与缓解

| 风险 | 缓解 |
|---|---|
| nginx 相位判断无法本机实测 | 契约写清依据；`check.sh` 在目标机第 1 项就验「第二路 429」，失效即红 |
| uid cookie 被轮换绕过限流 | 内核在 `/_auth` 子请求验签（内部头 + 恒定时间比较）；`check.sh` 第 6 项连换 10 个随机 uid 仍须 401 |
| 试点期 openhive 未容器化 | 两种 upstream 接法都写进 compose `.env.example`；标注 FR-064 前置 |
| `execCommand` 未来被移除 | Range 回退保留文字 + Toast 可复制；e2e 守住当前行为 |
| 模型目录布局随 FunASR 版本变 | `models.sha256` 逐文件校验和（`MODELS.md` 只引用）；升级需重新生成 |
| 后台标签节流/设备拔出 | 状态机错误态 + 资源释放；组件用例覆盖 |
| 预览带挤占结果区 | 只在录音期替换 `session-tools`；几何用例钉「消息区高度不降、输入框上沿不变」 |

## Complexity Tracking

> 无宪法违规，无需豁免。以下为**已记录的实现偏离/额外活动件**，供评审复核：

| 项 | 为什么需要 | 更简单的替代为何不够 |
|---|---|---|
| 新增 `openhive_uid` cookie | nginx 限流在鉴权前执行，拿不到 `auth_request` 的结果 | 用 `$openhive_user` 作限流键会命中空 key，nginx 不计入 ⇒ 限流完全不生效 |
| 内核在 `/_auth` 上验签 uid | 限流键必须不可轮换，否则「每用户 1 路」可被脚本用随机 cookie 绕过 | 不验签 ⇒ 每换一个随机值就换一个限流桶；用会话 JWT 作键 ⇒ 每次 `/me` 换发、值会变且不能跨设备对齐 |
| `finalizing` 等 `session.closed` | 服务端无后台定时器，最后一段 final 与收尾事件之间无其他信号 | 用固定超时收尾会在长句/慢机时丢最后一段 |
| 部署期模型校验放镜像入口 | 上游后端失败是 re-raise 退出，不是 `readyz` 不 ready | 只依赖 `readyz` 会把「进程在重启」误判成「正在初始化」 |
