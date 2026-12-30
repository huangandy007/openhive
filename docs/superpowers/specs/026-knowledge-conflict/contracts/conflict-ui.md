# Contract: 平台展示（横带 / 中栏冲突清单 / 读文件 / 重读）

**Feature**: 026-knowledge-conflict | 范围：第二期（US5、US6、US7 界面部分） | 口径源：[conflict-definition.json](conflict-definition.json)

原则：只做最小展示；复用现有提醒横带、`session-panel` 提醒入口、`case://` 路由、`CaseView`、项目文件读链、跨栏会话预填与文件变更事件接线；**不新增后端接口/数据库表/账号，不改右栏 AI 交互，不引入新依赖**。

## 1. 读文件契约

- 路径：当前项目根下的 `.conflicts.json`（项目相对路径，正斜杠）。
- 复用现有链路：`LoadFileContent` / `LOAD_PROJECT_FILE` / `readProjectFile(projectId, ".conflicts.json", send)` → `GET /file/content?path=.conflicts.json`，带 `x-openhive-project` 项目头；不新增服务端路由。
- 读取结果为 `undefined`、`FileContent.type !== "text"`、解析失败、结构校验失败，统一归为**读取失败**，不得当作 0 条或空清单。
- 界面解析校验（`packages/app/src/project/conflict-file.ts`）：
  - 顶层为对象且 `version === 1`、`project` 非空字符串、`records` 为数组；
  - 每条记录含 `id/status/type/confidence/new_side/old_side/evidence/discovered_at/operation/fingerprint/resolution` 所需字段且类型正确；`status/type/confidence` 与 `resolution.choice` 属 definition 枚举；状态与 `resolution` 一致（`待处理` 无 resolution；`待核实` 为 `暂存待核实`；`已处理` 为 ①/②/④）；`id` 符合 `^cf-[0-9a-f]{16}$` 且不重复；
  - 任一不满足即整份视为损坏/读取失败（不展示部分记录）。
  - 哈希/编号重算全量校验由 Python 脚本负责；界面做结构与枚举校验，不因此把合法文件判成全量失败。
- 计数：`count = records.filter(r => r.status === "待处理" && r.confidence === "须处理").length`（只影响横带数字）。

## 2. 技能启用门控

- 判据复用 `ProjectEnablement.skills()`（`packages/app/src/ai-assets/enable-state.ts`，由 `packages/app/src/pages/layout-new.tsx` 创建并绑定当前项目），不新建启用查询 API。
- 当 `enablement` 缺失或 `enablement.skills()` 为 `undefined`（未读到/读取中）时，**不渲染**冲突提示段（fail-closed，不误判为已启用、不显示读取失败）。
- 当 `skills()` 中存在 `name === "专案内勤"` 或 `name === "个人业务知识库"`（与 SKILL.md frontmatter 一致，与现有固定技能 `专案内勤` 同源）时，视为启用，才读取并渲染冲突段。
- 普通项目（未启用两个 skill）不渲染冲突段，不发起冲突文件读取。

## 3. 右栏横带「冲突提示：N」

### 3.1 复用与适配

- 位置：`session-panel.tsx` 既有 `提醒入口` 注入点（`ai-session-slot.tsx` 现有 `<CaseAlertEntryConnected />` 处）；`session-panel.tsx` 不改，右栏 AI 交互不变。
- `ai-session-slot.tsx` 把 `props.enablement` 传给 `CaseAlertEntryConnected`；027 统一横带后经 `MemoryAlertBand` 的 `前置` 嵌入同一单行横带，冲突段与记忆提议同处一行等宽排列。
- `CaseAlertEntryConnected` 适配为同一横带容器内组合：
  - 左：现有 `<CaseAlertEntry>`（行为、API、计数、刷新、点击全部不变；仅文案按并列态紧凑化）；
  - 右：新增 `<CaseConflictEntry>`（仅在门控为真时渲染）。
- `CaseAlertEntry` 只增可选 `并列?: boolean` 样式 prop：默认 `false` 时 DOM/class 与文案保持原样（「新提醒 N 条 / 没有新提醒 / 读取失败」）；为 `true` 时去掉自身外边框/外层 padding，由共享横带容器统一画一次 `border-b`，各段等宽并排（单行 flex、各自 `min-w-0 flex-1 basis-0` 居中截断）；并列态采用紧凑文案 `案件提醒：N` / `案件提醒：0` / `案件提醒：失败`，并经 `TooltipV2` 提供悬停 / 键盘聚焦详情卡（约 400ms、横带下方纯展示，不拦截点击）：
  - 有提醒：`案件提醒` / `未读新提醒 N 条` / `点击打开提醒列表`；
  - 0 条：`案件提醒` / `暂无新提醒` / `点击打开提醒列表查看历史`；
  - 失败：`案件提醒` / `提醒读取失败，暂时无法获取新提醒` / `点击打开提醒列表查看`。
