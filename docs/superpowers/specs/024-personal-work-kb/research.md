# Phase 0 · 研究（024-personal-work-kb）

**Date**: 2026-12-06 | **Spec**: [spec.md](./spec.md) | **设计来源**: [2026-12-06-个人业务知识库-skill-design.md](../2026-12-06-个人业务知识库-skill-design.md)

本文件回答一个总问题：**「个人业务知识库」要新增什么、复用源码里的什么、哪些既有能力只做适配。**
每一项按 Decision / Rationale / Alternatives considered 记。行号以 2026-12-06 仓库实况为准。

**总原则（用户硬约束）**：新功能优先复用源码已有能力；已有能力必须**适配**，不新建第二套。
本 feature 的最终形态是**一个纯技能包 + 零平台源码改动**：凡平台已经有的（资产生命周期、项目启用、
链接与缓存刷新、`AGENTS.md` 自动加载、文件工具、PDF 阅读通道），一律接上；凡技能包内需要的
确定性代码，一律从 `skills/case-staff/` 与 `skills/llm-wiki/` 已跑通的实现里移植/裁剪，不另起炉灶。

---

## 复用矩阵（先看这张表）

| 需要的能力 | 源码里已有什么 | 决策 | 理由 |
|---|---|---|---|
| 路径收敛 / 原子写 | `skills/case-staff/scripts/lib/fsops.py` 的 `realpath_within` / `realpath_relative` / `atomic_write` | **移植**到 `scripts/lib/fsops.py` | 发布后技能各自独立，跨技能相对 import 会断；算法已被 case-staff 用例覆盖 |
| 初始化预检 / 试演 / JSON 回执 / 幂等计划 | `skills/case-staff/scripts/init_case.py` 的 `precheck` / `build_plan` / `apply_plan` / `emit` | **裁剪移植** | 同一形态的初始化器；保留 precheck→plan→apply 骨架与退出码约定 |
| 托管块合并（topic/entity 页） | `skills/case-staff/scripts/lib/blocks.py` 的 `parse_blocks` / `get_block` / `replace_block` | **移植** | 多份文档编译进同一主题页时，只改托管块，不覆盖人工叙述 |
| 包结构 / 回归测试形态 | `skills/case-staff/scripts/tests/test_package.py`、`validate_fixtures.py` | **裁剪移植** | 二级标题精确集合、frontmatter 精确键、夹具生成器，避免假绿 |
| 台账表头常量单一出处 | `skills/case-staff/scripts/lib/constants.py` | **模式移植** | 状态/路径/列名字面量只出现一处（`#002-06`） |
| 页面模板（source/topic/entity/synthesis/query/purpose/index/schema/AGENTS） | `skills/llm-wiki/templates/*.md` | **适配**（去外网、去 graph、去 adapter 字段） | 模板结构已被上游验证；改字段比重写便宜 |
| 分析 JSON 校验（confidence/evidence） | `skills/llm-wiki/scripts/validate-step1.sh` | **移植为 Python**（`validate_step1.py`） | 规则不变：缺 `confidence` 回退、`EXTRACTED/INFERRED` 必须有 evidence |
| 页面原子写 + 缓存联动 | `skills/llm-wiki/scripts/create-source-page.sh` | **移植并扩展**为多文件两阶段提交 | 原脚本只保证「页面 + 缓存」两文件；本 feature 要「页面 + 台账 + 索引 + 日志」 |
| 引用扫描（删除前） | `skills/llm-wiki/scripts/delete-helper.sh` 的 `scan-refs` | **移植为 Python** | 同一需求：扫描 wiki 内引用，输出相对路径 |
| 断链 / 孤立页 / 布局检查 | `skills/llm-wiki/scripts/lint-runner.sh`、`wiki-compat.sh` | **裁剪移植** | 检查类别可直接搬；输出改 JSON |
| Python 解释器探测 | `skills/llm-wiki/scripts/shared-config.sh` 的 `_detect_python_cmd` | **移植**（`init_kb.py` 的探测） | 兼容 `python3` / `python` / `py -3` 的写法已有 |
| docx 抽正文 | `packages/opencode/src/server/openhive/case-text.ts:33` `抽取文本`、`读zip`、`去掉xml标签` | **算法移植**到 Python `zipfile` + `xml` | 同一份算法已处理 BOM/GBK/zip 炸弹/标签语义；不新增 TS 模块 |
| xlsx 表头/行数/前 N 行 | `packages/opencode/src/server/openhive/case-sheet.ts:88` `DEFAULT_LIMITS`、`:104-105` 扫描上限 | **最小子集移植**到 `zipfile` + `sharedStrings.xml` + `sheet*.xml` | 登记阶段只要表名/表头/行数/前 N 行，不需要 SheetJS 全量能力 |
| 扩展名白名单 | `packages/opencode/src/server/openhive/case-parseable.ts:13-25` | **镜像一份到 `.kb-schema.md` + `lib/constants.py`** | 平台那份服务于案件材料；技能不能 import TS，但取值必须一致 |
| 项目根 `AGENTS.md` 自动加载 | `packages/opencode/src/session/instruction.ts:110-140` `systemPaths()` | **直接使用**，不改 | `findUp` 从 `ctx.directory` 到 `ctx.worktree`，第一份命中即加载 |
| 项目启用 / 链接 / 缓存刷新 | `packages/opencode/src/server/openhive/project-assets.ts`、`packages/asset-service/src/project-skill-link.ts:29-131`、`enablement.ts:34` | **直接使用**，不改 | junction + `Skill.reload()` 已是既有交付链；不新造安装器 |
| 资产草稿 / 提交 / 发布 / 迭代 | `packages/asset-service/src/governance.ts:92-160`、`lifecycle.ts:10-19` | **直接使用**，不改 | `create_skill_draft` → `submit_skill_for_review` → `publish_skill`；更新走迭代动作 |
| PDF 按需阅读 | `packages/opencode/src/tool/read.ts:306-308` | **直接使用**，不改 | 内核 `read` 已把 PDF 作为附件返回；登记阶段只记元数据 |
| 文件读写/检索 | 原生 `read` / `write` / `edit` / `grep` / `shell` | **直接使用**，不改 | 项目根内路径由平台守卫；脚本只做确定性批处理 |
| 品牌与元数据 | `packages/asset-service/src/metadata.ts` 的 `CONTENT_LIMITS` / `ASSET_VISIBILITIES` | **直接使用**，不改 | 资产名「个人业务知识库」是资产元数据，不是内核品牌 |

