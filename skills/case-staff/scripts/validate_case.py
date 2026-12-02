"""校验案件工作区（017-case-staff / FR-080 ~ FR-083）。

契约见 ``docs/superpowers/specs/017-case-staff/contracts/case-staff-commands.md`` §2，
检查清单见 ``docs/superpowers/specs/017-case-staff/data-model.md`` §7。
检查分两组：**核心检查**（引用 / 编号 / E / A / L/V/T / D / M / 阶段）
与**规则检查**（命名 / 积压 / 逾期 / 跨文档矛盾，T006）；``--strict`` 时警告计为失败。

设计约束：

- 表格解析与状态字面量一律复用 ``scripts/lib/``（契约 §2「禁止另写一份」）；
- 每条检查是独立函数，统一返回 ``[{file, line, code, message}]`` 并追加到
  ``Context``，便于 T006 继续加检查而不动主干；
- 核心台账缺失 / 表格解析失败都是**错误**，不然校验器会对空项目静默绿；
- 输出 ``{ok, errors, warnings, counts}``，排序稳定 ``(file, line, code, message)``；
- 有错误退出码 2；无错误但有警告且 ``--strict`` 退出码 1；否则 0。

只依赖 Python 3 标准库，不联网，不写项目根以外。
"""

import argparse
import datetime
import io
import json
import os
import re
import sys

# ``python -I``（隔离模式）不把脚本目录放进 sys.path；直接执行脚本时靠这一行
# 才能导入同目录的 ``lib/``。以 ``scripts.validate_case`` 导入时首行即可命中。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts.lib import constants, tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    from lib import constants, tables

# 目录白名单与「初始化模板文件」以初始化脚本的清单为唯一出处（data-model §1.1/§1.2），
# 避免校验器里再抄一份 44 个目录。
try:
    from scripts import init_case
except ImportError:  # 直接以脚本方式执行
    import init_case

CASE_INFO = "案件信息.md"
M_LEDGER = "材料/00-材料登记表.md"
E_LEDGER = "证据/证据索引.md"
A_LEDGER = "研判/00-研判索引.md"
T_LEDGER = "专案协同/03-任务盯办/00-任务台账.md"
L_LEDGER = "专案协同/04-线索流转/00-线索台账.md"
V_LEDGER = "专案协同/05-印证核实/00-印证台账.md"
P_LEDGER = "专案协同/06-人员与组织/00-人员台账.md"
O_LEDGER = "专案协同/06-人员与组织/01-组织架构.md"
D_LEDGER = "文书/00-文书登记表.md"
# 019 data-model §2.4：摘录台账 Z（路径 / 表头 / 受控值以 constants 为唯一出处）。
Z_LEDGER = constants.Z_LEDGER
Z_HEADER = constants.Z_HEADER
Z_ID = Z_HEADER[0]
# FR-018：展示区索引（路径在本文件内定义，不反向导入 digest 的实现细节）。
INDEX_FILE = "01-展示区/案件索引.md"
# 页头第二行固定为 `> 生成于 … ｜ 数据基准 YYYY-MM-DD HH:MM ｜ …`（research R10）。
INDEX_BASELINE_RE = re.compile(r"数据基准\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})")
# 新项目占位模板的「数据基准」是 `—`：尚未生成，静默跳过（data-model §8「占位版不误报」）。
INDEX_PLACEHOLDER_RE = re.compile(r"数据基准\s+—")

M_HEADER = ("M编号", "原文件名", "当前路径", "材料类型", "上传时间", "关联E", "状态", "备注")
E_HEADER = (
    "E编号", "法定种类", "证据名称", "来源M", "提取人", "提取时间", "提取地点",
    "保管链", "证明内容", "待证事实", "证明力/局限", "印证证据", "原件/介质存放地",
    "哈希/校验", "风险标记", "状态", "确认人", "确认时间",
)
A_HEADER = (
    "A编号", "日期", "主题/问题", "输入E/F/A", "推理摘要", "结论（事实说明什么）",
    "新线索L", "置信度", "状态", "产出/下一步", "复核人",
)
T_HEADER = ("T编号", "任务", "责任人", "期限", "状态", "来源", "反馈", "备注")
L_HEADER = ("L编号", "发现日期", "线索内容", "来源", "状态", "下一步", "转研判A", "备注")
V_HEADER = ("V编号", "日期", "对应L", "核实内容", "结果", "依据E", "回写", "备注")
P_HEADER = (
    "P编号", "姓名", "别名", "身份", "角色/层级", "单位/组织",
    "状态", "关联L/E", "对象页", "备注",
)
O_HEADER = ("O编号", "名称", "类型", "上级O", "涉及人员P", "备注")
# 印证行必须同时挂线索与证据；收口写入（closeout）复用这一条前提（#002-06）。
V_REQUIRED_COLUMNS = ("对应L", "依据E")
D_HEADER = ("D编号", "文档", "路径", "来源记录", "模板", "状态", "源版本（指纹）", "复核人", "复核时间")
STAGE_HEADER = ("阶段", "状态", "开始日期", "法定期限或节点", "负责人", "下一步", "阻塞或风险", "完成标志")

# (前缀, 台账路径, 表头, 编号列)
LEDGER_SPECS = (
    ("M", M_LEDGER, M_HEADER, "M编号"),
    ("E", E_LEDGER, E_HEADER, "E编号"),
    ("A", A_LEDGER, A_HEADER, "A编号"),
    ("T", T_LEDGER, T_HEADER, "T编号"),
    ("L", L_LEDGER, L_HEADER, "L编号"),
    ("V", V_LEDGER, V_HEADER, "V编号"),
    ("P", P_LEDGER, P_HEADER, "P编号"),
    ("O", O_LEDGER, O_HEADER, "O编号"),
    ("D", D_LEDGER, D_HEADER, "D编号"),
    ("Z", Z_LEDGER, Z_HEADER, Z_ID),
)

REQUIRED_FILES = (
    CASE_INFO,
    M_LEDGER,
    E_LEDGER,
    A_LEDGER,
    T_LEDGER,
    L_LEDGER,
    V_LEDGER,
    P_LEDGER,
    O_LEDGER,
    D_LEDGER,
    Z_LEDGER,
)

STAGES = (
    "分析研判",
    "调查取证",
    "沟通对接",
    "落地侦查",
    "收网抓捕",
    "询问讯问",
    "报捕起诉",
)

# data-model §4.2：法律文书节点目录；这三道必须有复核人 + 复核时间。
LEGAL_DOCUMENT_PREFIXES = ("文书/报捕/", "文书/起诉/", "文书/内部审批/")

# 引用扫描的前缀（data-model §7「引用」组）：E/A/L/T；E/A 从索引取，L/T 从台账取。
REFERENCE_RE = re.compile(r"(?<![A-Za-z0-9])([EALT])(\d{3,})(?!\d)")
# P/O 也是跨文档主数据（文书名、抓捕清单、O 的「涉及人员P」）：
# 只认行内代码之外的编号——`P001-姓名/` 这类是目录/格式示例，不是引用。
MEMBER_REF_RE = re.compile(r"(?<![A-Za-z0-9])([PO])(\d{3,})(?!\d)")
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")
# 《案件信息》的「基本信息」分区：模板写作 `## 基本信息`，用户改写时常加前置编号
# （`一、` / `1.` / `（一）`）或用全角空格。两个读者共用这一处判定——本模块的引用
# 豁免与 person_report 的取案名（#002-06：同一前提别两处各写）。
BASIC_INFO_HEADING_RE = re.compile(
    r"^##\s*(?:[一二三四五六七八九十]+[、.．]|\d+[、.．]|（[一二三四五六七八九十]+）)?\s*基本信息\s*$"
)
# 二级标题边界：`###` 不算（第三字符是 `#`，不是空白）。
LEVEL_TWO_HEADING_RE = re.compile(r"^##\s")
# 台账单元格里可能出现的全部编号前缀（来源记录 / 转研判 / 对应L 等）。
ANY_ID_RE = re.compile(r"(?<![A-Za-z0-9])([MEALVTCDPO])(\d{3,})(?!\d)")
M_ID_RE = re.compile(r"(?<![A-Za-z0-9])M(\d{3,})(?!\d)")
A_ID_RE = re.compile(r"(?<![A-Za-z0-9])A(\d{3,})(?!\d)")
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

# 单文件台账：A 双向一致；L/V/T 只查「有单文件时」的编号必须已入账。
SINGLE_FILE_SPECS = (
    ("A", ("研判/01-专题研判", "研判/02-综合研判"), re.compile(r"^(A\d{3,})-.+\.md$"), True),
    ("L", ("专案协同/04-线索流转",), re.compile(r"^(L\d{3,})-.+\.md$"), False),
    ("V", ("专案协同/05-印证核实",), re.compile(r"^(V\d{3,})-.+\.md$"), False),
    ("T", ("专案协同/03-任务盯办",), re.compile(r"^(T\d{3,})-.+\.md$"), False),
)

