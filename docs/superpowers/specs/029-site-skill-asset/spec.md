# Feature Specification: 站点技能资产化

**Feature Branch**: `029-site-skill-asset`

**Created**: 2026-12-24

**Status**: Draft

**Input**: 根据 `docs/superpowers/specs/2026-12-24-站点技能资产化-design.md` 编写「站点技能资产化」功能 spec。只做设计文档已确认的范围，不增加未被要求的功能；严格遵守 TDD：每条需求必须可测，验收场景用 Given/When/Then，并明确测试先行（先写会红的用例，再实现）。

## Clarifications

### Session 2026-12-24

以下决策已在设计文档（`docs/superpowers/specs/2026-12-24-站点技能资产化-design.md`）中确定，本 spec 不再保留待澄清项：

- **资产建模**：新增独立资产类型 `site_skill`（站点技能），复用现有 Skill 的 7 状态生命周期（`draft → in_review → pending_tech → published`，以及 `iterating / offline / archived`）与两道审核关（业务审核 + 技术发布）；不重载 `type='skill'`。
- **内容格式不变**：站点技能仍使用现有 7 字段 frontmatter（`id/name/entry_urls/page_fingerprint/auth_signals/forbidden/writes`）+ 自由正文；`browser-site-skill.ts` 的 `parseSiteSkill` 是唯一校验规则。
- **系统标识**：frontmatter `id` 是运行时 `system` 标识；在活跃流转状态（`in_review / pending_tech / published / iterating`）内唯一；迭代期间不可修改系统 `id`；`offline` 保留占用，`archived` 释放。
- **草稿入口**：扩展现有资产草稿提交流程，`type` 支持 `site_skill`，沿用「项目内源目录 + `SKILL.md` + 资产表单字段（名称/描述/分类/可见范围）」；v1 不新建在线富文本编辑器。
- **运行时可见性**：`list_systems`、`get_site_skill`、中继下发 `_site_skill` 统一按「已发布/迭代中旧发布版本 + 当前用户可读资产」过滤（`global / department / targeted`）；`personal` 不可发布，因此不会出现在站点技能运行时；v1 不走项目启用/自动送达。
- **生效方式**：发布、迭代发布、下线、归档后下一次浏览器工具调用即按新状态/新内容生效，不要求重启内核；`iterating` 期间继续提供旧发布版本，`publish_iteration` 后提供新版本，`abort_iteration` 保持旧版本。
- **治理台**：复用现有资产审核/发布页与动作，增加 `site_skill` 类型展示、筛选与站点技能字段摘要预览。
- **迁移**：过渡期「已发布资产优先，旧文件系统 `sites/` 目录兜底」，同 id 资产库优先并告警；存量文件经草稿/审核/发布导入后关闭并移除文件系统来源；通用系统技能 `browser-automation/SKILL.md` 不迁入资产库。
- **明确不做（v1）**：不改普通 Skill 项目启用/自动送达；不做站点技能在线编辑器/自动生成/版本 diff 视图；不改本机助手协议、`_site_skill` 字段、写前确认卡与桥侧 `forbidden_action` 硬拦；不把站点技能纳入内核普通 skill 扫描。
- **MVP 作者 UI 边界（代码审查裁定）**：作者侧站点技能 UI 在 MVP 只覆盖「首次入库并提交」（两段式第二段失败时弹窗保留「重试提交」，不重复建草稿）；业务驳回后作者可修正项目源目录重新走该入口建新草稿，原草稿保留待查；驳回草稿复用入口与站点技能迭代的作者侧界面列入 M2，MVP 迭代（发起/提交/放弃）通过既有作者 HTTP 迭代端点完成。
- Q: 站点技能资产化的 MVP 应交付到哪一层，治理台界面与存量迁移清理是否必须纳入 MVP？ → A: MVP 为 P1 后端闭环（US1–US3 + legacy 过渡：类型/生命周期/校验/发布存储/运行时解析与可见性/`_site_skill` 下发）；治理台站点技能 UI（US4）与存量导入清理（US5）列为 M2，不阻塞 MVP 验收。
- Q: MVP 中作者提交站点技能草稿需要提供怎样的入口？ → A: 复用现有项目技能提交入口（增加站点技能类型选项/按钮）+ 扩展 `POST /openhive/assets/draft` 支持 `type=site_skill`；不新建在线编辑器。
- Q: 普通用户的 AI 资产中心是否需要展示站点技能资产？ → A: 仅治理台/审核管理列表展示与筛选；普通 AI 资产中心浏览不展示，不参与收藏/项目启用/自动送达。
- Q: MVP 上线时，存量 sites/ 文件与资产库并存应如何处理？ → A: MVP 默认开启 legacy 回退：同 id 已发布资产优先并告警，无资产时回退读取旧 `sites/` 文件；存量导入与关闭/移除 legacy 放 M2。
- Q: MVP 不包含治理台站点技能 UI 时，审核发布应通过什么入口完成？ → A: 复用现有资产/治理 HTTP API 完成提交、业务审核、技术发布与流转（含权限、审计、通知）；M2 再补治理台站点技能 UI，不要求运维直接改库。

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 作者提交站点技能并走审核发布 (Priority: P1)

