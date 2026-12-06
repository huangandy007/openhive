# Implementation Plan: 个人业务知识库 Skill

**Branch**: `024-personal-work-kb`（setup-plan 回退标识＝特征目录名；当前 git 分支 `multi-tenant`，未创建 024 专属分支） | **Date**: 2026-12-06 | **Spec**: [spec.md](./spec.md)

**Input**: `docs/superpowers/specs/024-personal-work-kb/spec.md`
（唯一需求来源：`docs/superpowers/specs/2026-12-06-个人业务知识库-skill-design.md`）

## Summary

交付一个**纯技能包** `skills/personal-work-kb/`：`SKILL.md` 路由 + `references/` 10 份 +
`assets/` 16 份（13 份配置/页面模板 + 工作区 3 份文体模板）+ `scripts/` 11 个 Python 标准库脚本 + `scripts/lib/` 9 个模块 +
`scripts/tests/` 13 份用例。让民警在一个**私有项目**里用自然语言完成：
建库（三空间 + 台账 + 索引 + 两份说明）→ 批量登记（docx/xlsx/html/md/txt/pdf 元数据）→
按需编译摘要卡 → 带出处的查询与写作参考 → 归档/软删除 → 汇编/体检/对话结晶。

**平台侧零源码改动**。全部接既有能力：
项目根 `AGENTS.md` 自动加载（`packages/opencode/src/session/instruction.ts:110-140`）、
skill 资产生命周期（`packages/asset-service/src/governance.ts:76-160`）、
项目启用/链接/缓存刷新（`packages/opencode/src/server/openhive/project-assets.ts:114`、
`packages/asset-service/src/project-skill-link.ts:29-131`）、
原生 `read/write/edit/grep/shell`、内核 PDF 附件阅读通道（`packages/opencode/src/tool/read.ts:306-308`）。

**技能内部复用**：
- `skills/case-staff/` 的 `fsops.py`、`blocks.py`、`init_case.py` 骨架、`test_package.py` 形态
  → 移植/裁剪（发布包是单目录，跨技能 import 会断，见 research D2）；
- `skills/llm-wiki/` 的 9 份页面模板与 `validate-step1.sh` / `create-source-page.sh` /
  `delete-helper.sh` / `lint-runner.sh` / `cache.sh` 逻辑 → 适配为 Python（见 research D3）；
- `case-text.ts` / `case-sheet.ts` 的 docx/xlsx 抽取算法与上限 → 移植（见 research D4）。

**明确不做**：改 `packages/opencode`、`asset-service`、`app` 源码；新 HTTP 路由；新数据库表；
新 MCP server；外网采集；graph；共享知识库；PDF 全文索引；`.doc/.xls` 深度解析。

## Technical Context

**Language/Version**: Python 3（标准库，兼容 3.8+；生产镜像实际为 alpine `python3`，Windows 开发机 Git Bash / PowerShell 均需可跑）。**TypeScript 零改动**。

**Primary Dependencies**: 技能侧**零第三方依赖**（`zipfile` / `xml.etree.ElementTree` / `html.parser` / `hashlib` / `csv` / `json` / `argparse` / `unittest`）；平台侧不新增 npm 包。

**Storage**: 项目根文件系统——`台账.tsv`（唯一事实源）、`.kb-cache.json`（可重建加速层）、`.kb-text/<sha>.txt`（派生正文）、`wiki/**/*.md`、`.kb-journal.json`（两阶段日志，正常时不存在）。**无数据库、无迁移**。

**Testing**:
- Python `unittest`（`skills/personal-work-kb/scripts/tests/`），从技能根跑
  `python -m unittest discover -s scripts/tests -v`；
- CLI 子进程测试钉住参数、JSON、退出码；
- `test_traceability.py` 钉住 FR-001～FR-046 每条至少出现一次；
- 真栈探针：按 quickstart §10 的 P1–P10 在 UI/右栏手工执行（不新增 `packages/**` 文件，FR-045）。

**Target Platform**: 生产 = alpine 容器（`packages/opencode/Dockerfile` 已有 `python3` + `ripgrep`，**无 node/jq/perl**）；开发 = Windows 10（Git Bash）。

**Project Type**: Bun monorepo 中的「仓库根技能资产目录」，不参与 `packages/*` 构建。

**Performance Goals**:
- 初始化（20 目录 / 25 文件）单次 < 3 s；
- 20 份混合格式登记 < 60 s（不含人工）；
- 1000 行台账 `rebuild_index.py` < 1 s；
- 查询台账过滤 + 正文命中扫描 < 2 s（1000 份以内，单次最多返回 5 份）。