P_DIR_RE = re.compile(r"^(P\d{3,})-.+$")
P_FILE_RE = re.compile(r"^(P\d{3,})-.+\.md$")
D_FILE_RE = re.compile(r"^(D\d{3,})-")

# 引用扫描豁免：材料原件与外部来件保留原文，README/AGENTS/使用说明是说明文档（含示例编号）。
# 同一组目录也是命名检查的外部来件豁免（FR-082）：原件与转写稿保留原文件名。
EXCLUDED_DIRECTORIES = ("材料", "专案协同/00-原始记录")
EXCLUDED_BASENAMES = ("README.md", "AGENTS.md", "使用说明.md")

# 列名字面量从表头常量派生（#002-06：同一前提只留一处）。
M_ID = M_HEADER[0]
M_CURRENT_PATH = M_HEADER[2]
M_RELATED_E = M_HEADER[5]
M_STATUS = M_HEADER[6]
T_ID = T_HEADER[0]
T_DEADLINE = T_HEADER[3]
T_STATUS = T_HEADER[4]
# 人员台账列名一律按名从表头派生（#002-06）：行字典按列名取值，位置硬编码在
# 「姓名」后插入「别名」后就会把「身份」当角色。常量存的是**列名**，外层 index
# 只用来钉住该列仍在表头里（改名即导入报错，不静默取到空串）。
P_ID = P_HEADER[P_HEADER.index("P编号")]
P_NAME = P_HEADER[P_HEADER.index("姓名")]
P_ROLE = P_HEADER[P_HEADER.index("角色/层级")]
P_STATUS = P_HEADER[P_HEADER.index("状态")]
# 摘录台账 Z 的列名同样从表头常量派生（#002-06：同一前提只留一处）。
Z_M_REF = Z_HEADER[1]
Z_TYPE = Z_HEADER[2]
Z_FACT = Z_HEADER[5]
Z_LOCATOR = Z_HEADER[6]
Z_EVIDENCE_COLUMN = Z_HEADER[7]
Z_STATUS = Z_HEADER[8]
Z_STATUS_DRAFT = constants.Z_STATUSES[0]
Z_STATUS_VERIFIED = constants.Z_STATUSES[1]

# data-model §7「跨文档」：人员台账 ↔ 抓捕对象清单（12 列主表）。
ARREST_LIST = "专案协同/07-抓捕筹备/00-抓捕对象清单.md"
ARREST_HEADER = (
    "序号", "P编号", "抓捕对象", "角色/层级", "涉嫌罪名", "主要证据",
    "抓捕单位", "抓捕人", "情报支撑", "技术支撑", "法制支撑", "风险",
)
ARREST_SEQ = ARREST_HEADER[0]
ARREST_P_ID = ARREST_HEADER[1]
ARREST_NAME = ARREST_HEADER[2]
ARREST_ROLE = ARREST_HEADER[3]

# data-model §7「积压」：待归档收件箱与原始记录整理标记。
INBOX_DIR = "材料/00-待归档/"
ORIGINAL_RECORDS_DIR = "专案协同/00-原始记录/"
ORIGINAL_RECORD_MARKER = "已整理"
ARREST_RECORD = "侦查/02-收网抓捕/00-收网记录.md"
SUMMARY_TOTAL_KEY = "对象总数"
SUMMARY_ARRIVED_KEY = "到案人数"
SUMMARY_AT_LARGE_KEY = "在逃人数"

# data-model §4.1：我方新建文件命名正则（外部来件豁免）。
NAME_DAILY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-每日动态\.md$")
NAME_COMMUNICATION_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-沟通记录-.+\.md$")
NAME_MEETING_RE = re.compile(r"^C\d{3}-\d{4}-\d{2}-\d{2}-.+\.md$")
NAME_TASK_RE = re.compile(r"^T\d{3}-.+\.md$")
NAME_CLUE_RE = re.compile(r"^L\d{3}-.+\.md$")
NAME_ANALYSIS_RE = re.compile(r"^A\d{3,}-.+\.md$")
NAME_VERIFY_RE = re.compile(r"^V\d{3}-.+\.md$")
NAME_PERSON_RE = re.compile(r"^P\d{3,}-.+\.md$")
# FR-026：对象页要一并导出同名 `.docx`（同目录），目录规则必须同时认两种扩展名；
# 档案目录（02-人员档案）与 ARCHIVE_DIR 仍只认 `.md`。
NAME_OBJECT_PAGE_RE = re.compile(r"^P\d{3,}-.+\.(?:md|docx)$")
# 020 data-model §3/§4：单位分册 `YYYY-MM-DD-XX单位-分册.md`。
NAME_UNIT_BOOK_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-.+-分册\.md$")
NAME_DOCUMENT_RE = re.compile(r"^D\d{3}-.+-P\d{3}-\d{4}-\d{2}-\d{2}\.md$")
NAME_TRANSCRIPT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-P\d{3}-笔录-\d{2}\.md$")
NAME_POST_CASE_RE = re.compile(r"^P\d{3}-案后处理清单\.md$")
NAME_RELEASE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-.+-发放版\.md$")
NAME_PERSON_DIR_RE = re.compile(r"^[PO]\d{3}-.+$")
CHART_DIRECTORY = "图表"

# FR-038 / FR-039：专题文件夹只允许位于两个专题研判目录下，三级目录名为 A 编号 + 主题。
TOPIC_PARENT_DIRS = ("研判/01-专题研判", "研判/02-综合研判")
TOPIC_FOLDER_RE = re.compile(r"^A\d{3,}-.+$")
# FR-040：专题文件夹内产物必须是 `YYYY-MM-DD-内容.md`；图表走 `图表/` 子目录。
NAME_TOPIC_PRODUCT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-.+\.md$")

# `材料/06-话单与资金` 下按类、按人分目录（2026-11-27 修订）：固定两个三级分类目录，
# 四级是纯人名目录（一份多人落 `多人/`）。户名/机主无法确定时不建 `待确认/`：
# FR-050 要求进 `材料/99-其他/`、台账记「待归类」，MUST NOT 猜。
BILL_PARENT_DIRECTORY = "材料/06-话单与资金"
BILL_DIRECTORIES = ("资金", "话单")
BILL_UNDETERMINED_DIRECTORY = "待确认"

# 自证类型：类型字母**后接**数字、`-` 或 `_` 即算（`T001-` 与 `T-任务` 都自证），
# 否则 `T-任务.md` 这类缺编号的文件会漏报（修复轮 2）。
ID_PREFIX_RE = re.compile(r"^([TLAPVCD])(?=\d|-|_)")


def _claims_id(name, *prefixes):
    """文件名以类型字母开头且后接数字/``-``/``_`` 才算自证类型。"""
    match = ID_PREFIX_RE.match(name)
    return match is not None and match.group(1) in prefixes


def _claims_keyword(name, *keywords):
    return any(keyword in name for keyword in keywords)


# 目录 → (文件命名正则, 自证判定)：只有文件名自称该类型（编号前缀或关键词）时才套正则，
# 其余只查硬规则——否则「讯问提纲-张三.md」「抓捕补充.md」会被误判（评审 #7）。
FILE_NAME_RULES = {
    "专案协同/01-每日动态": (NAME_DAILY_RE, lambda name: _claims_keyword(name, "每日动态")),
    "专案协同/02-专案会议": (NAME_MEETING_RE, lambda name: _claims_id(name, "C")),
    "专案协同/03-任务盯办": (NAME_TASK_RE, lambda name: _claims_id(name, "T")),
    "专案协同/04-线索流转": (NAME_CLUE_RE, lambda name: _claims_id(name, "L")),
    "专案协同/05-印证核实": (NAME_VERIFY_RE, lambda name: _claims_id(name, "V")),
    "专案协同/06-人员与组织": (NAME_PERSON_RE, lambda name: _claims_id(name, "P")),
    constants.ARCHIVE_DIR: (NAME_PERSON_RE, lambda name: _claims_id(name, "P")),
    "专案协同/07-抓捕筹备": (NAME_RELEASE_RE, lambda name: _claims_keyword(name, "发放版")),
    constants.UNIT_BOOK_DIR: (
        NAME_UNIT_BOOK_RE,
        lambda name: _claims_keyword(name, "分册"),
    ),
    "专案协同/07-抓捕筹备/04-对象资料": (NAME_OBJECT_PAGE_RE, lambda name: _claims_id(name, "P")),
    "研判/01-专题研判": (NAME_ANALYSIS_RE, lambda name: _claims_id(name, "A")),
    "研判/02-综合研判": (NAME_ANALYSIS_RE, lambda name: _claims_id(name, "A")),
    "侦查/03-询问讯问": (NAME_TRANSCRIPT_RE, lambda name: _claims_keyword(name, "笔录")),
    "侦查/02-收网抓捕/02-案后处理": (
        NAME_POST_CASE_RE,
        lambda name: _claims_keyword(name, "案后处理清单"),
    ),
}

