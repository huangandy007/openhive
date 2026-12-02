"""生成指挥员一页协同台账与展示区案件索引（017-case-staff / FR-084 / US6-7）。

契约见 ``docs/superpowers/specs/017-case-staff/contracts/case-staff-commands.md`` §4、
``docs/superpowers/specs/018-case-staff-three-zones/contracts/index-render.md`` §1–§7，
数据模型见 ``docs/superpowers/specs/017-case-staff/data-model.md`` §3.12 / §6.3 / §7：
一次运行整份重生两份**派生视图**：``专案协同/00-协同台账.md``（固定六段，顺序固定）
与 ``01-展示区/案件索引.md``（五区块，版式固定）。看板六段：

1. 新增线索 —— 线索台账中状态为「待核查」的条目（尚未进入核查；规范未定义日期窗口，
   故不引入「最近 N 天」之类的自创口径）；
2. 待办与逾期任务 —— 任务台账中 `待办` / `进行中` 的条目，逾期标记直接复用
   ``validate_case.check_overdue`` 的判据（期限早于基准日；`当日` / `持续` / 空 /
   非法日期不参与）；
3. 待决策 —— 阶段看板「阻塞或风险」列非空的阶段（需要指挥员协调 / 拍板）；
4. 风险 —— 阶段看板状态为 `受阻` / `退回` 的阶段；
5. 收网准备度 —— 阶段看板「收网抓捕」行的状态；
6. 待归档与待归类积压 —— 直接复用 ``validate_case.check_backlog`` 产出的警告
   （收件箱文件 / 状态 `待归类` 的 M 行 / 原始记录缺「已整理」标记）。

只读约束（TR-006）：除协同台账、索引与看板三份派生文件外不写任何文件；读取失败或表格
解析失败退出码 2，**不写半份**（先在内存拼好三份整份，再依次原子替换；任一渲染失败则
三份都不写）。第 4 步三次原子写之间进程被强杀仍可能只落前两份，属已知边界（§3.3）。

只依赖 Python 3 标准库，不联网，不写项目根以外。
"""

import argparse
import datetime
import html
import json
import os
import re
import subprocess
import sys

# ``python -I``（隔离模式）不把脚本目录放进 sys.path；直接执行脚本时靠这一行
# 才能导入同目录的 ``lib/`` 与 ``validate_case``。以 ``scripts.digest`` 导入时首行即可命中。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts.lib import blocks, constants, fsops, tables
    from scripts import validate_case
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    from lib import blocks, constants, fsops, tables
    import validate_case

DASHBOARD = "专案协同/00-协同台账.md"
INDEX = "01-展示区/案件索引.md"
BOARD = "01-展示区/看板.html"

# 台账路径 / 表头以校验器为唯一出处，避免同一前提两处各写一份（#002-06）。
CASE_INFO = validate_case.CASE_INFO
M_LEDGER = validate_case.M_LEDGER
M_HEADER = validate_case.M_HEADER
E_LEDGER = validate_case.E_LEDGER
E_HEADER = validate_case.E_HEADER
A_LEDGER = validate_case.A_LEDGER
A_HEADER = validate_case.A_HEADER
L_LEDGER = validate_case.L_LEDGER
L_HEADER = validate_case.L_HEADER
V_LEDGER = validate_case.V_LEDGER
V_HEADER = validate_case.V_HEADER
T_LEDGER = validate_case.T_LEDGER
T_HEADER = validate_case.T_HEADER
P_LEDGER = validate_case.P_LEDGER
P_HEADER = validate_case.P_HEADER
D_LEDGER = validate_case.D_LEDGER
D_HEADER = validate_case.D_HEADER
Z_LEDGER = validate_case.Z_LEDGER
Z_HEADER = validate_case.Z_HEADER
STAGE_HEADER = validate_case.STAGE_HEADER

# 从 data-model §9 的单一字面量表派生，不另写一份状态清单。
NEW_CLUE_STATUSES = tuple(status for status in constants.L_STATUSES if status in ("待核查",))
BLOCKED_STAGE_STATUSES = tuple(
    status for status in constants.STAGE_STATUSES if status in ("受阻", "退回")
)
SEND_OFF_STAGE = "收网抓捕"

ID_RE = re.compile(r"^([A-Za-z]+)(\d+)$")


def _natural_key(value):
    """编号按前缀 + 数值排序，保证输出稳定（L2 与 L010 不会颠倒）。"""
    match = ID_RE.match(value or "")
    if match is None:
        return (value or "", 0)
    return (match.group(1), int(match.group(2)))


def _cell(value):
    """表格单元格：去掉换行、转义 ``|``，避免破坏表格结构。"""
    text = "" if value is None else str(value)
    return text.replace("\r", " ").replace("\n", " ").replace("|", "\\|").strip()


def _table(header, rows):
    lines = [
        "| " + " | ".join(header) + " |",
        "|" + "|".join(["---"] * len(header)) + "|",
    ]
    for row in rows:
        lines.append("| " + " | ".join(_cell(value) for value in row) + " |")
    return lines


def _section(title, body):
    lines = ["## " + title, ""]
    lines.extend(body if body else ["无"])
    lines.append("")
    return lines


