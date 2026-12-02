"""人员档案与人员数据解析（020-person-report data-model §1 / §2 / §4）。

``parse_archive`` 只做**纯文本解析**：入参是档案 ``.md`` 全文与项目相对路径，
不读文件、不依赖项目根。T007 起另有两个只读加载器：``load_people`` 读人员台账、
``load_arrest`` 读抓捕对象清单；读取失败抛 ``LoadError``（``code/file/line/message``），
由 CLI 转成 ``{ok:false, errors:[…]}`` 与退出码 2。``compute_gaps`` 从档案与台账行
算非阻断缺口，每条都带 ``lookup``（找谁 / 去哪找）。``render_object_page``（T010）
把台账行、档案与缺口渲染成对象页 Markdown——纯函数，不读写文件、不改入参。
``render_main_doc``（T012）再把对象页正文内嵌进六段主档（去 H1 与页脚，
标题下沉两级，使 Word 大纲从属于 `###` 单位小节）。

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
    from scripts.lib.constants import ARCHIVE_DIR, GAP_LOOKUP
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import validate_case
    from lib import tables
    from lib.constants import ARCHIVE_DIR, GAP_LOOKUP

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
# data-model §1：台账「对象页」是相对**台账目录**的链接；档案目录相对台账目录的
# 前缀由 ARCHIVE_DIR 派生（#002-06：同一前提只写一处）。
LEDGER_DIR = P_LEDGER.rsplit("/", 1)[0]
if not ARCHIVE_DIR.startswith(LEDGER_DIR + "/"):
    raise ValueError(
        "ARCHIVE_DIR 必须以台账目录为前缀：%r（台账目录 %r）"
        % (ARCHIVE_DIR, LEDGER_DIR)
    )
ARCHIVE_REL_DIR = ARCHIVE_DIR[len(LEDGER_DIR) + 1 :]
ARREST_P_ID = validate_case.ARREST_P_ID
ARREST_UNIT = ARREST_HEADER[ARREST_HEADER.index("抓捕单位")]
ARREST_RISK = ARREST_HEADER[ARREST_HEADER.index("风险")]

# data-model §4（主档二、三、六段）：行动概览读《抓捕方案》要素表；组织架构
# 读 O 台账。表头与路径同样以已有契约为唯一出处，不在渲染器另写一份（#002-06）。
PLAN_PATH = "专案协同/07-抓捕筹备/01-抓捕方案.md"
PLAN_HEADER = ("要素", "内容", "负责人", "备注")
ORG_PATH = validate_case.O_LEDGER
ORG_HEADER = tuple(validate_case.O_HEADER)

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
# data-model §2.3 / §3：AI_TOPICS 两项的固定顺序（可能涉嫌罪名 / 讯问要点）。
# 渲染按此取标签与过滤，不再另写一份字面量（#002-06）。
AI_TOPIC_CHARGE, AI_TOPIC_INTERROGATION = AI_TOPICS
AI_LOOKUP = "找：办案人 / 补全建议四要素"

# `> 建议：…` 形式；全角 / 半角冒号都接受。
ELEMENT_RE = re.compile(r"^(适用|建议|依据|推理|确认人)\s*[:：]\s*(.*)$")
# 依据必须引用至少一个 E/A/L/M 编号（data-model §2.3）；边界同 ids.next_id，
# 「PE003」这类左邻字母的串不算独立编号。
REFERENCE_RE = re.compile(r"(?<![A-Za-z0-9])[EALM]\d{3,}(?!\d)")
# 罪名建议「依据」里的 E 编号；FR-004 的覆盖判定只看这些编号是否在证据索引里。
E_REFERENCE_RE = re.compile(r"(?<![A-Za-z0-9])E\d{3,}(?!\d)")

# 页脚固定文案（contract §2.2 / §2.3）：对象页与主档共用，主档内嵌时也用它识别。
FOOTER_MARK = "生成物，勿手改"

# P 编号排序只取数字部分：P1000 必须排在 P999 之后（字典序会反过来）。
PID_SORT_RE = re.compile(r"^P(\d+)$")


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
    """档案的可解析形态；缺块 / 缺表时对应属性为空列表 / 空字符串。

    ``source`` 是档案的项目相对路径（warning 的 ``file``）。
    """

    pid: str = ""
    name: str = ""
    source: str = ""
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
    # R9 / data-model §2.3：AI 建议区只保留「待确认」条目；已确认的应移入
    # 正式字段并从本区删除，不能机械渲染成「待确认」（FR-008）。
    if "待确认" not in first and first != "【AI 建议】":
        return None, _warning(
            "AI_SUGGESTION_INCOMPLETE",
            source,
            block[0][0] + 1,
            "块首",
            lookup=AI_LOOKUP,
        )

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
    archive.source = source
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


def load_plan(root):
    """读《抓捕方案》行动要素表（AUTO 块），返回行字典列表。"""
    text = _read_text(root, PLAN_PATH)
    return _require_table(text, PLAN_HEADER, PLAN_PATH).rows


def load_org(root):
    """读组织架构 O 台账，返回行字典列表。"""
    text = _read_text(root, ORG_PATH)
    return _require_table(text, ORG_HEADER, ORG_PATH).rows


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


# ---------------------------------------------------------------------------
# 缺口计算（T008，纯函数）
# ---------------------------------------------------------------------------


def archive_file_name(pid, name):
    """档案 / 对象页的文件名（不含目录）：``P001-姓名.md``。

    渲染、缺口与台账链接三处共用这一条规则（#002-06：同一前提只写一处）。
    """
    return "%s-%s.md" % (pid, name)


def _archive_file(pid, name):
    """档案的项目相对路径（与台账「对象页」同一文件名规则）。"""
    return "%s/%s" % (ARCHIVE_DIR, archive_file_name(pid, name))


def _row_gaps(rows, name_key, source):
    """逐行：``内容`` 为空且字段名在 ``GAP_LOOKUP`` 里才成缺口。"""
    gaps = []
    for row in rows:
        name = (row.get(name_key) or "").strip()
        content = (row.get("内容") or "").strip()
        lookup = GAP_LOOKUP.get(name)
        if content == "" and lookup is not None:
            gaps.append(_warning("FIELD_MISSING", source, 0, name, lookup))
    return gaps


def _empty_table_gaps(rows, source, name):
    """整表为空（1.2 家庭成员 / 1.3 同案人员）⇒ 一条缺口。"""
    if rows:
        return []
    return [_warning("FIELD_MISSING", source, 0, name, GAP_LOOKUP[name])]


def _evidence_gaps(archive, evidence_ids):
    """罪名建议所依据的 E 编号没有一个落在证据索引里 ⇒ 一条缺口（FR-004）。

    覆盖判定看建议自己的「依据」编号，而不是证据表里是否存在任意合法 E——
    证据表有别的 E003 不能替 E999 的依据作证。
    """
    suggestions = [
        item
        for item in archive.ai_suggestions
        if item.get("topic") == "可能涉嫌罪名"
    ]
    if not suggestions:
        return []
    basis_ids = set()
    for item in suggestions:
        basis_ids.update(E_REFERENCE_RE.findall(item.get("basis") or ""))
    if any(reference in evidence_ids for reference in basis_ids):
        return []
    return [
        _warning(
            "EVIDENCE_GAP",
            archive.source,
            suggestions[0].get("line", 0),
            "证据支撑",
            GAP_LOOKUP["证据支撑"],
        )
    ]


def _text_gaps(text, field, source):
    """正文段为空 ⇒ 一条缺口（2.1 / 2.3 用）。"""
    if (text or "").strip():
        return []
    return [_warning("FIELD_MISSING", source, 0, field, GAP_LOOKUP[field])]


def _column_gaps(rows, name_key, content_key, field, source):
    """逐行查 ``content_key``；整表为空时出一条整表缺口（3.3 / 4.1 / 4.2 / 4.3 用）。

    行级缺口的事项取 ``name_key`` 原文（如「优先地点」「L001」），lookup 仍用该
    小节的 ``GAP_LOOKUP[field]``，保证「找谁 / 去哪找」与小节语义一致。
    """
    lookup = GAP_LOOKUP[field]
    if not rows:
        return [_warning("FIELD_MISSING", source, 0, field, lookup)]
    gaps = []
    for row in rows:
        if (row.get(content_key) or "").strip():
            continue
        subject = (row.get(name_key) or "").strip() or field
        gaps.append(_warning("FIELD_MISSING", source, 0, subject, lookup))
    return gaps


def _evidence_table_gap(archive):
    """2.2 证据表为空且无罪名建议时补一条；有建议时由 ``EVIDENCE_GAP`` 覆盖。"""
    if archive.evidence:
        return []
    if any(item.get("topic") == "可能涉嫌罪名" for item in archive.ai_suggestions):
        return []
    return [
        _warning(
            "FIELD_MISSING",
            archive.source,
            0,
            "证据支撑",
            GAP_LOOKUP["证据支撑"],
        )
    ]


def _link_gaps(person):
    """台账「对象页」列（相对台账目录）必须等于档案实际文件名。"""
    expected = "%s/%s" % (
        ARCHIVE_REL_DIR,
        archive_file_name(person.pid, person.name),
    )
    if person.archive_link.strip() == expected:
        return []
    return [
        _warning(
            "P_ARCHIVE_LINK_MISMATCH",
            P_LEDGER,
            0,
            "对象页",
            GAP_LOOKUP["对象页"],
        )
    ]


def compute_gaps(person, archive, evidence_ids):
    """返回一个人物的全部**非阻断**缺口（data-model §2.4，FR-004）。

    每条都带 ``lookup``（找谁 / 去哪找）。``archive is None`` 时只出
    ``ARCHIVE_MISSING``（外加台账链接缺口）；阻断类问题不在这里重复——它们由
    ``check`` 从 ``parse_archive`` 的 warnings 按 code 分流。顺序固定：
    1.1 行序 → 1.2 → 1.3 → 2.1 → 2.2 空表 → 2.3 → 3.1 行序 → 3.2 行序 →
    3.3 行序 → 4.1 → 4.2 → 4.3 → 证据 → 台账链接。
    """
    gaps = []
    if archive is None:
        gaps.append(
            _warning(
                "ARCHIVE_MISSING",
                _archive_file(person.pid, person.name),
                0,
                "人员档案",
                GAP_LOOKUP["人员档案"],
            )
        )
    else:
        gaps.extend(_row_gaps(archive.identity, "字段", archive.source))
        gaps.extend(_empty_table_gaps(archive.family, archive.source, "家庭成员"))
        gaps.extend(_empty_table_gaps(archive.accomplices, archive.source, "同案人员"))
        gaps.extend(
            _text_gaps(archive.facts_summary, "涉案事实摘要", archive.source)
        )
        gaps.extend(_evidence_table_gap(archive))
        gaps.extend(_text_gaps(archive.evidence_gaps, "证据缺口", archive.source))
        gaps.extend(_row_gaps(archive.trajectory, "项目", archive.source))
        gaps.extend(_row_gaps(archive.contact, "类型", archive.source))
        gaps.extend(_row_gaps(archive.arrest_points, "项目", archive.source))
        gaps.extend(
            _column_gaps(
                archive.search_focus, "类别", "重点", "搜查扣押重点", archive.source
            )
        )
        gaps.extend(
            _column_gaps(
                archive.clue_checks, "L编号", "一句话", "需同步核查的线索", archive.source
            )
        )
        gaps.extend(
            _column_gaps(
                archive.supplement_dirs, "方向", "依据", "补证方向", archive.source
            )
        )
        gaps.extend(_evidence_gaps(archive, evidence_ids))
    gaps.extend(_link_gaps(person))
    return gaps


def _cell(value):
    return "" if value is None else value


def _table_line(cells):
    return "| " + " | ".join(cells) + " |"


def _markdown_table(header, rows):
    """通用 Markdown 表：按 ``header`` 取行字典的列值（不改写语义）。"""
    lines = [_table_line(list(header)), _table_line(["---"] * len(header))]
    for row in rows:
        lines.append(_table_line([_cell(row.get(column)) for column in header]))
    return lines


def _table_lines(header, rows, content_pending=False, pending_columns=()):
    """行字典按档案表头还原成 Markdown 表。

    ``content_pending`` 为真时空「内容」渲染成「待核实」；``pending_columns``
    列出的小节专属列（如 3.3 的「内容」、4.1 的「重点」）同样替换。SC-003：
    缺口单元格必须显式，不得静默留空。
    """
    lines = [_table_line(list(header)), _table_line(["---"] * len(header))]
    for row in rows:
        cells = []
        for column in header:
            value = _cell(row.get(column))
            pending = (content_pending and column == "内容") or (
                column in pending_columns
            )
            if pending and value.strip() == "":
                value = "待核实"
            cells.append(value)
        lines.append(_table_line(cells))
    return lines


def _table_or_pending(header, rows, content_pending=False, pending_columns=()):
    """表有数据行就还原表格，否则一行「- 待核实」。"""
    if not rows:
        return ["- 待核实"]
    return _table_lines(header, rows, content_pending, pending_columns)


def _body_or_pending(text):
    """正文逐行原样输出；空正文一行「- 待核实」。"""
    body = (text or "").strip()
    return body.splitlines() if body else ["- 待核实"]


def _section_label(heading):
    """``### 2.1 涉案事实摘要`` → ``涉案事实摘要``（块 2/3/4 的粗体标签）。"""
    return heading.split(" ", 2)[2]


