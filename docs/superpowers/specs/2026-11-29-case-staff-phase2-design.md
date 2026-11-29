# case-staff 二期设计（2026-11-29）

> **状态**：设计已与用户谈定（2026-11-29），待实现。
> **父设计**：`docs/superpowers/specs/2026-11-29-专案内勤人机协同-design.md` §13、§14.2、§14.3。
> **父规格**：`docs/superpowers/specs/018-case-staff-three-zones/spec.md`（一期，已完成；基线 `multi-tenant` 分支 `8ee9bdea53`）。
> **范围**：二期 P1 五项 ＋ 三期「平台首页渲染展示区」一项（用户 2026-11-29 裁定提前）。
> 本文件与父设计冲突处，以本文件为准，并已在 §3 逐条记录偏离理由。

## 1. 目标与成功标准

二期把一期「数据已经对了」的成果变成**民警能用的入口**：

1. **看得到**：打开案件项目，中栏直接显示 `01-展示区/案件索引.md` 的内容，不用去文件树翻。
2. **点得进**：索引里的台账路径可点，直接在中栏打开对应文件。
3. **收得了口**：左栏常驻「收口 / 归档 / 刷新索引」三个按钮，不靠记话术。
4. **摘得下**：新增摘录台账 Z，言词/书证/电子数据/鉴定意见可结构化引用。
5. **能带走**：`01-展示区/看板.html` 单文件、可打印、可汇报。
6. **能代办**：AI 可代用户把未解析材料入队、可把产物登记回链到事实。

### 非目标（本设计明确不做）

- 三期剩余两项：结构化选区、跨专题自动缺口分析。
- `看板.html` 内的筛选 / 跳转交互（交给平台首页）。
- 目录目标的链接打开（目录没有可打开的视图，仍在文件树里导航）。
- 「AI 写文件」自动钩子（侵入上游工具层，见 §8 缺口）。
- 保密、卷宗、罪名、法条正文、多租户（沿用父设计 §14.4）。

## 2. 现状证据（实现前可复核）

| 事实 | 出处 |
|---|---|
| 一期初始化 41 目录 / 24 模板 / 26 `.gitkeep` = 50 文件 | `python -I` 实测 `init_case.DIRECTORIES/TEMPLATE_FILES/GITKEEP_DIRECTORIES` |
| 编号前缀集中在一处 | `skills/case-staff/scripts/lib/ids.py:13` `ID_PREFIXES` |
| 校验按 `LEDGER_SPECS` 装载、按 `RULES` 元组调度 | `skills/case-staff/scripts/validate_case.py:81`、`RULES`（`check_topic_folders` 之后） |
| digest 一次运行写两份派生文件，全有或全无 | `skills/case-staff/scripts/digest.py:47`、`:885-889` |
| 索引「家里有什么」的行规格 | `skills/case-staff/scripts/digest.py:191` `INDEX_ROW_SPECS` |
| 预览里相对链接被拦下，只留 `console.warn` | `packages/app/src/center/views/richtext-view.tsx:82-84` |
| Markdown 渲染器可复用（净化、相对图片） | `packages/app/src/center/views/richtext-view.tsx:60` `造Markdown渲染器` |
| 中栏空态由 `empty` prop 提供 | `packages/app/src/workspace/workspace-entry.tsx:2553` |
| 换项目时 `center.clear()`，此刻无 tab | `packages/app/src/workspace/workspace-entry.tsx:779-783` |
| 新会话页支持 `?prompt=` 预填 | `packages/app/src/pages/new-session/new-session-draft-controller.ts:45-48` |
| 解析入库的落库实现（归属闸、指纹、置顶语义） | `packages/opencode/src/server/openhive/file.ts` `入队材料` |
| 产物引用登记实现（事务、清旧、幂等指纹） | `packages/opencode/src/server/openhive/case-artifact-citations.ts:96` `登记产物引用` |
| MCP 工具清单与实现分两处 | `case-mcp-server.ts`（名字 / schema）、`case-mcp-tools.ts`（实现） |

## 3. 决策与偏离（相对父设计）

### D-P2-1 `看板.html` 只做静态打印版