**Constraints**:
- 不联网、不调外部 API；单元/集成不调真实模型（TDD-008）；
- 所有写入限制在项目根内，`realpath` 后校验；临时文件 + 原子替换；
- 单文件 20MB、解压 50MB、正文 2,000,000 字符、xlsx 单表 20,000,000 格 / 全簿 40,000,000 格；
- 发布包 < 2MB、< 80 文件；
- `skills/llm-wiki/` 快照一个字节不改。

**Scale/Scope**: 一个私有项目 = 一个知识库；单库 1000+ 文档仍可用（不承诺亚秒）；一次查询读 3–5 份来源；技能包约 62 文件 / 400KB。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| # | 宪法条款 | 本特性结论 | 证据 |
|---|---|---|---|
| I | 最小化上游合并冲突（NON-NEGOTIABLE） | **PASS** | 只新增 `skills/personal-work-kb/`；上游没有该目录；`packages/*` 源码零改动 |
| II | 品牌化走配置 | **PASS** | 不涉及品牌名/环境值；「个人业务知识库」是资产元数据，不是内核品牌 |
| III | 物理隔离优先 | **PASS** | 技能只读写当前项目目录；路径先 `realpath` 再判根内；不接触其他用户沙箱或数据库 |
| IV | 权限下沉到执行层 | **PASS** | 资产可见性、项目启用、发布审核由既有服务端强制；技能不绕过、不保存凭据；健康检查不修权限 |
| V | 侵入是「加」不是「改」 | **PASS** | 全部是新增目录/文件；不重构任何既有模块 |
| 三 | 架构约束（依赖方向 / 两条轴） | **PASS** | 技能不 import 前后端源码；不绑定数据轴；知识库是工作空间轴内的项目文件 |
| 五 | 质量门禁 | **设计阶段通过；执行门禁待跑，见 RELEASE.md §6** | Python 套件已全绿；根 `bun run lint` / `bun run typecheck` 当前实跑失败（既有平台基线），受影响包 `bun test` 与真栈手工探针未跑 |
| 六 | 治理（plan 必含 Constitution Compliance） | **PASS** | 本文件末尾有独立自查段 |
| 八 | 前端设计系统 | **不适用** | 无前端改动、无新视觉 |
| 九 | TDD 纪律 | **PASS（强制）** | 每条 FR 先红后绿；变异验证；未跑写「未跑」 |