**没有一项需要新增平台模块、HTTP 路由、数据库表或前端组件。**

---

## D1. 交付形态：仓库根新增 `skills/personal-work-kb/`，走既有资产管道

**Decision**：技能包源放仓库根 `skills/personal-work-kb/`（与 `skills/case-staff/` 同级），
不新建 bun 包、不改 `packages/*`。发布走既有链路：
`create_skill_draft` → `submit_skill_for_review` → 业务审核 → `publish_skill`
（`packages/asset-service/src/governance.ts:76-160`）。项目启用走
`POST /openhive/project/assets/enable`（`project-assets.ts:114`），由资产服务建
`.opencode/skill/<assetId>` 链接并刷新技能缓存。

**Rationale**：`skills/case-staff/` 已经证明「仓库根技能包 + 资产管道」可行；技能包不参与 bun 构建，
上游没有 `skills/` 目录，合并冲突面为零（宪法 I/V）。`knowledge_base` 资产类型的生命周期当前未接入
（`packages/asset-service/src/service.ts:665-676` 对 `knowledge_base` 直接报 `unsupported_asset_type`），
所以必须用 `skill` 类型——这也是 spec Clarifications 的既定结论。

**Alternatives considered**：
- 新建 `knowledge_base` 资产生命周期：要改资产服务状态机与发布目录，违反 FR-045 与宪法 V。
- 把技能塞进 `packages/opencode/skills/` 随包发布：仓库没有这种打包约定，等于新造升级机制。
- 每个项目手工复制脚本：无版本、无审核、无法回滚，正是要避免的「冻结副本」。

---

## D2. 技能包内复用 case-staff 的确定性库：移植，不跨技能 import

**Decision**：把下列文件**复制并裁剪**到 `skills/personal-work-kb/scripts/lib/`，文件头注明
来源与改动：

