"""36 份案件工作区模板（T002 / T004 / 019-T010 / 020-T004 / 022-T002）的结构测试。

断言对象是「结构」而不是文案（TR-011）：
- ``assets/`` 精确是 36 份 ``*.template.md``（26 份初始化 + 10 份按需）；
- 每份 UTF-8、无 BOM、非空、有且仅有一个 H1；
- 关键表头逐列精确相等（列序、标点、全半角都钉住）；
- 四段式日报、溯源块九项、抓捕对象 12 列、D 表 9 列、阶段看板 8 列；
- 托管块 ``<!-- AUTO:BEGIN 名称 -->`` / ``<!-- AUTO:END 名称 -->`` 成对存在；
- 所有 Markdown 表格的分隔行与数据行列数必须与表头一致。

「文件集合」用精确集合比较（#006-22），
「不应存在」用布尔比较而不是只读起来像断言的形式（#013-12）。
"""

import os
import re
import unittest

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ASSETS_DIR = os.path.join(SKILL_DIR, "assets")

# 019 data-model §1.2 + 022 data-model §6：初始化时写盘的 26 份模板。
INIT_TEMPLATES = {
    "00-工作区-README.template.md",
    "案件索引.template.md",
    "案件信息.template.md",
    "AGENTS.template.md",
    "变更日志.template.md",
    "使用说明.template.md",
    "材料登记表.template.md",
    "证据索引.template.md",
    "研判-README.template.md",
    "研判索引.template.md",
    "专案协同-README.template.md",
    "任务台账.template.md",
    "线索台账.template.md",
    "印证台账.template.md",
    "人员台账.template.md",
    "组织架构.template.md",
    "抓捕对象清单.template.md",
    "抓捕方案.template.md",
    "编组与保障.template.md",
    "资料发放清单.template.md",
    "收网记录.template.md",
    "讯问计划.template.md",
    "文书登记表.template.md",
    "法律适用-README.template.md",
    "法律适用-索引.template.md",
    "材料摘录台账.template.md",
}

# data-model §1.2 末尾与 020 data-model §2~§4：只做模板、初始化不写盘的 10 份。
ON_DEMAND_TEMPLATES = {
    "研判报告.template.md",
    "每日动态.template.md",
    "会议纪要.template.md",
    "沟通记录.template.md",
    "案后处理清单.template.md",
    "移送前自检清单.template.md",
    "本案适用分析.template.md",
    "人员档案.template.md",
    "对象资料.template.md",
    "人员研判报告-主档.template.md",
}

EXPECTED_TEMPLATES = INIT_TEMPLATES | ON_DEMAND_TEMPLATES

# 表头逐列精确比较。来源：data-model §3（编号即为规范出处）。
EXPECTED_HEADERS = {
    "材料登记表.template.md": (
        "M编号", "原文件名", "当前路径", "材料类型",
        "上传时间", "关联E", "状态", "备注",
    ),
    "证据索引.template.md": (
        "E编号", "法定种类", "证据名称", "来源M", "提取人", "提取时间",
        "提取地点", "保管链", "证明内容", "待证事实", "证明力/局限",
        "印证证据", "原件/介质存放地", "哈希/校验", "风险标记", "状态",
        "确认人", "确认时间",
    ),
    "研判索引.template.md": (
        "A编号", "日期", "主题/问题", "输入E/F/A", "推理摘要",
        "结论（事实说明什么）", "新线索L", "置信度", "状态",
        "产出/下一步", "复核人",
    ),
    "任务台账.template.md": (
        "T编号", "任务", "责任人", "期限", "状态", "来源", "反馈", "备注",
    ),
    "线索台账.template.md": (
        "L编号", "发现日期", "线索内容", "来源", "状态", "下一步",
        "转研判A", "备注",
    ),
    "印证台账.template.md": (
        "V编号", "日期", "对应L", "核实内容", "结果", "依据E", "回写", "备注",
    ),
    "人员台账.template.md": (
        "P编号", "姓名", "别名", "身份", "角色/层级", "单位/组织",
        "状态", "关联L/E", "对象页", "备注",
    ),
    "组织架构.template.md": (
        "O编号", "名称", "类型", "上级O", "涉及人员P", "备注",
    ),
    "抓捕对象清单.template.md": (
        "序号", "P编号", "抓捕对象", "角色/层级", "涉嫌罪名", "主要证据",
        "抓捕单位", "抓捕人", "情报支撑", "技术支撑", "法制支撑", "风险",
    ),
    "文书登记表.template.md": (
        "D编号", "文档", "路径", "来源记录", "模板", "状态",
        "源版本（指纹）", "复核人", "复核时间",
    ),
    "法律适用-索引.template.md": (
        "序号", "名称", "文号/条文号", "版本", "生效日期",
        "来源", "效力", "所在目录", "用途",
    ),
    "案后处理清单.template.md": (
        "事项", "责任人", "期限", "状态", "产出 / 位置",
    ),
    # 019 data-model §2.1：摘录台账 9 列，顺序即 FR-015。
    "材料摘录台账.template.md": (
        "摘录号", "M编号", "材料类型", "时间", "主体", "要点（事实）",
        "原文定位", "可作证据", "状态",
    ),
}

STAGE_BOARD_HEADER = (
    "阶段", "状态", "开始日期", "法定期限或节点", "负责人",
    "下一步", "阻塞或风险", "完成标志",
)

STAGES = (
    "分析研判", "调查取证", "沟通对接", "落地侦查",
    "收网抓捕", "询问讯问", "报捕起诉",
)

STAGE_STATUSES = {"未开始", "进行中", "已完成", "受阻", "退回"}

F_LIST_COLUMNS = (
    "F编号", "待证事实", "对应构成要件/情节", "覆盖E", "状态", "备注",
)

TRACE_BLOCK = "研判溯源"
TRACE_TABLE_HEADER = ("溯源项", "内容")
TRACE_ITEMS = (
    "问题 / 假设",
    "输入及用途",
    "推理链",
    "替代假设与排除理由",
    "结论",
    "新线索",
    "置信度",
    "反证 / 矛盾",
    "修订记录",
)

ARREST_BLOCK = "抓捕对象"

# data-model §5.3：六份派生文档各有一个托管块，块名固定。
MANAGED_BLOCKS = {
    "抓捕对象清单.template.md": "抓捕对象",
    "抓捕方案.template.md": "抓捕方案",
    "编组与保障.template.md": "编组保障",
    "资料发放清单.template.md": "资料发放",
    "研判报告.template.md": "研判溯源",
    "案后处理清单.template.md": "案后处理",
}

ACTION_ELEMENTS = (
    "行动时间", "行动地点", "编组", "通信",
    "车辆", "押解", "看管", "应急处置",
)

AFTER_ARREST_ITEMS = (
    "到案经过",
    "人身检查 / 体检",
    "第一次讯问",
    "讯问笔录 / 录音录像",
    "扣押 / 提取",
    "物证 / 电子数据固定",
    "拘留证 / 通知书",
    "家属通知",
    "送押 / 涉案财物",
    "后续补证 / 在逃",
)