**Gate 结论**：无违反项，无 Complexity Tracking 条目；设计层复杂度记在 [research.md](./research.md) 的「设计复杂度备忘」。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/024-personal-work-kb/
├── spec.md                  # 需求（已完成）
├── plan.md                  # 本文件
├── research.md              # Phase 0：复用矩阵与决策
├── data-model.md            # Phase 1：台账、配置、页面、缓存、journal
├── contracts/
│   ├── skill-cli.md         # 11 个脚本的 CLI/JSON/退出码
│   ├── ledger-and-files.md  # 台账 TSV、.kb-schema.md、页面 frontmatter、说明文件
│   └── asset-release.md     # 草稿/提交/发布/启用/探针/回滚
├── quickstart.md            # 可运行验证
├── checklists/
│   └── requirements.md      # 规格质量清单
└── tasks.md                 # Phase 2 产出（本命令不生成）
```

### Source Code (repository root)

```text
skills/
├── llm-wiki/                            # 【只读】上游快照，一个字节不改（FR-044）
├── llm-wiki-VENDORED.md                 # 【只读】快照说明
├── case-staff/                          # 【只读】复用来源
└── personal-work-kb/                    # 【新增】唯一交付物
    ├── SKILL.md                         # frontmatter 仅 name/description；入口路由
    ├── LICENSE                          # MIT 全文
    ├── NOTICE.md                        # 上游仓库 / commit / 版本 / 改动说明
    ├── references/                      # 10 份按需加载
    │   ├── 建库.md
    │   ├── 存资料.md
    │   ├── 整理.md
    │   ├── 查询与写作.md
    │   ├── 归档与删除.md
    │   ├── 汇编与结晶.md
    │   ├── 体检.md
    │   ├── 目录与台账.md
    │   ├── 安全与边界.md
    │   └── 发布与回滚.md
    ├── assets/
    │   ├── AGENTS.template.md
    │   ├── 使用说明.template.md
    │   ├── purpose.template.md
    │   ├── schema.template.md
    │   ├── index.template.md
    │   ├── log.template.md
    │   ├── ledger.template.tsv          # 仅表头
    │   ├── source-page.template.md
    │   ├── topic-page.template.md
    │   ├── entity-page.template.md
    │   ├── synthesis-page.template.md
    │   ├── query-page.template.md
    │   ├── session-page.template.md
    │   └── 工作区-模板/                  # 文章/方案/简报 3 份
    ├── scripts/
    │   ├── init_kb.py                   # 建库、幂等、预检、能力探测
    │   ├── extract_text.py              # docx/xlsx/html/md/txt/pdf 元数据
    │   ├── register_docs.py             # 批量登记、去重、断点续跑
    │   ├── catalog_query.py             # 台账过滤 + 正文命中 + 别名展开
    │   ├── validate_step1.py            # 分析 JSON 校验（confidence/evidence）
    │   ├── create_page.py               # 摘要/主题/实体/汇编/查询/结晶 + 多文件提交
    │   ├── rebuild_index.py             # 从台账重建 index.md
    │   ├── archive_doc.py               # 工作区 → raw（移动）
    │   ├── delete_doc.py                # 软删除 / 彻底删除 / 引用扫描
    │   ├── lint_kb.py                   # 机械体检（只读）
    │   ├── cache.py                     # .kb-cache.json 查询/重建
    │   ├── lib/
    │   │   ├── __init__.py
    │   │   ├── constants.py             # 版本、列名、状态、目录、上限（单一出处）
    │   │   ├── fsops.py                 # 移植 case-staff：realpath_within / atomic_write
    │   │   ├── blocks.py                # 移植 case-staff：托管块
    │   │   ├── tsv.py                   # 台账读写、转义、表头校验
    │   │   ├── index.py                 # index.md 生成
    │   │   ├── textcache.py             # .kb-cache.json 与 .kb-text
    │   │   ├── text_extract.py          # docx/xlsx/html/md/txt/pdf 元数据
    │   │   ├── links.py                 # [[wikilink]] / 相对链接解析与扫描
    │   │   └── journal.py               # 两阶段提交与恢复
    │   └── tests/
    │       ├── __init__.py
    │       ├── fixtures.py              # 合成 docx/xlsx/html/pdf/损坏/重复
    │       ├── test_package.py
    │       ├── test_traceability.py
    │       ├── test_init_kb.py
    │       ├── test_extract_text.py
    │       ├── test_register_docs.py
    │       ├── test_compile.py
    │       ├── test_journal.py
    │       ├── test_query.py
    │       ├── test_archive_delete.py
    │       ├── test_lint.py
    │       ├── test_synthesis_crystallize.py
    │       └── test_safety.py
    └── （预计 62 文件 / 350–450KB；上限 80 文件 / 2MB）
