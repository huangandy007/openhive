#!/usr/bin/env python3
"""初始化个人业务知识库骨架（FR-001～FR-006、FR-036、FR-037、FR-040、FR-041）。

调用形态::

    python scripts/init_kb.py --root <项目根> --project-type private [--dry-run]

约定（contracts/skill-cli.md §0、§1）：

- stdout 只输出一个 JSON 信封；--root 不存在 ⇒ ``root_missing`` 退出 1；
- 仅接受 ``--project-type private``，否则 ``not_private_project`` 退出 1；
- 已存在知识库标记 ⇒ ``status=exists``、零写入、缺失项进 warning；
- 已存在非知识库版 ``AGENTS.md`` ⇒ ``agents_conflict`` 退出 1、零写入；
- 所有目标先 ``realpath`` 校验在根内（``fsops.resolve_within``），越界拒绝且不跟随；
- 不覆盖任何已存在项；部分失败 ⇒ ``init_failed`` 退出 1，保留已创建项。

只依赖 Python 标准库。
"""

import argparse
import importlib
import json
import os
import re
import sys
import unicodedata

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import constants, fsops, index  # noqa: E402

ASSETS_DIR = os.path.join(SKILL_ROOT, "assets")

# 模板文件 -> 初始化目标（逐字节复制；index.md / .kb-schema.md 等另行生成）。
ASSET_COPIES = {
    "AGENTS.md": "AGENTS.template.md",
    "使用说明.md": "使用说明.template.md",
    "purpose.md": "purpose.template.md",
    "台账.tsv": "ledger.template.tsv",
    "log.md": "log.template.md",
    "工作区/_模板/文章.template.md": "工作区-模板/文章.template.md",
    "工作区/_模板/方案.template.md": "工作区-模板/方案.template.md",
    "工作区/_模板/简报.template.md": "工作区-模板/简报.template.md",
}

SCHEMA_JSON_BLOCK_RE = re.compile(r"```json\s*\n.*?\n```", re.DOTALL)
_WHITESPACE_RE = re.compile(r"\s+")


def _read_agents_marker():
    """从 T006 的 AGENTS 模板首行读取标记（唯一出处是模板，不另抄字面量）。"""
    path = os.path.join(ASSETS_DIR, "AGENTS.template.md")
    try:
        with open(path, "rb") as handle:
            first = handle.readline()
    except OSError:
        return ""
    try:
        return first.decode("utf-8-sig").rstrip("\r\n")
    except UnicodeDecodeError:
        return ""


AGENTS_MARKER = _read_agents_marker()


class UsageError(Exception):
    """参数错误（映射 ``usage_error``，退出 2）。"""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageError(message)


def _configure_stdout():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # 非 TextIOWrapper / 已关闭
        pass


def _emit(payload):
    sys.stdout.write(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    sys.stdout.flush()


def _success(message, data, warnings=None):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": warnings or [],
        "errors": [],
    }


def _failure(code, message, data, exit_code, warnings=None, errors=None):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": warnings or [],
            "errors": errors or [{"code": code, "message": message}],
        }
    )
    return exit_code


def resolve_target(root, relative):
    """把项目相对路径解析为根内真实路径；越界抛 ``fsops.OutsideRoot``。"""
    return fsops.resolve_within(root, relative)


def probe_capabilities():
    """按标准库可用性探测抽取能力（FR-040）。

    返回 ``(capabilities, issues)``；``issues`` 是失败模块与原始异常说明，
    供 warning 明说降级原因（不吞异常，``LEARNINGS #006-28``）。
    """
    issues = []

    def available(module):
        try:
            importlib.import_module(module)
        except Exception as error:  # noqa: BLE001 - 探测失败即降级
            issues.append("%s: %s" % (module, str(error)))
            return False
        return True

    zipfile_ok = available("zipfile")
    xml_ok = available("xml.etree.ElementTree")
    html_ok = available("html.parser")
    office_ok = zipfile_ok and xml_ok
    capabilities = {
        "docx": office_ok,
        "xlsx": office_ok,
        "html": html_ok,
        "pdf_metadata": True,
    }
    return capabilities, issues


def build_schema_bytes(created_at, capabilities):
    """把 ``schema.template.md`` 的首个 json 块换成按 constants 生成的配置。"""
    path = os.path.join(ASSETS_DIR, "schema.template.md")
    with open(path, "r", encoding="utf-8") as handle:
        template = handle.read()
    payload = {
        "kb_schema_version": constants.SCHEMA_VERSION,
        "generator": "personal-work-kb",
        "generator_version": constants.SKILL_VERSION,
        "language": "zh-CN",
        "created_at": created_at,
        "project_type": "private",
        "capabilities": capabilities,
        "limits": constants.SCHEMA_LIMITS,
    }
    block = "```json\n%s\n```" % json.dumps(payload, ensure_ascii=False, indent=2)
    replaced, count = SCHEMA_JSON_BLOCK_RE.subn(lambda _match: block, template, count=1)
    if count != 1:
        raise ValueError("schema.template.md 缺少 json 块")
    return replaced.encode("utf-8")


