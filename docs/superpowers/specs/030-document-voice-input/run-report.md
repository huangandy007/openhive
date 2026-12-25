# Run Report · .md / .txt 文档编辑语音输入（030）

- 日期：2026-12-25
- 分支：`feat/030-document-voice-input`（隔离 worktree：`.claude/worktrees/030-document-voice-input`，基线 `14bfdfabfc`）
- 状态：T001–T018 全部实现；逐任务评审 + 最终整分支评审 + 单次修复波 + 定向复审完成；**未合并、未推送**；主检出 `multi-tenant` 未改动。
- 规格：`spec.md`（FR-001..FR-022 / TDD-001..TDD-010）、`plan.md`、`tasks.md`、`research.md`、`data-model.md`、`contracts/`、`quickstart.md`。

## 1. 交付内容

- **共享语音层**：把 025 通用语音模块迁至 `packages/app/src/voice/`（纯重构提交），右栏专属 `insert-queue/proofread-run/proofread-replace/caret` 原位保留。
- **共享适配**：`VoiceController` 可选 `onStateChange`；`VoiceProofreadStrip` 可选 `text`/`unavailable`；`VoiceButton` 可选 `disabled`/`hint`；新增 `capture-coordinator`（单路采集协调）与 `model-source`（复用右栏 `local.model.current()` 模型源，保留最后有效模型回退）。
- **文档侧**：`voice-draft-store`（按路径内存草稿，无持久化）、`voice-panel-prefs`（高度/字号会话内偏好）、`voice-insert-target`（选区解析 + textarea 插入）、`voice-draft-controller`（采集/追加/输入法队列/校对代次竞态/清空/插入/生命周期）、`voice-panel.tsx`（入口/面板/预览/校对/操作栏）。
- **RichtextView 接入**：`创建RichtextView(voice?)` 工厂；仅 `.md/.txt` 编辑态显示；`onBlur` + 选区记忆；插入走既有 `改草稿`（自动保存/冲突/原生撤销）；分屏/隐藏/切预览/卸载取消录音与在途校对并保留草稿。
- **右栏兼容**：协调器 owner `"prompt"`（仅 idle 开始前申请，error 仅 dismiss），互斥禁用 + 「另一处正在语音输入」提示；模型源在右栏注册并保留回退。
- **生命周期**：切换文档/预览/卸载按路径保留草稿；换项目与工作区卸载清空全部语音草稿。
- **i18n**：新增 13 个 `voice.document.*` / `voice.capture.busy` 文案（en 类型占位 + zh 固定中文）。
- **测试/验收**：单元、组件、真实组件分屏生命周期、FR 覆盖守卫（含 skip/todo/条件/describe 级禁用排除）、FR 覆盖 22/22、真 Chromium e2e、真栈 PGlite e2e。
- **文档版本化**：`docs/superpowers/specs/030-document-voice-input/` 9 个文件已提交（含契约更新）；本报告另提交。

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
| T014 插入接线 | `c61621f53e`→`2f8f38ae33`（IME 待定稿清理/选区测试） | 修复后通过 |
| T015 右栏协调/模型注册 | `931da3d77f` | 通过 |
| T016 生命周期/换项目清理 | `e669495e8c` | 通过 |
| T017 FR 覆盖守卫/门禁 | `1243028449`→`89e63fb012`→`a3b58b93fc`（5 项变异证据/守卫防绕过） | 2 轮修复后通过 |
| T018 真浏览器/真栈 e2e | `8d9772d8a3` | 通过 |

**最终整分支评审后修复波**（单次修复 + 定向复审通过）：

- `50f785dea2`：终审 Critical（分屏/隐藏 pane 取消录音与校对）+ Important（`onBlur` 折叠光标记忆、`requesting_permission/connecting` 禁止插入、模型源最后值回退）。
- `eddc69fc99`：真栈 voice 开关与假麦克风按 spec 隔离；新增失焦光标真 Chromium e2e。
- `114e124a00`：提交 030 规格/计划/契约更新文档。

## 3. 验证结果（实测输出摘要）