| 目标文件 | 来源 | 保留 | 去掉 |
|---|---|---|---|
| `fsops.py` | `case-staff/scripts/lib/fsops.py` | `realpath_within`、`realpath_relative`、`atomic_write` | 案件专用路径常量 |
| `blocks.py` | `case-staff/scripts/lib/blocks.py` | `parse_blocks`、`get_block`、`replace_block`、`BlockError`、CRLF 保留 | 案件托管块名 |
| `constants.py` | `case-staff/scripts/lib/constants.py` 的模式 | 列名/状态/目录/上限的单一出处 | 案件编号与法定期限 |
| `tests/fixtures.py` | `case-staff/scripts/tests/validate_fixtures.py` 的模式 | 合成 docx/xlsx 生成器 | 案件材料夹具 |

**Rationale**：技能发布时打包的是**单个技能目录**（`createDraftAsset` 只 `copyDirectory(sourceDirectory)`，
`service.ts:222-266`），`../case-staff/...` 这类相对路径在发布后不存在。跨技能 import 是「开发机绿、
发布后红」的典型假绿。移植成本低（`fsops.py` 67 行、`blocks.py` 146 行），且两套技能可以独立升级。

**Alternatives considered**：
- 跨技能相对 import：发布后断链，不可接受。
- 把公共库提到仓库根 `skills/_shared/` 再让两个技能引用：资产服务不支持多目录打包，仍会断。
- 复制整份 case-staff 库：带入案件语义与无用代码，违反「最小实现」。

---

## D3. 复用 llm-wiki 的模板与脚本逻辑：适配后移植，快照保持原样

**Decision**（改造期）：`skills/llm-wiki/` 只作对照底稿，**一个字节不改**（当时的 FR-044）。新技能适配如下：

> **后续（2026-12-06）**：改造版合并稳定后，快照与 `vendor-manifest.sha256` 已整目录删除，
> 本节的「保持原样」只描述改造期的做法；现行 FR-044 以删除 + 归属声明为准，见 RUN-REPORT §7.2。

| llm-wiki 资产 | 新技能落点 | 改动 |
|---|---|---|
| `templates/schema-template.md` | `assets/schema.template.md` | 去外部来源、去 graph 词汇；加台账列定义、别名表、能力探测结果 |
| `templates/agents-md-template.md` | `assets/AGENTS.template.md` | 改成「必读顺序 + 三空间规则 + 引用规则 + 查询流程 + 上下文上限」 |
| `templates/index-template.md` | `assets/index.template.md` | 统计维度改成类型/年度/警种/密级/消化状态 |
| `templates/purpose-template.md` | `assets/purpose.template.md` | 基本沿用 |
| `templates/source-template.md` | `assets/source-page.template.md` | frontmatter 增加 `原文路径` / `confidence` / `doc_no` / `date` |
| `templates/topic-template.md` | `assets/topic-page.template.md` | 基本沿用；来源表加「出处」列 |
| `templates/entity-template.md` | `assets/entity-page.template.md` | 基本沿用 |
| `templates/synthesis-template.md` | `assets/synthesis-page.template.md` | 加「来源集」表；五种格式共用骨架 |
| `templates/query-template.md` | `assets/query-page.template.md` | 基本沿用；要求 `derived: true` |
| `templates/log-template.md` | `assets/log.template.md` | 增加登记/编译/归档/删除动作词表 |
| `scripts/validate-step1.sh` | `scripts/validate_step1.py` | jq → Python；规则不变 |
| `scripts/create-source-page.sh` | `scripts/lib/journal.py` + `create_page.py` | 两文件原子升级为多文件两阶段提交 |
| `scripts/delete-helper.sh` | `scripts/lib/links.py` 的 `scan_refs` | 保持「输出相对路径、去重」语义 |
| `scripts/lint-runner.sh` / `wiki-compat.sh` | `scripts/lint_kb.py` | 输出改 JSON；检查类别按 FR-033 调整 |
| `scripts/cache.sh` | `scripts/lib/textcache.py` + `scripts/cache.py` | 保留「命中/失效/自愈」；哈希索引可重建 |
| `scripts/shared-config.sh` | `init_kb.py` 的 `detect_python` | 只保留解释器探测 |