def _normalize_newlines(data):
    """模板可能被 CRLF 检出；知识库文件统一 LF（``tsv`` 拒绝 ``\\r``）。"""
    return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _template_bytes(relative):
    name = ASSET_COPIES[relative]
    path = os.path.join(ASSETS_DIR, *name.split("/"))
    with open(path, "rb") as handle:
        return _normalize_newlines(handle.read())


def _normalize_project(text):
    """与 026 契约一致的 project 规范化：NFKC → 去首尾空白 → 折叠空白。"""
    value = unicodedata.normalize("NFKC", text).strip()
    return _WHITESPACE_RE.sub(" ", value)


def build_file_bytes(relative, generated_at, capabilities, root=None):
    """返回某个初始化目标应写入的字节（不落盘）。

    ``root`` 可选；仅生成 ``.conflicts.json`` 时需要（用于推导项目标识），
    既有三参调用保持不变。
    """
    if relative == constants.CONFLICTS_NAME:
        if root is None:
            raise ValueError("生成 %s 需要 root" % constants.CONFLICTS_NAME)
        basename = os.path.basename(os.path.realpath(os.path.abspath(root)))
        project = _normalize_project(basename)
        if not project:
            raise ValueError("无法从根目录推导项目标识：%r" % (root,))
        payload = {"version": 1, "project": project, "records": []}
        return (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode(
            "utf-8"
        )
    if relative == "index.md":
        return index.render_index([], generated_at=generated_at).encode("utf-8")
    if relative == ".kb-schema.md":
        return build_schema_bytes(generated_at, capabilities)
    if relative == ".kb-cache.json":
        cache = {"version": 1, "built_at": None, "files": {}}
        return (json.dumps(cache, ensure_ascii=False, separators=(",", ":")) + "\n").encode(
            "utf-8"
        )
    if relative == ".kb-text/.gitignore":
        return b"*\n!.gitignore\n"
    if relative.endswith("/.gitkeep"):
        return b""
    if relative in ASSET_COPIES:
        return _template_bytes(relative)
    raise ValueError("未知初始化文件: %s" % relative)


def _directory_label(relative):
    return relative + "/"


def _first_line(path):
    try:
        with open(path, "rb") as handle:
            raw = handle.readline()
    except OSError:
        return None
    try:
        return raw.decode("utf-8-sig").rstrip("\r\n")
    except UnicodeDecodeError:
        return None


def is_marked_agents(path):
    """``AGENTS.md`` 首行是否为 T006 标记。"""
    return bool(AGENTS_MARKER) and _first_line(path) == AGENTS_MARKER


def detect_existing_marker(root):
    """返回命中的知识库标记路径；无标记返回 ``None``。

    标记是两个**文件**（data-model §1.2）；同名目录不算标记。
    """
    for relative in (".kb-schema.md", "台账.tsv"):
        if os.path.isfile(resolve_target(root, relative)):
            return relative
    agents = resolve_target(root, "AGENTS.md")
    if os.path.exists(agents) and is_marked_agents(agents):
        return "AGENTS.md"
    return None


def inventory(root):
    """扫描全部初始化目标，返回 ``(已存在, 缺失, warnings)``。"""
    existing = []
    missing = []
    warnings = []
    for relative in constants.INIT_DIRECTORIES:
        label = _directory_label(relative)
        if os.path.exists(resolve_target(root, relative)):
            existing.append(label)
        else:
            missing.append(label)
            warnings.append(
                {"code": "missing_item", "path": label, "message": "知识库缺少该目录"}
            )
    for relative in constants.INIT_FILE_TARGETS:
        if os.path.exists(resolve_target(root, relative)):
            existing.append(relative)
        else:
            missing.append(relative)
            warnings.append(
                {"code": "missing_item", "path": relative, "message": "知识库缺少该文件"}
            )
    return existing, missing, warnings


def preflight(root):
    """在写入前解析全部目标；任一目标越界即抛 ``OutsideRoot``。"""
    for relative in list(constants.INIT_DIRECTORIES) + list(constants.INIT_FILE_TARGETS):
        resolve_target(root, relative)


def plan(root):
    """只计算将创建/保留的清单，不写任何文件（调用前须已 ``preflight``）。"""
    created = []
    kept = []
    missing = []
    for relative in constants.INIT_DIRECTORIES:
        label = _directory_label(relative)
        (kept if os.path.exists(resolve_target(root, relative)) else created).append(label)
    for relative in constants.INIT_FILE_TARGETS:
        (kept if os.path.exists(resolve_target(root, relative)) else created).append(relative)
    return created, kept, missing


def create(root, generated_at, capabilities):
    """按 constants 顺序创建目录与文件；已存在项保留。"""
    created = []
    kept = []
    missing = []
    errors = []
    for relative in constants.INIT_DIRECTORIES:
        label = _directory_label(relative)
        target = resolve_target(root, relative)
        if os.path.exists(target):
            kept.append(label)
            continue
        try:
            os.makedirs(target, exist_ok=True)
        except OSError as error:
            missing.append(label)
            errors.append({"code": "init_failed", "path": label, "message": str(error)})
            continue
        created.append(label)
    for relative in constants.INIT_FILE_TARGETS:
        target = resolve_target(root, relative)
        if os.path.exists(target):
            kept.append(relative)
            continue
        try:
            fsops.atomic_write(
                target,
                build_file_bytes(relative, generated_at, capabilities, root=root),
            )
        except (OSError, ValueError) as error:
            missing.append(relative)
            errors.append(
                {"code": "init_failed", "path": relative, "message": str(error)}
            )
            continue
        created.append(relative)
    return created, kept, missing, errors


def _data(status, created=None, kept=None, missing=None, degraded=False):
    return {
        "status": status,
        "root": ".",
        "created": created or [],
        "kept": kept or [],
        "missing": missing or [],
        "schema_version": constants.SCHEMA_VERSION,
        "generator_version": constants.SKILL_VERSION,
        "degraded": degraded,
    }


def _parse(argv):
    parser = _Parser(prog="init_kb.py", description="初始化个人业务知识库骨架")
    parser.add_argument("--root", required=True, help="项目根（必须已存在）")
    parser.add_argument("--project-type", help="仅接受 private")
    parser.add_argument("--dry-run", action="store_true", help="只输出计划，不写文件")
    return parser.parse_args(argv)


def main(argv=None):
    """CLI 入口：任何未捕获异常都必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


def _execute(argv):
    try:
        args = _parse(argv)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    root = os.path.realpath(os.path.abspath(args.root))
    if not os.path.isdir(root):
        return _failure(
            "root_missing",
            "项目根不存在或不是目录：%s" % args.root,
            {"path": args.root},
            1,
            errors=[
                {"code": "root_missing", "path": args.root, "message": "项目根不存在或不是目录"}
            ],
        )

    if args.project_type != "private":
        return _failure(
            "not_private_project",
            "仅支持在私有项目中初始化（--project-type private）",
            {"project_type": args.project_type},
            1,
            errors=[
                {
                    "code": "not_private_project",
                    "message": "仅支持在私有项目中初始化，收到 --project-type=%r"
                    % args.project_type,
                }
            ],
        )

    capabilities, capability_issues = probe_capabilities()
    degraded = not all(capabilities.values())
    warnings = []
    if degraded:
        detail = "；".join(capability_issues) if capability_issues else "原因未知"
        warnings.append(
            {
                "code": "degraded",
                "message": "缺少本地文档抽取能力（%s），当前仅支持 md/txt" % detail,
            }
        )

    # 预检在任何状态判定与写入之前：任一目标越界都 fail-closed（含 exists）。
    try:
        preflight(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    try:
        marker = detect_existing_marker(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    if marker is not None:
        existing, missing, inventory_warnings = inventory(root)
        warnings.extend(inventory_warnings)
        _emit(
            _success(
                "知识库已存在",
                _data("exists", kept=existing, missing=missing, degraded=degraded),
                warnings,
            )
        )
        return 0

    try:
        agents = resolve_target(root, "AGENTS.md")
        if os.path.exists(agents) and not is_marked_agents(agents):
            return _failure(
                "agents_conflict",
                "项目根已存在 AGENTS.md 且不是本技能生成",
                {"path": "AGENTS.md"},
                1,
                errors=[
                    {
                        "code": "agents_conflict",
                        "path": "AGENTS.md",
                        "message": "项目根已存在 AGENTS.md 且不是本技能生成；不覆盖、不改名、不删除",
                    }
                ],
            )
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    if args.dry_run:
        created, kept, missing = plan(root)
        _emit(
            _success(
                "将创建 %d 项" % len(created),
                _data("planned", created, kept, missing, degraded),
                warnings,
            )
        )
        return 0

    generated_at = index.now_timestamp()
    created, kept, missing, errors = create(root, generated_at, capabilities)
    data = _data("created", created, kept, missing, degraded)
    if errors:
        return _failure(
            "init_failed",
            "初始化未完全成功：%d 项失败" % len(errors),
            data,
            1,
            warnings=warnings,
            errors=errors,
        )

    _emit(_success("知识库已创建", data, warnings))
    return 0


if __name__ == "__main__":
    sys.exit(main())
