"""人员档案与人员数据解析（020-person-report data-model §1 / §2 / §4）。

``parse_archive`` 只做**纯文本解析**：入参是档案 ``.md`` 全文与项目相对路径，
不读文件、不依赖项目根。T007 起另有两个只读加载器：``load_people`` 读人员台账、
``load_arrest`` 读抓捕对象清单；读取失败抛 ``LoadError``（``code/file/line/message``），
由 CLI 转成 ``{ok:false, errors:[…]}`` 与退出码 2。

档案结构问题不抛异常，一律以 ``Warning`` 返回，由 ``check``
按 code 分级：``ARCHIVE_SECTION_MISSING`` / ``ARCHIVE_TABLE_INVALID`` 阻断，
``AI_SUGGESTION_INCOMPLETE`` 记缺口。只有调用方传错类型才允许 ``TypeError``。

``Warning`` 是普通 dict，键固定为 ``code/file/line/field/lookup``：
行列号 1 基，取不到填 0；``field`` 是出问题的标题 / 要素名。

缺失的块 / 表返回空结构（``[]`` / ``""``），下游据此渲染「待核实」，不用判 None。
表头定位一律走 ``tables.require_table``（逐列精确相等），且在**所属小节文本内**
匹配——3.1 与 3.3 表头相同，只有按小节取区域才唯一。
"""

from dataclasses import dataclass, field
import io
import os
import re

try:
    from scripts import validate_case
    from scripts.lib import tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import validate_case
    from lib import tables

# data-model §1 / §4：路径与表头以校验器为唯一出处（#002-06），本模块不另写一份。
P_LEDGER = validate_case.P_LEDGER
P_HEADER = tuple(validate_case.P_HEADER)
ARREST_LIST = validate_case.ARREST_LIST
ARREST_HEADER = tuple(validate_case.ARREST_HEADER)

# 列名：校验器已有的直接复用，其余从表头派生（表头改名即导入报错，不静默取空）。
P_ID = validate_case.P_ID
P_NAME = validate_case.P_NAME
P_ROLE = validate_case.P_ROLE
P_STATUS = validate_case.P_STATUS
P_ALIAS = P_HEADER[P_HEADER.index("别名")]
P_IDENTITY = P_HEADER[P_HEADER.index("身份")]
P_ORG = P_HEADER[P_HEADER.index("单位/组织")]
P_RELATED = P_HEADER[P_HEADER.index("关联L/E")]
P_ARCHIVE_LINK = P_HEADER[P_HEADER.index("对象页")]
ARREST_P_ID = validate_case.ARREST_P_ID
ARREST_UNIT = ARREST_HEADER[ARREST_HEADER.index("抓捕单位")]
ARREST_RISK = ARREST_HEADER[ARREST_HEADER.index("风险")]

# data-model §2.1：一级标题固定为 `# P001 姓名`；T009 用它比台账 P 编号。
H1_RE = re.compile(r"^#\s+(P\d{3,})\s+(.+)$")

# data-model §2.1：四个 `##` 大块标题逐字；缺任一 ⇒ ARCHIVE_SECTION_MISSING。
SECTION_TITLES = ("一、人员信息", "二、涉案信息", "三、支撑抓捕", "四、支撑审讯")

AI_HEADING = "## AI 建议区"
PENDING_HEADING = "## 待核实清单"

# 第四节 4.x 与「待核实清单」标题；表头一律逐字（data-model §2.1 / §2.4）。
HEADING_IDENTITY = "### 1.1 身份信息"
HEADING_FAMILY = "### 1.2 家庭成员"
HEADING_ACCOMPLICES = "### 1.3 同案人员"
HEADING_FACTS = "### 2.1 涉案事实摘要"
HEADING_EVIDENCE = "### 2.2 证据支撑"
HEADING_EVIDENCE_GAPS = "### 2.3 证据缺口"
HEADING_TRAJECTORY = "### 3.1 轨迹与落脚点"
HEADING_CONTACT = "### 3.2 通讯与社交"
HEADING_ARREST = "### 3.3 抓捕要点"
HEADING_SEARCH = "### 4.1 搜查扣押重点"
HEADING_CLUES = "### 4.2 需同步核查的线索"
HEADING_SUPPLEMENT = "### 4.3 补证方向"

HEADER_IDENTITY = ("字段", "内容", "来源")
HEADER_FAMILY = ("关系", "姓名", "身份证号", "联系方式", "是否同案", "去向", "来源")
HEADER_ACCOMPLICES = ("P编号", "姓名", "关系/层级", "资金往来", "通讯频次", "来源")
HEADER_EVIDENCE = ("E编号", "证据名称", "证明目的", "法定种类")
HEADER_PROJECT = ("项目", "内容", "来源")
HEADER_CONTACT = ("类型", "内容", "来源")
HEADER_SEARCH = ("类别", "重点", "来源")
HEADER_CLUES = ("L编号", "一句话", "来源")
HEADER_SUPPLEMENT = ("方向", "依据")
HEADER_PENDING = ("字段/事项", "找谁 / 去哪找")