父设计 §6.8 计划借 playground 的「筛选标签、点开即清单」。**不借**：这些交互由平台首页承担；HTML 再实现一遍等于两套交互、两份维护。

- 单文件、内联 CSS、**零 JS**、零外部依赖（内网无 CDN、可离线）。
- 浅色、A4 打印友好（`@media print`、`@page`）。
- 条目**不带跳转**：HTML 在应用内是 `sandbox="allow-scripts"` 的 iframe，点相对链接也到不了项目文件；在外部浏览器打开时则没有平台路由。跨形态跳转统一由首页提供。
- 版式常量写在 `digest.py` 内（`BOARD_CSS` 与 `_render_board()`），**不新增运行时资产文件**——避免「模板文件」与「代码」两份版式来源。

### D-P2-2 首页落在中栏空态，不新增 tab 类型

打开项目 → `center.clear()` → 无 tab → 空态渲染索引。**不**新增 `case://` 视图、**不**改 tab 模型、**不**改持久化。用户打开任何文件后首页自然让位；关光 tab 又回来。这是「打开即见」的最小实现。

### D-P2-3 索引里的文件路径改为相对链接

一期因链接被拦，索引里路径一律反引号文本（父设计 §6.6）。二期实现 §13 P1 后：

- **指向文件**的路径输出为相对链接，如 `[材料/00-材料登记表.md](../材料/00-材料登记表.md)`；
- **指向目录**的路径保持反引号文本；
- 链接目标不存在时保持文本（不产生死链）。

### D-P2-4 收口/归档按钮不直接写文件

按钮只把一句预设话术送进**新会话**（页面已有 `?prompt=` 支持），由 skill 走一期已验证的流程与确认停点。平台不复刻一套收口逻辑。

### D-P2-5 Z 不进 `sync_docs` 的源表

`sync_docs.py` 的 `SOURCE_SPECS` 是「文档托管块引用某条源行」的同步表；Z 是摘录源本身，文档托管块不引用它。故只加 `ids.py` / 校验 / digest，**不动 `sync_docs.py`**。

## 4. 逐项设计

### 4.1 摘录台账 Z

**落点**

| 项 | 值 |
|---|---|
| 目录 | `摘录/`（顶层；加进 `DIRECTORIES`，文件树按名称排序，不另写顺序逻辑） |
| 模板 | `skills/case-staff/assets/材料摘录台账.template.md` |
| 台账 | `摘录/00-材料摘录台账.md` |
| 编号 | `Z` ＋ 至少三位；超 999 自然四位（复用 `lib/ids.py:next_id`） |

**表头（固定，不自由发挥）**

| 摘录号 | M编号 | 材料类型 | 时间 | 主体 | 要点（事实） | 原文定位 | 可作证据 | 状态 |
|---|---|---|---|---|---|---|---|---|

**受控值**

- 材料类型：`言词` / `书证` / `电子数据` / `鉴定意见`（资金流水与话单**不摘**，它们是结构化数据）。
- 可作证据：`待评估` / `是` / `否`。
- 状态：`草稿` / `已核对`。

**写入规则（skill 侧）**

- AI 摘、人核对；`草稿` 可缺「原文定位」，`已核对` 必须齐「要点（事实）」与「原文定位」。
- 要点只写事实，不写推断；推断进 `研判/`，不进 Z。

**脚本改动点**

| 文件 | 改动 |
|---|---|
| `scripts/lib/ids.py` | `ID_PREFIXES` 加 `"Z"` |
| `scripts/constants.py` | 新增 `Z_LEDGER`、`Z_HEADER`、`Z_TYPES`、`Z_STATUSES` |
| `scripts/init_case.py` | `DIRECTORIES` 加 `摘录`；`TEMPLATE_FILES` 加 `("摘录/00-材料摘录台账.md", "材料摘录台账.template.md")` |
| `scripts/validate_case.py` | `LEDGER_SPECS` / `REQUIRED_FILES` 加 Z；新增 `check_excerpts(ctx, data)` 并挂进 `RULES` |
| `scripts/digest.py` | `INDEX_ROW_SPECS` 加 `("摘录", "Z", "状态", Z_STATUSES, Z_LEDGER)`；`INDEX_ROW_UNITS` 加 `摘录: "条"` |
| `scripts/sync_docs.py` | **不改**：`SOURCE_SPECS` 是「文档托管块引用源行」的同步表，Z 是摘录源本身、不被托管块引用（决策 D-P2-5） |