def _load_sources(vctx):
    """读取 9 张台账（M/E/A/L/V/T/P/D/Z）与阶段看板；返回 ``(ledgers, stages)``，错误记进 ``vctx``。"""
    ledgers = {}
    for prefix, rel, header in (
        ("M", M_LEDGER, M_HEADER),
        ("E", E_LEDGER, E_HEADER),
        ("A", A_LEDGER, A_HEADER),
        ("L", L_LEDGER, L_HEADER),
        ("V", V_LEDGER, V_HEADER),
        ("T", T_LEDGER, T_HEADER),
        ("P", P_LEDGER, P_HEADER),
        ("D", D_LEDGER, D_HEADER),
        ("Z", Z_LEDGER, Z_HEADER),
    ):
        ledger = validate_case.load_ledger(vctx, rel, header)
        if ledger is not None:
            ledgers[prefix] = ledger
        elif not vctx.ws.isfile(rel):
            vctx.add(rel, 0, "FILE_MISSING", "缺少看板数据源：%s" % rel)

    stages = validate_case.load_ledger(vctx, CASE_INFO, STAGE_HEADER)
    if stages is None and not vctx.ws.isfile(CASE_INFO):
        vctx.add(CASE_INFO, 0, "FILE_MISSING", "缺少看板数据源：%s" % CASE_INFO)
    return ledgers, stages


def _entry_id(entry, column):
    return entry.row.get(column, "").strip()


def _case_name(vctx):
    """``案件信息.md`` 基本信息表的「案件名称」；缺失/空回落到「未命名案件」并 warning。"""
    text = vctx.ws.read(CASE_INFO)
    if text is not None:
        for line in text.splitlines():
            cells = tables.split_cells(line)
            if cells is not None and len(cells) >= 2 and cells[0] == CASE_NAME_LABEL:
                name = cells[1].strip()
                if name:
                    return name
                break
    vctx.add_warning(
        CASE_INFO,
        0,
        "CASE_NAME_MISSING",
        "案件信息.md 基本信息缺少「案件名称」，索引标题用「%s」" % CASE_NAME_FALLBACK,
    )
    return CASE_NAME_FALLBACK


# --- 展示区索引统计（018 / T008） -------------------------------------------
# 口径见 ``contracts/index-render.md`` §4/§5/§6 与 ``data-model.md`` §4.2–§4.4。
# 这里只产出结构化数据，版式留给 ``_render_index``（T009）。

WORKSPACE_ROOT = "00-工作区"
DAILY_DYNAMIC_DIR = "专案协同/01-每日动态"
TOPIC_DIRS = ("研判/01-专题研判", "研判/02-综合研判")
REASON_TAGS = ("证据", "画像", "关系")
UNLABELED_REASON = "未标注"
RECENT_LIMIT = 10
# D 表没有「类型」列，分类只认「路径」的二级目录（契约 §4）。
DOCUMENT_PURPOSES = ("报捕", "起诉", "内部审批")
# data-model §4.3 是硬不变量：空状态与畸形路径也必须进桶，不能静默丢弃。
UNFILLED_STATUS = "未填写"
UNCLASSIFIED_DOCUMENT = "未分类"

# 索引数量单位（契约 §3 版式）；工作区行单独写「N 个文件夹」。
INDEX_ROW_UNITS = {
    "材料": "份",
    "证据": "份",
    "研判": "条",
    "线索": "条",
    "印证": "条",
    "任务": "条",
    "人员": "人",
    "文书": "份",
    "摘录": "条",
}
CASE_NAME_LABEL = "案件名称"
CASE_NAME_FALLBACK = "未命名案件"

# (行名, 台账前缀, 状态列, 受控状态, 入口路径)；顺序即展示顺序（契约 §4.2）。
INDEX_ROW_SPECS = (
    ("材料", "M", "状态", constants.M_STATUSES, "材料/00-材料登记表.md"),
    ("证据", "E", "状态", constants.E_STATUSES, "证据/证据索引.md"),
    ("研判", "A", "状态", constants.A_STATUSES, "研判/00-研判索引.md"),
    ("线索", "L", "状态", constants.L_STATUSES, "专案协同/04-线索流转/00-线索台账.md"),
    ("印证", "V", "结果", constants.V_RESULTS, "专案协同/05-印证核实/00-印证台账.md"),
    ("任务", "T", "状态", constants.T_STATUSES, "专案协同/03-任务盯办/00-任务台账.md"),
    ("人员", "P", "状态", constants.P_STATUSES, "专案协同/06-人员与组织/00-人员台账.md"),
    ("摘录", "Z", "状态", constants.Z_STATUSES, "摘录/00-材料摘录台账.md"),
)

# 最近变动的六个来源（契约 §6）；T/P 无日期列，不参与。
# (台账前缀, 日期列, 回退日期列, 名称列, 状态列)
RECENT_SPECS = (
    ("M", "上传时间", None, "原文件名", "状态"),
    ("E", "确认时间", "提取时间", "证据名称", "状态"),
    ("A", "日期", None, "主题/问题", "状态"),
    ("L", "发现日期", None, "线索内容", "状态"),
    ("V", "日期", None, "核实内容", "结果"),
    ("D", "复核时间", None, "文档", "状态"),
)

