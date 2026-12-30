# Implementation Plan: 知识冲突提示（专案内勤 + 个人业务知识库）

**Branch**: `026-knowledge-conflict` | **Date**: 2026-12-15 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/docs/superpowers/specs/026-knowledge-conflict/spec.md`

## Summary

在现有两个 skill（`skills/case-staff/`、`skills/personal-work-kb/`）上增加「知识冲突提示」：在生产文件落盘前的确认节点与入库确认节点，先由**零 LLM 的脚本**抽取实体并生成带双方原文与出处的候选对，硬冲突由脚本确定性定级，语义冲突由会话 AI 只判候选对并输出固定结构；人用四个固定选项裁决，裁决写入项目根 `.conflicts.json` 与既有日志（`变更日志.md` / `log.md`），并可在右栏提醒横带与中栏清单页查看和回到会话处理。

- **完整范围**：设计文档 §9 的第一期 + 第二期（US1–US7 的脚本、数据与界面部分）。
- **MVP = 第一期**：共用口径（一份源头 + 两份薄副本 + 逐字同步测试）、专案侧 A 线五个确认节点与裁剪后的报告清单展示、`.conflicts.json` 留痕、四选项与日志同步、脚本错误边界；**零平台 UI 改动**。第二期为知识库 B 线、顶部横带与中栏清单页、随文件进入知识库的「不同说法」；第三期不做。
- **核心工程取向**：优先复用仓库已有模块与能力，能适配不新建。脚本侧复用 KB `journal`/`fsops`/`tsv`/`blocks` 与 case `fsops`/`constants`/现有台账解析；平台侧复用 `CaseAlertEntry` 横带样式与注入点、`case://` 路由与 `CaseView`、`LoadFileContent` 读文件链路、`发到会话` 跨栏预填、现有会话路由与文件变更事件接线；**不新增平台数据库表、账号、后端接口或核心 `packages/opencode` 改动**。
- **不做**：独立「冲突」skill、实时审讯比对、自动改结论、强制拦截写盘、新后台监听/定时扫描、第三期待核实闭环提醒/体检悬空检查、修改右栏 AI 交互。

## Technical Context

**Language/Version**: Skill 脚本 Python 3.8+（仅标准库）；平台前端 TypeScript + SolidJS 1.9.10。  
**Primary Dependencies**: 不新增 npm / Python 依赖；复用 `skills/*/scripts/lib/*`、`packages/app/src/{project,center,ai-session}` 现有模块与 Tailwind 语义变量。  
**Storage**: 专案/知识库根 `.conflicts.json`（UTF-8 JSON，单源，脚本维护）；知识库写入走既有 `.kb-journal.json` 两阶段提交，专案写入走既有 `fsops.atomic_write` 与多文件回滚；人读日志沿用 `变更日志.md` / `log.md`；不新增平台 DB 表。  
**Testing**: Skill 侧 Python `unittest`（既有 `skills/*/scripts/tests/`）；平台侧 `bun test`（仅受影响 package，带 `timeout`）；真栈用现有 Playwright 真栈流程；AI 语义判定用确定性桩，不联网、不调用真实模型。  
**Target Platform**: 本机/内网 Windows 与 Linux 工作区；Skill 包内路径一律项目相对 `/` 分隔。  
**Project Type**: 多包 Bun monorepo + 两个自包含 Python skill 包。  
**Performance Goals**: 脚本只从台账/索引/候选页与目标 wiki 页抽取候选，不扫描/不调用 LLM、不联网；界面只读一个小型 `.conflicts.json`，复用现有文件读链；无独立延迟 SC，保持原有确认节点交互不被阻塞。  
**Constraints**: 公安内网、全程本地不联网；不改 `packages/opencode` 核心与上游高频文件；不改右栏 AI 交互；不新增平台表/账号；Skill 包结构测试精确约束（case `SKILL.md` 二级标题与 10 份 references 不变，KB 包文件数 `<80`、顶层脚本数量断言同步更新）；根目录 `bun test` 禁止。  
**Scale/Scope**: 单个专案工作区 / 单个个人知识库；知识库数千文档时只按候选实体反查台账 live 行与 `wiki/` 页，不展开全部 `raw/` 原文（权威序需引用原文时按候选定位读取单份）。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法/项目约束 | 本方案如何满足 | 结论 |
|---|---|---|
| I 最小化上游合并冲突；禁止侵入 `sql.ts` 等高频核心 | `packages/opencode` 零改动；平台只改 fork 既有 `packages/app/src/{project,center,ai-session}` 自有文件，且仅加一个 `case://` 视图、可选 props 与新组件；不在 skill 既有脚本内埋冲突逻辑 | PASS |
| II 品牌化走配置 | 无品牌/名称硬编码改动 | PASS |
| III 物理隔离 | 不新增平台 DB 表、账号、后端 API；冲突数据留在工作区文件，沿用项目文件读链与既有权限 | PASS |
| IV 权限下沉执行层 | 文件读取沿用 `readProjectFile` 的项目身份/权限校验；写入全部由 skill 脚本在 `--root` realpath 内执行（复用 `fsops.realpath_within` / `resolve_within`） | PASS |
| V 侵入是「加」不是「改」 | 共用口径一份源头 + 两份逐字副本；skill 文档只在既有入口/小节内补说明，不新增 references 文件或 SKILL 二级标题；UI 复用现有横带/路由/读文件/会话预填；必要的最小适配（`CaseAlertEntry` 可选并列样式、`CaseView` 冲突分支）保持既有默认行为不变 | PASS |
| 质量门禁 | 受影响 package 的 typecheck + 测试 + oxlint；skill 测试套件（含包结构精确断言）；根目录不跑 `bun test`；`bun install` 后核对 `bun.lock` | PASS |
| TDD | 按 spec TDD-001..010 先红后绿、变异验证、缺口表如实记录；每条用例名含 FR 编号（Python `test_frNNN_`、TypeScript `FR-NNN`），覆盖由 traceability 机器校验 | PASS |
| 不新增平台表/账号、不改右栏 AI 交互 | 明确列入非目标与改动面核对测试 | PASS |