**校验码（新增，全部进 `errors`；`草稿` 缺定位只进 `warnings`）**

| 码 | 条件 |
|---|---|
| `Z_M_REF_UNKNOWN` | M编号 不在材料台账 |
| `Z_TYPE_INVALID` | 材料类型 不在四类 |
| `Z_STATUS_INVALID` | 状态 不在两态 |
| `Z_FACT_MISSING` | `已核对` 行「要点（事实）」为空 |
| `Z_LOCATOR_MISSING` | `已核对` 行「原文定位」为空 |
| `Z_LOCATOR_DRAFT` | `草稿` 行「原文定位」为空（**warning**） |

**验收影响**：一期 AC-2（41/24/50）升为 **42 目录 / 25 模板 / 51 文件**；AC-4 的「九个区块」升为「十个区块」。

### 4.2 `看板.html`

**生成**

- `digest.py` 每次运行同时整份重生：`01-展示区/案件索引.md`、`专案协同/00-协同台账.md`、`01-展示区/看板.html`。
- 全有或全无扩展到三份：三份都在内存渲染完成、三份输出路径都过 `fsops.realpath_within` 之后才写；任一失败三份都不写。
- 数据与索引同源（同一个 `collected`），不二次读盘、不另算。

**内容**

页头：案名、生成时间、数据基准、数据来源一行（脚本名）。
正文五段与索引一致：家里有什么 / 要你处理 / 专题主线 / 最近变动 / 人员速览。
所有单元格 `html.escape`；不输出任何用户可注入的 HTML。

**样式**

- `BOARD_CSS` 常量：系统字体栈、无外链、浅色；表格边框在打印下仍可读。
- `@page { size: A4; margin: 12mm }`；`@media print` 隐藏「生成于」辅助说明之外的非必要装饰。
- 阈值：单文件目标 < 300 KB（当前数据量下应远低于）。

**CLI / JSON**

- `digest.py --json` 的输出加 `"board": "01-展示区/看板.html"`；`--open` 打开索引的行为不变（HTML 是打印件，不抢默认）。

### 4.3 平台首页「案件概览」

**组件**：`packages/app/src/workspace/case-overview.tsx`（新）。

```
CaseOverview(props: {
  projectId: string
  索引存在: boolean        // 由文件清单判定
  load?: LoadFileContent   // 生产走 props.loadFile
  onOpen?: (项目内路径: string) => void
})
```

**显示条件**

- 项目文件清单里存在 `案件信息.md` ⇒ 案件项目 ⇒ 空态替换为 `CaseOverview`。
- 清单尚未取回（`projectFiles() === undefined`）⇒ 保持原空态文案，不闪「非案件项目」。
- 非案件项目 ⇒ 原空态文案不变。

**三态**

| 状态 | 显示 |
|---|---|
| 索引存在且可读 | 用 `造Markdown渲染器` 渲染 `01-展示区/案件索引.md` |
| 索引不存在 | 「这个案子还没有生成索引」＋ 指引用左栏「刷新索引」 |
| 读取失败 | 一句可读错误（含路径），不白屏 |

**只读**：首页不发任何写请求；刷新靠 §4.5 的按钮。

**样式**：沿用 `.md` 容器既有 `data-format="markdown"` 样式（与文件预览同一套），不做第二套排版。

### 4.4 相对链接 → 应用内打开

**渲染器**

- `造Markdown渲染器` 增加可选 `onOpenRelative?: (相对路径: string) => void`。
- 有回调：拦下相对链接、`preventDefault`、交给回调；无回调：保持现状（`console.warn`）。
- 解析基准是**当前文件所在目录**（复用 `richtext/richtext-path.ts` 的 `引用路径`）。
- `richtext-view` 与 `case-overview` 都接上；`center-content.tsx` 把 `open` 传给文件视图，由它 `center.open({ module, title: 末段(path), path })`。

