# Phase 1 · Data Model：摘录台账、索引链接、看板、工具契约、前端接缝

**Feature**: 019-case-staff-phase2 ｜ **日期**: 2026-11-29
**说明**: 字段级口径与不变量。产品意图见 [spec.md](./spec.md)；落点决策与证据见 [research.md](./research.md)；实现步骤见 tasks。

---

## 1. 目录与文件清单 delta（`init_case.py`）

| 项 | 现状 | 本期 | 变化 |
|---|---|---|---|
| `DIRECTORIES` | 41 | 42 | ＋`摘录` |
| `TEMPLATE_FILES` | 24 | 25 | ＋`("摘录/00-材料摘录台账.md", "材料摘录台账.template.md")` |
| `GITKEEP_DIRECTORIES` | 26 | 26 | 不变（`摘录/` **不放** `.gitkeep`：台账即占位） |
| 落盘文件数 | 50 | 51 | 25 模板 ＋ 26 `.gitkeep` |
| 清单一览条目 | 91 | 93 | 42 ＋ 25 ＋ 26 |

不变量（用例逐项断言，不写死为一句「等于 51」）：

```text
len(DIRECTORIES) == 42
len(TEMPLATE_FILES) == 25
len(GITKEEP_DIRECTORIES) == 26
落盘文件数 == len(TEMPLATE_FILES) + len(GITKEEP_DIRECTORIES) == 51
摘录/00-材料摘录台账.md 由模板生成，且内容与模板逐字节一致
```

升级（`--upgrade` **不存在**，`workspace` 模式即增量）：对已有工作区再跑 `init_case.py`，`created_*` 只补缺失项；第二次运行 `created_*` 全空、任何文件的 mtime 不变。

模板文件行尾与既有 `assets/*.template.md` 一致（CRLF）。表头与表头分隔行必须与 `constants.Z_HEADER` 逐字相同（`tables.require_table` 是精确匹配）。

---

## 2. 摘录台账 Z（`摘录/00-材料摘录台账.md`）

### 2.1 表头（9 列，顺序即 FR-015）

```text
| 摘录号 | M编号 | 材料类型 | 时间 | 主体 | 要点（事实） | 原文定位 | 可作证据 | 状态 |
|---|---|---|---|---|---|---|---|---|
```

- `时间`：`YYYY-MM-DD` 或 `YYYY-MM-DD HH:MM`，原样抄材料；不解析成时间戳（校验不比对格式，只要求非空时像日期——沿用 `DATE_RE` 能匹配到即通过；不匹配留给人看，不报错）。
- `M编号`：来源材料，必须能在材料台账 `M编号` 列找到（见 2.4）。
- `原文定位`：自由文本（如 `询问笔录第3页第2段`），`已核对` 行必须非空。

### 2.2 受控值（`constants.py`）

| 常量 | 取值（顺序即直方图顺序） |
|---|---|
| `Z_TYPES` | `言词` / `书证` / `电子数据` / `鉴定意见` |
| `Z_EVIDENCE` | `待评估` / `是` / `否` |
| `Z_STATUSES` | `草稿` / `已核对` |

空单元格按「空」处理：不报越界（越界只看非空值）；`状态` 为空时按「草稿」口径不做额外要求（与既有台账「空状态不进桶」的统计口径一致，`_histogram` 只统计受控值成员）。

### 2.3 编号规则（`lib/ids.py`）

- `ID_PREFIXES` 追加 `"Z"`（成为 12 个前缀）。
- `next_id("Z", 文本)`：文本内 `Z\d{3,}` 最大值 +1，零填充至少 3 位 ⇒ `Z999 → Z1000`（FR-017）。
- 台账内同号重复由既有 `check_numbering`（遍历 `LEDGER_SPECS`）自动覆盖，不新增码。

### 2.4 校验（`validate_case.py`）

接入方式：`LEDGER_SPECS` 追加 `("Z", Z_LEDGER, Z_HEADER, "摘录号")`；`REQUIRED_FILES` 追加 `Z_LEDGER`；新增 `check_excerpts(ctx, data)` 并挂进 `CHECKS`（位置在编号检查之后、阶段检查之前）。