作者在项目中维护一份站点技能文档（现有 7 字段 frontmatter + 正文），在 openhive 资产/治理入口选择 `site_skill` 类型提交草稿；业务管理员核对入口、页面指纹、字段语义、禁止事项与写按钮映射后通过业务审核；系统管理员完成技术发布，站点技能进入发布目录并对读者生效。内容不合法、路径越界或系统标识冲突在提交/发布阶段被拒绝，且拒绝不产生脏草稿或半发布状态。

**Why this priority**: 没有可用的「草稿 → 审核 → 发布」链路，站点技能无法安全上线，后续运行时可见性也失去来源。

**Independent Test**: 用资产服务与 HTTP 接口夹具（PGlite + 临时资产根）提交合法/非法站点技能，走完 `draft → in_review → pending_tech → published`，断言状态、发布目录、校验拒绝与错误码、以及拒绝时零副作用。

**Acceptance Scenarios**:

1. **Given** 作者在项目目录内提供合法站点技能 `SKILL.md`（7 字段齐全、`id` 合法），**When** 提交 `type=site_skill` 草稿并完成提交审核、业务审核、技术发布，**Then** 资产生成 `site_skill` 记录并最终为 `published`，发布目录中出现对应站点技能内容，全过程可追溯审核动作。
2. **Given** 站点技能缺少字段、字段类型错误、`id` 含非法字符或文件超过大小上限，**When** 创建草稿或提交审核，**Then** 请求被拒绝并返回可读原因，资产表与草稿目录零新增。
3. **Given** 源目录在项目外、路径穿越或符号链接指向项目外，**When** 创建草稿，**Then** 请求被拒绝且不复制任何文件。
4. **Given** 已存在一个活跃状态（审核中/待发布/已发布/迭代中）站点技能使用 `id=foo`，**When** 另一站点技能以相同 `id` 提交审核或发布，**Then** 被拒绝并提示系统标识冲突；该冲突资产不进入审核/发布状态。
5. **Given** 站点技能处于 `iterating`，**When** 作者在迭代内容中修改 frontmatter `id`，**Then** 提交迭代被拒绝，原发布内容保持不变。

---

### User Story 2 - 运行时按已发布资产提供站点技能 (Priority: P1)

AI 在浏览器自动化会话中调用 `list_systems`、`get_site_skill` 或触发需要站点技能的浏览器工具时，系统只从已发布（或迭代中旧发布版本）且当前用户可读的站点技能资产中解析；草稿、审核中、待发布、下线、归档内容不可见。返回 `list_systems`、`get_site_skill` 与下发给本机助手的 `_site_skill` 字段与现有行为保持一致，桥侧禁止事项硬拦继续生效。

**Why this priority**: 运行时的数据来源与可见性是审核发布产生实际价值的出口；不可见性规则错误会导致未审核内容进入真实浏览器操作。

**Independent Test**: 以 PGlite + 临时资产根构造不同状态与可见范围的站点技能，用不同用户身份调用站点技能解析接口/MCP 工具与派发字段构造，断言可见集合、读取内容与 `_site_skill` 字段完全符合状态与授权规则。

**Acceptance Scenarios**:

1. **Given** 站点技能已发布且当前用户可读，**When** 调用 `list_systems`，**Then** 返回其 `id` 与 `name`；**When** 调用 `get_site_skill`，**Then** 返回原文内容。
2. **Given** 站点技能处于 `draft`、`in_review`、`pending_tech`、`offline` 或 `archived`，**When** 调用 `list_systems` / `get_site_skill` / 派发浏览器工具，**Then** 该站点技能不出现在列表、读取返回未找到、下发不携带其 `_site_skill`。
3. **Given** 站点技能已发布并配置了 `entry_urls/page_fingerprint/auth_signals/forbidden/writes`，**When** 调用带 `system` 的浏览器工具，**Then** 下发给桥的 `_site_skill` 仍只包含上述 5 个字段且内容与资产发布版本一致。
4. **Given** 站点技能处于 `iterating`，**When** 用户在迭代发布前调用读取/派发，**Then** 仍返回旧发布版本；**When** `publish_iteration` 完成后下一次调用，**Then** 返回新版本；**When** `abort_iteration`，**Then** 保持旧版本。
5. **Given** 站点技能处于 `offline` 或 `archived`，**When** 下一次调用 `list_systems` 或派发工具，**Then** 立即不可见且不再携带其 `_site_skill`，无需重启内核。