_TAG_RE = re.compile(r"^\[([^\]]+)\]\s*")
_LEADING_DATE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})")
_TOPIC_FOLDER_RE = re.compile(r"^(A\d+)-")
_RELATED_ID_RE = re.compile(r"[EL]\d+")


def _cell_date(value):
    """只取单元格开头的 ``YYYY-MM-DD``（容忍后面跟着时间），非法日期返回 None。"""
    match = _LEADING_DATE_RE.match((value or "").strip())
    if match is None:
        return None
    return validate_case._parse_date(match.group(1))


def _split_topic(theme):
    """把「主题/问题」拆成 ``(显示主题, 目的标签)``；标签只从前缀解析（§4.4）。"""
    text = (theme or "").strip()
    match = _TAG_RE.match(text)
    if match is None:
        return text, UNLABELED_REASON
    label = match.group(1).strip()
    display = text[match.end():].strip() or text
    return display, (label if label in REASON_TAGS else UNLABELED_REASON)


def _histogram(ledger, column, statuses):
    """状态直方图；受控状态先按展示顺序置零，空值记「未填写」，未知非空值如实计数。"""
    counts = {status: 0 for status in statuses}
    if ledger is None:
        return counts
    for entry in ledger.entries:
        value = entry.row.get(column, "").strip() or UNFILLED_STATUS
        counts[value] = counts.get(value, 0) + 1
    return counts


def _document_purpose(value):
    """``文书/报捕/x.md`` → ``报捕``；不是「文书/<二级目录>/…」则返回空串。"""
    parts = (value or "").strip().replace("\\", "/").split("/")
    if len(parts) >= 2 and parts[0] == "文书" and parts[1]:
        return parts[1]
    return ""


def _document_histogram(ledger):
    counts = {purpose: 0 for purpose in DOCUMENT_PURPOSES}
    if ledger is None:
        return counts
    for entry in ledger.entries:
        purpose = _document_purpose(entry.row.get("路径", "")) or UNCLASSIFIED_DOCUMENT
        counts[purpose] = counts.get(purpose, 0) + 1
    return counts


def _index_rows(ledgers, workspace_dirs, unclosed):
    """十行统计：九行 ``{总, 构成, 入口}``，工作区行 ``{文件夹数, 构成, 入口}``。"""
    unclosed_names = set(unclosed)
    rows = {}
    for label, prefix, column, statuses, entry_path in INDEX_ROW_SPECS:
        ledger = ledgers.get(prefix)
        rows[label] = {
            "总": len(ledger.entries) if ledger is not None else 0,
            "构成": _histogram(ledger, column, statuses),
            "入口": entry_path,
        }
    document_ledger = ledgers.get("D")
    rows["文书"] = {
        "总": len(document_ledger.entries) if document_ledger is not None else 0,
        "构成": _document_histogram(document_ledger),
        "入口": "文书/00-文书登记表.md",
    }
    rows["工作区"] = {
        "文件夹数": len(workspace_dirs),
        "构成": {
            name: ("待归档" if name in unclosed_names else "")
            for name in workspace_dirs
        },
        "入口": "00-工作区/",
    }
    return rows


def _topic_folders(root):
    """``A编号 → 同名文件夹绝对路径``；两个专题目录都找，先命中者为准。"""
    folders = {}
    for base in TOPIC_DIRS:
        directory = os.path.join(root, *base.split("/"))
        if not os.path.isdir(directory):
            continue
        try:
            names = sorted(os.listdir(directory))
        except OSError:
            continue
        for name in names:
            path = os.path.join(directory, name)
            if not os.path.isdir(path):
                continue
            match = _TOPIC_FOLDER_RE.match(name)
            if match is not None and match.group(1) not in folders:
                folders[match.group(1)] = path
    return folders


def _folder_stats(path):
    """递归数文件（含 ``图表/``），并取最新 mtime 日期；空文件夹返回 ``(0, None)``。"""
    count = 0
    latest = None
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames[:] = sorted(dirnames)
        for name in sorted(filenames):
            count += 1
            try:
                mtime = os.path.getmtime(os.path.join(dirpath, name))
            except OSError:
                continue
            stamp = datetime.date.fromtimestamp(mtime)
            if latest is None or stamp > latest:
                latest = stamp
    return count, latest


def _topics(ledger, root):
    """专题主线：目的取「主题/问题」前缀，产物数与最近来自同名文件夹（§5）。"""
    if ledger is None:
        return []
    folders = _topic_folders(root)
    rows = []
    for entry in ledger.entries:
        aid = _entry_id(entry, A_HEADER[0])
        if not aid:
            continue
        display, purpose = _split_topic(entry.row.get("主题/问题", ""))
        folder = folders.get(aid)
        if folder is None:
            product_count, latest = 0, None
        else:
            product_count, latest = _folder_stats(folder)
        if latest is not None:
            latest_text = latest.isoformat()
        else:
            parsed = _cell_date(entry.row.get("日期", ""))
            latest_text = parsed.isoformat() if parsed is not None else ""
        rows.append(
            {
                "编号": aid,
                "专题": ("%s %s" % (aid, display)).strip(),
                "目的": purpose,
                "状态": entry.row.get("状态", "").strip(),
                "产物": product_count,
                "最近": latest_text,
            }
        )
    rows.sort(key=lambda row: _natural_key(row["编号"]))
    return rows