# data-model §4.1 硬规则：禁空格、括号、`#`、`?`、`*`（另含 win32 非法字符）。
ILLEGAL_NAME_CHARS = frozenset(' \\/:*?"<>|()（）#')

# data-model §8 / FR-008：`00-工作区/` 是随手落笔区，任意深度目录与自由文件名都放行，
# 命名上只保留非法字符与 Windows 保留名；越界符号链接由 ``check_symlinks`` 全线拦截。
WORKSPACE_DIR = "00-工作区"

# FR-010：平台事实标记只该出现在最终位置；工作区草稿里出现只提示，不阻断。
WORKSPACE_FACT_MARKER = "[[fact:"

DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class Entry(object):
    """台账的一行：1 基行号 + 行字典。"""

    __slots__ = ("line", "row")

    def __init__(self, line, row):
        self.line = line
        self.row = row


class Workspace(object):
    """只在项目根内读写；文本缓存避免同一文件重复读。"""

    def __init__(self, root):
        self.root = root
        self._text = {}

    def rel_path(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def isfile(self, relative):
        return os.path.isfile(self.rel_path(relative))

    def read(self, relative):
        if relative not in self._text:
            try:
                with io.open(self.rel_path(relative), "r", encoding="utf-8") as handle:
                    self._text[relative] = handle.read()
            except (IOError, OSError, UnicodeError):
                self._text[relative] = None
        return self._text[relative]


class Context(object):
    """收集 findings；同一 ``(file, line, code, message)`` 只记一次。

    ``today`` 可注入（测试固定日期），默认取真实时钟。
    """

    def __init__(self, root, today=None):
        self.ws = Workspace(root)
        self.today = today if today is not None else datetime.date.today()
        self.errors = []
        self.warnings = []
        self._seen = set()

    def add(self, file, line, code, message):
        self._record(self.errors, file, line, code, message)

    def add_warning(self, file, line, code, message):
        self._record(self.warnings, file, line, code, message)

    def _record(self, bucket, file, line, code, message):
        finding = {"file": file, "line": int(line), "code": code, "message": message}
        key = (finding["file"], finding["line"], finding["code"], finding["message"])
        if key in self._seen:
            return
        self._seen.add(key)
        bucket.append(finding)


class Data(object):
    """已解析的台账与编号集合；加载失败的台账不登记（由 FILE_MISSING/TABLE_INVALID 覆盖）。"""

    def __init__(self):
        self.ledgers = {}
        self.ids = {}
        self.stages = None
        self.meetings = set()

    def ledger(self, prefix):
        return self.ledgers.get(prefix)


class Ledger(object):
    def __init__(self, rel, header, entries):
        self.rel = rel
        self.header = header
        self.entries = entries

    def id_values(self, column):
        values = set()
        for entry in self.entries:
            value = entry.row.get(column, "").strip()
            if value:
                values.add(value)
        return values


def _row_line_numbers(text, header):
    """返回该表每个数据行的 1 基行号；扫描规则与 ``tables.parse_tables`` 一致。"""
    expected = tuple(header)
    lines = text.splitlines()
    in_fence = False
    index = 0
    while index < len(lines):
        stripped = lines[index].strip()
        if tables.FENCE_RE.match(stripped):
            in_fence = not in_fence
            index += 1
            continue
        if in_fence:
            index += 1
            continue
        cells = tables.split_cells(lines[index])
        if cells != expected or index + 1 >= len(lines) or not tables.is_separator(lines[index + 1]):
            index += 1
            continue
        numbers = []
        cursor = index + 2
        while cursor < len(lines):
            if tables.split_cells(lines[cursor]) is None:
                break
            numbers.append(cursor + 1)
            cursor += 1
        return numbers
    return []


def load_ledger(ctx, rel, header):
    """读取并按表头解析台账；缺失返回 None（由调用方先报 FILE_MISSING）。"""
    if not ctx.ws.isfile(rel):
        return None
    text = ctx.ws.read(rel)
    if text is None:
        ctx.add(rel, 0, "TABLE_INVALID", "无法以 UTF-8 读取：%s" % rel)
        return None
    try:
        table = tables.require_table(text, header)
    except tables.TableError as exc:
        ctx.add(rel, 0, "TABLE_INVALID", str(exc))
        return None
    line_numbers = _row_line_numbers(text, header)
    if len(line_numbers) != len(table.rows):
        line_numbers = line_numbers + [0] * (len(table.rows) - len(line_numbers))
    entries = [Entry(line, row) for line, row in zip(line_numbers, table.rows)]
    return Ledger(rel, header, entries)


def _normalize_rel(value):
    text = value.strip().replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    if not text:
        return ""
    return os.path.normpath(text).replace("\\", "/")


def _compare_key(value):
    return os.path.normcase(_normalize_rel(value))


def _project_relative(path, root):
    return os.path.relpath(path, root).replace(os.sep, "/")


def _walk_files(directory):
    if not os.path.isdir(directory):
        return
    for dirpath, dirnames, filenames in os.walk(directory):
        dirnames[:] = sorted(name for name in dirnames if not name.startswith("."))
        for name in sorted(filenames):
            yield os.path.join(dirpath, name)


def _meeting_ids(ws):
    """会议 C 编号来自 ``专案协同/02-专案会议/`` 的文件名。"""
    found = set()
    directory = ws.rel_path("专案协同/02-专案会议")
    for full in _walk_files(directory):
        name = os.path.basename(full)
        if not name.endswith(".md"):
            continue
        match = re.match(r"^(C\d{3,})-", name)
        if match:
            found.add(match.group(1))
    return found


def _claim_charge(text):
    return any(marker in text for marker in constants.CONCLUSION_CHARGE_MARKERS) and "罪" in text


# ---------------------------------------------------------------------------
# 检查函数：每个只做一类，统一把 findings 追加到 ctx
# ---------------------------------------------------------------------------


def check_required_files(ctx, data):
    for rel in REQUIRED_FILES:
        if not ctx.ws.isfile(rel):
            ctx.add(rel, 0, "FILE_MISSING", "缺少核心台账：%s" % rel)


def check_references(ctx, data):
    """正文 / 台账中的 E、A、L、T 编号必须存在于对应台账（data-model §7）。"""
    root = ctx.ws.root
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            name
            for name in dirnames
            if not name.startswith(".")
            and not _is_excluded_directory(dirpath, name, root)
            # FR-008：工作区是随手落笔区，草稿里的 E999 之类不参与引用校验。
            and not _is_workspace_path(_project_relative(os.path.join(dirpath, name), root))
        )
        for name in sorted(filenames):
            if not name.endswith(".md") or name in EXCLUDED_BASENAMES:
                continue
            rel = _project_relative(os.path.join(dirpath, name), root)
            if _is_external_path(rel):
                continue
            _scan_references(ctx, data, rel)
    # 材料目录整体豁免（原件保留原文）；登记表只按行扫「关联E」列，
    # 不扫原文件名/当前路径——那里的「T1001-通话记录.xlsx」是文件名，不是引用。
    _scan_material_registry(ctx, data)


def _is_excluded_directory(dirpath, name, root):
    rel = _project_relative(os.path.join(dirpath, name), root)
    return any(
        _compare_key(rel) == _compare_key(excluded)
        or _compare_key(rel).startswith(_compare_key(excluded) + os.sep)
        for excluded in EXCLUDED_DIRECTORIES
    )


def _scan_material_registry(ctx, data):
    """材料登记表只扫「关联E」单元格（原文件名/当前路径不算引用）。"""
    ledger = data.ledger("M")
    if ledger is None:
        return
    for entry in ledger.entries:
        for match in REFERENCE_RE.finditer(entry.row.get(M_RELATED_E, "")):
            prefix = match.group(1)
            if prefix not in data.ids:
                continue
            ident = prefix + match.group(2)
            if ident not in data.ids[prefix]:
                ctx.add(ledger.rel, entry.line, "REF_MISSING", "%s 不在对应台账" % ident)


def _scan_references(ctx, data, rel):
    text = ctx.ws.read(rel)
    if text is None:
        return
    in_fence = False
    # 「基本信息」节是用户自由填写的元数据（案名/案号/承办人等），不是内部引用；
    # 只跳过该节，阶段看板、F 清单等其余部分照常扫描（T018 修复轮 1）。
    # 标题判定见 BASIC_INFO_HEADING_RE（容忍前置编号与全角空格）。
    skip_basic_info = rel == CASE_INFO
    in_basic_info = False
    for number, raw in enumerate(text.splitlines(), 1):
        stripped = raw.strip()
        if skip_basic_info:
            if in_basic_info:
                if LEVEL_TWO_HEADING_RE.match(stripped):
                    in_basic_info = False
                else:
                    continue
            elif BASIC_INFO_HEADING_RE.match(stripped):
                in_basic_info = True
                continue
        if tables.FENCE_RE.match(stripped):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for match in REFERENCE_RE.finditer(raw):
            _check_reference(ctx, data, rel, number, match)
        plain = INLINE_CODE_RE.sub(lambda hit: " " * len(hit.group(0)), raw)
        for match in MEMBER_REF_RE.finditer(plain):
            _check_reference(ctx, data, rel, number, match)