def _suggestion_text(item):
    return "%s（依据：%s；推理：%s；确认人：%s）（待确认）" % (
        _cell(item.get("suggestion")),
        _cell(item.get("basis")),
        _cell(item.get("reasoning")),
        _cell(item.get("confirmer")),
    )


def _pending_row(subject, lookup):
    """归一一条待核实行：空 subject 丢弃；空 lookup 按 constants 的约定兜底。

    ``lib/constants.py`` 注明兜底由取用方给出（``GAP_LOOKUP.get(field,
    "找办案人核实")``），保证「缺口都有找谁 / 去哪找」，无静默空白。
    """
    subject = _cell(subject).strip()
    if not subject:
        return None
    lookup = _cell(lookup).strip()
    if not lookup:
        lookup = GAP_LOOKUP.get(subject, "找办案人核实")
    return [subject, lookup]


def _pending_lines(gaps, pending_rows):
    """## 待核实清单：自动缺口在前，全部行先见去重、空 subject 丢弃（Ruling F）。"""
    lines = [
        _table_line(list(HEADER_PENDING)),
        _table_line(["---"] * len(HEADER_PENDING)),
    ]
    subject_key, lookup_key = HEADER_PENDING
    seen = set()
    rows = []
    for gap in gaps:
        row = _pending_row(gap.get("field"), gap.get("lookup"))
        if row is None or row[0] in seen:
            continue
        seen.add(row[0])
        rows.append(row)
    for pending in pending_rows:
        row = _pending_row(pending.get(subject_key), pending.get(lookup_key))
        if row is None or row[0] in seen:
            continue
        seen.add(row[0])
        rows.append(row)
    if not rows:
        lines.append("（无）")
    else:
        lines.extend(_table_line(cells) for cells in rows)
    return lines