| 码 | 级别 | 条件（逐行） | FR |
|---|---|---|---|
| `Z_M_REF_UNKNOWN` | error | `M编号` 为空，或不在材料台账的 `M编号` 集合 | FR-018 |
| `Z_TYPE_INVALID` | error | `材料类型` 非空且不在 `Z_TYPES` | FR-016 / FR-018 |
| `Z_EVIDENCE_INVALID` | error | `可作证据` 非空且不在 `Z_EVIDENCE` | FR-016（**本期新增码**，见 research R6） |
| `Z_STATUS_INVALID` | error | `状态` 非空且不在 `Z_STATUSES` | FR-016 / FR-018 |
| `Z_FACT_MISSING` | error | `状态 == 已核对` 且 `要点（事实）` 为空 | FR-018 |
| `Z_LOCATOR_MISSING` | error | `状态 == 已核对` 且 `原文定位` 为空 | FR-018 |
| `Z_LOCATOR_DRAFT` | **warning** | `状态` 为空或 `草稿`，且 `原文定位` 为空 | FR-019 |

- 错误定位到 `摘录/00-材料摘录台账.md:行号`；同一行多个越界各报各的（不短路），与既有 `check_*` 的逐行逐条风格一致。
- 空台账（只有表头、无数据行）：零错误零警告（spec Edge Case）。
- 材料台账缺失时：`Z_M_REF_UNKNOWN` 仍按「找不到 M」报（不因源台账缺失而放过），同时既有 `FILE_MISSING` 也会报材料台账缺失——两条都在，指向不同文件。
- **不把 Z 加进 `ANY_ID_RE`**：本期不校验「正文/其他台账里引用的 Z 编号是否存在」。理由：`ANY_ID_RE` 是全仓引用扫描，加一个前缀会改变全部既有项目的检查结果，超出本期范围；摘录之间的引用留待需要时再议（风险表）。

### 2.5 索引统计（`digest.py`）

- `_load_sources` 的八元组追加 `("Z", Z_LEDGER, Z_HEADER)`；与其他台账同一处理：读失败且文件不在 ⇒ `FILE_MISSING`（**旧项目未升级时刷新索引会失败**，提示先升级，符合 FR-021 的交付顺序）。
- `INDEX_ROW_SPECS` **追加**一行（不插队、不重排既有 7 行）：

  ```text
  ("摘录", "Z", "状态", constants.Z_STATUSES, "摘录/00-材料摘录台账.md")
  ```

- `INDEX_ROW_UNITS["摘录"] = "条"`。
- `_index_sections` 的 payload 自动多一行 `"摘录": {"总": n, "构成": {...}}`（由 `index_rows` 派生，不改代码结构）。
- 索引「一、家里有什么」表格多一行「摘录」；「数量」列写 `N 条`。

---

## 3. 索引链接与看板

### 3.1 索引入口改为相对链接（FR-006 / FR-009）

改前（`digest.py:_render_index`）：

```text
| 材料 | 128 份 | 待归档 9 / … | `材料/00-材料登记表.md` |
```

改后：

```text
| 材料 | 128 份 | 待归档 9 / … | [`材料/00-材料登记表.md`](../材料/00-材料登记表.md) |
```

「二、要你处理」末行：

```text
→ 详情见 [`专案协同/00-协同台账.md`](../专案协同/00-协同台账.md)
```

契约：

- **href 取值** = `posixpath.relpath(目标, start=os.path.dirname(INDEX))`，分隔符恒 `/`；`INDEX = "01-展示区/案件索引.md"` ⇒ 所有入口都是 `../<目标>` 形态。
- **链接文字**仍是「项目根相对路径」（与改前一致，读起来可核对）；不改别的列。
- 只给 `INDEX_ROW_SPECS` 的入口与协同台账链路化；「三、专题主线」「四、最近变动」「五、人员速览」的文本不动（FR 未要求）。
- 目录入口（`00-工作区/`）**不**链路化（FR-007：目录不是可点目标）。
- 索引由 `digest` 整份重生；手工改索引会在下次刷新被覆盖，符合「派生文件」。

### 3.2 看板 `01-展示区/看板.html`（FR-022～FR-025）

