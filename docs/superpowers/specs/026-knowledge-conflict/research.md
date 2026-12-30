# Research: 知识冲突提示（026）

**Date**: 2026-12-15 | **Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md)

本文件记录 plan 阶段调研后的技术决定、理由与被否决的替代方案；不含实现代码。

## 1. 落点与共用口径组织

- **Decision**: 在既有 `skills/case-staff/` 与 `skills/personal-work-kb/` 上各自完善，不新增第三个 skill；口径定义放在仓库唯一源头 `docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json`，两个 skill 的 `scripts/lib/conflict_definition.json` 为逐字节薄副本，由 `skills/case-staff/scripts/tests/test_conflict_definition_sync.py` 比对源头与两份副本。
- **Rationale**: 冲突比对是既有流程确认节点的一步，不是独立任务；两个 skill 挂到项目后必须自包含，不能运行时读取仓库文档；各自输入格式不同（Markdown 台账 vs `台账.tsv`/`wiki/`），真正可共用的是口径与记录格式（`LEARNINGS #002-06` 同一前提单一出处）。
- **Alternatives considered**:
  - 新建「知识冲突」skill：需多一份技能启用/发布/挂接资产，模型漏加载就静默不查，且没有自然的用户触发入口；否决。
  - 两个 skill 各写一份定义、不定同步测试：改动不同步会产生同冲突不同判定；否决。
  - 抽共享 Python 包放到跨 skill 路径：违背 skill 自包含与发布边界，且目前只有两个调用方（YAGNI）；否决。

## 2. 脚本结构与职责边界

- **Decision**: 每个 skill 新增一个顶层入口 `scripts/conflicts.py`（子命令 `check` / `resolve`）和 `scripts/lib/conflict_store.py`；不改既有脚本（`closeout.py`、`person_report.py`、`register_docs.py`、`create_page.py`、`lint_kb.py`）的流程逻辑，只在文档既有小节写调用步骤。初始化脚本只增加创建空 `.conflicts.json` 的最小适配。
- **Rationale**: 既有脚本承担资产/列表写入，冲突检查是确认前的独立只读/记录步骤；独立脚本便于单独测试「零 LLM 抽取、干跑零写、损坏拒绝覆盖、原子提交」，也把上游/既有脚本冲突面降到最低。一个顶层入口同时提供两个子命令，避免 KB 包精确测试（顶层脚本数量）和其他精确计数反复改动。
- **Alternatives considered**:
  - 拆 `check_conflicts.py`、`resolve_conflicts.py` 两个顶层脚本：KB 顶层脚本断言与包文件更碎，两者共享 store；合并进同一 `conflicts.py` 更简单；否决。
  - 把冲突逻辑塞进每个既有脚本：破坏既有入口结构、测试与文档精确断言，且失败边界难独立；否决。
  - 让 `closeout.py`/`person_report.py` 直接调用冲突判定：核心既有脚本变复杂且易与上游/既有测试冲突；否决。
- **输入解析**: case 侧只解析自身 Markdown 台账/案件信息/文档 frontmatter 与调用方传入的拟写项 JSON；KB 侧复用 `tsv.py`/`schema.py`/`blocks.py`/`index.py` 读 `台账.tsv`/`wiki/` 页；两 skill 不互相 import。

## 3. 存储、编号与事务

- **Decision**: 项目根 `.conflicts.json`，顶层 `version/project/records`；记录含 `id/status/type/confidence/new_side/old_side/evidence/discovered_at/operation/fingerprint/resolution`，编号 `cf-` + `sha256(project|type|key)[:16]`；`key` 由主体锚点 + 属性 + 旧侧路径/定位 + 规范化双方原句构成；非冲突指纹 `sha256:` 保存于记录并抑制后续相同候选。
- **事务**: 专案 `resolve` 以 `fsops.atomic_write` 写 `.conflicts.json` 与 `变更日志.md`（追加行）成对提交，失败回滚已替换文件；知识库复用 `journal.recover` + 单次 `journal.commit` 同时写 `.conflicts.json`、`log.md` 及选项①的旧 wiki 页「不同说法」。`check` 首次成功也创建空文件（经同一原子提交机制），`--dry-run` 零写入。
- **Rationale**: 设计已定 `.conflicts.json` 为机器单一源，不新增平台 DB；已有 `fsops.atomic_write` / `journal` 是仓库已验证的原子/回滚基础设施，直接复用避免另造事务实现；确定性 key 让同一事实重跑幂等且能抑制重复提示。
- **Alternatives considered**:
  - 依赖平台数据库/新增表：违反宪法 III 与设计非目标；否决。
  - 先写日志再写 JSON（或反之）：失败会「日志写了、数字没变」；否决，必须同一步/单事务。
  - 每次生成随机编号/时间戳编号：重跑重复记录，不幂等；否决。
  - 初始化不创建文件、等第一次有冲突才创建：界面在无冲突工作区无法区分「无冲突」与「读不到」；按 spec FR-034 初始化/首次成功即写空文件（`records: []`）。