def _check_reference(ctx, data, rel, number, match):
    prefix = match.group(1)
    if prefix not in data.ids:
        return
    ident = prefix + match.group(2)
    if ident not in data.ids[prefix]:
        ctx.add(rel, number, "REF_MISSING", "%s 不在对应台账" % ident)


def check_numbering(ctx, data):
    """同前缀无重复；单文件编号与台账行一致（data-model §2）。"""
    for prefix, _rel, _header, id_column in LEDGER_SPECS:
        ledger = data.ledger(prefix)
        if ledger is None:
            continue
        seen = {}
        for entry in ledger.entries:
            ident = entry.row.get(id_column, "").strip()
            if not ident:
                continue
            if ident in seen:
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "DUP_ID",
                    "编号 %s 重复（首次在第 %d 行）" % (ident, seen[ident]),
                )
            else:
                seen[ident] = entry.line

    for prefix, directories, pattern, reverse in SINGLE_FILE_SPECS:
        _check_single_files(ctx, data, prefix, directories, pattern, reverse)

    _check_meeting_files(ctx, data)
    _check_person_files(ctx, data)
    _check_document_paths(ctx, data)


def _collect_single_files(ctx, directories, pattern):
    results = []
    for directory in directories:
        for full in _walk_files(ctx.ws.rel_path(directory)):
            name = os.path.basename(full)
            match = pattern.match(name)
            if match:
                results.append((match.group(1), _project_relative(full, ctx.ws.root)))
    return results


def _check_single_files(ctx, data, prefix, directories, pattern, reverse):
    if prefix not in data.ids:
        return
    ids = data.ids[prefix]
    seen = set()
    for ident, rel in _collect_single_files(ctx, directories, pattern):
        if ident in seen:
            ctx.add(rel, 0, "DUP_ID", "编号 %s 有重复的单文件" % ident)
        seen.add(ident)
        if ident not in ids:
            ctx.add(rel, 0, "ID_MISMATCH", "文件编号 %s 不在对应台账" % ident)
    if reverse:
        ledger = data.ledger(prefix)
        if ledger is not None:
            id_column = prefix + "编号"
            for entry in ledger.entries:
                ident = entry.row.get(id_column, "").strip()
                if ident and ident not in seen:
                    ctx.add(
                        ledger.rel,
                        entry.line,
                        "ID_MISMATCH",
                        "台账编号 %s 没有对应的单文件" % ident,
                    )


def _check_meeting_files(ctx, data):
    """会议 C 编号来自文件名，同号出现两份即重复。"""
    seen = set()
    pattern = re.compile(r"^(C\d{3,})-.+\.md$")
    for full in _walk_files(ctx.ws.rel_path("专案协同/02-专案会议")):
        match = pattern.match(os.path.basename(full))
        if not match:
            continue
        ident = match.group(1)
        rel = _project_relative(full, ctx.ws.root)
        if ident in seen:
            ctx.add(rel, 0, "DUP_ID", "编号 %s 有重复的会议文件" % ident)
        seen.add(ident)


def _check_person_files(ctx, data):
    if "P" not in data.ids:
        return
    ids = data.ids["P"]
    base = ctx.ws.rel_path("专案协同")
    if not os.path.isdir(base):
        return
    # 去重按「档案根 / 对象页根」分作用域：FR-007 的人员档案（02-人员档案）与
    # FR-011 的对象页（04-对象资料）按规格本就同名，整树共用一个 seen 会把合法
    # 的一对判成 DUP_ID；但同一根下（含嵌套子目录）同 P 出现两次仍是重复。
    # 其余位置维持按父目录分作用域。
    roots = (
        os.path.normcase(ctx.ws.rel_path(constants.ARCHIVE_DIR)),
        os.path.normcase(ctx.ws.rel_path(constants.OBJECT_DIR)),
    )
    scopes = {}
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(name for name in dirnames if not name.startswith("."))
        current = os.path.normcase(dirpath)
        scope = dirpath
        for root in roots:
            if current == root or current.startswith(root + os.sep):
                scope = root
                break
        seen = scopes.setdefault(scope, set())
        for name in dirnames:
            match = P_DIR_RE.match(name)
            if match:
                rel = _project_relative(os.path.join(dirpath, name), ctx.ws.root)
                _check_person_id(ctx, data, ids, seen, match.group(1), rel)
        for name in sorted(filenames):
            match = P_FILE_RE.match(name)
            if match:
                rel = _project_relative(os.path.join(dirpath, name), ctx.ws.root)
                _check_person_id(ctx, data, ids, seen, match.group(1), rel)


def _check_person_id(ctx, data, ids, seen, ident, rel):
    if ident in seen:
        ctx.add(rel, 0, "DUP_ID", "编号 %s 有重复的人员目录/对象页" % ident)
    seen.add(ident)
    if ident not in ids:
        ctx.add(rel, 0, "ID_MISMATCH", "人员编号 %s 不在人员台账" % ident)


def _check_document_paths(ctx, data):
    ledger = data.ledger("D")
    if ledger is None:
        return
    for entry in ledger.entries:
        ident = entry.row.get("D编号", "").strip()
        path = _normalize_rel(entry.row.get("路径", ""))
        if not ident or not path:
            continue
        match = D_FILE_RE.match(os.path.basename(path))
        if match and match.group(1) != ident:
            ctx.add(
                ledger.rel,
                entry.line,
                "ID_MISMATCH",
                "文书路径编号 %s 与登记号 %s 不一致" % (match.group(1), ident),
            )


def check_evidence(ctx, data):
    ledger = data.ledger("E")
    if ledger is None:
        return
    material_loaded = "M" in data.ids
    material_ids = data.ids.get("M", set())
    for entry in ledger.entries:
        row = entry.row
        eid = row.get("E编号", "").strip()
        kind = row.get("法定种类", "").strip()
        if not kind:
            ctx.add(ledger.rel, entry.line, "E_FIELD_MISSING", "%s 缺法定种类" % eid)
        elif kind not in constants.E_LEGAL_KINDS:
            ctx.add(
                ledger.rel,
                entry.line,
                "E_LEGAL_KIND_INVALID",
                "%s 的法定种类 %r 不在受控取值" % (eid, kind),
            )
        elif kind == "待定":
            risk = row.get("风险标记", "")
            if "种类待定" not in risk or not DATE_RE.search(risk):
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "E_FIELD_MISSING",
                    "%s 法定种类待定，风险标记须含「种类待定」与补正期限" % eid,
                )

        source = row.get("来源M", "").strip()
        if not source:
            ctx.add(ledger.rel, entry.line, "E_FIELD_MISSING", "%s 缺来源M" % eid)
        else:
            refs = M_ID_RE.findall(source)
            if not refs:
                ctx.add(ledger.rel, entry.line, "E_FIELD_MISSING", "%s 来源M 未包含 M 编号" % eid)
            elif material_loaded:
                for number in refs:
                    ident = "M" + number
                    if ident not in material_ids:
                        ctx.add(
                            ledger.rel,
                            entry.line,
                            "E_SOURCE_MISSING",
                            "%s 的来源 %s 不在材料登记表" % (eid, ident),
                        )

        # data-model §3.2：证明内容与待证事实都不许写成法律结论（罪名认定）。
        for column in ("证明内容", "待证事实"):
            value = row.get(column, "")
            if not value.strip():
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "E_FIELD_MISSING",
                    "%s 的%s为空" % (eid, column),
                )
            if _claim_charge(value):
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "CHARGE_CLAIM",
                    "%s 的%s含罪名认定" % (eid, column),
                )


def check_analysis(ctx, data):
    ledger = data.ledger("A")
    if ledger is None:
        return
    graph = {}
    entries_by_id = {}
    for entry in ledger.entries:
        row = entry.row
        aid = row.get("A编号", "").strip()
        status = row.get("状态", "").strip()
        if status not in constants.A_STATUSES:
            ctx.add(
                ledger.rel,
                entry.line,
                "A_STATUS_INVALID",
                "%s 的状态 %r 不在受控取值" % (aid, status),
            )
        if status == "已证实" and not row.get("复核人", "").strip():
            ctx.add(
                ledger.rel,
                entry.line,
                "A_REVIEWER_MISSING",
                "%s 状态为已证实，复核人必填" % aid,
            )
        if _claim_charge(row.get("结论（事实说明什么）", "")):
            ctx.add(
                ledger.rel,
                entry.line,
                "CHARGE_CLAIM",
                "%s 的结论含罪名认定" % aid,
            )
        inputs = row.get("输入E/F/A", "")
        graph[aid] = set("A" + number for number in A_ID_RE.findall(inputs))
        entries_by_id[aid] = entry

    for aid in _cycle_nodes(graph):
        entry = entries_by_id.get(aid)
        if entry is not None:
            ctx.add(
                ledger.rel,
                entry.line,
                "A_CYCLE",
                "%s 的输入 A 形成环" % aid,
            )


