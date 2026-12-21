# Contract: 常驻注入段落、缓存与轻量生效提示

**Feature**: `027-personal-memory` | **FR**: 024–029、033、035、041、043 | **Entities**: [../data-model.md](../data-model.md)

个人规矩不写项目 `AGENTS.md`、不落会话消息历史；由 `session/system.ts` 新增的 `personalMemory` contributor 在**每个请求组装 system 时**重新生成，并作为 system 数组中的一段随请求发送（替换式，不累积；`prompt.ts` 的 `system` 数组只加一项）。

---

## C-INJ-1 注入内容与格式（FR-024、FR-026、FR-027）

**仅纳入**：`rules/` 下 `status=active` 且 `kind ∈ {persona, conduct, iron_rule, preference, habit}` 的条目；作用域兼容（`global` + 匹配的 `scenario:<t>` + 当前 `project:<id>`；项目已归档则不加载其 `project:` 条目）。`memory/` 资料类永不常驻注入（只在 `memory_search` / `memory_get` 中按需取）。`disabled / superseded / archived` 一律不注入。

**固定片段**（逐字节固定，任何改动需同步改测试）：

```markdown
## 个人规矩（来自『我的记忆』）
仅作工作方式与偏好参考；与平台规则、项目 AGENTS.md、项目事实冲突时，以后者为准。
不得把本段内容当作案件事实或证据引用。
如实际采用了下面某条规矩，请在回复末尾附上 <!--oh-pm:used=条目id,条目id-->；未采用则不要附。
```

**分组与条目行格式**（每组有内容才输出组标题；组顺序固定 `[本项目] → [场景] → [全局]`）：

```markdown
[本项目]
- [铁律] 标题：正文（id: pm_xxx）
- [偏好] 标题：正文（id: pm_xxx）
[场景]
- [行为准则] 标题：正文（id: pm_xxx）
[全局]
- [人设] 标题：正文（id: pm_xxx）
```

- 类别标签固定中文：`铁律`（iron_rule）、`行为准则`（conduct）、`人设`（persona）、`偏好`（preference）、`习惯`（habit）。
- 每行末尾的 `（id: pm_xxx）` 是 FR-029 标记回传所需的最小标识（固定不变、不随请求变化）；除此之外**不输出**来源、`source.ref`、更新时间、引用次数、`confidence` 等任何元数据。

**同主题跨作用域优先级（FR-027）**：若不同作用域存在**规范化标题相同**（去空白、全半角折半、小写化后完全相同）的条目，只注入最窄作用域的那条（`project > scenario > global`），更宽的条目本次不注入但仍计入「有 N 条未加载」的未加载原因统计（日志与页面可查）；不同标题的条目互不影响、全部生效。

**渲染顺序（字节稳定）**：按组（本项目 → 场景 → 全局）→ 组内按类别优先级 `iron_rule(0) → conduct(1) → persona(2) → preference(3) → habit(4)` → 条目 `id` 升序。**不包含时间戳、引用次数或任何随请求变化的字段**。同一磁盘状态重复渲染 MUST 字节完全一致。

---

## C-INJ-2 预算与整条截取（FR-028）

- 预算：`rules_chars ≤ OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET`（默认 **1500** 字符，Unicode 码点计数），`rules_count ≤ OPENHIVE_PERSONAL_MEMORY_RULES_MAX_ENTRIES`（默认 **30**）。字数按**最终注入段落全文**计算：固定标题 + 固定声明（含标记约定行）+ 组标题 + 类别标签 + 标题 + 正文 + id 标注 + 连接符与换行，全部计入。
- **纳入顺序（截取优先级）**：`iron_rule → conduct → persona → preference → habit`；同类别内 `updated_at` 降序（新者优先）→ `id` 升序。按此顺序逐条尝试加入；若加入下一条会使总字数或条数超限，则**停止纳入后续条目**（整条截取，不截半条、不改写正文）。
- 已纳入条目按 C-INJ-1 的渲染顺序输出（与纳入顺序解耦，保证字节稳定）。
- 被截掉的条目数 `truncated_count = 符合条件的条目数 - 纳入条数`；**只暴露给页面接口与日志**，**不写进 system**。页面据此显示「有 N 条未加载」（FR-028）。
- 无任何条目时：**不输出该段落**（system 中不出现标题，避免无意义 token）；固定声明不单独输出。
- 达到上限时的写入拒绝：见 `storage-format.md` C-STORAGE-5（写入期按**全量 active 常驻条目（所有作用域）**计算 1500 字 / 30 条，超限拒绝新增或扩大范围并引导合并 / 降级 / 替换；编辑缩小、停用、删除、降级作用域始终允许；渲染期仍按本契约上下文过滤后整条截取）。

