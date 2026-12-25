# Quickstart · 验证与验收（030 文档编辑语音输入）

- 日期：2026-12-25
- 依据：`spec.md`（FR-001..FR-022 / TDD-001..TDD-010）与 `plan.md`
- 纪律：根目录 `bun test` 禁止；一律在 `packages/app` 内跑并加 `timeout`；未实际运行的项如实记为缺口，不得以单测冒充真浏览器验收。

## 1. 环境与前置

- 仓库：`D:\project\study\openhive\openhive` 的隔离 worktree `.claude\worktrees\030-document-voice-input`（分支 `feat/030-document-voice-input`，基线 `14bfdfabfc`）；勿改主检出 `multi-tenant`。
- Bun 1.4.4；依赖已安装；不要在验证中跑 `bun install`（除非确需，跑后检查 `bun.lock` 未被镜像污染）。
- 单测/组件测试跑在 happy-dom；**没有真实布局、没有 `execCommand` 撤销栈**。
- 单元测试跑 `--conditions=solid`（不含 `.test.tsx`）；组件测试与需要 Solid 客户端构建的测试（`.test.tsx`，含 `voice-draft-controller/store`、`voice-panel-prefs`、`capture-coordinator`）跑 `--conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`，不靠进程级 `mock.module("solid-js")` 重映射（会泄漏、造成文件顺序依赖）。
- 真浏览器 e2e 使用 Chromium（本机 `E2E_BROWSER` 指向已装 chromium 1234，见既有 `e2e/voice` 配方）；假麦克风参数由 `chromium-voice` project 提供。
- 真栈验收若使用本地真栈：勿打印 `%TEMP%\openhive-real-stack.json` 的 token；勿删除/污染 `D:\openhive-stack-state`。

## 2. 快速命令（TDD 循环）

### 2.1 共享层搬迁提交（先做，逻辑不变）

```bash
cd packages/app
timeout 300 bun test --conditions=solid --preload ./happydom.ts src/voice
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/voice
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/ai-session/session-panel.test.tsx
timeout 300 bun run typecheck
```

期望：移动后的 025 语音测试与右栏测试全部通过，行为零变化。

### 2.2 文档语音单元 + 组件测试

```bash
cd packages/app
# 单元（solid 条件；.test.tsx 不在该集合）
timeout 300 bun test --conditions=solid --preload ./happydom.ts \
  src/voice/model-source.test.ts \
  src/center/views/richtext/voice-insert-target.test.ts \
  src/center/views/richtext/voice-fr-coverage.test.ts \
  src/i18n/voice.test.ts

# 组件 + 需要客户端 Solid 构建的测试（browser 条件 + solid-jsx preload）
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/voice/capture-coordinator.test.tsx \
  src/voice/voice-button.test.tsx \
  src/center/views/richtext/voice-draft-controller.test.tsx \
  src/center/views/richtext/voice-draft-store.test.tsx \
  src/center/views/richtext/voice-panel-prefs.test.tsx \
  src/center/views/richtext/voice-panel.test.tsx \
  src/center/views/richtext/voice-richtext.test.tsx \
  src/center/views/richtext/voice-split-lifecycle.test.tsx \
  src/ai-session/session-panel.test.tsx \
  src/center/views/richtext-view.test.tsx

# 既有草稿/设置/工作区回归（browser 条件同样可跑纯 .ts 测试；reading-size 也可用 solid 单独跑）
timeout 300 bun test --conditions=solid --preload ./happydom.ts \
  src/center/views/richtext/draft-store.test.ts \
  src/center/views/reading-size.test.ts
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/workspace/workspace-entry.test.tsx
```

期望：

- 新用例先红（功能缺失），实现后全绿；
- 既有 `richtext-view.test.tsx`、`draft-store.test.ts`、`session-panel.test.tsx` 语音用例不回归；
- `voice-fr-coverage.test.ts` 检查 `FR-001..FR-022` 在本 feature 自有测试名中均有直接覆盖（缺一即红；FR-018 允许落在 `ai-session/session-panel.test.tsx` 的 `[FR-018]` 用例）；它扫描 `richtext/voice-*.test.tsx`，转换后的测试仍被计入；
- 文件顺序隔离：先跑 `reading-size.test.ts` 再跑 `voice-draft-store.test.tsx`，FR-020 存储探针在两种顺序下都通过（实例级 `Object.defineProperty` 探针，非原型 `spyOn`）。