def _cycle_nodes(graph):
    """返回参与环的节点集合（DFS 栈内回边即环）。"""
    visiting = set()
    visited = set()
    stack = []
    cycle = set()

    def visit(node):
        if node in visiting:
            if node in stack:
                cycle.update(stack[stack.index(node):])
            return
        if node in visited:
            return
        visiting.add(node)
        stack.append(node)
        for neighbour in graph.get(node, ()):
            visit(neighbour)
        stack.pop()
        visiting.discard(node)
        visited.add(node)

    for node in graph:
        visit(node)
    return cycle


def check_clues(ctx, data):
    ledger = data.ledger("L")
    if ledger is None:
        return
    for entry in ledger.entries:
        row = entry.row
        lid = row.get("L编号", "").strip()
        source = row.get("来源", "").strip()
        if not source:
            ctx.add(ledger.rel, entry.line, "L_UNRESOLVED", "%s 的来源为空" % lid)
        else:
            for ident in _ids_in(source):
                if not _known(data, ident):
                    ctx.add(
                        ledger.rel,
                        entry.line,
                        "L_UNRESOLVED",
                        "%s 的来源 %s 不存在" % (lid, ident),
                    )
        if row.get("状态", "").strip() == "转研判":
            to_a = row.get("转研判A", "").strip()
            if not to_a:
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "L_UNRESOLVED",
                    "%s 状态为转研判，未回填 A 编号" % lid,
                )
            else:
                for number in A_ID_RE.findall(to_a):
                    ident = "A" + number
                    if not _known(data, ident):
                        ctx.add(
                            ledger.rel,
                            entry.line,
                            "L_UNRESOLVED",
                            "%s 的转研判 %s 不存在" % (lid, ident),
                        )


def check_verifications(ctx, data):
    ledger = data.ledger("V")
    if ledger is None:
        return
    for entry in ledger.entries:
        row = entry.row
        vid = row.get("V编号", "").strip()
        result = row.get("结果", "").strip()
        if result not in constants.V_RESULTS:
            ctx.add(
                ledger.rel,
                entry.line,
                "V_RESULT_INVALID",
                "%s 的结果 %r 不在受控取值" % (vid, result),
            )
        for column in V_REQUIRED_COLUMNS:
            if not row.get(column, "").strip():
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "REF_MISSING",
                    "%s 缺%s" % (vid, column),
                )


def check_tasks(ctx, data):
    ledger = data.ledger("T")
    if ledger is None:
        return
    for entry in ledger.entries:
        row = entry.row
        tid = row.get("T编号", "").strip()
        status = row.get("状态", "").strip()
        if status not in constants.T_STATUSES:
            ctx.add(
                ledger.rel,
                entry.line,
                "T_STATUS_INVALID",
                "%s 的状态 %r 不在受控取值" % (tid, status),
            )
        for ident in _ids_in(row.get("来源", "")):
            if not _known(data, ident):
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "REF_MISSING",
                    "%s 的来源 %s 不存在" % (tid, ident),
                )


def check_documents(ctx, data):
    ledger = data.ledger("D")
    if ledger is None:
        return
    for entry in ledger.entries:
        row = entry.row
        did = row.get("D编号", "").strip()
        sources = row.get("来源记录", "").strip()
        if sources:
            refs = _ids_in(sources)
            if not refs:
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "REF_MISSING",
                    "%s 的来源记录未包含可解析编号" % did,
                )
            else:
                for ident in refs:
                    if not _known(data, ident):
                        ctx.add(
                            ledger.rel,
                            entry.line,
                            "REF_MISSING",
                            "%s 的来源记录 %s 不存在" % (did, ident),
                        )

        path = _normalize_rel(row.get("路径", ""))
        if path.startswith(LEGAL_DOCUMENT_PREFIXES):
            missing = [
                name
                for name in ("复核人", "复核时间")
                if not row.get(name, "").strip()
            ]
            if missing:
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "D_REVIEWER_MISSING",
                    "%s 法律文书缺少%s" % (did, "、".join(missing)),
                )


def check_materials(ctx, data):
    ledger = data.ledger("M")
    if ledger is None:
        return
    registered = set()
    for entry in ledger.entries:
        mid = entry.row.get(M_ID, "").strip()
        raw = entry.row.get(M_CURRENT_PATH, "").strip()
        if not raw:
            ctx.add(ledger.rel, entry.line, "PATH_MISMATCH", "%s 的当前路径为空" % mid)
            continue
        normalized = _normalize_rel(raw)
        parts = normalized.split("/")
        if os.path.isabs(raw) or ".." in parts:
            ctx.add(
                ledger.rel,
                entry.line,
                "PATH_MISMATCH",
                "%s 的当前路径必须是项目内相对路径：%s" % (mid, raw),
            )
            continue
        registered.add(_compare_key(normalized))
        if not os.path.isfile(ctx.ws.rel_path(normalized)):
            ctx.add(
                ledger.rel,
                entry.line,
                "PATH_MISMATCH",
                "%s 的当前路径在盘上不存在：%s" % (mid, normalized),
            )

    skip = _compare_key(M_LEDGER)
    for full in _walk_files(ctx.ws.rel_path("材料")):
        name = os.path.basename(full)
        if name == ".gitkeep":
            continue
        rel = _project_relative(full, ctx.ws.root)
        key = _compare_key(rel)
        if key == skip or key in registered:
            continue
        ctx.add(rel, 0, "M_UNREGISTERED", "材料文件没有对应的 M 行：%s" % rel)


def check_bill_layout(ctx, data):
    """`材料/06-话单与资金` 根下只允许 `.gitkeep`：流水/话单必须落到 `{资金,话单}/<人名>/`。

    2026-11-27 真栈：旧技能把 75 份流水全平铺在 06 根下，M 行也指向根下路径
    ⇒ `M_UNREGISTERED` 对不上、`NAME_ILLEGAL` 也只查目录名，平铺状态无人报错。
    归档按人分目录是硬要求，所以在收尾校验里兜底。
    """
    base = ctx.ws.rel_path(BILL_PARENT_DIRECTORY)
    if not os.path.isdir(base):
        return
    for name in sorted(os.listdir(base)):
        if name.startswith("."):
            continue
        full = os.path.join(base, name)
        if not os.path.isfile(full):
            continue
        rel = BILL_PARENT_DIRECTORY + "/" + name
        ctx.add(
            rel,
            0,
            "BILL_DIR_INVALID",
            "话单/资金材料必须落到 资金/<户名>/ 或 话单/<机主>/，不得平铺在 %s 根下"
            % BILL_PARENT_DIRECTORY,
        )


def check_excerpts(ctx, data):
    """摘录台账 Z 的逐行校验（019 data-model §2.4 / FR-016 ~ FR-019）。

    同一行多个越界各报各的（不短路）；空单元格按「空」处理，不参与越界判断。
    已核对行必须齐「要点（事实）」与「原文定位」；草稿（或空状态）缺定位只记警告。
    """
    ledger = data.ledger("Z")
    if ledger is None:
        return
    material = data.ledger("M")
    material_ids = None if material is None else material.id_values(M_ID)
    for entry in ledger.entries:
        row = entry.row
        zid = row.get(Z_ID, "").strip()

        m_ref = row.get(Z_M_REF, "").strip()
        if not m_ref:
            ctx.add(
                ledger.rel,
                entry.line,
                "Z_M_REF_UNKNOWN",
                "%s 的 M编号为空" % zid,
            )
        elif material_ids is None or m_ref not in material_ids:
            # 材料台账缺失时不放过：找不到 M 就报（data-model §2.4）。
            ctx.add(
                ledger.rel,
                entry.line,
                "Z_M_REF_UNKNOWN",
                "%s 的 M编号 %s 不在材料台账" % (zid, m_ref),
            )

        ztype = row.get(Z_TYPE, "").strip()
        if ztype and ztype not in constants.Z_TYPES:
            ctx.add(
                ledger.rel,
                entry.line,
                "Z_TYPE_INVALID",
                "%s 的材料类型 %r 不在受控取值" % (zid, ztype),
            )

        evidence = row.get(Z_EVIDENCE_COLUMN, "").strip()
        if evidence and evidence not in constants.Z_EVIDENCE:
            ctx.add(
                ledger.rel,
                entry.line,
                "Z_EVIDENCE_INVALID",
                "%s 的可作证据 %r 不在受控取值" % (zid, evidence),
            )

        status = row.get(Z_STATUS, "").strip()
        if status and status not in constants.Z_STATUSES:
            ctx.add(
                ledger.rel,
                entry.line,
                "Z_STATUS_INVALID",
                "%s 的状态 %r 不在受控取值" % (zid, status),
            )

        fact = row.get(Z_FACT, "").strip()
        locator = row.get(Z_LOCATOR, "").strip()
        if status == Z_STATUS_VERIFIED:
            if not fact:
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "Z_FACT_MISSING",
                    "%s 已核对但要点（事实）为空" % zid,
                )
            if not locator:
                ctx.add(
                    ledger.rel,
                    entry.line,
                    "Z_LOCATOR_MISSING",
                    "%s 已核对但原文定位为空" % zid,
                )
        elif status in ("", Z_STATUS_DRAFT) and not locator:
            ctx.add_warning(
                ledger.rel,
                entry.line,
                "Z_LOCATOR_DRAFT",
                "%s 是草稿且原文定位为空" % zid,
            )