**Rationale**：模板与校验规则是上游多年迭代的结果，重写等于重新踩坑；但脚本依赖 `jq`/`perl`/`node`，
生产镜像只有 `python3` + `ripgrep`（`packages/opencode/Dockerfile` 的 `apk add ... python3`），
必须移植到 Python 标准库。

**Alternatives considered**：
- 直接调用 `skills/llm-wiki/scripts/*.sh`：生产镜像没有 `jq`/`perl`，且外网采集/工作台代码会一起进包。
- 整包 vendored 后裁剪：1070 文件 / 32MB，超过 FR-043 的 2MB / 80 文件硬限。

---

## D4. docx/xlsx 抽取：移植 `case-text.ts` / `case-sheet.ts` 的算法与上限

**Decision**：

- **docx**：`zipfile.ZipFile` 读 `word/document.xml`；把 `w:tab` → `\t`、`w:br` → `\n`、
  `</w:p>` → `\n`，去标签、解实体；表格按行转 TSV；与 `case-text.ts:33` 的
  `去掉xml标签` 语义一致。解压后上限沿用 case-text 的 50MB 与正文 2,000,000 字符。
- **xlsx**：读 `xl/workbook.xml` 取表名与顺序，`xl/sharedStrings.xml` 取共享字符串，
  `xl/worksheets/sheet*.xml` 取单元格；输出「工作表名 + 表头 + 行数 + 前 N 行」。
  上限镜像 `case-sheet.ts:88`（`maxSheets=8`、`maxRowsPerSheet=200_000`）与
  `:104-105`（单表 20,000,000 格、全簿 40,000,000 格）。
- **md/txt**：直接读，UTF-8 优先、GBK 回退（沿用 `case-text.ts` 的 `解码文本` 顺序）。
- **html**：标准库 `html.parser`，跳过 `script/style`，解实体。
- **pdf**：只记 `原文路径`、文件大小、扩展名；正文留空，明确「按需读取、未做全文索引」。
- **图片/音视频**：只记路径与大小。

**Rationale**：这正是「复用源码已有能力」的字面落点。算法已经处理了 zip 炸弹、XML 实体、
BOM/CRLF、表格语义；重写只会漏掉其中某一项。Python 标准库 `zipfile` 比 case-text 手写 EOCD
扫描更稳，但**上限与输出语义**必须对齐，否则同一份 docx 在案件侧和知识库侧抽出的正文不同。

**Alternatives considered**：
- 调 `python-docx` / `openpyxl`：生产镜像不装第三方包，且违反「零依赖」约束。
- 让内核 `read` 工具读 docx：`read` 对二进制直接拒绝（只有图片/PDF 例外），拿不到正文。
- 只支持 md/txt：存量民警文档主要是 docx/xlsx，等于不做。

---

## D5. 台账是唯一事实源；`.kb-cache.json` 只是可重建的加速层

**Decision**：

1. `台账.tsv` 是文档事实的唯一来源；`index.md` 完全由台账生成。
2. 设计文档 5.1 的 14 个字段**顺序固定、必须存在**；在其后**追加两列**
   `登记时间`、`更新时间`（ISO 8601，秒级）。理由：FR-010 的「最近登记/编译」需要时间，
   而 14 字段里没有时间；把时间放进可丢的缓存会让索引无法重建。
3. `.kb-cache.json` 存 `{version, files: {<相对路径>: {sha256, size, mtime, text_path}}, built_at}`，
   是**派生加速层**：删掉后 `cache.py rebuild` 可从头文件重新算出全部哈希；
   去重判定**不依赖缓存命中**——先查台账路径，再比对真实文件 SHA256。
4. `消化状态` 增加第四值 `需人工处理`（损坏/不支持/超限），用于 FR-012；台账仍写一行，
   失败原因追加到 `log.md`（不在台账加「备注」列，保持 5.1 字段稳定）。

**Rationale**：FR-007 要求台账是唯一索引，FR-013 要求内容哈希去重。若去重只查缓存，
用户删一次 `.kb-cache.json` 就能造出重复行——那是两套事实源。把缓存定义为「可重建」，
既保留 `cache.py` 的命中/失效/自愈能力，又让正确性只依赖台账 + 原文件。