def _footer_lines(date):
    """对象页 / 主档共用的页脚两行（分隔线 + 生成物标记）。"""
    return ["---", "%s ｜ 生成时间：%s" % (FOOTER_MARK, date)]


def _trim_blank_lines(lines):
    """去掉两端空行（只按 strip 后为空判定，行内原文不动）。"""
    start, end = 0, len(lines)
    while start < end and lines[start].strip() == "":
        start += 1
    while end > start and lines[end - 1].strip() == "":
        end -= 1
    return lines[start:end]


_HEADING_RE = re.compile(r"^(#{1,6})(\s.*)$")
EMBED_HEADING_DEMOTE = 2


def _demote_headings(lines, levels=EMBED_HEADING_DEMOTE):
    """把所有 ATX 标题整体下沉 ``levels`` 级（最多到 6 级）。"""
    demoted = []
    for line in lines:
        match = _HEADING_RE.match(line)
        if match:
            depth = min(len(match.group(1)) + levels, 6)
            line = "#" * depth + match.group(2)
        demoted.append(line)
    return demoted


def _page_body_lines(page):
    """对象页正文：去掉首行 H1 与末尾页脚（``---`` + 生成物行），两端空行修剪，
    其余标题整体下沉两级。

    主档第四段单位是 ``###``，内嵌正文的 ``##``/``###`` 若原样保留会与主档六段
    同级，Word 大纲被撑散；下沉两级后落到 ``####``/``#####``，从属于单位小节
    （contract §2.3）。只认**最后一个** ``---``：其下第一个非空行以
    ``生成物，勿手改`` 开头才视为页脚，避免误删正文里的分隔线。
    """
    lines = page.splitlines()
    if lines and lines[0].startswith("# "):
        lines = lines[1:]
    for index in range(len(lines) - 1, -1, -1):
        if lines[index].strip() != "---":
            continue
        below = [line for line in lines[index + 1 :] if line.strip()]
        if below and below[0].strip().startswith(FOOTER_MARK):
            lines = lines[:index]
        break
    return _demote_headings(_trim_blank_lines(lines))


