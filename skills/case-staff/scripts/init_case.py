"""在目标项目内建案件工作区（018-case-staff-three-zones / FR-001 ~ FR-007，
019-case-staff-phase2 / FR-014、FR-021）。

契约见 ``docs/superpowers/specs/018-case-staff-three-zones/contracts/init-case-cli.md`` §1，
精确清单见 ``docs/superpowers/specs/019-case-staff-phase2/data-model.md`` §1：

- 44 个目录、26 份初始化模板文件（``assets/`` 共 36 份 = 26 初始化 + 10 按需）、
  28 份 ``.gitkeep`` 与 1 份规范空 ``.conflicts.json``（合计 55 个文件）；
- 只把新建身份文件（``案件信息.md``、``01-展示区/案件索引.md``）中的 ``{{案名}}`` / ``{{案号}}``
  替换成入参，其余模板原样复制；
- 幂等：已存在文件一律保留、不覆盖，第二次运行 ``created_*`` 为空；
- 预检失败（退出码 1）与 ``--dry-run`` 都**磁盘零改动**；内部异常退出码 2；
- ``--json`` 只向 stdout 打一个 JSON 对象，日志走 stderr；路径一律项目相对、``/`` 分隔、字典序。

只依赖 Python 3 标准库，不联网，不写项目根以外。
"""

import argparse
import datetime
import json
import os
import re
import stat
import sys
import uuid

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS_DIR = os.path.join(SKILL_DIR, "assets")

# ``python -I``（隔离模式）不把脚本目录放进 sys.path；直接执行脚本时靠这一行
# 才能导入同目录的 ``lib/``（与 validate_case 同一处理）。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts.lib import constants, tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    from lib import constants, tables

# data-model §1.1 + 020-T004：44 个目录（父目录与子目录都列）。
DIRECTORIES = (
    "00-工作区",
    "01-展示区",
    "材料",
    "材料/00-待归档",
    "材料/01-接报案",
    "材料/02-调取与扣押",
    "材料/03-勘验检查辨认",
    "材料/04-技术侦查",
    "材料/05-视频侦查",
    "材料/06-话单与资金",
    "材料/06-话单与资金/资金",
    "材料/06-话单与资金/话单",
    "材料/07-讯问询问",
    "材料/08-鉴定检验",
    "材料/99-其他",
    "证据",
    "研判",
    "研判/01-专题研判",
    "研判/02-综合研判",
    "专案协同",
    "专案协同/00-原始记录",
    "专案协同/01-每日动态",
    "专案协同/02-专案会议",
    "专案协同/03-任务盯办",
    "专案协同/04-线索流转",
    "专案协同/05-印证核实",
    "专案协同/06-人员与组织",
    constants.ARCHIVE_DIR,
    "专案协同/07-抓捕筹备",
    "专案协同/07-抓捕筹备/04-对象资料",
    constants.UNIT_BOOK_DIR,
    "侦查",
    "侦查/01-落地侦查",
    "侦查/02-收网抓捕",
    "侦查/02-收网抓捕/01-到案经过",
    "侦查/02-收网抓捕/02-案后处理",
    "侦查/03-询问讯问",
    "侦查/04-沟通对接",
    "文书",
    "文书/报捕",
    "文书/起诉",
    "文书/内部审批",
    "法律适用",
    "摘录",
)

# data-model §1.2：初始化写盘的 26 份模板（目标路径，模板文件名）。
TEMPLATE_FILES = (
    ("00-工作区/README.md", "00-工作区-README.template.md"),
    ("01-展示区/案件索引.md", "案件索引.template.md"),
    ("案件信息.md", "案件信息.template.md"),
    ("AGENTS.md", "AGENTS.template.md"),
    ("变更日志.md", "变更日志.template.md"),
    ("使用说明.md", "使用说明.template.md"),
    ("材料/00-材料登记表.md", "材料登记表.template.md"),
    ("证据/证据索引.md", "证据索引.template.md"),
    ("研判/README.md", "研判-README.template.md"),
    ("研判/00-研判索引.md", "研判索引.template.md"),
    ("专案协同/README.md", "专案协同-README.template.md"),
    ("专案协同/03-任务盯办/00-任务台账.md", "任务台账.template.md"),
    ("专案协同/04-线索流转/00-线索台账.md", "线索台账.template.md"),
    ("专案协同/05-印证核实/00-印证台账.md", "印证台账.template.md"),
    ("专案协同/06-人员与组织/00-人员台账.md", "人员台账.template.md"),
    ("专案协同/06-人员与组织/01-组织架构.md", "组织架构.template.md"),
    ("专案协同/07-抓捕筹备/00-抓捕对象清单.md", "抓捕对象清单.template.md"),
    ("专案协同/07-抓捕筹备/01-抓捕方案.md", "抓捕方案.template.md"),
    ("专案协同/07-抓捕筹备/02-编组与保障.md", "编组与保障.template.md"),
    ("专案协同/07-抓捕筹备/03-资料发放清单.md", "资料发放清单.template.md"),
    ("侦查/02-收网抓捕/00-收网记录.md", "收网记录.template.md"),
    ("侦查/03-询问讯问/00-讯问计划.md", "讯问计划.template.md"),
    ("文书/00-文书登记表.md", "文书登记表.template.md"),
    ("法律适用/README.md", "法律适用-README.template.md"),
    ("法律适用/00-索引.md", "法律适用-索引.template.md"),
    # 019 data-model §1.2：摘录台账即占位，`摘录/` 不放 `.gitkeep`。
    ("摘录/00-材料摘录台账.md", "材料摘录台账.template.md"),
)

