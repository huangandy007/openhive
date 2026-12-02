# Quickstart: 验证 023 检索提速

**Feature**: 023-case-staff-retrieval-speedup

本文件是**可运行验收指南**，不重复实现细节。契约见 [contracts/init-case-upgrade-rules.md](./contracts/init-case-upgrade-rules.md)，结构见 [data-model.md](./data-model.md)。

## 0. 前置

- Python 3 可用：`python --version`
- 工作目录：`skills/case-staff`
- 所有测试命令必须带 `timeout`（本机纪律：同步死循环会挂住 bun/python）：

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests
```

## 1. TDD 顺序（实现前先跑红）

阶段 1：模板（T-001 / T-002 / T-003）

```bash
timeout 60 python -m unittest scripts.tests.test_templates.AgentsRetrievalRulesTest   # 先红
# 改 assets/AGENTS.template.md
timeout 60 python -m unittest scripts.tests.test_templates.AgentsRetrievalRulesTest   # 转绿
timeout 120 python -m unittest scripts.tests.test_init_case.CreationSetTest           # 初始化集合不变
```

阶段 2：补丁（T-004 / T-005 / T-006）

```bash
timeout 120 python -m unittest scripts.tests.test_init_case.UpgradeRulesTest          # 先红
# 改 scripts/init_case.py
timeout 120 python -m unittest scripts.tests.test_init_case.UpgradeRulesTest          # 转绿
```

阶段 3：文档（T-007）

```bash
timeout 60 python -m unittest scripts.tests.test_package.RetrievalRulesDocTest        # 先红
# 改 SKILL.md、references/初始化.md
timeout 60 python -m unittest scripts.tests.test_package.RetrievalRulesDocTest        # 转绿
```

阶段 4：全量（T-008）与范围（T-009）

```bash
timeout 300 python -m unittest discover -s scripts/tests
cd ../.. && git diff --stat
```

预期：全量全绿；`git diff --stat` 只出现设计 §4 的 7 个文件（模板、init_case、3 个测试文件、SKILL.md、references/初始化.md）。

> **诚实口径**：T-003（重复初始化不覆盖）是回归钉，当前行为已满足，**不要求先红**；只有变异验证拆掉幂等时才会红。报告里不得写「T-003 先红后绿」。

## 2. 用例清单（新增测试必须覆盖）

`test_templates.py::AgentsRetrievalRulesTest`

| 用例 | 断言 |
|---|---|
| 恰一节 | 跳过围栏后 `## 检索约定` 计数 == 1 |
| 位置 | 位于 `## 硬边界` 与 `## 编号与命名` 之间 |
| 路由完整 | 表头三列；数据行 == 13；13 个「先读」字面量各出现一次 |
| 规则完整 | 章节内有序列表项 == 4，分别含「先查表」「数据基准」「先读对应台账行」「对象页」 |
| 不越界 | 章节内不出现「编号前缀」「目录白名单」等列定义/规则文本 |

`test_init_case.py::UpgradeRulesTest`

| 用例 | 前置 | 断言 |
|---|---|---|
| 追加成功 | 最小工作区（`案件信息.md` + 无节 `AGENTS.md`） | 退出 0；`changed_files==["AGENTS.md"]`；新字节以旧字节为前缀；含该节 |
| 二次 skipped | 追加后再跑 | 退出 0；`skipped==["AGENTS.md"]`；两文件字节不变 |
| dry-run 零写入 | 最小工作区 | `preview` 含标题；`snapshot` 前后相等 |
| 缺 AGENTS | 只有 `案件信息.md` | `WORKSPACE_INCOMPLETE`；退出 1；零写入 |
| 缺案件信息 | 只有 `AGENTS.md` | 同上 |
| 参数冲突 | `--upgrade-rules --case-name X` | `ARG_CONFLICT`；退出 1；零写入 |
| CRLF | `AGENTS.md` 全 CRLF | 原行仍 CRLF；新增行无裸 `\n` |
| BOM | `AGENTS.md` 以 BOM 开头 | 新文件只 1 个 BOM（在开头） |
| 末尾无换行 | `AGENTS.md` 不以换行结尾 | 新节前有空行；标题独立成行 |
| 围栏伪标题 | AGENTS 内含 ```` ``` ```` 包裹的 `## 检索约定` | 仍追加真节；总数 1（围栏内不计） |
| 模板缺节 | 临时 `ASSETS_DIR` 指向无该节的模板 | `TEMPLATE_SECTION_MISSING`；退出 1；零写入 |
| 日志一行 | 含标准 `变更日志.md` | 追加 1 行，5 列值正确；旧行字节不变 |
| 日志缺失 | 删除 `变更日志.md` | `ok=true`；`warnings` 非空；AGENTS 仍追加 |
| 日志表头坏 | 改坏表头 | `ok=true` + warning；日志不写 |