def _pid_sort_key(pid):
    """P 编号按数字升序；无法解析的排最后，靠稳定排序保留原相对次序。"""
    match = PID_SORT_RE.match(pid)
    if match is None:
        return (1, 0)
    return (0, int(match.group(1)))


def _unit_pids(arrest, unit, pages_by_pid):
    """该单位**有对象页**的对象 P 编号，按数字升序（第三段与第四段共用）。"""
    return sorted(
        (
            pid
            for pid, entry in arrest.by_pid.items()
            if entry.get("unit") == unit and pid in pages_by_pid
        ),
        key=_pid_sort_key,
    )


def _object_label(pid, entry):
    return "%s %s" % (pid, _cell(entry.get("抓捕对象")))


def _risk_summary(arrest, pids):
    """这些对象 ``risk`` 非空值按 P 编号顺序去重；全空写 ``—``。"""
    risks = []
    seen = set()
    for pid in pids:
        risk = _cell(arrest.by_pid[pid].get("risk")).strip()
        if risk and risk not in seen:
            seen.add(risk)
            risks.append(risk)
    return "、".join(risks) if risks else "—"


def render_main_doc(
    case_name, arrest, pages_by_pid, date, plan_rows=(), org_rows=(), people=()
):
    """主档 Markdown 全文：六段 + 单位章节内嵌对象页正文 + 单一页脚。

    ``pages_by_pid`` 是 ``{pid: 对象页全文}``；只有同时出现在 ``arrest.by_pid``
    且有页面的 pid 才算「本单位对象」。单位顺序 = ``arrest.units``（清单首现
    顺序），对象顺序 = P 编号升序。

    ``plan_rows`` / ``org_rows`` / ``people`` 分别供第二段行动概览、第三段
    组织架构与对象分布使用；缺省时第二段回退到《抓捕方案》指向、第三段显示
    「（无）」（直接调用本函数的已有用例不强制读盘）。纯函数，不读写文件。
    """
    case_name = (case_name or "").strip()
    shown_name = case_name or "—"
    lines = []
    title = ("# %s人员研判报告" % case_name) if case_name else "# 人员研判报告"
    lines.append(title)
    lines.append("")
    lines.append(
        "> 案名：%s ｜ 生成时间：%s ｜ 密级：秘密★ ｜ 版本：第 1 版"
        % (shown_name, date)
    )
    lines.append("")

    # 一、封面与使用说明
    lines.extend(["## 一、封面与使用说明", ""])
    lines.extend(
        [
            "- 案名：%s" % shown_name,
            "- 密级：秘密★",
            "- 版本：第 1 版（生成时间：%s）" % date,
            "- 发放范围：各抓捕单位（签收留档）",
            "- 保密纪律：按涉密文件管理，不得外传、不得拍照截屏。",
            "",
        ]
    )

    # 二、行动概览：原样落《抓捕方案》行动要素表（FR-015）。
    lines.extend(["## 二、行动概览", ""])
    if plan_rows:
        lines.extend(_markdown_table(PLAN_HEADER, plan_rows))
    else:
        lines.append("（详见《抓捕方案》行动要素表。）")
    lines.append("")

    # 三、组织架构与对象总览：O 台账层级表 + P 对象分布 + 单位任务对照表。
    lines.extend(["## 三、组织架构与对象总览", ""])
    lines.extend(["**组织架构**", ""])
    if org_rows:
        lines.extend(_markdown_table(ORG_HEADER, org_rows))
    else:
        lines.append("（无）")
    lines.append("")
    lines.extend(["**对象分布**", ""])
    if people:
        lines.append(
            "对象分布：%s（共 %d 人）。"
            % (
                "、".join(
                    "%s %s（%s，%s）"
                    % (
                        person.pid,
                        person.name,
                        (person.role or "").strip() or "待核实",
                        (person.status or "").strip() or "待核实",
                    )
                    for person in people
                ),
                len(people),
            )
        )
    else:
        lines.append("（无）")
    lines.append("")
    lines.extend(["**单位任务对照表**", ""])
    lines.extend(["| 单位 | 负责对象 | 人数 | 重点提示 |", "|---|---|---|---|"])
    unit_pids = {}
    for unit in arrest.units:
        pids = _unit_pids(arrest, unit, pages_by_pid)
        unit_pids[unit] = pids
        labels = "、".join(_object_label(pid, arrest.by_pid[pid]) for pid in pids)
        lines.append(
            "| %s | %s | %d | %s |"
            % (unit, labels, len(pids), _risk_summary(arrest, pids))
        )
    lines.append("")

    # 四、分单位章节（每单位 ###，内嵌本单位对象页正文）
    lines.extend(["## 四、分单位章节", ""])
    for position, unit in enumerate(arrest.units):
        if position:
            lines.append("")
        pids = unit_pids[unit]
        labels = "、".join(
            _object_label(pid, arrest.by_pid[pid]) for pid in pids
        )
        lines.extend(
            [
                "### %s" % unit,
                "",
                "本单位任务：负责对象 %s（共 %d 人）。" % (labels, len(pids)),
                "本单位对象：%s" % labels,
            ]
        )
        for pid in pids:
            lines.append("")
            lines.extend(_page_body_lines(pages_by_pid[pid]))
    lines.append("")

    # 五、共性与风险
    lines.extend(["## 五、共性与风险", ""])
    lines.extend(["| P编号 | 姓名 | 单位 | 风险 |", "|---|---|---|---|"])
    risk_pids = sorted(
        (
            pid
            for pid, entry in arrest.by_pid.items()
            if _cell(entry.get("risk")).strip()
        ),
        key=_pid_sort_key,
    )
    if risk_pids:
        for pid in risk_pids:
            entry = arrest.by_pid[pid]
            lines.append(
                "| %s | %s | %s | %s |"
                % (
                    pid,
                    _cell(entry.get("抓捕对象")),
                    _cell(entry.get("unit")),
                    _cell(entry.get("risk")).strip(),
                )
            )
    else:
        lines.append("（无）")
    lines.append("")

    # 六、附件索引：扫描一～五已产出的全部文本（含内嵌正文），E 证据与 M
    # 照片/证件分开索引（FR-015 / data-model §4）。
    produced = "\n".join(lines)
    evidence_refs = []
    material_refs = []
    seen_e, seen_m = set(), set()
    for match in REFERENCE_RE.finditer(produced):
        reference = match.group(0)
        if reference.startswith("E"):
            if reference not in seen_e:
                seen_e.add(reference)
                evidence_refs.append(reference)
        elif reference.startswith("M"):
            if reference not in seen_m:
                seen_m.add(reference)
                material_refs.append(reference)
    lines.extend(["## 六、附件索引", ""])
    lines.extend(["**证据（E 编号）**", ""])
    if evidence_refs:
        lines.extend("- %s" % reference for reference in evidence_refs)
    else:
        lines.append("（无）")
    lines.append("")
    lines.extend(["**照片/证件（M 编号）**", ""])
    if material_refs:
        lines.extend("- %s" % reference for reference in material_refs)
    else:
        lines.append("（无）")
    lines.append("")

    # 页脚：主档自身只出现这一处（contract §2.3）。
    lines.extend(_footer_lines(date))
    return "\n".join(lines) + "\n"