| 项 | 契约 |
|---|---|
| 文件名 | `BOARD = "01-展示区/看板.html"` |
| 来源 | 同一次 `digest` 运行的同一个 `collected`，**不二次读盘** |
| 页头 | `<h1>案件索引 · {案名}</h1>` + 一行 `生成于 {stamp} ｜ 数据基准 {stamp} ｜ 由 scripts/digest.py 生成，请勿手改` |
| 正文 | 五段，标题取下列枚举（第 4 段不带索引的括注后缀）：`一、家里有什么` / `二、要你处理` / `三、专题主线` / `四、最近变动` / `五、人员速览` |
| 表格 | 每段与索引同列、同数据（`collected` 同一份） |
| 链接 | **无**。入口路径以纯文本写在单元格里（打印件不承载交互；FR-006 只要求索引）。 |
| 转义 | 所有单元格、案名、动态文本一律 `html.escape(..., quote=True)`；不输出任何原始 HTML；不含 `<script>`、`on*=`、`href`、`src`、`@import`、`url(` |
| 样式 | `BOARD_CSS` 常量内联：系统字体栈、浅色、表格边框可打印；`@page { size: A4; margin: 12mm }` |
| 尺寸 | 单文件 < 300 KB（用例断言 `len(html.encode("utf-8")) < 300 * 1024`） |
| `--json` | 增加 `"board": "01-展示区/看板.html"`；`path` / `index` 不变 |
| `--open` | 行为不变（只开索引） |

### 3.3 三份全有或全无（FR-025）

顺序（现有结构不动，只在中间加一项）：

1. 解析台账（`_load_sources` + `_collect`）失败 ⇒ 三份都不写，退出码 2；
2. **三份**输出路径逐一检查：父目录存在 + `fsops.realpath_within(root, 目标)`；
3. 三份内容全部在内存渲染完（`_render`、`_render_index`、`_render_board`）；
4. 依次 `_atomic_write` 三份。

已知边界（如实）：第 4 步三步之间进程被强杀，仍可能只有前两份落地。单测钉的是「第 1–3 步任一失败 ⇒ 磁盘零改动」，钉不住强杀；记风险表，不写成「已覆盖」。

---

## 4. MCP 工具数据契约

两个工具都返回既有 `工具结果` 包络（`case-mcp-tools.ts:96`）：`{摘要, 数据, 口径, 缺口, 空原因, 出处, 下一步}`。下方「出参」即 `数据` 字段的形状；`摘要` 是一句人读结论。

### 4.1 `enqueue_ingest`（FR-026～FR-030）

**入参**（`case-mcp-server.ts` schema，`收参数` 白名单）：

```text
{ 材料: string（项目内路径，如 "材料/账单.xlsx"）, 强制?: boolean }
```

**闸门顺序**（与 `move_material` 同族，全部在碰盘之前判完可以判的）：

| # | 闸 | 失败返回 |
|---|---|---|
| 1 | 归档冻结：`archiveStatesOf` + `ProjectMembership.frozen` | `工具错误("forbidden","项目已归档，不能改动")` |
| 2 | 项目根按**属主**拼：`项目属主(ctx.db, 身份.userId, 身份.projectId)` → `projectDirectory(移动沙箱根(ctx), 属主, projectId)` | — |
| 3 | `inside(项目根, 材料)` | `工具错误("bad_input","路径越出项目目录")` |
| 4 | 顶层目录必须是 `材料/`（`材料目录名`） | `工具错误("bad_input","只能对「材料/」下的文件发起解析")` |
| 5 | `解析方式(项目相对)` 已定义；否则 | **正常结果** `{结果:"不能解析",说明:"这类文件不支持解析（…扩展名）"}`（FR-030：可读原因，不是系统错） |
| 6 | `lstat` 普通文件（不跟链接） | `工具错误("bad_input","文件不存在或不是普通文件")` |
| 7 | `realInside(项目根, 绝对)` | `工具错误("bad_input", LINK_ESCAPE)` |
| 8 | `readFile` | `工具错误("bad_input","文件读不出来（可能已被移走）")` |

**调用与结果映射**（复用 `file.ts` 的 `入队材料`，**不传 `置顶`**，`by = 身份.userId`）：