def _recent(ledgers):
    """最近变动：六源日期倒序、同日按编号倒序，最多 10 条（§6）。"""
    items = []
    for prefix, date_column, fallback, name_column, status_column in RECENT_SPECS:
        ledger = ledgers.get(prefix)
        if ledger is None:
            continue
        id_column = ledger.header[0]
        for entry in ledger.entries:
            identifier = _entry_id(entry, id_column)
            if not identifier:
                continue
            raw_date = entry.row.get(date_column, "").strip()
            if not raw_date and fallback:
                raw_date = entry.row.get(fallback, "").strip()
            parsed = _cell_date(raw_date)
            if parsed is None:
                continue
            name = entry.row.get(name_column, "").strip()
            if prefix == "A":
                name, _purpose = _split_topic(name)
            items.append(
                (
                    parsed,
                    _natural_key(identifier),
                    {
                        "日期": parsed.isoformat(),
                        "编号": identifier,
                        "名称": name,
                        "状态": entry.row.get(status_column, "").strip(),
                    },
                )
            )
    items.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in items[:RECENT_LIMIT]]


# 身份优先级：涉案/嫌疑人最前，其次关系人、证人、被害人，其他非空身份再次，空身份最后。
_PEOPLE_IDENTITY_RANKS = (
    (("涉案", "嫌疑", "作案"), 0),
    (("关系人",), 1),
    (("证人",), 2),
    (("被害人",), 3),
)


def _people_identity_rank(identity):
    text = identity.strip()
    if not text:
        return 5
    for keywords, rank in _PEOPLE_IDENTITY_RANKS:
        if any(keyword in text for keyword in keywords):
            return rank
    return 4


def _people(ledger):
    """人员速览：关联 E/L 去重计数 + 身份/角色；按身份优先级、关联度降序排序（§4.2）。"""
    if ledger is None:
        return []
    rows = []
    for entry in ledger.entries:
        pid = _entry_id(entry, P_HEADER[0])
        if not pid:
            continue
        related = set(_RELATED_ID_RE.findall(entry.row.get("关联L/E", "").upper()))
        name = entry.row.get("姓名", "").strip()
        related_e = sum(1 for ident in related if ident.startswith("E"))
        related_l = sum(1 for ident in related if ident.startswith("L"))
        rows.append(
            {
                "编号": pid,
                "人": ("%s %s" % (pid, name)).strip(),
                "身份": entry.row.get("身份", "").strip(),
                "角色": entry.row.get("角色/层级", "").strip(),
                "状态": entry.row.get("状态", "").strip(),
                "关联E": related_e,
                "关联L": related_l,
                "关联度": related_e + related_l,
            }
        )
    rows.sort(
        key=lambda row: (
            _people_identity_rank(row["身份"]),
            -row["关联度"],
            row["角色"] == "",
            row["角色"],
            _natural_key(row["编号"]),
        )
    )
    return rows


def _people_row(person):
    """人员速览一行：索引与看板共用同一列序（#002-06）。"""
    return (
        person["人"],
        person["身份"],
        person["角色"],
        person["状态"],
        str(person["关联E"]),
        str(person["关联L"]),
    )


def _workspace_dirs(root):
    """``00-工作区/`` 顶层目录名，排序；只数一层，不递归文件。"""
    directory = os.path.join(root, *WORKSPACE_ROOT.split("/"))
    if not os.path.isdir(directory):
        return []
    try:
        names = sorted(os.listdir(directory))
    except OSError:
        return []
    return [
        name
        for name in names
        if os.path.isdir(os.path.join(directory, name))
    ]