SEPARATOR = re.compile(r"^\|(?: *:?-+:? *\|)+$")
NUMBERING = re.compile(r"^\d+[.、]\s*")
LEGAL_ARTICLE = re.compile(r"第\s*\d+\s*条")

# 023 T002 / design §3.1：`AGENTS.template.md` 的「检索约定」。
AGENTS_RETRIEVAL_HEADING = "检索约定"
AGENTS_RETRIEVAL_TABLE_HEADER = ("你要查", "先读", "主键")
# 设计 §3.1 路由表「先读」列原文（13 行，顺序即设计顺序）。
AGENTS_RETRIEVAL_FIRST_READ = (
    "`专案协同/00-协同台账.md`",
    "`案件信息.md` 的「阶段看板」",
    "`01-展示区/案件索引.md`",
    "`01-展示区/案件索引.md` 的「人员速览」",
    "`专案协同/06-人员与组织/02-人员档案/P0xx-姓名.md`（台账「对象页」列有路径才读）",
    "`专案协同/04-线索流转/00-线索台账.md`",
    "`专案协同/03-任务盯办/00-任务台账.md`",
    "`专案协同/05-印证核实/00-印证台账.md`",
    "`研判/00-研判索引.md`，再读对应 `A00x-主题.md`",
    "`材料/00-材料登记表.md`",
    "`证据/证据索引.md`",
    "`摘录/00-材料摘录台账.md`",
    "`文书/00-文书登记表.md`",
)
# FR-002 路由表「主键」列：每行必须给出定位该文件的键（顺序即设计顺序）。
# 概览行（协同台账 / 案件索引）没有单一主键，用 ``—``。
AGENTS_RETRIEVAL_TABLE_KEYS = (
    "—",
    "阶段",
    "—",
    "P编号",
    "P编号",
    "L编号",
    "T编号",
    "V编号",
    "A编号",
    "M编号",
    "E编号",
    "Z编号",
    "D编号",
)
# 设计 §3.1 四条编号规则各自必须覆盖的子句（顺序即规则顺序；组内为「或」）。
# 每条规则都不能只剩一个主题词：漏写兜底/唯一源、派生视图新鲜度、空不读不建都会红。
AGENTS_RETRIEVAL_RULE_KEYWORDS = (
    (("先查表",), ("兜底",), ("唯一源",)),
    (("数据基准",), ("派生视图",), ("刷新",), ("尚未生成", "旧的", "早于")),
    (("先读对应台账行",), ("不凭记忆",)),
    (("对象页",), ("为空", "没有单页"), ("不为提问临时建页", "不临时建页", "不建页")),
)
# 设计 §3.1：各台账列定义留在 references/，不得混入本节的散文或表格。
# 只取本设计正文本就不会出现的特征列名，避免误伤路由表里的「期限 / 状态 / 日期 / 结果」。
AGENTS_RETRIEVAL_FORBIDDEN_COLUMN_WORDS = (
    "原文件名",
    "法定种类",
    "保管链",
    "证明力/局限",
    "提取地点",
    "哈希/校验",
    "原件/介质存放地",
    "复核人",
    "转研判A",
    "推理摘要",
    "置信度",
    "涉嫌罪名",
    "文号/条文号",
    "摘录号",
    "原文定位",
    "可作证据",
    "源版本（指纹）",
    "关联L/E",
    "涉及人员P",
    "上级O",
)


# 设计 §3.1 围栏内正文（不含 `## 检索约定` 标题与围栏）。
# `_section_text` 从标题下一行取起，故常量同样以空行开头；共 23 行（含段间空行）。
AGENTS_RETRIEVAL_SECTION_VERBATIM = """
回答案件问题先查下表定位到**唯一**文件，再下钻；不要先用 grep 全库，也不要整份回读台账。

| 你要查 | 先读 | 主键 |
|---|---|---|
| 现在该盯什么：待办、逾期、待决策、风险、收网准备度、积压 | `专案协同/00-协同台账.md` | — |
| 到哪个阶段、期限有没有风险 | `案件信息.md` 的「阶段看板」 | 阶段 |
| 家底、专题、最近变动 | `01-展示区/案件索引.md` | — |
| 某人是谁：身份、角色、状态、关联 E/L | `01-展示区/案件索引.md` 的「人员速览」 | P编号 |
| 某人的细节：家属、号码、轨迹、研判、原文出处 | `专案协同/06-人员与组织/02-人员档案/P0xx-姓名.md`（台账「对象页」列有路径才读） | P编号 |
| 线索进展 | `专案协同/04-线索流转/00-线索台账.md` | L编号 |
| 任务谁办、到哪 | `专案协同/03-任务盯办/00-任务台账.md` | T编号 |
| 印证结果 | `专案协同/05-印证核实/00-印证台账.md` | V编号 |
| 研判结论 | `研判/00-研判索引.md`，再读对应 `A00x-主题.md` | A编号 |
| 材料原件与当前路径 | `材料/00-材料登记表.md` | M编号 |
| 证据能不能用、证明什么 | `证据/证据索引.md` | E编号 |
| 材料摘录要点 | `摘录/00-材料摘录台账.md` | Z编号 |
| 文书登记与法制审核 | `文书/00-文书登记表.md` | D编号 |

1. 先查表定位到唯一文件，只读需要的行（按编号定位）；grep 只作兜底。同一事实以台账为唯一源，研判、原始记录、索引只引用编号。
2. `01-展示区/案件索引.md` 与 `专案协同/00-协同台账.md` 是 digest 生成的派生视图：页头「数据基准」为 `—`（尚未生成）或早于你正在引用的记录日期时，先跑 `digest.py` 刷新再答；跑不了 python 就直接读台账，并说明视图可能是旧的。
3. 回答具体人员、线索、任务前先读对应台账行，不凭记忆或既往对话作答。
4. 台账「对象页」列为空＝没有单页，直接用台账行作答，不为提问临时建页。"""


def _asset_path(name):
    return os.path.join(ASSETS_DIR, name)


def _require_assets_dir():
    if not os.path.isdir(ASSETS_DIR):
        raise AssertionError("assets 目录不存在：%s" % ASSETS_DIR)


def _read_bytes(name):
    _require_assets_dir()
    with open(_asset_path(name), "rb") as handle:
        return handle.read()


def _read(name):
    return _read_bytes(name).decode("utf-8")


def _cells(line):
    stripped = line.strip()
    if len(stripped) < 2 or stripped[0] != "|" or stripped[-1] != "|":
        return None
    return [cell.strip() for cell in stripped[1:-1].split("|")]


def _table_blocks(text):
    """返回 [(表头单元格, 分隔行单元格, [数据行单元格...]), ...]。"""
    lines = text.splitlines()
    blocks = []
    index = 0
    while index < len(lines):
        header = _cells(lines[index])
        if header is None or index + 1 >= len(lines):
            index += 1
            continue
        separator = _cells(lines[index + 1])
        if separator is None or not SEPARATOR.match(lines[index + 1].strip()):
            index += 1
            continue
        rows = []
        cursor = index + 2
        while cursor < len(lines):
            row = _cells(lines[cursor])
            if row is None:
                break
            rows.append(row)
            cursor += 1
        blocks.append((header, separator, rows))
        index = cursor
    return blocks