| `入队材料` 返回 | 复查 | `数据` |
|---|---|---|
| `undefined` | — | `{结果:"不能解析", 说明:"平台没有把它认成可解析材料（项目归属或扩展名不满足）"}` |
| `{materialId, enqueued:true}` | — | `{结果:"已入队", 材料id}`（注：`有问题` 的材料会走「重新解析」，同样算已入队，说明里点明「重新解析」） |
| `{materialId, enqueued:false}` | `getMaterial(db, projectId, materialId)` | `已解析` ⇒ `{结果:"已解析", 材料id}`；`排队中` / `解析中` ⇒ `{结果:"排队中", 材料id}`；其他状态 ⇒ `{结果:"排队中", 说明:"当前状态：<状态>"}`（`该走哪个动作` 只在 已解析/排队中/解析中 返回 `undefined`，其余状态已在上一行被入队） |

`enqueued:false` 时若 `getMaterial` 读不到 ⇒ `工具错误("not_found","入队后读不到这份材料")`（不猜状态）。

**不加入 `写工具名`**（属主门）：HTTP 的「解析入库」是成员级（`case-parse.ts` 用 `成员角色`）；MCP 若走属主门会造出「界面能点、AI 不能办」（同 `move_material` 的有意例外）。

### 4.2 `register_artifact`（FR-031～FR-034）

**入参**：

```text
{ 产物: string（项目内路径） }
```

**闸门**：1–3、6–8 同 4.1（不要求 `材料/` 顶层——产物在 `研判/`、`侦查/` 等任何项目内位置）；另加：

| # | 闸 | 失败返回 |
|---|---|---|
| 4′ | 文本判定：严格 UTF-8 解码成功且不含 NUL（`new TextDecoder("utf-8",{fatal:true})`；`\u0000` ⇒ 非文本） | `工具错误("bad_input","只登记文本产物（这份文件不是可读文本）")` |
| 5′ | — | — |

**复用**：`登记产物引用(db, {projectId, path: 项目相对, content})` → `{登记, 删除, 跳过, 材料id}`。

**出参**：

```text
{ 登记: number, 删除: number, 跳过: Array<{原文: string, 原因: string}>, 材料id?: string }
```

- 幂等由被复用函数保证（指纹 = `path + "\0" + content`；同路径同内容重复登记 ⇒ `登记` 不增长、旧引用删后重建，FR-032）。
- 无法识别的标记进 `跳过` 并带原因（`解析标记` 已有的三种文案 + 「这个项目里没有这条事实」），整体不失败（FR-033）。
- 非文本 ⇒ 上面的 `bad_input`；**不抛系统错误**（FR-034）。
- 不加入 `写工具名`（与 HTTP 产物登记出口同口径：成员级）。

### 4.3 读盘闸去重（`#002-06` 单一出处）

把 `case-parse.ts:132` 的私有 `读盘文件` 提取为 `file.ts` 的导出：

```text
读项目内文件(root, 属主, projectId, 项目相对) → {绝对, 字节, 文件名} | {错误, code, status}
```

- 语义与现状**逐字相同**：`projectDirectory` → `inside` → `stat.isFile` → `realInside` → `readFile`（每个失败点同一句文案、同一个 code）。
- `case-parse.ts` 改为转调（行为零变化，由既有用例守护）。
- 两个新工具在各自闸门 6–8 之后复用同一函数（它们已先判过 inside/顶层/解析方式，重复判不改变结果，只是少一次自写）。
- 若提取后发现签名需要 root/deps 形状不一致，**以少的那个为准**：只导出**纯参数版**（不接 `Deps`），避免 `file.ts` 反向依赖 HTTP 层。

---

## 5. 前端接缝数据契约

### 5.1 案件项目判据（唯一）

```text
是案件项目 ⇔ projectFiles()?.includes("案件信息.md") === true
```

- 清单未取回（`undefined`）⇒ **既不是**也不是，保持上游原型 / 原提示（不闪、不误判）。
- 判据落在一个纯函数 `是案件项目(清单: readonly string[] | undefined): boolean`，`WorkspaceEntry` 与动作条共用（同一前提单一出处）。
- `projectFiles()` 是项目相对、`/` 分隔、只含文件的清单（目录不出现）——这正是 FR-007 判「目录」的现成依据。