---

### User Story 3 - 站点技能按资产可见范围隔离 (Priority: P1)

站点技能发布时选择全局、部门或指定人员可见范围。运行时只向有权读取该资产的用户提供系统列表、原文读取与 `_site_skill` 下发；其他部门或未被授权的用户看不到也不能读取。个人范围资产不可发布，不会出现在运行时；v1 不涉及项目级启用。

**Why this priority**: 不同单位的业务系统与操作权限不同，未授权用户不能看到或操作其系统规则，这是多租户隔离的硬要求。

**Independent Test**: 构造全局/部门A/部门B/指定人员四类可见性的已发布站点技能与不同用户身份（含授权行），断言 `list_systems`、`get_site_skill` 与派发字段构造均按授权放行或拒绝；断言 `personal` 发布被拒绝。

**Acceptance Scenarios**:

1. **Given** 站点技能以 `global` 发布，**When** 任意已登录用户调用读取，**Then** 可见可读。
2. **Given** 站点技能以 `department` 发布给部门 A，**When** 部门 A 用户调用，**Then** 可见可读；**When** 部门 B 用户调用，**Then** 列表不可见且读取返回未找到。
3. **Given** 站点技能以 `targeted` 发布并授权给用户甲，**When** 用户甲调用，**Then** 可见可读；**When** 未授权用户乙调用，**Then** 不可见且不可读。
4. **Given** 作者选择 `personal` 可见范围创建/发布站点技能，**When** 尝试发布，**Then** 发布被拒绝且不产生运行时可用条目。
5. **Given** 同一用户同时有普通技能资产与站点技能资产，**When** 查询站点技能与普通技能各自入口，**Then** 站点技能只出现在浏览器站点技能解析结果中，不出现在普通技能列表/项目技能启用/自动送达候选中。

---

### User Story 4 - 治理台展示与审核站点技能资产 (Priority: P2)

治理台资产列表可识别、筛选 `site_skill` 类型；审核/发布人员在资产详情中能查看系统标识、入口 URL、页面指纹、认证信号、禁止项、写映射与正文预览，并按既有角色权限执行业务审核、技术发布、驳回、迭代、下线、归档操作。

**Why this priority**: 审核人员需要看懂站点技能内容才能负责审核；但它是管理界面体验，可在核心生命周期与运行时闭环之后补齐。

**Independent Test**: 挂载治理台资产列表/详情组件与治理资产 API 夹具，断言 `site_skill` 类型标签/筛选、字段摘要与正文展示、审核发布按钮按角色可用，并调用对应资产流转接口。

**Acceptance Scenarios**:

1. **Given** 资产库中存在 `site_skill`、`skill`、`mcp` 资产，**When** 打开治理台资产列表并按 `site_skill` 筛选，**Then** 只展示站点技能资产并带「站点技能」类型标签。
2. **Given** 审核人员打开站点技能资产详情，**When** 查看详情，**Then** 可见 `id`、`name`、入口 URL、页面指纹、认证信号、禁止项、写映射与正文预览。
3. **Given** 站点技能处于 `in_review` / `pending_tech` / `published`，**When** 有权限的业务管理员/系统管理员执行对应审核、驳回、发布、迭代、下线、归档操作，**Then** 操作按既有资产流转规则生效并记录审计。
4. **Given** 发布前存在同 `id` 的活跃站点技能，**When** 技术人员尝试发布，**Then** 界面/接口返回系统标识冲突提示，发布不生效。

---

### User Story 5 - 存量站点技能平滑迁移并移除双来源 (Priority: P2)

升级后过渡期内，现有文件系统中的站点技能文件继续可用，同时资产库中的已发布站点技能优先；管理员通过资产流程导入并发布存量站点技能后，关闭旧文件回退并清空旧目录，最终仅由资产库提供站点技能。

**Why this priority**: 保证现有试点不中断，同时避免长期存在两套真相；可在核心链路可用后完成迁移收尾。

**Independent Test**: 用同一 `id` 分别在临时资产根发布资产与放置旧文件，断言资产优先并记录告警；无资产时回退旧文件；关闭 legacy 开关后旧文件不再被读取；模拟存量文件发布后列表/读取仅来自资产。

**Acceptance Scenarios**:

1. **Given** 资产库与旧 `sites/` 目录存在同一 `id` 的站点技能，**When** 运行时解析，**Then** 使用资产库发布版本并记录冲突告警，不混合两处内容。
2. **Given** 旧 `sites/` 存在某站点技能而资产库尚无同 `id` 记录，且 legacy 回退开启，**When** 运行时解析，**Then** 仍可读到旧文件内容并记录 legacy 来源告警。
3. **Given** legacy 回退关闭或旧文件已移除，**When** 运行时解析仅存在于旧目录的站点技能，**Then** 不可见/不可读。
4. **Given** 管理员将存量 `sites/<id>.md` 内容通过草稿/审核/发布导入资产库，**When** 完成发布并清理旧文件，**Then** 运行时列表、读取与 `_site_skill` 下发均来自资产发布版本。
5. **Given** 通用系统技能 `browser-automation` 仍位于系统技能目录，**When** 执行上述迁移，**Then** 通用系统技能不受影响且不进入站点技能资产列表。

---

### Edge Cases

- 站点技能发布目录中的文件被意外删除或内容被改坏：`list_systems` 跳过该资产并告警；`get_site_skill` 返回可读错误；浏览器工具派发站点技能时沿用「告警并按无技能继续」的 fail-open 行为，不阻断普通页面工具。
- 站点技能处于 `iterating` 时用户读取：必须仍看到旧发布版本，不能因状态不是 `published` 而消失；`publish_iteration` 失败回滚后继续保持旧版本。
- 站点技能处于 `offline` 时再次上线：仍需通过技术发布校验与 `id` 唯一检查；期间 id 被保留，不能提交同 id 新资产。
- `archived` 后释放 `id`：允许后续新建同 id 站点技能，但历史归档资产仍可查询且不进入运行时。
- 同一资产的可见范围从 `global` 改为 `department` 或反之：发布目录与运行时可见性按变更后范围生效；旧范围目录不得继续被读取（沿用资产迭代/发布约束）。
- 站点技能文件的 `entry_urls` 含非 `http/https` 绝对 URL（如 `ftp://`、`javascript:`、相对路径）：拒绝于草稿/发布校验，不进入运行时；其余列表字段为空数组沿用现有 `parseSiteSkill` 语义允许（与 FR-002 / FR-024 及 028 既有测试一致）。
- 未登录/身份缺失调用 `list_systems`、`get_site_skill`：保持现有身份门拒绝行为，不泄露资产存在性。
- 无本机助手在线时调用 `list_systems` / `get_site_skill`：仍可本地读取已发布站点技能，不要求桥在线；派发浏览器工具则按现有未配对/离线逻辑拒绝。
- 站点技能内容较大或大量站点技能：受单文件大小上限约束，运行时每次按当前资产读取，不使用过期进程内缓存。
- 旧文件与资产库双存在且导入过程中资产草稿/审核中未发布：运行时仍按「资产库无已发布版本则回退旧文件」处理，直到资产发布后才切换。
- `site_skill` 出现在普通技能相关接口（列表、启用、自动送达、内核扫描）中：必须被排除，不能产生链接、启用记录或内核加载。
- 普通 `skill` 的保留名检查不应误拒站点技能（即使 frontmatter `name` 与保留名相同，`id` 合法即可按站点技能规则处理）。

## Requirements *(mandatory)*

### Functional Requirements

#### 资产类型与内容

- **FR-001**: 系统 MUST 提供独立的 `site_skill` 资产类型（显示标签「站点技能」），支持治理台/审核管理列表的列表、详情与类型筛选；普通 AI 资产中心浏览列表 MUST NOT 展示站点技能资产；MUST NOT 以 `type='skill'` 替代。
- **FR-002**: 站点技能内容 MUST 继续使用现有 7 字段 frontmatter（`id/name/entry_urls/page_fingerprint/auth_signals/forbidden/writes`）+ 自由正文；系统 MUST 以现有 `parseSiteSkill` 规则作为唯一校验来源，未知字段、缺字段、字段类型错误或非法 `id` 均拒绝；`entry_urls` 的每一项 MUST 是 `http/https` 绝对 URL（其余列表字段允许空数组）。
- **FR-003**: 系统 MUST 为 `site_skill` 维护规范系统标识（frontmatter `id`）并保证其在活跃状态（`in_review / pending_tech / published / iterating / offline` 中占用；`archived` 释放）内唯一；冲突时 MUST 拒绝提交/发布并返回明确冲突错误。
- **FR-004**: 站点技能文件 MUST 受单一大小上限约束（设计建议 64 KiB），在草稿创建、提交审核、发布与迭代提交时 MUST 一致校验；超过上限拒绝且不改变资产状态或发布目录。
- **FR-005**: 站点技能 `id` 在迭代期间 MUST 不可变；提交迭代时若 frontmatter `id` 与资产规范系统标识不一致，MUST 拒绝且旧发布版本保持可用。

#### 草稿、审核与发布