# data-model §2.3：四要素必须齐全；``适用`` 可选，只认这两个值。
AI_REQUIRED_FIELDS = ("建议", "依据", "推理", "确认人")
AI_TOPICS = ("可能涉嫌罪名", "讯问要点")
AI_DEFAULT_TOPIC = "可能涉嫌罪名"
AI_LOOKUP = "找：办案人 / 补全建议四要素"

# `> 建议：…` 形式；全角 / 半角冒号都接受。
ELEMENT_RE = re.compile(r"^(适用|建议|依据|推理|确认人)\s*[:：]\s*(.*)$")
# 依据必须引用至少一个 E/A/L/M 编号（data-model §2.3）；边界同 ids.next_id，
# 「PE003」这类左邻字母的串不算独立编号。
REFERENCE_RE = re.compile(r"(?<![A-Za-z0-9])[EALM]\d{3,}(?!\d)")


class LoadError(Exception):
    """台账 / 清单读取失败；属性与 CLI 错误载荷（``code/file/line/message``）对齐。"""

    def __init__(self, code, file, line, message):
        Exception.__init__(self, message)
        self.code = code
        self.file = file
        self.line = int(line)
        self.message = message


@dataclass
class Person(object):
    """人员台账的一行（data-model §1 的 9 个可解析列；备注不进报告）。"""

    pid: str = ""
    name: str = ""
    alias: str = ""
    identity: str = ""
    role: str = ""
    org: str = ""
    status: str = ""
    related: str = ""
    archive_link: str = ""


@dataclass
class ArrestView(object):
    """抓捕对象清单的投影：``units`` 按首次出现排序，``by_pid`` 按 P 编号索引。"""

    units: list = field(default_factory=list)
    by_pid: dict = field(default_factory=dict)


@dataclass
class Archive(object):
    """档案的可解析形态；缺块 / 缺表时对应属性为空列表 / 空字符串。"""

    pid: str = ""
    name: str = ""
    identity: list = field(default_factory=list)
    family: list = field(default_factory=list)
    accomplices: list = field(default_factory=list)
    facts_summary: str = ""
    evidence: list = field(default_factory=list)
    evidence_gaps: str = ""
    trajectory: list = field(default_factory=list)
    contact: list = field(default_factory=list)
    arrest_points: list = field(default_factory=list)
    search_focus: list = field(default_factory=list)
    clue_checks: list = field(default_factory=list)
    supplement_dirs: list = field(default_factory=list)
    pending_rows: list = field(default_factory=list)
    ai_suggestions: list = field(default_factory=list)


def _warning(code, source, line, field, lookup=""):
    return {
        "code": code,
        "file": source,
        "line": int(line),
        "field": field,
        "lookup": lookup,
    }


def _h1_identity(lines):
    """一级标题的 ``(P 编号, 姓名)``；没有 H1 或形态不符时两者都是空串。"""
    for line in lines:
        stripped = line.strip()
        if not stripped.startswith("# "):
            continue
        match = H1_RE.match(stripped)
        if match is None:
            return "", ""
        return match.group(1), match.group(2).strip()
    return "", ""


def _find_heading(lines, heading):
    """标题行（strip 后逐字相等）的下标；找不到返回 ``None``。"""
    for index, line in enumerate(lines):
        if line.strip() == heading:
            return index
    return None


def _body_bounds(lines, start):
    """标题行之后到下一个 ``##`` / ``###`` 标题之前的区间 ``[start+1, end)``。"""
    for index in range(start + 1, len(lines)):
        stripped = lines[index].strip()
        if stripped.startswith("## ") or stripped.startswith("### "):
            return start + 1, index
    return start + 1, len(lines)


def _heading_body(lines, heading):
    """小节正文（行首尾空白行去掉，行内原文不动）；标题缺失返回 ``""``。"""
    index = _find_heading(lines, heading)
    if index is None:
        return ""
    start, end = _body_bounds(lines, index)
    return "\n".join(lines[start:end]).strip()