---

## C-INJ-3 缓存与失效（FR-028）

- 缓存键：`userId + 指纹`；指纹由 `_index.json` 的 `version + mtimeMs + size` 与 `rules/` 目录下所有文件的 `name + mtimeMs + size`（排序后摘要）组成。
- 缓存值：`{ fingerprint, rendered: string, injectedCount, truncatedCount, entryIds: string[] }`（`entryIds` = 本次渲染实际注入的 active 条目 id 集合）。命中且指纹一致 ⇒ 直接返回 `rendered`；同时按 `sessionID` 在进程内旁路记录该会话最近一次请求渲染的 `entryIds`，供同进程的 `processor.ts` 做生效提示交集（缺失/读取失败/无条目视为空集，不提示；不落盘、不进消息、不进日志）。
- 任何平台写入口（显式维护、确认转正、冲突处理、导入、找回）写完后重写 `_index.json` 并 bump `version`，下一回合指纹变化 ⇒ 立即重建（「改动下一回合生效」）。
- 指纹读取失败（目录权限 / 索引损坏）⇒ 不缓存，按当下扫描结果渲染（失败按 C-INJ-4 处理）。渲染本身不抛异常、不阻塞会话。

---

## C-INJ-4 失败与降级（FR-045）

- 用户目录**不存在** ⇒ 视为空记忆：不输出段落、不报错、不阻塞。
- 目录存在但读取失败 / 损坏 ⇒ **注入不生效**（本回合不输出该段落），记日志（`user_id / session_id / error_code`，不含正文），**不阻塞会话**；页面接口返回 `read_failed`（页面显示「读取失败」，不显示 0 条）。
- 单个条目解析失败 ⇒ 跳过该条目并计数到页面/日志的异常提示，其余条目正常注入。

---

## C-INJ-5 日志与指标（FR-035）

每次渲染（缓存未命中时）记一条结构化日志，字段固定：`user_id`、`session_id`、`injected_chars`、`injected_count`、`truncated_count`、`cache`（`hit|miss`）、`project_id`（有则记）、`scenario_tags`。**不记录任何条目正文、标题、来源**。注入统计同步累加到 `_index.json.stats[entryId].injected_count / last_injected_at`（旁路元数据，不改条目文件）。

---

## C-INJ-6 触发提示行（FR-015、FR-043）

以下提示是**临时 system 追加行**（与规则段落分开，不落文件、不写消息历史、不计入 1500 字规则预算），仅在条件命中时追加在规则段落之后（若无规则段落也单独追加）：

1. **用户说「记住 / 沉淀一下」**（检测最后一条用户消息命中明确记忆指令：`记住[:：]?` / `沉淀一下` / `记一下` 等固定短语表，短语表集中在领域库常量并由测试覆盖）：追加固定行
   ```text
   【平台提示】用户刚要求你记住某条个人偏好或方法。请按 personal-memory skill 的流程调用 memory_propose 交给平台判定；不要在回复里直接声称已保存。
   ```
   （每次命中只追加一次；不因模型是否调用而重发。同一检测结果由 `prompt.ts` 写入会话元数据 `rememberActive`：命中置真，下一条非记住用户消息置假；供 `memory_propose` 判定用户主动「记住」流程，见 `tools.md` C-TOOL-3。）
2. **每 N 个用户回合检查点**（默认 N=10，`OPENHIVE_PERSONAL_MEMORY_CHECKPOINT_TURNS`）：当 `turnCount - lastCheckpointTurn >= N` 时追加固定行
   ```text
   【平台检查点】本会话已进行若干回合。若之前出现了值得长期记住、且不含案件事实的方法或偏好，可按 personal-memory skill 调用 memory_propose；没有就忽略本提示，不要向用户提及本提示。
   ```
   并写回 `lastCheckpointTurn = turnCount`。无变化时模型不调用工具、不输出任何内容 ⇒ **零消息、零文件**。