```

**Structure Decision**：技能是「项目产物型资产」，源码放仓库根 `skills/`（与 `case-staff` 同约定），
不进入任何 `packages/*` 构建；交付走既有资产管道。零平台源码改动是 FR-045 与宪法 I/V 的共同要求。

## Phase 0 · Research

见 [research.md](./research.md)。结论摘要：

- **D1**：新增 `skills/personal-work-kb/`，走既有资产管道，零平台改动；
- **D2/Q2**：case-staff 的 `fsops`/`blocks`/init 骨架**移植**，不跨技能 import；
- **D3**：llm-wiki 的 9 份模板与 5 个脚本逻辑**适配为 Python**，快照不动；
- **D4**：docx/xlsx 抽取**移植** `case-text.ts`/`case-sheet.ts` 的算法与上限；
- **D5**：台账 14 字段 + 追加 `登记时间`/`更新时间`；`.kb-cache.json` 可重建，去重不依赖缓存；
- **D6**：两阶段 journal 保证页面/台账/索引/日志无半状态；
- **D7**：FR-001 脚本只能 fail-closed（`--project-type private`），共享项目识别依赖 AI 前置确认；
  平台沙箱内无项目类型标记，残余缺口如实登记；
- **D8**：AI 合同用项目根 `AGENTS.md` 自动加载，不做 hook / 新 MCP；
- **D9**：发布/启用/探针/回滚全部复用既有生命周期；回滚 = 用旧 tag 内容发新版本；
- **D10**：`unittest` + CLI 子进程 + 真栈手工探针；单元/集成不调模型；
- **D11**：包约 62 文件 / 400KB；
- **D12**：v1 不做项与 spec Out of Scope 对齐。

## Phase 1 · Design

- [data-model.md](./data-model.md)：初始化产物精确集合、`.kb-schema.md` 字段、台账 16 列与枚举、
  状态转移、缓存与正文命名、页面 frontmatter、index 计数、journal 记录、校验规则。
- [contracts/skill-cli.md](./contracts/skill-cli.md)：11 个脚本的参数、JSON、退出码、错误码、
  无网络/标准库/路径约束。
- [contracts/ledger-and-files.md](./contracts/ledger-and-files.md)：台账 TSV、配置、页面、
  `AGENTS.md`/`使用说明.md` 必备小节与术语禁用清单。
- [contracts/asset-release.md](./contracts/asset-release.md)：资产元数据、`create_skill_draft`
  入参、状态机动作、启用接口、探针判据、回滚步骤。
- [quickstart.md](./quickstart.md)：本地建库→登记→编译→查询→归档→删除→体检→汇编→结晶，
  以及真栈发布/启用/探针/回滚的可运行步骤。

### Post-Design Constitution Re-check

| 条款 | 设计后结论 | 说明 |
|---|---|---|
| I 最小化冲突 | **PASS** | 设计产物只新增 `skills/personal-work-kb/`；`packages/*` 零改动 |
| III 物理隔离 | **PASS** | 每个脚本入口先 `realpath_within(root, ...)`；测试覆盖 `..`、绝对路径、junction 逃逸 |
| IV 权限下沉 | **PASS** | 发布/启用/可见性仍由资产服务强制；技能不新增鉴权分支，只做项目内文件 |
| V 加不改 | **PASS** | 不新建平台模块；11 个脚本全在新目录 |
| 五 质量门禁 | **设计阶段通过；执行门禁待跑，见 RELEASE.md §6** | Python 套件全绿；根 `lint`/`typecheck` 实跑失败（既有平台基线），受影响包测试 + 真栈手工探针未跑 |
| 九 TDD | **PASS** | 每个任务先红；`test_traceability.py` 防漏；变异记录进提交信息 |

## 实现顺序（TDD）

每个任务统一走：**先写会红的用例 → 记录失败输出 → 最小实现 → 变异验证 → 门禁 → 提交并等 next**
（宪法 IX；项目 CLAUDE.md 六步轨道）。顺序按依赖排列，每个任务都能独立跑通自己的用例。

### T001 · 包骨架与护栏

- 建 `SKILL.md`（frontmatter 仅 `name: 个人业务知识库` / `description`）、`LICENSE`、`NOTICE.md`；
- `lib/constants.py`（`SKILL_VERSION`、列名、状态、目录、上限）；
- `lib/fsops.py`、`lib/blocks.py` 移植；
- `test_package.py`：文件数 < 80、体积 < 2MB、frontmatter 精确两键、references 精确集合、
  无 `deps/workbench/adapters/platforms`、LICENSE/NOTICE 含必填信息、禁止网络 import；
- `test_traceability.py`：扫描测试源码，FR-001～FR-046 每条至少出现一次；
- **红**：包缺文件 / 超限 / 缺 FR 记号。
- **门禁**：`python -m unittest scripts.tests.test_package scripts.tests.test_traceability -v`。

### T002 · 建库（US1 / FR-001～006、036～037、040～041）

- `init_kb.py`：`--root`、`--project-type private`（必填）、`--dry-run`；
- 预检：根存在可写；已有 `.kb-schema.md` / `台账.tsv` / 知识库版 `AGENTS.md` → `exists` 零写入；
  非知识库 `AGENTS.md` → `agents_conflict` 零写入；`--project-type` 非 `private` → `not_private_project`；
- 计划/应用：建 data-model §1 的目录与文件，模板从 `assets/` 读，原子写；
- 能力矩阵：`zipfile`/`xml`/`html.parser` 探测后写入 `.kb-schema.md` 的 `capabilities`
  （标准库正常时四项全 true；缺模块置 false 并 warning，不静默）；
- `assets/AGENTS.template.md`：必备 10 节（contracts/ledger-and-files.md §2.2）；
  `assets/使用说明.template.md`：10 项、零术语；
- 测试：`test_init_kb.py` 覆盖 FR-001～006、036、037、040、041；`test_safety.py` 覆盖路径逃逸；
- **红**：空项目无 `.kb-schema.md`；重复执行产生第二份文件；共享类型仍建库；冲突 AGENTS.md 被覆盖。

### T003 · 正文抽取（FR-012、015、016）

- `extract_text.py` + `lib/text_extract.py`：
  docx（zip + `word/document.xml` + 表格 TSV）、xlsx（workbook/sharedStrings/worksheets）、
  html（`html.parser`）、md/txt（UTF-8→GBK 回退）、pdf（仅元数据）；
- 上限与截断写进返回值；损坏/加密/超大 → `ok=false` + contracts/skill-cli.md §2 的错误码；
- 测试：`test_extract_text.py` 用 `fixtures.py` 合成 docx/xlsx/html/pdf/损坏包；
- **红**：docx 抽不出段落；xlsx 缺表名/表头/行数；pdf 被声称有正文。

### T004 · 批量登记与索引（FR-007～017）

- `register_docs.py`：`--paths`（1+ 文件）或 `--dir`（可 `--recursive`）二选一，不设默认扫描根；
  逐文件抽取、SHA256、元数据规则（data-model §3.3）、台账追加/更新、`.kb-text/<sha>.txt`、
  缓存、`log.md`；单文件失败隔离；断点续跑；`--dry-run`；
- `lib/tsv.py`：表头校验、字段转义、按表头读列；
- `lib/index.py` + `rebuild_index.py`：从台账生成 `index.md`；
- `cache.py rebuild`：删缓存后从台账路径重算哈希；
- 测试：`test_register_docs.py` 覆盖 20 份混合夹具、重复内容不同文件名、损坏 docx、
  中断后重跑、缓存删除后重跑去重、PDF 元数据、xlsx 表摘要、密级提醒；
- **红**：重复内容产生第二行；坏文件中断整批；删除缓存后重复入库。

### T005 · 查询检索层（FR-022～026 的可测部分）

- `catalog_query.py`：按类型/年度/警种/关键词过滤台账；`.kb-schema.md` 别名表展开；
  在 `.kb-text/` 与 `wiki/` 做确定性扫描（每关键词最多 3 段、总段 ≤ 15）；默认返回 5 条，
  `--limit` 上限 5；每条含 `title/source_path/doc_no/date/excerpt/digest_page/matched_in`；
- 写作模式 `--mode reference`（必须给 `--type`）：返回 3–5 篇同类型旧文及路径，不足 3 篇给 `hint`；
- 测试：`test_query.py` 覆盖有命中/无命中/别名/写作参考/未编译文档；
- **红**：返回 6 条；别名不展开；无命中时不返回空集语义。

### T006 · 编译与多文件提交（US3 / FR-018～021）

- `validate_step1.py`：`claims/topics/entities/connections/contradictions/new_vs_existing`
  类型检查；`confidence` 四值；`EXTRACTED/INFERRED` 缺 `evidence` ⇒ `evidence_missing` 拒绝
  （AI 必须先降级为 `UNVERIFIED` 并写进「待核实」再重跑，FR-019）；
- `lib/journal.py`：`prepare/apply/recover`，支持写、移动、删除；测试注入异常与模拟崩溃；
- `create_page.py --kind source`：读 `--input` 分析 JSON（含六个必需小节），写摘要页、合并 topic/entity 托管块、
  更新台账 `已编译/摘要页/更新时间`、重建索引、追加 `log.md`，全部走 journal；
- 测试：`test_compile.py` 覆盖摘要页字段、缺 confidence 降级、台账/索引/页面三方一致、
  在第 1/2/3 个写入点注入失败后无半状态；journal `prepared` 回滚与 `applied` 保留
  归 `test_journal.py` 覆盖；
- **红**：页面写了台账没写；台账写了页面不存在；缺 evidence 仍标 `EXTRACTED`。

### T007 · 归档与删除（US5 / FR-027～030）

- `archive_doc.py`：`--path`（工作区内且已登记）、`--category`、`--year`、`--dry-run`；
  未登记 ⇒ `doc_not_found`（不自动登记，避免第二条入库路径）；
  移动 + 台账 `存放位置/状态/原文路径` + 索引 + 日志，走 journal；
- `delete_doc.py`：`--path`、`--purge`、`--yes`、`--cascade-confirm`；
  扫描摘要页/主题/实体/汇编/查询页引用并改写为「来源已删除」；软删除移到 `raw/_回收站/<日期>/`；
  引用 > 5 页或唯一来源 ⇒ 必须 `--cascade-confirm`；`--purge` 同样清理引用与缓存；
- 测试：`test_archive_delete.py` 覆盖归档无残留、软删除可找回、无悬挂引用、二次确认、彻底删除清理正文/缓存；
- **红**：归档后工作区仍有文件；软删除未标 `已删除`；未确认就彻底删除。

### T008 · 体检（US7 / FR-033～034）

- `lint_kb.py`：只读；检查台账 vs 文件系统、摘要页 vs 台账、断链、孤立页、索引计数、
  说明文件存在性、置信度分布、密级缺失、journal 残留；输出 JSON + 人类可读摘要；
- 测试：`test_lint.py` 人为制造断链/孤立页/台账路径不存在，断言 3 类全检出、
  执行前后所有文件哈希不变；
- **红**：漏检一类；体检自动改文件。

### T009 · 汇编与结晶（US6/US8 / FR-031～032、035）

- `create_page.py --kind synthesis`：`--input` 含 `format report|compare|timeline|annual|writing-reference`、
  `sources[]`、`confirm_sources: true`；未确认来源集 ⇒ `sources_not_confirmed` 退出 1、零写入；
  校验每个来源在台账中存在；页面 frontmatter `derived: true` + `sources`；
- `create_page.py --kind session`：`--input` 含 `sources[]`（用户明确提供的项目内文件）+
  `confirm_summary: true`；无来源文件则拒绝；默认 `confidence: INFERRED`；
- 测试：`test_synthesis_crystallize.py` 覆盖五种格式、来源集确认、无来源拒绝、页面字段；
- **红**：未确认就生成；来源不存在仍写入；结晶无来源仍生成。

### T010 · 说明文件与文案护栏（FR-036、037）

- 完成 `AGENTS.template.md` 与 `使用说明.template.md` 全文；
- `test_templates.py` 断言 `AGENTS.md` 十个二级标题精确存在；`使用说明.md` 十项小节存在，
  且不含 contracts/ledger-and-files.md §3.2 的禁用词（含 `ingest`/`frontmatter`/`SHA256`/`脚本`/`路径`）；
- **红**：缺小节或出现禁用术语。

### T011 · 发布材料与包门禁（FR-042～045）

- 补齐 `NOTICE.md`、`references/发布与回滚.md`、`contracts/asset-release.md` 对齐；
- **生成** `docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256`：对
  `skills/llm-wiki/**` 全部文件按相对路径排序输出 `<sha256>  <path>`（本文件不纳入自身清单）；
- `test_package.py` 增加：`skills/llm-wiki/` 未改动（用上述清单逐条校验；清单缺失则
  `skipTest` 并打印原因）、包内无 `requests/urllib/socket/http.client` import、
  scripts 不调用 `jq/perl/node`；
- 跑仓库门禁：`bun run lint`、`bun run typecheck`、`packages/opencode` 与
  `packages/asset-service` 的 `bun test`（证明零回归）；
- **红**：包超 80 文件 / 2MB；出现网络 import；快照被改。

### T012 · 真栈发布、启用、探针、回滚（US9 / FR-042、SC-009、SC-010）

- **不新增 `packages/**` 文件**（FR-045：只新增 skill 资产与文档）；探针按 quickstart §10 的
  P1–P10 在真栈 UI/右栏手工执行，结果写进 `RELEASE.md`（未跑即写未跑）；
- 步骤：建私有「技能发布」项目 → 复制包 → `create_skill_draft`（category=`internal-affairs`，
  visibility=`global`）→ `submit_skill_for_review` → 业务审核 → `publish_skill` →
  另一个私有项目启用 → 说「建个人业务知识库」→ 校验 `.kb-schema.md` 的 `generator_version`；
- 回滚：`start_iteration` → 用上一 tag 内容替换 → `submit_iteration` → `publish_iteration`
  → 再跑探针，断言**版本继续 +1（平台没有版本回退）**、包内容与旧 tag 逐字节一致、
  项目内已有知识库文件哈希不变；
- **未跑即未覆盖**：本任务依赖真实栈、真实模型与管理员账号；若本次只写计划不执行，
  交付说明必须写「未跑」。

## FR → 测试映射（审计用）

> 方法名用 `test_fr_NNN_*`；docstring 与 `subTest` 消息写精确 `FR-NNN`。
> `test_traceability.py` 会扫描全部测试源码，缺任一条即红。

| FR | 主用例文件 | 关键断言 |
|---|---|---|
| FR-001 | test_init_kb | 缺省/`shared`/`unknown` 均拒绝且零写入 |
| FR-002 | test_init_kb | 二次执行零改动、时间戳/哈希不变 |
| FR-003 | test_init_kb | 非知识库 AGENTS.md 不被覆盖/改名/删除 |
| FR-004 | test_init_kb | data-model §1 目录/文件精确集合 |
| FR-005 | test_safety | 越界写入被拒（工作区可写、raw 只追加、wiki 只 AI） |
| FR-006 | test_register_docs | 任意层级子目录可登记，路径为项目相对 |
| FR-007 | test_register_docs | 每次登记/归档/删除都更新台账 |
| FR-008 | test_register_docs | 14 个设计字段 + 2 个时间列，共 16 列且顺序固定 |
| FR-009 | test_register_docs | 不确定字段留空并标 `需复核`，无编造文号/日期 |
| FR-010 | test_register_docs | index 计数与台账一致，重建幂等 |
| FR-011 | test_compile | 注入失败后台账/索引无半行 |
| FR-012 | test_register_docs | docx/xlsx/html/md/txt/pdf 全覆盖；损坏/不支持标 `需人工处理` |
| FR-013 | test_register_docs | 同内容不同文件名只一行；哈希去重 |
| FR-014 | test_register_docs | 单文件失败不阻塞；成功/跳过/失败计数；断点续跑无重复 |
| FR-015 | test_register_docs | PDF 只记元数据，`正文路径` 空 |
| FR-016 | test_extract_text | xlsx 输出表名/表头/行数/前 N 行 |
| FR-017 | test_register_docs | 密级/敏感信息提醒存在且不阻断 |
| FR-018 | test_compile | 摘要卡含基本信息/核心观点/概念/关联/摘录/路径/置信度/证据 |
| FR-019 | test_compile | 缺证据的 `EXTRACTED/INFERRED` 被拒；降级为 `UNVERIFIED` 后通过并进「待核实」 |
| FR-020 | test_compile | 主题/实体页创建或合并，链接可解析 |
| FR-021 | test_compile / test_journal | 页面/台账/索引/日志三方一致（`test_compile.py`）；journal 两种恢复（`test_journal.py`） |
| FR-022 | test_query | 先台账过滤再全文；默认最多 5 份；`--limit>5` 拒绝 |
| FR-023 | test_query | 结果含 title/path/doc_no/date，供回答出处 |
| FR-024 | test_query | 无命中返回空集 + `库内没有` 语义标记 |
| FR-025 | test_query | `--mode reference` 返回 3–5 篇同类型旧文 |
| FR-026 | test_query | 未编译文档被命中时 `digest_page=null`，供 AI 先用正文回答再询问 |
| FR-027 | test_archive_delete | 移动后工作区无残留、raw 一份、台账路径正确 |
| FR-028 | test_archive_delete | 软删除到回收站、台账 `已删除`、无悬挂引用 |
| FR-029 | test_archive_delete | 彻底删除需二次确认，清理回收站/正文/缓存 |
| FR-030 | test_archive_delete | >5 页或唯一来源先列影响并二次确认 |
| FR-031 | test_synthesis_crystallize | 未确认来源集零写入；确认后页面列出来源集 |
| FR-032 | test_synthesis_crystallize | 五种格式均可生成 |
| FR-033 | test_lint | 3 类种子缺陷全检出，给出路径与数量 |
| FR-034 | test_lint | 体检前后文件哈希不变（不静默修复） |
| FR-035 | test_synthesis_crystallize | 无来源拒绝；默认 `INFERRED`；需确认摘要 |
| FR-036 | test_templates | AGENTS.md 十个必备小节 + 使用说明十条 |
| FR-037 | test_templates | 使用说明 10 项、零术语 |
| FR-038 | test_safety | `..`/绝对路径/junction 逃逸全部拒绝 |
| FR-039 | test_safety | 脚本 import 扫描无网络模块；无外部调用 |
| FR-040 | test_init_kb | 能力缺失时降级 md/txt 并写入 schema |
| FR-041 | test_compile | 注入中断无半写文件；临时文件被清理 |
| FR-042 | test_package | 包内包含发布材料与 SKILL.md |
| FR-043 | test_package | <2MB、<80 文件、LICENSE/NOTICE 齐全、无 v1 非目标目录 |
| FR-044 | test_package | `skills/llm-wiki/` 清单校验（存在时）；新代码只在 new dir |
| FR-045 | test_package | 包内无 `packages/` 路径写入；仓库 diff 只含新目录 |
| FR-046 | test_traceability | FR-001～046 每条至少一处测试记号 |

## Test strategy & gates

### 红 / 绿 / 变异

- 每个任务开始先写用例并运行，记录**命令 + 实际失败输出**；
- 实现到绿后，按 `LEARNINGS #003-03` 做变异：拆掉修复点，确认对应用例变红；
  记录「拆了哪一行 → 红了哪几条」；
- 变异验证失败（拆了仍绿）⇒ 用例是假绿，重写用例再实现。

### 本机可跑门禁

```bash
cd skills/personal-work-kb
PYTHONIOENCODING=utf-8 python -m unittest discover -s scripts/tests -v

cd D:/project/study/openhive/openhive
bun run lint
bun run typecheck
cd packages/opencode && bun test
cd ../asset-service && bun test
```

### 真栈探针（手工，未跑写「未跑」）

不新增 `packages/**` 测试文件（FR-045）。按 [quickstart.md](./quickstart.md) §10 启动真栈，
在 UI/右栏执行 P1–P10，逐项把「通过 / 未跑 + 原因」写进 `RELEASE.md`。

### 缺口表（必须如实写进交付说明）

| 项 | 本机能否验证 | 口径 |
|---|---|---|
| FR-001 共享项目识别 | 脚本层可；平台信号不可 | 脚本 fail-closed + AI 确认；不声称技术强制 |
| FR-021 硬崩溃恢复 | 可模拟 journal，不可模拟真断电 | 注入异常 + 手写 journal 两种用例 |
| FR-023/024 模型不编造 | 只能真栈手工探针 | 单元只钉检索数据与合同文件；探针未跑写未跑 |
| 1000+ 文档性能 | 可造合成数据，非真实文档分布 | 压测列为 P1，不在 v1 承诺 |
| Windows junction 逃逸 | 取决于权限，失败则 `skipTest` | 跳过必须打印原因，不写成通过 |
| SC-010 真栈连跑 3 次 | 需真实栈 + 管理员 + 模型 | 未跑写「未跑」 |

## Risks & mitigations

| 风险 | 影响 | 缓解 |
|---|---|---|
| FR-001 无法从沙箱读项目类型 | 共享项目可能被误建 | 脚本强制 `--project-type private`；SKILL.md 要求先确认；缺口表登记；后续平台需求：项目目录标记或环境变量 |
| journal 只在下一次脚本运行时恢复 | 硬崩溃后暂时半状态 | 命令内异常立即回滚；`lint_kb.py` 报 `JOURNAL_PENDING`；SKILL.md 首步调用恢复 |
| docx/xlsx 结构多样 | 抽取失败 | 失败隔离 + `需人工处理` + 原因入 `log.md`；不假装成功 |
| PDF 无全文 | 查询覆盖不全 | 台账与回答明确说明；按需 `read`；不做全文承诺 |
| 模型回答不守出处 | 公文不可用 | `AGENTS.md` 硬规则 + 检索层给结构化出处 + 真栈探针记录；不承诺逐字 |
| 1000+ 文档索引/查询变慢 | 体验下降 | 台账列过滤 + 文本扫描上限；P1 压测与增量索引 |
| 包体积/文件数超限 | 无法发布 | `test_package.py` 门禁；模板与测试保持精简 |
| `.kb-text` 进入 git | 仓库膨胀 | `.kb-text/.gitignore` 自忽略；`使用说明` 说明 |

## Deliverables

1. `skills/personal-work-kb/`（约 62 文件，< 2MB）；
2. 本文档目录下的 `research.md` / `data-model.md` / `contracts/` / `quickstart.md`；
3. 发布记录：assetId、版本、tag、探针输出、回滚演练记录（真栈执行后补）。

## Complexity Tracking

**无宪法违反项**，本表不填违反理由。设计层复杂度（两阶段 journal、台账追加时间列、
库移植）已在 [research.md](./research.md) 的「设计复杂度备忘」逐条给出「为什么不能更简单」。

## Constitution Compliance（逐条自查）

| 条款 | 自查结论 | 证据/落点 |
|---|---|---|
| I 最小化上游合并冲突 | 合规 | 只新增 `skills/personal-work-kb/`；`packages/*` 零改动；包内不引用 `packages/` 路径 |
| II 品牌化走配置 | 合规 | 无品牌名/环境值硬编码；资产名走元数据 |
| III 物理隔离优先 | 合规 | 所有写路径 `realpath` 后必须在项目根内；不跨沙箱、不读其他用户数据 |
| IV 权限下沉到执行层 | 合规 | 发布/启用/可见性由资产服务与项目启用接口强制；技能只操作当前项目文件 |
| V 侵入是「加」不是「改」 | 合规 | 11 个脚本、9 个库、16 份模板全部新增；不修改既有文件 |
| 三 架构约束 | 合规 | 技能不 import 前后端源码；不建第二套存储；不绑定数据轴 |
| 四 禁止模式 | 合规 | 不碰 `sql.ts`；不硬编码品牌；不用前端隐藏替代权限；不新增每用户 SQLite 业务表 |
| 五 质量门禁 | 待执行 | 计划：Python 套件 + 根 `lint`/`typecheck` + 受影响包 `bun test` + 真栈手工探针 |
| 六 治理 | 合规 | 本段即 plan 的 Constitution Compliance 自查 |
| 八 前端设计系统 | 不适用 | 零前端改动 |
| 九 TDD 纪律 | 合规（强制执行） | 红→绿→变异；FR-046 追溯用例；未跑写「未跑」 |