def check_stages(ctx, data):
    ledger = data.stages
    if ledger is None:
        return
    seen = set()
    for entry in ledger.entries:
        row = entry.row
        stage = row.get("阶段", "").strip()
        status = row.get("状态", "").strip()
        if stage not in STAGES:
            ctx.add(
                ledger.rel,
                entry.line,
                "STAGE_INVALID",
                "未知阶段 %r" % stage,
            )
        elif stage in seen:
            ctx.add(
                ledger.rel,
                entry.line,
                "STAGE_INVALID",
                "阶段 %s 重复" % stage,
            )
        else:
            seen.add(stage)
        if status not in constants.STAGE_STATUSES:
            ctx.add(
                ledger.rel,
                entry.line,
                "STAGE_INVALID",
                "%s 的状态 %r 不在受控取值" % (stage, status),
            )
    for stage in STAGES:
        if stage not in seen:
            ctx.add(ledger.rel, 0, "STAGE_INVALID", "阶段看板缺少阶段：%s" % stage)


# ---------------------------------------------------------------------------
# 规则检查（T006）：命名 / 积压 / 逾期 / 跨文档
# ---------------------------------------------------------------------------


def _is_external_path(rel):
    """命中的目录/文件属于外部来件（命名豁免；引用扫描另有同一份清单）。"""
    if not rel or rel == ".":
        return False
    key = _compare_key(rel)
    for excluded in EXCLUDED_DIRECTORIES:
        base = _compare_key(excluded)
        # ``_compare_key`` 走 ``os.path.normcase``，Windows 下分隔符已变成 ``os.sep``。
        if key == base or key.startswith(base + os.sep):
            return True
    return False


def _is_workspace_path(rel):
    """判断项目相对路径是否位于 `00-工作区/` 子树（分隔符归一为 `/`）。"""
    parts = rel.replace("\\", "/").split("/")
    return bool(parts) and parts[0] == WORKSPACE_DIR


def _name_issues(name, skip_reserved=False):
    """非法字符始终检查；``skip_reserved=True``（工作区）跳过禁用词、额外查保留名。

    工作区只保留非法字符与 Windows 保留名两条硬规则；禁用词与编号命名规则属于
    存放区规范，随手落笔不该被拦（data-model §8 / FR-008）。
    """
    issues = []
    bad = sorted(set(char for char in name if char in ILLEGAL_NAME_CHARS))
    if bad:
        issues.append("含非法字符 %s" % "、".join(bad))
    if skip_reserved:
        # 与 init_case._validate_value 同一口径：去扩展名与尾部空格后比对设备名。
        base = name.split(".", 1)[0].rstrip(" ").upper()
        if base in init_case.RESERVED_NAMES:
            issues.append("是 win32 保留名 %s" % base)
    else:
        words = [word for word in constants.FORBIDDEN_FILENAME_WORDS if word in name]
        if words:
            issues.append("含禁用词 %s" % "、".join(words))
    return issues


def _directory_allowed(rel, name):
    if rel in init_case.DIRECTORIES:
        return True
    # §4.2：**三级目录**只允许 `图表/` 与 `P###-姓名/`——恰为两段 `/` 才放行，
    # 根级（不许新建）与其下的四级（如 `04-对象资料/图表/`）都报白名单外（轮 2b 更正）。
    if rel.count("/") == 2 and (
        name == CHART_DIRECTORY or NAME_PERSON_DIR_RE.match(name) is not None
    ):
        return True
    # 2026-11-27 修订：`材料/06-话单与资金/{资金,话单}/<人名>/` 是第四个固定例外。
    # 人名由归档时从户名/机主姓名得到，纯姓名（不占 P 编号）；非法字符与禁用词仍由
    # `_name_issues` 拦截，其余目录层级仍报白名单外。
    parts = rel.split("/")
    if (
        len(parts) == 4
        and "/".join(parts[:2]) == BILL_PARENT_DIRECTORY
        and parts[2] in BILL_DIRECTORIES
        and name != BILL_UNDETERMINED_DIRECTORY
    ):
        return True
    # FR-038 / FR-039：两个专题研判目录下，三级 `A###-主题/` 与四级 `图表/` 是固定例外；
    # 更深的层级仍报白名单外（专题产物只允许图表进 `图表/`）。
    if len(parts) in (3, 4) and "/".join(parts[:2]) in TOPIC_PARENT_DIRS:
        if len(parts) == 3 and TOPIC_FOLDER_RE.match(name) is not None:
            return True
        if (
            len(parts) == 4
            and TOPIC_FOLDER_RE.match(parts[2]) is not None
            and name == CHART_DIRECTORY
        ):
            return True
    return False


def _file_name_rule(rel_dir):
    """返回 ``(正则, 自证判定)``；文书目录按 D 编号自证。"""
    rule = FILE_NAME_RULES.get(rel_dir)
    if rule is not None:
        return rule
    if rel_dir == "文书" or rel_dir.startswith("文书/"):
        return NAME_DOCUMENT_RE, lambda name: _claims_id(name, "D")
    return None


def _is_topic_folder(rel_dir):
    """``rel_dir`` 是否恰为专题文件夹（两个专题父目录下的三级 `A###-主题`）。"""
    parts = rel_dir.split("/")
    return (
        len(parts) == 3
        and "/".join(parts[:2]) in TOPIC_PARENT_DIRS
        and TOPIC_FOLDER_RE.match(parts[2]) is not None
    )


def _check_directory_name(ctx, rel, name):
    if _is_workspace_path(rel):
        # 工作区任意深度目录均放行，只查非法字符与 Windows 保留名（不查白名单/禁用词）。
        issues = _name_issues(name, skip_reserved=True)
    else:
        issues = _name_issues(name)
        if not issues and not _directory_allowed(rel, name):
            issues.append("不在目录白名单")
    if issues:
        ctx.add(rel + "/", 0, "NAME_ILLEGAL", "目录名不合规：%s" % "；".join(issues))


def file_name_issues(rel_dir, name):
    """``rel_dir`` 下文件名 ``name`` 的命名问题（与 ``_check_file_name`` 同一口径）。

    ``rel_dir`` 是 ``/`` 分隔的项目内相对目录，``name`` 是裸文件名。收口 ``plan``
    用它零写入预检「成为」与目录归档内的文件名（``#002-06``：命名规则只留一处，
    避免 plan 放行、apply 第六步才报 ``NAME_ILLEGAL`` 的分叉）。
    """
    rel_dir = rel_dir.replace("\\", "/").strip("/")
    if not rel_dir:
        rel_dir = "."
    rel = name if rel_dir == "." else rel_dir + "/" + name
    if rel in init_case.TEMPLATE_BY_TARGET:
        return []
    if _is_workspace_path(rel_dir):
        # 工作区文件名自由：跳过禁用词与编号/目录命名规则，只查非法字符与保留名。
        return _name_issues(name, skip_reserved=True)
    if rel_dir == ORIGINAL_RECORDS_DIR.rstrip("/"):
        # 内部碰头手记必须按 `YYYY-MM-DD-沟通记录-主题.md`；转写稿/外部文档保留原名
        # （FR-061 / design:527；评审 #4）。`.md` 手记仍受硬规则约束（禁用词/非法字符）。
        if not name.endswith(".md"):
            return []
        issues = _name_issues(name)
        if NAME_COMMUNICATION_RE.match(name) is None:
            issues.append("原始记录手记须命名为 YYYY-MM-DD-沟通记录-主题.md")
        return issues
    if _is_external_path(rel_dir):
        # `材料/` 下原件与外部来件保留原文件名（FR-082），只豁免文件名；
        # 目录白名单照样检查（评审 #3）。
        return []
    if _is_topic_folder(rel_dir):
        # FR-040：专题文件夹内产物须为 `YYYY-MM-DD-内容.md`；图表进 `图表/`，
        # 非 `.md` 文件不得直接放在专题文件夹根目录。
        issues = _name_issues(name)
        if name.endswith(".md"):
            if NAME_TOPIC_PRODUCT_RE.match(name) is None:
                issues.append("专题产物须命名为 YYYY-MM-DD-内容.md")
        else:
            issues.append("专题文件夹根目录只放 .md 产物，图表请进 图表/")
        return issues
    issues = _name_issues(name)
    rule = _file_name_rule(rel_dir)
    if rule is not None:
        pattern, claims = rule
        if claims(name) and pattern.match(name) is None:
            issues.append("不符合该目录的文件命名规则")
    return issues