def _table_after_header(text, header):
    for found_header, _separator, rows in _table_blocks(text):
        if tuple(found_header) == tuple(header):
            return rows
    return None


def _headings(text, level=2):
    prefix = "#" * level + " "
    headings = []
    in_fence = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if stripped.startswith(prefix):
            headings.append(NUMBERING.sub("", stripped[len(prefix):].strip()))
    return headings


def _section_text(text, heading):
    lines = text.splitlines()
    start = None
    for index, line in enumerate(lines):
        if line.strip() == "## " + heading:
            start = index + 1
            break
    if start is None:
        raise AssertionError("找不到小节：%s" % heading)
    end = len(lines)
    for index in range(start, len(lines)):
        if lines[index].strip().startswith("## "):
            end = index
            break
    return "\n".join(lines[start:end])


def _block_text(text, name):
    begin = "<!-- AUTO:BEGIN %s -->" % name
    end = "<!-- AUTO:END %s -->" % name
    lines = text.splitlines()
    begin_indexes = [index for index, line in enumerate(lines) if line.strip() == begin]
    end_indexes = [index for index, line in enumerate(lines) if line.strip() == end]
    if len(begin_indexes) != 1 or len(end_indexes) != 1:
        raise AssertionError(
            "托管块 %s 必须各出现一次，实得 BEGIN=%d END=%d"
            % (name, len(begin_indexes), len(end_indexes))
        )
    if begin_indexes[0] >= end_indexes[0]:
        raise AssertionError("托管块 %s 的 BEGIN 在 END 之后" % name)
    return "\n".join(lines[begin_indexes[0] + 1:end_indexes[0]])


class TemplateSetTest(unittest.TestCase):
    def test_assets_contains_exactly_the_36_templates(self):
        _require_assets_dir()
        self.assertEqual(EXPECTED_TEMPLATES, set(os.listdir(ASSETS_DIR)))

    def test_templates_partition_into_26_init_and_10_on_demand(self):
        self.assertEqual(26, len(INIT_TEMPLATES))
        self.assertEqual(10, len(ON_DEMAND_TEMPLATES))
        self.assertEqual(set(), INIT_TEMPLATES & ON_DEMAND_TEMPLATES)
        self.assertEqual(EXPECTED_TEMPLATES, INIT_TEMPLATES | ON_DEMAND_TEMPLATES)

    def test_every_template_is_utf8_without_bom_and_has_one_h1(self):
        for name in sorted(EXPECTED_TEMPLATES):
            with self.subTest(template=name):
                data = _read_bytes(name)
                self.assertEqual(False, data.startswith(b"\xef\xbb\xbf"), "%s 带 BOM" % name)
                text = data.decode("utf-8")
                self.assertTrue(text.strip(), "%s 为空" % name)
                h1 = [line for line in text.splitlines() if line.startswith("# ")]
                self.assertEqual(1, len(h1), "%s 的 H1 数量" % name)

    def test_templates_do_not_embed_legal_article_text(self):
        for name in sorted(EXPECTED_TEMPLATES):
            with self.subTest(template=name):
                text = _read(name)
                self.assertEqual(
                    False,
                    bool(LEGAL_ARTICLE.search(text)),
                    "%s 含法律条文正文：%r" % (name, LEGAL_ARTICLE.search(text)),
                )


class TableHeaderTest(unittest.TestCase):
    def test_key_table_headers_are_exact(self):
        for name in sorted(EXPECTED_HEADERS):
            with self.subTest(template=name):
                expected = EXPECTED_HEADERS[name]
                headers = [tuple(header) for header, _sep, _rows in _table_blocks(_read(name))]
                self.assertEqual(1, headers.count(expected), "%s 的表头不唯一或缺失" % name)

    def test_all_tables_have_consistent_column_counts(self):
        for name in sorted(EXPECTED_TEMPLATES):
            with self.subTest(template=name):
                for header, separator, rows in _table_blocks(_read(name)):
                    self.assertEqual(len(header), len(separator), "%s 分隔行列数" % name)
                    for row in rows:
                        self.assertEqual(len(header), len(row), "%s 数据行列数：%r" % (name, row))


class ManagedBlockTest(unittest.TestCase):
    def test_all_six_managed_blocks_exist_and_hold_one_table(self):
        for name, block_name in sorted(MANAGED_BLOCKS.items()):
            with self.subTest(template=name):
                block = _block_text(_read(name), block_name)
                self.assertEqual(1, len(_table_blocks(block)), "%s 的托管块内应恰好一张表" % name)


class CaseInfoTest(unittest.TestCase):
    def test_case_info_has_the_three_managed_sections(self):
        headings = _headings(_read("案件信息.template.md"))
        self.assertEqual({"基本信息", "阶段看板", "F 清单（默认关闭）"}, set(headings))

    def test_stage_board_has_eight_columns_and_seven_stages(self):
        text = _read("案件信息.template.md")
        rows = _table_after_header(text, STAGE_BOARD_HEADER)
        self.assertIsNotNone(rows, "找不到阶段看板表头")
        self.assertEqual(len(STAGES), len(rows))
        self.assertEqual(STAGES, tuple(row[0] for row in rows))
        for row in rows:
            self.assertIn(row[1], STAGE_STATUSES, "阶段状态越界：%r" % row)

    def test_f_list_is_closed_by_default_but_keeps_its_schema(self):
        text = _read("案件信息.template.md")
        section = _section_text(text, "F 清单（默认关闭）")
        for column in F_LIST_COLUMNS:
            self.assertIn(column, section, "F 清单缺列名：%s" % column)
        self.assertEqual(
            False,
            "| F编号" in section,
            "F 清单默认关闭时不应出现可解析的表头",
        )


class DailyReportTest(unittest.TestCase):
    def test_daily_report_has_exactly_the_four_sections(self):
        headings = _headings(_read("每日动态.template.md"))
        self.assertEqual({"今日工作", "发现", "问题", "明日计划"}, set(headings))

    def test_meeting_minutes_have_four_sections_plus_decisions(self):
        headings = _headings(_read("会议纪要.template.md"))
        self.assertEqual(
            {"今日工作", "发现", "问题", "明日计划", "议定事项与责任人"},
            set(headings),
        )


class ResearchReportTest(unittest.TestCase):
    def test_trace_block_has_the_nine_items_in_order(self):
        text = _read("研判报告.template.md")
        block = _block_text(text, TRACE_BLOCK)
        rows = _table_after_header(block, TRACE_TABLE_HEADER)
        self.assertIsNotNone(rows, "溯源块里找不到表头")
        self.assertEqual(TRACE_ITEMS, tuple(row[0] for row in rows))