# data-model §1.3 + 020-T004：28 个初始化后为空的叶子目录（各放一个空 ``.gitkeep``）。
GITKEEP_DIRECTORIES = (
    "材料/00-待归档",
    "材料/01-接报案",
    "材料/02-调取与扣押",
    "材料/03-勘验检查辨认",
    "材料/04-技术侦查",
    "材料/05-视频侦查",
    "材料/06-话单与资金/资金",
    "材料/06-话单与资金/话单",
    "材料/07-讯问询问",
    "材料/08-鉴定检验",
    "材料/99-其他",
    "研判/01-专题研判",
    "研判/02-综合研判",
    "专案协同/00-原始记录",
    "专案协同/01-每日动态",
    "专案协同/02-专案会议",
    "专案协同/04-线索流转",
    "专案协同/05-印证核实",
    constants.ARCHIVE_DIR,
    "专案协同/07-抓捕筹备/04-对象资料",
    constants.UNIT_BOOK_DIR,
    "侦查/01-落地侦查",
    "侦查/02-收网抓捕/01-到案经过",
    "侦查/02-收网抓捕/02-案后处理",
    "侦查/04-沟通对接",
    "文书/报捕",
    "文书/起诉",
    "文书/内部审批",
)

TEMPLATE_BY_TARGET = dict(TEMPLATE_FILES)
GITKEEP_FILES = tuple(directory + "/.gitkeep" for directory in GITKEEP_DIRECTORIES)

CASE_INFO_FILE = "案件信息.md"
AGENTS_FILE = "AGENTS.md"
# FR-004：模板是占位版；落盘时只替换「身份文件」里的案名 / 案号，其余模板原样复制。
IDENTITY_TEMPLATE_FILES = (CASE_INFO_FILE, "01-展示区/案件索引.md")

# 项目基础项：这些顶层条目不视为「无关文件」；其余以 ``.`` 开头的顶层条目也算本机配置。
PROJECT_BASE_ENTRIES = (".git", ".gitignore", ".opencode", "opencode.json")

ILLEGAL_NAME_CHARS = '/\\:*?"<>|'
RESERVED_NAMES = frozenset(
    ["CON", "PRN", "AUX", "NUL"]
    + ["COM%d" % index for index in range(1, 10)]
    + ["LPT%d" % index for index in range(1, 10)]
)

PLACEHOLDER_PATTERN = re.compile(r"\{\{(案名|案号)\}\}")

_FILE_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


class InitError(Exception):
    """可预期的执行期错误（模板缺失等），由 ``main`` 转成退出码 2。"""


def _project_path(root, relative):
    return os.path.join(root, *relative.split("/"))


def _is_project_base_entry(name):
    if name in PROJECT_BASE_ENTRIES:
        return True
    return name.startswith(".")


def _is_link_like(path):
    """符号链接或 Windows junction / 其他 reparse point（fail-closed）。"""
    try:
        info = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(info.st_mode):
        return True
    attributes = getattr(info, "st_file_attributes", 0)
    return bool(attributes & _FILE_REPARSE_POINT)


def _is_within(root_real, target_real):
    try:
        common = os.path.commonpath([root_real, target_real])
    except ValueError:
        return False
    return os.path.normcase(common) == root_real


# 平台把技能以链接挂进项目：`<root>/.opencode/skill/<assetId>` → 发布目录（junction）。
# 它不是越界写入风险——init 只写 DIRECTORIES / TEMPLATE_BY_TARGET，二者都不在 `.opencode/` 下；
# 但旧逻辑把它当 SYMLINK_OUTSIDE 拒跑，AI 只能「复制成真目录」绕路，而真目录会被平台对账
# 判成手写目录、永不更新（2026-11-27 真栈实测：技能冻结在初始化那一刻）。
# 放行只认「真的是技能挂载」：目标目录里必须有 SKILL.md（fail-closed）。
PLATFORM_SKILL_DIRECTORIES = (".opencode/skill", ".opencode/skills")