`test_package.py::RetrievalRulesDocTest`

| 用例 | 断言 |
|---|---|
| SKILL 触发词 | description 与「何时使用」均含「升级工作区」「补检索约定」，且指向 `--upgrade-rules` |
| reference 小节 | `references/初始化.md` 含 `## 存量工作区升级`，正文含 `--dry-run`、幂等、变更日志 |

## 3. 手工验收（不折算成单测）

### 3.1 当前存量专案真实落盘（T-012 / SC-010）

```bash
cd skills/case-staff
# 把 <项目根> 换成当前在用案件专案
timeout 60 python scripts/init_case.py --root <项目根> --upgrade-rules --dry-run
# 核对输出正文与设计 §3.1 一致后：
timeout 60 python scripts/init_case.py --root <项目根> --upgrade-rules --json
# 再跑一次，确认 skipped：
timeout 60 python scripts/init_case.py --root <项目根> --upgrade-rules --json
```

检查：`AGENTS.md` 原文前缀未变；`变更日志.md` 恰一行；第二次 `skipped`。

### 3.2 真栈三问（T-010 / SC-001、SC-002）

先同步发布资产：把 `skills/case-staff/` 覆盖到
`/d/assets/global/skills/asset_ab18e19f-3513-49f0-ae64-08f820855159/`（项目侧是符号链接；是否需要重启内核以实测为准）。

补丁前先测基线（各问各开一个新会话），补丁后再测：

| # | 问题 | 期望先读 | 上限 |
|---|---|---|---|
| 1 | 现在进展到哪一步？有哪些待办、逾期或待决策？ | `专案协同/00-协同台账.md`（必要时 `案件信息.md`） | 读/搜 ≤ 2 |
| 2 | P0xx 是谁？关联哪些 E/L？ | `01-展示区/案件索引.md` 人员速览 → 人员台账行 | 读/搜 ≤ 3 |
| 3 | L0xx 现在什么状态？ | `专案协同/04-线索流转/00-线索台账.md` | 读/搜 ≤ 1 |

记录：读/搜调用序列、`digest.py` 刷新次数（单独记录、不计入上限）、误读次数（必须 0）、墙钟耗时（次指标）。

**基线已达标时**：照常交付，报告写明「基线已达标，未观测到提速」（SC-008）。

### 3.3 M001 并行修正（T-011）

按「编号+摘要+来源」确认闸门核对后修正；不阻塞 1–3 的交付。修正后：材料登记表路径与磁盘一致、状态合法、留痕，其他行哈希不变。

## 4. 变异验证（实现后逐条做）

| 拆掉/改坏 | 必须变红的用例 |
|---|---|
| 删 `_has_section` 调用 | 二次 skipped |
| 删 `ARG_CONFLICT` 分支 | 参数冲突 |
| 追加固定 `\n` | CRLF |
| 追加不判断 BOM | BOM |
| 围栏内也当标题 | 围栏伪标题 |
| 去掉回读/截断 | 回滚 |
| 变更日志整份覆盖 | 变更日志旧行不变 |

每条记录「拆哪一行 → 红哪几条 → 实得输出」。

## 5. 完成判据

- T-001 ~ T-009 全绿，且有先红记录；
- T-012 当前专案真实落盘成功；
- T-010 三问达标，或按 SC-008 如实报告；
- T-011 完成或如实记缺口；
- `git diff` 范围只含设计 §4 文件；
- 报告只写实际跑过的命令与输出。