def _closed_sessions(root):
    """扫每日动态里全部 ``## 收口`` 块的「会话文件夹」行，返回已收口集合（§5.1）。"""
    daily_dir = os.path.join(root, *DAILY_DYNAMIC_DIR.split("/"))
    if not os.path.isdir(daily_dir):
        return set()
    try:
        names = sorted(os.listdir(daily_dir))
    except OSError:
        return set()
    closed = set()
    for name in names:
        if not name.endswith("-每日动态.md"):
            continue
        path = os.path.join(daily_dir, name)
        if not os.path.isfile(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read()
        except (OSError, UnicodeError):
            continue
        # M5：块标题与「会话文件夹」行都与 closeout 共用同一实现（`blocks`，`#002-06`）。
        closed |= blocks.closeout_sessions(text)
    return closed


def _collect(ledgers, stages, vctx):
    """按六段口径汇总数据；逾期与积压复用校验器的判据。"""
    clue_ledger = ledgers.get("L")
    task_ledger = ledgers.get("T")

    new_clues = []
    if clue_ledger is not None:
        new_clues = [
            entry
            for entry in clue_ledger.entries
            if _entry_id(entry, L_HEADER[0])
            and entry.row.get("状态", "").strip() in NEW_CLUE_STATUSES
        ]
    new_clues.sort(key=lambda entry: _natural_key(_entry_id(entry, L_HEADER[0])))

    open_tasks = []
    if task_ledger is not None:
        open_tasks = [
            entry
            for entry in task_ledger.entries
            if _entry_id(entry, T_HEADER[0])
            and entry.row.get("状态", "").strip() in constants.T_OPEN_STATUSES
        ]
    open_tasks.sort(key=lambda entry: _natural_key(_entry_id(entry, T_HEADER[0])))

    # 逾期 / 积压：直接跑校验器的检查函数，判据只有一份（#002-06）。
    data = validate_case.Data()
    data.ledgers.update(ledgers)
    validate_case.check_overdue(vctx, data)
    validate_case.check_backlog(vctx, data)

    overdue_lines = set()
    backlog_items = []
    for warning in vctx.warnings:
        if warning["code"] == "T_OVERDUE" and warning["file"] == T_LEDGER:
            overdue_lines.add(warning["line"])
        elif warning["code"] == "M_PENDING":
            backlog_items.append(warning)
    backlog_items.sort(
        key=lambda item: (item["file"], item["line"], item["message"])
    )

    decisions = []
    risks = []
    send_off = None
    if stages is not None:
        for entry in stages.entries:
            stage = entry.row.get("阶段", "").strip()
            if not stage:
                continue
            status = entry.row.get("状态", "").strip()
            risk = entry.row.get("阻塞或风险", "").strip()
            if stage == SEND_OFF_STAGE:
                send_off = status
            if risk:
                decisions.append(
                    (
                        stage,
                        status,
                        risk,
                        entry.row.get("负责人", ""),
                        entry.row.get("下一步", ""),
                    )
                )
            if status in BLOCKED_STAGE_STATUSES:
                risks.append(
                    (
                        stage,
                        status,
                        entry.row.get("下一步", ""),
                        entry.row.get("负责人", ""),
                    )
                )
    if send_off is None and stages is not None:
        vctx.add(CASE_INFO, 0, "STAGE_MISSING", "阶段看板缺少「%s」行" % SEND_OFF_STAGE)

    workspace_dirs = _workspace_dirs(vctx.ws.root)
    closed_sessions = _closed_sessions(vctx.ws.root)
    unclosed = [name for name in workspace_dirs if name not in closed_sessions]

    return {
        "new_clues": new_clues,
        "open_tasks": open_tasks,
        "overdue_lines": overdue_lines,
        "backlog_items": backlog_items,
        "decisions": decisions,
        "risks": risks,
        "send_off": send_off,
        "index_rows": _index_rows(ledgers, workspace_dirs, unclosed),
        "topics": _topics(ledgers.get("A"), vctx.ws.root),
        "recent": _recent(ledgers),
        "people": _people(ledgers.get("P")),
        "workspace_dirs": workspace_dirs,
        "unclosed": unclosed,
        "has_closeout_records": bool(closed_sessions),
        "case_name": _case_name(vctx),
    }


def _render(date_text, collected):
    lines = [
        "# 协同台账",
        "",
        "> 指挥员视图，由 `scripts/digest.py` 生成，整文件重生，请勿手改。",
        "> 基准日：%s" % date_text,
        "",
    ]
    lines.extend(
        _section(
            "新增线索",
            _table(
                ("L编号", "发现日期", "线索内容", "来源", "下一步"),
                [
                    (
                        _entry_id(entry, L_HEADER[0]),
                        entry.row.get("发现日期", ""),
                        entry.row.get("线索内容", ""),
                        entry.row.get("来源", ""),
                        entry.row.get("下一步", ""),
                    )
                    for entry in collected["new_clues"]
                ],
            )
            if collected["new_clues"]
            else [],
        )
    )
    lines.extend(
        _section(
            "待办与逾期任务",
            _table(
                ("T编号", "任务", "责任人", "期限", "状态", "逾期"),
                [
                    (
                        _entry_id(entry, T_HEADER[0]),
                        entry.row.get("任务", ""),
                        entry.row.get("责任人", ""),
                        entry.row.get("期限", ""),
                        entry.row.get("状态", ""),
                        "是" if entry.line in collected["overdue_lines"] else "否",
                    )
                    for entry in collected["open_tasks"]
                ],
            )
            if collected["open_tasks"]
            else [],
        )
    )
    lines.extend(
        _section(
            "待决策",
            _table(
                ("阶段", "状态", "阻塞或风险", "负责人", "下一步"),
                collected["decisions"],
            )
            if collected["decisions"]
            else [],
        )
    )
    lines.extend(
        _section(
            "风险",
            _table(("阶段", "状态", "下一步", "负责人"), collected["risks"])
            if collected["risks"]
            else [],
        )
    )
    send_off = collected["send_off"]
    lines.extend(
        _section(
            "收网准备度",
            ["收网抓捕阶段状态：%s" % ("" if send_off is None else send_off)],
        )
    )
    backlog = []
    for item in collected["backlog_items"]:
        location = item["file"]
        if location and item["line"]:
            location = "%s:%d" % (location, item["line"])
        backlog.append(
            "- %s" % (("%s：%s" % (location, item["message"])) if location else item["message"])
        )
    lines.extend(_section("待归档与待归类积压", backlog))
    return "\n".join(lines).rstrip("\n") + "\n"


def _quantity_text(label, row):
    if label == "工作区":
        return "%d 个文件夹" % row["文件夹数"]
    return "%d %s" % (row["总"], INDEX_ROW_UNITS[label])


def _composition_text(label, row):
    """构成按 ``constants.*_STATUSES`` 定义顺序（即直方图插入顺序）连接，0 也写。"""
    if label == "工作区":
        names = [
            "%s（待归档）" % name if flag else name
            for name, flag in row["构成"].items()
        ]
        return " / ".join(names) if names else "无"
    parts = ["%s %d" % (status, count) for status, count in row["构成"].items()]
    return " / ".join(parts) if parts else "无"


def _entry_link(path):
    """索引里的入口：文件给相对链接，目录保持纯文本（目录点不进）。"""
    if path.endswith("/"):
        return "`%s`" % path
    return "[`%s`](../%s)" % (path, path)


def _handling_summary(collected):
    """「二、要你处理」的统计行；索引与看板共用同一段（#002-06）。"""
    unclosed = collected["unclosed"]
    closing = "待收口 %d" % len(unclosed)
    if unclosed and not collected["has_closeout_records"]:
        closing += "（无收口记录）"
    return (
        "待决策 %d ｜ 逾期任务 %d ｜ 待核查线索 %d ｜ 待归档材料 %d ｜ %s"
        % (
            len(collected["decisions"]),
            len(collected["overdue_lines"]),
            len(collected["new_clues"]),
            collected["index_rows"]["材料"]["构成"].get("待归档", 0),
            closing,
        )
    )


def _render_index(date_text, collected):
    """展示区索引（契约 index-render.md §3）：五区块固定版式，整份返回。"""
    lines = [
        "# 案件索引 · %s" % collected["case_name"],
        "> 生成于 %s ｜ 数据基准 %s ｜ 由 scripts/digest.py 生成，请勿手改"
        % (date_text, date_text),
        "> 任一台账比本页新 → 说「刷新索引」，先刷新再看",
        "",
        "## 一、家里有什么",
    ]
    lines.extend(
        _table(
            ("区", "数量", "构成", "入口"),
            [
                (
                    label,
                    _quantity_text(label, row),
                    _composition_text(label, row),
                    _entry_link(row["入口"]),
                )
                for label, row in collected["index_rows"].items()
            ],
        )
    )
    lines.append("")

    lines.extend(
        [
            "## 二、要你处理",
            _handling_summary(collected),
            "→ 详情见 %s" % _entry_link(DASHBOARD),
            "",
            "## 三、专题主线",
        ]
    )
    lines.extend(
        _table(
            ("专题", "目的", "状态", "产物", "最近"),
            [
                (
                    topic["专题"],
                    topic["目的"],
                    topic["状态"],
                    str(topic["产物"]),
                    topic["最近"],
                )
                for topic in collected["topics"]
            ],
        )
    )
    lines.extend(["", "## 四、最近变动（按日期倒序，最多 10 条）"])
    if collected["recent"]:
        for item in collected["recent"]:
            head = " ".join(
                part for part in (item["日期"], item["编号"], item["名称"]) if part
            )
            lines.append("- %s（%s）" % (head, item["状态"]))
    else:
        lines.append("暂无变动")
    lines.extend(["", "## 五、人员速览"])
    lines.extend(
        _table(
            ("人", "身份", "角色/层级", "状态", "关联 E", "关联 L"),
            [_people_row(person) for person in collected["people"]],
        )
    )
    return "\n".join(lines).rstrip("\n") + "\n"


# --- 看板（019 / T013 / US5） ------------------------------------------------
# data-model §3.2：单文件 HTML 打印件，与索引五段同列同数据、无链接、无脚本、
# 无外链；动态文本一律转义；样式内联、A4。内容只取同一个 ``collected``。

BOARD_CSS = """\
@page { size: A4; margin: 12mm }
* { box-sizing: border-box }
body { margin: 0; padding: 12mm; color: #1f2328; background: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei",
  "PingFang SC", "Noto Sans CJK SC", sans-serif;
  font-size: 11pt; line-height: 1.5 }
h1 { font-size: 20pt; margin: 0 0 4pt }
h2 { font-size: 14pt; margin: 18pt 0 6pt; padding-bottom: 3pt;
  border-bottom: 1pt solid #1f2328 }
p { margin: 0 0 6pt }
.meta { color: #57606a; font-size: 10pt }
table { width: 100%; border-collapse: collapse; margin: 0 0 6pt }
th, td { border: 0.5pt solid #8c959f; padding: 3pt 4pt; text-align: left;
  vertical-align: top }
th { background: #f6f8fa; font-weight: 600 }
tr { page-break-inside: avoid }
section { page-break-inside: auto }
"""


def _board_cell(value):
    """HTML 单元格：先 HTML 转义，再中和 ``|`` 与 ``](``（看板不承载 Markdown 残形）。"""
    text = "" if value is None else str(value)
    text = text.replace("\r", " ").replace("\n", " ").strip()
    escaped = html.escape(text, quote=True)
    return escaped.replace("|", "&#124;").replace("](", "]&#40;")


def _board_table(header, rows):
    """HTML 表格：表头 + 数据行，每个单元格都过 ``_board_cell``。"""
    lines = [
        "<table>",
        "<thead><tr>%s</tr></thead>"
        % "".join("<th>%s</th>" % _board_cell(cell) for cell in header),
        "<tbody>",
    ]
    lines.extend(
        "<tr>%s</tr>" % "".join("<td>%s</td>" % _board_cell(cell) for cell in row)
        for row in rows
    )
    lines.extend(["</tbody>", "</table>"])
    return lines


def _render_board(date_text, stamp, collected):
    """US5 看板（data-model §3.2）：纯函数，返回完整 HTML 字符串。

    ``date_text`` 与 ``_render_index`` 的调用同形；页头「生成于」「数据基准」两处
    时刻**同源取** ``stamp``，与索引页头一致（契约 §3.2）。
    """
    name = _board_cell(collected["case_name"])
    stamp_text = _board_cell(stamp)
    lines = [
        "<!DOCTYPE html>",
        '<html lang="zh-CN">',
        "<head>",
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        "<title>案件索引 · %s</title>" % name,
        "<style>",
        BOARD_CSS.rstrip("\n"),
        "</style>",
        "</head>",
        "<body>",
        "<header>",
        "<h1>案件索引 · %s</h1>" % name,
        '<p class="meta">生成于 %s ｜ 数据基准 %s ｜ '
        "由 scripts/digest.py 生成，请勿手改</p>" % (stamp_text, stamp_text),
        "</header>",
        "<main>",
        "<section>",
        "<h2>一、家里有什么</h2>",
    ]
    lines.extend(
        _board_table(
            ("区", "数量", "构成", "入口"),
            [
                (label, _quantity_text(label, row), _composition_text(label, row), row["入口"])
                for label, row in collected["index_rows"].items()
            ],
        )
    )
    lines.extend(
        [
            "</section>",
            "<section>",
            "<h2>二、要你处理</h2>",
            "<p>%s</p>" % _board_cell(_handling_summary(collected)),
            "<p>→ 详情见 %s</p>" % _board_cell(DASHBOARD),
            "</section>",
            "<section>",
            "<h2>三、专题主线</h2>",
        ]
    )
    lines.extend(
        _board_table(
            ("专题", "目的", "状态", "产物", "最近"),
            [
                (
                    topic["专题"],
                    topic["目的"],
                    topic["状态"],
                    str(topic["产物"]),
                    topic["最近"],
                )
                for topic in collected["topics"]
            ],
        )
    )
    lines.extend(["</section>", "<section>", "<h2>四、最近变动</h2>"])
    if collected["recent"]:
        lines.extend(
            _board_table(
                ("日期", "编号", "名称", "状态"),
                [
                    (item["日期"], item["编号"], item["名称"], item["状态"])
                    for item in collected["recent"]
                ],
            )
        )
    else:
        lines.append("<p>暂无变动</p>")
    lines.extend(["</section>", "<section>", "<h2>五、人员速览</h2>"])
    lines.extend(
        _board_table(
            ("人", "身份", "角色/层级", "状态", "关联 E", "关联 L"),
            [_people_row(person) for person in collected["people"]],
        )
    )
    lines.extend(["</section>", "</main>", "</body>", "</html>"])
    return "\n".join(lines) + "\n"


def _index_sections(collected):
    """payload 的 ``index_sections``（契约 §2）：九个台账行 + 工作区 + 待收口。"""
    result = {}
    for label, row in collected["index_rows"].items():
        if label == "工作区":
            result[label] = {"文件夹数": row["文件夹数"]}
        else:
            result[label] = {"总": row["总"], "构成": dict(row["构成"])}
    result["待收口"] = len(collected["unclosed"])
    return result


# 原子写已下沉到 ``lib/fsops``（research R7），保留原名以免改动调用点。
_atomic_write = fsops.atomic_write


def _open_path(path):
    """用系统默认程序打开；失败抛异常，由调用方降级为警告。"""
    if os.name == "nt":
        os.startfile(path)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", path])
    else:
        subprocess.Popen(["xdg-open", path])


def _error_payload(date_text, errors):
    return {"ok": False, "path": DASHBOARD, "date": date_text, "errors": errors}


def run(args, today=None):
    """返回 ``(退出码, payload)``；成功时已原子写好协同台账、案件索引与看板。"""
    root = os.path.abspath(args.root)
    date_text = None
    if today is not None:
        base_date = today
        date_text = base_date.isoformat()
        if isinstance(today, datetime.datetime):
            stamp = today.strftime("%Y-%m-%d %H:%M")
        else:
            stamp = today.isoformat() + " 00:00"
    else:
        # 页头时刻取运行时刻；``--date`` 只改统计基准日，不改页头（否则生成即过期）。
        stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
        raw_date = getattr(args, "date", None)
        if raw_date is None:
            base_date = datetime.date.today()
            date_text = base_date.isoformat()
        else:
            base_date = validate_case._parse_date(raw_date)
            date_text = raw_date
            if base_date is None:
                return 2, _error_payload(
                    date_text,
                    [
                        {
                            "file": "",
                            "line": 0,
                            "code": "DATE_INVALID",
                            "message": "--date 需为 YYYY-MM-DD：%r" % raw_date,
                        }
                    ],
                )

    if not os.path.isdir(root):
        return 2, _error_payload(
            date_text,
            [
                {
                    "file": "",
                    "line": 0,
                    "code": "FILE_MISSING",
                    "message": "项目根不存在或不是目录：%s" % root,
                }
            ],
        )

    vctx = validate_case.Context(root, base_date)
    ledgers, stages = _load_sources(vctx)
    collected = _collect(ledgers, stages, vctx)

    if vctx.errors:
        return 2, _error_payload(date_text, validate_case._sorted(vctx.errors))

    target = os.path.join(root, *DASHBOARD.split("/"))
    index_target = os.path.join(root, *INDEX.split("/"))
    board_target = os.path.join(root, *BOARD.split("/"))
    for relative, destination in (
        (DASHBOARD, target),
        (INDEX, index_target),
        (BOARD, board_target),
    ):
        directory = relative.split("/")[0]
        if not os.path.isdir(os.path.dirname(destination)):
            return 2, _error_payload(
                date_text,
                [
                    {
                        "file": relative,
                        "line": 0,
                        "code": "FILE_MISSING",
                        "message": "缺少目录：%s" % directory,
                    }
                ],
            )
        # I1：输出路径可能是指向根外的链接；三份都核完才写（全有或全无）。
        if not fsops.realpath_within(root, destination):
            return 2, _error_payload(
                date_text,
                [
                    {
                        "file": relative,
                        "line": 0,
                        "code": "SYMLINK_OUTSIDE",
                        "message": "输出路径越界（链接解析后不在项目根内）：%s" % relative,
                    }
                ],
            )

    sections = {
        "新增线索": len(collected["new_clues"]),
        "逾期任务": len(collected["overdue_lines"]),
        "待决策": len(collected["decisions"]),
        "风险": len(collected["risks"]),
        "收网准备度": collected["send_off"],
        "积压": len(collected["backlog_items"]),
    }
    # data-model §3.3 全有或全无：三份都先在内存渲染，再依次原子写。
    content = _render(date_text, collected)
    index_content = _render_index(stamp, collected)
    board_content = _render_board(date_text, stamp, collected)
    _atomic_write(target, content)
    _atomic_write(index_target, index_content)
    _atomic_write(board_target, board_content)
    return 0, {
        "ok": True,
        "path": DASHBOARD,
        "index": INDEX,
        "board": BOARD,
        "date": date_text,
        "sections": sections,
        "index_sections": _index_sections(collected),
    }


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


def emit(payload, as_json):
    if as_json:
        _write_stream(
            sys.stdout, json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        )
        return
    if payload.get("ok"):
        sections = payload["sections"]
        _write_stream(
            sys.stdout,
            "协同台账已生成：%s（基准日 %s）\n"
            "新增线索 %d / 逾期任务 %d / 待决策 %d / 风险 %d / 收网准备度 %s / 积压 %d\n"
            "案件索引已生成：%s\n"
            % (
                payload["path"],
                payload["date"],
                sections["新增线索"],
                sections["逾期任务"],
                sections["待决策"],
                sections["风险"],
                sections["收网准备度"],
                sections["积压"],
                payload["index"],
            ),
        )
        return
    _write_stream(sys.stderr, "看板生成失败（退出码 2）\n")
    for item in payload.get("errors", []):
        _write_stream(
            sys.stderr,
            "- [%s] %s %s\n" % (item["code"], item["file"], item["message"]),
        )


def build_parser():
    parser = argparse.ArgumentParser(
        prog="digest.py", description="生成指挥员一页协同台账（整文件重生）"
    )
    parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    parser.add_argument(
        "--date", default=None, help="统计基准日 YYYY-MM-DD，默认今天"
    )
    parser.add_argument(
        "--open", action="store_true", help="生成后用系统默认程序打开（失败只警告）"
    )
    parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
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
        payload = _error_payload(
            getattr(args, "date", None) or "",
            [
                {
                    "file": "",
                    "line": 0,
                    "code": "INTERNAL_ERROR",
                    "message": "%s: %s" % (type(exc).__name__, exc),
                }
            ],
        )
        code = 2

    if code == 0 and getattr(args, "open", False):
        target = os.path.abspath(os.path.join(args.root, *DASHBOARD.split("/")))
        try:
            _open_path(target)
        except Exception as exc:  # noqa: BLE001 - 打开失败只警告
            _write_stream(sys.stderr, "警告：无法打开 %s（%s）\n" % (DASHBOARD, exc))

    emit(payload, getattr(args, "json", False))
    return code


if __name__ == "__main__":
    sys.exit(main())