- **FR-006**: 现有资产草稿提交流程 MUST 支持 `type=site_skill`：沿用项目内源目录 + `SKILL.md` + 资产表单字段（名称/描述/分类/可见范围），并在现有项目技能提交入口提供站点技能类型选项/按钮（不新建在线编辑器）；草稿创建前 MUST 完成源目录边界（源目录不能是项目根、含符号链接真身与整树无符号链接）校验与 `parseSiteSkill` 校验；任何拒绝 MUST 发生在复制/建库之前，失败时零副作用；普通 `skill` 的既有源目录处理保持回归不变。
- **FR-007**: `site_skill` MUST 复用现有 Skill 的 7 状态生命周期与审核角色/动作（`submit_review`、`approve_business`、`reject_business`、`publish_tech`、`start_iteration`、`submit_iteration`、`abort_iteration`、`publish_iteration`、`take_offline`、`bring_online`、`archive`）；`mcp` / `knowledge_base` 仍不支持该生命周期。
- **FR-008**: 提交审核与技术发布 MUST 再次校验 pending 内容合法性、大小上限与规范系统标识冲突；发布 MUST 使用现有「文件先、元数据后」与失败回滚机制；校验失败 MUST 不发布、不破坏既有发布版本。
- **FR-009**: 站点技能发布目录 MUST 按现有资产可见范围布局：全局 `<assets>/global/site-skills/<assetId>/SKILL.md`、部门 `<assets>/dept/<department>/site-skills/<assetId>/SKILL.md`、指定人员 `<assets>/targeted/site-skills/<assetId>/SKILL.md`；草稿/待审/归档目录沿用既有资产目录约定。
- **FR-010**: `site_skill` MUST NOT 被当作普通 Skill 参与内核 skill 扫描、项目技能启用、技能自动送达、生成项目 skill 链接或出现在普通 AI 资产中心浏览列表；普通 Skill 行为 MUST 保持回归不变。
- **FR-011**: `personal` 可见范围的站点技能 MUST 不可发布（沿用资产服务对个人资产发布的拒绝规则），运行时亦不得出现个人站点技能。

#### 运行时读取与下发

- **FR-012**: `list_systems` MUST 只返回当前用户可读且处于 `published` 或 `iterating`（提供旧发布版本）状态的站点技能资产摘要；`draft / in_review / pending_tech / offline / archived` MUST NOT 出现。
- **FR-013**: `get_site_skill` MUST 使用与 `list_systems` 相同的状态与用户可见性判据读取已发布站点技能原文；不存在、不可见或状态不可用时 MUST 返回统一「未找到」类结果，不泄露资产存在性。
- **FR-014**: 浏览器工具派发时的 `_site_skill` 字段构造 MUST 使用与 `list_systems` / `get_site_skill` 相同的解析器与可见性判据；下发给本机助手的字段 MUST 仍仅包含 `entry_urls / page_fingerprint / auth_signals / forbidden / writes`。
- **FR-015**: 站点技能可见性 MUST 遵循资产授权：`global` 对所有已登录用户可见；`department` 仅同部门可见；`targeted` 仅授权用户可见；运行时判据 MUST 复用现有资产可读判据，不得新写第二套规则。
- **FR-016**: 发布、迭代发布、下线、归档 MUST 在下一次浏览器工具调用生效，无需重启内核；`iterating` 期间 MUST 继续提供旧发布版本，`publish_iteration` 后 MUST 提供新版本，`abort_iteration` 后 MUST 保持旧版本。
- **FR-017**: 站点技能发布文件缺失或内容非法时，运行时 MUST 按失败隔离处理：列表跳过并告警、读取返回可读错误、派发站点技能按现有 fail-open 策略告警并继续普通工具调用，不得阻断无关浏览器操作。
- **FR-018**: `list_systems` 与 `get_site_skill` 本地只读行为 MUST 保持无需本机助手在线；未配对/离线时派发浏览器工具仍按现有错误路径处理。

#### 治理与迁移

- **FR-019**: 治理台资产列表 MUST 支持 `site_skill` 类型标签与筛选；资产详情 MUST 可查看系统标识、入口 URL、页面指纹、认证信号、禁止项、写映射与正文预览。
- **FR-020**: 站点技能的审核、驳回、技术发布、迭代、下线、重新上线、归档 MUST 复用现有资产/治理 HTTP API 与治理角色权限（含审计/通知）；MVP 不要求治理台站点技能 UI，M2 补齐界面；发布前存在活跃系统标识冲突时 MUST 返回明确冲突提示且发布不生效，不要求运维直接改库。
- **FR-021**: 生命周期流转、审核发布 MUST 沿用现有资产审计/通知机制；不得新增第二套通知或绕过审计的站点技能发布通道。
- **FR-022**: 过渡期运行时 MUST 支持 legacy 文件回退且 MVP 默认开启：资产库存在同 `id` 已发布站点技能时资产优先并记录冲突告警；资产库无记录且 legacy 开关开启时可读取旧 `sites/` 文件并记录 legacy 告警；legacy 开关关闭或文件移除后 MUST 不再读取旧目录；存量导入与关闭/移除 legacy 在 M2 完成。
- **FR-023**: 存量站点技能 MUST 可经现有资产流程导入（草稿 → 审核 → 发布）并清理旧文件；通用系统技能 `browser-automation` MUST 继续保留在系统技能目录且不受迁移影响。
- **FR-024**: 浏览器自动化现有能力 MUST 无回归：通用 `SKILL.md` 操作规程、`_site_skill` 协议、桥侧 `forbidden_action` 硬拦、写前确认卡、操作审计与既有测试行为保持不变。

