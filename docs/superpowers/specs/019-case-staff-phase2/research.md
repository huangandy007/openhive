# Phase 0 Research — 专案内勤二期

> 每条决策都带**代码证据**（`file:line`）或**真栈实测**；没有「大概如此」。真栈实测一律以「2026-11-29 观测，未重启在跑的栈」注明。涉及凭据的值一律不落文档（`%TEMP%/openhive-real-stack.json` 只取端口与用户号）。

## R1 首页渲染接缝：替换 `children` 槽，不画在 `empty` 槽

**问题**：设计 §4.3 写「空态替换为 `CaseOverview`」，但 `empty` 在项目路由上不可达。

**证据**：

- `packages/app/src/center/center-content.tsx:230-248`：三档渲染，`empty` 只在 `!内容() && !露页()` 时出现；
- `露页()` = `props.pageVisible ?? true`（`center-content.tsx:222`），`layout-new.tsx` 传的是 `routePageVisible={() => routeSessionID(location.pathname) === undefined}` ⇒ `/` 上恒真；
- `app.tsx` 路由 `"/"` 渲染上游 `NewHome`；`center-split.tsx` 只把 `children`（上游路由页）给 pane 0；
- 真栈（前端 3010）实测：登录后点选项目，URL 仍为 `/`，中栏仍是上游 `NewHome`（项目卡片/最近会话）。

**决策**：首页 = **在 `/` 路由上把上游路由页替换成 `CaseOverview`**。

- 判断「路由是 `/`」在 `layout-new.tsx`（它已经拿 `useLocation()`），注入布尔 getter `homeVisible`；
- 渲染点在 `WorkspaceEntry`（它在 `CenterTabsProvider` 之内，中栏 `children` 槽就在它手里）；
- 判定「是案件项目」＝ `projectFiles()?.includes("案件信息.md")`（`project-files.ts` 的清单，项目相对、`/` 分隔）；
- 清单未取回（`undefined`）⇒ 不替换（保持上游 `NewHome`），符合 spec 边界「不得误判成普通项目」；
- 某些入口（停在会话页签切项目）清单可能不会被拉（`workspace-entry.tsx:708` 的「按需取数」），故首页可见且清单为 `undefined` 时**拨一次** `请求文件清单()`（`project-files.ts` 既有机制，语义正是「有人明确要」）。

**为什么不改 `CenterContent` 的判据**：那会把「页面/空态」三档改成四档，影响所有路由与既有 14 个组件用例；违背「加不改」。

## R2 新会话预填接缝：`tabs.newDraft`，不是 `?prompt=`

**证据**：

- `app.tsx`：`DraftRoute` 无 `?draftId=` 时 `<Navigate href="/" />`（设计稿假设的 `/new-session?prompt=` 单独使用会被弹回首页）；
- `packages/app/src/context/tabs.tsx:243-253`：`newDraft(draft, prompt?, model?)` 建 draftID、把 prompt 种进 `createDraftPromptSession`、再 `navigate(draftHref(draftID))`——**只预填，不发送**；
- `ProjectEntry.directory?: string` 是绝对项目目录，来源 `GET /openhive/projects`（`server/openhive/project.ts:408/440`），注释写明左栏会话按目录取数；
- `pages/home/home-controller.ts:76-88` 是既有同型先例：`tabs.newDraft({ server: ServerConnection.key(conn), directory })`；
- `layout-new.tsx` 位于 `TabsProvider` 与 `SelectedServerProviders` 之内（`app.tsx:598-608` / `:372-376`），可取 `useTabs()` 与 `useServer()`。

**决策**：

- `layout-new.tsx` 注入 `caseAction(话术)`：按 `currentProject()?.id` 从 `projectList()` 找 `directory` → `tabs.newDraft({ server: server.key, directory }, 话术)`；找不到 `directory` ⇒ `showToast` 一句可读原因（不静默）；
- `WorkspaceEntry` 只负责**画**动作条（案件项目判定同 R1）并调用注入的回调——裸挂测试不碰 `useTabs/useServer`。

**R-P2-2 结论**：**已解决**——目录与服务器都由注入层显式给出，不依赖草稿页自己「读 workspace 选择」。

## R3 相对链接：解析复用 `引用路径`，开 tab 复用 `center.open`，存在性用清单

**证据**：

- `center/views/richtext/richtext-path.ts:12` `引用路径(当前文件, href)` 已拒绝协议、锚点、越出项目根的 `..`，并解码百分号编码；`相对引用` 是反向；
- `center/views/richtext-view.tsx:83` 目前相对链接只 `console.warn`；
- `center/center-content.tsx` 的 `CaseView` 分支已用 `center.open({ module, title, path }, 目标栏)` 开 tab——同一条出口可复用；
- 读盘走 `LOAD_PROJECT_FILE` → `readProjectFile`，服务端读口自带 `inside`/`realInside`/`.git` 闸（`server/openhive/file.ts` 同族守卫）。