def _rows(lines, heading, header, source, warnings, fallback_line=0):
    """按小节定位唯一表格并返回行字典；缺失 / 表头不符 ⇒ ARCHIVE_TABLE_INVALID。

    ``fallback_line`` 是小节标题缺失时回退的 1 基行号（所属大块标题行）。
    """
    index = _find_heading(lines, heading)
    if index is None:
        warnings.append(
            _warning("ARCHIVE_TABLE_INVALID", source, fallback_line, heading[4:])
        )
        return []
    start, end = _body_bounds(lines, index)
    region = "\n".join(lines[start:end])
    try:
        return tables.require_table(region, header).rows
    except tables.TableError:
        warnings.append(_warning("ARCHIVE_TABLE_INVALID", source, index + 1, heading[4:]))
        return []


def _parse_ai_block(block, source):
    """解析一条 ``>`` 建议块，返回 ``(建议 dict, None)`` 或 ``(None, warning)``。

    ``block`` 是 ``(行下标, 原文行)`` 列表；首行不以 ``【AI 建议`` 开头（去掉前导
    ``>`` 与空白后）的块不解析。
    """
    first = block[0][1].strip()
    if first.startswith(">"):
        first = first[1:].strip()
    if not first.startswith("【AI 建议"):
        return None, None

    values = {}
    for _index, raw in block:
        content = raw.strip()
        if content.startswith(">"):
            content = content[1:].strip()
        match = ELEMENT_RE.match(content)
        if match is not None and match.group(1) not in values:
            values[match.group(1)] = match.group(2).strip()

    line = block[0][0] + 1
    for name in AI_REQUIRED_FIELDS:
        value = values.get(name, "")
        if not value or (name == "依据" and not REFERENCE_RE.search(value)):
            return None, _warning(
                "AI_SUGGESTION_INCOMPLETE", source, line, name, lookup=AI_LOOKUP
            )

    topic = values.get("适用", "")
    if topic not in AI_TOPICS:
        topic = AI_DEFAULT_TOPIC
    return (
        {
            "topic": topic,
            "suggestion": values["建议"],
            "basis": values["依据"],
            "reasoning": values["推理"],
            "confirmer": values["确认人"],
            "line": line,
        },
        None,
    )


def _ai_suggestions(lines, source):
    """解析 ``## AI 建议区``；连续 ``>`` 行成一条，空行分隔。"""
    index = _find_heading(lines, AI_HEADING)
    if index is None:
        return [], []
    start, end = _body_bounds(lines, index)

    blocks = []
    current = []
    for position in range(start, end):
        if lines[position].strip().startswith(">"):
            current.append((position, lines[position]))
        elif current:
            blocks.append(current)
            current = []
    if current:
        blocks.append(current)

    suggestions, warnings = [], []
    for block in blocks:
        suggestion, warning = _parse_ai_block(block, source)
        if warning is not None:
            warnings.append(warning)
        elif suggestion is not None:
            suggestions.append(suggestion)
    return suggestions, warnings


def _pending_rows(lines, source, warnings):
    """``## 待核实清单`` 表；整节缺失视为没有（不告警），表头不符才告警。"""
    index = _find_heading(lines, PENDING_HEADING)
    if index is None:
        return []
    start, end = _body_bounds(lines, index)
    region = "\n".join(lines[start:end])
    try:
        return tables.require_table(region, HEADER_PENDING).rows
    except tables.TableError:
        warnings.append(
            _warning("ARCHIVE_TABLE_INVALID", source, index + 1, PENDING_HEADING[3:])
        )
        return []


def parse_archive(text, source):
    """解析档案全文，返回 ``(Archive, list[Warning])``；不抛业务异常。"""
    if not isinstance(text, str) or not isinstance(source, str):
        raise TypeError("text / source 必须是 str")

    lines = text.splitlines()
    warnings = []
    archive = Archive()
    archive.pid, archive.name = _h1_identity(lines)

    # 值是该大块标题的 1 基行号：小节标题缺失时作为告警行号回退值。
    section_lines = {}
    for title in SECTION_TITLES:
        index = _find_heading(lines, "## " + title)
        if index is None:
            warnings.append(_warning("ARCHIVE_SECTION_MISSING", source, 0, title))
        else:
            section_lines[title] = index + 1

    if "一、人员信息" in section_lines:
        base = section_lines["一、人员信息"]
        archive.identity = _rows(
            lines, HEADING_IDENTITY, HEADER_IDENTITY, source, warnings, base
        )
        archive.family = _rows(
            lines, HEADING_FAMILY, HEADER_FAMILY, source, warnings, base
        )
        archive.accomplices = _rows(
            lines, HEADING_ACCOMPLICES, HEADER_ACCOMPLICES, source, warnings, base
        )

    if "二、涉案信息" in section_lines:
        base = section_lines["二、涉案信息"]
        archive.facts_summary = _heading_body(lines, HEADING_FACTS)
        archive.evidence = _rows(
            lines, HEADING_EVIDENCE, HEADER_EVIDENCE, source, warnings, base
        )
        archive.evidence_gaps = _heading_body(lines, HEADING_EVIDENCE_GAPS)

    if "三、支撑抓捕" in section_lines:
        base = section_lines["三、支撑抓捕"]
        archive.trajectory = _rows(
            lines, HEADING_TRAJECTORY, HEADER_PROJECT, source, warnings, base
        )
        archive.contact = _rows(
            lines, HEADING_CONTACT, HEADER_CONTACT, source, warnings, base
        )
        archive.arrest_points = _rows(
            lines, HEADING_ARREST, HEADER_PROJECT, source, warnings, base
        )

    if "四、支撑审讯" in section_lines:
        base = section_lines["四、支撑审讯"]
        archive.search_focus = _rows(
            lines, HEADING_SEARCH, HEADER_SEARCH, source, warnings, base
        )
        archive.clue_checks = _rows(
            lines, HEADING_CLUES, HEADER_CLUES, source, warnings, base
        )
        archive.supplement_dirs = _rows(
            lines, HEADING_SUPPLEMENT, HEADER_SUPPLEMENT, source, warnings, base
        )

    archive.pending_rows = _pending_rows(lines, source, warnings)
    archive.ai_suggestions, ai_warnings = _ai_suggestions(lines, source)
    warnings.extend(ai_warnings)
    return archive, warnings