def _is_platform_skill_mount(root, full):
    relative = os.path.relpath(full, root).replace(os.sep, "/")
    parts = relative.split("/")
    if len(parts) != 3 or "/".join(parts[:2]) not in PLATFORM_SKILL_DIRECTORIES:
        return False
    try:
        return os.path.isdir(full) and os.path.isfile(os.path.join(full, "SKILL.md"))
    except OSError:
        return False


def find_symlinks_outside(root):
    """递归（不跟随链接）找出解析目标落在项目根之外的链接，返回项目相对路径。"""
    root_real = os.path.normcase(os.path.realpath(root))
    found = []
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            names = sorted(os.listdir(current))
        except OSError:
            continue
        for name in names:
            full = os.path.join(current, name)
            if _is_link_like(full):
                if _is_platform_skill_mount(root, full):
                    continue
                target_real = os.path.normcase(os.path.realpath(full))
                if not _is_within(root_real, target_real):
                    found.append(os.path.relpath(full, root).replace(os.sep, "/"))
            elif os.path.isdir(full):
                stack.append(full)
    return sorted(found)


def _validate_value(value, code):
    """校验案名 / 案号：路径分隔符、win32 非法字符、控制字符、首尾空格或点、保留名。"""
    problems = []
    if any(character in ILLEGAL_NAME_CHARS for character in value):
        problems.append("含路径分隔符或 win32 非法字符")
    if any(ord(character) < 32 or ord(character) == 127 for character in value):
        problems.append("含控制字符")
    if value[:1] in (" ", ".") or value[-1:] in (" ", "."):
        problems.append("不得以空格或点开头/结尾")
    base = value.split(".", 1)[0].rstrip(" ").upper()
    if base in RESERVED_NAMES:
        problems.append("是 win32 保留名")
    if not problems:
        return []
    return ["%s: 值 %r 非法（%s）" % (code, value, "；".join(problems))]


def probe_root_writable(root):
    """实写探针：在项目根创建并删除一个 1 字节临时文件。

    Windows 上 ``os.access(root, os.W_OK)`` 只查只读属性、不查 ACL，
    因此以「能否真的落盘」为判据。任何 OSError（含删除失败）都返回 False；
    探针文件必须删除，``FileNotFoundError`` 视为已删除。
    """
    name = ".openhive-write-probe-%d-%s" % (os.getpid(), uuid.uuid4().hex)
    path = os.path.join(root, name)
    handle = None
    try:
        handle = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(handle, b"x")
        os.close(handle)
        handle = None
        try:
            os.unlink(path)
        except OSError:
            return False
    except OSError:
        return False
    finally:
        if handle is not None:
            try:
                os.close(handle)
            except OSError:
                pass
        if os.path.lexists(path):
            try:
                os.unlink(path)
            except OSError:
                pass
    return True


def precheck(root, case_name, case_no, dry_run):
    """返回 (errors, mode)；mode 为 ``fresh`` / ``workspace``。"""
    if not os.path.exists(root):
        return ["ROOT_MISSING: 项目根不存在：%s" % root], "fresh"
    if not os.path.isdir(root):
        return ["ROOT_NOT_DIR: 项目根不是目录：%s" % root], "fresh"

    errors = []
    if not os.access(root, os.W_OK):
        errors.append("ROOT_NOT_WRITABLE: 项目根不可写：%s" % root)
    try:
        entries = sorted(os.listdir(root))
    except OSError as exc:
        errors.append("ROOT_UNREADABLE: 无法读取项目根：%s（%s）" % (root, exc))
        return errors, "fresh"

    # 先取目录快照再做写探针，避免探针文件混入白名单判断。
    # dry-run 不许写盘，故跳过探针：ACL 级不可写在 dry-run 下无法发现（契约内可接受的盲区）。
    if not errors and not dry_run and not probe_root_writable(root):
        errors.append(
            "ROOT_NOT_WRITABLE: 写探针失败（无法在项目根创建或删除临时文件）：%s" % root
        )

    for relative in find_symlinks_outside(root):
        errors.append("SYMLINK_OUTSIDE: 链接指向项目根之外：%s" % relative)

    has_case_info = os.path.isfile(os.path.join(root, CASE_INFO_FILE))
    has_agents = os.path.isfile(os.path.join(root, AGENTS_FILE))
    if has_case_info and has_agents:
        mode = "workspace"
    elif has_case_info or has_agents:
        mode = "workspace"
        present = CASE_INFO_FILE if has_case_info else AGENTS_FILE
        missing = AGENTS_FILE if has_case_info else CASE_INFO_FILE
        errors.append(
            "WORKSPACE_INCOMPLETE: 只存在 %s、缺少 %s，疑似半套工作区，拒绝写入"
            % (present, missing)
        )
    else:
        mode = "fresh"
        unrelated = [name for name in entries if not _is_project_base_entry(name)]
        if unrelated:
            errors.append(
                "UNRELATED_ENTRY: 目标目录含无关条目：%s" % "、".join(unrelated)
            )

    if mode == "fresh" and not case_name:
        errors.append("CASE_NAME_MISSING: 新建案件工作区必须提供 --case-name")
    elif case_name:
        errors.extend(_validate_value(case_name, "CASE_NAME_ILLEGAL"))
    if case_no:
        errors.extend(_validate_value(case_no, "CASE_NO_ILLEGAL"))

    return errors, mode


