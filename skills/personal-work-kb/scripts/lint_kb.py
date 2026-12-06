#!/usr/bin/env python3
"""知识库机械体检（FR-033 / FR-034，contracts/skill-cli.md §10，data-model §12）。

调用形态::

    python scripts/lint_kb.py --root <项目根> [--format json|text] [--fail-on error|warning]

**绝对只读**：本脚本不写任何文件，也**不调用** ``journal.recover``。启动顺序：

1. ``--root`` 取 realpath（不存在 ⇒ ``root_missing`` 退出 1）；
2. ``schema.load``：失败**不抛**，转成 ``SCHEMA_MISSING`` / ``SCHEMA_INVALID``
   finding 后继续扫描；最终**无条件退出 2**（不受 ``--fail-on`` 影响）；
3. 只读扫描：台账 vs 文件系统、摘要页、``[[...]]`` / 相对链接、孤立页、
   索引计数、frontmatter confidence、密级、未处理行；
4. 若 ``.kb-journal.json`` 存在，只报 ``JOURNAL_PENDING``，**不动它**。

``data`` 除 findings/counts 外还带 ``confidence_counts``（四级 + missing）与
``low_confidence_pages``；``--format text`` 在 findings 之后输出一行置信度统计。

退出码：schema 缺失/非法 ⇒ 2；无达到 ``--fail-on`` 阈值的项 ⇒ 0；有 ⇒ 1；
参数非法 / 台账读不了 / 未捕获异常 ⇒ 2。检查项的 code 与级别严格来自
data-model §12，不升降。

只依赖 Python 标准库。
"""

import argparse
import hashlib
import json
import os
import posixpath
import re
import sys

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import (  # noqa: E402
    constants,
    frontmatter,
    fsops,
    index,
    journal,
    schema,
    tsv,
)

WIKI_DIRECTORY = "wiki"
WIKI_LINK_RE = re.compile(r"\[\[([^\]\n]+)\]\]")
# 组 1：可选 ``!``（图片）；组 2：链接目标。支持 ``<path>`` 与 ``"title"``。
MARKDOWN_LINK_RE = re.compile(
    r"(!?)\[[^\]\n]*\]\(\s*<?([^()\s<>]+)>?(?:\s+\"[^\"]*\")?\s*\)"
)
EXTERNAL_PREFIXES = (
    "#",
    "//",
    "http://",
    "https://",
    "mailto:",
    "tel:",
    "ftp://",
    "javascript:",
)
INLINE_CODE_RE = re.compile(r"`[^`]*`")
FENCE_PREFIXES = ("```", "~~~")

# data-model §12：code → 级别（唯一出处；任何检查都必须用本表）。
LEVEL_BY_CODE = {
    "SCHEMA_MISSING": "error",
    "SCHEMA_INVALID": "error",
    "DOC_MISSING": "error",
    "LEDGER_PATH_MISSING": "error",
    "FILE_UNREGISTERED": "warning",
    "DUP_HASH": "error",
    "PAGE_MISSING": "error",
    "PAGE_UNLINKED": "error",
    "PAGE_STALE": "warning",
    "LINK_BROKEN": "error",
    "ORPHAN_PAGE": "warning",
    "INDEX_DRIFT": "warning",
    "CONFIDENCE_MISSING": "error",
    "CLASSIFICATION_MISSING": "warning",
    "JOURNAL_PENDING": "error",
    "UNPROCESSED": "warning",
}
CODE_ORDER = tuple(LEVEL_BY_CODE)
UNPROCESSED_PREVIEW = 20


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


def _success(message, data):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": [],
        "errors": [],
    }


def _failure(code, message, data, exit_code):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": [],
            "errors": [{"code": code, "message": message}],
        }
    )
    return exit_code


def _parse(argv):
    parser = _Parser(prog="lint_kb.py", description="只读体检知识库")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument(
        "--format", choices=("json", "text"), default="json", help="stdout 格式"
    )
    parser.add_argument(
        "--fail-on",
        choices=("error", "warning"),
        default="error",
        help="达到哪个级别即退出 1（缺省 error）",
    )
    return parser.parse_args(argv)


def _counts(findings):
    """只含 ``{"error", "warning", "by_code"}`` 三键；by_code 只列出现过的 code。"""
    counts = {"error": 0, "warning": 0}
    by_code = {}
    for finding in findings:
        counts[finding["level"]] += 1
        by_code[finding["code"]] = by_code.get(finding["code"], 0) + 1
    counts["by_code"] = by_code
    return counts