def _check_file_name(ctx, rel_dir, name):
    issues = file_name_issues(rel_dir, name)
    if issues:
        rel = name if rel_dir == "." else rel_dir + "/" + name
        ctx.add(rel, 0, "NAME_ILLEGAL", "文件名不合规：%s" % "；".join(issues))


def check_symlinks(ctx, data):
    """FR-008：指向项目根之外的符号链接一律报错（含工作区）。

    复用初始化预检的同一实现（已跳过平台技能挂载），避免校验器与 init 口径分叉。
    """
    for rel in init_case.find_symlinks_outside(ctx.ws.root):
        ctx.add(rel, 0, "SYMLINK_OUTSIDE", "符号链接指向项目根之外")


def check_naming(ctx, data):
    """data-model §4.1：非法字符 / 禁用词 / 目录白名单；外部来件只豁免文件名。"""
    root = ctx.ws.root
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = _project_relative(dirpath, root)
        kept = []
        for name in sorted(dirnames):
            if name.startswith("."):
                continue
            rel = name if rel_dir == "." else rel_dir + "/" + name
            _check_directory_name(ctx, rel, name)
            kept.append(name)
        dirnames[:] = kept
        for name in sorted(filenames):
            if name.startswith("."):
                continue
            _check_file_name(ctx, rel_dir, name)


def check_topic_folders(ctx, data):
    """FR-039：专题文件夹必须有同名 `.md` 正本，无主则报错。"""
    for parent in TOPIC_PARENT_DIRS:
        base = ctx.ws.rel_path(parent)
        if not os.path.isdir(base):
            continue
        with os.scandir(base) as scanned:
            folders = sorted(
                entry.name
                for entry in scanned
                if entry.is_dir()
                and not entry.name.startswith(".")
                and TOPIC_FOLDER_RE.match(entry.name) is not None
            )
        for name in folders:
            if os.path.isfile(os.path.join(base, name + ".md")):
                continue
            ctx.add(
                parent + "/" + name + "/",
                0,
                "TOPIC_FOLDER_ORPHAN",
                "专题文件夹缺少同名 .md 主文件",
            )


def check_workspace_markers(ctx, data):
    """FR-010：工作区正文含 `[[fact:` ⇒ 每个命中文件一条非阻断 warning。

    工作区允许随手落笔，但平台事实标记只该出现在最终位置；这里只提示，
    按既有语义由 ``--strict`` 判失败。读不成 UTF-8 的二进制文件静默跳过。
    """
    base = ctx.ws.rel_path(WORKSPACE_DIR)
    # 工作区 README 是 init 生成的规则说明，正文含示例 `[[fact:`（FR-004 / plan:170），
    # 与引用扫描豁免 README 同理，不算草稿。
    readme = WORKSPACE_DIR + "/README.md"
    for full in _walk_files(base):
        if os.path.basename(full).startswith("."):
            continue
        rel = _project_relative(full, ctx.ws.root)
        if rel == readme:
            continue
        text = ctx.ws.read(rel)
        if text is None or WORKSPACE_FACT_MARKER not in text:
            continue
        ctx.add_warning(
            rel,
            0,
            "WORKSPACE_FACT_MARKER",
            "工作区正文含 %s 标记，收口时请迁到最终位置" % WORKSPACE_FACT_MARKER,
        )


def _count_inbox_files(ctx):
    count = 0
    base = ctx.ws.rel_path(INBOX_DIR.rstrip("/"))
    for _dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(name for name in dirnames if not name.startswith("."))
        count += len([name for name in filenames if not name.startswith(".")])
    return count


def check_backlog(ctx, data):
    """data-model §7「积压」：收件箱、待归类、原始记录缺整理标记，均为警告。"""
    count = _count_inbox_files(ctx)
    if count:
        ctx.add_warning(
            INBOX_DIR, 0, "M_PENDING", "收件箱还有 %d 份未归档" % count
        )

    ledger = data.ledger("M")
    if ledger is not None:
        for entry in ledger.entries:
            if entry.row.get(M_STATUS, "").strip() in constants.M_PENDING_STATUSES:
                mid = entry.row.get(M_ID, "").strip()
                ctx.add_warning(
                    ledger.rel, entry.line, "M_PENDING", "%s 状态为待归类" % mid
                )

    base = ctx.ws.rel_path(ORIGINAL_RECORDS_DIR.rstrip("/"))
    for full in _walk_files(base):
        if os.path.basename(full).startswith("."):
            continue
        rel = _project_relative(full, ctx.ws.root)
        text = ctx.ws.read(rel)
        # 读不成 UTF-8 的二进制转写稿/.pdf 同样「缺已整理标记」，不能静默跳过（评审 #2）。
        if text is not None and ORIGINAL_RECORD_MARKER in text:
            continue
        ctx.add_warning(
            rel,
            0,
            "M_PENDING",
            "原始记录缺「%s」标记" % ORIGINAL_RECORD_MARKER,
        )


def _parse_date(value):
    """只认 ``YYYY-MM-DD``；``当日`` / ``持续`` / 空 / 非法日期都不参与逾期。"""
    if DATE_ONLY_RE.match(value) is None:
        return None
    try:
        return datetime.date(int(value[0:4]), int(value[5:7]), int(value[8:10]))
    except ValueError:
        return None


def check_overdue(ctx, data):
    """data-model §7「逾期」：待办/进行中且期限早于当天 ⇒ 警告。"""
    ledger = data.ledger("T")
    if ledger is None:
        return
    for entry in ledger.entries:
        if entry.row.get(T_STATUS, "").strip() not in constants.T_OPEN_STATUSES:
            continue
        deadline = entry.row.get(T_DEADLINE, "").strip()
        parsed = _parse_date(deadline)
        if parsed is None or parsed >= ctx.today:
            continue
        tid = entry.row.get(T_ID, "").strip()
        ctx.add_warning(
            ledger.rel,
            entry.line,
            "T_OVERDUE",
            "%s 期限 %s 已过且未完成" % (tid, deadline),
        )


def _compare_identity(ctx, line, pid, field, ledger_value, arrest_value):
    if ledger_value and arrest_value and ledger_value != arrest_value:
        ctx.add(
            ARREST_LIST,
            line,
            "X_CONFLICT",
            "%s %s冲突：人员台账「%s」≠ 抓捕对象清单「%s」"
            % (pid, field, ledger_value, arrest_value),
        )


def _load_arrest_table(ctx):
    """读取并解析抓捕对象清单；缺失返回 None，坏表/表头不匹配报 TABLE_INVALID。"""
    if not ctx.ws.isfile(ARREST_LIST):
        return None
    text = ctx.ws.read(ARREST_LIST)
    if text is None:
        ctx.add(ARREST_LIST, 0, "TABLE_INVALID", "无法以 UTF-8 读取：%s" % ARREST_LIST)
        return None
    try:
        table = tables.require_table(text, ARREST_HEADER)
    except tables.TableError as exc:
        ctx.add(ARREST_LIST, 0, "TABLE_INVALID", str(exc))
        return None
    lines = _row_line_numbers(text, ARREST_HEADER)
    if len(lines) != len(table.rows):
        lines = lines + [0] * (len(table.rows) - len(lines))
    return table, lines


def _arrest_row_count(table):
    count = 0
    for row in table.rows:
        if row.get(ARREST_P_ID, "").strip() or row.get(ARREST_SEQ, "").strip():
            count += 1
    return count


def _summary_number(text, key):
    for number, raw in enumerate(text.splitlines(), 1):
        cells = tables.split_cells(raw)
        if cells is None or len(cells) != 2:
            continue
        if cells[0].strip() != key:
            continue
        value = cells[1].strip()
        if re.match(r"^\d+$", value) is None:
            return None
        return int(value), number
    return None


def _ledger_status_count(ledger, statuses):
    count = 0
    for entry in ledger.entries:
        if entry.row.get(P_STATUS, "").strip() in statuses:
            count += 1
    return count


def _summary_warning(ctx, text, key, actual, source_label):
    """收网记录的人数与台账计数不一致 ⇒ X_CONFLICT 警告（不阻断）。"""
    found = _summary_number(text, key)
    if found is None or actual is None:
        return
    value, line = found
    if value == actual:
        return
    ctx.add_warning(
        ARREST_RECORD,
        line,
        "X_CONFLICT",
        "%s：收网记录 %d ≠ %s %d" % (key, value, source_label, actual),
    )