**Post-Design Re-check**: 设计只引入 `.conflicts.json` 与既有本地文件/日志变更，无宪法违规；无需 Complexity Tracking 例外。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/026-knowledge-conflict/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── checklists/
│   └── requirements.md
└── contracts/
    ├── conflict-definition.json   # 共用口径唯一源头（规范常量/提示结构）
    ├── conflict-json.md           # .conflicts.json 存储/校验/状态迁移契约
    ├── conflict-cli.md            # 两个 skill 的 conflicts.py CLI 契约
    └── conflict-ui.md             # 横带、中栏清单、读文件与重读契约
```

### Source Code (repository root)

改动面按「新建 / 适配既有」区分，全部路径为项目相对路径：

```text
skills/case-staff/
├── SKILL.md                                  # 仅入口二/三/四文字补充冲突节点，不改二级标题
├── references/内勤工作流.md                    # 仅既有小节内补 5 个 A 线确认节点的调用说明
├── references/人员研判报告.md                  # 生成流程内补「check 之后、render 之前」冲突比对步骤
├── scripts/
│   ├── conflicts.py                          # 新建：A 线 check / resolve 顶层脚本
│   ├── init_case.py                          # 适配：初始化创建空 .conflicts.json
│   ├── lib/
│   │   ├── conflict_definition.json          # 新建：共用口径薄副本（逐字）
│   │   └── conflict_store.py                 # 新建：记录读写/校验/编号/指纹/原子双写
│   └── tests/
│       ├── test_conflicts.py                 # 新建：US1/US2/US3/US7 夹具与契约测试
│       ├── test_conflict_definition_sync.py  # 新建：源头与两份副本逐字比对
│       ├── test_init_case.py                 # 适配：初始化文件/快照精确计数
│       ├── test_package.py                   # 适配：文档精确断言（不新增 references/标题）
│       └── test_traceability.py              # 若纳入 026 追溯则只增不改 024 既有 46 项
└── assets/                                   # 不新增模板

skills/personal-work-kb/
├── SKILL.md                                  # 仅「存资料」「整理」入口文字补 B 线节点，不改二级标题
├── references/存资料.md                       # 仅既有小节补 register_docs 确认前冲突比对
├── references/整理.md                         # 仅既有小节补 create_page 确认前冲突比对与不同说法输入
├── references/查询与写作.md                    # 仅既有「回答纪律」补：命中页含不同说法时带出旧说法/原因/依据
├── assets/
│   ├── source-page.template.md               # 适配：补 `## 不同说法` 节
│   └── topic-page.template.md                # 适配：补 `## 不同说法` 节（entity 已有）
├── scripts/
│   ├── conflicts.py                          # 新建：B 线 check / resolve 顶层脚本
│   ├── init_kb.py                            # 适配：初始化创建空 .conflicts.json（build_file_bytes 可选 root 参数算 project）
│   ├── lib/
│   │   ├── conflict_definition.json          # 新建：共用口径薄副本（逐字）
│   │   └── conflict_store.py                 # 新建：记录校验/编号/指纹 + journal 单事务封装
│   ├── lib/constants.py                      # 适配：加入 .conflicts.json 初始化内容项
│   └── tests/
│       ├── test_conflicts.py                 # 新建：US4 + B 线 B17、US3 存储复用契约
│       ├── test_package.py                   # 适配：顶层脚本 11→12、初始化文件 25→26
│       └── test_init_kb.py                   # 适配：初始化精确计数
└── references/建库.md                         # 适配：页面模板节清单补 `不同说法`（若断言涉及）

packages/app/src/
├── project/
│   ├── conflict-file.ts                      # 新建：解析/计数/路径/模块级变更信号与重读订阅
│   ├── conflict-entry.tsx                    # 新建：横带中的冲突提示段（读文件、门控、三态）
│   ├── case-alert-entry.tsx                  # 适配：可选并列样式 prop，默认输出不变
│   ├── case-alert-entry-connected.tsx        # 适配：组合现有提醒段与冲突段到同一横带
│   ├── conflict-entry.test.tsx               # 新建：组件测试
│   └── conflict-file.test.ts                 # 新建：解析/计数/读取失败/门控测试
├── center/
│   ├── case-route.ts                         # 适配：视图表增加 "conflicts"
│   ├── case-view.tsx                         # 适配：conflicts 分支在 api 门控前渲染
│   ├── case-views/conflicts.tsx              # 新建：三组清单、四要素、去会话处理
│   ├── case-views/conflicts.test.tsx         # 新建：组件测试
│   └── center-content.tsx                    # 适配：可选传入 loadFile（若现有未传）
├── ai-session/
│   ├── ai-session-slot.tsx                   # 适配：提醒入口注入带 enablement 的 connected 横带
│   └── send-to-session.ts                    # 适配：可选一次性待预填队列（导航后由右栏消费）
└── pages/layout-new.tsx                      # 适配：现有事件接线识别 .conflicts.json 并记冲突变更

