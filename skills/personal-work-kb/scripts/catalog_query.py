#!/usr/bin/env python3
"""检索层：按台账过滤 + 确定性全文扫描 + 别名展开（FR-022～FR-026，contracts §5）。

调用形态::

    python scripts/catalog_query.py --root <项目根> [--keyword K]... [--type T]
        [--year Y] [--unit U] [--classification C] [--status S] [--limit N]
        [--mode search|catalog|context|reference]

行为要点：

- 启动顺序同 §0.5：``--root`` 取 realpath → 不存在 ⇒ ``root_missing`` 退出 1 →
  ``journal.recover(root)`` → ``schema.load(root)``（含 ``## 别名表``）；
- 只查台账行：默认状态 ``归档,草稿,报送,定稿``（``已删除`` 必须显式列出才查）；
- 关键词对 ``标题`` / ``文号`` / ``发文机关`` / 摘要页正文做大小写不敏感子串匹配；
  ``search`` / ``context`` / ``reference`` 还匹配 ``.kb-text`` 正文（``catalog`` 不读正文）；
  别名命中时别名与规范名同时参与，``data.query.aliases`` 回报 ``{别名: 规范名}``；
- ``score`` = 命中字段数（无语义分）；排序 ``score`` 降序 → ``日期`` 降序（空值最后）
  → ``标题`` 升序；``total`` 是截断前条数，``matches`` 最多 ``--limit`` 条；
- 全文只做确定性扫描：按行切段，每关键词最多 3 段、整次查询最多 15 段，
  不分词、不调模型；``search`` 摘录取首个命中附近 ≤200 字；
- 模式：``catalog`` 不读 ``.kb-text``、``excerpt`` 为空；``context`` 额外给
  ``.kb-text`` 前 4000 字；``reference`` 必须给 ``--type``，不足 3 篇时给 ``hint``；
- **只读**：不写索引、不写缓存、不写日志；无命中也是 ``ok=true`` 退出 0。

只依赖 Python 标准库。
"""

import argparse
import json
import os
import re
import sys

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import constants, fsops, journal, schema, tsv  # noqa: E402

TEXT_DIRECTORY = ".kb-text/"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
YEAR_RE = re.compile(r"^[0-9]{4}$")
FRONTMATTER_RE = re.compile(r"\A---\r?\n.*?\r?\n---[ \t]*\r?\n", re.DOTALL)
NO_MATCH_HINT = "没有找到匹配的文档，可换关键词或放宽条件"
TRUNCATED_HINT = "如需更多，请加 --keyword 或 --year 缩小范围"
REFERENCE_HINT = "同类旧文不足 3 篇，可放宽类型或先登记更多"


class UsageError(Exception):
    """参数错误（映射 ``usage_error``，退出 2）。"""


