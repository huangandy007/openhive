# Tasks: 语音转写集成（STT → AI 会话）

**Input**: Design documents from `docs/superpowers/specs/025-voice-transcription/`

**Prerequisites**: [plan.md](./plan.md) · [spec.md](./spec.md) · [research.md](./research.md) · [data-model.md](./data-model.md) · [contracts/](./contracts/) · [quickstart.md](./quickstart.md)

**Tests**: 本项目强制 TDD（宪法 §五 / 工作区 CLAUDE.md）。**每个任务都是一个垂直切片**：
先写会红的用例 → 改到绿 → 变异验证（拆掉修复必红）。任务描述里写明「红 / 绿」。

**Organization**: 按用户故事分阶段，每个故事可独立实现与独立验证。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行（不同文件、无未完成依赖）
- **[Story]**: 仅用户故事阶段有（US1 / US2 / US3 / US4）
- 每个任务都写清**入参 → 出参**与**红 / 绿**判据

## Path Conventions

Web 应用 + 侧车部署资产。仓库根 `D:\project\study\openhive\openhive`：

- 前端：`packages/app/src/`、`packages/session-ui/src/`、`packages/ui/src/`
- 内核：`packages/opencode/src/server/openhive/`
- e2e：`packages/app/e2e/`
- 部署：`deploy/voice/`（新增）

---

## Phase 1: Setup

仓库与工具链已就绪（Bun monorepo、Playwright 1.59.1、`packages/*` 全部存在），**无初始化任务**。
唯一的环境类工作在 US1 的 e2e 任务里完成（新增 `chromium-voice` project）。

---

## Phase 2: Foundational（阻塞全部故事）

**Purpose**: 两个被多个故事复用的共享件；完成后用户故事可并行。

- [x] T001 [P] 抽出插入配方单点并改 `onPaste` 调它，在 `packages/session-ui/src/v2/components/prompt-input/insert.ts`、`insert.test.ts`、`interaction.ts`、`packages/session-ui/package.json`（入：`HTMLElement` 编辑器、`string` 文本、`inputType`；出：`boolean` 是否插入成功；红：等价性用例——光标处插入 / 撤销一次 / 空串 / 插入后焦点仍在编辑器 / `execCommand` 失败走 Range；绿：`interaction.ts` 改调 helper，`attachments.ts` 不动）
- [x] T002 [P] 加语音字面量、`voice.*` i18n key（含错误文案）与身份开关读取，在 `packages/app/src/ai-session/voice/types.ts`、`packages/app/src/i18n/en.ts`、`packages/app/src/i18n/zh.ts`、`packages/app/src/auth/gateway.ts`、`packages/app/src/auth/gateway.test.ts`（入：`/me` 回包 JSON；出：`Identity.features?: { voice?: boolean }`，`readIdentity` fail-closed；`voice.*` 全量 key 在 T002 一次建齐，供 T005–T007 使用；红：`features` 缺失 / `{voice:"yes"}` / 未知子键 ⇒ 一律 `false` 且不影响其他字段；`en`/`zh` 键集合一致且 `zh` 值为唯一对外文案；绿：逐字段读取）

**Checkpoint**: 插入可复用、开关可判定；US1/US2/US3/US4 可开始。

---

## Phase 3: User Story 1 - 点一下，说话，文字落进输入框（P1）

**Goal**: 点麦克风 → 授权 → 边说边出字 → 结束后逐段插入输入框（可撤销、不自动发送）。

**Independent Test**: 假麦克风 + `routeWebSocket` 回放 partial/final，在真 Chromium 断言预览带、插入、撤销、取消；不需要 nginx/Python。

