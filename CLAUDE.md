# CLAUDE.md

## 项目性质（重要）

本仓库是官方 [opencode](https://github.com/anomalyco/opencode) 的**定制化 fork**，目标是改造为私有产品 **openhive**。

- 私有仓库（`origin`）：`huangandy007/openhive`
- 官方上游（`upstream`）：`anomalyco/opencode`。**上游已分叉为两条线**：`upstream/dev` 是 2.x 重写线，`upstream/v1` 是 1.x 维护线（详见「上游分叉现状」）
- 本地分支分属两条线：
  - `main`（跟踪 `origin/main`）——**2.x 线**，对应 `upstream/dev`；
  - `multi-tenant`（跟踪 `origin/multi-tenant`）——**1.x 线**，对应 `upstream/v1`，当前多租户改造工作在此

## 项目是什么 / 为什么（WHAT / WHY）

openhive（蜂巢）是**面向公安民警的「公安全流程 AI 工作平台」**——把 opencode 改造成民警能用自然语言驱动 AI 干活、产出有形成果的平台。三层架构：**opencode（能力内核，不动）→ skill（方法，长在 opencode 之上）→ 产物（成品，落回项目）**。首批落地「资金分析 → 话单分析」两个研判环节作示范，再横向铺开。

民警**不懂代码**，要的是「分析结论 + 文档」，不是代码编辑器；传统工具门槛高、效率低。故用「**薄界面 + 厚 skill**」：界面只做「浏览 + 操作」，分析能力由 skill 承载——实现「个人提效、组织增智」。

## 核心约束：必须能持续同步官方更新

官方 opencode 会持续更新，本项目需要周期性拉取官方改进。因此**每一次改动都要以「最小化与官方合并冲突」为前提**。这是本项目最重要的工程约束。

### 定制化三原则

1. **品牌化优先用配置/环境变量，不要硬编码进核心源码**——能改配置文件（config、env、`package.json` 的 `name` 等）就绝不改核心逻辑。
2. **每次改动单独提交，写清提交信息**，并标注「这是要保留的定制」，冲突时能快速定位该保留哪一侧。
3. **定期同步、别攒太久**——官方更新越频繁、拖得越久，合并冲突越难解。

### 上游分叉现状（2026-12-06 实测）

| 本地分支 | 血缘 | 当前版本 | 对应上游 | 差距 | 允许的同步 |
|---|---|---|---|---|---|
| `main` | 2.x 重写线 | 2.0.32 | `upstream/dev`（2.4.5） | 落后 3576 | `git merge upstream/dev` |
| `multi-tenant` | 1.x 维护线 | 1.19.6 | `upstream/v1`（1.19.6） | 持平（2026-12-06 已同步） | `git merge upstream/v1` |

**两条线不可交叉合并**：

- **禁止** `upstream/dev → multi-tenant`：跨大版本（实测差 8224 个提交），v2 是平行重写，直接并会拖入整个重写历史，冲突不可控。
- **禁止** `upstream/v1 → main`：方向相反，同样是跨线。

**重新核对差距**（数字会变，动手前先跑）：

```bash
git fetch upstream
git rev-list --left-right --count multi-tenant...upstream/v1   # 左=本地独有，右=上游新增
git rev-list --left-right --count main...upstream/dev
```

### 同步官方更新的操作（按线选择）

```bash
git fetch upstream                                  # 只更新远端引用，不改本地代码

# 1.x 线（multi-tenant）
git switch multi-tenant
git merge upstream/v1                               # 只并 1.x 维护线

# 2.x 线（main）
git switch main
git merge upstream/dev                              # 只并 2.x 重写线

# 出现冲突：解决后保留本地定制，然后 git add . && git commit
git push origin <当前分支>
```

### 注意事项

- **先看血缘再合并**：`multi-tenant` 只能并 `upstream/v1`，`main` 只能并 `upstream/dev`。
- 若 `git fetch upstream` 报 `non-fast-forward`，说明官方强推/重置过——先备份本地定制再评估，**不要盲目 force**。
- **`upstream/v1` 处于维护模式**（官方已在引导 1.x 用户升级到 OpenCode 2）。合并 1.x 只是「稳住现线」，**迁移到 2.x 是独立的迁移项目，不是一次 merge**。
- 合并 `upstream/v1` 会把 `packageManager` 升到 `bun@1.4.4`：本机用 `npm i -g bun@1.4.4`（`bun upgrade` 在本机报 EPERM），否则 pre-push 校验会拦。2026-12-06 已升级并完成同步。
- 本表是快照，不是永久事实——上游分支策略可能再变，动手前用上面的命令重新核对。

## 加固/修 bug 铁律（2026-10-08 起，逐条越不过）

> 适用于「停掉新 feature、回头完善已完成功能并修 bug」（001–006）。用户**逐条**下达要改的地方，每条都按下面轨道走完——**不跳步、不合并、不攒批**。

### 六步轨道（每条改动都走，缺一步不算完成）

| 步 | 做什么 | 判据 / 工具 |
|---|---|---|
| ① | 复述「现象 / 期望」，**用证据定根因**（探针 / 日志 / 真栈实测），**不猜** | `superpowers:systematic-debugging`；交根因的**实测输出** |
| ② | 先写一条**会红的**用例钉住它 | `superpowers:test-driven-development`；红 ＋ 实得值 |
| ③ | 改到绿 | 同上 |
| ④ | **变异验证**：把修复拆掉，那条用例**必须红**；红成什么样按 `LEARNINGS #003-03` 三类据实记 | 拆哪一行 → 红哪几条 |
| ⑤ | 门禁：受影响 package 的 typecheck ＋ 测试 ＋ oxlint（**在仓库根**跑，`#004-10`） | 命令 ＋ 实得输出 |
| ⑥ | **grep 全部同类落点**逐个打勾（`#002-06`：找「谁在按同一个前提做同一件事」） | 落点清单 |

### 三条红线

- **不谎称改了**——报告只写跑过的命令与它**实际的**输出；没跑的、跑不动的，明说没跑。
- **不做表面修改**——**找不到根因就不动代码**，先报「卡在哪、缺什么证据」。
- **不把测不了的写成已覆盖**——本机验不了的（真模型 / 真 PG / CI）如实写进缺口表（`#002-02`）。

### 配套

- 非 bug 类（填内容、补视觉规格）：先走 `superpowers:brainstorming` 把「做成什么样」谈定，**谈定再动手**（不先斩后奏）。
- 每条开工前先声明**完成判据**（什么命令跑出什么结果算完成），用户认可再动手。
- 收尾对账走 `superpowers:verification-before-completion`。

## 工作流（HOW）

1. **启动 feature**：新 feature 用 `/speckit-specify`；实现已就绪 feature 用 `run-feature` skill（worktree 隔离 + TDD）。
2. **每个 task 启动必读**：`@../.specify/memory/constitution.md` + `@docs/superpowers/specs/openhive-DESIGN.md` + 对应 feature 的 `plan.md` / `tasks.md`。
3. **测试纪律**：`bun test` 只跑受影响 package；根目录 `bun test` 被 scripts 强制 `exit 1`，禁止。
4. **同步上游 / 落地原则**：见「核心约束」（**按线同步**：`multi-tenant ← upstream/v1`、`main ← upstream/dev`，两条线不可交叉；品牌化走配置、侵入是「加」不是「改」）。

## 技术栈

- **Bun monorepo**，workspaces `packages/*`（含 `opencode` / `app` / `console/*` / `stats/*` / `sdk/js` / `slack`）。
- 前端：**SolidJS 1.9.10**（非 React）+ Vite 7.1.4 + Tailwind CSS v4（`@tailwindcss/vite` 4.1.11）。
- 后端：Hono 4.10.7 + Effect 4.0.0-beta.83 + Drizzle ORM 1.0.0-rc.2。
- AI：`ai` 6.0.168（Vercel AI SDK）。
- 工具链：oxlint 1.60.0、turbo 2.10.2、TypeScript 5.8.2；包管理器 `bun@1.4.4`（2026-12-06 随 `upstream/v1` 同步升级，本机用 `npm i -g bun@1.4.4`）。
- 上游通用贡献约定见 `AGENTS.md`（本文件只补充 fork 特有约束，不重复）。
- 注意：根 `package.json` 的 `name` 仍是 `"opencode"`（品牌名尚未落配置，属待处理的品牌化事项）。

## 命令清单

- `bun run dev` — 跑 opencode 核心（`packages/opencode`）
- `bun run dev:web` — 前端（`packages/app`）
- `bun run lint` — oxlint
- `bun run typecheck` — turbo typecheck
- `bun test` — **根目录禁止**（`test` script 明确 `exit 1`），在受影响 package 内跑
- `bun install` — ⚠️ **跑完必须检查 `bun.lock`**（见下方「锁文件污染」）

### 锁文件污染（`bun install` 必读）

本机 `~/.npmrc` 指向 `registry.npmmirror.com`，而 bun 认它——**每次 `bun install` 都会把 `bun.lock` 里那一列空串填成镜像 URL**（2026-09-29 实测：3260 行增 / 3225 行删，与本轮工作无关）。两个后果都不是洁癖：① 给「最小化与官方合并冲突」这条第一号约束凭空加 3260 行冲突面；② 锁文件进 `origin` 等于给所有开发者与 CI 指定下载源。

**跑完必查**：`git diff --stat bun.lock` 应为空，或只剩你**有意新增**的依赖条目；被污染就 `git checkout -- bun.lock` 还原（镜像的是同一批 tarball，版本与 sha 都不漂）。**本项目刻意不落仓库级 `.npmrc`**，也**不动 `bunfig.toml`**（上游文件，改它=埋冲突点）。

## Anti-Patterns

- 直接改 core 的 `sql.ts` 或高频文件 → 每次同步上游都冲突。
- 把品牌名 / 环境值硬编码进源码 → 用 config / env / `package.json` 的 `name`。
- 用前端「隐藏资源」替代权限校验 → 后端授权 + DB 账号 GRANT/RLS + 工具执行鉴权。
- 把业务数据（话单 / 资金）塞进每用户 SQLite → 业务数据独立 PG + RLS。
- 一个 PR 混合「重构」与「新功能」→ 拆成两个提交。
- 手改 `colors.css` → 它是 `script/tailwind.ts` 生成，改 `theme.css`。
- 把 front 的 React 代码搬成 SolidJS 上线 → 是重写不是换皮，front 仅视觉参考。

## 关键文件导航

| 文件 | 何时读 |
|---|---|
| `docs/superpowers/specs/openhive-PRD.md` | 理解业务需求 / 验收标准（14 章） |
| `docs/superpowers/specs/2026-09-06-openhive-design-v2.md` | 理解架构决策 / 两条轴 / 三处必改边界 / 前端换皮路线 |
| `../.specify/memory/constitution.md` | 9 章架构宪法（边界/原则/约束/禁止/质量门禁/治理/术语/前端/版本）；**每个 feature 开始前必读**。⚠️ 在**外层工作区** `D:\project\study\openhive\.specify\`，不在本仓库 |
| `docs/superpowers/specs/openhive-DESIGN.md` | 视觉系统 6 节（Colors/Typography/Spacing/Components/Brand/Theme）；品牌资产见 `design-reference/figma-export/` |
| `docs/superpowers/specs/001~010-*/` | 各 feature 的 spec / plan / tasks |
| `docs/superpowers/specs/2026-09-*.md`（单模块 design） | 深挖某模块设计背景 / 备选方案时读（已被 spec 吸收） |
| `CONFIG.md`（仓库根） | **改配置 / 换机器 / 上生产前读**：内核配置只认 `packages/opencode/.env`（bun 只从 cwd 加载 `.env*`、**不向上找** ⇒ 仓库根那三份对内核无效）；内核读的**全量变量表**（逐个 `file:line`）、优先级矩阵、零读取者的名字清单、自查命令。模板见 `packages/opencode/.env.example` |

## Behavioral Guidelines (Karpathy-Inspired)

以下 4 条原则适用于全项目所有 task 实现期，目的是减少 AI 编码的常见失误。

### 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

### 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

### 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

##  LEARNINGS 自动加载（三层）

@LEARNINGS-CORE.md

**只加载 CORE 层**（检索纪律 + 最新条目 + 场景路由表）。教训本体按需取：

| 文件 | 角色 | 何时读 |
|---|---|---|
| `LEARNINGS-CORE.md` | 常驻层 | 每次会话自动加载（上方） |
| `LEARNINGS.md` | 索引（全部条目的摘要 + 应用范围） | `grep -A 6 '^## #006-27' LEARNINGS.md` |
| `LEARNINGS-full.md` | 正文（完整推演、变异记录） | `grep -A 60 '^## #006-27' LEARNINGS-full.md` |

**纪律**：任务命中 CORE 的路由表 ⇒ **动手前先 grep**，并在回复里明示「参考了 `#006-27`」或「本次绕开 `#001-04`」——没有明示视为没读过。收尾时把命中的条目号写进提交信息。