**安全闸**

- 解析结果必须是项目内相对路径；绝对路径、`..` 越界、NUL 一律不跳。
- 目标需 `realpath` 后仍在项目根内（`#009-03`）。
- 目标是目录 ⇒ 不跳（保持原行为，不猜）。
- 目标不存在 ⇒ 不跳，不打开空 tab。

**digest 输出**

- 只对 `INDEX_ROW_SPECS` 的入口路径与「二、要你处理」的协同台账链路化；其余不变。
- 相对路径由 `01-展示区/` 到目标计算（`../材料/...` 形态），与 `引用路径` 的解析规则对齐。

### 4.5 「案件动作」按钮

**位置**：左栏项目侧栏、`ProjectAnchor` 行下方一条，常驻可见（工作时不至于够不着）。仅案件项目显示。

**三个动作**（导航到 `/new-session?prompt=<URL 编码后的预设>`）

| 按钮 | 预设话术 |
|---|---|
| 收口… | `收口` |
| 归档… | `归档 材料/00-待归档/` |
| 刷新索引 | `刷新索引` |

**前置核实**：新会话草稿是否绑定当前项目的工作区（`new-session-draft-controller.ts:36` 读 workspace 选择）。绑不上就改为显式指定项目后再落实现；**核实结果写进实施记录**。

**口径**：按钮只预填，不自动发送；发送仍是人的动作。

### 4.6 MCP 工具 `enqueue_ingest`（解析代办）

**入参 / 出参**

```
入参: { 材料: string(项目内路径), 强制?: boolean }
出参: { 结果: "已入队" | "已解析" | "排队中" | "不能解析", 说明?: string, 材料id?: string }
```

**实现**

- 解析沙箱根与项目（与 `move_material` 同一套归属闸，`realInside`）。
- 读文件字节，调用 `入队材料()`（`file.ts`）：归属、可解析扩展名、`sha256` 指纹、`by` 留痕全部沿用。
- **不传置顶**：置顶只属于人工点「解析入库」的那一下。
- `入队材料` 返回 `undefined` 时，按 `case_material.parse_status` 区分「已解析 / 排队中 / 不能解析」，不笼统报失败。

**skill 约定**

- 分析发现材料未解析 → 提示并问一句是否入队。
- 批量入队前必须列清单、人确认。

### 4.7 MCP 工具 `register_artifact`（产物回链）

**入参 / 出参**

```
入参: { 产物: string(项目内路径) }
出参: { 登记: number, 删除: number, 跳过: Array<{ 原文: string, 原因: string }> }
```

**实现**

- 归属闸同 §4.6；只接受文本文件（非文本报可读原因）。
- 读正文，调用 `登记产物引用(db, { projectId, path, content })`：`[[fact:…]]` 解析、清旧、事务、幂等指纹全部沿用。

**skill 约定**

- 产物写入最终位置后调用一次；同一路径重复调用幂等。
- 收口步骤增加「逐个专题产物核对是否已登记」，发现漏登记当场补。

## 5. 数据契约汇总

| 契约 | 变化 |
|---|---|
| 项目目录 | ＋`摘录/`（无 `.gitkeep`，台账即占位） |
| 台账 | ＋`摘录/00-材料摘录台账.md` |
| 索引格式 | 入口路径由反引号文本改为相对链接（仅文件目标） |
| 新产物文件 | `01-展示区/看板.html`（派生，可随时重生） |
| MCP 工具 | ＋`enqueue_ingest`、`register_artifact` |
| 前端 | ＋首页组件、＋案件动作条、＋渲染器 `onOpenRelative`；**无新持久化** |

## 6. 验收判据

