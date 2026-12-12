# OpenHive 项目宪法（Constitution）

> **快照说明（2026-12-12）**：本文件是 openhive 宪法 v1.3.1 的版本化快照，供仓库审计与换机恢复。
> 运行真身在外层工作区 `D:\project\study\openhive\.specify\memory\constitution.md`（不受 git 版本化）。
> 两者不一致时，以真身与宪法修订流程的结果为准，并重新生成本快照。

本宪法是 openhive 项目所有 feature 在 spec → plan → tasks → implement 全流程中**唯一的、不可违背的架构行为准则**。AI 助手在每个 feature 开始前 MUST 读取本宪法；冲突以本宪法为准。

---

## 一、边界定义（Boundaries）

- **NOT** 一个从零开发的独立产品。openhive 是官方 opencode 的定制 fork，MUST 持续合并上游 `anomalyco/opencode`（dev 分支）。
- **NOT** 公有云 SaaS。企业内网 Docker 私有部署，用户经内网 Web 访问，系统 MUST NOT 暴露公网端口。
- **NOT** 实时协同编辑系统。共享项目靠 git 提交/合并同步文件，MUST NOT 以 WebSocket / CRDT / 在线状态（presence）实现实时协同编辑；非协同用途（如浏览器→独立 ASR 侧车的单向音频流）不在此限。
- **NOT** 移动端 App。UI 面向桌面浏览器。

## 二、核心原则（Core Principles）

### I. 最小化上游合并冲突（NON-NEGOTIABLE）

每次改动 MUST 以「能持续 `git merge upstream/dev`」为前提；改动 MUST NOT 侵入上游高频变更文件（如 `packages/opencode/src/**/sql.ts`）。

**Why:** openhive 的价值来自持续吸收 opencode 官方改进。一旦侵入上游高频文件，每次同步都产生冲突；冲突积压到无法合并时，fork 退化成「不再更新的死分支」。

### II. 品牌化走配置，不硬编码核心（NON-NEGOTIABLE）

能通过 config / 环境变量 / `package.json` 的 name 等配置项实现的需求，MUST NOT 改核心逻辑源码。

**Why:** 品牌名或环境值硬编码进核心，会与上游同处一行产生冲突，且无法按环境（内网/测试）切换。

### III. 物理隔离优先

用户间数据隔离 MUST 靠 OS 文件权限 + 每用户独立 db 实现；MUST NOT 仅靠应用层 `if` 判断过滤。

**Why:** 应用层校验依赖「开发者不写错」；OS 权限与独立 db 是文件系统/数据库原生强制，应用层出 bug 也拦得住越权。

### IV. 权限下沉到执行层

skill / MCP / 知识库权限 MUST 在「工具清单过滤 + 工具执行鉴权 + 数据库账号 GRANT/RLS」三层强制；MUST NOT 只做前端隐藏。

**Why:** AI 是 agent，会自己挑工具、生成任意 SQL。前端「不显示」既不阻止调用、也不阻止越权查询；只有执行层与数据库层强制才真正拦截。

### V. 侵入是「加」不是「改」

多租户改造 MUST 以「新增表、新增中间件、新增文件」方式实现；MUST NOT 重写核心既有模块。

**Why:** 「加」的改动合并上游时冲突面小；「改」核心模块会让本地定制与上游演进纠缠，无法定位冲突时该保留哪一侧。

## 三、架构约束（Architecture Constraints）

- **Monorepo 布局**：Bun monorepo，包在 `packages/*`；核心包为 `packages/opencode`（TypeScript）。
- **依赖方向**：前端（`packages/app` 等）MUST NOT import 后端核心的内部实现。
- **侵入点收敛**：多租户所有改动集中到「用户中间件 + Database 按用户路由 + 工具执行守卫」三处，MUST NOT 扩散到 `sql.ts` 等上游高频文件。
- **数据分类（两条轴）**：数据分两类——`core 数据`（每用户 SQLite）与 `业务数据`（话单/资金，独立 PG），两类 MUST NOT 混用同一存储。业务数据与产物进一步分两条轴：`数据轴`（业务数据 → PG + RLS，按「数据项目 ↔ 用户」授权）与 `工作空间轴`（openhive 项目 → 产物 → 沙箱目录 + git）；两轴 MUST 不绑定——产物落地只记 project_id，数据访问始终由数据轴的成员表决定。

