# 最终交付说明 · 030 文档编辑语音输入

- 分支：`feat/030-document-voice-input`
- 基线：`14bfdfabfc`（`multi-tenant`）
- 交付范围：OpenHive 中栏 `.md` / `.txt` 文档正文编辑器（`RichtextView`）的编辑态语音输入
- 关联规格：`spec.md`、`plan.md`、`tasks.md`、`tdd-evidence.md`、`run-report.md`

## 交付内容

1. **共享语音层重构与适配**
   - 将 025 通用语音模块（controller、pcm-worklet、support、proofread-api、预览条、校对状态条、VoiceButton、types）迁至 `packages/app/src/voice/`；右栏专属队列/替换逻辑留在 `ai-session/voice/`。
   - `VoiceController` 增加可选 `onStateChange`；`VoiceProofreadStrip` 增加可选 `text`/`unavailable`；`VoiceButton` 增加可选 `disabled`/`hint`。
   - 新增 `capture-coordinator`（跨入口单路采集互斥）与 `model-source`（复用右栏 `local.model.current()`，登记即预热、注销/换项目/卸载回退与清理）。

2. **文档语音草稿区**
   - 新增 `voice-draft-store`（按文档路径的内存草稿与校对状态，含 path 级校对代次，无任何持久化写入）。
   - 新增 `voice-draft-controller`（录音开/关、final 追加、输入法队列与组合态插入守卫、取消/清空/插入、自然收尾自动校对、代次/快照竞态保护、生命周期清理）。
   - 新增 `voice-panel-prefs`（高度 64px–50vh、字号 12–24 步进 2，仅会话内记忆）与 `voice-insert-target`（选区解析、`execCommand` 优先 + `setRangeText` 回退、值变化校验）。
   - 新增 `voice-panel.tsx`（入口条、展开面板、预览/校对互斥状态、文本框、操作栏：话筒/A-/A+/清空/插入、高度拖动与视口钳制守卫、被占用可见提示）。

3. **RichtextView 接入**
   - `创建RichtextView(voice?)` 工厂；仅 `.md` / `.txt` 编辑态且服务端语音能力开启 + 浏览器能力满足时显示入口，预览态/其他编辑器不显示。
   - final 只进语音文本框、不直接改正文；关闭话筒自然定稿后对文本框全文调用既有 `/openhive/voice/proofread`，成功替换、无需改动跳过、失败/空结果/无模型保留原文并给出对应文案。
   - 插入复用既有 `draft-store` 的 `改草稿`：当前光标/选区、焦点在按钮时上次选区（含 `onBlur` 记录折叠光标）、从未定位时末尾；自动保存/冲突检测/原生撤销沿用现有链路；成功清草稿并收起面板，失败保留并提示。
   - 切换文档/切预览/分屏变化/栏隐藏/卸载取消录音与在途校对、释放采集权、保留按路径草稿；换项目与工作区卸载清空全部语音草稿与模型来源。
   - 右栏与文档单路采集互斥：被阻止方禁用并显示「另一处正在语音输入」，不发起录音/权限请求；右栏既有 025 语音行为无回归（每实例唯一 owner `prompt#<n>`）。

4. **测试与验收资产**
   - 单元/组件测试：store、prefs、insert-target、controller、coordinator、model-source、面板、`RichtextView`、真实 `CenterTabsProvider + CenterSplit` 分屏生命周期、`workspace-entry` 换项目清理、`session-panel` 右栏互斥与回归。
   - FR 覆盖守卫 `voice-fr-coverage.test.ts`：FR-001..FR-022 22/22，排除注释/describe 标题及 skip/todo/only/条件/failing/x/f 与禁用 describe 传播。
   - 真 Chromium e2e：`e2e/voice/document-voice.spec.ts` 21 条（含 CDP IME、尾随 input、选区/滚动、身份闸、真实撤销/冲突/互斥/几何）。
   - 真栈 PGlite e2e：`e2e/real-stack/richtext-voice-real.spec.ts` 5 条（真磁盘字节自动保存、Ctrl+Z、STALE 冲突、切文档/刷新、互斥）。
   - 复审后补 `tdd-evidence.md`（12 组变异实测记录）并更新契约/数据模型/quickstart/plan/research/tasks/run-report。

## 范围与隐私边界

- 仅 `.md` / `.txt` 编辑态；不改其他编辑器、不加语音命令/快捷键/移动端/暗色模式。
- 后端 STT/校对协议、`packages/opencode`、`packages/ui` 与依赖零改动。
- 语音草稿只在内存中；不写项目文件/localStorage/IndexedDB；校对仅发送语音文本框文字；只有点击「插入」才进入文档正文与自动保存链路。

## 验证与已知缺口

- 最终验证：复审 A/B 单元/组件/回归全绿；`packages/app` typecheck EXIT 0；真 Chromium mock e2e 21 passed；真栈 voice e2e 5 passed（隔离 TEMP/端口 3027/4727）。
- 已知缺口：真实 STT/LLM/远端 PG 与人工验收清单未跑；约 38 条既有真栈 spec 未全量复跑；`typecheck:e2e` 4 条既有其他文件错误；全量 `test:unit` 约 37 条既有失败；SC-009 仅部分满足（原始逐任务红/变异草稿未入库，`tdd-evidence.md` 记录后续实测变异）。详见 `run-report.md`。