def render_object_page(person, archive, gaps, date):
    """对象页 Markdown 全文：四大块 + 待核实清单 + 页脚（纯函数，不读写文件）。

    ``archive is None`` 时所有档案内容按「待核实」渲染，仍输出完整四块。
    ``date`` 是 ``YYYY-MM-DD`` 字符串，原样写进页脚（T011 负责校验）。
    """

    def field(name, default):
        return default if archive is None else getattr(archive, name)

    identity = field("identity", [])
    family = field("family", [])
    accomplices = field("accomplices", [])
    facts_summary = field("facts_summary", "")
    evidence = field("evidence", [])
    evidence_gaps = field("evidence_gaps", "")
    trajectory = field("trajectory", [])
    contact = field("contact", [])
    arrest_points = field("arrest_points", [])
    search_focus = field("search_focus", [])
    clue_checks = field("clue_checks", [])
    supplement_dirs = field("supplement_dirs", [])
    pending_rows = field("pending_rows", [])
    suggestions = field("ai_suggestions", [])

    lines = ["# %s %s 研判对象页" % (person.pid, person.name), ""]

    # 一、人员信息（Ruling A：沿用档案的 ### 小节与表头）
    lines.extend(["## " + SECTION_TITLES[0], ""])
    for heading, header, rows, content_pending in (
        (HEADING_IDENTITY, HEADER_IDENTITY, identity, True),
        (HEADING_FAMILY, HEADER_FAMILY, family, False),
        (HEADING_ACCOMPLICES, HEADER_ACCOMPLICES, accomplices, False),
    ):
        lines.extend([heading, ""])
        lines.extend(_table_or_pending(header, rows, content_pending))
        lines.append("")

    # 二、涉案信息（Ruling D）
    lines.extend(["## " + SECTION_TITLES[1], ""])
    role = person.role.strip()
    lines.append("- 角色与层级：%s" % (role or "待核实"))
    charges = [item for item in suggestions if item.get("topic") == AI_TOPIC_CHARGE]
    if charges:
        for item in charges:
            lines.append("- %s：%s" % (AI_TOPIC_CHARGE, _suggestion_text(item)))
    else:
        lines.append("- %s：待核实" % AI_TOPIC_CHARGE)
    lines.append("")
    lines.extend(["**" + _section_label(HEADING_FACTS) + "**", ""])
    lines.extend(_body_or_pending(facts_summary))
    lines.append("")
    lines.extend(["**" + _section_label(HEADING_EVIDENCE) + "**", ""])
    lines.extend(_table_or_pending(HEADER_EVIDENCE, evidence))
    lines.append("")
    lines.extend(["**" + _section_label(HEADING_EVIDENCE_GAPS) + "**", ""])
    lines.extend(_body_or_pending(evidence_gaps))
    lines.append("")

    # 三、支撑抓捕（Ruling B：粗体标签）
    lines.extend(["## " + SECTION_TITLES[2], ""])
    for heading, header, rows, content_pending in (
        (HEADING_TRAJECTORY, HEADER_PROJECT, trajectory, True),
        (HEADING_CONTACT, HEADER_CONTACT, contact, True),
        (HEADING_ARREST, HEADER_PROJECT, arrest_points, True),
    ):
        lines.extend(["**" + _section_label(heading) + "**", ""])
        lines.extend(_table_or_pending(header, rows, content_pending))
        lines.append("")

    # 四、支撑审讯（Ruling E：讯问要点夹在搜查扣押重点与线索之间）
    lines.extend(["## " + SECTION_TITLES[3], ""])
    lines.extend(["**" + _section_label(HEADING_SEARCH) + "**", ""])
    lines.extend(
        _table_or_pending(HEADER_SEARCH, search_focus, pending_columns=("重点",))
    )
    lines.append("")
    lines.extend(["**" + AI_TOPIC_INTERROGATION + "**", ""])
    interrogations = [
        item for item in suggestions if item.get("topic") == AI_TOPIC_INTERROGATION
    ][:5]
    if interrogations:
        for item in interrogations:
            lines.append("- " + _suggestion_text(item))
    else:
        lines.append("- 待核实")
    lines.append("")
    lines.extend(["**" + _section_label(HEADING_CLUES) + "**", ""])
    lines.extend(
        _table_or_pending(HEADER_CLUES, clue_checks, pending_columns=("一句话",))
    )
    lines.append("")
    lines.extend(["**" + _section_label(HEADING_SUPPLEMENT) + "**", ""])
    lines.extend(
        _table_or_pending(HEADER_SUPPLEMENT, supplement_dirs, pending_columns=("依据",))
    )
    lines.append("")

    # 待核实清单（Ruling F）
    lines.extend([PENDING_HEADING, ""])
    lines.extend(_pending_lines(gaps, pending_rows))
    lines.append("")

    # 页脚（contract §2.2 / Ruling G）
    lines.extend(_footer_lines(date))
    return "\n".join(lines) + "\n"