## 四、禁止的代码模式（Forbidden Patterns）

| 禁止模式 | 为什么禁止 | 正确替代方案 |
|---|---|---|
| 直接改 core 的 `sql.ts` 或高频文件 | 每次同步上游都产生 merge 冲突 | 新增独立文件/表；数据隔离用物理分库，不碰表结构 |
| 把品牌名/环境值硬编码进源码 | 与上游冲突且无法按环境切换 | 用 config / env / `package.json` 的 name 字段 |
| 用前端「隐藏资源」替代权限校验 | AI 生成任意 SQL，隐藏不等于安全 | 后端授权表 + DB 账号 GRANT/RLS + 工具执行鉴权 |
| 信任 AI 生成的 SQL，不做账号限制 | 越权查询直接触及数据 | 每角色独立受限 DB 账号 + 行级 RLS + 结果 LIMIT |
| 把业务数据（话单/资金）塞进每用户 SQLite | SQLite 无行级权限，行级隔离无法硬实现 | 业务数据独立用支持 RLS 的 PG |
| 在一个 PR 中混合「重构」与「新功能」 | 无法隔离哪个改动引入回归 | 拆成两个提交：先重构合入，再新功能 |

## 五、质量门禁（Quality Gates）

- `bun run lint`（oxlint）退出码为 0。
- `bun run typecheck`（turbo typecheck）退出码为 0。
- 受影响 package 内 `bun test` 全部通过；根目录 `bun test` 不作为门禁（根脚本明确禁止从根跑测试）。
- **隔离测试通过**（多租户改动的验收项）：用户 A 访问用户 B 的目录/db 必须被拒。失败即阻断合并。

## 六、治理（Governance）

- **修订流程**：修改本宪法 MUST 经 PR + 书面理由 + 维护者审批；任何修订 MUST 同步检查并更新受影响的 plan / spec / tasks 模板。
- **版本策略**：MAJOR（删除/重定义原则）→ MINOR（新增原则/段）→ PATCH（措辞澄清）。版本号写在文件末尾。
- **合规审查**：每个 plan.md MUST 包含「Constitution Compliance」自查段，逐条确认无冲突；违反本宪法 MUST 级原则 = CRITICAL，阻断合并。
- **消费方式**：AI 助手在每个 feature 的 spec/plan/tasks 阶段 MUST 先读本宪法。

## 七、术语定义（Glossary）

| 术语 | 本项目中的精确含义 |
|---|---|
| `core` / `core 数据` | opencode 原生代码与其 SQLite 数据（session/project/file），存每用户独立 db；MUST NOT 改其表结构 |
| `业务数据` | openhive 自有模块（话单、资金）的数据，存独立 PG，与 core 数据分离 |
| `沙箱` | 每用户工作目录根 `/workspaces/{userId}/`，用户隔离的物理边界 |
| `上游` / `upstream` | 官方 anomalyco/opencode（默认分支 dev）；本地 main 定期合并它，方向恒为 `upstream/dev → main` |
| `定制` | 对 fork 的本地修改；要求「加」不改 core、可单独定位提交 |
| `隔离` | 分物理隔离（OS 权限/独立 db）与逻辑隔离（如 `session.project_id`）；涉及用户数据隐私的一律用物理隔离 |
| `两条轴` | `数据轴`（业务数据 PG + RLS，按数据项目授权）与 `工作空间轴`（项目 → 产物 → 沙箱 + git）的区分；两轴不绑定 |
| `capability` | 会话启动按「用户 + 项目 + 数据范围」签发的 scope 限定能力；执行层只认 capability，不认角色表、不靠提示词 |
| `skill` | 方法/流程资产，长在 opencode 之上；openhive 的分析能力由 skill 承载，界面只做浏览 + 操作 |
| `产物` | AI 生成的交付物（报告/图谱/报表/分析记录），落回项目、git 留痕 |

## 八、前端设计系统

