---
name: personal-memory
description: 用户要求记住，或长期工作出现可复用、非事实的方法/偏好时，按平台流程提议或整理个人记忆；不保存案件事实、证据、业务数据与原始会话内容。
---

# 个人记忆（personal-memory）

「我的记忆」是用户级、跨项目、只装非事实内容的一层。平台 TS 领域库是唯一执行者（扫描、校验、落盘、审计）；skill 只指导怎么判、何时调用、怎么表述，绕过直接调工具仍会被拦截。细则见 `references/`。

## 何时使用
- 用户说「记住 / 记一下 / 沉淀一下」：过三问后调 `memory_propose`，交确认卡确认；不声称已保存。
- 检查点提示或「整理一下 / 检查记忆」：无长期价值不调用、不输出。
- 问个人习惯、常用口径、输出偏好且项目上下文没有：按需 `memory_search` / `memory_get`，不每轮检索。
- 问工作足迹概览：按需 `work_footprint_summary`，只回聚合。

## 怎么判（两关）
1. **非事实**：案件事实、证据、业务数据及金额/人名/证件号/手机号/账号/专名、原始会话内容一律不提议不写入；知识/方法只留指针。
2. **三问**：① 非事实；② 平台规则、项目 AGENTS.md、项目知识库、已有条目未写明；③ 长期有效、下次还会用到。任一不过不提。偏好/习惯仅在用户明说或跨会话重复 ≥2 次时可提议 `global`。
3. **归类**：9 类闭集——常驻 `rules/`：iron_rule/conduct/persona/preference/habit；资料 `memory/`：experience/procedure/knowledge/method。易混对与兜底见 `references/kind-judgment.md`；每条写清 `kind_reason`、`applicable_when`、`not_applicable_when`，说不清不提。
- AI 主动提议用 `INFERRED`，用户「记住」可 `CONFIRMED`；作用域默认最窄：项目 → 场景（无标签不可选）→ 全局。

## 何时调用
- `memory_propose`：唯一提议入口，返回只含 `proposal_id / state`，不回显正文；每会话最多 3 次调用、2 张卡，遇拦截按提示口径、不换词重试。见 `references/tools.md`。
- `memory_search` / `memory_get`：按需查资料类 active 条目，未找到不猜测；四动作与冲突四选一、整理体检、工作足迹见 `references/`（分别由确认卡执行 / 只报告 / 只聚合，不自动改）。

## 怎么表述
- 用「我的记忆 / 记忆提议 / 待确认 / 确认后生效」等话术，不说 `frontmatter`/`scope`/`proposal`/`fingerprint` 等内部术语。
- 提议只说类别、为什么长期有用、需用户确认；不贴大段正文，不替用户确认。
- 仅当回复确实采用某条注入规矩时，才在文末附 `<!--oh-pm:used=条目id-->`；未采用不附。
- 事实类明确说明「具体事实不能存入个人记忆，可改写为不含事实的方法/偏好，或记录到项目知识库」。