### 5.2 `CaseOverview`（US1）

```text
CaseOverview(props: {
  projectId: string
  索引存在: boolean                    // 由调用方用清单算出：includes("01-展示区/案件索引.md")
  load?: LoadFileContent               // 生产走 WorkspaceEntry 的 props.loadFile
  onOpen?: (项目内路径: string) => void // 通过 open-relative 判据后打开
})
```

状态机（四态，互斥）：

| 状态 | 判据 | 画面 |
|---|---|---|
| 待载入 | 首次 `load` 未回 | 一行「正在读取索引…」（不闪通用空态） |
| 索引不存在 | `索引存在 === false` | 「这个案子还没有生成索引」＋「在左栏点『刷新索引』」 |
| 读取失败 | 清单里有、`load` 回 `undefined` | 「索引读取失败：`01-展示区/案件索引.md`」＋一句「可先看文件树」 |
| 就绪 | `load` 回文本且不含占位标记 | 用 `造Markdown渲染器({path: 索引路径, load, onOpenRelative})` 渲染 |

- **占位识别**：正文匹配 `/数据基准\s+—/`（与 `validate_case.INDEX_PLACEHOLDER_RE` 同一形态）⇒ 按「索引不存在」处理（spec Edge Case）。这是前后端之间的一条字面契约，两侧各有一份判据，测试各钉一条；不改校验脚本去迁就前端。
- **只读**：不发任何写请求（FR-005）；不做新鲜度比对（Assumptions）。
- **重新读取时机**：首页由不可见变可见时、`projectId` 变化时各重读一次；`load` 结果用请求令牌丢弃迟到回包（`#008-03`）。读取用 `props.load`，没有它 ⇒ 停在「读取失败（无取数出口）」——裸挂测试里显式传假 `load`。
- **渲染宿主**：容器 `div` 用与 `BinaryView` 同一套 class（`w-full min-h-0 overflow-auto p-4 select-text`）与 `data-component="case-overview"`；渲染器持有点击监听与图片清理函数，`onCleanup` 调用返回的清理。
- **不复用 `BinaryView` 的理由**（防止被当成「又造了个轮子」）：`BinaryView` 把「文件不存在」与「读取失败」都收进 `empty` 一档并只给通用降级文案，而 FR-003 / FR-004 要求两句不同的话且后者含路径；再包一层预取又会变成两次读或缓存壳。这里复用它的**渲染器与容器样式**，只自持一个三态 effect（含令牌与清理）。

### 5.3 相对链接（US2）

```text
open-relative.ts（纯函数，唯一判据）:
  resolveOpen(当前文件, href, 清单): string | undefined
    1. 引用路径(当前文件, href)  → undefined 即不跳
    2. 清单.includes(结果)        → 否则不跳（目录不在清单、越界被 1 拦）
    3. 返回结果
```

- 消费者一：`CaseOverview` 的 `onOpenRelative`（点索引里的链接）。
- 消费者二：文件预览（`RichtextView`）——`ViewProps` 增可选 `onOpenRelative?: (路径: string) => void`，`CenterContent` 的文件视图分支传 `(路径) => center.open({ module: center.module() ?? "project", title: 末段(路径), path: 路径 })`；`CaseView` 分支的既有写法不动。
- `造Markdown渲染器` 增可选 `onOpenRelative`：有回调 ⇒ 相对链接 `preventDefault` 后 `onOpenRelative(引用路径(...))`；无回调 ⇒ 保留现有 `console.warn`（既有用例不回归）。
- 绝对 URL 仍走 `window.open`（现状）；`#锚点` 仍交浏览器；`mailto:` 等协议同现状。
- 符号链接越界不在这层判（客户端拿不到远端 `realpath`）：服务端读口 `inside`/`realInside` 兜住，读失败 ⇒ 视图降级（`#009-03` 的账记在服务端）。

### 5.4 案件动作条（US3）

```text
三句话术（唯一出处 case-actions.ts）:
  收口…    → "收口"
  归档…    → "归档 材料/00-待归档/"
  刷新索引 → "刷新索引"

caseAction(话术): void   // layout-new 注入
  directory = projectList().find(p => p.id === currentProject()?.id)?.directory
  directory === undefined ⇒ showToast("找不到这个项目的目录，请重新选择项目") (不静默)
  否则 tabs.newDraft({ server: 当前 server.key, directory }, 话术)   // 只预填，不发送
```