class ArrestPreparationTest(unittest.TestCase):
    def test_arrest_list_has_twelve_columns_inside_its_block(self):
        text = _read("抓捕对象清单.template.md")
        block = _block_text(text, ARREST_BLOCK)
        tables = _table_blocks(block)
        self.assertEqual(1, len(tables), "托管块内应恰有一张表")
        header, _separator, _rows = tables[0]
        # 12 列从模板实际表头解析得出，而不是拿常量自比（原断言是同义反复）。
        self.assertEqual(12, len(header))
        self.assertEqual(list(EXPECTED_HEADERS["抓捕对象清单.template.md"]), header)

    def test_arrest_plan_covers_all_action_elements(self):
        text = _read("抓捕方案.template.md")
        block = _block_text(text, "抓捕方案")
        rows = _table_after_header(block, ("要素", "内容", "负责人", "备注"))
        self.assertIsNotNone(rows, "抓捕方案要素表缺失")
        self.assertEqual(set(ACTION_ELEMENTS), {row[0] for row in rows})

    def test_grouping_has_the_four_sections_and_support_roles(self):
        text = _read("编组与保障.template.md")
        self.assertEqual({"编组", "保障", "通信与口令", "应急"}, set(_headings(text)))
        rows = _table_after_header(
            text, ("保障类型", "负责人", "人员/装备", "对接方式", "备注")
        )
        self.assertIsNotNone(rows, "保障表缺失")
        self.assertEqual(
            {"情报支撑", "技术支撑", "法制支撑", "车辆与押解", "看管与送押"},
            {row[0] for row in rows},
        )

    def test_after_arrest_checklist_has_ten_items_inside_its_block(self):
        text = _read("案后处理清单.template.md")
        block = _block_text(text, "案后处理")
        rows = _table_after_header(block, EXPECTED_HEADERS["案后处理清单.template.md"])
        self.assertIsNotNone(rows, "案后处理表不在托管块内")
        self.assertEqual(AFTER_ARREST_ITEMS, tuple(row[0] for row in rows))
        for row in rows:
            allowed = row[2] in {"当日", "法定时限", "持续"} or bool(
                re.match(r"^\d{4}-\d{2}-\d{2}$", row[2])
            )
            self.assertEqual(True, allowed, "期限越界：%r" % row)


class TransferChecklistTest(unittest.TestCase):
    def test_transfer_checklist_has_the_five_groups(self):
        headings = _headings(_read("移送前自检清单.template.md"))
        self.assertEqual({"文书", "证据", "手续", "涉案财物", "在逃人员"}, set(headings))


class ThreeZoneTemplatesTest(unittest.TestCase):
    """T004：工作区 README 与展示区索引占位版的结构。"""

    WORKSPACE_ILLEGAL_CHARS = '\\/:*?"<>|()（）#'

    def test_workspace_readme_explains_the_three_zones(self):
        text = _read("00-工作区-README.template.md")
        self.assertEqual(
            {"三区怎么用", "默认落点", "草稿自由，但有两条硬边界", "收口时才整理"},
            set(_headings(text)),
        )
        rows = _table_after_header(text, ("区", "位置", "放什么", "什么时候动"))
        self.assertIsNotNone(rows, "三区表缺失")
        self.assertEqual({"工作区", "展示区", "存放区"}, {row[0] for row in rows})
        self.assertIn("`00-工作区/`", _section_text(text, "默认落点"))

    def test_workspace_readme_names_the_two_hard_boundaries(self):
        section = _section_text(
            _read("00-工作区-README.template.md"), "草稿自由，但有两条硬边界"
        )
        for character in self.WORKSPACE_ILLEGAL_CHARS:
            self.assertIn(character, section, "缺非法字符：%r" % character)
        self.assertIn("[[fact:", section)

    def test_case_index_uses_the_fixed_five_sections(self):
        text = _read("案件索引.template.md")
        self.assertEqual(
            {
                "一、家里有什么",
                "二、要你处理",
                "三、专题主线",
                "四、最近变动（按日期倒序，最多 10 条）",
                "五、人员速览",
            },
            set(_headings(text)),
        )
        self.assertTrue(text.startswith("# 案件索引 · "))

    def test_case_index_has_the_three_key_tables_and_nine_rows(self):
        text = _read("案件索引.template.md")
        # 表缺失时 `or []` 让断言报出空列表，而不是 None 迭代的 TypeError。
        overview = _table_after_header(text, ("区", "数量", "构成", "入口"))
        self.assertEqual(
            ["材料", "证据", "研判", "线索", "印证", "任务", "人员", "文书", "工作区"],
            [row[0] for row in overview or []],
        )
        # 另两张表是占位表头：模板阶段必须 0 行，数据由 digest 重新生成。
        self.assertEqual(
            [],
            _table_after_header(text, ("专题", "目的", "状态", "产物", "最近")),
            "「三、专题主线」表缺失或不是空占位表",
        )
        self.assertEqual(
            [],
            _table_after_header(
                text, ("人", "身份", "角色/层级", "状态", "关联 E", "关联 L")
            ),
            "「五、人员速览」表缺失或不是空占位表",
        )

    def test_case_index_says_digest_regenerates_it_wholesale(self):
        text = _read("案件索引.template.md")
        self.assertIn("整份重生", text)
        self.assertIn("scripts/digest.py", text)


# 022 T009：完整文档契约（contract §1.3–§1.5 / data-model §4–§5）。
# 只钉结构（标题、行数、表头、关键词、长度、禁用词），不逐字复制 47 条话术（research R8）。
USAGE_GUIDE_SCENARIO_HEADER = ("场景", "你可以这样说", "AI 会先做什么")
USAGE_GUIDE_PREFIX_HEADER = ("前缀", "含义", "用在哪")
USAGE_GUIDE_PREFIX_HEADING = "编号速查"
USAGE_GUIDE_PREFIXES = ("M", "E", "L", "T", "P", "O", "V", "C", "D", "Z", "F", "A")
USAGE_GUIDE_BOUNDARY_GROUP = "八、边界与文件速查"
USAGE_GUIDE_GROUPS = (
    ("一、材料进来怎么处理", 7),
    ("二、每天记动态", 5),
    ("三、台账、人员与证据", 10),
    ("四、研判与法律适用", 7),
    ("五、阶段、时限与自检", 5),
    ("六、抓捕筹备、收网与报告", 7),
    ("七、收口、变更与刷新", 6),
    (USAGE_GUIDE_BOUNDARY_GROUP, 0),
)