| 编号 | 判据（可执行） |
|---|---|
| P2-1 | 新项目初始化：42 目录 / 25 模板 / 51 文件，含 `摘录/00-材料摘录台账.md` |
| P2-2 | Z 校验：M 不存在 → `Z_M_REF_UNKNOWN`；已核对缺定位 → `Z_LOCATOR_MISSING`；类型越界 → `Z_TYPE_INVALID`；草稿缺定位 → warning |
| P2-3 | Z 编号：台账已有 `Z999` → 分配 `Z1000` |
| P2-4 | `--upgrade` 旧项目只加不删，二次运行零变更（含 `摘录/`） |
| P2-5 | digest 一次运行三份同时重生；渲染中途失败三份都不变；HTML 单文件、零外链、含五段与生成时间 |
| P2-6 | 案件项目打开：中栏显示索引内容；非案件项目显示原提示；索引缺失显示指引；读取失败显示错误 |
| P2-7 | 索引里台账链接打开对应文件；目录 / 越界 / 不存在路径不跳 |
| P2-8 | 三个按钮各开一张预填会话，话术正确，未自动发送 |
| P2-9 | `enqueue_ingest`：未解析材料 → 已入队；已解析 → 已解析且不重排；队列中 → 排队中 |
| P2-10 | `register_artifact`：带 `[[fact:E001]]` 的产物 → 登记 1；重复调用幂等；非文本报原因 |

## 7. 测试与门禁

| 层 | 用例落点 |
|---|---|
| skill Python | `scripts/tests/test_init_case.py`、`test_validate_rules.py`、`test_digest.py`、新增 `test_ids.py` / `test_board.py` |
| 前端 | 新增 `workspace/case-overview.test.tsx`、`project/case-actions.test.tsx`；`center/views/richtext-view.test.tsx` 加相对链接用例；`center/content-view` 相关的 `open` 接线用例 |
| 内核 | `packages/opencode/test/server/` 下新增 `openhive-case-mcp-phase2.test.ts`（两个工具） |

**门禁**（每步都在仓库根跑受影响 package）：`bun run typecheck`、`timeout 300 bun test`（包内）、`bun run lint`；skill 侧 `python -I -m unittest discover`（按现有跑法）。

**变异验证**：每条修复/新规则拆掉后，对应用例必须红；红法按 `LEARNINGS #003-03` 三类记录。

## 8. 风险与缺口（如实写）

| 编号 | 风险 | 应对 / 缺口 |
|---|---|---|
| R-P2-1 | AI 忘记调用 `register_artifact`，产物无回链 | skill 收口增加逐个核对步骤；**平台没有拦「忘了」的机制**，本期不做写文件钩子 |
| R-P2-2 | `?prompt=` 新会话可能不绑定当前项目 | 实现前先核实；绑不上改为显式项目参数 |
| R-P2-3 | 首页渲染宽表格在窄中栏溢出 | 沿用 `.md` 容器既有横向滚动；超宽表格属数据问题不属渲染问题 |
| R-P2-4 | digest 每次写 HTML 增加项目文件变动 | 派生文件、可重生；在页头标明「脚本生成，请勿手改」 |
| R-P2-5 | Z 台账增加录入负担，可能长期空置 | 只对四类材料强制；空台账不报错；digest 显示 0 条 |
| R-P2-6 | 旧项目 `--upgrade` 后索引仍是占位 | 升级后提示跑一次「刷新索引」；不自动生成（写盘要人触发） |

## 9. 实施顺序

1. Z 台账：常量 / 编号 / 初始化 / 校验 / digest / upgrade ＋ 用例
2. 看板 HTML：`digest.py` 渲染与三份全有或全无 ＋ 用例
3. 相对链接：渲染器回调 ＋ 中栏接线 ＋ digest 链路化 ＋ 用例
4. 首页：组件 ＋ 空态接线 ＋ 用例
5. 案件动作条 ＋ 用例（含 `?prompt=` 绑定核实）
6. 两个 MCP 工具 ＋ 用例
7. skill 文档更新（SKILL.md / references / AGENTS 模板）→ 迭代通道发 v8 → 逐文件比对 → 三个真栈项目 `--upgrade` → 真栈验收

每步单独提交，提交信息写明「这是要保留的定制」并标注命中条目号。

## 10. 术语

- **首页 / 案件概览**：中栏空态渲染的案件索引，不是新 tab。
- **看板**：`01-展示区/看板.html`，打印/汇报件。
- **案件动作条**：左栏三个按钮，只预填话术不自动发送。
- **代办**：AI 代用户触发的平台动作（解析入队、产物登记），仍以当前用户身份留痕。