def build_plan(root, mode="fresh"):
    """计算将创建 / 将保留的清单；返回 (created_dirs, created_files, kept_files, conflicts)。

    已有工作区（``mode="workspace"``）不自动补建缺失的 ``.conflicts.json``
    （契约 §7，由首次成功 check 创建）；已存在的仍按保留项报告。
    """
    created_directories = []
    conflicts = []
    for relative in DIRECTORIES:
        full = _project_path(root, relative)
        if os.path.isdir(full):
            continue
        if os.path.lexists(full):
            conflicts.append("PATH_CONFLICT: 目录位置已被非目录占用：%s" % relative)
            continue
        created_directories.append(relative)

    created_files = []
    kept_files = []
    conflicts_file = _conflict_store().CONFLICTS_FILENAME
    targets = tuple(TEMPLATE_BY_TARGET) + GITKEEP_FILES
    if mode != "workspace" or os.path.lexists(_project_path(root, conflicts_file)):
        targets += (conflicts_file,)
    for relative in targets:
        full = _project_path(root, relative)
        if os.path.isdir(full):
            conflicts.append("PATH_CONFLICT: 文件位置被目录占用：%s" % relative)
            continue
        if os.path.lexists(full):
            kept_files.append(relative)
            continue
        created_files.append(relative)

    return created_directories, created_files, kept_files, conflicts


def _check_templates(created_files):
    missing = []
    for relative in created_files:
        template = TEMPLATE_BY_TARGET.get(relative)
        if template is None:
            continue
        if not os.path.isfile(os.path.join(ASSETS_DIR, template)):
            missing.append(template)
    if missing:
        raise InitError("模板缺失：%s" % "、".join(sorted(set(missing))))


def _read_bytes(path):
    with open(path, "rb") as handle:
        return handle.read()


def _write_bytes(path, data):
    with open(path, "xb") as handle:
        handle.write(data)


def _iter_unfenced_lines(text):
    """逐行产出 ``(line, in_fence)``；围栏判定复用 ``tables.FENCE_RE``。

    开栏行切换状态后产出 ``True``、闭栏行切换后产出 ``False``；
    围栏内的行（含伪标题）一律为 ``True``。
    """
    in_fence = False
    for line in text.splitlines():
        if tables.FENCE_RE.match(line.strip()):
            in_fence = not in_fence
            yield line, in_fence
            continue
        yield line, in_fence


def _find_section(text, heading):
    """定位围栏外的精确二级标题 ``heading``，返回 ``(start, end)`` 下标。

    ``heading`` 按 ``line.strip()`` 逐字比较；围栏内的伪标题不算。
    章节止于下一条围栏外以 ``## `` 开头的行（``### `` 天然不匹配）或 EOF。
    找不到返回 ``None``。
    """
    start = None
    lines = text.splitlines()
    for index, (line, in_fence) in enumerate(_iter_unfenced_lines(text)):
        if in_fence:
            continue
        stripped = line.strip()
        if start is None:
            if stripped == heading:
                start = index
            continue
        if stripped.startswith("## "):
            return start, index
    if start is None:
        return None
    return start, len(lines)


def _count_unfenced_sections(text, heading):
    """数围栏外与 ``heading`` 逐字相等的二级标题出现次数（0 表示缺失）。

    与 ``_find_section`` 共用 ``_iter_unfenced_lines``，不再另写一套围栏扫描。
    """
    return sum(
        1
        for line, in_fence in _iter_unfenced_lines(text)
        if not in_fence and line.strip() == heading
    )


def _extract_section(text, heading):
    """返回含标题行的章节正文（不含下一条 ``## `` 标题），去掉尾随空行。

    找不到 ``heading`` 返回 ``None``。
    """
    found = _find_section(text, heading)
    if found is None:
        return None
    start, end = found
    lines = text.splitlines()[start:end]
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def _conflict_store():
    """惰性导入冲突存储，避开 sync_docs/validate_case 的导入环。"""
    try:
        from scripts.lib import conflict_store
    except ImportError:  # 直接以脚本方式执行时 scripts 不是包
        from lib import conflict_store
    return conflict_store