**Alternatives considered**：
- 把 SHA256 写进台账：会变成第 17 列，且哈希对人不可读；追加时间列已经足够。
- 只靠 `.kb-text/<sha>.txt` 文件名去重：PDF/图片没有正文文件，覆盖不全。
- 不建缓存：每次登记都全量哈希，1000+ 文档时重复扫描成本高。

---

## D6. 多文件一致性：两阶段日志（write-ahead journal），不引入数据库事务

**Decision**：新增 `scripts/lib/journal.py` 与项目根临时文件 `.kb-journal.json`：

1. 一次操作先把**所有**目标文件的「旧内容 + 新内容 + 操作类型（写/移动/删除）」写入 journal
   （原子写、fsync），状态 `prepared`；
2. 逐个应用，全部成功后把 journal 状态改为 `applied`，再删 journal；
3. 过程中任何异常：按 journal 把已应用的文件恢复为旧内容、移回的移动，删 journal，退出非 0；
4. 任何脚本启动时先 `recover()`：`prepared` → 回滚；`applied` → 只删 journal。

覆盖 FR-011（台账/索引原子）与 FR-021（台账、索引、日志、页面不得半状态）。

**Rationale**：页面、台账、索引、日志在四个不同路径，文件系统没有跨文件原子重命名。
两阶段日志是标准解法；`create-source-page.sh` 只处理两个文件，本 feature 需要通用化。
journal 只在操作瞬间存在，正常运行时不存在，不污染用户目录。

**Alternatives considered**：
- 先写页面再写台账 / 先写台账再写页面：两种顺序都直接违反 FR-021 的两种半状态。
- 把台账改成 SQLite：项目根多一个数据库，破坏「Markdown/TSV 可读、可 git 管」的定位，
  且每个项目一份 SQLite 与平台每用户 SQLite 混淆。
- 只靠「下次 lint 修」：FR-021 要求失败时不得出现半状态，不能把一致性推给事后检查。

---

## D7. FR-001「只允许私有项目」：脚本 fail-closed + AI 前置确认；平台侧无沙箱可见标记（如实登记缺口）

**Decision**：

1. `init_kb.py` **必须**显式收到 `--project-type private`；缺省、`shared`、`unknown` 一律
   退出 1、零写入、报 `not_private_project`。
2. `SKILL.md` 写死：建库前先确认项目类型；用户在共享项目里提出建库时，直接拒绝并说明
   v1 只支持私有项目；不确定时先问用户，**不得默认按私有处理**。
3. 在 plan 的风险表与 quickstart 中如实登记：**脚本无法从沙箱内确定性读取项目类型**。

**证据（为什么脚本做不到）**：
- 项目类型写在每用户 SQLite 的 `project_ext.type` 与 PG `auth.project_meta.type`
  （`packages/opencode/src/server/openhive/project.ts:537-560`）；
- 共享项目只额外建 `/shared/<projectId>.git` bare 仓库（`project.ts:512-523`），
  **项目目录本身没有 remote、没有标记文件**（`project.ts:53` 明确「本模块建的目录没有 remote」）；
- 会话系统提示只给工作目录、workspace 根、是否 git、平台、日期
  （`packages/opencode/src/session/system.ts`），**不含项目类型**；
- shell 工具只给 `cwd` 与进程环境（`packages/opencode/src/tool/shell.ts:612-614`），没有项目类型环境变量。

**Rationale**：FR-045 禁止改平台源码，所以不能在项目目录写标记或注入环境变量。
在「零内核改动」前提下的最强可行解是：脚本 fail-closed（不传 `private` 绝不初始化）+
AI 在自然语言层拒绝。这能保证「误建」不会静默发生，但不能保证「用户/模型故意谎报」时技术拦截。
该残余缺口必须在交付说明中写明，不得声称 100% 技术强制（TDD-009 口径）。

**Alternatives considered**：
- 改平台在项目目录写 `.openhive-project.json`：一行核心改动，但违反 FR-045，且引入与上游合并的
  新文件约定；列入后续平台需求，不在本 feature。
- 读 `~/.local/share/opencode` 的 SQLite 反查项目类型：内核数据库路径、多用户路由与表结构都是
  内部实现，技能脚本依赖它等于把未公开契约写死；跨机器/容器也不成立。
- 让 AI 调 HTTP 查项目详情：右栏 AI 没有服务端端口与身份 cookie，拿不到。

