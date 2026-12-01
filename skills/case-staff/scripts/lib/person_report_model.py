"""人员档案解析（020-person-report data-model §2）。

只做**纯文本解析**：入参是档案 ``.md`` 全文与项目相对路径，不读文件、不依赖
项目根（IO 归 T007）。结构问题不抛异常，一律以 ``Warning`` 返回，由 ``check``
按 code 分级：``ARCHIVE_SECTION_MISSING`` / ``ARCHIVE_TABLE_INVALID`` 阻断，
``AI_SUGGESTION_INCOMPLETE`` 记缺口。只有调用方传错类型才允许 ``TypeError``。

``Warning`` 是普通 dict，键固定为 ``code/file/line/field/lookup``：
行列号 1 基，取不到填 0；``field`` 是出问题的标题 / 要素名。

缺失的块 / 表返回空结构（``[]`` / ``""``），下游据此渲染「待核实」，不用判 None。
表头定位一律走 ``tables.require_table``（逐列精确相等），且在**所属小节文本内**
匹配——3.1 与 3.3 表头相同，只有按小节取区域才唯一。
"""

from dataclasses import dataclass, field
import re

try:
    from scripts.lib import tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    from lib import tables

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


@dataclass
class Archive(object):
    """档案的可解析形态；缺块 / 缺表时对应属性为空列表 / 空字符串。"""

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

    ``block`` 是 ``(行下标, 原文行)`` 列表；首行不含 ``【AI 建议`` 的块不解析。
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