**决策**：新增纯函数模块 `center/open-relative.ts`（唯一判据，两个消费者共用）：

1. `引用路径(当前文件, href)` 解出项目相对路径；`undefined` ⇒ 不跳；
2. 目标必须在 `projectFiles()` 清单里（文件清单只列文件，目录天然不在其中 ⇒ FR-007/FR-008 的「目录/不存在」同时满足）；
3. 通过则 `center.open({ module: center.module() ?? "project", title: 末段(路径), path: 路径 })`；
4. 符号链接越界由服务端读口兜住（客户端无法可靠 realpath 远端沙箱）；测试用清单 + 读口失败两种情形各钉一条。

**渲染器**：`造Markdown渲染器` 增加可选 `onOpenRelative`；有回调时 `preventDefault` 后交回调；无回调保持现有 warn（既有用例不回归）。

## R4 相对链接的宿主：`ViewProps` 加一个可选字段（加不改）

**证据**：`center/view-registry.ts` 的 `ViewProps` 只有 `path/load/save`；`center-content.tsx` 对文件视图 `<Dynamic component path load save />`；`richtext-view.tsx:231` 用 `造Markdown渲染器({path, load})`。

**决策**：`ViewProps` 加 `onOpenRelative?: (路径: string) => void`；`CenterContent` 的文件视图分支从 `center` 现造一个回调（同 `CaseView` 分支的 `center.open` 用法）；`RichtextView` 透传给渲染器。可编辑态（textarea）内不拦截链接——Markdown 编辑态不是渲染态，本期不改编辑交互。

## R5 案件项目判据与计数 42/25/51

**证据**：`init_case.py` 当前 `DIRECTORIES` 41 项、`TEMPLATE_FILES` 24 项、`GITKEEP_DIRECTORIES` 26 项（26 个 `.gitkeep` 文件）。新增 `摘录/`（无 `.gitkeep`，台账即占位）与 `摘录/00-材料摘录台账.md` 模板 ⇒ 42 目录 / 25 模板 / 51 文件。

**决策**：计数用例直接断言三个清单长度与并集，不写死「51 个字符串」；升级用例断言「再跑一次 `created_*` 为空」。

## R6 摘录台账 Z：全部长在既有表驱动机制上

**证据**：

- `validate_case.py:80-100` `LEDGER_SPECS` 是（前缀, 路径, 表头, 编号列）四元组；`validate_case.py:1646-1650` 统一加载并填 `data.ids`；`CHECKS` 元组（`:1571`）按序执行；
- `tables.require_table(text, header)` 一行不匹配即 `TABLE_INVALID`，模板与校验共用同一表头来源；
- `digest.py:191` `INDEX_ROW_SPECS` 一行即可长出索引「家里有什么」的一行；`_load_sources`（`:111`）按前缀读台账；
- `ids.py:13` `ID_PREFIXES` 是编号前缀的**唯一**白名单，`next_id` 按前缀自然增长（Z999 → Z1000）。

**决策**：

- `constants.py` 增 `Z_LEDGER` / `Z_HEADER`（9 列，顺序即 FR-015）/ `Z_TYPES`（言词/书证/电子数据/鉴定意见）/ `Z_EVIDENCE`（待评估/是/否）/ `Z_STATUSES`（草稿/已核对）；
- `validate_case.py` 增 `Z_LEDGER` 常量与 `LEDGER_SPECS`/`REQUIRED_FILES` 条目，新增 `check_excerpts` 进 `CHECKS`；
- 校验码：`Z_M_REF_UNKNOWN`（来源材料为空或不在材料台账）、`Z_TYPE_INVALID`、`Z_EVIDENCE_INVALID`（**新增，见下**）、`Z_STATUS_INVALID`、`Z_FACT_MISSING`、`Z_LOCATOR_MISSING`；草稿缺定位 → 警告 `Z_LOCATOR_DRAFT`（不算错误）；
- `sync_docs.py` **不改**（Z 不是同步来源）。

**FR-016 的补码**：设计稿没给「可作证据」越界的错误码，而 FR-016 是 MUST。新增 `Z_EVIDENCE_INVALID`，实现与 `Z_TYPE_INVALID` 同形（一行成员判断），不加新机制。

## R7 看板：`digest` 三份同源

**证据**：`digest.py:862-893` 先把两份内容在内存渲染完、两份输出路径都过 `fsops.realpath_within` 后才原子写；`--json` 回 `path`/`index`；`--open` 只打开 `DASHBOARD`。

**决策**：

- 加 `BOARD = "01-展示区/看板.html"`，与两份同轮预检、同轮内存渲染，再写三份；
- 内容由同一个 `collected` 渲染（不二次读盘）；页头含案名/生成时间/数据基准/数据来源；
- HTML 转义用 `html.escape`（含 `|` 无需转义，但表格内容用 `<td>` 逐格输出）；
- 样式 `BOARD_CSS` 常量内联，`@page { size: A4; margin: 12mm }`；
- `--json` 增 `"board"`；`--open` 行为不变（HTML 是打印件，不抢默认程序）。