def _conflicts_bytes(root):
    store = _conflict_store()
    project = store.resolve_project(root)
    text = store.render_conflict_json(
        {"version": 1, "project": project, "records": []}
    )
    return text.encode("utf-8")


def apply_plan(root, created_directories, created_files, case_name, case_no):
    for relative in sorted(created_directories, key=lambda item: (item.count("/"), item)):
        os.makedirs(_project_path(root, relative), exist_ok=True)

    values = {"案名": case_name or "", "案号": case_no or ""}
    conflicts_file = _conflict_store().CONFLICTS_FILENAME
    for relative in sorted(created_files):
        full = _project_path(root, relative)
        parent = os.path.dirname(full)
        if parent and not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        if relative == conflicts_file:
            data = _conflicts_bytes(root)
        elif relative.endswith("/.gitkeep"):
            data = b""
        else:
            template = TEMPLATE_BY_TARGET[relative]
            data = _read_bytes(os.path.join(ASSETS_DIR, template))
            if relative in IDENTITY_TEMPLATE_FILES:
                text = data.decode("utf-8")
                text = PLACEHOLDER_PATTERN.sub(
                    lambda match: values[match.group(1)], text
                )
                data = text.encode("utf-8")
        _write_bytes(full, data)


def _payload(ok, root, dry_run, created_directories, created_files, kept_files,
             warnings, errors):
    return {
        "ok": ok,
        "root": root,
        "dry_run": dry_run,
        "created_directories": list(created_directories),
        "created_files": list(created_files),
        "kept_files": list(kept_files),
        "warnings": list(warnings),
        "errors": list(errors),
    }


def run(args):
    if getattr(args, "upgrade_rules", False):
        return run_upgrade(args)
    root = os.path.abspath(args.root)
    dry_run = bool(args.dry_run)
    case_name = args.case_name
    case_no = args.case_no

    errors, mode = precheck(root, case_name, case_no, dry_run)
    if errors:
        return 1, _payload(False, root, dry_run, [], [], [], [], errors)

    created_directories, created_files, kept_files, conflicts = build_plan(root, mode)
    if conflicts:
        return 1, _payload(False, root, dry_run, [], [], [], [], conflicts)

    _check_templates(created_files)

    if not dry_run:
        apply_plan(root, created_directories, created_files, case_name, case_no)

    return 0, _payload(
        True,
        root,
        dry_run,
        sorted(created_directories),
        sorted(created_files),
        sorted(kept_files),
        [],
        [],
    )


UPGRADE_SECTION_HEADING = "## 检索约定"
UPGRADE_TEMPLATE = "AGENTS.template.md"
CHANGELOG_FILE = "变更日志.md"
CHANGELOG_MISSING_WARNING = "CHANGELOG_MISSING: 变更日志.md 不存在，本次未留痕"
CHANGELOG_ROW = (
    "补建 AGENTS.md「检索约定」",
    "AGENTS.md",
    "AI",
    "init_case.py --upgrade-rules",
)


def _upgrade_payload(ok, root, dry_run, changed_files=(), skipped=(), warnings=(),
                     errors=(), preview=None):
    payload = {
        "ok": ok,
        "root": root,
        "dry_run": dry_run,
        "changed_files": list(changed_files),
        "skipped": list(skipped),
        "warnings": list(warnings),
        "errors": list(errors),
    }
    if preview is not None:
        payload["preview"] = preview
    return payload


class _UpgradeWriteError(Exception):
    """升级写盘失败（已尽量回滚），由 ``run_upgrade`` 转成退出码 1。"""

    def __init__(self, errors):
        super().__init__("; ".join(errors))
        self.errors = list(errors)


def _detect_newline(data):
    """返回原文首个换行风格：``b"\\r\\n"`` 或 ``b"\\n"``（无换行默认 ``b"\\n"``）。"""
    index = data.find(b"\n")
    if index > 0 and data[index - 1:index] == b"\r":
        return b"\r\n"
    return b"\n"


def _append_section_bytes(data, section):
    """返回待追加的**尾段**（分隔符 + 章节）字节，**不含原文**。

    调用方把返回字节写到文件末尾，原文因此逐字保留为前缀。
    分隔规则（data-model §2.2）：原文非空且末尾无换行 → 先补一个 ``NL``；
    再补一个 ``NL`` 形成空行；空文件则直接接章节、不加前导空行。
    BOM 只在原文里保留：``data`` 已含 BOM 时它仍是前缀，这里不写第二个 BOM。
    """
    newline = _detect_newline(data)
    newline_text = newline.decode("ascii")
    # 章节正文由 ``_extract_section`` 提供（LF，无尾随空行），统一成目标换行。
    section_bytes = section.replace("\n", newline_text).encode("utf-8") + newline
    if not data:
        return section_bytes
    if data.endswith((b"\r", b"\n")):
        return newline + section_bytes
    return newline + newline + section_bytes