class QueryError(Exception):
    """检索参数不合法；``code`` 直接进信封。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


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


def _parse(argv):
    parser = _Parser(prog="catalog_query.py", description="检索个人业务知识库")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--keyword", action="append", default=[], help="可重复")
    parser.add_argument("--type", help="仅接受台账枚举")
    parser.add_argument("--year", help="4 位年份")
    parser.add_argument("--unit", help="警种精确匹配")
    parser.add_argument("--classification", help="密级精确匹配")
    parser.add_argument("--status", help="逗号分隔；默认不含已删除")
    parser.add_argument(
        "--limit", type=int, default=constants.QUERY_DEFAULT_LIMIT, help="1–5"
    )
    parser.add_argument("--mode", default="search", help="search|catalog|context|reference")
    return parser.parse_args(argv)


def _validate_args(args):
    """返回生效的状态集合；非法参数抛 :class:`QueryError`。"""
    if args.limit < 1 or args.limit > constants.QUERY_MAX_LIMIT:
        raise QueryError(
            "bad_limit",
            "--limit 必须在 1–%d 之间：%d"
            % (constants.QUERY_MAX_LIMIT, args.limit),
        )
    if args.mode not in constants.QUERY_MODES:
        raise QueryError(
            "bad_mode",
            "未知 --mode：%r（允许：%s）"
            % (args.mode, " / ".join(constants.QUERY_MODES)),
        )
    if args.mode == "reference" and not args.type:
        raise QueryError("bad_mode", "--mode reference 必须同时给 --type")
    if args.type is not None and args.type not in constants.DOC_TYPES:
        raise QueryError(
            "usage_error",
            "--type 非法：%r（允许：%s）"
            % (args.type, " / ".join(constants.DOC_TYPES)),
        )
    if (
        args.classification is not None
        and args.classification not in constants.CLASSIFICATIONS
    ):
        raise QueryError(
            "usage_error",
            "--classification 非法：%r（允许：%s）"
            % (args.classification, " / ".join(constants.CLASSIFICATIONS)),
        )
    if args.year is not None and YEAR_RE.fullmatch(args.year) is None:
        raise QueryError("usage_error", "--year 必须是 4 位数字：%r" % args.year)

    if args.status is None:
        return list(constants.QUERY_DEFAULT_STATUSES)
    if args.status.strip() == "":
        raise QueryError("usage_error", "--status 不能为空")
    statuses = [item.strip() for item in args.status.split(",")]
    if any(not item for item in statuses):
        raise QueryError("usage_error", "--status 含空值：%r" % args.status)
    unknown = [item for item in statuses if item not in constants.DOC_STATUSES]
    if unknown:
        raise QueryError(
            "usage_error",
            "--status 非法：%r（允许：%s）"
            % (unknown, " / ".join(constants.DOC_STATUSES)),
        )
    deduped = []
    for item in statuses:
        if item not in deduped:
            deduped.append(item)
    return deduped


def _keyword_groups(keywords, aliases):
    """把用户关键词展开成检索组；返回 ``(groups, used_aliases)``。

    每个关键词一组；命中别名时该组同时含别名与规范名。空关键词被忽略。
    """
    alias_index = {}
    for alias, canonical in aliases.items():
        alias_index.setdefault(alias.strip().casefold(), canonical)
    groups = []
    used = {}
    for raw in keywords:
        term = raw.strip()
        if not term:
            continue
        canonical = alias_index.get(term.casefold())
        if canonical and canonical.strip() and canonical != term:
            used[term] = canonical
            groups.append((term, canonical))
        else:
            groups.append((term,))
    return groups, used


def _contains_any(value, groups):
    folded = value.casefold()
    for group in groups:
        for term in group:
            if term.casefold() in folded:
                return True
    return False


def _strip_frontmatter(content):
    match = FRONTMATTER_RE.match(content)
    return content[match.end() :] if match is not None else content


def _read_text(root, relative):
    """读项目内文本文件；缺失/不可读/非 UTF-8 返回 ``None``。"""
    target = fsops.resolve_within(root, relative)
    try:
        with open(target, "rb") as handle:
            raw = handle.read()
    except (FileNotFoundError, OSError):
        return None
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None


def _first_position(segment, group):
    folded = segment.casefold()
    best = None
    for term in group:
        position = folded.find(term.casefold())
        if position != -1 and (best is None or position < best):
            best = position
    return 0 if best is None else best


def _scan_first_hit(text, groups):
    """确定性扫描：按行切段，每关键词 ≤3 段、总计 ≤15 段；返回首个命中段。"""
    if not text or not groups:
        return None
    segments = [line.strip() for line in text.splitlines() if line.strip()]
    total = 0
    first = None
    for group in groups:
        matched = 0
        for segment in segments:
            if not _contains_any(segment, (group,)):
                continue
            if total >= constants.QUERY_SEGMENTS_TOTAL:
                return first
            total += 1
            matched += 1
            if first is None:
                first = (segment, _first_position(segment, group))
            if matched >= constants.QUERY_SEGMENTS_PER_KEYWORD:
                break
    return first


def _excerpt(segment, position):
    limit = constants.QUERY_EXCERPT_CHARS
    if len(segment) <= limit:
        return segment
    start = max(0, position - 60)
    if start + limit > len(segment):
        start = max(0, len(segment) - limit)
    return segment[start : start + limit]


def _row_sha(row, by_sha):
    text_path = row["正文路径"]
    if text_path.startswith(TEXT_DIRECTORY) and text_path.endswith(".txt"):
        candidate = text_path[len(TEXT_DIRECTORY) : -4]
        if SHA256_RE.fullmatch(candidate) is not None:
            return candidate
    for sha, candidate in by_sha.items():
        if candidate is row:
            return sha
    return None


def _row_passes(row, args, statuses):
    if row["状态"] not in statuses:
        return False
    if args.type is not None and row["类型"] != args.type:
        return False
    if args.unit is not None and row["业务条线/警种"] != args.unit:
        return False
    if args.classification is not None and row["密级"] != args.classification:
        return False
    if args.year is not None and not row["日期"].startswith(args.year):
        return False
    return True


def _build_match(root, row, mode, groups, by_sha):
    # 台账里的路径既可能被读取、也会原样输出；先过 realpath 闸，
    # 越界一律 path_outside_root（退出 1），不读、不输出。
    for relative in (row["原文路径"], row["摘要页"], row["正文路径"]):
        if relative:
            fsops.resolve_within(root, relative)

    digest_page = row["摘要页"]
    digest_body = None
    if digest_page:
        content = _read_text(root, digest_page)
        if content is not None:
            digest_body = _strip_frontmatter(content)

    # ``catalog`` 是纯元数据模式：不读正文；其余模式正文也参与命中（FR-022）。
    text = None
    if mode != "catalog" and row["正文路径"]:
        text = _read_text(root, row["正文路径"])

    labels = []
    for label, value in (
        ("标题", row["标题"]),
        ("文号", row["文号"]),
        ("发文机关", row["发文机关"]),
    ):
        if groups and _contains_any(value, groups):
            labels.append(label)
    if digest_body is not None and groups and _contains_any(digest_body, groups):
        labels.append("摘要页")
    if groups and text is not None and _contains_any(text, groups):
        labels.append("正文")
    if groups and not labels:
        return None

    excerpt = None
    if mode != "catalog":
        excerpt = ""
        hit = _scan_first_hit(text, groups) if text is not None else None
        if hit is not None:
            excerpt = _excerpt(hit[0], hit[1])
        elif digest_body is not None:
            digest_hit = _scan_first_hit(digest_body, groups)
            if digest_hit is not None:
                excerpt = _excerpt(digest_hit[0], digest_hit[1])
            else:
                excerpt = digest_body.strip()[: constants.QUERY_EXCERPT_CHARS]

    match = {
        "title": row["标题"],
        "type": row["类型"],
        "date": row["日期"],
        "doc_no": row["文号"],
        "unit": row["业务条线/警种"],
        "classification": row["密级"],
        "status": row["状态"],
        "source_path": row["原文路径"],
        "text_path": row["正文路径"] or None,
        "sha256": _row_sha(row, by_sha),
        "digest_page": digest_page or None,
        "excerpt": excerpt,
        "score": len(labels),
        "matched_in": labels,
    }
    if mode == "context":
        match["context"] = (
            (text or "")[: constants.QUERY_CONTEXT_CHARS]
        )
    return match


def _sort_matches(matches):
    """score 降序 → 日期降序（空值最后）→ 标题升序；三次稳定排序。"""
    matches.sort(key=lambda item: item["title"])
    matches.sort(key=lambda item: item["date"], reverse=True)
    matches.sort(key=lambda item: item["score"], reverse=True)
    return matches


def _hint(mode, total, truncated):
    if mode == "reference":
        if total == 0:
            # 无命中在前、reference 具体提示在后，两句都要。
            return NO_MATCH_HINT + "；" + REFERENCE_HINT
        if total < 3:
            return REFERENCE_HINT
    elif total == 0:
        return NO_MATCH_HINT
    if truncated:
        return TRUNCATED_HINT
    return ""


def _exit_code_for_journal(error):
    if error.code == "path_outside_root":
        return 1
    if error.code == "commit_failed":
        return 4
    return 2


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
        )

    try:
        journal.recover(root)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _exit_code_for_journal(error))

    try:
        schema.load(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        statuses = _validate_args(args)
    except QueryError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        aliases, warnings = schema.load_aliases(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        ledger = tsv.read_ledger(root)
    except tsv.LedgerError as error:
        return _failure(error.code, error.message, {}, 2)

    groups, used_aliases = _keyword_groups(args.keyword, aliases)

    filters = {}
    for key, value in (
        ("type", args.type),
        ("year", args.year),
        ("unit", args.unit),
        ("classification", args.classification),
    ):
        if value is not None:
            filters[key] = value
    if args.status is not None:
        filters["status"] = statuses

    try:
        candidates = [
            row
            for row in ledger["rows"]
            if _row_passes(row, args, statuses)
            # 未显式给 --status 时按统一 live 口径排除回收站行；
            # 显式列出状态（如「已删除」）时尊重用户的显式选择。
            and (args.status is not None or tsv.is_live_row(row))
        ]
        matches = [
            match
            for match in (
                _build_match(root, row, args.mode, groups, ledger["by_sha"])
                for row in candidates
            )
            if match is not None
        ]
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    _sort_matches(matches)
    total = len(matches)
    truncated = total > args.limit
    trimmed = matches[: args.limit]

    data = {
        "query": {
            "keywords": [raw.strip() for raw in args.keyword if raw.strip()],
            "filters": filters,
            "aliases": used_aliases,
        },
        "matches": trimmed,
        "total": total,
        "truncated": truncated,
        "hint": _hint(args.mode, total, truncated),
    }
    message = "检索完成：命中 %d 条" % total
    if truncated:
        message += "（已截断为 %d 条）" % args.limit
    _emit(_success(message, data, warnings))
    return 0


def main(argv=None):
    """CLI 入口：未知异常也必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
