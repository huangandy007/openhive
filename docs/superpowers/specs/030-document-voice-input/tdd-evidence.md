# TDD 证据 · 030 文档编辑语音输入

- 日期：2026-12-25
- 分支/worktree：`feat/030-document-voice-input`（`.claude/worktrees/030-document-voice-input`）
- 口径：本文件记录**复审 B 本次实际重跑**的直接变异（拆实现 → 运行测试 → 记录红用例 → 还原），并索引复审 A 报告 `fix-a-report.md` 已记录的变异；不伪造未跑项。

## 0. 证据来源与 SC-009 状态（如实）

- 原始逐任务「先红后绿」草稿日志**未入库**（不在仓库、不在本 worktree）；仓库内可核验的是每个任务的提交历史（`git log`）、当前测试断言、FR 覆盖守卫（`voice-fr-coverage.test.ts`，22/22）以及本文件与 `fix-a-report.md` 中的变异实测。
- 因此 **SC-009「FR-001..FR-022 每条均有红→绿→变异记录」仅部分满足**：
  - 可审计地满足：用例先行与 FR 标题覆盖（守卫自动检查 22/22）、复审 A/B 的关键实现变异（拆实现会红，见下）。
  - 不能声称：全部 22 条 FR 都有独立、原始、逐任务的 RED→GREEN→MUTATION 日志。凡未在本文件或 Fix A 报告中列出命令与红用例的条目，应视为**未记录**，不得写成「已覆盖 TDD 全过程」。
- 所有变异均在提交 `584286daf7` 后的干净工作树上用替换/删除实现的方式执行，测试变红后 `git checkout -- <源文件>` 还原；还原后相关测试复跑或确认工作区干净。

## 1. 复审 B 直接重跑的变异（本次实测）

环境：`packages/app`，Bun 1.4.4；`.test.tsx` 跑 `--conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`，纯 `.ts` 跑 `--conditions=solid --preload ./happydom.ts`；均带 `timeout`。

### (a) FR-008 高度/字号边界（T007）

- 变异：`voice-panel-prefs.ts`
  - `收语音框高度` 去掉 `Math.min(上限, Math.max(语音框最小高度, 候选))`，直接 `return 候选`；
  - `步进语音框字号` 去掉结果收进范围（`return 收字号值(当前) + 步 * 语音框字号步进`）。
- 命令：`timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel-prefs.test.tsx`
- 红：`6 fail / 8 pass`：
  - `[FR-008] 语音框高度钳制 > [FR-008] 低于下限钳到 64，高于 50vh 钳到 floor(视口高 * 0.5)`
  - `[FR-008] 语音框高度钳制 > [FR-008] 视口很小时上限为 max(64, floor(视口高 * 0.5))，不低于 64`
  - `[FR-008] 语音框高度钳制 > [FR-008] 非有限/非法入参安全：NaN 回退默认高度再钳制，±Infinity 与无效视口有界`
  - `[FR-008] 字号步进 > [FR-008] 到上下限停住`
  - `[FR-008] 字号步进 > [FR-008] 越界与非有限入参先安全收进范围再步进`
  - `[FR-008] 会话内读写信号 > [FR-008] 设高度写入并钳制到 [64, max(64, floor(视口高 * 0.5))]`
- 还原后：14 pass / 0 fail。

### (b) T007 偏好不持久化（FR-008 / FR-020）

- 变异：`voice-panel-prefs.ts` 的 `设语音框高度` 注入 `if (typeof localStorage !== "undefined") localStorage.setItem("voice.prefs.height", String(值))`。
- 命令同上。
- 红：`1 fail / 13 pass`：`[FR-008] 偏好只在内存中，不写持久存储 > [FR-008] 读写/步进/重置全程不调用 localStorage / sessionStorage，存储保持为空`。
- 说明：探针为实例级 `Object.defineProperty`，先跑 `reading-size.test.ts` 也不失效；FR-020 草稿 store 探针同样改造并已双顺序验证（见 run-report）。

### (c) T016 分屏取消 / 生命周期释放 / 换项目清空

1. **分屏与栏隐藏取消**：`voice-panel.tsx` 把 `if (!分屏变了 && !被隐藏) return` 改为 `if (true) return`。
   - 命令：`timeout 180 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-split-lifecycle.test.tsx`
   - 红：`4 fail / 0 pass`（`[FR-016] 分屏变化与栏隐藏取消文档语音` 全部 4 条：栏 0 分屏、栏 1 收起右栏、未分屏仅隐藏、分屏时在途校对）。
2. **控制器生命周期 cancel/release**：`voice-draft-controller.ts` 的 `生命周期清理` 删除 `语音控制器.cancel()/dispose()` 与 `coordinator.release(ownerId)`。
   - 命令：`timeout 180 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx`
   - 红：`3 fail / 68 pass`：`cancelForLifecycle`、`dispose`、`生命周期显式释放 owner`（均 `[FR-016]`）。