# 不修改：packages/opencode/**、skills 既有脚本的冲突逻辑（仅 init/模板/文档/测试适配）
```

**Structure Decision**: 两个 skill 保持自包含，各自新增**一个**顶层脚本 `conflicts.py`（`check` / `resolve` 子命令）与一个 `conflict_store.py`、一份逐字 `conflict_definition.json`；不新建第三个 skill，不把冲突逻辑埋进既有脚本。平台只改 fork 自有展示层，复用既有读文件/路由/横带/会话预填/事件接线。

## 详细技术方案

### 1. 共用口径的唯一源头与薄副本

- **唯一源头**：`docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json`，规范定义：
  - 冲突类型（硬冲突 / 结论矛盾 / 新旧替代 / 重复）、置信分级（须处理 / 建议复核 / 重复）、处理选项（以新为准 / 以旧为准 / 暂存待核实 / 非冲突）、状态（待处理 / 待核实 / 已处理）；
  - `.conflicts.json` 顶层与记录字段名、枚举、ID/指纹算法参数、状态迁移规则；
  - AI 判定固定结构字段与缺项拒绝规则；
  - 会话提示块模板、无冲突回执模板（专案/知识库）、失败回执、UI 固定短语。
- **两份薄副本**：`skills/case-staff/scripts/lib/conflict_definition.json` 与 `skills/personal-work-kb/scripts/lib/conflict_definition.json`，与源头**逐字节相同**；各自 skill 脚本只读本包副本，保证发布后自包含。
- **同步测试**：`skills/case-staff/scripts/tests/test_conflict_definition_sync.py` 读取源头与两份副本做字节比较，逐份子测试；任一份或源头改动即红。测试只做读取，不修改文件；源文件不存在时在仓库内直接 FAIL（不放水为 skip）。
- **不新增 references 文件、不改 SKILL 二级标题**；规则文字只在既有入口/小节内补充，避免破坏 `test_package.py` 的精确标题/文件集合断言。

### 2. 存储与写入

- 遵循 [contracts/conflict-json.md](contracts/conflict-json.md) 与 [data-model.md](data-model.md)：
  - 顶层 `{version: 1, project: <非空字符串>, records: []}`；记录含 `id/status/type/confidence/new_side/old_side/evidence/discovered_at/operation/fingerprint/resolution` 与计算键 `key`。
  - **编号**：`cf-` + `sha256(project + "|" + type + "|" + key)[:16]`；`key` 由主体、属性、旧侧路径/定位、规范化双方原句组成，同一件事重复计算得到同 id。
  - **指纹**：`sha256:` + 双侧规范化原句与旧侧定位的哈希；「非冲突」记录保留在已处理记录中，后续候选指纹命中即抑制提示，只留审计记录。
  - **状态**：待处理 → 待核实 / 已处理；待核实 → 已处理 / 再次暂存（原记录更新，不新增第二条）；已处理记录重跑不回退。
  - **损坏 fail-closed**：文件存在但零字节、非法 JSON、版本不支持、字段/枚举/编号不匹配、重复 id 均视为损坏；脚本拒绝覆盖并返回修复/备份提示，界面显示「读取失败」。
  - **初始化**：`init_case.py` 与 `init_kb.py` 在新建工作区时生成规范空文件（`records: []`，非零字节）；首次成功 `check`（即使 0 冲突）也创建/确保该文件存在；`--dry-run` 不写盘。
- **原子性与同一步写日志**：
  - 专案 `conflict_store.py` 复用 `skills/case-staff/scripts/lib/fsops.py`：先校验并生成新内容，写同目录临时文件 + fsync，再以 `os.replace` 落盘；`resolve` 对 `.conflicts.json` 与 `变更日志.md`（追加行）做**成对提交**：先备份旧内容，任一写入/替换失败立即回滚另一文件并报错，不产生半写文件。
  - 知识库 `conflict_store.py` 复用 `skills/personal-work-kb/scripts/lib/journal.py`：启动即 `journal.recover`，`resolve` 用一次 `journal.commit` 同时写 `.conflicts.json`、`log.md` 与（选项①时的）旧 wiki 页「不同说法」更新；任一失败逆序回滚，不出现「日志写了、数字没变」。`check` 写 `.conflicts.json` 同样走 journal 单条目提交。
- **日志格式**：专案追加 `变更日志.md` 行（沿用现有 5 列表头：日期 / 变更内容 / 影响文件 / 操作人 / 备注），内容含冲突编号、双方摘要、处理选择、依据；知识库在 `log.md` 追加同信息条目。日志已存在、历史行不改。

### 3. 脚本与节点集成（不埋进既有脚本）

统一 CLI 见 [contracts/conflict-cli.md](contracts/conflict-cli.md)：两个 skill 各自提供 `scripts/conflicts.py`，`check` 与 `resolve` 子命令；JSON 输出信封沿用 KB `skill-cli.md` 的 `{ok, code, message, data, warnings, errors}` 约定，退出码 0 成功 / 1 业务拒绝或校验失败且零写入 / 2 用法、环境或输入错误 / 4 提交回滚失败。

- `check --root <根> --operation <节点> --input <json|-> [--judgments <json|->] [--dry-run] [--json] ...`
  - 无 `--judgments`：零 LLM、零写入，生成候选对/硬冲突/已有待核实复现/指纹抑制结果与 `compared_count`。
  - 带 `--judgments`：校验 AI 固定结构（缺任一侧原文或出处、引用不是候选原文子串、来源不匹配 ⇒ 丢弃并记 warning）；硬冲突直接定级；映射置信；幂等合并入 `.conflicts.json`；输出会话确认清单块与回执（无冲突精确短语见契约）。
  - 失败（输入坏、损坏文件、IO 异常）返回错误信封；skill 流程回执固定短语「本次未完成冲突比对」，不阻塞原流程，不谎称无冲突。
- `resolve --root <根> (--id <cf-id>... | --all-pending) --choice <选项> [--note] [--date] [--operator] [--page] [--dry-run] --json`
  - 校验状态与选项、计算状态迁移；同一 id 同选项重复执行返回成功且 `changed=false`（不重复写日志）；已处理改选或不存在 id 返回业务拒绝。
  - 只负责记录裁决、状态与对应日志/「不同说法」更新；选项对应的权威源更新仍走原技能写路径（确认清单 / manifest / 知识库脚本），本脚本不另造台账/页面写入通道。
  - **四个选项的系统动作落点**：
    - ① 以新为准：权威源按原技能写路径更新（台账经确认清单）；已签发/已发放文书保持原件字节不变、只标注并写变更日志；知识库旧页在同一次 journal 事务内更新「不同说法」并标已被取代；不删除旧记录、不静默改原文。
    - ② 以旧为准：原技能写路径保留新产出并标「与已有知识不一致，待澄清」，不把新结论落为定论；`resolve` 记裁决并把冲突点写变更日志；不删除新产出。
    - ③ 暂存待核实：不改任何结论、不新增线索/任务草稿；只把记录置为待核实、按原流程写日志；后续在既有确认节点复现时提示闭环。
    - ④ 非冲突：仅保存指纹作审计与后续抑制，不写入任何结论。
    - 所有选择都在 `resolve` 中留一条裁决记录并同步日志；处理后需要落定论或保留带标记产出时，由会话按原技能确认/写入路径执行，不新增写入通道。
  - `--all-pending` 仅支持「以新为准」，逐条留痕，等价于「全部选①」；不设置默认选项。
- **专案 A 线五个节点**（在现有 `skills/case-staff/` 文档既有入口/小节内补充，不新增标题/确认节点）：
  1. 口述入账 / 线索 / 任务 / 证据 / 组织 / 人员登记前：在入账回执末尾调用 `check --operation oral_entry`，新侧为本次拟写行，旧侧为专案台账与已定稿结论；确认后再按原流程写台账。
  2. 材料摘录 Z 与文书登记 D（合一组）：登记前确认清单调用 `check --operation z_d`；口供/笔录冲突经 Z 节点进入，不新增「笔录整理」节点；已签发/已发放文书按裁定识别，只读。
  3. 人员研判报告生成前：`person_report.py check` 之后、`render` 之前调用 `check --operation person_report`，新侧为拟生成报告结论，旧侧为人员台账 P / 线索 / 证据 / 研判索引与已有报告；冲突清单追加在确认消息末尾。
  4. 收口 `closeout.py plan` 清单：在 `plan` 输出后的确认清单末尾调用 `check --operation closeout_plan`，新侧为本次收口产物与 `decisions.ledger` 草稿行；不修改 `closeout.py` 逻辑。
  5. 阶段看板核对：`案件信息.md` 阶段表拟改项走 `check --operation stage_board`，只提示不改阶段状态。
- **知识库 B 线两个节点**（在 `SKILL.md`「存资料」「整理」与对应 references 既有小节补步骤，不改既有脚本逻辑）：
  - `register_docs.py` 登记入口：登记确认消息前调用 `check --operation register_docs`，新侧为新登记文档/抽取文本，旧侧为 `台账.tsv` live 行、`wiki/` 摘要/主题/实体页与 `raw/` 原文；权威序 `raw/` > `wiki/` > `工作区/` 草稿（草稿不当作既定结论）。
  - `create_page.py` 整理/编译摘要/主题/实体页入口：确认消息前调用 `check --operation create_page`，新侧为待编译页面 sections/正文；同口径提示与裁决。
  - 不修改 `register_docs.py` / `create_page.py` / `lint_kb.py` 的冲突逻辑；`lint_kb.py` 的待核实悬空检查不做。
  - 认知演变查询复用既有 `catalog_query.py --keyword <人名>` 的摘要页正文检索与既有「查询与写作」回答纪律（不改查询脚本）：只在 `references/查询与写作.md` 既有回答纪律内补一条——命中摘要/主题页含「不同说法」时，带出「之前的说法 / 为什么改了 / 依据编号」并说明已被取代，不把②/③待核内容写成定论。
- **各自输入解析留在各自 skill**：case `check` 读 Markdown 台账/案件信息并解析本 skill 输入 JSON 的拟写项；KB `check` 读 `台账.tsv`/`wiki/` 页并解析本 skill 输入 JSON；不在两 skill 间共用解析代码（只共用定义 JSON）。

### 4. 冲突判定与防误报

- 候选抽取（零 LLM）：按 `contracts/conflict-cli.md` 的输入结构抽取姓名、P 编号、身份证、日期、金额、文号、状态等实体；按实体键匹配旧侧台账行/索引行/wiki 页/`raw/` 定位；每条候选含 `new_side{path,location,quote}` 与 `old_side{path,location,quote}` 及 `evidence`（M/Z/E/摘要页/材料编号）。硬冲突（状态/身份/身份证号/金额/时间/文号机械对不上）直接定级为「硬冲突·须处理」，不调用 AI。
- 语义判定由会话 AI 只判候选对，严格按 `contracts/conflict-definition.json` 的固定结构输出；脚本强制校验：
  - 类型在枚举内；双方引用原文与出处在候选中有对应且非空；任一侧缺失即丢弃，不进入冲突清单；
  - 置信映射：`重复` 类型 → `重复`；语义高置信且原文明确矛盾 → `须处理`；中/低置信 → `建议复核`；不判真伪、不生成结论改写；
  - 指纹命中的「非冲突」候选直接抑制提示；待核实旧记录在下一次既有确认节点再次出现时进入 `existing_pending` 提示闭环，不后台监听/定时扫描。
- 旧侧正文输出与依据引用只依据权威序定位，材料原文只读、仅作依据引用。

### 5. 平台展示：复用与最小适配

#### 5.1 右栏横带「冲突提示：N」

- **复用**：现有 `case-alert-entry.tsx` 的横带位置与 Tailwind 语义样式类、`case-alert-entry-connected.tsx` 的 `currentProject()`/`useCenterTabs()` 接线、`session-panel.tsx` 的 `提醒入口` 注入点（**不改 `session-panel.tsx` 的 AI 交互**）、`ProjectEnablement.skills()` 作为技能启用门控（名称 `专案内勤` / `个人业务知识库`，与现有 `技能快捷` 同源，不新建启用 API）、`LoadFileContent`/`LOAD_PROJECT_FILE` 读 `.conflicts.json`（`GET /file/content?path=.conflicts.json` 带项目头，不新增接口）、现有 `TooltipV2`（`@opencode-ai/ui/v2/tooltip-v2`，不新增依赖）。
- **最小适配**：
  - `case-alert-entry.tsx` 增加可选 `并列?: boolean`（默认 `false`，默认 DOM/样式/文案逐字不变）；为真时去掉自身外边框/内边距由外层横带统一，文案改为紧凑三态（`案件提醒：N` / `案件提醒：0` / `案件提醒：失败`）并经 `TooltipV2` 提供悬停详情卡；`嵌入` 模式由 027 `MemoryAlertBand` 统一承载单行横带边框与内边距。
  - `case-alert-entry-connected.tsx` 接受 `{ enablement?, 读文件? }`，渲染同一横带容器：左「案件提醒」（原 `CaseAlertEntry` 逻辑不变，独立取数/计数，并列态紧凑文案），右新增 `conflict-entry.tsx`（**仅当启用技能门控为真时渲染**；`enablement.skills() === undefined` 或未含两个技能名时不渲染冲突段，不猜测）。
  - 冲突段独立读 `.conflicts.json`：文件缺失 / 读取失败 / JSON 损坏 / 版本不支持 ⇒ 横带紧凑显示 `冲突提示：失败`（不显示 0，悬停详情卡说明 `冲突记录读取失败：文件缺失或损坏` + `点击打开冲突清单查看`）；合法且无待处理须处理 ⇒ 显示 `冲突提示：0`（`暂无待处理冲突`）；合法且有 ⇒ 显示 `冲突提示：N`（悬停详情卡 `待处理冲突 N 条（仅统计须处理）` + `点击打开冲突清单`），N 只数 `status=待处理 && confidence=须处理`；建议复核/重复/待核实不混入。中栏冲突清单页读取失败仍显示完整短语 `读取失败`。读请求用版本/作废守卫（`onCleanup` 标配，`LEARNINGS #005-03`、`#010-05`），不采用 `toBeNull()` 假绿写法（`#013-12`，用布尔或属性断言）。
  - 点击冲突段：打开中栏 `冲突` 清单页，路径复用唯一构造器 `案件伪路径({projectId, view:"conflicts", arg:"all"})`；新增 `冲突路径(projectId)` helper（放在 `conflict-file.ts`），不手拼 `case://`。与「案件提醒」点击互不影响、计数独立。
  - `ai-session-slot.tsx` 的 `提醒入口` 注入处只把 `enablement`/读文件能力传给 connected 横带（改 fork 自有接线）；`session-panel.tsx` 不改。