---

## D8. AI 合同用项目根 `AGENTS.md`，不用 SessionStart hook / 独立 MCP

**Decision**：`init_kb.py` 生成项目根 `AGENTS.md`，写清：必读顺序
（`purpose.md` → `index.md` → `台账.tsv` → 相关页/原文）、三空间写权限、引用格式、
查询流程、工作流路由、上下文上限、禁止外网。内核 `Instruction.systemPaths()` 会
`findUp("AGENTS.md")` 并加载第一份命中（`instruction.ts:110-140`）。

**Rationale**：这是 opencode 原生能力，零改动；llm-wiki 的 SessionStart hook 需要平台适配，
生产镜像没有 hook 安装器，且 spec 已把 hook 列入 v1 不做。

**Alternatives considered**：
- 新建 MCP server 暴露 `kb_*` 工具：要写 TS、加进程、加鉴权面；而本项目只需要文件操作，
  原生 `read/write/grep/shell` 已足够。
- 把合同塞进 `SKILL.md`：SKILL.md 只在技能被显式加载时进入上下文；`AGENTS.md` 是项目常驻合同，
  更适合「每次会话都生效」的规则。

---

## D9. 发布、启用、探针、回滚全部复用既有资产通道

**Decision**：

- **发布**：在真实栈里建一个私有「技能发布」项目，把 `skills/personal-work-kb/` 复制到该项目
  `skills/personal-work-kb/`（`sourceDirectory` 必须是调用者沙箱内相对路径，
  `governance.ts:50-58`）；右栏调 `create_skill_draft`（name/description/category/
  visibility=global/sourceDirectory）→ `submit_skill_for_review` → 业务审核 →
  `publish_skill`（visibility=global）。
- **启用**：目标私有项目调 `POST /openhive/project/assets/enable`，或 UI 能力面板启用；
  资产服务建 junction 并 `Skill.reload()`（`project-assets.ts` 的 `启用内核`）。
- **探针**：启用后说「建个人业务知识库」，检查项目根出现 `.kb-schema.md` 且其中
  `generator_version` 等于当前包版本（`scripts/lib/constants.py` 的 `SKILL_VERSION`），
  证明执行的是当前发布目录而非冻结副本。
- **回滚**：发布内容以 git tag `kb-skill-v<version>` 为准。新版本有问题时：
  `start_iteration`（写变更说明）→ 用上一 tag 的内容替换工作副本 → `submit_iteration`
  → `publish_iteration`。平台不保留旧发布目录，**回滚 = 用旧内容发新版本**；
  项目内已有知识库文件不受影响。

**Rationale**：`createDraftAsset` 会复制源目录并链入当前项目（`service.ts:259-266`），
`linkSkill` 用 junction（`project-skill-link.ts:101-118`），`enableAsset` 有 20 个上限
（`enablement.ts:34`），这些都已跑通并有测试；本 feature 不新增一条发布链路。
回滚口径必须如实：平台没有「版本号 -1」的一键回滚。

**Alternatives considered**：
- 直接改 `/assets/publish/<id>`：绕过状态机、审计与通知，违反宪法 IV。
- 每个项目手工复制：无法升级与回滚，且会形成冻结副本（真栈已出现过该问题）。
- 依赖平台「保留每个历史发布目录」：`storage.ts` 的 `publishDirectory` 只有当前版本，
  没有历史目录；不假设不存在的机制。

---

## D10. 测试：Python `unittest` + CLI 子进程 + 真栈手工探针；单元/集成不调模型

**Decision**：

- **单元**：`scripts/lib/*` 的纯函数（路径守卫、TSV 解析、哈希、docx/xlsx 抽取、链接解析、
  journal 回滚、索引计数）。
- **集成**：用 `subprocess` 调脚本 CLI，跑完整工作流（建库→登记→编译→查询→归档→删除→
  体检→汇编→结晶）；LLM 步骤用**固定的分析 JSON / 页面正文夹具**，不调模型。
- **真栈探针**：真实栈 + 真实项目 + 真实模型，**手工**执行 quickstart §10 的 P1–P10；
  不新增 `packages/**` 测试文件（FR-045 只允许新增 skill 资产与文档）。记录「通过 / 未跑 + 原因」，
  断言的仍是不变量（有无出处、是否说「库内没有」、探针版本、回滚后内容）。