### Key Entities *(include if data involved)*

- **站点技能资产（Site Skill Asset）**：资产库中的 `site_skill` 记录；关键属性：资产 id、规范系统标识 `id`、显示名称/描述/分类/图标/所有者/可见范围、版本、7 状态、发布时间/归档时间、发布目录内容（站点技能文档）。
- **站点技能文档（Site Skill Document）**：站点技能内容；关键属性：7 字段 frontmatter（系统标识、名称、入口 URL、页面指纹、认证信号、禁止项、写映射）+ 正文 Markdown。
- **站点技能解析来源（Site Skill Source）**：按当前用户与发布状态提供站点技能列表/内容/下发字段的运行时读取口；关键判据：资产类型、状态、可见性与授权。
- **资产审核流转记录**：沿用现有资产生命周期事件与通知（业务审核、技术发布、迭代、驳回、下线、归档）。
- **存量站点技能文件**：迁移前的 `sites/<id>.md` 文件来源；仅在过渡期作为 legacy 回退，最终由资产库取代。

## Test-First Contract (TDD) *(mandatory)*

> 本节是硬约束：没有测试证据的实现不算完成。所有条目均可被审计。只为实现设计文档与 FR 覆盖的功能编写测试与实现，不添加未被要求的功能。本 feature 的测试必须先于实现编写并经历「红 → 绿 → 变异」全过程。

- **TDD-001 用例先行**：每条 FR 至少一条自动化用例，用例名 MUST 含 FR 编号（TypeScript 用例标题含 `FR-NNN`）；仓库 MUST 有一条覆盖校验测试/脚本，检查 FR-001..FR-024 在本 feature 自有测试定义名中均有直接覆盖（缺任一即红）；用例 MUST 先于实现编写。
- **TDD-002 先红后绿**：实现前 MUST 运行用例并观察到失败；失败原因 MUST 是「功能缺失」而非环境或夹具错误；MUST 记录命令与失败输出。
- **TDD-003 最小实现**：绿灯只写让当前用例通过的最小实现；MUST NOT 顺手添加设计文档、FR 或 Out of Scope 未覆盖的功能、配置、抽象或额外界面。
- **TDD-004 变异验证**：绿灯后 MUST 故意拆掉 / 改错实现，确认对应用例变红，并记录「拆了哪一处 → 红了哪几条」。至少覆盖：拆掉 `site_skill` 类型支持 ⇒ 生命周期/草稿用例红；拆掉草稿/发布前 `parseSiteSkill` 校验 ⇒ 非法站点技能发布用例红；拆掉活跃 `id` 唯一校验 ⇒ 重复系统标识用例红；拆掉迭代 `id` 不可变校验 ⇒ 迭代改 id 用例红；拆掉发布目录类型映射 ⇒ 发布落点/读取用例红；拆掉运行时状态过滤 ⇒ 草稿/下线/归档可见性用例红；拆掉 `iterating` 旧版本兼容 ⇒ 迭代期间读取用例红；拆掉用户可见性过滤 ⇒ 部门/指定人员隔离用例红；拆掉统一解析器（列表/读取/派发三处之一） ⇒ 一致性与 `_site_skill` 用例红；拆掉 `site_skill` 与普通 Skill 的排除 ⇒ 普通技能列表/自动送达/启用用例红；拆掉 legacy 资产优先逻辑 ⇒ 双来源冲突用例红；拆掉发布/下线实时生效 ⇒ 下一次调用生效用例红。
- **TDD-005 独立测试**：每个用户故事 MUST 有可单独运行的测试入口与夹具；实现 US1/US2/US3 后核心闭环测试 MUST 可独立通过；US4 治理台与 US5 迁移测试不阻塞核心运行时验收，但均须在交付前转绿。
- **TDD-006 测试分层**：
  - **单元**：站点技能解析/大小上限、`site_skill` 生命周期与校验闸、规范系统标识唯一冲突判定、可见性判据、发布目录映射、legacy 优先级判定；治理台类型标签/字段摘要渲染逻辑。
  - **接口/契约**：草稿接口 `type=site_skill` 校验与错误码、提交/审核/发布/迭代/下线/归档流转、错误映射（`bad_request` / `site_id_conflict` / 等）、`list_systems` / `get_site_skill` 返回形状与 `site_skill_not_found` 行为。
  - **集成**：使用 PGlite + 临时资产根 + 测试用户/授权/部门夹具，跑完资产落地到运行时解析全链路：发布目录落点、状态过滤、可见性隔离、迭代发布/中止/下线/归档、`_site_skill` 字段下发一致性、legacy 回退与关闭、`site_skill` 不进入普通技能启用/自动送达/内核扫描。
  - **前端组件**：治理台资产列表 `site_skill` 标签/筛选、详情字段摘要/正文预览、角色按钮可用性与发布冲突提示；测试使用离线夹具，不依赖真实网络。
  - **真栈验收（端到端）**：真栈上以管理员走通提交/业务审核/技术发布，普通用户会话中 `list_systems` 可见、`get_site_skill` 可读、`open_page` 收到 `_site_skill`；迭代发布新禁止项下一次调用即生效无需重启内核；下线后列表/派发立即消失；存量文件迁移后旧目录清理仍可读。真栈验收结果 MUST 如实记录；未跑项写「未跑」，MUST NOT 以单测/桩冒充。
