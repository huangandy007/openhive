# Quickstart · 验证与验收（030 文档编辑语音输入）

- 日期：2026-12-25
- 依据：`spec.md`（FR-001..FR-022 / TDD-001..TDD-010）与 `plan.md`
- 纪律：根目录 `bun test` 禁止；一律在 `packages/app` 内跑并加 `timeout`；未实际运行的项如实记为缺口，不得以单测冒充真浏览器验收。

## 1. 环境与前置

- 仓库：`D:\project\study\openhive\openhive`（`multi-tenant` 分支）
-  Bun 1.4.4；依赖已安装；不要在验证中跑 `bun install`（除非确需，跑后检查 `bun.lock` 未被镜像污染）。
- 单测/组件测试跑在 happy-dom；**没有真实布局、没有 `execCommand` 撤销栈**。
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
# 单元（store / prefs / insert-target / controller / coordinator / model-source / coverage）
timeout 300 bun test --conditions=solid --preload ./happydom.ts \
  src/voice/capture-coordinator.test.ts \
  src/voice/model-source.test.ts \
  src/center/views/richtext/voice-draft-store.test.ts \
  src/center/views/richtext/voice-panel-prefs.test.ts \
  src/center/views/richtext/voice-insert-target.test.ts \
  src/center/views/richtext/voice-draft-controller.test.ts \
  src/center/views/richtext/voice-fr-coverage.test.ts

# 组件（app 的组件测试统一用 browser 条件 + solid-jsx preload）
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/center/views/richtext/voice-panel.test.tsx \
  src/center/views/richtext/voice-richtext.test.tsx \
  src/ai-session/session-panel.test.tsx \
  src/center/views/richtext-view.test.tsx

# 既有草稿/设置回归
timeout 300 bun test --conditions=solid --preload ./happydom.ts \
  src/center/views/richtext/draft-store.test.ts \
  src/center/views/reading-size.test.ts
```

期望：

- 新用例先红（功能缺失），实现后全绿；
- 既有 `richtext-view.test.tsx`、`draft-store.test.ts`、`session-panel.test.tsx` 语音用例不回归；
- `voice-fr-coverage.test.ts` 检查 `FR-001..FR-022` 在本 feature 自有测试名中均有直接覆盖（缺一即红；FR-018 允许落在 `ai-session/session-panel.test.tsx` 的 `[FR-018]` 用例）。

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
E2E_BROWSER="<本机 chromium 可执行文件路径>" \
  timeout 300 bunx playwright test --project=chromium-voice e2e/voice/document-voice.spec.ts
```

覆盖场景（对应 spec US1–US4 / TDD-006）：

1. `.md` / `.txt` 编辑态显示入口，工具栏无话筒；预览态不显示；
2. 展开面板 → 假 WS 下发 `partial/final` → final 只进语音文本框，正文不变；
3. 停止录音（`input_done` → 假后端回 `final + session.closed`）→ 对全文发起 `/openhive/voice/proofread` 替身请求，成功替换 / 未选模型保留；
4. 编辑文本框 → 点击插入：验证当前光标、选区替换、上次光标、无光标末尾；验证自动保存请求、保存冲突提示保留；
5. 插入后 `Ctrl+Z` 恢复插入前正文（真浏览器原生撤销）；语音草稿清空、面板收起；
6. 切换到另一文档再切回：草稿保留、入口显示「语音草稿待插入 · N 字」、不串文档；切回预览取消录音并保留草稿；
7. 右栏开始录音时文档入口禁用并显示「另一处正在语音输入」，点击不触发 `getUserMedia`/录音；释放后恢复；
8. 文本框拖动调高几何、`A-/A+` 字号上下限（真实 computed style/几何）。

> 若某场景只在组件测试覆盖、真浏览器未跑，在交付说明写明「未跑」并记缺口表，不写成已覆盖。

## 4. 真栈验收（真实内核 + 真前端 + PGlite）

```bash
cd packages/app
E2E_BROWSER="<本机 chromium 可执行文件路径>" \
  timeout 300 bunx playwright test --config e2e/real-stack/playwright.config.ts richtext-voice-real.spec.ts
```

前置（由 real-stack config 提供）：

- stack env 增加 `OPENHIVE_VOICE_ENABLED=1`（否则 `/openhive/auth/me` 的 `features.voice` 为 false，入口不出现）；
- `chromium-real-stack` project 的 `launchOptions.args` 加 `--use-fake-ui-for-media-stream`、`--use-fake-device-for-media-stream`（或单独 voice project），测试内 `permissions: ["microphone"]`；
- `page.routeWebSocket(/stt\/ws\/transcribe/)` 假 STT、`page.route("**/openhive/voice/proofread")` 假校对、必要时 `page.route("**/provider")` 提供确定性当前模型；
- 真栈文件打开/保存走真实 `/file/content`、`/openhive/file/*`、真实磁盘。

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

- 每个 FR 的「红 → 绿 → 变异」记录（命令、失败输出、拆哪处 → 红哪几条）随交付整理；覆盖检查由 `voice-fr-coverage.test.ts` 自动化。
- 变异至少覆盖 spec TDD-004 列出的全部条目（显示条件、final 直接写正文、乒乓/定稿等待、校对触发/竞态、空保护、清空、插入位置、保存/冲突/撤销、插入成败、按路径隔离/切换、互斥、尺寸字号、右栏兼容）。
- 真浏览器/真栈未跑项在交付说明与缺口表如实列出；不把 happy-dom 结论写成真实撤销/几何已验证。