- **布局裁定**：同一横带内左右并排两个独立可点区域（`flex` 单行、各自 `min-w-0 flex-1 basis-0` 等宽居中截断，均使用现有 12px 文本与相同语义 token；`TooltipV2` 触发器壳同样 `flex min-w-0 flex-1 basis-0`，详情卡纯展示不拦截点击、仅含状态 / 数量 / 点击提示、不放敏感正文）；横带只在有任一内容时按现有行为显示，不新增常驻区域。

#### 5.2 中栏「冲突」清单页

- **路由复用**：`center/case-route.ts` 的 `视图表` 增加 `"conflicts"`（类型自动派生）；`冲突路径` 使用既有 `案件伪路径`。`CenterTabs` 开 tab 标题「冲突」。
- **`CaseView` 适配**：`case-view.tsx` 在 `Show when={props.api}` 之前识别 `路径.view === "conflicts"` 并渲染新 `center/case-views/conflicts.tsx`（冲突页不依赖 `CaseDetailApi`，不强迫调用方提供写能力）；其他视图分支原样保留。`CaseViewProps` 增加可选 `loadFile?: LoadFileContent` 与 `goSession?`（生产默认复用 `LOAD_PROJECT_FILE` 与 `发到会话`/会话路由；测试注入替身）；`center-content.tsx` 若已有 `loadFile` 则透传，不改取数逻辑。
- **页面复用**：组件结构与样式参照 `center/case-views/alerts.tsx`（标题、版本守卫、错误态、空态、语义变量）；三组「待处理 / 待核实 / 已处理」；待处理组内「建议复核」标「建议复核」、重复标低优先提示；每条显示「本次写的 / 之前记的 / 依据 / 处理选项」（①②③④文案来自 definition）；读取失败显示「读取失败」而非空清单；与提醒页互不读取/混用数据。无记录时显示空状态（必须有别于读取失败）。
- **去会话处理（P2 裁定）**：每条提供「去会话处理」按钮；待处理/待核实行四选项可选中但无默认选中，选中则预填「冲突 {id}：我选 {choice_label}」，未选中预填选项提示句；已处理行预填原选择；**不自动发送**。
  - 目标会话优先取记录 `operation.session_id`，无则当前右栏会话；若目标与当前会话不同，复用会话路由（`会话路径` / `sessionHref` 模式）导航，并通过 `send-to-session.ts` 新增的可选一次性待预填写口在右栏下一次登记输入收件口时消费（不改变既有 `发送到会话`/`发到会话` 默认行为）。
  - 用现有「替换」写入方式预填，用户确认发送后由会话 AI 按原技能脚本执行 `resolve` 与原写入路径。

