# Run Report · .md / .txt 文档编辑语音输入（030）

- 日期：2026-12-25
- 分支：`feat/030-document-voice-input`（隔离 worktree：`.claude/worktrees/030-document-voice-input`，基线 `14bfdfabfc`）
- 状态：T001–T018 全部实现；逐任务评审 + 最终整分支评审 + 修复波 A（含定向复审）+ 复审 B（测试隔离/类型/文档/TDD 证据）完成；**未合并、未推送**；主检出 `multi-tenant` 未改动。HEAD 见 `git log`（本报告提交本身会使 HEAD 前移）。
- 规格：`spec.md`（FR-001..FR-022 / TDD-001..TDD-010）、`plan.md`、`tasks.md`、`research.md`、`data-model.md`、`contracts/`、`quickstart.md`、`tdd-evidence.md`。

## 1. 交付内容

- **共享语音层**：把 025 通用语音模块迁至 `packages/app/src/voice/`（纯重构提交），右栏专属 `insert-queue/proofread-run/proofread-replace/caret` 原位保留。
- **共享适配**：`VoiceController` 可选 `onStateChange`；`VoiceProofreadStrip` 可选 `text`/`unavailable`；`VoiceButton` 可选 `disabled`/`hint`（hint 分隔符按 locale：中文 `，`、英文 `, `）；新增 `capture-coordinator`（单路采集协调）与 `model-source`（登记即预热、`prewarmVoiceModelSource()`、生产安全 `清空语音模型来源()`、复用右栏 `local.model.current()` 模型源）。
- **文档侧**：`voice-draft-store`（按路径内存草稿 + 按路径共享校对代次，无持久化）、`voice-panel-prefs`（高度/字号会话内偏好 + ResizeObserver 视口钳制守卫）、`voice-insert-target`（选区解析 + textarea 插入 + `execCommand` 值变化校验/回退校验）、`voice-draft-controller`（采集/追加/输入法队列、`composing()`/`canInsert()` 插入守卫、共享代次校对竞态、清空/插入/生命周期）、`voice-panel.tsx`（入口/面板/预览/校对/操作栏；`compositionend` 前同步提交文本）。
- **RichtextView 接入**：`创建RichtextView(voice?)` 工厂；仅 `.md/.txt` 编辑态显示；默认身份闸 `features.voice === true && isVoiceSupported()`；`onBlur` + 选区记忆；插入走既有 `改草稿`（自动保存/冲突/原生撤销）；分屏/隐藏/切预览/卸载取消录音与在途校对并保留草稿。
- **右栏兼容**：每实例唯一采集 owner `prompt#<n>`（同页多实例互斥、卸载只释放自己的锁；仅 idle 开始前申请，error 仅 dismiss），互斥禁用 + 「另一处正在语音输入」提示；模型源随 `现在认的模型` effect 重新登记/预热，工作区卸载/换项目清空。
- **生命周期**：切换文档/预览/卸载按路径保留草稿；换项目与工作区卸载清空全部语音草稿与模型来源。
- **i18n**：新增 13 个 `voice.document.*` / `voice.capture.busy` 文案（en 类型占位 + zh 固定中文）。
- **测试/验收**：单元、组件、真实组件分屏生命周期、FR 覆盖守卫（含 skip/todo/条件/describe 级禁用排除）、FR 覆盖 22/22、真 Chromium e2e（21 条）、真栈 PGlite e2e（新增 spec 未在本机重跑，见缺口）。
- **复审 B 测试隔离/类型/卫生**：
  - `voice-draft-store.test.tsx` 的 FR-020 存储探针改为实例级 `Object.defineProperty`（含 local/sessionStorage 与写入探针），先跑 `reading-size.test.ts` 不再失败；
  - `voice-draft-controller/store`、`voice-panel-prefs`、`capture-coordinator` 测试转 `.test.tsx`，由 browser 条件组件脚本运行，移除进程级 `mock.module("solid-js")` 泄漏；`voice-fr-coverage.test.ts` 仍扫描并 5 pass；
  - `e2e/tsconfig.json` 纳入 `./voice/**/*.ts` 与 i18n 依赖，`document-voice.spec.ts` 纳入 `typecheck:e2e`（voice 0 错）；
  - 清理 e2e 未用夹具/选项/陈旧注释；`pane-visibility.pane()` 注明保留；`voice-panel.test.tsx` 无未用 mock；
  - 文档契约/数据模型/计划/研究/任务/quickstart/本报告与 `tdd-evidence.md` 同步终态。