- **可追溯**：`test_traceability.py` 扫描全部测试源码，断言 `FR-001`～`FR-046` 每个编号
  至少出现一次；提取不到即失败。用例方法名用 `test_fr_001_...`，docstring 与
  `subTest` 消息写精确 `FR-001` 记号（Python 标识符不能含 `-`，用文档记号补足）。

**Rationale**：TDD-006/TDD-008 要求确定性、不联网、不调模型；`unittest` 是 Python 标准库，
与 case-staff 一致。CLI 子进程测试能钉住退出码与 JSON 契约，避免「函数绿、命令红」。

**Alternatives considered**：
- pytest：生产镜像没有 pytest，技能包也不应依赖第三方测试框架。
- 只测函数不测 CLI：退出码/JSON 是 AI 的实际接口，必须钉住。
- 把 AI 回答断言成固定文案：违反 TDD-007，模型换一句话就假红。

---

## D11. 包体积与归属：目标 ~62 文件 / < 400KB

**Decision**：包内只放：`SKILL.md`、`LICENSE`、`NOTICE.md`、`references/` 10 份、
`assets/` 16 份（13 份配置/页面模板 + 工作区 3 份文体模板）、`scripts/` 11 个脚本、
`scripts/lib/` 9 个模块、`scripts/tests/` 13 份。
预计 62 文件、350–450KB，满足 FR-043 的 < 2MB / < 80 文件。`NOTICE.md` 写明
上游仓库 `sdyckjq-lab/llm-wiki-skill`、commit `87ef029732a3175e65e9e6d77403e44892f9c045`、
版本 3.7.0、MIT；`LICENSE` 放 MIT 全文。

**Rationale**：FR-043 是硬限；llm-wiki 快照 1070 文件 / 32MB 不可发布。`test_package.py`
用 `os.walk` 计数与字节数，超限即红。

**Alternatives considered**：把 references 合并成一份大文件——可读性差、按需加载失效；
把 tests 移出包——无法在发布前自证。

---

## D12. v1 明确不做（与 spec Out of Scope 对齐）

- 外网采集、X/公众号/知乎/YouTube、CDP、adapter、workbench、graph、独立 `status`；
- 共享知识库、跨项目知识库、平台级向量检索；
- `.doc`/`.xls` 深度解析（提示另存为新格式）；
- PDF 全文抽取与索引（只按需 `read`）；
- 可点引用承诺（先用「标题 + 路径 + 文号/日期」纯文本）；
- 跨表求和/同比（P1，必要时独立脚本并注明口径）。

**Rationale**：这些在 spec Out of Scope 已冻结；任何一项都会把包体积、运行时依赖或平台改动
拉出本 feature 的边界。

---

## 设计复杂度备忘（不是宪法违反）

| 复杂度 | 为什么需要 | 更简单的方案为什么不行 |
|---|---|---|
| 两阶段 journal | FR-011/FR-021 要求多文件无半状态 | 单文件 `os.replace` 只能原子一个路径；顺序写入必然出现两种半状态之一 |
| 台账追加两列时间 | FR-010 要「最近登记/编译」，14 字段无时间 | 放缓存会被重建丢失；放文件名不可靠 |
| 技能内移植 fsops/blocks | 发布包是单目录，跨技能 import 会断 | 共享目录打包不受资产服务支持 |
| `--project-type private` 显式参数 | 沙箱内无项目类型信号（见 D7） | 平台标记需改源码，违反 FR-045 |

---

## 结论

1. **零平台源码改动**可以满足 spec 的 46 条 FR；唯一无法做到技术强制的是 FR-001 的
   「共享项目识别」，用「脚本 fail-closed + AI 确认」兜住，并如实登记缺口。
2. 需要新写的代码只在技能包内，且大部分是**移植/裁剪**：case-staff 的 fsops/blocks/
   init 骨架，llm-wiki 的模板与校验规则，case-text/case-sheet 的抽取算法。
3. 真正新增的设计只有三处：两阶段 journal、台账时间列、`catalog_query` 的确定性检索层；
   三处都在 plan 的复杂度备忘里给了「为什么不能更简单」。
