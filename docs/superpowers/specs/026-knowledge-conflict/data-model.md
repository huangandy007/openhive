# Data Model: 知识冲突提示（026）

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | **Storage contracts**: [contracts/conflict-json.md](contracts/conflict-json.md), [contracts/conflict-definition.json](contracts/conflict-definition.json)

本文件描述持久化记录、候选对、AI 判定结构与状态迁移；字段枚举与提示文案的规范值以 `contracts/conflict-definition.json` 为唯一源头。

## 1. 实体关系

```text
ConflictFile (1) ── contains 0..n ──> ConflictRecord
CandidatePair (0..n) ── script local computation, not persisted ──> ConflictRecord (0..1)
ConflictRecord (1) ── contains 0..1 ──> Resolution
ConflictRecord (1) ── appended to ──> 变更日志.md / log.md (human-readable audit)
ConflictRecord (0..n) ── referenced by ──> wiki 摘要页 / 主题页「不同说法」
```

## 2. ConflictFile（`.conflicts.json`）

路径：`<专案工作区根>/.conflicts.json` 或 `<知识库根>/.conflicts.json`。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `version` | integer | 是 | 当前仅支持 `1`；其它值视为不支持/损坏，拒绝写入与覆盖 |
| `project` | string（非空） | 是 | 项目标识，首次创建后固定；用于确定性编号；规则见 §5 |
| `records` | array<ConflictRecord> | 是 | 冲突记录；无冲突时为 `[]`（合法空态） |

- 文件编码 UTF-8（无 BOM 输出），顶层不得为数组/null/带未知字段的对象。
- 初始化（`init_case.py` / `init_kb.py`）与首次成功 `check`（即使 0 冲突）写入规范空文件：`{"version": 1, "project": "...", "records": []}`；`--dry-run` 不写也不创建。
- 读取时文件不存在、零字节、非法 JSON、`version` 不支持、字段缺失/类型错/未知枚举/重复 `id`/`id` 与重算不符、状态与 `resolution` 不一致，均视为不可用：脚本 fail-closed 拒绝覆盖并提示修复/备份；界面横带显示「冲突提示：失败」、中栏清单页显示「读取失败」。

## 3. ConflictRecord

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 是 | 确定性编号，`^cf-[0-9a-f]{16}$`，算法见 §5；全文件唯一 |
| `key` | string（非空） | 是 | 规范化稳定键，参与 `id` 计算，供校验与排查；构成见 §5 |
| `status` | enum | 是 | `待处理` / `待核实` / `已处理` |
| `type` | enum | 是 | `硬冲突` / `结论矛盾` / `新旧替代` / `重复` |
| `confidence` | enum | 是 | `须处理` / `建议复核` / `重复` |
| `new_side` | Side | 是 | 本次要写入的一侧 |
| `old_side` | Side | 是 | 已有知识的一侧 |
| `evidence` | array<string> | 是（可为空数组） | 来源依据编号（如 `M-023`、`Z-017`、`E-004`、`wiki/摘要页路径`），每条非空 string |
| `discovered_at` | string | 是 | ISO 8601 带时区（如 `2026-12-15T10:30:00+08:00`） |
| `operation` | OperationRef | 是 | 发现于哪次操作；含 `kind`、`label`、`session_id` |
| `fingerprint` | string | 是 | 候选对指纹，形如 `sha256:<64 位十六进制>`；用于「非冲突」抑制；算法见 §5 |
| `resolution` | Resolution \| null | 是 | 未裁决为 `null`；待核实/已处理时非 `null` |

### 3.1 Side（两侧内容）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `path` | string（非空，项目相对路径，`/` 分隔） | 是 | 文件路径；台账行则指向所属台账文件 |
| `location` | string（非空） | 是 | 定位：台账行/编号（如 `P001`、`D-002`）、标题或小节、行号；与 `path` 合成出处 `path#location` |
| `quote` | string（非空） | 是 | 原文片段，必须来自实际内容（候选抽取片段或 AI 回显的候选子串） |