def _rollback_append(path, original_size):
    """把文件截断回追加前长度，返回是否成功；失败也吞掉，由调用方按错误上报。"""
    try:
        with open(path, "r+b") as handle:
            handle.truncate(original_size)
            handle.flush()
    except OSError:
        return False
    return True


def _rollback_append_if_unchanged(path, original_size, expected_size, tail):
    """仅当文件尾部仍是**本进程的尾段**时截断回原文长度。

    允许 ``original_size <= size <= expected_size``：写入可能中途失败（如 ENOSPC），
    只落盘了 ``tail`` 的前半截，这些字节仍属本进程，截断是安全的。
    并发写入者若又追加了字节，长度会大于 ``expected_size``；若覆盖了尾段，
    长度虽可能相同但 ``[original_size:size]`` 与 ``tail`` 前缀对不上——两种情况都
    **不截断**（会误删别人的内容），只返回 ``False``。返回是否真的完成回滚。
    """
    try:
        size = os.path.getsize(path)
        if size < original_size or size > expected_size:
            return False
        if size > original_size:
            with open(path, "rb") as handle:
                handle.seek(original_size)
                written = handle.read(size - original_size)
            if written != tail[: size - original_size]:
                return False
    except OSError:
        return False
    return _rollback_append(path, original_size)


def _rollback_note(rolled_back):
    """失败信息里的回滚说明；未截断时必须说明「未回滚」及其原因。"""
    if rolled_back:
        return "，已回滚"
    return "，回滚未完成（文件可能已被其他写入者改动或不可写）"


def _append_changelog(root, today=None):
    """向 ``变更日志.md`` 追一行；任何问题都只转成 ``warnings``，绝不让升级失败。

    表头来自 ``sync_docs.CHANGELOG_HEADER``（惰性导入，见 contract §8）；
    文件缺失不代建；表头缺失/重复/写回失败时原文件字节保持不动。
    """
    path = os.path.join(root, CHANGELOG_FILE)
    try:
        original = _read_bytes(path)
    except FileNotFoundError:
        return [CHANGELOG_MISSING_WARNING]
    except OSError as exc:
        return ["CHANGELOG_UNREADABLE: 无法读取 变更日志.md（%s），本次未留痕" % exc]

    try:
        from scripts import sync_docs
    except ImportError:  # 直接以脚本方式执行时 scripts 不是包
        try:
            import sync_docs
        except ImportError as exc:
            return [
                "CHANGELOG_UNAVAILABLE: 无法导入 sync_docs（%s），本次未留痕" % exc
            ]

    has_bom = original.startswith(b"\xef\xbb\xbf")
    try:
        text = original.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        return ["CHANGELOG_UNREADABLE: 变更日志.md 不是 UTF-8（%s），本次未留痕" % exc]

    if today is None:
        today_text = datetime.date.today().isoformat()
    elif hasattr(today, "isoformat"):
        today_text = today.isoformat()
    else:
        today_text = str(today)
    row = [today_text] + list(CHANGELOG_ROW)

    try:
        updated = tables.append_row(text, sync_docs.CHANGELOG_HEADER, row)
    except Exception as exc:  # noqa: BLE001 - 表头/列数等任何解析失败都只 warning
        return [
            "CHANGELOG_HEADER_MISSING: 变更日志.md 表头缺失、重复或不可用（%s），本次未留痕"
            % exc
        ]

    data = updated.encode("utf-8")
    if has_bom:
        data = b"\xef\xbb\xbf" + data
    try:
        with open(path, "wb") as handle:
            handle.write(data)
    except OSError as exc:
        return ["CHANGELOG_WRITE_FAILED: 无法写入 变更日志.md（%s），本次未留痕" % exc]
    return []


