"""``lint_kb.py`` 机械体检（T015，FR-033 / FR-034，contracts/skill-cli.md §10）。

断言对象是 CLI 契约行为，不是实现细节：

- 输出信封 §0.2：``data.findings[]`` 每条至少有 ``code`` / ``level`` / ``path`` /
  ``message``；``data.counts`` 有 ``error`` / ``warning`` / 各 code 计数；
- data-model §12 的 15 行检查项逐一有正例（``SCHEMA_MISSING`` / ``SCHEMA_INVALID``
  是两条独立 code），级别不得升降；
- 干净库零 findings；
- ``--fail-on error``（缺省）只在有 error 时退出 1；``--fail-on warning`` 时
  warning 也算失败；参数非法退出 2；schema 坏仍输出 findings 信封而不是直接崩；
- **只读**：运行前后全树 SHA256 快照一致；``.kb-journal.json`` 存在时只报
  ``JOURNAL_PENDING``，绝不 recover / 改写；
- ``UNPROCESSED`` 只报数量并附前 20 条明细。

只依赖 Python 标准库。
"""

import contextlib
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
import unittest.mock

from scripts import archive_doc, create_page, delete_doc, lint_kb, register_docs
from scripts.lib import constants, frontmatter, fsops, index, tsv

GENERATED_AT = "2026-12-06T09:00:00+08:00"
JOURNAL_NAME = ".kb-journal.json"
DOC_REL = "raw/notes/测试文档.md"
DOC_CONTENT = "# 测试文档\n正文第一段。\n".encode("utf-8")
DOC_SHA = hashlib.sha256(DOC_CONTENT).hexdigest()
PAGE_REL = "wiki/sources/2026-03-12-测试文档.md"
TEMPLATE_REL = "工作区/_模板/文章.template.md"

SCHEMA_TEXT = (
    "# 知识库配置\n\n```json\n"
    + json.dumps({"kb_schema_version": 1, "limits": {}}, ensure_ascii=False)
    + "\n```\n"
)

ROW_DEFAULTS = {
    "标题": "测试文档",
    "类型": "其他",
    "来源": "收集",
    "日期": "2026-03-12",
    "文号": "",
    "发文机关": "",
    "业务条线/警种": "",
    "密级": "内部",
    "状态": "归档",
    "存放位置": "raw",
    "原文路径": DOC_REL,
    "正文路径": "",
    "摘要页": PAGE_REL,
    "消化状态": "已编译",
    "登记时间": "2026-03-12T09:00:00+08:00",
    "更新时间": "2026-03-12T09:00:00+08:00",
}


def _row(**overrides):
    values = dict(ROW_DEFAULTS)
    values.update(overrides)
    return values


def _page_text(
    confidence="EXTRACTED",
    source_path=DOC_REL,
    source_sha256=DOC_SHA,
    body="# 测试文档\n",
    sources=("台账.tsv",),
    include_confidence=True,
):
    values = {
        "type": "source",
        "title": "测试文档",
        "created": "2026-03-12",
        "updated": "2026-03-12",
        "sources": list(sources),
        "source_path": source_path,
        "source_sha256": source_sha256,
    }
    if include_confidence:
        values["confidence"] = confidence
    return frontmatter.render_document(values, body)


class LintTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pwk-lint-")
        self.root = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        self.write(".kb-schema.md", SCHEMA_TEXT.encode("utf-8"))
        self.write("AGENTS.md", "# AGENTS\n".encode("utf-8"))
        self.write("使用说明.md", "# 使用说明\n".encode("utf-8"))
        self.write(DOC_REL, DOC_CONTENT)
        # 模板目录不是登记对象，extension 命中 .md 也不得报 FILE_UNREGISTERED。
        self.write(TEMPLATE_REL, "# 模板\n".encode("utf-8"))
        self.write_text(PAGE_REL, _page_text())
        self.rows = [_row()]
        self.write_ledger(self.rows)

    # ---- 测试辅助 -------------------------------------------------

    def abspath(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def write(self, relative, data):
        path = self.abspath(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def write_text(self, relative, text):
        return self.write(relative, text.encode("utf-8"))

    def read(self, relative):
        with open(self.abspath(relative), "rb") as handle:
            return handle.read()

    def remove(self, relative):
        os.unlink(self.abspath(relative))

    def write_ledger(self, rows, rebuild_index=True):
        """写台账；``rebuild_index`` 时同步生成一致索引（保证只有被测项报警）。"""
        self.rows = list(rows)
        self.write(constants.LEDGER_NAME, tsv.render_rows(self.rows))
        if rebuild_index:
            self.write_text(
                constants.INDEX_NAME,
                index.render_index(self.rows, generated_at=GENERATED_AT),
            )

    def snapshot(self):
        """``{项目相对路径: sha256}``，用于只读断言。"""
        result = {}
        for base, _dirnames, filenames in os.walk(self.root):
            for name in filenames:
                path = os.path.join(base, name)
                relative = os.path.relpath(path, self.root).replace(os.sep, "/")
                with open(path, "rb") as handle:
                    result[relative] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def run_cli(self, module, argv):
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = module.main(list(argv))
        text = stdout.getvalue()
        payload = json.loads(text) if text.strip().startswith("{") else None
        return code, payload, text

    def write_json_input(self, payload):
        descriptor, path = tempfile.mkstemp(prefix="pwk-lint-input-", suffix=".json")
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
        self.addCleanup(os.unlink, path)
        return path

    def run_lint(self, *extra):
        stdout = io.StringIO()
        stderr = io.StringIO()
        argv = ["--root", self.root] + list(extra)
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = lint_kb.main(argv)
        return code, stdout.getvalue(), stderr.getvalue()

    def envelope(self, *extra):
        code, text, _stderr = self.run_lint(*extra)
        payload = json.loads(text) if text.strip() else None
        return code, payload

    def findings(self, *extra):
        _code, payload = self.envelope(*extra)
        return payload["data"]["findings"]

    def codes(self, *extra):
        return [finding["code"] for finding in self.findings(*extra)]


class CleanLibraryTest(LintTestBase):
    def test_fr_033_clean_library_has_zero_findings(self):
        """FR-033: 一致的知识库不应报出任何 findings。"""
        code, payload = self.envelope()
        self.assertEqual(0, code)
        self.assertTrue(payload["ok"])
        self.assertEqual([], payload["data"]["findings"])
        self.assertEqual(
            {"error": 0, "warning": 0, "by_code": {}},
            payload["data"]["counts"],
        )

    def test_envelope_findings_have_required_keys_and_counts(self):
        """契约 §10：每条 finding 至少 code/level/path/message，counts 可对账。"""
        self.write("raw/notes/额外.md", "# 额外\n".encode("utf-8"))
        _code, payload = self.envelope()
        findings = payload["data"]["findings"]
        self.assertTrue(findings)
        for finding in findings:
            for key in ("code", "level", "path", "message"):
                self.assertIn(key, finding)
            self.assertIn(finding["level"], ("error", "warning"))
        counts = payload["data"]["counts"]
        self.assertEqual(1, counts["by_code"]["FILE_UNREGISTERED"])
        self.assertEqual(1, counts["warning"])
        self.assertEqual(0, counts["error"])
        self.assertEqual({"error", "warning", "by_code"}, set(counts))
        self.assertEqual({"FILE_UNREGISTERED": 1}, counts["by_code"])


class SchemaCheckTest(LintTestBase):
    def test_fr_033_schema_missing_keeps_findings_but_exits_2(self):
        """I1: schema 缺失仍扫描其余项，但退出码无条件 2（不受 --fail-on 影响）。"""
        self.remove(".kb-schema.md")
        self.remove("AGENTS.md")
        code, payload = self.envelope("--fail-on", "warning")
        self.assertEqual(2, code)
        self.assertFalse(payload["ok"])
        self.assertEqual("schema_missing", payload["code"])
        findings = payload["data"]["findings"]
        found = {(item["code"], item["path"], item["level"]) for item in findings}
        self.assertIn(("SCHEMA_MISSING", ".kb-schema.md", "error"), found)
        self.assertIn(("DOC_MISSING", "AGENTS.md", "error"), found)
        self.assertEqual(len(findings), sum(payload["data"]["counts"]["by_code"].values()))

    def test_fr_033_schema_invalid_is_its_own_code(self):
        """I1: schema 坏（JSON 无法解析）报 SCHEMA_INVALID 并非 0 退出。"""
        self.write_text(".kb-schema.md", "# 知识库配置\n\n```json\n{坏}\n```\n")
        code, payload = self.envelope()
        self.assertEqual(2, code)
        self.assertFalse(payload["ok"])
        self.assertEqual("schema_invalid", payload["code"])
        codes = [item["code"] for item in payload["data"]["findings"]]
        self.assertIn("SCHEMA_INVALID", codes)
        self.assertNotIn("SCHEMA_MISSING", codes)

    def test_fr_033_schema_missing_text_format_prints_findings_then_exits_2(self):
        """I1/M1: --format text 只输出文本（含 code/message），不追加 JSON 信封。"""
        self.remove(".kb-schema.md")
        code, text, _stderr = self.run_lint("--format", "text")
        self.assertEqual(2, code)
        self.assertIn("SCHEMA_MISSING", text)
        self.assertIn("error", text)
        self.assertIn("schema_missing", text)
        self.assertFalse(
            any(line.startswith("{") for line in text.splitlines()),
            "text 模式不得混入 JSON 信封：\n%s" % text,
        )


class DocumentCheckTest(LintTestBase):
    def test_fr_033_doc_missing(self):
        """FR-033: AGENTS.md / 使用说明.md 缺失各报 DOC_MISSING。"""
        self.remove("AGENTS.md")
        self.remove("使用说明.md")
        findings = [item for item in self.findings() if item["code"] == "DOC_MISSING"]
        self.assertEqual(["AGENTS.md", "使用说明.md"], sorted(item["path"] for item in findings))

    def test_fr_033_ledger_path_missing(self):
        """FR-033: 台账原文路径在盘上不存在（且状态非已删除）报 LEDGER_PATH_MISSING。"""
        self.remove(DOC_REL)
        findings = [item for item in self.findings() if item["code"] == "LEDGER_PATH_MISSING"]
        self.assertEqual(1, len(findings))
        self.assertEqual(DOC_REL, findings[0]["path"])
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_empty_ledger_path_is_missing(self):
        """M2: live 行原文路径为空 ⇒ LEDGER_PATH_MISSING error（path 为空串）。"""
        self.write_ledger(
            [_row(标题="空路径", 原文路径="", 摘要页="", 消化状态="已登记")]
        )
        findings = [item for item in self.findings() if item["code"] == "LEDGER_PATH_MISSING"]
        self.assertEqual(1, len(findings))
        self.assertEqual("", findings[0]["path"])
        self.assertEqual("error", findings[0]["level"])

    @unittest.skipUnless(sys.platform == "win32", "Windows 大小写不敏感才可验证")
    def test_fr_033_ledger_path_case_insensitive_on_windows(self):
        """M4: 台账路径比较用 normcase；大小写不同的同一文件不算未登记。"""
        self.remove(DOC_REL)
        self.write("raw/notes/CaseTest.md", "# Case\n".encode("utf-8"))
        self.write_ledger(
            [
                _row(
                    标题="Case",
                    原文路径="raw/notes/casetest.md",
                    摘要页="",
                    消化状态="已登记",
                )
            ]
        )
        codes = self.codes()
        self.assertNotIn("LEDGER_PATH_MISSING", codes)
        self.assertNotIn("FILE_UNREGISTERED", codes)

    def test_fr_033_deleted_row_missing_file_is_not_reported(self):
        """FR-033: 状态=已删除 的行不参与 LEDGER_PATH_MISSING。"""
        self.write_ledger(
            [
                _row(
                    状态="已删除",
                    存放位置="回收站",
                    原文路径="raw/_回收站/20261206/旧文件.md",
                    摘要页="",
                    消化状态="已登记",
                )
            ]
        )
        codes = self.codes()
        self.assertNotIn("LEDGER_PATH_MISSING", codes)
        self.assertNotIn("PAGE_MISSING", codes)

    def test_fr_033_recycle_row_with_archived_status_is_not_live(self):
        """状态=归档 但原文路径在回收站前缀下，不算 live（不报路径缺失）。"""
        self.write_ledger(
            [
                _row(
                    状态="归档",
                    存放位置="回收站",
                    原文路径="raw/_回收站/20261206/归档旧文件.md",
                    摘要页="",
                    消化状态="已登记",
                )
            ]
        )
        self.assertNotIn("LEDGER_PATH_MISSING", self.codes())

    @unittest.skipUnless(sys.platform == "win32", "大小写不敏感只在 Windows 成立")
    def test_fr_033_recycle_prefix_is_case_insensitive_on_windows(self):
        self.write_ledger(
            [
                _row(
                    标题="小写回收站",
                    状态="归档",
                    存放位置="回收站",
                    原文路径="raw/_回收站/20261206/小写.md",
                    摘要页="",
                    消化状态="已登记",
                ),
                _row(
                    标题="大写回收站",
                    状态="归档",
                    存放位置="回收站",
                    原文路径="Raw/_回收站/20261206/大写.md",
                    摘要页="",
                    消化状态="已登记",
                ),
            ]
        )
        self.assertNotIn("LEDGER_PATH_MISSING", self.codes())

    def test_fr_033_file_unregistered_warning(self):
        """FR-033: raw/、工作区/ 下支持格式且无台账行 ⇒ FILE_UNREGISTERED warning。"""
        self.write("raw/documents/方案计划/2026/未登记.md", "# 未登记\n".encode("utf-8"))
        findings = [item for item in self.findings() if item["code"] == "FILE_UNREGISTERED"]
        self.assertEqual(1, len(findings))
        self.assertEqual("raw/documents/方案计划/2026/未登记.md", findings[0]["path"])
        self.assertEqual("warning", findings[0]["level"])

    def test_fr_033_recycle_bin_and_template_are_not_unregistered(self):
        """FR-033: raw/_回收站/ 与 工作区/_模板/ 不算未登记文件。"""
        self.write("raw/_回收站/20261206/旧.md", "# 旧\n".encode("utf-8"))
        self.write("工作区/_模板/方案.template.md", "# 模板\n".encode("utf-8"))
        self.assertNotIn("FILE_UNREGISTERED", self.codes())

    def test_fr_033_dup_hash_same_text_path(self):
        """FR-033: 两行 正文路径 相同 ⇒ DUP_HASH error，同组只报一次。"""
        self.write("raw/notes/乙.md", "# 乙\n".encode("utf-8"))
        self.write_ledger(
            [
                _row(标题="甲", 原文路径=DOC_REL, 摘要页="", 消化状态="已登记", 正文路径=".kb-text/abc.txt"),
                _row(标题="乙", 原文路径="raw/notes/乙.md", 摘要页="", 消化状态="已登记", 正文路径=".kb-text/abc.txt"),
            ]
        )
        findings = [item for item in self.findings() if item["code"] == "DUP_HASH"]
        self.assertEqual(1, len(findings))
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_dup_hash_same_real_file_content(self):
        """FR-033: 真实文件哈希相同（正文路径不同）也报 DUP_HASH，同 sha 只报一组。"""
        self.write("raw/notes/副本.md", DOC_CONTENT)
        self.write_ledger(
            [
                _row(标题="甲", 原文路径=DOC_REL, 摘要页="", 消化状态="已登记"),
                _row(标题="副本", 原文路径="raw/notes/副本.md", 摘要页="", 消化状态="已登记"),
            ]
        )
        findings = [item for item in self.findings() if item["code"] == "DUP_HASH"]
        self.assertEqual(1, len(findings))
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_deleted_rows_do_not_take_part_in_dup_hash(self):
        """I3: 已删除行（含回收站文件）不参与 DUP_HASH；重新登记同文件不误报。"""
        old = "raw/_回收站/20261206/测试文档.md"
        self.write(old, DOC_CONTENT)
        self.write_ledger(
            [
                _row(标题="甲", 原文路径=DOC_REL, 摘要页="", 消化状态="已登记"),
                _row(
                    标题="旧版",
                    状态="已删除",
                    存放位置="回收站",
                    原文路径=old,
                    摘要页="",
                    消化状态="已登记",
                ),
            ]
        )
        self.assertNotIn("DUP_HASH", self.codes())

    def test_fr_033_deleted_rows_do_not_count_as_unprocessed(self):
        """I3: 已删除行即使消化状态=需复核，也不计入 UNPROCESSED。"""
        self.write_ledger(
            [
                _row(
                    状态="已删除",
                    存放位置="回收站",
                    原文路径="raw/_回收站/20261206/旧文件.md",
                    摘要页="",
                    消化状态="需复核",
                )
            ]
        )
        self.assertNotIn("UNPROCESSED", self.codes())


class PageCheckTest(LintTestBase):
    def test_fr_033_page_missing_when_compiled_without_page(self):
        """FR-033: 消化=已编译但摘要页不存在 ⇒ PAGE_MISSING error。"""
        self.write_ledger([_row(摘要页="wiki/sources/不存在.md")])
        findings = [item for item in self.findings() if item["code"] == "PAGE_MISSING"]
        self.assertEqual(1, len(findings))
        self.assertEqual("wiki/sources/不存在.md", findings[0]["path"])
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_page_unlinked_when_digest_not_compiled(self):
        """FR-033: 摘要页存在但台账未标已编译 ⇒ PAGE_UNLINKED error。"""
        self.write_ledger([_row(消化状态="需人工处理")])
        findings = [item for item in self.findings() if item["code"] == "PAGE_UNLINKED"]
        self.assertEqual(1, len(findings))
        self.assertEqual(PAGE_REL, findings[0]["path"])
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_page_needs_review_is_stale_not_unlinked(self):
        """FR-033: 再登记后 消化=需复核但摘要页保留 ⇒ 只报 PAGE_STALE。"""
        self.write(DOC_REL, "# 测试文档\n正文已更新。\n".encode("utf-8"))
        self.write_ledger([_row(消化状态="需复核")])
        findings = self.findings()
        codes = [item["code"] for item in findings]
        self.assertIn("PAGE_STALE", codes)
        self.assertNotIn("PAGE_UNLINKED", codes)

    def test_fr_033_page_stale_sha_mismatch(self):
        """FR-033: 摘要页 source_sha256 与真实文件哈希不同 ⇒ PAGE_STALE warning。"""
        self.write_text(PAGE_REL, _page_text(source_sha256="0" * 64))
        findings = [item for item in self.findings() if item["code"] == "PAGE_STALE"]
        self.assertEqual(1, len(findings))
        self.assertEqual(PAGE_REL, findings[0]["path"])
        self.assertEqual("warning", findings[0]["level"])

    def test_fr_033_stale_not_reported_when_source_file_missing(self):
        """FR-033: 原文文件缺失时只报 LEDGER_PATH_MISSING，不重复报 PAGE_STALE。"""
        self.remove(DOC_REL)
        codes = self.codes()
        self.assertIn("LEDGER_PATH_MISSING", codes)
        self.assertNotIn("PAGE_STALE", codes)

    def test_fr_033_archived_page_old_source_path_is_not_unlinked(self):
        """C1: 归档后 source_path 仍是归档前旧路径（无 live 行）⇒ 不报 PAGE_UNLINKED。"""
        self.write_text(PAGE_REL, _page_text(source_path="工作区/2026/测试文档.md"))
        self.assertNotIn("PAGE_UNLINKED", self.codes())

    def test_fr_033_source_path_pointing_to_another_live_row_is_unlinked(self):
        """C1: 摘要页 source_path 指向另一条 live 行 ⇒ PAGE_UNLINKED error。"""
        other = "raw/notes/另一条.md"
        self.write(other, "# 另一条\n内容不同。\n".encode("utf-8"))
        self.write_text(PAGE_REL, _page_text(source_path=other))
        self.write_ledger(
            [
                _row(标题="甲", 原文路径=DOC_REL, 摘要页=PAGE_REL, 消化状态="已编译"),
                _row(
                    标题="乙",
                    原文路径=other,
                    摘要页="",
                    消化状态="已登记",
                ),
            ]
        )
        findings = [item for item in self.findings() if item["code"] == "PAGE_UNLINKED"]
        self.assertEqual(1, len(findings))
        self.assertEqual(PAGE_REL, findings[0]["path"])
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_source_path_sha_matching_other_live_row_is_not_unlinked(self):
        """C1: source_path 指向另一条 live 行、但 sha 与该行真实文件一致 ⇒ 不报。"""
        other = "raw/notes/另一条.md"
        other_content = "# 另一条\n内容不同。\n".encode("utf-8")
        self.write(other, other_content)
        other_sha = hashlib.sha256(other_content).hexdigest()
        self.write_text(PAGE_REL, _page_text(source_path=other, source_sha256=other_sha))
        self.write_ledger(
            [
                _row(标题="甲", 原文路径=DOC_REL, 摘要页=PAGE_REL, 消化状态="已编译"),
                _row(
                    标题="乙",
                    原文路径=other,
                    摘要页="",
                    消化状态="已登记",
                ),
            ]
        )
        self.assertNotIn("PAGE_UNLINKED", self.codes())

    def test_fr_033_link_broken_wiki_and_markdown(self):
        """FR-033: [[...]] 与相对 Markdown 链接指向不存在页面 ⇒ LINK_BROKEN error。"""
        body = (
            "# 测试文档\n\n"
            "- 主题：[[topics/不存在主题]]\n"
            "- 别名写法：[[topics/也不存在|别名]]\n"
            "- Markdown：[坏链](topics/不存在.md)\n"
            "- 正常：[自身](2026-03-12-测试文档.md)\n"
        )
        self.write_text(PAGE_REL, _page_text(body=body))
        findings = [item for item in self.findings() if item["code"] == "LINK_BROKEN"]
        self.assertEqual(3, len(findings))
        self.assertTrue(all(item["level"] == "error" for item in findings))
        self.assertTrue(all(item["path"] == PAGE_REL for item in findings))

    def test_fr_033_link_resolution_accepts_existing_targets(self):
        """FR-033: 项目相对路径、wiki 同名 stem 都能解析，不误报。"""
        self.write_text(
            "wiki/topics/反诈.md",
            frontmatter.render_document(
                {
                    "type": "topic",
                    "title": "反诈",
                    "created": "2026-03-12",
                    "updated": "2026-03-12",
                    "confidence": "INFERRED",
                    "sources": ["sources/2026-03-12-测试文档"],
                },
                "# 反诈\n\n- 来源：[[sources/2026-03-12-测试文档]]\n",
            ),
        )
        body = (
            "# 测试文档\n\n"
            "- 同名 stem：[[反诈]]\n"
            "- 项目相对：[[wiki/topics/反诈.md]]\n"
        )
        self.write_text(PAGE_REL, _page_text(body=body))
        self.assertNotIn("LINK_BROKEN", self.codes())

    def test_fr_033_pure_anchor_links_are_not_broken(self):
        """I4: 纯锚点（[[#小节]] / [x](#小节)）合法，不报 LINK_BROKEN。"""
        body = "# 测试文档\n\n- [[#核心观点]]\n- [跳到小节](#核心观点)\n"
        self.write_text(PAGE_REL, _page_text(body=body))
        self.assertNotIn("LINK_BROKEN", self.codes())

    def test_fr_033_external_links_are_not_broken(self):
        """I4: 外链（https / mailto / javascript / 裸 www.）不当作项目内链接。"""
        body = (
            "# 测试文档\n\n"
            "- [官网](https://example.com/a)\n"
            "- [邮件](mailto:someone@example.com)\n"
            "- [脚本](javascript:void(0))\n"
            "- [裸域名](www.example.com)\n"
        )
        self.write_text(PAGE_REL, _page_text(body=body))
        self.assertNotIn("LINK_BROKEN", self.codes())

    def test_fr_033_inline_code_links_are_not_broken(self):
        """I4: 行内反引号代码里的链接只是示例，不报 LINK_BROKEN。"""
        body = (
            "# 测试文档\n\n"
            "- 写法示例：`[[topics/不存在]]`\n"
            "- 写法示例：`[坏链](topics/不存在.md)`\n"
        )
        self.write_text(PAGE_REL, _page_text(body=body))
        self.assertNotIn("LINK_BROKEN", self.codes())

    def test_fr_033_orphan_page_warning(self):
        """FR-033: 无任何页面/台账引用的 wiki 页 ⇒ ORPHAN_PAGE warning。"""
        self.write_text(
            "wiki/topics/孤立.md",
            frontmatter.render_document(
                {
                    "type": "topic",
                    "title": "孤立",
                    "created": "2026-03-12",
                    "updated": "2026-03-12",
                    "confidence": "INFERRED",
                    "sources": ["台账.tsv"],
                },
                "# 孤立\n",
            ),
        )
        findings = [item for item in self.findings() if item["code"] == "ORPHAN_PAGE"]
        self.assertEqual(1, len(findings))
        self.assertEqual("wiki/topics/孤立.md", findings[0]["path"])
        self.assertEqual("warning", findings[0]["level"])

    def test_fr_033_ledger_linked_page_is_not_orphan(self):
        """FR-033: 台账 摘要页 指向的页面不算孤立。"""
        self.assertNotIn("ORPHAN_PAGE", self.codes())

    @unittest.skipUnless(sys.platform == "win32", "Windows 大小写不敏感才可验证")
    def test_fr_033_ledger_summary_page_case_insensitive_on_windows(self):
        """M4: 台账 摘要页 大小写与盘上不同 ⇒ 不得误报 ORPHAN_PAGE。"""
        self.write_ledger(
            [_row(摘要页="wiki/sources/2026-03-12-测试文档.MD")]
        )
        codes = self.codes()
        self.assertNotIn("ORPHAN_PAGE", codes)
        self.assertIn(PAGE_REL, self.snapshot())

    def test_fr_033_confidence_missing(self):
        """FR-033: frontmatter 缺 confidence ⇒ CONFIDENCE_MISSING error。"""
        self.write_text(PAGE_REL, _page_text(include_confidence=False))
        findings = [item for item in self.findings() if item["code"] == "CONFIDENCE_MISSING"]
        self.assertEqual(1, len(findings))
        self.assertEqual(PAGE_REL, findings[0]["path"])
        self.assertEqual("error", findings[0]["level"])

    def test_fr_033_confidence_invalid(self):
        """FR-033: confidence 不在闭集 ⇒ CONFIDENCE_MISSING error。"""
        self.write_text(PAGE_REL, _page_text(confidence="PROBABLY"))
        codes = self.codes()
        self.assertIn("CONFIDENCE_MISSING", codes)


class ConfidenceStatsTest(LintTestBase):
    """FR-033：体检输出置信度分布与低置信度页面清单。"""

    LOW_AMBIGUOUS = "wiki/sources/2026-03-12-ambiguous.md"
    LOW_UNVERIFIED = "wiki/sources/2026-03-12-unverified.md"

    def _write_all_levels(self):
        # 基础夹具已有一个 EXTRACTED 页面（PAGE_REL）。
        self.write_text(
            "wiki/sources/2026-03-12-inferred.md",
            _page_text(confidence="INFERRED"),
        )
        self.write_text(self.LOW_AMBIGUOUS, _page_text(confidence="AMBIGUOUS"))
        self.write_text(self.LOW_UNVERIFIED, _page_text(confidence="UNVERIFIED"))
        self.write_text(
            "wiki/sources/2026-03-12-missing.md",
            _page_text(include_confidence=False),
        )

    def test_fr_033_confidence_counts_and_low_confidence_pages(self):
        self._write_all_levels()

        _code, payload = self.envelope()
        data = payload["data"]
        self.assertEqual(
            {
                "EXTRACTED": 1,
                "INFERRED": 1,
                "AMBIGUOUS": 1,
                "UNVERIFIED": 1,
                "missing": 1,
            },
            data["confidence_counts"],
        )
        self.assertEqual(
            [self.LOW_AMBIGUOUS, self.LOW_UNVERIFIED],
            data["low_confidence_pages"],
        )

    def test_fr_033_confidence_stats_in_text_format(self):
        self._write_all_levels()

        _code, text, _stderr = self.run_lint("--format", "text")

        self.assertIn(
            "confidence EXTRACTED=1 INFERRED=1 AMBIGUOUS=1 UNVERIFIED=1 missing=1",
            text,
        )

    def test_fr_033_schema_failure_keeps_confidence_stats(self):
        self.remove(".kb-schema.md")

        code, payload = self.envelope()

        self.assertEqual(2, code)
        self.assertEqual(
            {
                "EXTRACTED": 1,
                "INFERRED": 0,
                "AMBIGUOUS": 0,
                "UNVERIFIED": 0,
                "missing": 0,
            },
            payload["data"]["confidence_counts"],
        )
        self.assertEqual([], payload["data"]["low_confidence_pages"])


class IndexAndLedgerCheckTest(LintTestBase):
    def test_fr_033_index_drift_warning(self):
        """FR-033: index.md 计数与台账不一致 ⇒ INDEX_DRIFT warning。"""
        self.write_text(constants.INDEX_NAME, "# 知识库索引\n\n| 文档总数 | 0 |\n")
        findings = [item for item in self.findings() if item["code"] == "INDEX_DRIFT"]
        self.assertEqual(1, len(findings))
        self.assertEqual("warning", findings[0]["level"])

    def test_fr_033_index_drift_with_valid_generated_at(self):
        """I5: 生成时间合法但计数被改 ⇒ INDEX_DRIFT（整份渲染比对）。"""
        rendered = index.render_index(self.rows, generated_at=GENERATED_AT)
        tampered = rendered.replace("| 文档总数 | 1 |", "| 文档总数 | 0 |")
        self.assertNotEqual(rendered, tampered)
        self.write_text(constants.INDEX_NAME, tampered)
        findings = [item for item in self.findings() if item["code"] == "INDEX_DRIFT"]
        self.assertEqual(1, len(findings))
        self.assertEqual("warning", findings[0]["level"])

    def test_fr_033_index_missing_is_drift(self):
        """FR-033: index.md 缺失也报 INDEX_DRIFT（不自动重建）。"""
        self.remove(constants.INDEX_NAME)
        self.assertIn("INDEX_DRIFT", self.codes())

    def test_fr_033_classification_missing_warning(self):
        """FR-033: 台账 密级=未标注 ⇒ CLASSIFICATION_MISSING warning。"""
        self.write_ledger([_row(密级="未标注")])
        findings = [item for item in self.findings() if item["code"] == "CLASSIFICATION_MISSING"]
        self.assertEqual(1, len(findings))
        self.assertEqual(DOC_REL, findings[0]["path"])
        self.assertEqual("warning", findings[0]["level"])

    def test_fr_033_unprocessed_reports_count_and_first_20(self):
        """FR-033: 需复核/需人工处理行只报数量并附前 20 条明细。"""
        rows = []
        for number in range(21):
            relative = "raw/notes/待复核-%02d.md" % number
            self.write(relative, ("# %d\n" % number).encode("utf-8"))
            rows.append(
                _row(
                    标题="待复核-%02d" % number,
                    原文路径=relative,
                    摘要页="",
                    消化状态="需复核",
                )
            )
        self.write_ledger(rows)
        findings = [item for item in self.findings() if item["code"] == "UNPROCESSED"]
        self.assertEqual(1, len(findings))
        self.assertEqual("warning", findings[0]["level"])
        self.assertEqual(20, len(findings[0]["items"]))
        self.assertIn("21", findings[0]["message"])


class ArchiveIntegrationTest(LintTestBase):
    def test_fr_033_compile_then_archive_is_clean(self):
        """C1/I5: create_page 编译 → archive_doc 归档 → lint 0 error 0 warning。"""
        parent = self.root
        integration = os.path.join(parent, "integration")
        os.makedirs(integration)
        self.root = integration
        try:
            self.write(".kb-schema.md", SCHEMA_TEXT.encode("utf-8"))
            self.write("AGENTS.md", "# AGENTS\n".encode("utf-8"))
            self.write("使用说明.md", "# 使用说明\n".encode("utf-8"))
            source = "工作区/2026/通知.md"
            content = "# 通知\n正文。\n".encode("utf-8")
            self.write(source, content)
            self.write_ledger(
                [
                    _row(
                        标题="通知",
                        类型="方案",
                        来源="本人撰写",
                        状态="草稿",
                        存放位置="工作区",
                        原文路径=source,
                        摘要页="",
                        消化状态="已登记",
                    )
                ]
            )
            payload = {
                "title": "通知",
                "source_path": source,
                "source_sha256": hashlib.sha256(content).hexdigest(),
                "confidence": "EXTRACTED",
                "sections": {
                    "基本信息": "通知基本信息。",
                    "核心观点": "核心观点。",
                    "关键概念": "关键概念。",
                    "关联": "暂无关联。",
                    "原文摘录": "原文摘录。",
                    "不同说法": "无。",
                    "待核实": "无。",
                },
            }
            input_path = self.write_json_input(payload)
            code, envelope, _text = self.run_cli(
                create_page,
                ["--root", self.root, "--kind", "source", "--input", input_path],
            )
            self.assertEqual(0, code, envelope)
            page = envelope["data"]["path"]

            code, envelope, _text = self.run_cli(
                archive_doc,
                ["--root", self.root, "--path", source, "--category", "方案计划"],
            )
            self.assertEqual(0, code, envelope)

            code, envelope = self.envelope()
            self.assertEqual(0, code, envelope)
            self.assertEqual([], envelope["data"]["findings"])
            self.assertEqual(
                {"error": 0, "warning": 0, "by_code": {}},
                envelope["data"]["counts"],
            )
            rows = tsv.read_ledger(self.root)["rows"]
            self.assertEqual(1, len(rows))
            self.assertEqual("raw/documents/方案计划/2026/通知.md", rows[0]["原文路径"])
            self.assertEqual(page, rows[0]["摘要页"])
            self.assertEqual("已编译", rows[0]["消化状态"])
        finally:
            self.root = parent

    def test_fr_033_real_soft_delete_then_reregister_is_not_dup_hash(self):
        """I3: 真实 delete_doc 软删 → 原文件重新登记 → lint 不报 DUP_HASH。"""
        code, envelope, _text = self.run_cli(
            delete_doc, ["--root", self.root, "--path", DOC_REL, "--yes"]
        )
        self.assertEqual(0, code, envelope)
        self.assertFalse(os.path.exists(self.abspath(DOC_REL)))

        self.write(DOC_REL, DOC_CONTENT)
        code, envelope, _text = self.run_cli(
            register_docs, ["--root", self.root, "--paths", DOC_REL]
        )
        self.assertEqual(0, code, envelope)

        rows = tsv.read_ledger(self.root)["rows"]
        self.assertEqual(2, len(rows))
        self.assertEqual(1, sum(1 for row in rows if row["状态"] == "已删除"))
        self.assertNotIn("DUP_HASH", self.codes())


class JournalAndReadOnlyTest(LintTestBase):
    def test_fr_033_journal_pending_without_touching_it(self):
        """FR-033: .kb-journal.json 存在 ⇒ JOURNAL_PENDING error，绝不 recover/改写。"""
        payload = b'{"version":1,"state":"prepared","op":"compile","entries":[]}\n'
        self.write(JOURNAL_NAME, payload)
        before = self.snapshot()
        code, envelope = self.envelope()
        self.assertEqual(1, code)
        self.assertIn("JOURNAL_PENDING", [item["code"] for item in envelope["data"]["findings"]])
        self.assertEqual(before, self.snapshot())
        self.assertEqual(payload, self.read(JOURNAL_NAME))

    def test_fr_034_outside_root_failure_keeps_collected_findings(self):
        """M5: 读台账越界 ⇒ path_outside_root 退出 1，已收集 findings 保留在信封。"""
        self.remove("AGENTS.md")
        with unittest.mock.patch.object(
            lint_kb.tsv,
            "read_ledger",
            side_effect=fsops.OutsideRoot("台账越界：台账.tsv"),
        ):
            code, payload = self.envelope()
        self.assertEqual(1, code, payload)
        self.assertFalse(payload["ok"])
        self.assertEqual("path_outside_root", payload["code"])
        codes = [item["code"] for item in payload["data"]["findings"]]
        self.assertIn("DOC_MISSING", codes)
        self.assertEqual(
            len(payload["data"]["findings"]),
            payload["data"]["counts"]["error"] + payload["data"]["counts"]["warning"],
        )

    def test_early_exit_envelopes_omit_confidence_stats(self):
        """M-4: LedgerError / OutsideRoot 早退信封省略置信度统计。

        锁定契约 §10 的早退口径：只保留已收集的 findings/counts，
        不输出 confidence_counts / low_confidence_pages。
        """
        cases = (
            (
                "ledger_invalid",
                tsv.LedgerError("ledger_invalid", "台账坏了"),
                2,
            ),
            (
                "path_outside_root",
                fsops.OutsideRoot("台账越界：台账.tsv"),
                1,
            ),
        )
        for label, error, expected_code in cases:
            with self.subTest(label=label):
                with unittest.mock.patch.object(
                    lint_kb.tsv, "read_ledger", side_effect=error
                ):
                    code, payload = self.envelope()
                self.assertEqual(expected_code, code, payload)
                self.assertFalse(payload["ok"])
                data = payload["data"]
                self.assertIn("findings", data)
                self.assertIn("counts", data)
                self.assertNotIn("confidence_counts", data)
                self.assertNotIn("low_confidence_pages", data)

    def test_fr_034_full_tree_sha256_unchanged(self):
        """FR-034: 体检只读——全树 SHA256 前后一致（含 journal / 坏页面）。"""
        self.write("raw/notes/额外.md", "# 额外\n".encode("utf-8"))
        self.write_text(PAGE_REL, _page_text(include_confidence=False, body="[[topics/坏链]]\n"))
        self.write(constants.INDEX_NAME, "# 漂移\n".encode("utf-8"))
        self.write(JOURNAL_NAME, b"not-json\n")
        before = self.snapshot()
        code, _payload = self.envelope("--fail-on", "warning")
        self.assertEqual(1, code)
        self.assertEqual(before, self.snapshot())


class FailOnAndCliTest(LintTestBase):
    def _warning_only(self):
        self.write_ledger([_row(密级="未标注")])

    def test_fr_033_default_fail_on_error_ignores_warnings(self):
        """FR-033: 缺省 --fail-on error，只有 warning 时退出 0。"""
        self._warning_only()
        code, payload = self.envelope()
        self.assertEqual(0, code)
        self.assertGreater(payload["data"]["counts"]["warning"], 0)
        self.assertEqual(0, payload["data"]["counts"]["error"])

    def test_fr_033_fail_on_warning_exits_1(self):
        """FR-033: --fail-on warning 时 warning 也算失败（退出 1）。"""
        self._warning_only()
        code, _payload = self.envelope("--fail-on", "warning")
        self.assertEqual(1, code)

    def test_fr_033_error_exits_1_under_both_thresholds(self):
        """FR-033: 有 error 时两档阈值都退出 1。"""
        self.write_text(PAGE_REL, _page_text(body="[[topics/坏链]]\n"))
        self.assertEqual(1, self.envelope()[0])
        self.assertEqual(1, self.envelope("--fail-on", "warning")[0])

    def test_fr_033_clean_library_exits_0_under_both_thresholds(self):
        """FR-033: 干净库在两档阈值下都退出 0。"""
        self.assertEqual(0, self.envelope()[0])
        self.assertEqual(0, self.envelope("--fail-on", "warning")[0])

    def test_fr_033_bad_fail_on_value_is_usage_error(self):
        """契约 §0.4：--fail-on 非法 ⇒ usage_error 退出 2。"""
        code, payload = self.envelope("--fail-on", "info")
        self.assertEqual(2, code)
        self.assertEqual("usage_error", payload["code"])
        self.assertFalse(payload["ok"])

    def test_fr_033_bad_format_value_is_usage_error(self):
        """契约 §0.4：--format 非法 ⇒ usage_error 退出 2。"""
        code, payload = self.envelope("--format", "xml")
        self.assertEqual(2, code)
        self.assertEqual("usage_error", payload["code"])

    def test_fr_033_root_missing(self):
        """契约 §0.4：--root 不存在 ⇒ root_missing 退出 1。"""
        stdout = io.StringIO()
        argv = ["--root", os.path.join(self.root, "不存在")]
        with contextlib.redirect_stdout(stdout):
            code = lint_kb.main(argv)
        payload = json.loads(stdout.getvalue())
        self.assertEqual(1, code)
        self.assertEqual("root_missing", payload["code"])

    def test_fr_033_text_format_one_line_per_finding(self):
        """契约 §10：--format text 一行一项 ``level code path: message``。"""
        self.write_text(PAGE_REL, _page_text(body="[[topics/坏链]]\n"))
        code, text, _stderr = self.run_lint("--format", "text")
        self.assertEqual(1, code)
        lines = [line for line in text.splitlines() if line.strip()]
        stats = [line for line in lines if line.startswith("confidence ")]
        self.assertEqual(1, len(stats), text)
        for line in lines:
            if line.startswith("confidence "):
                continue
            self.assertRegex(line, r"^(error|warning) [A-Z_]+ .*: .+$")
        self.assertTrue(any(line.startswith("error LINK_BROKEN ") for line in lines))


if __name__ == "__main__":
    unittest.main()