## 4. 判定流程与 AI 边界

- **Decision**: 脚本先抽取实体与候选对（姓名/P 编号/身份证/日期/金额/文号/状态），每条必带双方原文片段与出处；硬冲突由脚本直接定级；语义候选仅由会话 AI 按固定结构 `{类型, 双方引用原文, 双方出处, 置信度}` 判定，脚本校验引文必须是候选原文子串且来源匹配，缺任一侧丢弃并 warning；置信映射由 definition 固定，不判断哪边为真，不生成结论改写。
- **Rationale**: 防误报核心是「拿不出双方原文出处的不得报冲突（宁漏勿扰）」；把候选生成与记录全部留在零 LLM 脚本，AI 只做候选对语义判断，便于确定性测试与缺口表如实分层（真实模型判定单列人工冒烟）。
- **Alternatives considered**:
  - AI 自由文本直接产出冲突并写文件：不可校验、不可复现、易误报；否决。
  - 脚本调用外部模型：违反「全程本地/内网、不联网」且 skill 脚本只用标准库；否决。

## 5. 平台展示复用与最小适配

- **Decision**:
  - 横带：复用 `case-alert-entry.tsx` 所在位置、样式 token 与 `session-panel.tsx` `提醒入口` 注入点；`CaseAlertEntry` 增可选 `并列` 样式 prop（默认输出不变；并列态紧凑文案「案件提醒：N / 0 / 失败」+ `TooltipV2` 详情卡）；`case-alert-entry-connected.tsx` 接受 `ai-session-slot.tsx` 传入的 `enablement`，在同一单行统一横带等宽并排渲染案件提醒与新增 `conflict-entry.tsx`；冲突段用 `LoadFileContent`/`LOAD_PROJECT_FILE`（`/file/content` 带项目头）读根 `.conflicts.json`；只数 `待处理 && 须处理`；合法 0 条不渲染；缺失/损坏/失败横带显示「冲突提示：失败」（`TooltipV2` 详情卡说明读取失败，不显示 0），清单页显示「读取失败」；门控复用 `ProjectEnablement.skills()` 按技能名匹配，未加载/未读完不渲染。
  - 中栏：`case-route.ts` 视图表增加 `"conflicts"`；`case-view.tsx` 在 `Show when={props.api}` 之前处理 `conflicts` 分支，新增 `center/case-views/conflicts.tsx`（仿 `alerts.tsx` 的风格、版本守卫、`onCleanup`），不要求 `CaseDetailApi`。
  - 去会话处理：复用 `发到会话(文本, "替换")`/`send-to-session.ts` 的收件口机制与 `会话路径`/`sessionHref` 路由方式；新增可选一次性待预填槽以覆盖跨会话导航后右栏重挂；不自动发送。
  - 重读：复用 `layout-new.tsx` 现有文件事件接线识别 `.conflicts.json` → 模块级冲突变更信号；横带/清单订阅重读，加窗口 focus/可见性兜底；不新增后端事件或轮询；`onCleanup` 版本守卫防迟到覆盖。
- **Rationale**: 宪法 I/V 要求平台只做最小展示、不改右栏 AI 交互、不新增表/账号/接口；仓库已有横带、路由、项目文件读链与跨栏预填接缝，适配比另建组件/接口省改动面且符合既有交互。
- **Alternatives considered**:
  - 新增后端 `/conflicts` API 或平台 DB 表：需要账号/权限/迁移，违反非目标；否决。
  - 把冲突数据塞进 `CaseDetailApi`：冲突页只需读一个小文件，不依赖案件详情/写能力；否决。
  - 新写独立横带/轮询刷新：重复样式与刷新机制，增加上游冲突面；否决。
  - 只改 `session-panel` 加冲突 UI：会侵入右栏 AI 交互并增加上游高频文件改动；否决。
  - 复用 `session-edits.ts` 的 `会话改过` 整份信号作为重读触发：它是「未看见」集合（同一文件再次改动不产生新通知，清圆点才重置），不适合「每次 `.conflicts.json` 变化都要重读」；因此只复用其 `事件改动`/`归一事件路径` 与清空时机，另用轻量版本信号（同文件头所述模块级 signal 模式），否决直接订阅 `会话改过`。
  - 认知演变查询另写冲突查询接口：既有 `catalog_query.py` 已检索摘要页正文，`不同说法` 写在摘要/主题页即可被查到；仅在「查询与写作」回答纪律补一句，否决新增 API。