### 2.3 门禁

```bash
# 在仓库根
timeout 300 bun run lint
# 在 packages/app
timeout 300 bun run typecheck
```

期望：退出码 0（oxlint 无 error；typecheck 通过）。

## 3. 真浏览器 e2e（真 Chromium + 假麦克风/假 WS）

```bash
cd packages/app
# 避免与残留栈/其他测试抢端口；端口空闲时可省略 PLAYWRIGHT_PORT
PLAYWRIGHT_PORT=3917 E2E_BROWSER="<本机 chromium 可执行文件路径>" \
  timeout 540 bunx playwright test --project=chromium-voice e2e/voice/document-voice.spec.ts --reporter=line
```

当前该文件共 **21 条**用例（`bunx playwright test --list voice/document-voice.spec.ts` 可核对）。覆盖场景（对应 spec US1–US4 / TDD-006）：

1. `.md` / `.txt` 编辑态显示入口，工具栏无话筒；预览态不显示；服务端 `features.voice=false` 时真浏览器能力齐备也不显示；
2. 展开面板 → 假 WS 下发 `partial/final` → final 只进语音文本框，正文不变；真实 Chromium 输入法组合（CDP `Input.imeSetComposition` + 组合期间 final + `Input.insertText`）按序提交/追加；
3. 组合结束尾随 `input` 不覆盖 final（真实 DOM 合成事件序列）；光标在中间追加保持选区、末尾光标跟随、长文本滚动到底；
4. 停止录音（`input_done` → 假后端回 `final + session.closed`）→ 对全文发起 `/openhive/voice/proofread` 替身请求，成功替换 / 未选模型保留；预览取消不触发校对；
5. 编辑文本框 → 点击插入：验证当前光标、选区替换、上次光标、仅 `selectionchange` 移动的光标、无光标末尾；验证自动保存请求、保存冲突提示保留；
6. 插入后 `Ctrl+Z` 恢复插入前正文（真浏览器原生撤销）；语音草稿清空、面板收起；
7. 切换到另一文档再切回：草稿保留、入口显示「语音草稿待插入 · N 字」、不串文档；切回预览取消录音并保留草稿；
8. 右栏开始录音时文档入口禁用并显示「另一处正在语音输入」，点击不触发 `getUserMedia`/录音；释放后恢复；反向同理；
9. 文本框拖动调高几何、`A-/A+` 字号上下限（真实 computed style/几何）。

> 若某场景只在组件测试覆盖、真浏览器未跑，在交付说明写明「未跑」并记缺口表，不写成已覆盖。

## 4. 真栈验收（真实内核 + 真前端 + PGlite）

```bash
cd packages/app
E2E_BROWSER="<本机 chromium 可执行文件路径>" \
  timeout 540 bunx playwright test --config e2e/real-stack/playwright.config.ts richtext-voice-real.spec.ts
```

前置（**全部按 spec 自带，不改全局真栈配置**）：

- 不设置全局 `OPENHIVE_VOICE_ENABLED`，也不给所有真栈 spec 加假麦克风参数/权限（那会改到 ~40 条既有 spec）；
- `richtext-voice-real.spec.ts` 内用 `test.use({ launchOptions: { executablePath: E2E_BROWSER?, args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }, permissions: ["microphone"] })`；`test.use` 的 `launchOptions` 是整份替换，必须带 `executablePath`；
- 打开身份语音开关：在 `page.route("**/openhive/auth/me")` 中 `route.fetch()` 真内核身份响应后仅补 `features.voice=true`；
- `page.routeWebSocket(/stt\/ws\/transcribe/)` 假 STT、`page.route("**/openhive/voice/proofread")` 假校对、模型沿用真会话已选模型；
- 真栈文件打开/保存走真实 `/file/content`、`/openhive/file/*`、真实磁盘；
- 真栈 `e2e/real-stack/playwright.config.ts` 只保留原有 `E2E_BROWSER` executablePath 与 PGlite `env`，无 voice 专用全局 env/参数。