def _apply_upgrade(root, original_bytes, section_text, today=None):
    """二进制追加「检索约定」、回读校验、失败按原长度回滚。

    返回 ``(changed_files, warnings)``；失败抛 ``_UpgradeWriteError``，
    保证净写入为零。成功后在 ``变更日志.md`` 留痕（失败只进 warnings）。
    """
    target = os.path.join(root, AGENTS_FILE)
    appended = _append_section_bytes(original_bytes, section_text)
    expected_size = len(original_bytes) + len(appended)
    try:
        with open(target, "r+b") as handle:
            handle.seek(0, os.SEEK_END)
            handle.write(appended)
            handle.flush()
    except OSError as exc:
        rolled_back = _rollback_append_if_unchanged(
            target, len(original_bytes), expected_size, appended
        )
        raise _UpgradeWriteError(
            [
                "AGENTS_UNREADABLE: 无法写入 %s（%s）%s"
                % (AGENTS_FILE, exc, _rollback_note(rolled_back))
            ]
        )

    # 回读校验（contract §5）：原文前缀不变，且围栏外**恰好一节**。
    # 「存在即可」会放过并发二次追加（两节都报 ok），故数出现次数。
    try:
        new_bytes = _read_bytes(target)
        new_text = new_bytes.decode("utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        rolled_back = _rollback_append_if_unchanged(
            target, len(original_bytes), expected_size, appended
        )
        raise _UpgradeWriteError(
            [
                "APPEND_VERIFY_FAILED: 回读 %s 失败（%s）%s"
                % (AGENTS_FILE, exc, _rollback_note(rolled_back))
            ]
        )
    section_count = _count_unfenced_sections(new_text, UPGRADE_SECTION_HEADING)
    if (
        not new_bytes.startswith(original_bytes)
        or len(new_bytes) != expected_size
        or section_count != 1
    ):
        rolled_back = _rollback_append_if_unchanged(
            target, len(original_bytes), expected_size, appended
        )
        raise _UpgradeWriteError(
            [
                "APPEND_VERIFY_FAILED: 回读校验失败（%s 围栏外「%s」%d 节，期望 1 节）%s"
                % (
                    AGENTS_FILE,
                    UPGRADE_SECTION_HEADING,
                    section_count,
                    _rollback_note(rolled_back),
                )
            ]
        )
    return [AGENTS_FILE], _append_changelog(root, today)


def run_upgrade(args, today=None):
    """``--upgrade-rules``：冲突 → 前置 → precheck → 已节 skipped → 预演/追加。"""
    root = os.path.abspath(args.root)
    dry_run = bool(args.dry_run)

    # 1. 参数冲突：升级模式不做初始化，案名/案号无意义。
    # 判 ``is not None``：契约 §1.1「同传即冲突」不区分值是否为空。
    if args.case_name is not None or args.case_no is not None:
        return 1, _upgrade_payload(
            False,
            root,
            dry_run,
            errors=["ARG_CONFLICT: --upgrade-rules 不能与 --case-name / --case-no 同传"],
        )

    # 2. 根目录必须是既有目录。
    if not os.path.exists(root):
        return 1, _upgrade_payload(
            False, root, dry_run, errors=["ROOT_MISSING: 项目根不存在：%s" % root]
        )
    if not os.path.isdir(root):
        return 1, _upgrade_payload(
            False, root, dry_run, errors=["ROOT_NOT_DIR: 项目根不是目录：%s" % root]
        )

    # 3. 只升级完整工作区：缺任一前置文件都拒绝。
    missing = [
        relative
        for relative in (CASE_INFO_FILE, AGENTS_FILE)
        if not os.path.isfile(_project_path(root, relative))
    ]
    if missing:
        return 1, _upgrade_payload(
            False,
            root,
            dry_run,
            errors=[
                "WORKSPACE_INCOMPLETE: 工作区缺少 %s，仅升级已有工作区"
                % "、".join(missing)
            ],
        )

    # 4. 复用既有预检：可写性 / 写探针 / 符号链接越界。
    errors, _mode = precheck(root, None, None, dry_run)
    if errors:
        return 1, _upgrade_payload(False, root, dry_run, errors=errors)

    # 5. 读原文并先判已有节：模板损坏不影响幂等重跑。
    agents_path = _project_path(root, AGENTS_FILE)
    try:
        original_bytes = _read_bytes(agents_path)
        # 检测用 utf-8-sig 剥掉 BOM：BOM + 标题在首行时也要认得出（T010 Minor）。
        text = original_bytes.decode("utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        return 1, _upgrade_payload(
            False,
            root,
            dry_run,
            errors=["AGENTS_UNREADABLE: 无法读取 %s（%s）" % (AGENTS_FILE, exc)],
        )
    if _find_section(text, UPGRADE_SECTION_HEADING) is not None:
        return 0, _upgrade_payload(True, root, dry_run, skipped=[AGENTS_FILE])

    # 6. 从模板提取章节正文（模板是唯一出处）。
    try:
        template_text = _read_bytes(os.path.join(ASSETS_DIR, UPGRADE_TEMPLATE)).decode(
            "utf-8"
        )
    except (OSError, UnicodeDecodeError) as exc:
        return 1, _upgrade_payload(
            False,
            root,
            dry_run,
            errors=[
                "TEMPLATE_SECTION_MISSING: 无法读取 %s（%s）"
                % (UPGRADE_TEMPLATE, exc)
            ],
        )
    section_text = _extract_section(template_text, UPGRADE_SECTION_HEADING)
    if section_text is None:
        return 1, _upgrade_payload(
            False,
            root,
            dry_run,
            errors=[
                "TEMPLATE_SECTION_MISSING: %s 缺少「%s」"
                % (UPGRADE_TEMPLATE, UPGRADE_SECTION_HEADING)
            ],
        )

    # 7. 预演：只给正文，零写入。
    if dry_run:
        return 0, _upgrade_payload(
            True, root, dry_run, preview=section_text
        )

    # 8. 真实追加与留痕（T011 落点；留痕由 T012 接入）。
    try:
        changed_files, warnings = _apply_upgrade(
            root, original_bytes, section_text, today
        )
    except _UpgradeWriteError as exc:
        return 1, _upgrade_payload(False, root, dry_run, errors=exc.errors)
    return 0, _upgrade_payload(
        True, root, dry_run, changed_files=changed_files, warnings=warnings
    )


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
    if payload["ok"]:
        title = "预演完成（未写盘）" if payload["dry_run"] else "案件工作区初始化完成"
        lines = [
            title,
            "根目录：%s" % payload["root"],
            "新建目录：%d 个" % len(payload["created_directories"]),
            "新建文件：%d 个" % len(payload["created_files"]),
            "保留文件：%d 个" % len(payload["kept_files"]),
        ]
        if payload["warnings"]:
            lines.append("警告：")
            lines.extend("- " + item for item in payload["warnings"])
        if payload["dry_run"]:
            # FR-006：只预演时必须给出逐项清单，人读输出不能只给计数。
            for title, key in (
                ("将创建目录：", "created_directories"),
                ("将创建文件：", "created_files"),
                ("将保留文件：", "kept_files"),
            ):
                lines.append(title)
                lines.extend("- " + item for item in payload[key])
        if not payload["dry_run"] and "使用说明.md" in payload["created_files"]:
            # 022-T008 / contract §2.3：仅在本次真正新建了《使用说明》时追加一行引导。
            lines.append(
                "已生成 使用说明.md；不知道从哪开始就打开它，或直接问我“我现在该做什么”。"
            )
        _write_stream(sys.stdout, "\n".join(lines) + "\n")
    else:
        lines = ["初始化失败（磁盘未改动）"]
        lines.extend("- " + item for item in payload["errors"])
        _write_stream(sys.stderr, "\n".join(lines) + "\n")