- **TDD-007 断言口径**：MUST 断言行为结果与结构化字段（资产类型/状态/版本、发布目录与文件内容、规范系统标识冲突结果、运行时列表项、读取内容、`_site_skill` 5 字段、错误码/拒绝结果、授权隔离结果、普通技能入口结果为 0、legacy 来源优先级）；UI 断言仅限设计明确的固定标签（如「站点技能」）；MUST NOT 依赖 AI 自由文本或内部实现细节。
- **TDD-008 测试隔离与无外部依赖**：单元/接口/集成/组件测试 MUST 使用临时资产根、PGlite 或夹具，MUST NOT 读写真实 `D:\assets`、真实远端 PG、真实内网系统或真实本机助手；真栈验收单独列出并如实记录。
- **TDD-009 未跑即未覆盖**：没有实际运行的测试 MUST 在交付说明中写「未跑」，MUST NOT 写成「已覆盖」；真栈/迁移验收缺口 MUST 如实记缺口表。
- **TDD-010 缺陷回归**：每修一个缺陷，MUST 先补一条会红的回归用例，再修到绿。

### 用户故事 → 独立测试映射

| 用户故事 | 独立测试入口 | 级别 | 关键 FR |
|---|---|---|---|
| US1 草稿/审核/发布 | 临时资产根 + PGlite + HTTP 夹具：合法/非法内容、路径边界、冲突、迭代改 id、发布目录与拒绝零副作用 | 单元 + 接口 + 集成 | FR-001～FR-011 |
| US2 运行时读取 | PGlite + 临时资产根 + 多状态站点技能：列表/读取/派发一致、状态过滤、迭代/发布/中止/下线/归档实时生效、fail-open | 单元 + 接口 + 集成 | FR-012～FR-018、FR-024 |
| US3 可见性隔离 | 多用户/部门/授权行夹具：global/department/targeted/personal 与普通技能排除 | 单元 + 集成 | FR-010、FR-011、FR-015 |
| US4 治理台 | 治理台组件夹具 + 资产 API 夹具：类型标签/筛选、字段摘要/正文、审核发布动作与冲突提示 | 组件 + 接口 | FR-001、FR-019～FR-021 |
| US5 迁移与清理 | 临时 legacy 目录 + 资产根夹具：资产优先、legacy 回退、关闭开关、存量导入后清理 | 单元 + 集成 | FR-022～FR-024 |
| 真栈验收 | 真栈：提交/审核/发布→用户可见→`_site_skill`→迭代硬拦→下线→迁移清理 | 端到端/人工验收 | FR-006～FR-018、FR-022、FR-024 |
| TDD 审计 | 检查 FR 编号覆盖、红/绿/变异记录与「未跑」声明 | 流程审计 | TDD-001～010 |

