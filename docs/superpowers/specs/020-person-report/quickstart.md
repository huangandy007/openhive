# Quickstart: 人员研判报告（收网下发版）

**Feature**: 020-person-report ｜ 契约：[CLI](./contracts/person-report-cli.md) · [文件/Word](./contracts/person-report-format.md)

本指南只写「怎么跑、跑出什么算通过」，实现细节见 [plan.md](./plan.md) 与 [data-model.md](./data-model.md)。

## 1. 前置条件

| 项 | 要求 | 检查命令 |
|---|---|---|
| Python | 3.12（技能脚本仅标准库） | `python --version` |
| 同机辅助技能 | 项目 `skills/md-to-word/scripts/md_to_word.py`、`skills/word-format-proofread/scripts/docx_formatter.py` | 见 §2 的挂载检查 |
| Python 包 | `markdown-it-py`、`python-docx`（仅 Word 步骤） | `python -c "import docx, markdown_it"` |
| 字体 | 方正小标宋、黑体、楷体_GB2312、仿宋_GB2312、Times New Roman | 用 `docx_formatter.py inspect` 的 `resolved_fonts` 核对 |
| 案件工作区 | 至少含 `案件信息.md`、人员台账、抓捕对象清单、人员档案 | §3 |

## 2. 技能挂载检查（真栈项目内）

```bash
ls skills/                       # 应出现 case-staff / md-to-word / word-format-proofread
ls skills/md-to-word/scripts/md_to_word.py
ls skills/word-format-proofread/scripts/docx_formatter.py
```

缺失时先在项目里启用对应技能；`render --no-word` 可临时只出 Markdown。路径也可用环境变量覆盖：

```bash
export OPENHIVE_MD_TO_WORD="/d/assets/global/skills/<md-to-word 资产>/scripts/md_to_word.py"
export OPENHIVE_DOCX_FORMATTER="/d/assets/global/skills/<word 资产>/scripts/docx_formatter.py"
```

## 3. 脚本单测（TDD 的主门禁）

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests
```

**MVP 应新增的用例**（`scripts/tests/test_person_report.py`，先红后绿）：

| 用例 | 初始期望（红） | 通过判据 |
|---|---|---|
| `check` 缺抓捕单位 | 当前无脚本 / 未实现 | 退出码 1，`errors` 含 `ARREST_UNIT_MISSING`，磁盘零写入 |
| `check` 缺身份证 | 同上 | 退出码 0，`warnings` 含 `FIELD_MISSING` 且 `lookup` 非空 |
| 对象页四大块 | 同上 | 章节标题与顺序逐字相等 |
| 对象页与主档同源 | 同上 | 主档内嵌段落与对象页正文逐字相等 |
| AI 建议缺要素 | 同上 | `render` 输出不含该条；`check` 有 `AI_SUGGESTION_INCOMPLETE` |
| 幂等 | 同上 | 同 `--date` 跑两次，`.md` 字节相等 |
| Word 导出 | 同上 | `.docx` 与 `.md` 同目录同名；表格字体=仿宋_GB2312 14pt；页面 A4 |
| 档案缺失 | 同上 | `check` 报 `ARCHIVE_MISSING`（不阻断）；对象页仍生成且细节标「待核实」 |
| `migrate` 8 列→10 列 | 同上 | 表头逐字 10 列、数据行不变；再跑一次进 `skipped` |

跑法（只跑新用例）：

```bash
cd skills/case-staff
timeout 300 python -m unittest scripts.tests.test_person_report -v
```

## 4. 手工夹具（最小案件）

```bash
# 1) 建一个临时项目并初始化工作区
mkdir -p /tmp/pr-fixture && cd /tmp/pr-fixture
python "<仓库>/skills/case-staff/scripts/init_case.py" --root . --case-name "测试专案" --case-no "A123"

# 2) 填最小数据（手写或用编辑器）
#    专案协同/06-人员与组织/00-人员台账.md      → P001 张三（状态：在逃）
#    专案协同/06-人员与组织/02-人员档案/P001-张三.md
#    专案协同/07-抓捕筹备/00-抓捕对象清单.md    → AUTO 块内 P001，抓捕单位=第一抓捕组

# 3) 预检（零写入）
python "<仓库>/skills/case-staff/scripts/person_report.py" check --root . --json

# 4) 生成（对象页 + 主档 + Word）
python "<仓库>/skills/case-staff/scripts/person_report.py" render --root . --date 2026-12-01 --json

# 5) 只重渲一个对象
python "<仓库>/skills/case-staff/scripts/person_report.py" render --root . --person P001 --date 2026-12-01
```

预期产物：

```
专案协同/07-抓捕筹备/04-对象资料/P001-张三.md
专案协同/07-抓捕筹备/04-对象资料/P001-张三.docx
专案协同/07-抓捕筹备/05-人员研判报告.md
专案协同/07-抓捕筹备/05-人员研判报告.docx
```

### 存量案件升级（新初始化的案件跳过）

`P_HEADER` 扩列后，8 列旧台账会 `TABLE_INVALID`；升级技能后每个存量案件跑一次：

```bash
cd <项目根>
python "<仓库>/skills/case-staff/scripts/init_case.py" --root .          # 幂等：补 02-人员档案/ 等新目录
python "<仓库>/skills/case-staff/scripts/person_report.py" migrate --root . --json
```

预期：首次 `written` 含 `专案协同/06-人员与组织/00-人员台账.md`；再跑一次同一命令应变为 `skipped`（幂等）。之后 `validate_case.py` 恢复正常。

## 5. Word 版式核对（人工 + 脚本）

```bash
# 看段落实体：字体、字号、颜色、段落号
python skills/word-format-proofread/scripts/docx_formatter.py inspect \
  "专案协同/07-抓捕筹备/04-对象资料/P001-张三.docx"

