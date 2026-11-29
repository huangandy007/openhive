# Implementation Plan: 专案内勤二期（看得到 · 点得进 · 收得了口 · 摘得下 · 能带走 · 能代办）

**Branch**: `multi-tenant`（工作分支）｜ feature id `019-case-staff-phase2` ｜ **Date**: 2026-11-29

**Spec**: [spec.md](./spec.md) ｜ **设计来源**: [2026-11-29-case-staff-phase2-design.md](../2026-11-29-case-staff-phase2-design.md)

**Input**: User description：`基于 docs/superpowers/specs/019-case-staff-phase2/spec.md 生成技术方案；硬约束：新开发的功能模块优先复用源码中的，而不是新建；已有支持的功能要适配而不是新建，切记防止重复造轮子。`

## Summary

本期的七条用户故事落在**四条交付线**上，全部以「接到既有接缝上」的方式实现，**不新建子系统、不新增加载器、不复制第二套渲染/取数/入队/登记逻辑**：

| 交付线 | 用户故事 | 实现方式（复用为主） |
|---|---|---|
| A. 首页 · 链接 · 案件动作 | US1 / US2 / US3 | `CaseOverview` 组件复用 `造Markdown渲染器` 与既有 `.md` 容器样式；在 `WorkspaceEntry` 的 `children` 槽位替换上游路由页；相对链接复用 `引用路径` + `center.open`；三个按钮复用 `tabs.newDraft()` 预填话术 |
| B. 摘录台账 Z | US4 | 在既有 `ids.py` / `constants.py` / `init_case.py` / `validate_case.py` / `digest.py` 上**各加一行/一段**，沿用台账表驱动 |
| C. 看板 HTML | US5 | `digest.py` 在同一次运行里多渲染一份 `看板.html`，沿用「先内存渲染、再原子写」的全有或全无 |
| D. 两个 MCP 代办工具 | US6 / US7 | `enqueue_ingest` 复用 `入队材料()` + `getMaterial`；`register_artifact` 复用 `登记产物引用()`；两者沿用例 `move_material` 的归属闸与 `收参数`/分发表 |

**Phase 0 核实纠正了设计稿的三处实现前提**（证据见 [research.md](./research.md)，均为代码/真栈实测，不是猜测）：

1. **首页不画在 `empty` 槽**。`CenterContent` 的 `empty` 只在 `!内容() && !露页()` 时出现，而 `露页()` 在 `/` 上恒真（`layout-new.tsx` 传 `routeSessionID(location.pathname) === undefined`）⇒ 在项目路由上 `empty` **不可达**。首页改为在 `WorkspaceEntry` 的 `children` 槽（上游路由页所在处）按「路由是 `/` 且是案件项目」替换 `props.children`。
2. **按钮不用 `/new-session?prompt=`**。`app.tsx` 的 `DraftRoute` 缺 `?draftId=` 时直接 `<Navigate href="/" />`；既有预填接缝是 `tabs.newDraft({ server, directory }, prompt)`（`context/tabs.tsx:243`）。`directory` 取 `ProjectEntry.directory`（`GET /openhive/projects` 已返回绝对项目目录，`project.ts:408/440`）。R-P2-2（「可能绑不上当前项目」）由此**解决**，不再是缺口。
3. **`init_case.py` 没有 `--upgrade` 旗标**。它的 `workspace` 模式本来就是「只加不删」（`build_plan` 对已存在的目录/文件只记 `kept_files`）。P2-4 的升级判据照此实测：对已有工作区再跑一次 `init_case.py`，只补缺失项；二次运行零变更。

另有一处规格补码：FR-016 要求「可作证据」只取受控值（待评估/是/否），设计稿未给对应错误码；本计划新增阻断码 `Z_EVIDENCE_INVALID`（与 `Z_TYPE_INVALID` 同形），否则 FR-016 无可执行验收用例（违反 TD-001）。

## Technical Context

**Language/Version**: TypeScript 5.8（Bun 1.4.2 monorepo，SolidJS 1.9.10 前端 / Effect 4.0.0-beta.83 + Hono 4.10.7 内核）；Python 3（技能脚本，仅标准库）

**Primary Dependencies**: `marked` + `sanitizeHtml`（既有 Markdown 渲染链）、`@opencode-ai/ui`（V2 组件）、Drizzle ORM（既有 DAO，不新增表）、`effect`（HTTP/MCP 路由）、SolidJS 响应式（`createSignal`/`createMemo`）

**Storage**: 项目文件落沙箱文件系统（`{沙箱根}/{属主userId}/{projectId}`）；解析队列与产物引用落既有 PG 表 `auth.case_material` / `auth.case_citation`（**无 schema 迁移**）；Python 侧只读写项目内 Markdown/HTML

**Testing**: `packages/app`：`bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`（组件）与 `--conditions=solid`（单元）；`packages/opencode`：`bun test --timeout 30000`；Python：`cd skills/case-staff && python -m unittest discover -s scripts/tests`（一期既有跑法；`scripts.tests` 是包，必须在该目录下跑，`-I` 隔离模式不会把脚本目录放进 `sys.path`）。命令一律 `timeout 300` 包裹