# 每组至少命中一组关键词；组内多个候选按「或」判定（brief 的 `/` 裁定）。
USAGE_GUIDE_KEYWORDS = {
    "一、材料进来怎么处理": (
        ("扫描",),
        ("归档",),
        ("99-其他",),
        ("摘录",),
        ("文书",),
        ("解析",),
        ("状态",),
    ),
    "二、每天记动态": (
        ("今日动态",),
        ("会议",),
        ("沟通",),
        ("原始记录",),
        ("补记", "汇总"),
    ),
    "三、台账、人员与证据": (
        ("人员",),
        ("档案",),
        ("组织",),
        ("线索",),
        ("任务",),
        ("印证",),
        ("证据",),
        ("F 清单",),
        ("命名",),
        ("新建目录",),
    ),
    "四、研判与法律适用": (
        ("专题",),
        ("研判报告",),
        ("回写",),
        ("复核",),
        ("法律依据",),
        ("适用分析",),
        ("过期",),
    ),
    "五、阶段、时限与自检": (
        ("阶段",),
        ("法制审核",),
        ("时限",),
        ("移送前",),
        ("校验",),
    ),
    "六、抓捕筹备、收网与报告": (
        ("抓捕对象",),
        ("方案", "编组"),
        ("资料发放",),
        ("讯问",),
        ("收网", "案后"),
        ("人员研判报告",),
        ("Markdown",),
    ),
    "七、收口、变更与刷新": (
        ("收口",),
        ("清工作区",),
        ("重跑",),
        ("收口后核对",),
        ("变更",),
        ("刷新",),
    ),
    USAGE_GUIDE_BOUNDARY_GROUP: (
        ("先清单后落账", "才落", "清单后"),
        ("删除确认", "单独确认", "删除、覆盖"),
        ("不定罪", "不定罪名"),
        ("材料只读",),
        ("台账唯一源", "台账是唯一源", "唯一源"),
        ("脚本失败明说", "脚本跑不了", "跑不了会明说"),
    ),
}

# 第八组七条硬边界：每条是若干「或」关键词组，全部命中才算覆盖语义。
USAGE_GUIDE_HARD_BOUNDARIES = (
    (
        "先清单后落账",
        (("先清单后落账", "清单"), ("人确认", "确认后")),
    ),
    (
        "删除/覆盖/移动单独确认且材料只读",
        (("删除",), ("覆盖",), ("移动",), ("单独确认",), ("材料只读",)),
    ),
    (
        "不替人决定抓谁、不定罪名",
        (
            ("不定罪", "不定罪名"),
            ("不能当证据", "不是证据"),
            ("抓谁",),
            ("不替人决定", "抓谁由人", "由人决定"),
        ),
    ),
    (
        "已签发文档不改原文、变更只进变更日志",
        (("不改原文",), ("变更日志",)),
    ),
    (
        "台账唯一源、派生内容只改托管块",
        (("台账是唯一源", "台账唯一源"), ("托管块",)),
    ),
    (
        "不内置法律全文",
        (("不内置法律全文", "法律全文"),),
    ),
    (
        "脚本跑不了会明说",
        (
            ("脚本跑不了", "脚本失败明说", "跑不了会明说"),
            ("明说", "不谎称"),
        ),
    ),
)

# 第八组文件速查至少这 10 项（contract §1.5）。
USAGE_GUIDE_FILE_INDEX = (
    "案件信息.md",
    "材料/00-材料登记表.md",
    "证据/证据索引.md",
    "研判/00-研判索引.md",
    "专案协同/",
    "法律适用/00-索引.md",
    "变更日志.md",
    "01-展示区/案件索引.md",
    "01-展示区/看板.html",
    "00-工作区/",
)

USAGE_GUIDE_FORBIDDEN_STATE_WORDS = (
    "未入队",
    "排队中",
    "解析中",
    "已解析",
    "有问题",
    "已跳过",
)
USAGE_GUIDE_FORBIDDEN_SECOND_CUT = ("单位分册", "冻结发放版", "finalize")
USAGE_GUIDE_MAX_FULL_CHARS = 4000
# FR-007：AI 列必须是可执行的确认点，不能只写功能名或「无」。真实 47 条全部命中至少一个动作词。
USAGE_GUIDE_AI_ACTION_MARKERS = (
    "报", "列", "写", "建", "跑", "读", "查", "核", "生", "更", "落", "对",
    "给", "分", "按", "提", "确", "回", "刷", "归", "计", "标", "补", "记",
    "录", "导", "转", "摘", "扫", "问", "走", "判", "填", "取", "跟", "拆",
    "收", "出", "保", "留", "醒", "说", "明", "清",
)
USAGE_GUIDE_AI_EMPTY_VALUES = ("无", "略", "同上", "见上", "不适用", "N/A")


def _missing_keyword_requirements(text, requirements):
    """返回未命中的关键词组（每组是若干候选，命中其一即算命中）。"""
    missing = []
    for alternatives in requirements:
        if any(alternative in text for alternative in alternatives):
            continue
        missing.append(" 或 ".join(alternatives))
    return missing