- `CaseAlertEntryConnected` 增可选 `嵌入?: boolean`：为 `true` 时不画自己的 `case-alert-band` 容器，嵌入外层统一横带（与 027 记忆提议提醒同处一行）；默认仍自带 `case-alert-band`。TooltipV2 触发器壳用 `flex min-w-0 flex-1 basis-0` 包裹按钮以维持等宽。
- 两个区域为**兄弟可点元素**（不嵌套按钮/链接、不共用一个点击事件），各自独立计数、独立取数/刷新/错误态，一方失败不影响另一方。

### 3.2 冲突段状态与显示

组件：`packages/app/src/project/conflict-entry.tsx`，props 建议 `{ projectId, enabled, 读文件?, onOpen }`。状态四态：

| 条件 | 渲染 |
|---|---|
| 门控为假 / 无 `projectId` | 不渲染（不发起读取） |
| 读取中（首次或刷新中且无已确认结果） | 不渲染「冲突提示：0」；可保持占位但不显示数字 0 |
| 读取失败 / 文件缺失 / 损坏 | 显示紧凑固定短语 `冲突提示：失败`（`data-slot="case-conflict-error"`，沿用错误色 `text-v2-state-fg-danger` 与可点 hover 样式，仍可点击进入冲突区查看）；悬停详情卡说明 `冲突记录读取失败：文件缺失或损坏` + `点击打开冲突清单查看` |
| 合法但 `count === 0`（含只有待核实/建议复核/重复） | 显示紧凑固定短语 `冲突提示：0`（`data-slot="case-conflict-entry"`，`data-conflict-count="0"`，仍可点击进入冲突区，不视为读取失败）；悬停详情卡说明 `暂无待处理冲突` + `点击打开冲突清单查看` |
| 合法且 `count > 0` | 可点击入口，显示紧凑固定短语 `冲突提示：{count}`（`data-slot="case-conflict-entry"`，带 `data-conflict-count={count}`，沿用横带 12px 文本与 hover 语义样式）；悬停详情卡显示 `冲突提示` / `待处理冲突 N 条（仅统计须处理）` / `点击打开冲突清单` |

- 横带读取失败态与数字态同位置同样式风格；`冲突提示：失败` 不能作为 0 条。悬停详情卡只含状态 / 数量 / 点击提示，不放冲突记录原文、案件事实或会话原文。中栏冲突清单页与 `.conflicts.json` 读取失败仍使用完整短语「读取失败」，不得显示成空清单或 0 条。
- 点击 `冲突提示：N` 或 `冲突提示：失败`：通过现有 `useCenterTabs()` 打开中栏 tab，标题 `冲突`，路径必须用 `冲突路径(projectId) = 案件伪路径({ projectId, view: "conflicts", arg: "all" })`（`case-route.ts` 唯一构造器，不手拼 `case://`）。
- 组合测试须覆盖：3 条待处理+须处理 + 2 条待核实 + 建议复核/重复若干 ⇒ 显示 `冲突提示：3`；仅有待核实/建议复核/重复 ⇒ 显示 `冲突提示：0`；缺失/损坏/读失败 ⇒ `冲突提示：失败` 且可点击、悬停详情说明读取失败；普通项目/门控未就绪 ⇒ 冲突段不存在；点击打开路径正确；提醒入口点击与计数仍正常（互相独立）。

## 4. 中栏「冲突」清单页

### 4.1 路由与挂载

- `packages/app/src/center/case-route.ts`：`视图表` 数组加入 `"conflicts"`（类型 `案件视图` 自动派生）；`解析案件路径`/`案件伪路径` 复用现有实现。
- `packages/app/src/center/case-view.tsx`：在现有 `<Show when={props.api} fallback="案件视图未接入">` **之前**处理 `路径.view === "conflicts"`，渲染 `<Conflicts projectId={路径.projectId} 读文件={props.读文件} 去会话={props.去会话} />`；**不要求 `CaseDetailApi`**，不把冲突读取塞进案件详情 API。
- `CaseViewProps` 增可选 `读文件?: LoadFileContent`、`去会话?: (文本: string, sessionId?: string | null) => void`：生产默认 `LOAD_PROJECT_FILE` 与真实去会话实现；测试可注入替身。`center-content.tsx` 若已持有 `loadFile` 则透传，不改取数逻辑。
- 新组件 `packages/app/src/center/case-views/conflicts.tsx`，样式/交互模式参照 `center/case-views/alerts.tsx`（SolidJS、语义色/字号 token、仅中文、无暗色新增、`onCleanup` 作废迟到回包、版本号守卫）。

### 4.2 分组、展示与状态

- 三组：`待处理` / `待核实` / `已处理`（definition `ui_groups`）。组内排序：待处理按 `须处理` → `建议复核` → `重复`，同档按 `id` 升序；其余按 `id` 升序。
- 每条展示四项要素（FR-027）：
  - 本次写的：`new_side.path#location` + 原句 `new_side.quote`；
  - 之前记的：`old_side.path#location` + 原句 `old_side.quote`；
  - 依据：`evidence` 编号列表（空数组显示无依据占位，不得编造）；
  - 处理选项：四个固定选项 `① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突（记误报）`。
  - 另显示冲突编号、类型、置信分级；建议复核归「待处理」组并标固定标签 `建议复核`；重复记录标 `低优先` 提示；`待核实` 单列组，不混入横带数字。