**Target Platform**: Windows 10 开发机 + 真实栈（内核 4711 / 前端 3010，状态根 `D:\openhive-stack-state`）；前端浏览器（Chromium）

**Project Type**: Web 应用（Bun monorepo：SolidJS 前端包 + 内核服务包）＋ 随仓库分发的 Python 技能脚本

**Performance Goals**: SC-009 冷启动后打开案件项目，首屏 1 秒内可交互（索引可见或明确状态提示出现）；看板单文件 < 300 KB；首页/预览的 Markdown 渲染复用既有链条，无新增请求

**Constraints**: 零新增前端依赖、零新增 Python 依赖、零 DB 迁移；首页只读（FR-005/FR-012）；相对链接在客户端只放行「项目内且清单里存在」的路径，读盘仍走服务端既有 `inside`/`realInside` 闸；三个按钮只预填不发送；不得把品牌/环境值硬编码进核心源码；不得改 `bun.lock` 的无关行

**Scale/Scope**: 一个典型案件项目数十至数百份材料、台账行数百行；本期新增/修改约 10 个源文件（前端 5、内核 4、Python 5）+ 技能模板 1 份 + 用例 5 处

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条目 | 检查 | 结论 |
|---|---|---|
| §1 最小化上游冲突（NON-NEGOTIABLE） | 改上游文件共 5 处，且都是「加可选参数/加可选 prop/多传一行」：`center/view-registry.ts`（`ViewProps` 加可选字段）、`center/center-content.tsx`（`Dynamic` 多传一个 prop）、`center/views/richtext-view.tsx`（渲染器加一个可选选项与一个分支）、`workspace/workspace-entry.tsx`（加两个可选 prop 与一个渲染分支）、`pages/layout-new.tsx`（多传两个 prop）。`center-split.tsx` **一字不改** | PASS |
| §2 品牌化走配置 | 本期不涉及品牌名/环境值；无新增硬编码 | PASS |
| §3 物理隔离 | 前端只读无新持久化；内核只读写「属主沙箱内该项目目录」；Python 只写项目根内 | PASS |
| §4 权限在执行层 | 两个 MCP 工具沿用成员角色 + 归档冻结 + `inside`/`realInside`；不引入新角色模型（FR-037）；前端隐藏不算门 | PASS |
| §5 侵入是「加」不是「改」 | 相对链接回调、首页槽、动作按钮全部为新增可选接缝；既有调用方不传即保持原行为 | PASS |
| §6 质量门禁 | 每个任务：受影响 package 的 typecheck + 测试 + oxlint；Python `unittest`；变异验证按 TD-004 | PASS |
| §7 治理 | 本文件含「Constitution Compliance」自查段（下方）；提交信息标注「保留的定制」 | PASS |
| §8 前端设计系统 | 首页复用 `data-format="markdown"` 容器与既有 token，不新增 hex/字号 | PASS |
| §9 版本/同步 | 不触碰 `bun.lock`、`bunfig.toml`；改动可单独提交 | PASS |
| §10 TDD 纪律 | 每条 FR 先 RED 后实现，记录实得值；缺口如实表 | PASS |

**Constitution Compliance（§6 要求的自查）**：逐条确认无冲突——最小化上游冲突：PASS（5 处上游文件均为可选新增，无既有分支语义改动）；品牌化：PASS（不涉及）；物理隔离：PASS（无新持久化、写面只在项目根内）；权限在副作用之前：PASS（MCP 工具先过成员/归档闸再碰盘与库）；「加」不改：PASS；质量门禁：PASS（见 Testing Discipline 与 quickstart）；治理：PASS（本段即自查）；前端设计系统：PASS（复用既有容器样式）；版本/同步：PASS（不碰锁文件）；TDD：PASS（spec TD-001～TD-008 逐条落进 tasks）。**无 MUST 级违反，不触发 CRITICAL。**

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/019-case-staff-phase2/
├── spec.md              # 已澄清的功能规格（37 FR / 10 SC / TD-001～008）
├── plan.md              # 本文件
├── research.md          # Phase 0：接缝核实与决策（含设计前提修正）
├── data-model.md        # Phase 1：实体与数据契约（Z 台账 / 索引链接 / 看板 / 工具 IO / UI 接缝）
├── quickstart.md        # Phase 1：可执行验收路径
├── contracts/
│   ├── mcp-tools.md     # enqueue_ingest / register_artifact 的入参、出参、闸门与复用点
│   ├── frontend-seams.md# 首页槽、相对链接、案件动作的组件契约
│   └── skill-data.md    # Z 台账模板/校验码/索引与看板输出契约
└── checklists/
    └── requirements.md  # 16/16 通过