- **文档版本化**：`docs/superpowers/specs/030-document-voice-input/` 10 个文件（新增 `tdd-evidence.md`）已提交；本报告另提交。

## 2. 任务完成情况（T001–T018）

| 任务 | 提交 | 评审 |
|---|---|---|
| T001 共享语音层搬迁 | `fc4efd34ea` | 通过 |
| T002 共享接口适配 | `f14e463cd2` | 通过 |
| T003 采集协调器 | `ecd01f27b6` | 通过 |
| T004 模型源 | `983b599537` | 通过 |
| T005 草稿 store | `4ee6f4d45c` | 通过 |
| T006 i18n 文案 | `9764285b6e` | 通过 |
| T007 界面偏好 | `9dc6babd4e` | 通过 |
| T008 控制器核心 | `2a89608322` | 通过 |
| T009 面板 UI | `bc14894e74`→`d32c1d5b86`（FR-008 ResizeObserver 修复） | 修复后通过 |
| T010 RichtextView 接入 | `e459713b66`→`bff1fdb612`（默认能力闸测试/扩展名复用） | 修复后通过 |
| T011 自动校对编排 | `65914c938c`→`d5834e6a27`（clear 不抑制后续自然收尾） | 修复后通过 |
| T012 校对状态/按钮 | `34a0752d57`→`931ff8b444`（空文本守卫测试/样式） | 修复后通过 |
| T013 插入纯函数 | `7cc8e71513` | 通过 |
| T014 插入接线 | `c61621f53e`→`2f8f38ae33`（IME 待定稿清理/选区测试） | 修复后通过（后续复审改「组合中禁用插入」） |
| T015 右栏协调/模型注册 | `931da3d77f` | 通过 |
| T016 生命周期/换项目清理 | `e669495e8c` | 通过 |
| T017 FR 覆盖守卫/门禁 | `1243028449`→`89e63fb012`→`a3b58b93fc`（5 项变异证据/守卫防绕过） | 2 轮修复后通过 |
| T018 真浏览器/真栈 e2e | `8d9772d8a3` | 通过 |

**修复历史**：

- 最终整分支评审后修复波：`50f785dea2`（分屏/隐藏 pane 取消、`onBlur` 折叠光标记忆、`requesting_permission/connecting` 禁止插入、模型源最后值回退）；`eddc69fc99`（真栈 voice 开关与假麦克风按 spec 隔离、失焦光标 e2e）；`114e124a00`（规格/契约更新文档）；`42c3526c0b`（运行报告）。
- **复审 A**（见 `.superpowers/review-fixes/fix-a-report.md`）：
  - `31b740ebdd`：同路径共享校对代次、IME 插入守卫（`composing()`/`canInsert()`）、`compositionend` 提交文本同步、`写入语音文本` 值变化校验回退、`.txt` 插入集成、预览取消不校对、无记忆末尾回退。
  - `b7c27fc952`：右栏唯一 owner `prompt#<n>`、模型来源登记预热与生产安全重置、高度视口钳制守卫、分屏隐藏独立测试、AI/workspace 静态接线守卫。
  - `798dfbaea0`：真 Chromium FR-002 身份闸、CDP 真 IME 组合、尾随 input、选区/滚动、长文本滚动 e2e。
- **复审 B**：`584286daf7`：存储探针实例化、`.test.tsx` 转换移除 solid-js 进程级 mock、e2e tsconfig 覆盖、e2e 夹具/注释清理、VoiceButton hint locale 分隔符；随后文档与 `tdd-evidence.md` 同步提交（本报告所在提交）。

## 3. 验证结果（实测输出摘要）