#### 5.3 处理完成后重读

- 新增模块级变更信号（`conflict-file.ts`，与 `session-edits.ts` 同写法：模块级 signal + 版本号）：横带冲突段与中栏清单订阅该信号后重读 `.conflicts.json`；切换项目/卸载用 `onCleanup` 作废迟到回包。
- **触发复用既有事件接线**：`layout-new.tsx` 现有会话事件监听/`事件改动` 消费处识别到 `.conflicts.json` 变更路径时调用 `记冲突文件变化(projectId/path)`（不新增监听器、不改后端事件）；补充窗口 `focus` / `visibilitychange` 可见时兜底重读（覆盖脚本经 bash 写盘无事件的情况）。查询不与「新提醒」的 `refresh/list` 计数混用（FR-048）。
- 处理动作发生在会话（脚本写盘）后，下一次事件/焦点或重新进入清单页触发重读；中栏清单与横带各自通过同一文件读链重读，结果以最新文件为准。

### 6. 五项 plan 级裁定（显式结论）

1. **已定稿 / 已签发 / 已发放文档的机械识别**
   - 专案「已签发 / 已发放」：解析 `文书/00-文书登记表.md`（D 表）行，按规范化的项目相对文书路径匹配，`状态 ∈ {已签发, 已发放}` 即为已签发/发放；另按现有命名规则 `^\d{4}-\d{2}-\d{2}-.+-发放版\.md$` 的文件一律视为只读发放版。D 表不可解析时该节点返回 `invalid_input`（退出 1）/拒写并回执「本次未完成冲突比对」，不猜状态。
   - 专案「已定稿结论文档」：`研判/01-专题研判`、`研判/02-综合研判` 下文档，其 frontmatter `status` 或对应《研判索引》A 行 `状态` 属于现有受控终态 `{已证实, 已排除}`（见 `constants.A_STATUSES`）；其余为草稿/在研，不作定稿结论。
   - 知识库：`台账.tsv` live 行由既有 `tsv.live_rows` 判定；`raw/` 原文是否存在的路径来自台账行字段与既有 `fsops.resolve_within`；`工作区/` 草稿不当作既定结论；`状态=已删除` 行不参与旧侧。旧侧选择严格按权威序（case 结构化台账 > 已定稿结论 > 材料原文；KB `raw/` > `wiki/` > `工作区/`）。