覆盖场景：

1. 打开 `.md` / `.txt` 进入编辑态 → 入口可见；预览态不可见；
2. 录入 final → 停止 → 校对 → 插入 → 自动保存落盘（读磁盘字节验证）→ `Ctrl+Z` 撤销 → 再保存；
3. 保存冲突态（外部改盘）插入仍保留冲突提示、不静默覆盖；
4. 切换文档草稿保留、切回入口提示；刷新后草稿不保留；
5. 右栏与文档单路采集互斥（被阻止方无权限请求/录音）。

> 真栈运行需要端口空闲与真实登录 cookie；按既有 `e2e/real-stack` 配方执行，勿改动 `D:\openhive-stack-state`。未跑项如实记录。

## 5. 人工验收清单（对应 spec 验收标准）

| 步骤 | 期望 |
|---|---|
| 打开 `.md` / `.txt` 进入编辑态（语音已开放、浏览器支持） | 工具栏下方显示「🎤 语音输入」；工具栏无话筒按钮；预览态无入口 |
| 点击入口 | 展开面板并开始录音；预览条显示实时文字、计时、取消；final 不写正文 |
| 文本框内说话/编辑（录音中、定稿中、校对中） | 可编辑；final 追加末尾、不覆盖；光标在末尾跟随、否则保持；输入法组合期间不打断 |
| 再次点击话筒 | 显示「正在完成…」；收尾后自动对文本框全文校对；成功显示「已校对」；无模型/失败/空结果按文案降级且保留原文 |
| 再次点击话筒 | 新 final 追加到已有文字后；再次关闭对全文再校对 |
| 点击预览条取消 | 未定稿丢弃；已入文本框 final 保留；不触发校对；面板保持展开 |
| 点击「清空」 | 仅清语音草稿与校对状态；正文不变；录音中清空后后续 final 从空开始追加；面板保持展开 |
| 点击「插入」（光标/选区/上次光标/无光标） | 文字插入到正确位置，选区移到末尾；自动保存触发；`Ctrl+Z` 可撤销；成功后草稿清空、面板收起；失败保留草稿/面板并提示 |
| 拖动文本框底边 / `A-` / `A+` | 高度 64px–50vh（默认 120px），字号 12–24 步进 2；到上下限禁用；切换文档再回来仍保持（不跨刷新） |
| 切换文档 / 切 Tab / 切预览 / 重挂 | 录音与在途校对取消；原文档草稿保留；切回入口显示「语音草稿待插入 · N 字」且点击只展开不自动录音；不串文档 |
| 刷新页面 | 未插入语音草稿不保留；不写项目文件/浏览器持久存储 |
| 右栏与文档同时尝试录音 | 同一时刻仅一路；被阻止方禁用并提示「另一处正在语音输入」，不发起录音/权限请求；释放后恢复 |
| 保存冲突态下插入 | 草稿进入本地正文，冲突提示保持，不静默覆盖盘上版本 |
| 既有右栏语音流程 | 右键/入口、预览、插入、校对、错误提示、取消/切会话行为不变 |

## 6. TDD 证据与交付口径

- 变异记录集中在 `tdd-evidence.md`（含复审 B 本次直接重跑的 FR-008 边界、偏好持久化、分屏/生命周期/换项目清空、路径代次、模型预热、身份闸、唯一 owner、视口钳制、IME 插入守卫，以及 Fix A 报告记录的其余变异）；原始逐任务草稿日志未入库，证据按提交历史、测试名与本次实测重建，SC-009 如实标注为「重建证据，非逐任务原始日志」。
- 每个 FR 的「红 → 绿 → 变异」记录（命令、失败输出、拆哪处 → 红哪几条）随交付整理；覆盖检查由 `voice-fr-coverage.test.ts` 自动化（22/22）。
- 变异至少覆盖 spec TDD-004 列出的全部条目（显示条件、final 直接写正文、乒乓/定稿等待、校对触发/竞态、空保护、清空、插入位置、保存/冲突/撤销、插入成败、按路径隔离/切换、互斥、尺寸字号、右栏兼容）。
- 真浏览器/真栈未跑项在交付说明与缺口表如实列出；不把 happy-dom 结论写成真实撤销/几何已验证。