def emit_upgrade(payload, as_json):
    if as_json:
        _write_stream(
            sys.stdout, json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        )
        return
    if not payload["ok"]:
        # 回滚可能未完成（并发写入者改过文件），不能笼统声称「磁盘未改动」。
        lines = ["升级失败（详见 errors）"]
        lines.extend("- " + item for item in payload["errors"])
        _write_stream(sys.stderr, "\n".join(lines) + "\n")
        return
    if payload["skipped"]:
        title = "AGENTS.md 已有「检索约定」，未改动"
    elif payload["dry_run"]:
        title = "预演完成（未写盘）"
    else:
        title = "已补建 AGENTS.md「检索约定」"
    lines = [
        title,
        "根目录：%s" % payload["root"],
        "变更文件：%d 个" % len(payload["changed_files"]),
    ]
    lines.extend("- " + item for item in payload["changed_files"])
    lines.append("跳过文件：%d 个" % len(payload["skipped"]))
    lines.extend("- " + item for item in payload["skipped"])
    if payload["warnings"]:
        lines.append("警告：")
        lines.extend("- " + item for item in payload["warnings"])
    preview = payload.get("preview")
    if preview:
        lines.append("将追加到 AGENTS.md：")
        lines.append(preview)
    _write_stream(sys.stdout, "\n".join(lines) + "\n")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="init_case.py", description="在目标项目内建案件工作区（幂等、非覆盖）"
    )
    parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    parser.add_argument("--case-name", default=None, help="案件名称")
    parser.add_argument("--case-no", default=None, help="案号，可空")
    parser.add_argument(
        "--dry-run", action="store_true", help="只预演，不写盘"
    )
    parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
    parser.add_argument(
        "--upgrade-rules",
        action="store_true",
        help="只给存量工作区的 AGENTS.md 补「检索约定」，不做初始化",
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
        errors = ["INTERNAL_ERROR: %s: %s" % (type(exc).__name__, exc)]
        if getattr(args, "upgrade_rules", False):
            payload = _upgrade_payload(
                False, os.path.abspath(args.root), bool(args.dry_run), errors=errors
            )
        else:
            payload = _payload(
                False,
                os.path.abspath(args.root),
                bool(args.dry_run),
                [],
                [],
                [],
                [],
                errors,
            )
        code = 2

    if getattr(args, "upgrade_rules", False):
        emit_upgrade(payload, args.json)
    else:
        emit(payload, args.json)
    return code


if __name__ == "__main__":
    sys.exit(main())