2. **操作人身份与确定性编号的「项目」标识**
   - 操作人：`--operator` > 环境变量 `OPENHIVE_OPERATOR` > 系统用户名（`getpass.getuser()` / `USERNAME`），取非空本地标识；仅作留痕标签，不做身份认证断言。空则回退 `unknown` 但测试通过参数注入固定值。
   - 项目标识：读取现有 `.conflicts.json` 顶层 `project` 为唯一权威；文件不存在时取 `--project`（若给）否则规范化 `basename(realpath(root))`，写入顶层；已有文件且传入 `--project` 与顶层不一致 ⇒ 业务拒绝（退出 1，零写入），避免编号漂移。ID 用该 `project` 字符串计算，URL/路径分隔统一 `/`、大小写按平台规范化后参与哈希。
3. **横带两入口并列布局与点击区域**
   - 采用同横带左右并排两个独立按钮/可点区域；左侧「案件提醒：N / 0 / 失败」（现有 `CaseAlertEntry` 行为/API 不变，并列态紧凑文案 + `TooltipV2` 详情卡），右侧「冲突提示：N / 失败」（仅启用 skill 项目显示，合法 0 条不渲染，同样带 `TooltipV2` 详情卡）；各自独立点击，不嵌套交互元素；共享外框仅由适配后的横带容器画一次边框；窄栏等宽截断不遮挡；两入口计数与刷新完全独立。
4. **处理后重读 `.conflicts.json` 的触发机制**
   - 复用现有文件变更事件接线（`layout-new.tsx` 对 `file.edited` / `message.part.updated patch` 的现有消费点）在命中 `.conflicts.json` 时递增模块级冲突变更信号；横带与清单订阅信号重读；加窗口 `focus`/可见性兜底；清单重新进入/切换项目必重读。不新增后端事件、不做定时轮询、不改「新提醒」刷新机制。
5. **「不同说法」重编译触发时机**
   - `create_page.py` 的 source/topic 模板新增 `## 不同说法` 节（entity 已有；其余模板不加，避免超范围）；编译/更新页面时由会话 AI 依据已解析冲突记录把「之前的说法 / 为什么改了 / 依据编号」填入该节（`create_page.py` 现有 sections 输入已支持，不新增写路径）。选择「以新为准」时 `resolve` 在一次知识库 journal 事务内更新 `.conflicts.json`、`log.md` 与旧 wiki 页的 `## 不同说法`（无该节则按模板结构追加）并标「已被取代」，即「需要时重编译」随裁决完成；「以旧为准」「待核实」不写入定论性 `不同说法`，仅在页面 `待核实`/`待解问题` 或冲突记录中保留待核/矛盾标记。

## 复用 / 适配矩阵

| 能力/需求 | 已有源码起点 | 处理方式 | 说明 |
|---|---|---|---|
| CLI 信封/退出码/错误结构 | `skills/personal-work-kb/scripts/*`（`skill-cli.md` 约定）、case `validate_case` 信封 | 复用约定 | 新脚本遵循同一 JSON 信封与退出码语义，不改造既有脚本 |
| 原子写/路径边界 | KB `lib/fsops.py`、`lib/journal.py`；case `lib/fsops.py` | 复用 | KB 用 `journal.commit` 同事务写 json+log+页面；case 用 `atomic_write` + 成对提交回滚 |
| 台账/索引/页面读写 | KB `lib/tsv.py`、`schema.py`、`blocks.py`、`index.py`；case `lib/tables.py`、`blocks.py`、`ids.py`、`validate_case.py` 辅助 | 复用 | 候选抽取复用现有解析/受控状态 `constants.py`，不另写一套状态字面量 |
| 路径规范化/指纹思路 | case `lib/fingerprint.py`、`fsops.realpath_within`；KB `resolve_within`；`cli` 路径规则 | 复用思路 | 冲突自有 key/fingerprint 算法按 definition 实现，路径一律 realpath 校验 |
| 工作区初始化 | `init_case.py`、`init_kb.py`、`constants.INIT_*` | 适配 | 各加一个规范空 `.conflicts.json`，同步精确计数测试；case 根点文件已被现有 `_is_project_base_entry` 接受 |
| 既有确认流程 | case `SKILL.md` 入口二/三/四、`内勤工作流.md`、`人员研判报告.md`；KB `SKILL.md`、`存资料.md`、`整理.md` | 仅文档适配 | 在既有小节补调用步骤，不改结构/标题/references 集合；不埋进 `closeout.py`/`person_report.py`/`register_docs.py`/`create_page.py` |
| 冲突脚本入口 | 两个 skill 各自 `scripts/` | 新建独立脚本 | 仅 `conflicts.py` + `conflict_store.py` + definition 副本；共用口径只有定义数据，无跨 skill 代码依赖 |
| 横带 UI | `case-alert-entry.tsx`、`case-alert-entry-connected.tsx`、`session-panel.tsx` 提醒入口、`ai-session-slot.tsx:424` | 复用+最小适配 | 同位置同样式、同一注入点；`CaseAlertEntry` 默认输出不变；不改 `session-panel` AI 交互 |
| 技能启用门控 | `ProjectEnablement.skills()`（`ai-assets/enable-state.ts`） | 复用 | 按技能名判定，不新建启用查询/接口 |
| 读 `.conflicts.json` | `LoadFileContent`、`LOAD_PROJECT_FILE`、`readProjectFile`（`/file/content` 带 `x-openhive-project`） | 复用 | 不新增接口/账号/表；失败/缺失/非法一律 undefined/失败：横带显示「冲突提示：失败」、清单页显示「读取失败」 |
| 中栏视图与路径 | `case-route.ts`、`case-view.tsx`、`case-views/alerts.tsx`、`center-content.tsx` | 复用+一个视图分支 | `视图表` 加 `conflicts`；新组件仿 `Alerts` 结构与样式，不碰 `CaseDetailApi` 写能力 |
| 去会话预填 | `ask-ai.ts` `发到会话(...,"替换")`、`send-to-session.ts`、`route-session.ts`、`session-actions.ts` `会话路径`、`sidebar-sessions.tsx` 的 `sessionHref` 用法 | 复用+可选一次性待预填 | 不自动发送；不改变既有订阅/发送默认行为 |
| 文件变更后重读 | `layout-new.tsx` 现有事件监听、`session-edits.ts` 模块级 signal 模式 | 复用模式+信号接入 | 不新增订阅通道/轮询/后端事件 |
| 页面模板「不同说法」 | `entity-page.template.md` 已有；`create_page.py` `sections` 通用机制 | 适配 | 只给 source/topic 模板补节并更新文档/测试；不新造页面写入器 |
| 认知演变查询 | 现有 `catalog_query.py` 检索摘要页正文 + `references/查询与写作.md` 回答纪律 | 复用+文档补一句 | 不新增冲突查询 API/页面；由摘要/主题页「不同说法」与冲突记录支撑答案 |
| 平台数据/权限 | 现有项目文件读链与 skill 文件权限 | 复用 | 无新增平台数据库表/账号/后端路由 |