```

### Source Code (repository root)

```text
skills/case-staff/
├── SKILL.md                                  # 技能说明：摘录流程、代办约定、收口核对步骤（FR-035）
├── assets/
│   └── 材料摘录台账.template.md              # 新增模板（9 列表头 + 受控值说明）
├── references/
│   ├── 内勤工作流.md                          # 收口步骤补「逐个专题产物核对登记」
│   └── 时限参考.md                            # 本期不动
└── scripts/
    ├── lib/ids.py                            # ID_PREFIXES + "Z"
    ├── lib/constants.py                      # Z_LEDGER/Z_HEADER/Z_TYPES/Z_EVIDENCE/Z_STATUSES
    ├── init_case.py                          # DIRECTORIES + "摘录"；TEMPLATE_FILES + Z 台账
    ├── validate_case.py                      # Z_LEDGER 常量、LEDGER_SPECS/REQUIRED_FILES + Z、check_excerpts
    ├── digest.py                             # 读 Z、索引加「摘录」行、入口改相对链接、生成看板.html
    └── tests/
        ├── test_init_case.py                 # 计数 42/25/51、增量升级
        ├── test_validate_rules.py            # 五个阻断码 + 一个警告
        ├── test_digest.py                    # 三份同源、HTML 自包含、链接形态
        ├── test_ids.py                       # 新增：Z999 → Z1000
        └── test_board.py                     # 新增：看板内容/转义/尺寸/全有或全无

packages/app/src/
├── workspace/
│   ├── case-overview.tsx                     # 新增：首屏案件概览（三态）
│   ├── case-overview.test.tsx                # 新增
│   ├── workspace-entry.tsx                   # 加可选 prop：首页可见 / 案件动作；children 槽替换
│   └── workspace-entry.test.tsx              # 补：案件项目显示概览、普通项目保持原型
├── pages/layout-new.tsx                      # 注入 homeVisible 与 caseAction（useServer/useTabs）
├── project/
│   ├── case-actions.ts                       # 新增：三个预设话术 + 打开新会话的注入实现
│   └── case-actions.test.tsx                 # 新增
└── center/
    ├── open-relative.ts                      # 新增：相对引用 → 可打开路径的唯一判据（两个消费者共用）
    ├── open-relative.test.ts                 # 新增：越界/不存在/目录/正常四档
    ├── view-registry.ts                      # ViewProps 加可选 onOpenRelative
    ├── views/richtext-view.tsx               # 渲染器透传 onOpenRelative
    ├── views/richtext-view.test.tsx          # 补：相对链接回调 / 无回调保持原 warn
    └── center-content.tsx                    # 文件视图分支多传一个 onOpenRelative（一行）

packages/opencode/src/server/openhive/
├── case-mcp-server.ts                        # TOOLS 加两条 schema；分发加两条；写工具名单不加
├── case-mcp-tools.ts                         # enqueue_ingest / register_artifact 实现
├── file.ts                                   # 导出读盘闸（单行/字节/realInside）
├── case-parse.ts                             # 改为转调 file.ts 的读盘闸（去重）
├── case-store.ts                             # 复用 getMaterial / getMaterialByPath（不改）
├── case-parseable.ts                         # 复用 可解析材料 / 材料目录名（不改）
└── case-artifact-citations.ts                # 复用 登记产物引用（不改）

packages/opencode/test/server/
└── openhive-case-mcp-phase2.test.ts          # 新增：两个工具的四种结果、幂等、非文本、越界
```

**Structure Decision**: 沿用现有 Bun monorepo（`packages/app` 前端 + `packages/opencode` 内核）＋ 仓库内技能 `skills/case-staff`，**不新增 package、不新增构建入口、不新增数据库表**。前端新代码只落 `packages/app/src/workspace/` 与 `packages/app/src/project/`（与既有 `case-*` 同层）；内核新工具只落 `server/openhive/` 的既有 MCP 两个文件；特性文档统一在本目录。

## Complexity Tracking

> Constitution Check 无违反项，本表仅在出现例外时填写。

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| （无） | — | — |

## 实施顺序与依赖（供 /speckit-tasks 展开）

按设计 §9，且把「无依赖、可并行」的线排在前面：

1. **B 摘录 Z（Python 数据契约）**：constants → ids → template → init → validate → digest（Z 行）。判据 P2-1～P2-4。
2. **C 看板（Python 派生输出）**：digest 三份同源 + HTML 渲染。判据 P2-5。
3. **A1 相对链接（渲染器 + 索引链接）**：`引用路径` 复用、`ViewProps.onOpenRelative`、digest 链接化。判据 P2-7。
4. **A2 首页概览**：`CaseOverview` + `WorkspaceEntry` 槽位替换 + layout-new 注入。判据 P2-6。
5. **A3 案件动作**：`case-actions` + 左栏动作条。判据 P2-8。
6. **D 两个 MCP 工具**：读盘闸提取 → `enqueue_ingest` → `register_artifact` → 技能说明。判据 P2-9/P2-10。
7. **收尾**：全量门禁、突变验证记录、真栈升级与人工验收（不重启运行中的栈）、缺口表。

每条任务开工前先声明完成判据（TD-007），以「命令 + 期望输出」表述，经用户认可后动手。