class UsageGuideTest(unittest.TestCase):
    """T005：022《使用说明》首屏契约（contract §1.2 / design §4.2）。

    首屏定义为「从 H1 到包含『不用记编号』的那一行（含）」。
    模板由 T006 创建；本任务先钉住顺序与长度，模板缺失时应红。
    """

    TEMPLATE = "使用说明.template.md"
    H1 = "# 使用说明"
    ONBOARDING_HEADING = "30 秒上手"
    COACH_HEADING = "不知道从哪开始，先问这一句"
    COACH_SENTENCE = (
        "我是第一次用，先告诉我这个案件进行到哪一步了、下一步能做什么。"
    )
    ANCHOR = "不用记编号，直接说人话；编号由 AI 从台账推导"
    MAX_FIRST_SCREEN_CHARS = 350

    def _first_screen(self, text):
        lines = text.splitlines()
        h1_index = None
        for index, line in enumerate(lines):
            if line.startswith("# "):
                h1_index = index
                break
        self.assertIsNotNone(h1_index, "使用说明缺少 H1")
        end_index = None
        for index in range(h1_index, len(lines)):
            if "不用记编号" in lines[index]:
                end_index = index
                break
        self.assertIsNotNone(end_index, "首屏缺少结束标记：不用记编号")
        return "\n".join(lines[h1_index:end_index + 1])

    def test_usage_guide_template_is_readable_and_non_empty(self):
        text = _read(self.TEMPLATE)
        self.assertTrue(text.strip(), "使用说明模板为空")

    def test_usage_guide_has_exactly_one_h1_with_the_exact_text(self):
        h1 = [line for line in _read(self.TEMPLATE).splitlines() if line.startswith("# ")]
        self.assertEqual(1, len(h1), "H1 数量：%r" % h1)
        self.assertEqual(self.H1, h1[0].strip())

    def test_first_screen_sections_use_the_exact_headings(self):
        headings = _headings(_read(self.TEMPLATE))
        first_screen_headings = [
            heading
            for heading in headings
            if heading in (self.ONBOARDING_HEADING, self.COACH_HEADING)
        ]
        self.assertEqual(
            [self.ONBOARDING_HEADING, self.COACH_HEADING], first_screen_headings
        )

    def test_first_screen_positioning_is_one_line(self):
        screen = self._first_screen(_read(self.TEMPLATE))
        matches = [
            line
            for line in screen.splitlines()
            if "材料/00-待归档/" in line
            and "右栏" in line
            and "对 AI 说一句话" in line
        ]
        self.assertEqual(1, len(matches), "定位句必须一行说完：%r" % matches)

    def test_first_screen_items_appear_in_the_contract_order(self):
        screen = self._first_screen(_read(self.TEMPLATE))
        # 只做存在性检查，不参与排序：自然语序可能写成「第一步可跳过（已有工作区）」。
        self.assertIn("已有工作区", screen, "首屏没注明已有工作区")
        ordered = (
            self.H1,
            "材料/00-待归档/",
            "## 30 秒上手",
            "建工作区",
            "放材料",
            "扫描待归档材料并登记",
            "跳过第一步",
            "## 不知道从哪开始，先问这一句",
            self.COACH_SENTENCE,
            self.ANCHOR,
        )
        cursor = 0
        for item in ordered:
            index = screen.find(item, cursor)
            self.assertNotEqual(-1, index, "首屏缺少或顺序错：%s" % item)
            cursor = index + len(item)

    def test_first_screen_is_at_most_350_non_whitespace_characters(self):
        screen = self._first_screen(_read(self.TEMPLATE))
        length = len("".join(screen.split()))
        self.assertLessEqual(
            length,
            self.MAX_FIRST_SCREEN_CHARS,
            "首屏非空白字符 %d 超过 %d" % (length, self.MAX_FIRST_SCREEN_CHARS),
        )

    # ---- T009：完整文档契约（contract §1.3–§1.5）----

    def test_numbering_quick_reference_has_one_section_with_twelve_prefixes(self):
        text = _read(self.TEMPLATE)
        headings = _headings(text)
        self.assertEqual(
            1,
            headings.count(USAGE_GUIDE_PREFIX_HEADING),
            "`## %s` 应恰好一个，实得 %d；全部二级标题：%r"
            % (USAGE_GUIDE_PREFIX_HEADING, headings.count(USAGE_GUIDE_PREFIX_HEADING), headings),
        )
        self.assertIn(self.COACH_HEADING, headings, "缺少首屏小节：%s" % self.COACH_HEADING)
        self.assertIn(
            USAGE_GUIDE_GROUPS[0][0], headings,
            "缺少第一组：%s" % USAGE_GUIDE_GROUPS[0][0],
        )
        prefix_index = headings.index(USAGE_GUIDE_PREFIX_HEADING)
        self.assertLess(
            headings.index(self.COACH_HEADING),
            prefix_index,
            "编号速查必须位于首屏之后",
        )
        self.assertLess(
            prefix_index,
            headings.index(USAGE_GUIDE_GROUPS[0][0]),
            "编号速查必须位于八组之前",
        )

        section = _section_text(text, USAGE_GUIDE_PREFIX_HEADING)
        tables = [
            (header, separator, rows)
            for header, separator, rows in _table_blocks(section)
            if tuple(header) == USAGE_GUIDE_PREFIX_HEADER
        ]
        self.assertEqual(
            1,
            len(tables),
            "`## %s` 内应有且只有一张表头为 %r 的表，实得 %d 张"
            % (USAGE_GUIDE_PREFIX_HEADING, USAGE_GUIDE_PREFIX_HEADER, len(tables)),
        )
        _header, separator, rows = tables[0]
        self.assertEqual(
            len(USAGE_GUIDE_PREFIX_HEADER),
            len(separator),
            "编号速查分隔行列数：%r" % (separator,),
        )
        self.assertEqual(12, len(rows), "编号速查数据行数应为 12，实得 %d" % len(rows))
        prefixes = [row[0] for row in rows]
        self.assertEqual(
            set(USAGE_GUIDE_PREFIXES),
            set(prefixes),
            "编号速查前缀不符：缺 %r，多 %r"
            % (
                sorted(set(USAGE_GUIDE_PREFIXES) - set(prefixes)),
                sorted(set(prefixes) - set(USAGE_GUIDE_PREFIXES)),
            ),
        )
        for index, row in enumerate(rows, start=1):
            self.assertEqual(3, len(row), "编号速查第 %d 行列数：%r" % (index, row))
            for column, cell in enumerate(row):
                self.assertTrue(
                    cell,
                    "编号速查第 %d 行第 %d 列为空：%r" % (index, column + 1, row),
                )

    def test_group_headings_are_exactly_the_eight_contract_sections_in_order(self):
        headings = _headings(_read(self.TEMPLATE))
        expected = [
            self.ONBOARDING_HEADING,
            self.COACH_HEADING,
            USAGE_GUIDE_PREFIX_HEADING,
        ] + [title for title, _count in USAGE_GUIDE_GROUPS]
        unexpected = [heading for heading in headings if heading not in set(expected)]
        self.assertEqual(
            [],
            unexpected,
            "出现契约外的二级小节：%r" % (unexpected,),
        )
        self.assertEqual(
            expected,
            headings,
            "二级小节顺序/数量不符：期望 %r，实得 %r" % (expected, headings),
        )

    def test_each_scenario_group_has_one_table_with_the_exact_header(self):
        text = _read(self.TEMPLATE)
        for title, _count in USAGE_GUIDE_GROUPS:
            with self.subTest(group=title):
                section = _section_text(text, title)
                tables = [
                    (header, separator, rows)
                    for header, separator, rows in _table_blocks(section)
                    if tuple(header) == USAGE_GUIDE_SCENARIO_HEADER
                ]
                expected = 0 if title == USAGE_GUIDE_BOUNDARY_GROUP else 1
                self.assertEqual(
                    expected,
                    len(tables),
                    "「%s」应有 %d 张表头为 %r 的场景表，实得 %d 张"
                    % (title, expected, USAGE_GUIDE_SCENARIO_HEADER, len(tables)),
                )
                for _header, separator, _rows in tables:
                    self.assertEqual(
                        len(USAGE_GUIDE_SCENARIO_HEADER),
                        len(separator),
                        "「%s」场景表分隔行列数：%r" % (title, separator),
                    )

    def test_scenario_row_counts_match_the_contract_and_total_47(self):
        text = _read(self.TEMPLATE)
        total = 0
        for title, expected_count in USAGE_GUIDE_GROUPS:
            with self.subTest(group=title):
                section = _section_text(text, title)
                rows = _table_after_header(section, USAGE_GUIDE_SCENARIO_HEADER)
                if title == USAGE_GUIDE_BOUNDARY_GROUP:
                    self.assertEqual(
                        None,
                        rows,
                        "「%s」不应有场景表，实得 %r 行" % (title, rows),
                    )
                    continue
                self.assertIsNotNone(rows, "「%s」缺少场景表" % title)
                self.assertEqual(
                    expected_count,
                    len(rows),
                    "「%s」场景行数应为 %d，实得 %d" % (title, expected_count, len(rows)),
                )
                total += len(rows)
        self.assertEqual(47, total, "场景行数合计应为 47，实得 %d" % total)

    def test_every_scenario_row_has_three_non_empty_cells(self):
        text = _read(self.TEMPLATE)
        for title, _count in USAGE_GUIDE_GROUPS:
            if title == USAGE_GUIDE_BOUNDARY_GROUP:
                continue
            with self.subTest(group=title):
                section = _section_text(text, title)
                rows = _table_after_header(section, USAGE_GUIDE_SCENARIO_HEADER)
                self.assertIsNotNone(rows, "「%s」缺少场景表" % title)
                for index, row in enumerate(rows, start=1):
                    self.assertEqual(
                        3,
                        len(row),
                        "「%s」第 %d 行列数应为 3：%r" % (title, index, row),
                    )
                    for column, cell in enumerate(row):
                        self.assertTrue(
                            cell,
                            "「%s」第 %d 行第 %d 列为空：%r"
                            % (title, index, column + 1, row),
                        )

    def test_every_scenario_row_states_an_ai_confirmation_point(self):
        # FR-007：只断三列非空挡不住「无 / x」；这里要求 AI 列含动作词，且不是空话占位。
        text = _read(self.TEMPLATE)
        for title, _count in USAGE_GUIDE_GROUPS:
            if title == USAGE_GUIDE_BOUNDARY_GROUP:
                continue
            with self.subTest(group=title):
                rows = _table_after_header(
                    _section_text(text, title), USAGE_GUIDE_SCENARIO_HEADER
                )
                self.assertIsNotNone(rows, "「%s」缺少场景表" % title)
                for index, row in enumerate(rows, start=1):
                    ai = row[2].strip()
                    self.assertNotIn(
                        ai,
                        USAGE_GUIDE_AI_EMPTY_VALUES,
                        "「%s」第 %d 行的 AI 列是空话：%r" % (title, index, ai),
                    )
                    self.assertTrue(
                        any(marker in ai for marker in USAGE_GUIDE_AI_ACTION_MARKERS),
                        "「%s」第 %d 行的 AI 列没有动作/确认点：%r"
                        % (title, index, ai),
                    )

    def _row_by_scenario(self, rows, scenario, group):
        matches = [row for row in (rows or []) if row[0] == scenario]
        self.assertEqual(
            1,
            len(matches),
            "「%s」中场景 %r 应恰好 1 行，实得 %r" % (group, scenario, matches),
        )
        return matches[0]

    def test_reviewed_document_fixes_are_pinned(self):
        # code review I1/I3：T018 与最终评审修过的 4 处口径必须有用例，回退旧文要变红。
        text = _read(self.TEMPLATE)
        prefix_rows = _table_after_header(
            _section_text(text, USAGE_GUIDE_PREFIX_HEADING), USAGE_GUIDE_PREFIX_HEADER
        )
        self.assertIsNotNone(prefix_rows, "缺少编号速查表")
        p_row = self._row_by_scenario(prefix_rows, "P", USAGE_GUIDE_PREFIX_HEADING)
        for word in ("关系人", "证人", "不编号"):
            self.assertIn(word, p_row[2], "编号速查 P 行缺少 %r：%r" % (word, p_row))

        group_four = USAGE_GUIDE_GROUPS[3][0]
        topic_rows = _table_after_header(
            _section_text(text, group_four), USAGE_GUIDE_SCENARIO_HEADER
        )
        topic = self._row_by_scenario(topic_rows, "开专题", group_four)
        self.assertIn("E/F/A", topic[2], "开专题溯源输入应为 E/F/A：%r" % (topic,))
        self.assertNotIn("M/E/L", topic[2], "开专题不得退回 M/E/L：%r" % (topic,))
        stale = self._row_by_scenario(topic_rows, "报告过期", group_four)
        self.assertIn("MVP 不检测是否过期", stale[2], "报告过期必须写 MVP 快照口径：%r" % (stale,))
        self.assertIn("人工重跑生成", stale[2], "报告过期必须写人工重跑：%r" % (stale,))
        self.assertNotIn(
            "哈希/日期报过期", stale[2], "报告过期不得承诺哈希/日期检测：%r" % (stale,)
        )

        group_five = USAGE_GUIDE_GROUPS[4][0]
        check_rows = _table_after_header(
            _section_text(text, group_five), USAGE_GUIDE_SCENARIO_HEADER
        )
        check = self._row_by_scenario(check_rows, "校验", group_five)
        self.assertIn("先跑 `digest`", check[2], "校验必须先跑 digest：%r" % (check,))
        self.assertIn("再跑校验器", check[2], "校验必须再跑校验器：%r" % (check,))
        self.assertIn("校验器只读", check[2], "校验器必须写明只读：%r" % (check,))
        self.assertLess(
            check[2].index("digest"),
            check[2].index("校验器"),
            "digest 必须先于校验器：%r" % (check,),
        )

        group_six = USAGE_GUIDE_GROUPS[5][0]
        report_rows = _table_after_header(
            _section_text(text, group_six), USAGE_GUIDE_SCENARIO_HEADER
        )
        report = self._row_by_scenario(report_rows, "人员研判报告", group_six)
        self.assertIn("重新 `check`", report[2], "migrate 后必须重新 check：%r" % (report,))

    def test_each_scenario_group_covers_its_topic_keywords(self):
        text = _read(self.TEMPLATE)
        for title, requirements in USAGE_GUIDE_KEYWORDS.items():
            with self.subTest(group=title):
                section = _section_text(text, title)
                missing = _missing_keyword_requirements(section, requirements)
                self.assertEqual(
                    [],
                    missing,
                    "「%s」缺少主题关键词：%s" % (title, "；".join(missing)),
                )

    def test_group_eight_covers_the_seven_hard_boundaries(self):
        section = _section_text(_read(self.TEMPLATE), USAGE_GUIDE_BOUNDARY_GROUP)
        for label, requirements in USAGE_GUIDE_HARD_BOUNDARIES:
            with self.subTest(boundary=label):
                missing = _missing_keyword_requirements(section, requirements)
                self.assertEqual(
                    [],
                    missing,
                    "第八组未覆盖硬边界「%s」：缺 %s" % (label, "；".join(missing)),
                )

    def test_group_eight_file_index_lists_the_ten_required_paths(self):
        section = _section_text(_read(self.TEMPLATE), USAGE_GUIDE_BOUNDARY_GROUP)
        missing = [path for path in USAGE_GUIDE_FILE_INDEX if path not in section]
        self.assertEqual(
            [],
            missing,
            "第八组文件速查缺少 %d 项：%r" % (len(missing), missing),
        )

    def test_full_document_is_at_most_4000_non_whitespace_characters(self):
        text = _read(self.TEMPLATE)
        length = len("".join(text.split()))
        self.assertLessEqual(
            length,
            USAGE_GUIDE_MAX_FULL_CHARS,
            "全文非空白字符 %d 超过 %d" % (length, USAGE_GUIDE_MAX_FULL_CHARS),
        )

    def test_usage_guide_has_no_forbidden_literals(self):
        text = _read(self.TEMPLATE)
        article = LEGAL_ARTICLE.search(text)
        self.assertEqual(
            False,
            bool(article),
            "使用说明含法律条文正文：%r" % (article,),
        )
        for word in USAGE_GUIDE_FORBIDDEN_STATE_WORDS:
            self.assertNotIn(word, text, "使用说明出现平台状态字面量：%s" % word)
        for word in USAGE_GUIDE_FORBIDDEN_SECOND_CUT:
            self.assertNotIn(word, text, "使用说明出现未交付入口：%s" % word)