- [x] T003 [P] [US1] 实现 PCM worklet 纯函数，在 `packages/app/src/ai-session/voice/pcm-worklet.js`、`pcm-worklet.d.ts`、`pcm-worklet.test.ts`（入：`Float32Array` 采样、源采样率；出：16kHz Int16 小端、40ms=1280 字节帧；红：48k 正弦降采样后频率/幅度在容差内、帧长恒 1280、`registerProcessor` 守卫可被 Bun import；绿：实现 `downsample`/`floatToPcm16`/`sliceFrames`）
- [x] T004 [P] [US1] 实现语音状态机与 WS 协议骨架，在 `packages/app/src/ai-session/voice/controller.ts`、`controller.test.ts`（入：注入 `getUserMedia`/WS 工厂/AudioContext 工厂/`onFinal`/`onPreview`/`onError`；出：`{ toggle, cancel, state(), elapsedMs() }`；红：每条迁移恰一次、重入被拒、过期 epoch 回调被丢、`input_done` 后等 `session.closed`、空 final 跳过、`bufferedAmount > 64KB` 时丢帧且计数递增（FR-013）；绿：按 data-model §1 实现）
- [x] T005 [P] [US1] 实现 40px 预览带 + 取消按钮，在 `packages/app/src/ai-session/voice/voice-preview-strip.tsx`、`voice-preview-strip.test.tsx`（入：`{ phase, stable, volatile, elapsedMs, onCancel }`；出：40px DOM、`aria-live` 只播 stable、右侧键盘可达取消按钮；红：stable/volatile 分段、`finalizing` 清空半成品、取消点击回调一次；绿：实现组件）
- [x] T006 [P] [US1] 实现麦克风按钮与能力探测，在 `packages/app/src/ai-session/voice/voice-button.tsx`、`voice-button.test.tsx`、`packages/app/src/ai-session/voice/support.ts`、`packages/ui/src/v2/components/icon.tsx`（入：`{ state, available, onToggle }`；出：`IconButtonV2` + `aria-pressed` + `aria-label`；红：`available=false` 不渲染、recording 时 `aria-pressed=true`、键盘 Enter/Space 触发一次；绿：加 `microphone` 图标项并实现）
- [x] T007 [US1] 在右栏接上槽位与编辑器捕获，在 `packages/app/src/ai-session/session-panel.tsx`、`session-panel.test.tsx`、`packages/app/src/ai-session/ai-session-slot.tsx`、`packages/session-ui/src/v2/components/prompt-input/index.tsx`（入：`语音可用` prop、`useCommand()`；出：`leadingActions` 渲染在工具栏首位、controller 传 `onEditor` 捕获编辑器元素、`voice.toggle` 注册；红：不传 prop 时 DOM 逐字不变、传时按钮在首位、`onEditor` 收到元素；绿：加可选 prop 并接线）
- [x] T008 [US1] 录音期原地替换 `session-tools` 并在所有出口取消，在 `packages/app/src/ai-session/session-panel.tsx`、`session-panel.test.tsx`（入：语音状态；出：`recording`/`finalizing` 时预览带占位、工具条不在 DOM，结束后恢复；提交/切会话/卸载/取消均触发 `cancel()`；红：FR-005/009/012/040 用例；绿：条件渲染 + 清理接缝）
- [x] T009 [US1] 实现 final 插入队列与组合态，在 `packages/app/src/ai-session/voice/insert-queue.ts`、`insert-queue.test.ts`、`packages/app/src/ai-session/session-panel.tsx`（入：`final.text`、当前编辑器、`isComposing`；出：按到达顺序调用 T001 的 helper；组合态暂缓、`compositionend` 后逐段插入；插入失败保留文字 + Toast；红：FR-010/065/066/067/070 用例；绿：实现队列。**命名**：不与 session-ui 的 `insert.ts` 同名，避免 grep 落点混淆）
- [x] T010 [US1] 写假麦克风全流程 e2e，在 `packages/app/e2e/voice/voice.spec.ts`、`packages/app/playwright.config.ts`（入：Chromium 假麦克风参数、`routeWebSocket` 回放、`/openhive/auth/me` mock；出：新增 `chromium-voice` project（`testMatch`/`testIgnore`），场景 1–6 全绿；红：`--list` 只列 voice/*、关闭态 `features.voice=false` 不渲染按钮；绿：场景 1–6 + 真实 `Control+z`）

**Checkpoint**: US1 可独立验收（组件/单元 + e2e），不依赖服务端。

---

## Phase 4: User Story 2 - 只有登录民警能接入，且语音端口不暴露（P1）

**Goal**: 身份回包带开关与限流键；nginx 同源鉴权/限流；stt-server 不暴露端口、token 必填。

**Independent Test**: `gateway.test.ts` 全绿（本机）；`check.sh` 11 项矩阵在目标机全过。

- [x] T011 [US2] 扩展身份回包字段/头/cookie，在 `packages/opencode/src/server/openhive/gateway.ts`、`packages/opencode/test/server/openhive-gateway.test.ts`（入：`identity`、`OPENHIVE_VOICE_ENABLED`；出：`features.voice`（登录与 `/me` 同形状）、`X-User-Id: policeNo`、`Set-Cookie: openhive_uid=<policeNo>.<hmac>` 与会话 cookie 同一数组、登出清空；红：FR-020/023/036 用例 + `getSetCookie()` + `toMatchObject`；**`policeNo` 缺失/空 ⇒ 不签发 `features.voice`/`X-User-Id`/`openhive_uid`（fail-closed）**；绿：实现）
- [x] T012 [US2] 在内部头上验签 uid，在 `packages/opencode/src/server/openhive/gateway.ts`、`packages/opencode/test/server/openhive-gateway.test.ts`（入：`X-Openhive-Voice-Auth: 1` + `openhive_uid` cookie + 当前会话身份；出：缺失/伪造/不符 ⇒ 401，相符 ⇒ 200；普通 `/me` 不验签；红：三条验签用例 + 普通 `/me` 带伪造 cookie 仍 200；绿：`node:crypto` HMAC + `timingSafeEqual`，按最后一个 `.` 拆分）
- [x] T013 [US2] 写 nginx 模板、两个 entrypoint、compose 与 stt 配置，在 `deploy/voice/nginx/templates/voice.conf.template`、`deploy/voice/nginx/entrypoint.sh`、`deploy/voice/entrypoint.sh`、`deploy/voice/docker-compose.yaml`、`deploy/voice/stt/openhive.yaml`、`deploy/voice/models.sha256.example`、`deploy/voice/assert-assets.ts`（入：`OPENHIVE_ORIGIN`/`OPENHIVE_UPSTREAM`/`STT_UPSTREAM`/secret；出：Origin 403 先于 auth、preaccess 用 `$cookie_openhive_uid` 限流、`/_auth` 带内部头、`/openhive/` 剥内部头、stt 无 `ports:`、token 非空才启动；stt 配置按 data-model §7.3 含 FunASR 本地模型路径、`max_sessions=24`、`max_session_seconds=300`、`drop_oldest`、`silero`、`pool_workers=16`、`auth.tokens` 非空；**`models.sha256` 唯一哈希源由目标机生成，仓库只放 `.example` 样例**；红：`bun deploy/voice/assert-assets.ts` 先红（不依赖 `yq`：文本断言 `ports:` 缺失、secret 挂载、stt 配置逐键存在、`.example` 格式合法；`sh -n` 语法）；绿：生成资产后全绿。实现时可按「nginx/入口」与「stt 配置」拆两个提交，不增任务号）
- [x] T014 [US2] 写状态码矩阵与冒烟脚本，在 `deploy/voice/check.sh`、`deploy/voice/smoke.ts`、`deploy/voice/.env.example`、`deploy/voice/MODELS.md`、`deploy/voice/README.md`（入：部署后的 URL/合法会话 Cookie/内部 token 文件；出：`check.sh` 11 项（含第 10 项握手频率 `limit_req`、第 11 项既有 `/openhive/*` 路径转发无回归）、`smoke.ts` 5–10 路合成音频；`MODELS.md` 只记来源/许可并引用 `models.sha256`，不复制哈希；红：`sh -n` 与静态内容检查；绿：目标机执行 11 项全过，本机记「未跑」）

**Checkpoint**: 身份与限流闭环可测；部署资产可评审。

---

## Phase 5: User Story 3 - 语音出问题时，主业务照常（P2）

**Goal**: 权限拒绝、401/429/4408/断线/设备拔出/后台节流都有明确提示，且不影响聊天。

- [x] T015 [US3] 补齐错误映射与边界路径，在 `packages/app/src/ai-session/voice/controller.ts`、`controller.test.ts`、`packages/app/src/utils/toast.tsx`（入：`error.code`/关闭码 4401/4404/4408/4429/1006、`track.ended`、`visibilitychange`；出：状态 `error`/`idle` + 对应 `voice.error.*` 文案（key 已在 T002 建齐）+ 资源释放；红：每个错误码/边界一条用例，401 不重试、429 允许重试、4408 保留已插入；绿：实现映射）

**Checkpoint**: 语音全挂时，文本输入/会话/案件分析不受影响（停容器演练在 T018）。

---

## Phase 6: User Story 4 - 右栏把空间还给 AI 结果（P2，仅 P0+P2）

**Goal**: 有消息后 `CommonCards` 收起为「常用」；预览带不挤占结果区。

- [x] T016 [US4] 让常用卡片按轮次收起为「常用」菜单，在 `packages/app/src/ai-session/session-panel.tsx`、`session-panel.test.tsx`、`packages/app/src/i18n/{en,zh}.ts`（入：`轮次()` 与 `projection.common`；出：0 轮显示卡片、≥1 轮只显示 `session-tools` 右侧「常用」按钮 + `MenuV2` 浮层，选中仍走 `onPick`；红：0/≥1 轮渲染、菜单项与卡片一一对应；绿：条件渲染）
- [x] T017 [US4] 写右栏几何 e2e，在 `packages/app/e2e/voice/voice-geometry.spec.ts`（入：1280×800、0 轮/≥1 轮、录音前/中/后；出：`[data-slot="session-turns"].clientHeight` 差 ≥70px、输入框上沿三者相等、录音中预览带 40px、021 技能快捷条仍存在且可点；红：先量出当前值；绿：P0 完成后达标；变异：把收起改回常驻 ⇒ 必红）

**Checkpoint**: FR-041 的可测代理成立；FR-040 无布局残留。

---

## Phase 7: 收尾（跨故事）

- [x] T018 记录 M1 验收缺口（**运行期未跑，不代表 M1 通过**）：在 `docs/superpowers/specs/025-voice-transcription/quickstart.md` §3、`deploy/voice/README.md`（入：目标机（Linux+docker+nginx）、5–10 名试点账号；出：`check.sh` 11 项全过、5 路冒烟、一级/二级回滚演练通过、stt-server 容器无新增落盘文件且日志无转写文字（FR-030 抽检）、CER 盲测与 20/40 路压测记「未跑/M2」；红：任一项失败即非 0；绿：9 步 + 回滚全过）。本机只落缺口表，运行期判据均待目标机执行，见 `quickstart.md §3.6`

---

## Dependencies & Execution Order

### Phase Dependencies

- **Foundational（T001–T002）**: 无依赖，可立即开始；**阻塞全部用户故事**。
- **US1（T003–T010）**: 依赖 T001（插入）、T002（开关）。
- **US2（T011–T014）**: T011/T012 只依赖 T002（形状）；T013/T014 依赖 T012 的契约。
- **US3（T015）**: 依赖 T004（状态机）。
- **US4（T016–T017）**: 依赖 T007（右栏接线）。
- **收尾（T018）**: 依赖 T010、T012、T014、T017。

### Within Each Story

- 先写用例并确认**红** → 再实现 → 变异验证（拆掉修复必红）→ 门禁。
- 门禁命令（受影响 package 内跑，禁止仓库根 `bun test`）：

```bash
cd packages/session-ui && timeout 300 bun test src/v2/components/prompt-input
cd packages/app && timeout 300 bun run test:unit && timeout 300 bun run test:components
cd packages/opencode && timeout 300 bun test test/server/openhive
bun run lint && bun run typecheck   # 仓库根
```

### Parallel Opportunities

- T001 与 T002 并行（不同 package）。
- T003 / T004 / T005 / T006 并行（四个互不依赖的文件）。
- T011 与 T013 可并行（内核 vs 部署资产，接口以契约冻结）。
- T016 与 T015 可并行（右栏 vs 错误态）。

---

## Parallel Example: Foundational + US1 起步

```bash
# 两条线同时开工：
Task: "T001 插入配方单点化（session-ui）"
Task: "T002 语音字面量 + 身份开关读取（app）"

# Foundational 完成后，四个组件级任务并行：
Task: "T003 PCM worklet"
Task: "T004 状态机与 WS"
Task: "T005 预览带"
Task: "T006 麦克风按钮"
```

---

## Implementation Strategy

### MVP First

1. 完成 Phase 2（T001–T002）。
2. 完成 US1（T003–T010）→ **STOP 验证**：e2e 全绿（假后端，不需要服务端）。
3. 完成 US2（T011–T014）→ 网关测试绿；部署资产交目标机。
4. 完成 US3 + US4（T015–T017）。
5. T018 真栈验收。

### 提交拆分（按 plan）

- T001 单独一个**重构**提交（行为等价，先测后改）。
- T002/T011/T012 一个「身份回包扩展」提交。
- T003–T009 按 US1 一个提交（或按组件拆）。
- T010/T017 e2e 一个提交。
- T013/T014 部署资产一个提交。
- T015/T016 按 US3/US4 各自提交。
- 每个提交信息标注「这是要保留的定制」并引用命中的 `LEARNINGS`（`#002-06`、`#005-18`、`#005-32`、`#013-12`）。

### 明确不纳入（M2 / 非本 feature）

- US5（20–40 路压测与扩容）、US6 的完整告警：M2 门禁，不在本任务清单。
- openhive 容器化：FR-064 独立前置任务，不是本 feature 的交付物。
- 热词/标点/数字规范化/大模型纠错：第二期。

---

## Notes

- `[P]` = 不同文件且无未完成依赖。
- 每个任务的「红」必须真的先跑红；跑不了的环境类判据（nginx/docker）记「未跑」，不写成已覆盖。
- 几何与撤销只认真浏览器（`#005-32` / `#013-12`）；组件测试不量几何。
- 变异验证按 `LEARNINGS #003-03` 三类据实记录。