class Linter(object):
    """一次只读扫描；所有 I/O 都是读，绝不调用写入 / recover。"""

    def __init__(self, root):
        self.root = root
        self.findings = []
        self.rows = []
        self.pages = []
        self._page_set = set()
        self._stem_index = {}
        self._sha_cache = {}
        self._page_cache = {}
        self._real_cache = {}
        self._linked_pages = set()
        self.confidence_counts = {
            level: 0 for level in constants.CONFIDENCE_LEVELS
        }
        self.confidence_missing = 0
        self.low_confidence_pages = []

    # ---- 基础 -------------------------------------------------------------

    def _abs(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def _resolve(self, relative):
        """realpath 后必须仍在根内；越界按不存在处理（契约 §0.1 fail-closed）。"""
        if relative in self._real_cache:
            return self._real_cache[relative]
        try:
            target = fsops.resolve_within(self.root, relative)
        except fsops.OutsideRoot:
            target = None
        self._real_cache[relative] = target
        return target

    def _is_file(self, relative):
        if not relative:
            return False
        target = self._resolve(relative)
        return target is not None and os.path.isfile(target)

    def _add(self, code, path, message, **extra):
        item = {
            "code": code,
            "level": LEVEL_BY_CODE[code],
            "path": path,
            "message": message,
        }
        item.update(extra)
        self.findings.append(item)

    def _sha(self, relative):
        """单次遍历内缓存文件哈希（不重复读同一文件）。"""
        if relative in self._sha_cache:
            return self._sha_cache[relative]
        digest = None
        target = self._resolve(relative)
        if target is not None:
            try:
                with open(target, "rb") as handle:
                    digest = hashlib.sha256(handle.read()).hexdigest()
            except OSError:
                digest = None
        self._sha_cache[relative] = digest
        return digest

    def _page(self, relative):
        """返回 ``(values, body, error)``；同一页只解析一次。"""
        if relative in self._page_cache:
            return self._page_cache[relative]
        target = self._resolve(relative)
        try:
            if target is None:
                raise OSError("页面路径越出项目根：%s" % relative)
            with open(target, "rb") as handle:
                text = handle.read().decode("utf-8-sig")
        except (OSError, UnicodeDecodeError) as error:
            result = (None, None, str(error))
        else:
            try:
                values, body = frontmatter.parse(text)
            except frontmatter.FrontmatterError as error:
                result = (None, None, str(error))
            else:
                result = (values, body, None)
        self._page_cache[relative] = result
        return result

    def _normalize_inside(self, relative):
        """把目标归一成根内项目相对路径；越界 / 空 / 盘符路径返回 ``None``。"""
        text = relative.replace("\\", "/")
        if text.startswith("/"):
            text = text.lstrip("/")
        if not text or (len(text) > 1 and text[1] == ":"):
            return None
        normalized = posixpath.normpath(text)
        if normalized in ("", ".", ".."):
            return None
        if normalized.startswith("../") or posixpath.isabs(normalized):
            return None
        return normalized

    @staticmethod
    def _path_key(value):
        """路径比较键：Windows 下大小写不敏感（``os.path.normcase``）。"""
        text = (value or "").strip().replace("\\", "/")
        if not text:
            return ""
        return os.path.normcase(posixpath.normpath(text))

    @staticmethod
    def _ignored_link(target):
        """纯锚点 / 外链 / 裸域名不是项目内文件链接。"""
        raw = target.strip().strip("<>").strip()
        if not raw:
            return True
        lowered = raw.lower()
        if lowered.startswith(EXTERNAL_PREFIXES) or "://" in raw:
            return True
        return lowered.startswith("www.")

    def _candidates(self, target, page_relative=None):
        """候选项目相对路径：项目相对、wiki 内、含链接页相对（+ .md 变体）。"""
        raw = target.strip().strip("<>").strip()
        raw = raw.split("#", 1)[0].strip()
        if not raw:
            return []
        lowered = raw.lower()
        if lowered.startswith(EXTERNAL_PREFIXES) or "://" in raw:
            return []
        if raw.startswith("/"):
            bases = [raw.lstrip("/")]
        else:
            bases = [raw, posixpath.join(WIKI_DIRECTORY, raw)]
            if page_relative:
                bases.append(posixpath.join(posixpath.dirname(page_relative), raw))
        candidates = []
        for base in bases:
            normalized = self._normalize_inside(base)
            if normalized is None:
                continue
            if normalized not in candidates:
                candidates.append(normalized)
            if not normalized.lower().endswith(".md"):
                markdown = normalized + ".md"
                if markdown not in candidates:
                    candidates.append(markdown)
        return candidates

    def _stem_hits(self, raw):
        stem = posixpath.basename(raw)
        if stem.lower().endswith(".md"):
            stem = stem[:-3]
        if not stem or "/" in raw:
            return []
        return self._stem_index.get(stem, [])

    def _resolve_wiki_page(self, target, page_relative=None):
        for candidate in self._candidates(target, page_relative):
            if self._path_key(candidate) in self._page_set:
                return candidate
        hits = self._stem_hits(target.strip().split("#", 1)[0].strip())
        return hits[0] if hits else None

    def _target_exists(self, target, page_relative=None):
        if self._resolve_wiki_page(target, page_relative) is not None:
            return True
        for candidate in self._candidates(target, page_relative):
            if self._is_file(candidate):
                return True
        return bool(self._stem_hits(target.strip().split("#", 1)[0].strip()))

    # ---- 扫描 -------------------------------------------------------------

    def run(self):
        self._check_schema()
        self._check_journal_pending()
        self._check_required_docs()

        self.rows = tsv.read_ledger(self.root)["rows"]

        self._collect_wiki_pages()
        self._check_ledger_paths()
        self._check_unregistered_files()
        self._check_duplicate_hashes()
        self._check_summary_pages()
        self._check_links()
        self._check_orphans()
        self._check_index()
        self._check_confidence()
        self._check_classification()
        self._check_unprocessed()

        return self._deduplicated_findings()

    def _deduplicated_findings(self):
        seen = set()
        result = []
        order = {code: position for position, code in enumerate(CODE_ORDER)}
        for finding in sorted(
            self.findings,
            key=lambda item: (order[item["code"]], item["path"], item["message"]),
        ):
            key = (finding["code"], finding["path"], finding["message"])
            if key in seen:
                continue
            seen.add(key)
            result.append(finding)
        return result

    # ---- 配置 / 标记 / 必需文件 ------------------------------------------

    def _check_schema(self):
        try:
            schema.load(self.root)
        except schema.SchemaError as error:
            code = "SCHEMA_MISSING" if error.code == "schema_missing" else "SCHEMA_INVALID"
            self._add(code, ".kb-schema.md", error.message)
        except fsops.OutsideRoot as error:
            self._add("SCHEMA_INVALID", ".kb-schema.md", str(error))

    def _check_journal_pending(self):
        # 只判断存在性；绝不 recover / 解析 / 改写（recover 会写盘）。
        if os.path.exists(self._abs(journal.JOURNAL_NAME)):
            self._add(
                "JOURNAL_PENDING",
                journal.JOURNAL_NAME,
                "存在未收尾的 journal，上次操作可能中断；体检不自动恢复",
            )

    def _check_required_docs(self):
        for relative in constants.LINT_REQUIRED_DOCS:
            if not self._is_file(relative):
                self._add("DOC_MISSING", relative, "缺少知识库必需文件：%s" % relative)

    # ---- 台账 vs 文件系统 -------------------------------------------------

    def _live_rows(self):
        """live 行（口径唯一出处 ``tsv.is_live_row``，与登记/索引一致）。"""
        return tsv.live_rows(self.rows)

    def _check_ledger_paths(self):
        for row in self._live_rows():
            relative = row["原文路径"].strip()
            if not relative:
                self._add(
                    "LEDGER_PATH_MISSING",
                    "",
                    "台账原文路径为空：%s" % row["标题"],
                )
                continue
            if not self._is_file(relative):
                self._add(
                    "LEDGER_PATH_MISSING",
                    relative,
                    "台账原文路径在盘上不存在：%s" % relative,
                )

    def _check_unregistered_files(self):
        registered = {
            self._path_key(row["原文路径"])
            for row in self.rows
            if row["原文路径"].strip()
        }
        unregistered = []
        for top in constants.LINT_TOP_DIRECTORIES:
            base = self._abs(top)
            if not os.path.isdir(base):
                continue
            for directory, dirnames, filenames in os.walk(base):
                dirnames.sort()
                for name in sorted(filenames):
                    full = os.path.join(directory, name)
                    relative = os.path.relpath(full, self.root).replace(os.sep, "/")
                    if self._is_skipped(relative):
                        continue
                    extension = os.path.splitext(name)[1].lower()
                    if extension not in constants.SUPPORTED_EXTENSIONS:
                        continue
                    if self._path_key(relative) in registered:
                        continue
                    unregistered.append(relative)
        for relative in sorted(unregistered):
            self._add(
                "FILE_UNREGISTERED",
                relative,
                "文件未被台账登记：%s" % relative,
            )

    def _is_skipped(self, relative):
        for prefix in constants.LINT_SKIP_PREFIXES:
            if relative == prefix or relative.startswith(prefix + "/"):
                return True
        return False

    # ---- 重复内容 ---------------------------------------------------------

    def _check_duplicate_hashes(self):
        live = self._live_rows()
        groups = []
        by_text_path = {}
        for position, row in enumerate(live):
            text_path = self._path_key(row["正文路径"])
            if text_path:
                by_text_path.setdefault(text_path, []).append(position)
        groups.extend(group for group in by_text_path.values() if len(group) > 1)

        by_sha = {}
        for position, row in enumerate(live):
            relative = row["原文路径"].strip()
            if not relative or not self._is_file(relative):
                continue
            digest = self._sha(relative)
            if digest:
                by_sha.setdefault(digest, []).append(position)
        groups.extend(group for group in by_sha.values() if len(group) > 1)

        parent = {}

        def find(node):
            parent.setdefault(node, node)
            while parent[node] != node:
                parent[node] = parent[parent[node]]
                node = parent[node]
            return node

        def union(left, right):
            root_left, root_right = find(left), find(right)
            if root_left != root_right:
                parent[root_right] = root_left

        for group in groups:
            for position in group[1:]:
                union(group[0], position)

        clusters = {}
        for position in parent:
            clusters.setdefault(find(position), []).append(position)
        for members in clusters.values():
            if len(members) < 2:
                continue
            paths = sorted(
                live[position]["原文路径"] or live[position]["正文路径"]
                for position in members
            )
            self._add(
                "DUP_HASH",
                paths[0],
                "重复内容（同正文路径或同文件哈希）：%s" % "、".join(paths),
                paths=paths,
            )

    # ---- 摘要页 -----------------------------------------------------------

    def _check_summary_pages(self):
        reported_unlinked = set()
        live = self._live_rows()
        live_by_path = {}
        for row in live:
            relative = row["原文路径"].strip()
            if relative:
                live_by_path.setdefault(self._path_key(relative), []).append(row)

        for row in live:
            digest = row["消化状态"]
            page = row["摘要页"].strip()
            page_exists = bool(page) and self._is_file(page)
            page_key = self._path_key(page)

            if digest == "已编译" and not page_exists:
                self._add(
                    "PAGE_MISSING",
                    page or row["原文路径"],
                    "消化状态为已编译，但摘要页不存在：%s" % (page or "（空）"),
                )

            if page_exists and digest not in ("已编译", "需复核"):
                reported_unlinked.add(page_key)
                self._add(
                    "PAGE_UNLINKED",
                    page,
                    "摘要页存在，但台账消化状态为 %s（未标已编译）：%s"
                    % (digest, page),
                )

            if page_exists and digest in ("已编译", "需复核"):
                self._check_page_stale(row, page)

        # source_path 指向另一条 live 行时才可能「路径不符」；指向归档前旧路径
        # （无 live 行）属正常契约行为（归档不改摘要页）。
        for page in self.pages:
            if not page.startswith("wiki/sources/"):
                continue
            values, _body, _error = self._page(page)
            if not values:
                continue
            source_path = values.get("source_path")
            if not isinstance(source_path, str) or not source_path:
                continue
            targets = live_by_path.get(self._path_key(source_path))
            if not targets:
                continue
            page_key = self._path_key(page)
            if any(self._path_key(row["摘要页"]) == page_key for row in targets):
                continue
            recorded = values.get("source_sha256")
            if isinstance(recorded, str) and recorded:
                if any(
                    self._is_file(row["原文路径"].strip())
                    and self._sha(row["原文路径"].strip()) == recorded
                    for row in targets
                ):
                    continue
            if page_key in reported_unlinked:
                continue
            reported_unlinked.add(page_key)
            self._add(
                "PAGE_UNLINKED",
                page,
                "摘要页 frontmatter 的 source_path 指向另一条 live 台账行，"
                "但本页不是其摘要页：%s" % source_path,
            )

    def _check_page_stale(self, row, page):
        relative = row["原文路径"].strip()
        if not relative or not self._is_file(relative):
            return  # 文件缺失由 LEDGER_PATH_MISSING 报，不重复报 stale
        values, _body, _error = self._page(page)
        if not values:
            return
        recorded = values.get("source_sha256")
        if not isinstance(recorded, str) or not recorded:
            return
        actual = self._sha(relative)
        if actual and recorded != actual:
            self._add(
                "PAGE_STALE",
                page,
                "摘要页 source_sha256 与当前文件哈希不一致（原文可能已变更）",
            )

    # ---- 链接 / 孤立页 ----------------------------------------------------

    def _iter_link_lines(self, body):
        in_fence = False
        for line in body.splitlines():
            stripped = line.lstrip()
            if stripped.startswith(FENCE_PREFIXES):
                in_fence = not in_fence
                continue
            if not in_fence:
                yield INLINE_CODE_RE.sub("", line)

    def _page_links(self, body):
        links = []
        for line in self._iter_link_lines(body):
            for match in WIKI_LINK_RE.finditer(line):
                target = match.group(1).split("|", 1)[0].strip()
                if target and not self._ignored_link(target):
                    links.append(target)
            for match in MARKDOWN_LINK_RE.finditer(line):
                if match.group(1) == "!":
                    continue
                target = match.group(2).strip()
                if target and not self._ignored_link(target):
                    links.append(target)
        return links

    def _page_source_refs(self, values):
        sources = values.get("sources") if values else None
        if sources is None:
            return []
        if isinstance(sources, list):
            return [str(value) for value in sources if str(value).strip()]
        if isinstance(sources, str) and sources.strip():
            return [sources]
        return []

    def _check_links(self):
        for page in self.pages:
            values, body, _error = self._page(page)
            if body is None:
                continue
            seen = set()
            for target in self._page_links(body):
                if target in seen:
                    continue
                seen.add(target)
                if not self._target_exists(target, page):
                    self._add(
                        "LINK_BROKEN",
                        page,
                        "链接目标不存在：%s" % target,
                    )

    def _check_orphans(self):
        referenced = set()
        for page in self.pages:
            values, body, _error = self._page(page)
            for target in self._page_links(body or ""):
                resolved = self._resolve_wiki_page(target, page)
                if resolved and resolved != page:
                    referenced.add(self._path_key(resolved))
            for source in self._page_source_refs(values):
                resolved = self._resolve_wiki_page(source, page)
                if resolved and resolved != page:
                    referenced.add(self._path_key(resolved))
        # 台账摘要页也是合法引用来源（index.md / log.md 不在 wiki/ 内，天然不算）。
        for row in self._live_rows():
            page = row["摘要页"].strip()
            normalized = self._normalize_inside(page) if page else None
            if normalized is None:
                continue
            key = self._path_key(normalized)
            if key in self._page_set:
                referenced.add(key)

        for page in self.pages:
            if self._path_key(page) in referenced:
                continue
            self._add(
                "ORPHAN_PAGE",
                page,
                "wiki 页面没有任何页面或台账引用",
            )

    # ---- 索引 / confidence / 密级 / 未处理 --------------------------------

    def _check_index(self):
        path = self._abs(constants.INDEX_NAME)
        if not os.path.isfile(path):
            self._add("INDEX_DRIFT", constants.INDEX_NAME, "index.md 不存在")
            return
        if index.is_drift(self.root, self.rows):
            self._add(
                "INDEX_DRIFT",
                constants.INDEX_NAME,
                "index.md 与台账渲染结果不一致（计数/条目/标题等；"
                "生成时间不参与），不自动重建",
            )

    def _collect_wiki_pages(self):
        pages = []
        base = self._abs(WIKI_DIRECTORY)
        if os.path.isdir(base):
            for directory, dirnames, filenames in os.walk(base):
                dirnames.sort()
                for name in sorted(filenames):
                    if not name.endswith(".md"):
                        continue
                    full = os.path.join(directory, name)
                    pages.append(
                        os.path.relpath(full, self.root).replace(os.sep, "/")
                    )
        self.pages = sorted(pages)
        # 与真实页面比较时统一走 ``_path_key``（Windows 大小写不敏感）；
        # 台账 ``摘要页`` 大小写与盘上不同时不误报 ORPHAN_PAGE。
        self._page_set = {self._path_key(page) for page in self.pages}
        self._stem_index = {}
        for page in self.pages:
            stem = posixpath.splitext(posixpath.basename(page))[0]
            self._stem_index.setdefault(stem, []).append(page)

    def _check_confidence(self):
        for page in self.pages:
            values, _body, error = self._page(page)
            if values is None:
                self.confidence_missing += 1
                self._add(
                    "CONFIDENCE_MISSING",
                    page,
                    "页面 frontmatter 无法解析，无法校验 confidence：%s" % error,
                )
                continue
            confidence = values.get("confidence")
            if confidence not in constants.CONFIDENCE_LEVELS:
                self.confidence_missing += 1
                self._add(
                    "CONFIDENCE_MISSING",
                    page,
                    "页面缺少或使用非法 confidence：%r" % (confidence,),
                )
                continue
            self.confidence_counts[confidence] += 1
            if confidence in ("AMBIGUOUS", "UNVERIFIED"):
                self.low_confidence_pages.append(page)

    def _check_classification(self):
        for row in self._live_rows():
            if row["密级"] in ("", "未标注"):
                self._add(
                    "CLASSIFICATION_MISSING",
                    row["原文路径"],
                    "台账密级未标注：%s" % row["标题"],
                )

    def _check_unprocessed(self):
        pending = [
            row
            for row in self._live_rows()
            if row["消化状态"] in constants.LINT_UNPROCESSED_STATUSES
        ]
        if not pending:
            return
        review = sum(1 for row in pending if row["消化状态"] == "需复核")
        manual = sum(1 for row in pending if row["消化状态"] == "需人工处理")
        ordered = sorted(
            pending, key=lambda row: (row["消化状态"], row["原文路径"])
        )
        items = [
            {
                "path": row["原文路径"],
                "status": row["消化状态"],
                "title": row["标题"],
            }
            for row in ordered[:UNPROCESSED_PREVIEW]
        ]
        self._add(
            "UNPROCESSED",
            "",
            "需复核 %d 条，需人工处理 %d 条（附前 %d 条）"
            % (review, manual, min(len(items), UNPROCESSED_PREVIEW)),
            items=items,
        )


def _confidence_data(linter):
    counts = {
        level: linter.confidence_counts[level]
        for level in constants.CONFIDENCE_LEVELS
    }
    counts["missing"] = linter.confidence_missing
    return {
        "confidence_counts": counts,
        "low_confidence_pages": list(linter.low_confidence_pages),
    }


def _confidence_text(linter):
    parts = [
        "%s=%d" % (level, linter.confidence_counts[level])
        for level in constants.CONFIDENCE_LEVELS
    ]
    parts.append("missing=%d" % linter.confidence_missing)
    return "confidence " + " ".join(parts)


def _text_output(findings, linter):
    lines = [
        "%s %s %s: %s" % (item["level"], item["code"], item["path"], item["message"])
        for item in findings
    ]
    if lines:
        sys.stdout.write("\n".join(lines) + "\n")
    sys.stdout.write(_confidence_text(linter) + "\n")
    sys.stdout.flush()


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

    linter = Linter(root)
    try:
        findings = linter.run()
    except tsv.LedgerError as error:
        return _failure(
            error.code,
            error.message,
            {"findings": linter.findings, "counts": _counts(linter.findings)},
            2,
        )
    except fsops.OutsideRoot as error:
        return _failure(
            "path_outside_root",
            str(error),
            {"findings": linter.findings, "counts": _counts(linter.findings)},
            1,
        )

    counts = _counts(findings)
    schema_failure = next(
        (
            finding
            for finding in findings
            if finding["code"] in ("SCHEMA_MISSING", "SCHEMA_INVALID")
        ),
        None,
    )
    if schema_failure is not None:
        # I1: schema 坏必须退出 2，不受 --fail-on 影响。
        code = (
            "schema_missing"
            if schema_failure["code"] == "SCHEMA_MISSING"
            else "schema_invalid"
        )
        message = "schema 校验失败：%s" % schema_failure["message"]
        if args.format == "text":
            # M1: text 模式只输出文本（含 code/message），不追加 JSON 信封。
            _text_output(findings, linter)
            sys.stdout.write("error %s : %s\n" % (code, message))
            sys.stdout.flush()
            return 2
        return _failure(
            code,
            message,
            {"findings": findings, "counts": counts, **_confidence_data(linter)},
            2,
        )

    if args.fail_on == "warning":
        failed = counts["error"] + counts["warning"] > 0
    else:
        failed = counts["error"] > 0

    if args.format == "text":
        _text_output(findings, linter)
        return 1 if failed else 0

    message = "体检完成：%d error / %d warning" % (counts["error"], counts["warning"])
    _emit(
        _success(
            message,
            {"findings": findings, "counts": counts, **_confidence_data(linter)},
        )
    )
    return 1 if failed else 0


def main(argv=None):
    """CLI 入口：未知异常也必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