# ---------------------------------------------------------------------------
# 台账 / 抓捕对象清单加载（T007，只读）
# ---------------------------------------------------------------------------


def _read_text(root, relative):
    """按项目相对路径读 UTF-8 文本；缺失 / 读不了都转 ``LoadError``。"""
    path = os.path.join(root, *relative.split("/"))
    if not os.path.isfile(path):
        raise LoadError("LEDGER_MISSING", relative, 0, "文件不存在：%s" % relative)
    try:
        with io.open(path, "r", encoding="utf-8") as handle:
            return handle.read()
    except (OSError, UnicodeDecodeError) as exc:
        raise LoadError(
            "LEDGER_INVALID", relative, 0, "无法以 UTF-8 读取：%s" % exc
        )


def _require_table(text, header, relative):
    """取逐列相等的唯一表；表头不符 / 结构坏都转 ``LEDGER_INVALID``。"""
    try:
        return tables.require_table(text, header)
    except tables.TableError as exc:
        raise LoadError(
            "LEDGER_INVALID", relative, 0, "表头不合法或无法解析：%s" % exc
        )


def _row_lines(text, header, row_count):
    """数据行的 1 基行号；扫描规则复用校验器（与 ``require_table`` 同一前提）。"""
    numbers = list(validate_case._row_line_numbers(text, header))
    if len(numbers) < row_count:
        numbers.extend([0] * (row_count - len(numbers)))
    return numbers


def load_people(root):
    """读人员台账，返回按台账顺序的 ``Person`` 列表；跳过 P 编号为空的行。"""
    text = _read_text(root, P_LEDGER)
    table = _require_table(text, P_HEADER, P_LEDGER)
    people = []
    for row in table.rows:
        pid = row.get(P_ID, "").strip()
        if not pid:
            continue
        people.append(
            Person(
                pid=pid,
                name=row.get(P_NAME, ""),
                alias=row.get(P_ALIAS, ""),
                identity=row.get(P_IDENTITY, ""),
                role=row.get(P_ROLE, ""),
                org=row.get(P_ORG, ""),
                status=row.get(P_STATUS, ""),
                related=row.get(P_RELATED, ""),
                archive_link=row.get(P_ARCHIVE_LINK, ""),
            )
        )
    return people


def load_arrest(root):
    """读抓捕对象清单，返回 ``ArrestView``。

    ``units`` 按清单首次出现顺序去重；空抓捕单位不进 ``units``，只在该行标
    ``unit_missing=True``（T009 据此出阻断 ``ARREST_UNIT_MISSING``）。同一 P 编号
    重复时后行覆盖前行（清单是台账的投影，按行序）。
    """
    text = _read_text(root, ARREST_LIST)
    table = _require_table(text, ARREST_HEADER, ARREST_LIST)
    lines = _row_lines(text, ARREST_HEADER, len(table.rows))

    units = []
    seen = set()
    by_pid = {}
    for line, row in zip(lines, table.rows):
        pid = row.get(ARREST_P_ID, "").strip()
        if not pid:
            continue
        unit = row.get(ARREST_UNIT, "").strip()
        entry = dict(row)
        entry["unit"] = unit
        entry["risk"] = row.get(ARREST_RISK, "").strip()
        entry["unit_missing"] = not unit
        entry["line"] = line
        by_pid[pid] = entry
        if unit and unit not in seen:
            seen.add(unit)
            units.append(unit)
    return ArrestView(units=units, by_pid=by_pid)