> **分期映射**：**MVP（M1 核心闭环）** = P1 后端闭环（US1–US3 + legacy 过渡：`site_skill` 类型/存储/生命周期/校验/运行时资产解析与可见性/`_site_skill` 下发）；**M2 管理体验与收尾** = 治理台站点技能 UI（US4：类型筛选/详情预览）、作者侧站点技能迭代与驳回草稿复用界面、存量迁移导入与 legacy 清理（US5）、真栈全流程验收。US1/US2/US3 为 P1，US4/US5 为 P2；P2 不阻塞 MVP 验收，但必须按设计完成。

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 站点技能走完 `draft → in_review → pending_tech → published` 全流程成功率为 100%（合法内容）；非法 frontmatter、缺字段、非法 `id`、超限文件、路径越界与活跃 `id` 冲突的拒绝率为 100%，且拒绝时 0 条脏资产/脏草稿/半发布目录。
- **SC-002**: 运行时只返回 `published` 与 `iterating` 旧发布版本的站点技能；`draft / in_review / pending_tech / offline / archived` 在 `list_systems`、`get_site_skill` 与 `_site_skill` 下发中出现次数均为 0。
- **SC-003**: 可见性隔离 100%：`global` 全员可见、`department` 仅同部门、`targeted` 仅授权用户；跨部门/未授权用户读取成功次数为 0；`personal` 站点技能发布成功次数为 0。
- **SC-004**: 发布/迭代发布/下线/归档后，下一次浏览器工具调用即按新状态或新内容生效，0 次需要重启内核；`iterating` 期间旧版本可用 100%，`publish_iteration` 后新版本生效 100%，`abort_iteration` 后旧版本保持 100%。
- **SC-005**: `site_skill` 与普通 Skill 完全隔离：普通技能列表、项目启用、自动送达与内核 skill 扫描中出现站点技能的次数为 0；普通 Skill 既有行为回归失败数为 0。
- **SC-006**: 治理台可识别、筛选 `site_skill` 并展示全部 7 字段摘要与正文；有权限角色完成审核/发布/迭代/下线/归档成功率 100%，无权限角色绕过次数为 0；发布冲突提示 100% 准确且不生效。
- **SC-007**: 过渡期双来源行为 100% 符合：同 id 资产优先并告警；无资产时 legacy 文件回退可用；关闭 legacy 或移除旧文件后旧目录提供成功次数为 0；存量迁移完成后运行时列表/读取/下发来自资产库 100%。
- **SC-008**: 运行时下发 `_site_skill` 仍仅含 5 个约定字段且与发布内容一致 100%；桥侧 `forbidden_action` 硬拦、写前确认卡、操作审计既有回归用例 100% 通过。
- **SC-009**: 站点技能发布文件缺失/损坏时列表跳过并告警 100%，读取返回可读错误 100%，派发按 fail-open 继续普通浏览器工具 100%，不出现未捕获异常导致工具崩溃。
- **SC-010**: TDD 证据完整——FR-001..FR-024 每条均有「红 → 绿 → 变异」记录；0 条未跑却声称覆盖；真栈/迁移未跑项如实列入缺口表。
- **SC-011**: 范围守卫：本期明确不做项（项目级站点技能启用、在线编辑器、自动生成、版本 diff、普通 Skill 机制改造、桥协议变更）出现次数为 0。

## Assumptions

- 设计文档 `docs/superpowers/specs/2026-12-24-站点技能资产化-design.md` 是唯一需求来源；设计文档列明为 v1 非目标或后续扩展的内容一律不在本期。
- 现有 AI 资产服务（7 状态生命周期、双关审核、可见性、草稿/发布存储、治理台）可被 `site_skill` 复用；新增类型与规范系统标识字段通过最小迁移扩展，不重构既有普通 Skill 资产行为。
- 站点技能仍由浏览器自动化系统技能 `browser-automation` 承载总操作规程；站点技能只描述单个系统，且格式保持现有 7 字段不变。
- 运行时调用方能取得当前登录用户身份与授权信息（现有浏览器 MCP 身份/会话门已具备）；v1 不引入项目上下文过滤。
- 现有部署资产根 `OPENHIVE_ASSETS_ROOT`、资产根目录布局、迁移运行器与 PGlite 测试夹具可复用；测试使用临时根，不触碰真实资产。
- 存量站点技能（含 `pilot-system` 示例）可在过渡期经 legacy 回退继续工作，最终按资产流程导入并移除旧目录；通用系统技能不迁移。
- 审核人员按现有资产角色（业务管理员、系统管理员）与审核权限执行站点技能审核发布；通知与审计沿用现有资产机制。

## Out of Scope (v1)

以下为本期明确不做（源自设计文档 §2 / §3）：

- 站点技能按项目/专案启用（`list_systems` 项目上下文与站点级启用关系）；
- 站点技能在线富文本编辑器/可视化表单编辑器、自动生成或爬取；
- 站点技能版本 diff 对比视图、审核变更对比界面；
- 站点技能模板/导入导出与资产复用统计；
- 普通 Skill 的项目启用、自动送达、内核扫描机制改造；
- 作者侧站点技能迭代界面与驳回草稿复用入口（MVP 迭代走既有作者 HTTP API；驳回后重新走提交入口建新草稿）；
- 本机助手协议、`_site_skill` 下发字段、桥侧 `forbidden_action`、写前确认卡与操作审计结构改造；
- 通用系统技能 `browser-automation/SKILL.md` 迁移进资产库；
- 独立站点技能分类与审核清单模板之外的额外管理功能。