| 范围 | 结果 |
|---|---|
| 基线（搬迁前 025 语音） | 120 unit + 36 component pass |
| 复审 A 单元（solid，5 文件） | 133 pass / 0 fail（243ms）；`voice-insert-target.test.ts` 末次 16 pass |
| 复审 A 组件（browser，3 文件） | 69 pass / 0 fail；workspace-entry 276 pass；session-panel 171 pass |
| 复审 A 真 Chromium e2e `document-voice.spec.ts` | **21 passed (1.1m)**（此前运行报告的 15/16 为陈旧数字，已更正） |
| 复审 B 单元/覆盖（solid，4 文件） | 52 pass / 0 fail / 257 expect（含 coverage；coverage 单独 5 pass） |
| 复审 B 转换测试（browser，4 文件：capture-coordinator、draft-controller、draft-store、panel-prefs） | 115 pass / 0 fail / 675 expect（560ms） |
| 复审 B 组件（browser，8 文件：转换 4 + voice-button、voice-panel、voice-richtext、voice-split-lifecycle） | 208 pass / 0 fail / 1733 expect（2.32s） |
| 复审 B 回归（browser，5 文件：session-panel、workspace-entry、richtext-view、draft-store、reading-size） | 559 pass / 0 fail / 1700 expect（21.49s） |
| 复审 B 存储探针顺序（browser `reading-size.test.ts` ↔ `voice-draft-store.test.tsx` 两向） | 各 25 pass / 0 fail；solid 下 `-t FR-020` 两向各 1 pass（reactivity 用例按设计需 browser，见缺口） |
| 复审 B 真 Chromium e2e `document-voice.spec.ts` | **21 passed (1.2m)**；`playwright test --list` 21 tests |
| 真栈 e2e `e2e/real-stack/richtext-voice-real.spec.ts` | **修复后补跑 5 passed (1.7m)**（隔离 TEMP/端口 3027/4727，E2E_BROWSER=chromium-1234；复审 A/B 当时未跑，后由主会话复验通过） |
| 既有真栈几何 `center-split-divider-real` | 早前修复波 1 passed（本次未重跑） |
| `packages/app` typecheck | EXIT 0 |
| `packages/app` `typecheck:e2e` | EXIT 2：**4 条既存错误 / 3 个即存文件**（`sidebar-project-switch-real.spec.ts` ×2、`slash-probe-real.spec.ts` ×1、`stack.ts` ×1）；`document-voice.spec.ts` 与 `voice/**/*.ts` **0 错** |
| 定向 oxlint（B 改动 9 文件） | 0 errors / 52 warnings（多为 e2e `evaluate` 既存断言风格） |
| `grep mock.module("solid-js")`（packages/app src/e2e） | 无命中（仅注释提 `mock.module`；全局 `packages/session-ui/test/solid-jsx.ts` 为既有 preload 不在本次范围） |
| T017 覆盖守卫 | 5 pass；FR-001..FR-022 22/22；扫描范围内无禁用/跳过测试定义 |
| 根 `bun run lint` | 早前修复波记录仅 1 条既存 error（`packages/session-ui/src/v2/components/prompt-input/index.tsx:179`）；本次仅跑定向 oxlint |

## 4. TDD 证据与 SC-009 口径（如实更正）

- 此前的「每任务 RED→GREEN→变异」表述**过强**：原始逐任务草稿日志不在仓库，无法逐条审计。仓库可核验的是提交历史、测试断言、FR 覆盖守卫 22/22，以及 `tdd-evidence.md` / `fix-a-report.md` 记录的变异实测。
- 复审 B 在 `tdd-evidence.md` 中**实际重跑**了 12 组变异并记录命令与红用例：
  - FR-008 高度/字号边界（6 红）、偏好持久化注入（1 红）、分屏/隐藏取消（4 红）、控制器生命周期 cancel/release（3 红）、换项目/卸载清空（2 红）；
  - 复审 A 关键项：路径代次令牌（6 红，含 `Expected "原稿" Received "A 的旧校对稿"`）、模型登记预热（10 红）、FR-002 身份闸（1 红）、右栏唯一 owner（7 红）、高度视口钳制守卫（1 红，`Expected 300 Received 200`）、IME 插入守卫（5 红）。
- **SC-009 状态：部分满足**。FR 覆盖与关键变异可审计；其余 TDD-004 条目的原任务级红/变异记录未入库，`tdd-evidence.md` 已列为缺口，不写成「已完整覆盖」。
- 真浏览器/真栈未跑项仍如实记入 §5，不把 happy-dom 结论写成真实撤销/几何已验证。

## 5. 缺口 / 未跑项（如实记录）