约束：`path` 必须是项目根内相对路径，不得为绝对路径或包含 `..`；`old_side` 不得引用 `材料原文` 以外的未验证内容作为结构化权威（权威序由候选抽取阶段保证）。

### 3.2 OperationRef

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `kind` | enum | 是 | case：`oral_entry` / `z_d` / `person_report` / `closeout_plan` / `stage_board`；kb：`register_docs` / `create_page` |
| `label` | string（非空） | 是 | 面向人的操作名（如 `口述入账确认`、`收口清单确认`） |
| `session_id` | string \| null | 是 | 来自 CLI `--session-id`；脚本拿不到时为 `null`（供界面「去会话处理」优先定位，可退化当前会话） |

### 3.3 Resolution

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `choice` | enum | 是 | `以新为准` / `以旧为准` / `暂存待核实` / `非冲突` |
| `date` | string（`YYYY-MM-DD`） | 是 | 裁决日期（默认本地当天，可由 `--date` 指定） |
| `operator` | string（非空） | 是 | 操作人标识，取值规则见 §5 |
| `note` | string | 是（可为空串） | 备注（`--note`，缺省 `""`） |

- `resolution` 永远表示**最新一次裁决摘要**；历次选择（如先「暂存待核实」后「以新为准」）完整保留在追加式 `变更日志.md` / `log.md` 与知识库页面「不同说法」中。
- 一致性规则：`status=待处理` ⇔ `resolution=null`；`status=待核实` ⇔ `resolution.choice=暂存待核实`；`status=已处理` ⇔ `resolution.choice ∈ {以新为准, 以旧为准, 非冲突}`。

## 4. 状态机

```text
            ┌─ ①以新为准 / ②以旧为准 / ④非冲突 ──> 已处理（终态）
新建（待处理）
            └─ ③暂存待核实 ──> 待核实
                                  ├─ ① / ② / ④ ──> 已处理（终态）
                                  └─ ③ 再次暂存 ──> 待核实（同选择幂等，不重复日志）
```

- 进入 `已处理` 后：同编号重跑 `check` 不回退为待处理；`resolve` 同选择重复执行返回成功且 `changed=false`、不重复写日志；选择不同或记录不存在/未找到返回业务拒绝（退出 1，零写入）。
- 待核实记录在后续既有确认节点再次匹配到同一候选时，只在输出 `existing_pending` 与会话确认清单中提示闭环，不新建第二条记录、不改状态，不做后台监听/定时扫描。
- 「非冲突」记录保留在 `records` 中（状态 `已处理`、`resolution.choice=非冲突`），同指纹候选再次出现时被抑制并作为 `suppressed` 审计返回，不进入会话冲突清单与横带计数。

## 5. 编号、键、指纹与操作人

规范化 `normalize(s)`：Unicode NFKC → 去除首尾空白 → 连续空白折叠为单个空格；路径统一 `/`；比较/哈希使用 UTF-8 字节。

- **key**：`anchor_kind:anchor_id|attribute|old_path#old_location|normalize(old_quote)|normalize(new_quote)`；其中：
  - `anchor_kind`/`anchor_id`：匹配所用主体锚点，如 `person:P001`、`idcard:<号码>`、`doc:D-002`、`page:wiki/entities/张三.md`；
  - `attribute`：比对属性，如 `状态` / `身份` / `身份证号` / `金额` / `时间` / `文号` / `结论` / `文句`；
  - 硬冲突与语义冲突由抽取阶段确定同一锚点与属性。
- **id**：`cf-` + `sha256(project + "|" + type + "|" + key)` 十六进制前 16 位（小写）。同一条记录重跑得到相同 `id`，重复计算不生成第二条。
- **fingerprint**：`sha256:` + `sha256(normalize(new_quote) + "\n" + normalize(old_quote) + "\n" + normalize(old_path) + "#" + normalize(old_location))` 全 64 位十六进制。用于 ④非冲突的候选对复用检测；同一候选对哪怕出现在另一次操作/另一个新文件路径，只要双方原句与旧侧出处一致即命中抑制。
- **project**：优先已有 `.conflicts.json` 顶层 `project`；文件不存在时取 CLI `--project`（若非空）否则 `basename(realpath(root))`。已有文件与传入 `--project` 不一致 → `project_mismatch`（退出 1，零写入）。
- **operator**：`--operator` > 环境变量 `OPENHIVE_OPERATOR` > 系统用户名（`getpass.getuser()` / `USERNAME`）；均为空时字面量 `unknown`。仅作留痕标签，不做认证断言。