## 测试计划（TDD 先行）

所有用例名含 FR 编号（Python `test_frNNN_<slug>`、TypeScript 标题 `FR-NNN`），覆盖由 `skills/case-staff/scripts/tests/test_conflict_traceability.py` 机器校验 FR-001..FR-051 在 026 自有测试定义名中有直接覆盖；先在实现前观察到「功能缺失」型失败并记录命令与输出；绿灯后按 spec TDD-004 逐项变异验证；本机无法运行的（真实模型语义判定冒烟、真栈 UI 端到端人工环节）写入缺口表，不冒充已覆盖。

| 层 | 测试入口/文件 | 覆盖重点（对应 FR/TDD） |
|---|---|---|
| 同步/契约 | case `test_conflict_definition_sync.py` | 源头 vs 两份副本逐字节；变异任一份即红（FR-002，TDD-004） |
| 单元/脚本 | case `test_conflicts.py`、KB `test_conflicts.py` | 实体抽取与候选对（双方原文+出处、零 LLM）；硬冲突直接定级；固定结构校验与缺原文/出处丢弃；置信三档映射；确定性编号幂等；`--dry-run` 零写；原子写/失败回滚；损坏 JSON 拒绝覆盖；非冲突指纹抑制；待核实复现闭环；四选项迁移与状态；日志同步（`.conflicts.json` + 日志同事务/成对提交）；判定不生成真伪/结论改写（FR-014–021、FR-029–041） |
| 节点夹具（case） | `test_conflicts.py` 固定专案夹具 | 五个确认节点（oral_entry/z_d/person_report/closeout_plan/stage_board）逐一以固定夹具按 operation 调 `conflicts.py check` 验证（节点脚本不改、文档步骤另断言；真实 LLM / 会话执行属缺口）；会话确认清单的冲突结构由 `data.session_block` 确定性字段断言（编号/类型/置信/本次/已有/依据/四选项），无冲突精确回执、脚本失败精确回执且原流程继续；口供经 Z 节点；已签发/发放只读识别；选项①原路径更新/已签发只标注、选项②新产出带「与已有知识不一致，待澄清」且不落定论、选项③只待核实不造草稿、选项④不写结论；批量「全部选①」逐条留痕且无默认选中（FR-005–009、FR-022–023、FR-029–033、FR-049，TDD-006） |
| 节点夹具（KB） | KB `test_conflicts.py` | 候选来源 `台账.tsv` live 行 / `wiki/` 摘要主题实体页 / `raw/`；权威序；`register_docs`/`create_page` 两 operation 固定夹具调 `conflicts.py check`（`register_docs.py`/`create_page.py` 不改；真实会话执行属缺口）；无冲突与脚本失败回执固定短语；`不同说法` 写入与「以旧为准/待核实」不定论；既有 `catalog_query.py --keyword 张三` 命中摘要/主题页，页面「不同说法」可追曾被列为嫌疑人、因何排除、依据材料（FR-010–013、FR-029–033、FR-042–044、FR-049，TDD-006） |
| 组件 | `packages/app/src/project/conflict-file.test.ts`、`conflict-entry.test.tsx` | 解析/计数只数待处理且须处理；建议复核/重复/待核实不混入；0 不渲染；紧凑文案「冲突提示：N」「冲突提示：失败」；悬停 `TooltipV2` 详情卡与文案；缺失/损坏/读取失败横带显示「冲突提示：失败」（清单页「读取失败」）；普通项目不渲染；启用门控来自 `enablement.skills()`；与案件提醒独立；点击路径为 `case://.../conflicts/all`；竞态作废（FR-024–026、FR-045–048，TDD-006 组件；注意 `#013-12` 不用 `toBeNull()`） |
| 组件 | `center/case-views/conflicts.test.tsx`、`case-view.test.tsx` 增补 | 三组、四要素、选项文案、建议复核归待处理并标记、重复低优先、读取失败、空态、待处理/待核实行任何选项无默认选中、批量「全部选①」入口文案、去会话处理预填不自动发送（含记录 session 与会话导航/待预填一次性消费）、与提醒页独立（FR-025–027、FR-045–048，TDD-006） |
| 真栈 | 现有 real-stack e2e 新增/人工验收 | 启用 skill 项目经 `/file/content` 读取 `.conflicts.json`；横带「冲突提示：N」与悬停详情卡、点击打开中栏冲突页；裁决后重读更新；文件不存在/损坏横带显示「冲突提示：失败」（清单页「读取失败」）；普通项目不渲染；无新增 DB 表、右栏 AI 既有用例零回归（TDD-006 真栈；能自动化的跑，真栈模型语义人工冒烟单列缺口） |
| 零 LLM/断网 | 脚本测试 + 静态扫描 | 候选生成与硬冲突定级在无网络、无模型出口条件下可确定性复现（同一输入同一输出）；扫描脚本无网络/模型/外部命令 import（沿用 KB `test_package.py` 禁网扫描）与未调用 LLM；语义判断仅依赖输入 `--judgments`；故障注入覆盖脚本失败、损坏 JSON、无网络执行（FR-015–016、FR-050，TDD-006/TDD-008） |
| 安全/改动面 | 静态扫描 + diff 检查 | Skill 脚本 import 禁网（沿用 KB `test_package.py` 网络模块扫描）；无平台表/后端路由/`packages/opencode` 改动；右栏 AI 既有测试回归（FR-050–051、SC-008，TDD-008） |