1. **真实 STT 服务、真实 LLM 校对、远端 PG 真栈、quickstart §5 人工验收清单**未跑；语音链路用假 STT WS、假 proofread、PGlite 真栈；真实 STT/LLM 仍属部署环境验收。
2. **真栈 e2e**：`e2e/real-stack/richtext-voice-real.spec.ts` 修复后已由主会话补跑 **5 passed**（隔离 TEMP/端口 3027/4727）；其余约 38 条既有真栈 spec 未全量复跑；`center-pane-space-real` / `richtext-reading-size-real` 曾出现内容尚在读取即量几何的既有时序 flake（无 A/B 基线复跑证据）。
3. **全量 `test:unit`** 存在约 37 条既存失败（`i18n/parity.test.ts` 其他 locale 缺 025 以来 voice key、bundler solid jsxDEV 等），未在本次处理；`typecheck:e2e` 有 4 条既存错误（3 文件），未改弱类型/测试。
4. **测试/边界小缺口**：`insert` 在「编辑器不可用/预览早退」的直接单测未单列（由预览态不渲染 + 控制器 `applyInsert` 失败/拒绝用例间接覆盖）；高度拖动极值的 happy-dom 组件用例仅覆盖视口钳制与写回，极值几何归真 Chromium e2e；`ai-session-slot` 的 effect 重新登记/预热无法在 `bun test` 挂载验证（由 `model-source` 单测 + 静态接线守卫 + workspace 清空测试覆盖），未补「右栏切模型→折叠→文档校对」真栈 e2e；CDP 真 IME 提交路径不派发尾随 input，尾随 input 用真实 DOM 合成事件覆盖。
5. **复审 B 验证口径**：`voice-draft-store.test.tsx` 已转 browser 组件集合；若强行用 `--conditions=solid` 跑全文件，响应式读取用例会按设计失败（server 构建不追踪依赖），因此 solid 顺序验证针对 FR-020 探针（`reading-size` ↔ `store` 两向）与 browser 全套；`quickstart`/`plan` 已按此更新。
6. **换项目清空模型来源后**，若右栏保持挂载且 `现在认的模型` 不再变化，来源保持清空直到模型变化/重挂（有意不沿用旧项目模型）。

## 6. 做的裁定（Rulings）

1. **T008 acquire owner 先于重置校对状态**：失败获取不误清既有 valid 校对结果；契约已同步为「先 `tryAcquire`，成功后再重置/推进代次」。
2. **T012 校对状态文案走 `language.t` keys 而非硬编码中文**：中文文案与 FR-022 完全一致且防漂移；成本：英文环境显示 en 占位（产品仅中文）。
3. **T015 模型源 + 唯一 owner**：模型源改为登记即预热、模型变化 effect 重登记、换项目/卸载清空；右栏 owner 由固定 `"prompt"` 改为每实例 `prompt#<n>`，解决 dev 双挂载自锁与同页多实例互丢锁；成本：依赖精确 `"prompt"` 的测试/调用方需改为 `/^prompt#\d+$/`。
4. **T016 分屏/隐藏 pane 取消与项目清空**：按 spec 严格实现分屏/隐藏 pane 取消并补真实 `RichtextView` + `PaneVisibilityContext` 测试；换项目/卸载同时清空草稿与模型来源。
5. **复审 A IME 插入策略**：组合中/待定稿未冲刷时禁用并拒绝插入（不改写 flush 时序），避免静默丢 final；废止旧「插入丢弃待定稿」契约。
6. **复审 B 测试隔离**：`.test.tsx` 走 browser 条件组件脚本而非进程级 `mock.module("solid-js")`；存储探针改用实例级 `Object.defineProperty`（happy-dom Proxy 绑定后原型 spy 会因文件顺序失效）；e2e tsconfig 纳入 voice 与 i18n 依赖（`rootDir=..` + composite 需显式列文件）。
7. **复审 B TDD 口径**：不伪造原始逐任务日志；新增 `tdd-evidence.md` 记录本次实测变异，并明确 SC-009 为部分满足。

## 7. 收尾状态与选项

- worktree：`D:\project\study\openhive\openhive\.claude\worktrees\030-document-voice-input`
- 分支：`feat/030-document-voice-input`，HEAD 见 `git log`（含本报告提交）。
- 主检出 `multi-tenant` 未被修改/合并/推送；本报告提交后工作区干净。
- 可选收尾：① 本地合并回 `multi-tenant`；② 推送并创建 PR；③ 保留分支/Worktree 待审阅。**默认保留，不自动合并/推送。**