- 已处理记录显示处理结果（`resolution.choice`、`date`、`operator`、`note`）供追溯；仍展示四要素与四选项回看。
- 空白/错误态：
  - 合法 `records: []`：显示空状态（与读取失败区分，不能显示「读取失败」）；
  - 缺失/损坏/读失败：显示固定短语 `读取失败`，不展示空清单。
- 与「提醒」清单页完全独立：不调用提醒 API、不混入提醒记录/计数；提醒页现有行为与测试零回归。

### 4.3 「去会话处理」预填（不自动发送）

- 每条记录都提供 `去会话处理` 按钮（`data-slot="case-conflict-go-session"`）。
- 预填文本（由 definition 模板生成，禁止依赖 AI 自由文本）：
  - 待处理/待核实行：行内四选项可被选中（无默认选中）；选中后点击预填 `冲突 {id}：我选 {choice_label}`；未选中直接点击预填 `冲突 {id}：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）`；
  - 已处理行：预填 `冲突 {id}：我选 {choice_label}`，choice 为原 `resolution.choice`。
- 行为：
  1. 目标会话优先取 `record.operation.session_id`；为空则当前右栏会话。
  2. 若目标会话与当前路由会话不同：复用现有会话路由方式（`route-session.ts` / `会话路径` / `sidebar-sessions.tsx` 的 `sessionHref` 模式）打开/定位该会话；预填文本通过 `send-to-session.ts` 新增的**可选一次性待预填槽**在右栏下一次登记输入收件口时消费（`发送到会话(text, "替换")`）；若无目标会话则留在当前会话直接 `发到会话(text, "替换")`。
  3. 只写入输入框（替换既有预填/空输入），**绝不自动发送**；用户自己确认发送后，由会话中的 AI 调用 `conflicts.py resolve` 与原技能写入路径。
  4. 不改变既有 `发到会话` / `发送到会话` 在无槽时的默认行为；登记槽只被下一次订阅消费并清空，避免串会话。
- 测试须在组件层用注入的 `去会话` / `发到会话` 替身断言「收到含冲突编号与选项的文本」且「没有发送调用」；跨会话导航用一次性槽测试断言不直接发送。

## 5. 处理完成后重读

- 新文件 `packages/app/src/project/conflict-file.ts` 提供模块级变更信号（与 `center/session-edits.ts` 同模式）：`记冲突文件变化(路径或项目)` 递增版本；`订阅冲突变更(回调)`；导出 `读取并解析冲突文件(projectId, 读文件)`、`冲突计数(records)`、`冲突路径(projectId)`。
- 触发：
  1. 复用 `layout-new.tsx` 现有会话/文件事件接线（`file.edited` 与 `message.part.updated` 的 `patch` 分片已由 `事件改动` 处理）：当变更路径为当前项目根 `.conflicts.json`（规范化后匹配）时调用 `记冲突文件变化`（不新增监听器、不新增后端事件）。
  2. 窗口 `focus` / `visibilitychange` 变为可见时重读一次（兜底脚本经 bash 写盘无事件）。
  3. 组件挂载、当前项目切换、进入冲突清单页时重读。
- 横带冲突段与中栏清单订阅信号并重读；各自有递增请求版本/作废守卫与 `onCleanup`，迟到回包不得覆盖新项目/新版本结果（`LEARNINGS #005-03`、`#010-05`）。
- 不新增轮询、不改「新提醒」刷新逻辑；两方独立刷新，一方失败不影响另一方。

## 6. 断言与测试纪律（组件层）

- UI 文案断言只使用设计/spec 固定短语：`冲突提示：{N}`、`冲突提示：失败`、`待处理冲突 N 条（仅统计须处理）`、`冲突记录读取失败：文件缺失或损坏`、`案件提醒：N`、`案件提醒：0`、`案件提醒：失败`、`读取失败`（中栏清单页 / 页面级）、`本次未完成冲突比对`、无冲突回执短语、四个固定选项标签、`待处理`/`待核实`/`已处理` 组名。其余断言断结构化字段、`data-slot`、计数、状态与调用行为，不依赖 AI 自由文本。
- DOM 节点「不存在」用布尔比较或属性断言，不用 `expect(el).toBeNull()` 假绿写法（`LEARNINGS #013-12`）。
- 测试在 `packages/app` 内跑并带 `timeout`；禁止根目录 `bun test`；不新增依赖（避免 `bun.lock` 镜像污染）。
- 真栈验收使用真实项目文件读链（`/file/content` + 项目头），断言 `.conflicts.json` 可读、横带缺失/损坏显示 `冲突提示：失败`（清单页显示「读取失败」）、普通项目不渲染、裁决写盘后事件/焦点重读数字更新、无新增 DB 表、右栏 AI 既有用例零回归。