**变异验证清单**（至少覆盖）：拆共用定义同步测试 ⇒ 副本变异红；拆双方原文/出处校验 ⇒ 缺出处不报冲突红；拆确定性编号 ⇒ 重跑幂等红；拆指纹抑制 ⇒ 非冲突再出现红；拆「失败 ≠ 0」⇒ 横带「冲突提示：失败」红；拆紧凑文案或悬停详情卡 ⇒ 横带文案 / 详情卡红；拆置信映射 ⇒ 分级红；拆四选项留痕/日志同步 ⇒ 裁决红；拆选项②待澄清标记/不落定论 ⇒ 夹具红；拆脚本失败回执 ⇒「本次未完成冲突比对」红；拆批量「全部选①」逐条留痕或无默认选中 ⇒ 夹具/组件红；拆零 LLM 静态扫描或引入网络调用 ⇒ 安全测试红；拆损坏拒绝覆盖 ⇒ 损坏保护红；拆待核实不混入计数、拆建议复核/重复不计入计数 ⇒ 横带计数红。

**缺口表（预登记，实施后按实填写）**：真实会话模型对语义候选的判定质量（用真实模型人工冒烟，不由桩测试冒充）；真栈完整浏览器交互与真实项目 `.conflicts.json` 经 `/file/content` 的端到端（若环境限制则如实记未跑）；P3 置信阈值与文案校正属试用后事项，本期不锁定非固定文案。

## MVP 与分期实施顺序

1. **MVP（第一期，零平台 UI 改动）**
   - ① 写入 `contracts/conflict-definition.json` 与两份薄副本＋逐字同步测试（先红后绿＋变异）；
   - ② 专案 `conflict_store.py` + `conflicts.py`（`check`/`resolve`）＋单元/夹具测试；`init_case.py` 创建空 `.conflicts.json` 并更新精确测试；
   - ③ 知识库侧共用副本与 `init_kb.py` 空文件初始化（数据/初始化项，保证两个根的同口径存储；不实现 B 线比对）；
   - ④ 专案 `SKILL.md`/`references` 五个 A 线节点说明（只在既有小节文字内补充，不新增标题/文件），跑通 US1–US3、US7 脚本与数据部分测试；
   - ⑤ 门禁：受影响 skill 测试套件 + 包结构测试 + 无网络/无平台改动检查；记录红/绿/变异证据与缺口表。MVP 验收不依赖 US4–US6 测试。
2. **第二期（MVP 之后）**
   - ① 知识库 `conflicts.py`/`conflict_store.py`、B 线两个节点文档与模板/测试适配、`不同说法` 解析与 `resolve --choice 以新为准` 事务更新；跑 US4 测试；
   - ② 平台 `conflict-file.ts` 解析/信号、`CaseAlertEntry` 可选并列适配与 connected 横带、`CaseView` 路由分支与 `conflicts.tsx` 清单页、会话预填与重读接线；跑组件测试与真栈；
   - ③ 受影响 `packages/app` typecheck / 测试 / oxlint、既有右栏 AI 回归与改动面核对；补齐 US5–US7 界面部分证据。
3. **第三期**：不实施（待核实独立闭环提醒、`lint_kb.py` 悬空检查、界面直办卡片、实时审讯比对）。

## Complexity Tracking

> 无宪法违规，无需例外记录。

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| 无 | — | — |

## Constitution Compliance 自查

- [x] 不新增平台 DB 表/账号/后端接口，`packages/opencode` 零改动。
- [x] 不改右栏 AI 交互：`session-panel.tsx` 的 `提醒入口` 注入点原样；横带为现有 `CaseAlertEntry` 同位置同样式并排扩展。
- [x] 两个原 skill 各自完善，无第三 skill；共用口径一份源头 + 两份逐字副本 + 同步测试；输入解析各留各 skill。
- [x] 既有脚本不被埋入冲突逻辑；初始化与模板/文档仅做必要适配并同步精确测试。
- [x] 写入走原技能机制（确认清单/manifest/知识库脚本/journal/atomic_write），裁决写 `.conflicts.json` 与日志同一步；损坏拒绝覆盖；`--dry-run` 零写；失败即停可重跑。
- [x] 全程本地/内网、无网络模块、AI 语义判定沿用现有模型出口；测试以确定性桩，不把桩通过冒充真实模型验收。
- [x] TDD 先行计划覆盖 TDD-001..010；断言仅用设计明确固定短语与结构化字段；缺口表如实预登记。
- [x] 范围严格为设计 §9 第一 + 第二期，第三期与 Out of Scope 不实现。