def _check_summary_numbers(ctx, arrest, data):
    if not ctx.ws.isfile(ARREST_RECORD):
        return
    text = ctx.ws.read(ARREST_RECORD)
    if text is None:
        return
    if arrest is not None:
        _summary_warning(
            ctx,
            text,
            SUMMARY_TOTAL_KEY,
            _arrest_row_count(arrest[0]),
            "抓捕对象清单",
        )
    people = data.ledger("P")
    if people is not None:
        _summary_warning(
            ctx,
            text,
            SUMMARY_ARRIVED_KEY,
            _ledger_status_count(people, constants.P_ARRIVED_STATUSES),
            "人员台账已到案",
        )
        _summary_warning(
            ctx,
            text,
            SUMMARY_AT_LARGE_KEY,
            _ledger_status_count(people, constants.P_AT_LARGE_STATUSES),
            "人员台账在逃",
        )


def check_cross_document(ctx, data):
    """data-model §7「跨文档」：P 姓名/角色为错误，汇总人数差异为警告。"""
    arrest = _load_arrest_table(ctx)
    people = data.ledger("P")
    if people is not None and arrest is not None:
        by_id = {}
        for entry in people.entries:
            pid = entry.row.get(P_ID, "").strip()
            if pid and pid not in by_id:
                by_id[pid] = entry.row
        table, lines = arrest
        for line, row in zip(lines, table.rows):
            pid = row.get(ARREST_P_ID, "").strip()
            if not pid:
                continue
            person = by_id.get(pid)
            if person is None:
                ctx.add(
                    ARREST_LIST,
                    line,
                    "REF_MISSING",
                    "抓捕对象清单的 %s 不在人员台账" % pid,
                )
                continue
            _compare_identity(
                ctx,
                line,
                pid,
                "姓名",
                person.get(P_NAME, "").strip(),
                row.get(ARREST_NAME, "").strip(),
            )
            _compare_identity(
                ctx,
                line,
                pid,
                "角色",
                person.get(P_ROLE, "").strip(),
                row.get(ARREST_ROLE, "").strip(),
            )
    _check_summary_numbers(ctx, arrest, data)


def check_index_freshness(ctx, data):
    """FR-018 / data-model §4.5：任一台账 mtime 晚于索引页头「数据基准」⇒ 过期 warning。

    只 warning，默认调用不改变退出码（``--strict`` 的既有语义照旧）。
    页头解析失败只报 ``INDEX_HEADER_UNREADABLE``，不再判 stale；
    占位模板（``数据基准 —``）是新项目尚未生成的状态，静默跳过（data-model §8）。
    """
    if not ctx.ws.isfile(INDEX_FILE):
        return
    text = ctx.ws.read(INDEX_FILE)
    lines = text.splitlines() if text is not None else []
    header = lines[1] if len(lines) > 1 else ""
    match = INDEX_BASELINE_RE.search(header)
    if match is None:
        # 占位模板的标题与页头之间有空行（页头在第 3 行），故在顶部几行内找占位标记。
        if any(INDEX_PLACEHOLDER_RE.search(line) for line in lines[:5]):
            return
        ctx.add_warning(
            INDEX_FILE,
            2,
            "INDEX_HEADER_UNREADABLE",
            "索引页头缺「数据基准 YYYY-MM-DD HH:MM」，无法判断是否过期",
        )
        return
    try:
        baseline = datetime.datetime.strptime(match.group(1), "%Y-%m-%d %H:%M")
    except ValueError:
        ctx.add_warning(
            INDEX_FILE,
            2,
            "INDEX_HEADER_UNREADABLE",
            "索引页头「数据基准」不是合法时间：%s" % match.group(1),
        )
        return

    newest_rel = None
    newest_time = None
    for rel in REQUIRED_FILES:
        path = ctx.ws.rel_path(rel)
        if not os.path.isfile(path):
            continue
        try:
            mtime = datetime.datetime.fromtimestamp(os.path.getmtime(path))
        except (OSError, OverflowError, ValueError):
            continue
        # M1：页头「数据基准」只到分钟；mtime 带秒 ⇒ 同一分钟内永远「更新」。
        # 把 mtime 截断到分钟再比：同分钟不报，跨分钟仍报（不放宽口径）。
        mtime = mtime.replace(second=0, microsecond=0)
        if mtime > baseline and (newest_time is None or mtime > newest_time):
            newest_rel = rel
            newest_time = mtime
    if newest_rel is not None:
        ctx.add_warning(
            INDEX_FILE,
            2,
            "INDEX_STALE",
            "索引过期：数据基准 %s，最新台账 %s 修改于 %s"
            % (
                baseline.strftime("%Y-%m-%d %H:%M"),
                newest_rel,
                newest_time.strftime("%Y-%m-%d %H:%M"),
            ),
        )


CHECKS = (
    check_required_files,
    check_references,
    check_numbering,
    check_excerpts,
    check_evidence,
    check_analysis,
    check_clues,
    check_verifications,
    check_tasks,
    check_documents,
    check_materials,
    check_bill_layout,
    check_stages,
    check_symlinks,
    check_naming,
    check_workspace_markers,
    check_backlog,
    check_overdue,
    check_cross_document,
    check_index_freshness,
    check_topic_folders,
)


# ---------------------------------------------------------------------------
# 编号解析辅助
# ---------------------------------------------------------------------------


def _ids_in(text):
    if not text:
        return []
    return [prefix + number for prefix, number in ANY_ID_RE.findall(text)]


def _known(data, ident):
    prefix = ident[0]
    if prefix == "C":
        return ident in data.meetings
    ids = data.ids.get(prefix)
    if ids is None:
        return True  # 对应台账缺失已由 FILE_MISSING 报过，不再连带报引用
    return ident in ids


# ---------------------------------------------------------------------------
# 运行与输出
# ---------------------------------------------------------------------------


def _sorted(findings):
    return sorted(
        findings,
        key=lambda item: (item["file"], item["line"], item["code"], item["message"]),
    )


def _payload(errors, warnings):
    return {
        "ok": not errors,
        "errors": _sorted(errors),
        "warnings": _sorted(warnings),
        "counts": {"errors": len(errors), "warnings": len(warnings)},
    }


def run(args, today=None):
    root = os.path.abspath(args.root)
    ctx = Context(root, today)
    data = Data()

    if not os.path.isdir(root):
        ctx.add("", 0, "FILE_MISSING", "项目根不存在或不是目录：%s" % root)
        return 2, _payload(ctx.errors, ctx.warnings)

    for prefix, rel, header, id_column in LEDGER_SPECS:
        ledger = load_ledger(ctx, rel, header)
        if ledger is not None:
            data.ledgers[prefix] = ledger
            data.ids[prefix] = ledger.id_values(id_column)
    if ctx.ws.isfile(CASE_INFO):
        data.stages = load_ledger(ctx, CASE_INFO, STAGE_HEADER)
    data.meetings = _meeting_ids(ctx.ws)

    for check in CHECKS:
        check(ctx, data)

    code = 0
    if ctx.errors:
        code = 2
    elif ctx.warnings and getattr(args, "strict", False):
        code = 1
    return code, _payload(ctx.errors, ctx.warnings)


def _write_stream(stream, text):
    buffer = getattr(stream, "buffer", None)
    if buffer is not None:
        try:
            stream.flush()
        except (AttributeError, ValueError):
            pass
        buffer.write(text.encode("utf-8"))
        buffer.flush()
    else:
        stream.write(text)


def emit(payload, as_json, strict=False):
    if as_json:
        _write_stream(
            sys.stdout, json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        )
        return
    counts = payload["counts"]
    if payload["ok"]:
        if strict and counts["warnings"]:
            # 只有警告但 --strict：如实说「判失败」，不写「校验通过」（评审 #9）。
            _write_stream(
                sys.stdout,
                "警告 %d 条，strict 判失败（退出码 1）\n" % counts["warnings"],
            )
        else:
            _write_stream(
                sys.stdout,
                "校验通过：0 个错误，%d 个警告\n" % counts["warnings"],
            )
        return
    lines = ["校验发现问题：%d 个错误，%d 个警告" % (counts["errors"], counts["warnings"])]
    for item in payload["errors"]:
        location = item["file"] if not item["line"] else "%s:%d" % (item["file"], item["line"])
        lines.append("- [%s] %s %s" % (item["code"], location, item["message"]))
    _write_stream(sys.stderr, "\n".join(lines) + "\n")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="validate_case.py", description="校验案件工作区的台账、引用、编号与阶段"
    )
    parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
    parser.add_argument(
        "--strict", action="store_true", help="警告也算失败（无错误时退出码 1）"
    )
    return parser


def main(argv=None):
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 2
    if args.root is None:
        args.root = os.getcwd()

    try:
        code, payload = run(args)
    except Exception as exc:  # noqa: BLE001 - 内部异常统一转退出码 2
        payload = _payload(
            [
                {
                    "file": "",
                    "line": 0,
                    "code": "INTERNAL_ERROR",
                    "message": "%s: %s" % (type(exc).__name__, exc),
                }
            ],
            [],
        )
        code = 2

    emit(payload, args.json, args.strict)
    return code


if __name__ == "__main__":
    sys.exit(main())