3. **换项目 / 工作区卸载清空草稿**：`workspace-entry.tsx` 删除两处 `清空全部语音草稿()`。
   - 命令：`timeout 240 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/workspace/workspace-entry.test.tsx`
   - 红：`2 fail / 274 pass`：`换项目也清空语音草稿：旧项目未插入的语音草稿不跟着串到新项目`、`工作区卸载也清空语音草稿：登出/离开工作战后内存里不留旧草稿`。

### (d) 复审 A 关键修复的重跑变异

| # | 变异（文件 → 拆哪处） | 命令（`packages/app` 内） | 红（实测） |
|---|---|---|---|
| d1 | `voice-draft-controller.ts` 删除 `startProofread` 回包后的 `if (store.proofreadToken(path) !== 本次代) return` | `timeout 180 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx` | `6 fail / 65 pass`，含同路径双控制器：`Expected: "原稿" Received: "A 的旧校对稿"`，以及编辑/取消/切走/插入等竞态用例 |
| d2 | `model-source.ts` 删除 `registerVoiceModelSource` 内登记预热（`求值(source)` 更新 `lastResolved`） | `timeout 120 bun test --conditions=solid --preload ./happydom.ts src/voice/model-source.test.ts` | `10 fail / 16 pass`（含「登记即预热：未显式读取 currentVoiceModel 就注销，仍保留最近模型」「模型切换为未选（undefined）时 prewarm 不擦除已预热回退」等） |
| d3 | `richtext-view.tsx` 去掉默认能力的 `会话?.identity?.features?.voice === true &&` | `timeout 180 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-richtext.test.tsx` | `1 fail / 37 pass`：`[FR-002] 身份闸：浏览器语音能力齐备但 features.voice=false / 缺失 ⇒ 不渲染入口/面板`，`Expected: false Received: true` |
| d4 | `session-panel.tsx` 把每实例 `prompt#${++n}` 改回固定 `"prompt"` | `timeout 240 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/ai-session/session-panel.test.tsx` | `7 fail / 164 pass`，含 `同页两个右栏实例共享协调器：各持唯一 owner，互斥且卸载只释放自己的锁`，`Received: "prompt"` |
| d5 | `voice-panel.tsx` 删除 ResizeObserver 视口钳制守卫 `if (实测 >= 视口上限 - 1 && 偏好 > 实测) return` | `timeout 180 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel.test.tsx` | `1 fail / 26 pass`：`[FR-008] 视口缩小 50vh 钳低实测高度不覆盖偏好；真实用户高度变化仍写回`，`Expected: 300 Received: 200` |
| d6 | `voice-draft-controller.ts` 的 `canInsert()` 删除组合中与待定稿两条判断 | `timeout 180 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx src/center/views/richtext/voice-panel.test.tsx` | `5 fail / 93 pass`（IME 组合中无待定稿禁止插入、组合中自然收尾、失败后冲刷、录音失败等），多次 `Expected: false Received: true` |

## 2. 复审 A 报告已记录的变异（未在本文件重复跑）

来源：`.superpowers/review-fixes/fix-a-report.md`（其表格逐条给出命令上下文与红用例）：

| 变异 | 报告记录的结果 |
|---|---|
| 删 `startProofread` 路径令牌校验 | 双控制器用例红：`Expected: "原稿" Received: "A 的旧校对稿"`（本次已重跑，见 d1） |
| 删 `registerVoiceModelSource` 登记预热 | `model-source.test.ts` 10 条红（本次已重跑，见 d2） |
| 删 FR-002 身份 `features.voice===true` 判断 | 身份闸用例红 `Expected: false Received: true`（本次已重跑，见 d3） |
| 右栏 owner 改回 `"prompt"` | 同页双实例用例红（本次已重跑，见 d4） |
| 删高度视口钳制守卫 | FR-008 用例红 `Expected: 300 Received: 200`（本次已重跑，见 d5） |
| 删 `canInsert` 中组合/待定稿判断 | 5 条 IME 插入用例红 `Expected: false Received: true`（本次已重跑，见 d6） |

报告另记录了复审 A 新增的 FR-002 真 Chromium e2e、IME/选区/滚动 e2e、预览取消不校对、`execCommand` 谎报成功回退单测等（见 fix-a-report.md 与提交 `31b740ebdd`、`b7c27fc952`、`798dfbaea0`）；这些用例已通过，但未在本次 B 中重新做变异。

## 3. 未在本次记录中覆盖的 TDD-004 条目（缺口）

- `TDD-004` 列出的其余实现点（如 final 直接写入正文、话筒乒乓/定稿等待、校对全量输入/空白保护、手动编辑清除状态、清空不改正文、插入各选区位置、自动保存/冲突/撤销、按路径隔离等）：均有对应自动化用例且当前全绿，但**原始逐任务 RED 日志与这些点的逐条变异输出未入库**；除 `fix-a-report.md` 与上表外，本文件不声称已重跑。若要满足 SC-009 的逐条审计，需要补做对应变异并把命令/红灯摘录入库。