## 6. 五项 plan 级裁定（对应 spec Assumptions）

| 事项 | 决定 | 理由 / 被否决方案 |
|---|---|---|
| 已定稿 / 已签发 / 已发放文档机械识别 | case 已签发/发放 = `文书/00-文书登记表.md` 对应路径行状态 ∈ `{已签发, 已发放}`（既有 `D_STATUSES`）或文件名匹配既有发放版正则 `^\d{4}-\d{2}-\d{2}-.+-发放版\.md$`；已定稿结论 = `研判/` 文档 frontmatter `status` 或研判索引 A 行状态 ∈ `{已证实, 已排除}`；KB 用 `台账.tsv` live 行 + 既有 `DOC_STATUSES` 与权威序，草稿/已删除不当作既定知识。D 表不可解析则本次比对失败回执，不猜测。 | 复用现有受控状态与命名规则，不新造标记；不靠 AI 猜「是否定稿」。否决「按修改时间/目录猜」。 |
| 操作人身份与项目标识 | 操作人 `--operator` > `OPENHIVE_OPERATOR` > 系统用户名，仅留痕标签；项目标识取已有 `.conflicts.json` 顶层 `project`，首次取 `--project` 或 `basename(realpath(root))`，与已有不一致拒绝写入。 | 防编号漂移与项目串档；不新建账号体系，不做认证断言。否决「每次用路径全名/随机 UUID」。 |
| 横带并列布局与点击区域 | 单行统一横带等宽并排两个独立可点区域（左「案件提醒：N / 0 / 失败」，右「冲突提示：N / 失败」），各经 `TooltipV2` 提供悬停详情卡，共享外框只画一次；计数、刷新、点击互不影响；门控未确认时不渲染冲突段；合法 0 条显示 `冲突提示：0`。 | 位置与样式沿用现有横带；不嵌套按钮避免事件冲突；否决「上下两行」「合并成一个入口」。 |
| 处理后重读触发 | 复用现有文件事件接线（命中 `.conflicts.json`）+ 模块级版本信号；加窗口 focus/可见性兜底；进入清单/切项目必重读；版本守卫防迟到回包。 | 不新增后端推送或轮询；覆盖会话脚本经 bash 写盘无事件与中栏操作两类来源。否决「定时刷新」「只靠手动刷新」。 |
| 「不同说法」重编译时机 | `create_page.py` 编译/更新页面时由会话 AI 把已裁决冲突写入 `不同说法`（source/topic 模板补该节，entity 已有）；①以新为准时 `resolve` 在同一次 journal 事务内更新旧 wiki 页 `不同说法` 并标已被取代；②/③ 不写定论，仅待核/矛盾标记。 | 随页面编译与裁决同步完成，无后台重编译任务；选项②/③ 不污染定论；否决「单独定时任务重编译全部页」。 |

## 7. 本机与仓库测试约束（调研结论）

- Skill 测试为 `unittest`；case 与 KB 的 `test_package.py` 存在精确结构断言：case `SKILL.md` 二级标题、10 份 references、文档精确句；KB 包 <80 文件、`references` 10 份、顶层脚本 11 个（新增 `conflicts.py` 需改断言为 12）、初始化文件 25（新增空冲突文件需改为 26）。因此文档改动只能补既有小节文字，不改标题/文件集合；模板补 `不同说法` 需同步相关测试与文档。
- 根目录 `bun test` 禁止；前端测试在受影响 package 内跑且带 `timeout`（`LEARNINGS` 测试纪律）；`bun install` 后核对 `bun.lock` 防 npmmirror 污染（本方案不新增依赖，预期无需 install）。
- 组件测试避免 `toBeNull()` 假绿（`#013-12`，用布尔或属性断言）；浮层/DOM 仅断言 F 明确固定短语，其余断言结构化字段与状态。
- `/file/content` 现有路由带 `x-openhive-project` 头读取项目内文件，`.conflicts.json` 位于项目根；需在真栈验证可读，无需为读取改后端。
