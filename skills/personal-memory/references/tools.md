# 四个内置工具

> 本文说明「何时调用、返回怎么读、怎么对用户说」。工具由平台注册并在执行层强制全部约束；模型只负责按需调用与如实转述，不自行补写未发生的结果。身份只取登录态，不接受模型传 userId / 路径；未登录返回 `unauthenticated` 且不写文件。

## 公共约束

- **按需调用**：`memory_search` / `memory_get` 仅在用户提到个人习惯、常用口径，或所需资料不在项目上下文时调用；不要每轮自动检索，不要一次列举全部。
- **单会话预算**：`memory_search + memory_get + work_footprint_summary` 实际返回字符数合计默认 ≤ 6000 字；额度用尽返回 `{ ok:false, code:"budget_exhausted", message:"本次会话的查询额度已用完。可到「我的记忆」页查看，或新开一个会话再查。" }`，此时不要再调用或猜测正文。
- **未找到统一**：返回 `{ ok:false, code:"not_found", message:"未找到相关内容" }`，不区分不存在与不可见；不要向用户暗示「有但不能看」。
- **返回边界**：工具结果不会包含 `source.ref`、来源项目/会话内容、`rules/`、`_inbox/`、`_archive/`、`_index.json` / `_conflicts.json` / `_promotions.json`、审计记录或工作足迹明细。没有就是没有，不要编造。
- 所有失败都返回结构化 `{ ok:false, code, message }`；照平台的 `message` 口径回复，不换词反复重试。

## `memory_search(query, kind?, scope?)`

- **何时调用**：需要资料类记忆（经验 / 做事流程 / 知识 / 方法）作参考，且项目上下文里没有现成信息时。
- **入参**：`query` 1–200 字；`kind` 只能取资料 4 类（`experience / procedure / knowledge / method`）；`scope` 可为 `global` / `scenario:<标签>` / `project:<项目id>`。默认全部资料类、作用域兼容的 active 条目。
- **返回解读**：`items` 每项只有 `id / title / kind / scope / summary（≤150 字）/ updated_at`，按命中度排序，默认 top 5（硬上限 10），单次总长 ≤ 1000 字，可能 `truncated: true` 并带 `total`。`items` 为空是正常的 0 条结果。
- 同会话重复相同查询且期间条目未变化时，平台返回 `unchanged: true` 与「结果未变，见前次」，加上 `ids`；此时沿用前次结果，不要要求用户重复描述。
- 返回从不包含规矩类（`rules/`）与归档/停用/待确认内容。

## `memory_get(id)`

- **何时调用**：从 `memory_search` 或用户提到的资料条目中拿到 `id` 后，需要读完整正文时。
- **返回解读**：成功返回 `id / title / kind / scope / body / updated_at`，总长 ≤ 2000 字（可能 `truncated: true`）。`id` 不属于资料类、非 active、作用域不兼容或不存在时统一 `not_found`。
- 同会话重复读取同一 `id` 且未变更时返回 `unchanged: true` 与「未变化，见前文」；沿用前文即可。

## `memory_propose(...)`

- **何时调用**：用户说「记住 / 记一下 / 沉淀一下」，或检查点提示下确实发现值得长期记住的非事实方法/偏好/流程/经验；先过 `three-questions.md` 与 `kind-judgment.md`。
- **必填入参**：`action`（`create / corroborate / refine / correct`）、`kind`（9 类闭集）、`kind_reason`（≤100 字）、`scope`、`title`、`body`、`source: { type:"conversation"|"project", ref }`（`ref` 只放 ID 形字符串，禁止案情或正文）、`confidence`、`applicable_when`（≤100 字）、`not_applicable_when`（≤100 字）、`target_entry_id`（补来源/修正/更正时必填，指向本人 active 条目）。平台自动补 `project_id / pre_approved / message_id / session_id / state / created_at`，不要自行传入。
- **平台执行要点**：
  - 每会话最多调用 3 次（默认上限）：前 2 次可弹确认卡，第 3 次只进待确认、不弹卡；再调用返回 `session_limit_reached`，不接收不保存。被拦截或去重的调用也计数，不要试错刷次数。
  - 同 fingerprint 已拒绝或已确认 ⇒ 返回 `deduped: true` 与已有状态，不重复提议。
  - 非事实闸拦截 ⇒ `non_fact_blocked`，不写入 `_inbox/`。
  - 每会话最多 2 张确认卡；连续 2 次「不要」后本会话不再弹新卡（用户主动「记住」的卡不受此限）。`card:false` 表示不弹卡但提议已待确认，不要自行向用户弹确认问题。
- **返回解读**：成功只返回 `{ ok:true, proposal_id, state:"pending", card }`。**绝不回显标题/正文**；不要向用户声称「已保存」或复述平台没返回的内容，只说已交给待确认 / 请用户在卡片里确认。
- 确认、改一改、只留本项目、不要都是平台界面动作，不走工具；不要替用户做选择。

## `work_footprint_summary()`

- **何时调用**：用户主动问「我最近做了多少项目/会话/成果」等概览时；无入参，不用于推断案件或项目明细。
- **返回解读**：账号关闭工作足迹时返回 `{ ok:false, code:"disabled", message:"工作足迹已关闭" }`，不返回任何汇总。开启时只返回 `summary`（≤300 字，如「近12个月：4个项目、37次会话、12份产出文档」），不含项目名、案件名、人名、金额、文件路径或时间线明细。
- 返回字数计入单会话检索预算；不落条目、不进索引、不进注入。