# 若有校对留痕需求，单独出留痕版（不发放）
python skills/word-format-proofread/scripts/docx_formatter.py format \
  "P001-张三.docx" -o "P001-张三-留痕.docx" --plan corrections.json
```

核对清单（对应 SC-007 / FR-022～FR-025）：

- [ ] 标题：方正小标宋、22 磅、居中、不加粗
- [ ] 页边距：上 3.7 / 下 3.5 / 左 2.8 / 右 2.6 cm
- [ ] 行距：固定 28 磅
- [ ] 一级/二级/三级标题字体字号符合 §3.2
- [ ] 正文：仿宋_GB2312 三号、首行缩进 2 字符
- [ ] 表格：仿宋_GB2312 四号、表头加粗居中、未回退宋体
- [ ] 页面：A4
- [ ] 数字/英文：Times New Roman
- [ ] 无字体回退（`--report` 的 `resolved_fonts`）
- [ ] 无红/蓝校对标记
- [ ] A4 实际打印版式经人工确认

## 6. 真栈验收（人工，重大验收项）

1. 启动真栈（按项目既有 `REAL_STACK_*` 配方；端口被占就换端口，不杀残留进程）。
2. 在真实案件项目里挂载 `case-staff`、`md-to-word`、`word-format-proofread` 三个技能。
3. 会话内说「生成人员研判报告」→ 检查：
   - `check` 的阻断/缺口是否先给人看；
   - AI 建议是否逐项列出并等待确认；
   - 对象页与主档是否按契约生成；
   - `.docx` 是否同时出现。
4. 与用户现有手工报告逐项对照（SC-010），记录遗漏项。
5. 把仓库 `skills/case-staff/` 覆盖到发布目录 `D:\assets\global\skills\asset_ab18e19f-3513-49f0-ae64-08f820855159\`；项目内是符号链接，SKILL.md 按签名重扫，无需重启内核。

## 7. 第二刀（本期不跑，留作回归清单）

- 单位分册 `06-单位分册/YYYY-MM-DD-XX单位-分册.md`
- 发放版冻结 `YYYY-MM-DD-人员研判报告-发放版.md` + 根 `变更日志.md`
- 来源指纹 / 「已过期：来源 N 处变更」 / 防手改
- 右栏第 4 个快捷动作「人员研判报告」

## 8. 常见失败与定位

| 现象 | 先查 |
|---|---|
| `WORD_HELPER_MISSING` | §2 挂载与两个环境变量 |
| `FONT_FALLBACK` | 导出机字体；`--report` 的 `resolved_fonts` |
| 表格字体不是仿宋 | 适配层后处理是否执行（`md_to_word.py` 默认微软雅黑 11pt） |
| `ARCHIVE_TABLE_INVALID` | 档案表头是否逐字一致（data-model §2） |
| 重复次数不对 / 顺序漂 | 是否读 `os.listdir`；排序应按 P 编号与清单首现顺序 |
| 主档与对象页内容不一致 | 是否复用了同一渲染函数（FR-017） |

## 9. 本机未覆盖的验收项（缺口表）

> **口径**：只登记「跑过什么、没跑什么」；未跑项一律**不视为已覆盖**（项目铁律②③）。
> 已跑部分见 §5 的 `.docx` 脚本核对与最终门禁；本节是 `2026-12-02` 对 020 收尾时的如实登记。

| 项 | 状态 | 原因 / 后续 |
|---|---|---|
| SC-007 一级/二级/三级标题字体字号 | **未逐项断言** | 脚本已核 H1 标题、正文行距、页边距与表格（见 §5 核对表）；三级标题的字体字号未逐项断言，留给人工按 §5 清单核对 |
| SC-007 正文三号 + 首行缩进 2 字符 | **未逐项断言** | 同上；`inspect` 可看段落属性，但未做逐段断言 |
| SC-007 数字/英文 Times New Roman | **未逐项断言** | 表格内由适配层设置，正文由 `docx_formatter` 设置；未逐 run 核验 |
| SC-007 无红/蓝校对标记 | **未核** | 本期产物不经过留痕版，故未演练「留痕版单独留档、发放版去标记」的完整流程 |
| SC-007 A4 实际打印版式 | **未做** | 本机无打印环境；只核了 A4 尺寸（twip 容差内）与页边距数值 |
| FR-024 发放版 | **未演练** | 发放版属第二刀产物；本期无发放版文件，「校对留痕不进发放版」无法端到端演示 |
| SC-010 真实案件对照 | **未做** | 无真实案件数据与人工验收；需按 §6 在真栈用既有手工报告逐项对照 |
| 真栈端到端（§6） | **未跑** | 本轮任务边界禁止启停真栈；需另起一轮人工验收 |
| 真模型生成 AI 建议 | **未验** | 本机无真模型；只验了「建议缺要素 → 跳过 + 进缺口表」的降级路径 |
| helper 生产位置与版本一致性 | **未核** | 本轮用环境变量指向工作区 helper；§6 的发布目录覆盖未执行、版本未比对 |