## 6. 判定相关瞬时模型（不单独持久化）

### 6.1 CandidatePair（`check` 输出 / 无 LLM 生成）

| 字段 | 类型 | 说明 |
|---|---|---|
| `candidate_id` | string | `cp-` + 确定性哈希（同冲突 id 思路，前缀 `cp-`），供测试/定位 |
| `anchor` | `{kind, id}` | 实体锚点（姓名/P 编号/身份证/日期/金额/文号/状态等） |
| `attribute` | string | 比对属性 |
| `mode` | `"hard"` \| `"semantic"` | 硬冲突由脚本直接定级，无需 AI；语义候选交 AI |
| `new_side` / `old_side` | Side | 双方原文片段与出处（文件路径 + 定位 + 原文） |
| `evidence` | array<string> | 来源依据编号（M/Z/E/摘要页等） |
| `hard` | object \| null | `mode=hard` 时含 `type`（`硬冲突`）、`confidence`（`须处理`）、`reason`（机械比对差异摘要） |

- 每条候选必须同时具备非空 `new_side.quote/old_side.quote` 与 `path/location`，并满足权威序抽取；否则不产出候选（宁漏勿扰）。
- 候选生成零 LLM、零网络；`--judgments` 未提供时 `check` 只输出候选，不写 `.conflicts.json`。

### 6.2 Judgment（AI 固定结构输入给脚本校验）

```json
{
  "类型": "结论矛盾",
  "双方引用原文": { "本次": "张三（P001）不涉案", "已有": "P001 状态=嫌疑人" },
  "双方出处": { "本次": "研判/...md#结论", "已有": "台账/人员台账.md#P001" },
  "置信度": "高"
}
```

- 键固定且不得缺：`类型`、`双方引用原文`、`双方出处`、`置信度`；每侧 `本次`/`已有` 均须非空字符串。
- `类型`（AI 语义判定）仅接受 `结论矛盾` / `新旧替代` / `重复`；`硬冲突` 由脚本产生，不由 AI 输出。
- `置信度` 仅接受 `高` / `中` / `低`。
- 校验（任一失败将判定丢弃并写入 `warnings`，不报为冲突）：
  1. `双方引用原文` 每侧经空白折叠后必须是某候选对对应侧 `quote` 的子串；
  2. `双方出处` 每侧必须等于某候选对对应侧的 `path#location`（同一候选对须同时匹配双方）；
  3. 缺失任一侧原文/出处字段、空值、类型不认识、置信度不认识均丢弃。
- 置信映射：`类型=重复` → 记录 `type=重复`、`confidence=重复`；`类型 ∈ {结论矛盾, 新旧替代}` 时，`置信度=高` → `confidence=须处理`，`中/低` → `confidence=建议复核`；记录 `type` 保持 AI 判定的语义类型。硬冲突记录固定 `type=硬冲突`、`confidence=须处理`。
- 语义判定有多个候选同时命中时，按候选确定性排序取首个完整匹配（避免随机归属）；一个判定最多生成一条冲突记录。

## 7. 校验与损坏处理摘要

- **写入前**：加载旧文件（缺失→新建空；存在→完整校验）；损坏时返回错误码 `conflicts_corrupted`（附文件路径与修复/备份提示），不修改任何文件。
- **atomically**：KB 用 `journal.recover` + 一次 `journal.commit`（`.conflicts.json` + `log.md` [+ 页面]）；case 用 `fsops.atomic_write` 成对提交/回滚。
- **不产生半写**：写入失败即停，返回错误信封；重跑可恢复为一致状态。
- **零写路径**：`--dry-run`、只输出候选（无 `--judgments`）、校验失败、项目标识不一致、损坏拒绝覆盖。