| 范围 | 结果 |
|---|---|
| 基线（搬迁前 025 语音） | 120 unit + 36 component pass |
| 最终修复波单元（solid） | 94 pass / 0 fail |
| 最终修复波组件（browser） | 109 pass / 0 fail（含分屏生命周期、面板、RichtextView） |
| 真 Chromium mock e2e `e2e/voice/document-voice.spec.ts` | 16 passed |
| 真栈 e2e `e2e/real-stack/richtext-voice-real.spec.ts`（隔离 TEMP/端口 3015/4715） | 5 passed |
| 既有真栈几何 `center-split-divider-real` | 1 passed |
| T017 覆盖守卫 | 5 pass；FR-001..FR-022 22/22；扫描范围内无禁用/跳过测试定义 |
| T017 单元/组件回归 | 242 pass（11 文件）+ 620 pass（9 文件）+ 43 pass（draft-store/reading-size） |
| T018 mock e2e / 真栈 / 既有 025 语音 e2e | 15 / 5 / 11 passed |
| `packages/app` typecheck | EXIT 0 |
| `packages/app` `typecheck:e2e` | 4 条既有错误（非本次改动；`sidebar-project-switch-real.spec.ts`、`slash-probe-real.spec.ts`、`stack.ts`） |
| 根 `bun run lint` | 0 error 之外仅 1 条既有 error（`packages/session-ui/src/v2/components/prompt-input/index.tsx:179` 八进制转义，与本次无关）；改动文件 oxlint 0 error |
| TDD 证据 | 每任务 RED→GREEN→变异；T017 补做 TDD-004 5 项直接变异；最终修复波 4 项关键变异（分屏取消、失焦选区、忙碌插入、模型回退）均红后还原；原生撤销由真 Chromium e2e 覆盖 |

## 4. 缺口 / 未跑项（如实记录）

1. **真实 STT 服务、真实 LLM 校对、远端 PG 真栈、quickstart §5 人工验收清单**未跑；语音链路用假 STT WS、假 proofread、PGlite 真栈；真实 STT/LLM 仍属部署环境验收。
2. 真栈 e2e 仅跑新增 voice spec 与少数既有 spec（含 `center-split-divider-real`、`right-pane-narrow-submit-real` 等）；其余约 38 条既有真栈 spec 未全量复跑。`center-pane-space-real` / `richtext-reading-size-real` 出现内容尚在读取即量几何的时序失败；最终评审指出「基线复跑确认」缺少 A/B 证据，作为未闭环既有 flake 记录。
3. `packages/app` 全量 `test:unit` 存在约 37 条既有失败（含 `i18n/parity.test.ts` 其他 locale 缺 025 以来的 voice key、bundler solid jsxDEV 等），未在本次处理；`packages/app` `typecheck:e2e` 有 4 条既有错误。
4. `e2e/voice/**` 不在 `e2e/tsconfig.json` include（既有结构，新增 spec 仅由 Playwright 转译）。
5. 文档一致性小残留：`quickstart.md`/`plan.md`/`research.md`/`tasks.md` 中个别真栈配置/旧行为描述未同步终审修复后的口径；`tasks.md` 18 条勾选仍为 `[ ]`；`typecheck:e2e` include 未扩；e2e 少量未用夹具/注释待清理。
6. 测试/边界小缺口：真实 IME 组合与 final 交错、语音框追加后滚动/选区保持、真实鼠标拖选替换、高度拖动极值、`.txt` 插入集成、真实 STT/LLM 未覆盖；同路径双视图跨 controller 校对代次竞态理论存在；右栏 owner 固定 `"prompt"` 在 dev 双挂载下理论自锁（单实例正常）。

## 5. 做的裁定（Rulings）

1. **T008 acquire owner 先于重置校对状态**：失败获取不误清既有 valid 校对结果；成本：若顺序语义被误读需回改契约（已同步 T011 契约措辞）。
2. **T012 校对状态文案走 `language.t` keys 而非硬编码中文**：中文文案与 FR-022 完全一致且防漂移；成本：英文环境显示 en 占位（产品仅中文）。
3. **T015 额外接入模型源注册**（`ai-session-slot.tsx` 注册 `现在认的模型` + `onCleanup`）：落实 plan D4，右栏未挂载时回退最后有效模型；成本：右栏槽极小增量。
4. **T016 曾把 FR-016「分屏变化」解释为视图卸载/路径变化**：后被最终整分支评审判为 Critical（隐藏 pane 继续录音），修复波已按 spec 严格实现分屏/隐藏 pane 取消并补真实 `CenterSplit` 测试；成本（若当时不修）：隐藏录音隐私缺陷；已关闭。

## 6. 收尾状态与选项

- worktree：`D:\project\study\openhive\openhive\.claude\worktrees\030-document-voice-input`
- 分支：`feat/030-document-voice-input`，HEAD 见 `git log`（含本报告提交）。
- 主检出 `multi-tenant` 未被修改/合并/推送；工作区无未提交代码（本报告提交后干净）。
- 可选收尾：① 本地合并回 `multi-tenant`；② 推送并创建 PR；③ 保留分支/Worktree 待你审阅。**默认保留，不自动合并/推送。**