- `WorkspaceEntry` 增可选 prop `caseAction?: (话术: string) => void` 与 `首页可见?: () => boolean`；不传 ⇒ 动作条不画、children 槽原样（裸挂用例零影响）。
- 动作条位置：`project-sidebar` 内 `ProjectAnchor` 行下方，一条三个按钮；只在「案件项目」时渲染（FR-010 / FR-013）。
- 按钮不做任何文件写入（FR-012）：只调注入回调。

### 5.5 首页渲染槽（US1）

- `layout-new.tsx` 向 `WorkspaceEntry` 传 `首页可见={() => location.pathname === "/"}` 与 `caseAction`。
- `WorkspaceEntry` 的 `children` 槽：`首页可见() && 是案件项目(projectFiles())` ⇒ 渲染 `CaseOverview`（`索引存在` 由清单算）；否则渲染 `props.children`（上游路由页，原样）。
- 清单为 `undefined` 且首页可见 ⇒ 拨一次 `请求文件清单()`（`project-files.ts` 既有「有人明确要」入口），并继续渲染 `props.children` 直到清单回来。
- 首页不接管 `CenterContent` 的 `empty`/`page` 三档判据（`center-split.tsx`/`center-content.tsx` 的分支逻辑不改）。

---

## 6. 不变量汇总（用例必须逐项钉住）

| # | 不变量 | 落点 |
|---|---|---|
| I1 | 摘录表头 9 列、顺序固定，模板与 `Z_HEADER` 逐字一致 | Python |
| I2 | `Z999 → Z1000`；同号重复报 `DUP_ID` | Python |
| I3 | 六个 Z 错误码 + 一个警告码按 §2.4 触发；空台账零输出 | Python |
| I4 | 索引入口 href = 目标相对索引目录、`/` 分隔、只链文件；目录不链 | Python |
| I5 | 看板与索引同一次运行、同一 `collected`；HTML 无外链无脚本、`<300KB` | Python |
| I6 | 三份派生文件任一预检/渲染失败 ⇒ 磁盘零改动 | Python |
| I7 | 案件项目判据唯一：清单含 `案件信息.md`；`undefined` 不判 | TS（前端） |
| I8 | 首页四态互斥，失败态含路径；渲染零写请求 | TS（前端） |
| I9 | 相对链接只认「引用路径可解 + 清单存在」，目录/越界/不存在不跳 | TS（前端） |
| I10 | 三个动作只预填、不发送；新会话带当前 `directory`；普通项目不渲染动作条 | TS（前端） |
| I11 | `enqueue_ingest` 四种结果互斥且与 `parse_status` 一致；不置顶；`by` 是调用者 | TS（内核） |
| I12 | `register_artifact` 幂等；非文本 `bad_input`；跳过逐条 | TS（内核） |
| I13 | 一期 537 条既有用例全绿 | 全仓受影响包 |

## 7. FR → 交付物索引

| FR | 交付物 |
|---|---|
| FR-001～005 | `workspace/case-overview.tsx` 四态 + `workspace-entry.tsx` children 槽 + `layout-new.tsx` 注入 |
| FR-006～009 | `digest.py` 链接化 + `center/open-relative.ts` + `造Markdown渲染器.onOpenRelative` + `ViewProps` + `center-content.tsx` 一行 |
| FR-010～013 | `project/case-actions.ts` + `workspace-entry.tsx` 动作条 + `layout-new.tsx` 注入 |
| FR-014～021 | `constants.py` / `ids.py` / `init_case.py` / `validate_case.py` / `digest.py` + 模板 |
| FR-022～025 | `digest.py` `BOARD` + 三份全有或全无 + `test_board.py` |
| FR-026～030 | `case-mcp-tools.ts` `enqueue_ingest` + `case-mcp-server.ts` schema/分发 |
| FR-031～035 | `case-mcp-tools.ts` `register_artifact` + `SKILL.md` 收口步骤 + 文档用例 |
| FR-036～037 | 全量门禁 + 两个工具不新增角色门 |
