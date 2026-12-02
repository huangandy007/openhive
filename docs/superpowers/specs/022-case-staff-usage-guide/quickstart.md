# Quickstart: 验证专案内勤使用说明

**Feature**: `022-case-staff-usage-guide` | **Date**: 2026-12-02
**Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md) | **Contract**: [contracts/usage-guide-contract.md](./contracts/usage-guide-contract.md)

> 本文件只给**可执行的验证步骤**；实现细节在 `tasks.md` 与实现提交里，不在此重复。

## 0. 前置条件

- 仓库根：`D:\project\study\openhive\openhive`（或等价检出路径）。
- Python 3 可用：`python --version` 或 `python3 --version`。
- 工作目录：`skills/case-staff`。
- 不要求 Bun / Node / 数据库 / 真栈；单元验证只跑 Python。

```bash
cd skills/case-staff
python --version
```

## 1. 单元测试（主门禁）

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests
```

**期望**：退出码 0，输出 `Ran N tests` 且 `OK`。

- 不要求固定 N；N 应比改动前多出本功能新增用例数。
- 若失败，先看第一个失败用例名与断言值；不要重跑掩盖。
- 根目录 `bun test` 禁止；本功能不需要 Bun。

## 2. 模板结构（T-001 / T-004）

```bash
cd skills/case-staff
timeout 300 python -m unittest \
  scripts.tests.test_templates.TemplateSetTest \
  scripts.tests.test_templates.UsageGuideTest
```

**期望**：

- `assets/` 精确 36 份：26 初始化 + 10 按需；
- 新模板：UTF-8 无 BOM、恰好一个 H1；
- `## 编号速查` 覆盖 12 个前缀；
- 8 个**分组** `##`（首屏与速查小节不计入）；前 7 组表格行数 `7/5/10/7/5/7/6`，合计 47；
- 首屏 ≤350、全文 ≤4000 个非空白字符；
- 无法条正文、无平台状态字面量、无第二刀入口。

## 3. 新工作区初始化（T-002 / T-003）

在临时目录里做，不污染仓库：

```bash
CASE="$(mktemp -d)/案例A"
mkdir -p "$CASE"

cd skills/case-staff
PYTHONIOENCODING=utf-8 python -I scripts/init_case.py \
  --root "$CASE" --case-name "测试案件" --case-no "A2026-001" --json
```

**期望**（解析 JSON）：

- `ok == true`；
- `len(created_directories) == 44`；
- `len(created_files) == 54`；
- `created_files` 含 `使用说明.md`；
- `len(kept_files) == 0`。

核对文件与字节一致：

```bash
test -f "$CASE/使用说明.md"
test -f "$CASE/案件信息.md"
cmp "$CASE/使用说明.md" skills/case-staff/assets/使用说明.template.md
```

**期望**：`cmp` 无输出（逐字节一致）。

再跑一次：

```bash
PYTHONIOENCODING=utf-8 python -I scripts/init_case.py \
  --root "$CASE" --case-name "测试案件" --json
```

**期望**：`created_files == []`，`len(kept_files) == 54`，说明文件哈希不变。

## 4. 老工作区补建（T-007）

```bash
# 删掉说明，保留其它全部文件
rm "$CASE/使用说明.md"

PYTHONIOENCODING=utf-8 python -I scripts/init_case.py \
  --root "$CASE" --json
```

**期望**：

- `created_files == ["使用说明.md"]`；
- `created_directories == []`；
- `len(kept_files) == 53`；
- 除说明外，其它文件内容哈希与删除前一致。

> 若已有测试夹具可用，直接跑 `test_init_case` 的新增补建用例即可；上述命令用于人工复核。

## 5. 校验豁免（T-006）

在刚初始化的干净工作区里追加示例编号，再跑校验：

```bash
printf '\n示例：P999、E999、M999、L999、T999、A999、V999。\n' >> "$CASE/使用说明.md"

cd skills/case-staff
PYTHONIOENCODING=utf-8 python -I scripts/validate_case.py \
  --root "$CASE" --json
```

**期望**：

- 退出码 0；
- `errors == []`（不出现 `REF_MISSING`）；
- 不出现针对 `使用说明.md` 的 `NAME_ILLEGAL`。

> 变异验证：临时从 `validate_case.EXCLUDED_BASENAMES` 删掉 `"使用说明.md"`，同一命令应报 `REF_MISSING`；验证后还原。

## 6. 初始化回执（T-005 的一部分）

新工作区的人类可读输出：

```bash
NEW="$(mktemp -d)/案例B"; mkdir -p "$NEW"
cd skills/case-staff
PYTHONIOENCODING=utf-8 python -I scripts/init_case.py \
  --root "$NEW" --case-name "回执测试"
```

**期望**：末尾出现：

```text
已生成 使用说明.md；不知道从哪开始就打开它，或直接问我“我现在该做什么”。
```

第二次运行同一工作区、或加 `--dry-run`，**不得**出现该句。

## 7. 教练入口（T-005；真栈人工）

在真栈里打开一个已初始化的案件工作区，在右栏依次验证：

1. 输入“怎么用” → AI 读 `使用说明.md` 与 `案件信息.md`，回答当前阶段 + 1–3 个下一步；
2. 输入“我现在该做什么” → 同上；
3. 观察是否有文件被创建/修改/删除 → **应为 0**；
4. 在没有案件工作区的空项目里说“怎么用” → 先引导初始化，不编造说明；
5. 在有工作区但删掉 `使用说明.md` 的项目里说“怎么用” → 提示“可重跑初始化补建”，不自行写盘。

**记录**：真模型回答质量无法用单测证明；按实测记录，跑不了就写缺口。

## 8. 整篇拖拽（T-010）

把 `使用说明.md` 整个文件拖进右栏输入框：

**期望**：只插入 `@使用说明.md` 引用，不把全文灌进输入框。

## 9. 8 组抽样（T-010）

从 8 个分组各抽 1 条话术发给真模型，核对回执是否与“AI 会先做什么”一致：

| 组 | 抽样场景（示例） |
|---|---|
| 材料 | 扫描 `材料/00-待归档`，给我登记清单 |
| 每日动态 | 记录今日动态：今天…… |
| 台账/人员/证据 | 把这个人的情况补进人员台账 |
| 研判/法律适用 | 建一个研判专题：…… |
| 阶段/时限/自检 | 校验一下案件工作区 |
| 抓捕/收网/报告 | 生成人员研判报告 |
| 收口/变更/刷新 | 收口 |
| 边界/速查 | 看看硬边界（人工阅读） |

**期望**：8/8 组的回执与文档确认点一致；不一致的逐条记录。

## 10. 范围审计（T-009）

```bash
git diff --name-only <base>..HEAD
```

**期望**：只出现：

```text
skills/case-staff/**
docs/superpowers/specs/022-case-staff-usage-guide/**
```

不得出现 `packages/**`、`*.ts`、`package.json`、`bun.lock`、迁移文件或前端资源。

## 11. 结果记录模板

```text
日期：
分支/提交：
单元测试：Ran N tests / OK|FAILED（耗时）
模板计数：36 assets / 26 init / 54 files / 44 dirs / 28 gitkeep
T-010 真栈：通过 X/4；缺口：
范围审计：通过 / 例外（列出）
```

> 没跑的项写“未跑”，不要写“已覆盖”；真模型行为不写成“单测已覆盖”。