class AgentsRetrievalRulesTest(unittest.TestCase):
    """023 T002 / design §3.1：`AGENTS.template.md` 的「检索约定」结构。

    只钉设计明确要求的结构：唯一小节、位置、13 行路由、4 条编号规则、
    不混入台账列定义。模板当前没有该节 ⇒ 本类全红，T003 补齐后转绿。
    """

    TEMPLATE = "AGENTS.template.md"

    def _heading_line_indexes(self, text, heading):
        """围栏代码块之外的 `## <heading>` 行号（0 起）。"""
        indexes = []
        in_fence = False
        for index, line in enumerate(text.splitlines()):
            stripped = line.strip()
            if stripped.startswith("```") or stripped.startswith("~~~"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            if stripped == "## " + heading:
                indexes.append(index)
        return indexes

    def test_retrieval_section_appears_once_outside_fenced_blocks(self):
        indexes = self._heading_line_indexes(
            _read(self.TEMPLATE), AGENTS_RETRIEVAL_HEADING
        )
        self.assertEqual(
            1,
            len(indexes),
            "`## %s` 应恰好出现一次（围栏代码块内不算），实得 %d 次：%r"
            % (AGENTS_RETRIEVAL_HEADING, len(indexes), indexes),
        )

    def test_retrieval_section_sits_between_hard_boundaries_and_numbering(self):
        text = _read(self.TEMPLATE)
        hard = self._heading_line_indexes(text, "硬边界")
        retrieval = self._heading_line_indexes(text, AGENTS_RETRIEVAL_HEADING)
        numbering = self._heading_line_indexes(text, "编号与命名")
        self.assertEqual(1, len(hard), "`## 硬边界` 应恰好一个，实得 %d" % len(hard))
        self.assertEqual(
            1, len(numbering), "`## 编号与命名` 应恰好一个，实得 %d" % len(numbering)
        )
        self.assertEqual(
            1,
            len(retrieval),
            "`## %s` 应恰好一个，实得 %d" % (AGENTS_RETRIEVAL_HEADING, len(retrieval)),
        )
        self.assertLess(hard[0], retrieval[0], "「检索约定」必须在「硬边界」之后")
        self.assertLess(retrieval[0], numbering[0], "「检索约定」必须在「编号与命名」之前")

    def test_route_table_has_thirteen_rows_and_the_exact_first_read_paths(self):
        section = _section_text(_read(self.TEMPLATE), AGENTS_RETRIEVAL_HEADING)
        tables = [
            (header, separator, rows)
            for header, separator, rows in _table_blocks(section)
            if tuple(header) == AGENTS_RETRIEVAL_TABLE_HEADER
        ]
        self.assertEqual(
            1,
            len(tables),
            "「%s」内应有且只有一张表头为 %r 的路由表，实得 %d 张"
            % (AGENTS_RETRIEVAL_HEADING, AGENTS_RETRIEVAL_TABLE_HEADER, len(tables)),
        )
        _header, separator, rows = tables[0]
        self.assertEqual(
            len(AGENTS_RETRIEVAL_TABLE_HEADER),
            len(separator),
            "路由表分隔行列数：%r" % (separator,),
        )
        self.assertEqual(13, len(rows), "路由表数据行应为 13，实得 %d" % len(rows))
        for index, row in enumerate(rows, start=1):
            self.assertEqual(3, len(row), "路由表第 %d 行列数应为 3：%r" % (index, row))
        self.assertEqual(
            list(AGENTS_RETRIEVAL_FIRST_READ),
            [row[1] for row in rows],
            "路由表「先读」列与设计 §3.1 不逐字一致",
        )
        self.assertEqual(
            list(AGENTS_RETRIEVAL_TABLE_KEYS),
            [row[2] for row in rows],
            "路由表「主键」列与 FR-002 不逐字一致",
        )

    def test_four_ordered_rules_cover_the_required_topics(self):
        section = _section_text(_read(self.TEMPLATE), AGENTS_RETRIEVAL_HEADING)
        rules = [
            line.strip()
            for line in section.splitlines()
            if NUMBERING.match(line.strip())
        ]
        self.assertEqual(
            4, len(rules), "「%s」应恰有四条编号规则，实得 %d：%r"
            % (AGENTS_RETRIEVAL_HEADING, len(rules), rules),
        )
        for index, (rule, requirements) in enumerate(
            zip(rules, AGENTS_RETRIEVAL_RULE_KEYWORDS), start=1
        ):
            self.assertEqual(
                True,
                bool(re.match(r"^%d[.、]\s" % index, rule)),
                "第 %d 条规则的编号不对：%r" % (index, rule),
            )
            missing = _missing_keyword_requirements(rule, requirements)
            self.assertEqual(
                [],
                missing,
                "第 %d 条规则缺少必需子句：%s；实得 %r"
                % (index, "；".join(missing), rule),
            )

    def test_section_matches_design_verbatim(self):
        # FR-002：模板该节正文必须与设计 §3.1 逐字一致（含表格、规则与段间空行）。
        lines = _section_text(_read(self.TEMPLATE), AGENTS_RETRIEVAL_HEADING).splitlines()
        # `_section_text` 止于下一条 `## `，会带上尾随空行；设计常量不含尾部空行。
        while lines and not lines[-1].strip():
            lines.pop()
        expected = AGENTS_RETRIEVAL_SECTION_VERBATIM.splitlines()
        for index, (actual, wanted) in enumerate(zip(lines, expected)):
            if actual != wanted:
                self.fail(
                    "「%s」第 %d 行与设计 §3.1 不逐字一致：\n实得 %r\n期望 %r"
                    % (AGENTS_RETRIEVAL_HEADING, index + 1, actual, wanted)
                )
        self.assertEqual(
            expected,
            lines,
            "「%s」正文行数与设计 §3.1 不一致：实得 %d 行、期望 %d 行"
            % (AGENTS_RETRIEVAL_HEADING, len(lines), len(expected)),
        )

    def test_no_ledger_column_definitions_leak_into_the_section(self):
        section = _section_text(_read(self.TEMPLATE), AGENTS_RETRIEVAL_HEADING)
        # 除路由表外不得再出现任何表；这样非已知表头的新表/微调表头也挡住。
        tables = _table_blocks(section)
        self.assertEqual(
            1,
            len(tables),
            "「%s」除路由表外不得出现其他表，实得 %d 张：%r"
            % (
                AGENTS_RETRIEVAL_HEADING,
                len(tables),
                [header for header, _separator, _rows in tables],
            ),
        )
        self.assertEqual(
            AGENTS_RETRIEVAL_TABLE_HEADER,
            tuple(tables[0][0]),
            "「%s」内唯一一张表必须是路由表" % AGENTS_RETRIEVAL_HEADING,
        )
        # 非表格形式的列定义也不得混入：用设计原文不会出现的特征列名做出现性检查。
        leaked = [
            word
            for word in AGENTS_RETRIEVAL_FORBIDDEN_COLUMN_WORDS
            if word in section
        ]
        self.assertEqual(
            [],
            leaked,
            "「%s」混入台账列定义（设计 §3.1 要求留在 references/）：%r"
            % (AGENTS_RETRIEVAL_HEADING, leaked),
        )


if __name__ == "__main__":
    unittest.main()