前端视觉规范**「记方向不记值」**——具体色值、字体、圆角、字号以 `openhive-DESIGN.md` 为准；本宪法只固定不可违背的方向。

### 视觉真理来源

openhive 前端视觉的**唯一真理来源**是 `openhive-DESIGN.md`（记具体值）+ opencode 原生 `theme.css` 的语义变量（`--xxx`）。颜色 / 字体 / 间距 / 圆角 MUST 引用这两处的 token，MUST NOT 硬编码新的 hex / token 值；DESIGN.md 未覆盖的，先在 DESIGN.md 补充再引用。

**Why:** 值与方向分离——值（如 `#D97706`、字号 14px）会随设计迭代变，但「视觉以 DESIGN.md 为唯一来源」这个方向不会变；把值写进宪法会让宪法退化成一次性快照。

### 组件基底：opencode 原生 SolidJS 换皮（NON-NEGOTIABLE）

openhive 前端复用 opencode 原生 `packages/app`（SolidJS + Vite + Tailwind v4），通过改 `theme.css` 语义变量 + favicon + 品牌名实现品牌化；**MUST NOT 走 React 自研**。Figma Make 产出的 React 代码（`front/`）仅作视觉参考，MUST NOT 作为部署前端或组件基底。

**Why:** 前端是 fork 的一部分，必须能持续合并上游；自研 React 前端会与上游完全割裂、无法同步。`front/` 全是 React，若让 AI 自行推断会误判成 React 基底，故作为已知事实写死。

### 目标市场与用户群（不可妥协）

- 用户 = 一线民警（不懂代码）；环境 = 公安内网、**中文**、PC 桌面浏览器。
- UI MUST 面向浅色专业风、桌面宽屏；MUST NOT 做移动端、公网自助注册、面向外部互联网用户。

### 信息架构与设计哲学

- **薄界面 + 厚 skill**：界面只做「浏览 + 操作」，分析能力由 skill 承载，界面 MUST NOT 内置分析逻辑。
- 信息架构固定为「图标栏（五入口）→ 三栏（左导航 / 中浏览 / 右 AI 会话）」。

### 明暗与多语言

- **不启用暗色模式**：主界面固定浅色，深色仅用于登录页门面。
- **仅中文**：不提供多语言界面；可复用既有 i18n 机制集中中文文案（`en.ts` 仅作类型源），不新增对外英文界面。

### 视觉参考样本

`docs/superpowers/specs/design-reference/figma-export/` 存 front 的视觉参考样本（logo、tokens.css 备份），是 DESIGN.md 的佐证素材；实现时按需查阅，不作为运行时资源。

### 前端相关禁止模式

| 禁止模式 | 为什么禁止 | 正确做法 |
|---|---|---|
| 把 front 的 React 代码搬成 SolidJS 上线 | 是重写不是换皮，与上游割裂 | front 仅视觉参考，token 提炼后套 opencode 原生 |
| 手改 `colors.css` | 它是 `script/tailwind.ts` 自动生成，会被下次生成覆盖 | 改 `theme.css`，colors.css 自动跟着变 |
| 把 hex / token / 字体名写进本宪法 | 宪法从契约退化成快照 | 宪法引用 DESIGN.md 作真理来源 |

## 九、Implementation Discipline (for Superpowers handoff)

  - Before executing any tasks.md, ALWAYS read .specify/memory/constitution.md FIRST.
  - Always follow TDD: Red (failing test) → Green (minimum code) → Refactor.
  - Always update tasks.md checkbox after EACH task completes.
  - After each task: commit, then STOP and wait for "next".
  - All [FE] tasks: MUST read `openhive-DESIGN.md` and the matched
    `docs/superpowers/specs/design-reference/figma-export/<page>/` BEFORE writing any component code.

## 十、版本标记

**Version**: 1.3.1 | **Ratified**: 2026-08-25 | **Last Amended**: 2026-12-12

**修订记录**：v1.3.1（2026-12-12）——§一 明确 WebSocket 禁令限于实时协同用途；§八 明确可复用既有 i18n 机制集中中文文案（`en.ts` 仅类型源）。依据 feature 025 的书面裁定；`.specify/templates/` 无需同步（已检查无相关措辞）。