**诚实边界**：三份「全有或全无」可保证的是**预检与渲染**阶段（任一失败都不写）；三份原子写之间若进程被强杀，仍可能只有前两份落地。该情形不写进验收（无法在单测复现），记入风险表。

## R8 `enqueue_ingest`：复用入队矩阵与状态机

**证据**：

- `file.ts:800` `入队材料(db, {root, project, target, bytes, fileName, by, force?, 置顶?, templateId?})` 内含目录归属、可解析方式、sha256 指纹、`by` 留痕；返回 `{materialId, enqueued}` 或 `undefined`；
- `case-store.ts:147/171` `getMaterial` / `getMaterialByPath` 可读回真实 `parse_status`；
- `case-parse.ts:300` 用 `可解析材料(path)` 判「不能解析」，`:312` 入队时不传置顶（只有人工「入队」才传置顶）；
- `case-mcp-server.ts` 的 `收参数` 白名单 + `分发表` 是工具入口的唯一形态；`写工具名`（`:818`）是**属主门**，`move_material` 有意不在其中（成员级）。

**决策**：

- 工具 `enqueue_ingest`：入参 `{材料, 强制?}`；先过归档冻结（`archiveStatesOf` + `ProjectMembership.frozen`）→ 按属主拼项目根 → `inside` → 顶层必须是 `材料/` → `lstat` 普通文件 → `realInside` → 读字节；
- 不可解析扩展名 ⇒ `结果: "不能解析"` + 说明（不是错误）；`入队材料` 回 `undefined` ⇒ `不能解析`；
- `enqueued === true` ⇒ `已入队`；`false` ⇒ `getMaterial` 读真实状态：排队中/解析中 ⇒ `排队中`；已解析 ⇒ `已解析`；其余按真实状态写说明；
- **不传置顶**（FR-027），`冻结/不可能` 用 `工具错误`（`bad_input`/`forbidden`/`not_found`）；
- **不加入 `写工具名`**：HTTP 侧「入队」是成员级（`case-parse.ts` 用 `成员角色`），MCP 若属主门会造出「界面能点、AI 不能办」的第二套口径；
- 返回包络沿用 `工具结果`（摘要/数据/口径/缺口/空原因/出处/下一步），`数据` 里是 `{结果, 说明?, 材料id?}`。

**读盘闸去重**：`case-parse.ts` 的私有 `读盘文件`（inside → stat 普通文件 → realInside → readFile）与两个新工具需要的是同一件事。把它提取到 `file.ts` 导出（`读项目内文件`），`case-parse.ts` 改为转调，两个新工具复用——避免同一前提两份实现（`#002-06`）。既有 `case-parse` 用例守护行为不变。

## R9 `register_artifact`：复用 `登记产物引用`

**证据**：`case-artifact-citations.ts:96` `登记产物引用(db, {projectId, path, content})` 返回 `{登记, 删除, 跳过[], 材料id}`（含 `[[fact:type:id]]` 解析、旧引用清理、幂等指纹、事务）；HTTP 出口是成员级（`case-ui-routes.ts:449-470` 的 `过门`）。

**决策**：工具 `register_artifact`：归属/冻结/`realInside` 闸同 R8；读字节后按 UTF-8 严格解码，解不开（含 NUL）⇒ `工具错误("bad_input", 可读原因)`；调 `登记产物引用`；`数据` 里是 `{登记, 删除, 跳过}`（`材料id` 也带上，便于模型继续引用）。**不加 `写工具名`**（与 HTTP 出口同口径）。

## R10 技能文档与模板：走迭代通道，不做文件直拷

**证据（项目经验）**：技能被复制成真目录会冻结、永不更新；技能文档/资产上线只能走「启动迭代 → 提交 → 发布」，且平台侧只对账链接。

**决策**：`skills/case-staff/` 内的 `SKILL.md` / `assets/材料摘录台账.template.md` / `references/内勤工作流.md` 照常进 git；**部署到运行中的真栈**时走既有迭代/发布通道（tasks 最后一节），不手工往项目目录里拷技能。

## 未决/风险（如实）

| 项 | 状态 |
|---|---|
| 三份派生物在写入中途被强杀可能部分落地 | 不在本期验收范围，记风险（R7） |
| 客户端无法对远端沙箱做 realpath | 交给服务端读口闸；前端只做清单存在性判断（R3） |
| 首页「1 秒内」依赖远端 PG/文件清单往返 | 真栈人工量测；本机单测不覆盖时序，缺口表如实写 |
| 共享项目成员调 MCP 案件工具的身份问题（既有 `case-mcp-identity-blocks-shared-members`） | 本期工具沿用同一身份入口，不新增旁路；若真栈复现既有问题，按既有裁定处理，不在本期扩权 |