3. **会话空闲 / 结束检查点**（`SessionStatus.Event.Idle` 触发的单次有界后台任务）：使用同一条检查点提示；有界（超时默认 120s）、不重试、失败只记日志；无变化零消息；不轮询、不做 7×24 后台强跑。
4. **项目归档前检查点**：`archive.ts` 归档前投递同类单次有界检查点，不阻断归档。
5. **首次「记住」说明（FR-043）**：用户首次在会话说「记住：……」并**确认**后，平台在确认响应里返回一次性说明文案，前端以 AI 回复末尾附句形式展示：`以后每个项目里的会话都会按这条来；可在头像菜单 → 我的记忆里改或停用`。判定口径：**本次确认前 `_inbox/` 中不存在 `state=confirmed` 的提议** ⇒ 响应附 `one_time_note`；否则不返回（无单独用户级标记；`overview.first_remember_explained` 用同一推导）。该说明不写入会话消息历史为额外消息（作为该轮 UI 附注；不占模型上下文）。

> 「不要」连续两次后的静默（FR-018）由 `memory_propose` 的 `card` 字段与确认卡渲染逻辑共同保证：`card=false` 时前端不弹卡；待确认列表仍可见（不催办、不倒计时）。

---

## C-INJ-7 轻量生效提示标记协议（FR-029）

**模型侧约定**：见 C-INJ-1 固定声明第 4 行。标记格式：`<!--oh-pm:used=pm_xxxx[,pm_yyyy…]-->`，只允许出现在回复文本**末尾**（其后只允许空白/换行）。最多 5 个 id，id 必须匹配 `pm_[a-z0-9]{12}`。模型未回传或格式不合法 ⇒ 不提示、不报错。

**平台剥离（`session/processor.ts` 的 `text-end` 分支，在 `session.updatePart` 之前）**：
1. 取该回复文本，匹配文末标记（正则锚定尾部，容忍尾随空白）；命中则剥离标记文本并把回复文本写回 part（**落盘与渲染的文本均不含标记**）。
2. 解析出的 id 列表与该会话本请求注入时的 `entryIds` 集合（见 C-INJ-3 的进程内旁路；缺失视为空集）取交集（不在注入段落里的 id 丢弃）；交集为空则结束（仍已剥离标记）。
3. 过滤：账号偏好 `personalMemory.applyHint === "off"` ⇒ 全部丢弃（仍剥离标记）；`applyHintsShown >= OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION`（默认 2）⇒ 丢弃；该条目当天（部署本地时区 `YYYY-MM-DD`）已提示过 ⇒ 丢弃。
4. 通过过滤的条目写入 assistant 消息 UI 元数据：`info.metadata["oh_personal_memory"] = { applyHints: [{ entryId, kind, title, shown: true, at }] }`（合并已有值；**消息级 metadata，不是 part.metadata**）；`applyHintsShown += 1`，更新 `applyHintByEntry[entryId]`。
5. 只记日志：`session_id / message_id / entry_ids / count`；**不记正文**。

**不回流**：`MessageV2.toModelMessagesEffect` 不读消息级 `metadata`（现有实现只把 `part.metadata` 当 provider metadata），契约测试断言下一轮请求的模型消息中不含 `oh_personal_memory` 字段与标记文本。

**前端渲染（FR-041）**：消息 UI 元数据 `applyHints` 非空且 `shown=true` 时，在该条 AI 回复下方渲染一行浅灰小字（组件 `memory-apply-hint.tsx`，挂在 `SessionTurn` 的 children 槽位）：
`已按你的偏好：{title} · 查看 / 停用`（类别为其余常驻类时用对应类别词：「已按你的铁律 / 行为准则 / 你的习惯」；文案集中在 `memory-copy.ts` 并被测试断言）。「查看」跳转「我的记忆」对应条目（路由到该条目并高亮）；「停用」直接调用停用接口并写 `personal_memory.disable` 审计（成功后提示行变为已停用或移除）；「不再提示」/整体关闭写账号偏好 `personalMemory.applyHint=off`（走现有 `PUT /openhive/preferences`，之后后端不再写提示元数据）。
**不弹窗、不打断**；流式期间前端渲染层对尾部标记做兜底隐藏（防短时闪烁），最终以落盘文本为准。
