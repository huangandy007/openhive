"""技能包结构与共享库护栏（T001）。

断言对象是「包结构 + 共享库行为」，不是文案措辞：

- FR-043：包 < 80 文件、< 2MB；LICENSE 为 MIT 全文；NOTICE 有上游三要素；
  不出现 v1 非目标目录；
- FR-042：SKILL.md 与发布材料（LICENSE / NOTICE / references/发布与回滚.md）齐全；
- FR-039：``scripts/**/*.py`` 不 import 网络模块；
- SKILL.md frontmatter 精确 ``name`` / ``description`` 两键；
- ``references/`` 精确 10 份且每份首行是一级标题；
- ``constants.py`` 的列 / 目录 / 文件 / 上限口径；
- ``fsops`` 的 realpath 越界拒绝与原子写；
- ``blocks`` 的托管块读取、替换与缺 END 报错。
"""

import ast
import os
import tempfile
import unittest
import unittest.mock

from scripts.lib import blocks, constants, fsops

SKILL_DIR = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)
REFERENCES_DIR = os.path.join(SKILL_DIR, "references")
SKILL_MD = os.path.join(SKILL_DIR, "SKILL.md")

EXPECTED_REFERENCES = {
    "建库.md",
    "存资料.md",
    "整理.md",
    "查询与写作.md",
    "归档与删除.md",
    "汇编与结晶.md",
    "体检.md",
    "目录与台账.md",
    "安全与边界.md",
    "发布与回滚.md",
}

FORBIDDEN_DIRECTORIES = {
    "deps",
    "workbench",
    "adapters",
    "platforms",
    "graph",
    ".git",
    "node_modules",
}

NETWORK_MODULE_ROOTS = {"socket", "urllib", "requests", "http", "ftplib", "smtplib"}

EXPECTED_LEDGER_COLUMNS = (
    "标题",
    "类型",
    "来源",
    "日期",
    "文号",
    "发文机关",
    "业务条线/警种",
    "密级",
    "状态",
    "存放位置",
    "原文路径",
    "正文路径",
    "摘要页",
    "消化状态",
    "登记时间",
    "更新时间",
)

EXPECTED_INIT_DIRECTORIES = (
    "工作区",
    "工作区/_模板",
    "raw",
    "raw/documents",
    "raw/documents/上级文件",
    "raw/documents/本人文章",
    "raw/documents/方案计划",
    "raw/documents/简报",
    "raw/documents/考核数据",
    "raw/notes",
    "raw/assets",
    "raw/_回收站",
    ".kb-text",
    "wiki",
    "wiki/sources",
    "wiki/topics",
    "wiki/entities",
    "wiki/synthesis",
    "wiki/synthesis/sessions",
    "wiki/queries",
)

EXPECTED_INIT_FILE_TARGETS = (
    "AGENTS.md",
    "使用说明.md",
    "purpose.md",
    "index.md",
    "台账.tsv",
    ".kb-schema.md",
    ".kb-cache.json",
    "log.md",
    "工作区/_模板/文章.template.md",
    "工作区/_模板/方案.template.md",
    "工作区/_模板/简报.template.md",
    ".kb-text/.gitignore",
    "raw/documents/上级文件/.gitkeep",
    "raw/documents/本人文章/.gitkeep",
    "raw/documents/方案计划/.gitkeep",
    "raw/documents/简报/.gitkeep",
    "raw/documents/考核数据/.gitkeep",
    "raw/notes/.gitkeep",
    "raw/assets/.gitkeep",
    "raw/_回收站/.gitkeep",
    "wiki/sources/.gitkeep",
    "wiki/topics/.gitkeep",
    "wiki/entities/.gitkeep",
    "wiki/synthesis/sessions/.gitkeep",
    "wiki/queries/.gitkeep",
)

UPSTREAM_REPOSITORY = "https://github.com/sdyckjq-lab/llm-wiki-skill"
UPSTREAM_COMMIT = "87ef029732a3175e65e9e6d77403e44892f9c045"
UPSTREAM_VERSION = "3.7.0"


def _read(relative):
    path = os.path.join(SKILL_DIR, relative)
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def _package_files():
    """包内全部文件（跳过 ``__pycache__`` 与 ``*.pyc`` 运行期产物）。"""
    files = []
    for base, dirnames, filenames in os.walk(SKILL_DIR):
        dirnames[:] = sorted(
            name for name in dirnames if name != "__pycache__"
        )
        for name in sorted(filenames):
            if name.endswith(".pyc"):
                continue
            files.append(os.path.join(base, name))
    return files


def _frontmatter(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        raise AssertionError("SKILL.md 缺少 frontmatter 起始行")
    result = {}
    for line in lines[1:]:
        if line.strip() == "---":
            return result
        if ":" not in line:
            raise AssertionError("frontmatter 行缺少冒号：%r" % line)
        key, _, value = line.partition(":")
        result[key.strip()] = value.strip()
    raise AssertionError("frontmatter 未闭合")


def _first_non_empty_line(text):
    for line in text.splitlines():
        if line.strip():
            return line.strip()
    return ""


def _imported_roots(path):
    with open(path, "r", encoding="utf-8") as handle:
        tree = ast.parse(handle.read(), filename=path)
    roots = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                roots.add(node.module.split(".")[0])
    return roots


def _script_sources():
    sources = []
    scripts_dir = os.path.join(SKILL_DIR, "scripts")
    for base, dirnames, filenames in os.walk(scripts_dir):
        dirnames[:] = sorted(name for name in dirnames if name != "__pycache__")
        for name in sorted(filenames):
            if name.endswith(".py"):
                sources.append(os.path.join(base, name))
    return sources


class PackageSizeTest(unittest.TestCase):
    def test_fr_043_package_is_smaller_than_80_files_and_2mb(self):
        """FR-043: 发布包 MUST 小于 2MB、少于 80 个文件。"""
        files = _package_files()
        total_bytes = sum(os.path.getsize(path) for path in files)
        self.assertLess(
            len(files),
            constants.PACKAGE_MAX_FILES,
            "包文件数 %d 不小于 %d" % (len(files), constants.PACKAGE_MAX_FILES),
        )
        self.assertLess(
            total_bytes,
            constants.PACKAGE_MAX_BYTES,
            "包体积 %d 不小于 %d" % (total_bytes, constants.PACKAGE_MAX_BYTES),
        )


class SkillFrontmatterTest(unittest.TestCase):
    def test_skill_frontmatter_has_exactly_name_and_description(self):
        front = _frontmatter(_read("SKILL.md"))
        self.assertEqual({"name", "description"}, set(front))
        self.assertEqual("个人业务知识库", front["name"])
        self.assertTrue(front["description"].strip(), "description 不得为空")


class ReferencesTest(unittest.TestCase):
    def test_fr_042_references_are_exactly_the_ten_named_files(self):
        """FR-042: 产物的发布材料必需齐全（references/ 精确 10 份）。"""
        self.assertEqual(EXPECTED_REFERENCES, set(os.listdir(REFERENCES_DIR)))

    def test_each_reference_starts_with_its_level_one_heading(self):
        for name in sorted(EXPECTED_REFERENCES):
            with self.subTest(reference=name):
                heading = _first_non_empty_line(
                    _read(os.path.join("references", name))
                )
                self.assertEqual("# " + name[: -len(".md")], heading)


class ForbiddenDirectoryTest(unittest.TestCase):
    def test_fr_043_no_v1_out_of_scope_directories(self):
        """FR-043: MUST NOT 包含外网采集、工作台、平台适配等 v1 非目标内容。"""
        offenders = []
        for base, dirnames, _ in os.walk(SKILL_DIR):
            for name in dirnames:
                if name in FORBIDDEN_DIRECTORIES:
                    offenders.append(os.path.relpath(os.path.join(base, name), SKILL_DIR))
        self.assertEqual([], offenders)


class LicenseNoticeTest(unittest.TestCase):
    def test_fr_043_license_is_full_mit_text(self):
        """FR-043: 发布包 MUST 包含 MIT 许可证文本。"""
        license_text = _read("LICENSE")
        self.assertIn("MIT License", license_text)
        self.assertIn("Permission is hereby granted", license_text)
        self.assertIn('THE SOFTWARE IS PROVIDED "AS IS"', license_text)

    def test_fr_043_notice_names_upstream_repository_commit_and_version(self):
        """FR-043: 发布包 MUST 包含上游归属说明（仓库、commit、版本）。"""
        notice = _read("NOTICE.md")
        for literal in (UPSTREAM_REPOSITORY, UPSTREAM_COMMIT, UPSTREAM_VERSION):
            with self.subTest(literal=literal):
                self.assertIn(literal, notice)


class NoNetworkImportTest(unittest.TestCase):
    def test_fr_039_scripts_do_not_import_network_modules(self):
        """FR-039: skill MUST NOT 发起外部网络请求。"""
        sources = _script_sources()
        self.assertGreater(len(sources), 0, "scripts/ 下没有 Python 文件，扫描为空")
        offenders = {}
        for path in sources:
            hit = _imported_roots(path) & NETWORK_MODULE_ROOTS
            if hit:
                offenders[os.path.relpath(path, SKILL_DIR)] = sorted(hit)
        self.assertEqual({}, offenders)

    def test_fr_039_scanner_covers_ftplib_and_smtplib(self):
        """FR-039: contracts/skill-cli.md 明令禁止 ftplib / smtplib，扫描集合必须覆盖。"""
        with tempfile.TemporaryDirectory(prefix="pwk-net-") as directory:
            sample = os.path.join(directory, "sample.py")
            with open(sample, "w", encoding="utf-8") as handle:
                handle.write("import ftplib\nfrom smtplib import SMTP\n")
            hit = _imported_roots(sample) & NETWORK_MODULE_ROOTS
        self.assertEqual({"ftplib", "smtplib"}, hit)


class ConstantsContractTest(unittest.TestCase):
    def test_ledger_columns_are_the_exact_sixteen(self):
        self.assertEqual(EXPECTED_LEDGER_COLUMNS, constants.LEDGER_COLUMNS)

    def test_ledger_enum_columns_cover_only_the_contract_columns(self):
        self.assertEqual(
            {"类型", "来源", "密级", "状态", "存放位置", "消化状态"},
            set(constants.LEDGER_ENUMS),
        )
        for column, values in constants.LEDGER_ENUMS.items():
            with self.subTest(column=column):
                self.assertIn(column, constants.LEDGER_COLUMNS)
                self.assertEqual(len(values), len(set(values)), "%s 枚举有重复" % column)

    def test_init_directories_are_the_exact_twenty(self):
        self.assertEqual(EXPECTED_INIT_DIRECTORIES, constants.INIT_DIRECTORIES)

    def test_init_files_are_the_exact_twenty_five(self):
        self.assertEqual(EXPECTED_INIT_FILE_TARGETS, constants.INIT_FILE_TARGETS)

    def test_schema_limits_are_the_contract_values(self):
        self.assertEqual(20 * 1024 * 1024, constants.SCHEMA_LIMITS["max_file_bytes"])
        self.assertEqual(50 * 1024 * 1024, constants.SCHEMA_LIMITS["max_unzip_bytes"])
        self.assertEqual(2_000_000, constants.SCHEMA_LIMITS["max_text_chars"])
        self.assertEqual("1.0.0", constants.SKILL_VERSION)


class FsopsTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="pwk-fsops-")
        self.addCleanup(self._remove_tree, self.root)
        os.makedirs(os.path.join(self.root, "sub"))

    @staticmethod
    def _remove_tree(path):
        import shutil

        shutil.rmtree(path, ignore_errors=True)

    def test_resolve_within_returns_realpath_for_inside_path(self):
        target = fsops.resolve_within(self.root, "sub/a.txt")
        self.assertEqual(os.path.realpath(os.path.join(self.root, "sub", "a.txt")), target)

    def test_resolve_within_rejects_parent_escape(self):
        with self.assertRaises(fsops.OutsideRoot):
            fsops.resolve_within(self.root, "../outside.txt")

    def test_resolve_within_rejects_absolute_escape(self):
        outside = os.path.join(tempfile.gettempdir(), "pwk-outside.txt")
        with self.assertRaises(fsops.OutsideRoot):
            fsops.resolve_within(self.root, outside)

    def test_resolve_within_rejects_link_escape(self):
        outside = tempfile.mkdtemp(prefix="pwk-outside-")
        self.addCleanup(self._remove_tree, outside)
        link = os.path.join(self.root, "link")
        try:
            os.symlink(outside, link, target_is_directory=True)
        except (OSError, NotImplementedError) as error:
            self.skipTest("本机无法创建目录链接，未验证 junction/symlink 逃逸：%s" % error)
        with self.assertRaises(fsops.OutsideRoot):
            fsops.resolve_within(self.root, "link/x.txt")

    def test_atomic_write_writes_bytes_and_leaves_no_temp_file(self):
        target = os.path.join(self.root, "sub", "note.bin")
        fsops.atomic_write(target, b"\xe7\xac\xac\xe4\xb8\x80\xe7\x89\x88")
        with open(target, "rb") as handle:
            self.assertEqual(b"\xe7\xac\xac\xe4\xb8\x80\xe7\x89\x88", handle.read())
        leftovers = [
            name
            for name in os.listdir(os.path.dirname(target))
            if name.endswith(".tmp")
        ]
        self.assertEqual([], leftovers)

    def test_atomic_write_preserves_old_content_when_replace_fails(self):
        target = os.path.join(self.root, "sub", "note.bin")
        fsops.atomic_write(target, b"old")
        with unittest.mock.patch.object(
            fsops.os, "replace", side_effect=OSError("boom")
        ):
            with self.assertRaises(OSError):
                fsops.atomic_write(target, b"new")
        with open(target, "rb") as handle:
            self.assertEqual(b"old", handle.read())
        leftovers = [
            name
            for name in os.listdir(os.path.dirname(target))
            if name.endswith(".tmp")
        ]
        self.assertEqual([], leftovers)


class BlocksTest(unittest.TestCase):
    TEXT = (
        "intro\n"
        "<!-- AUTO:BEGIN source:a -->\n"
        "- 来源：[[sources/a]]\n"
        "<!-- AUTO:END source:a -->\n"
        "tail\n"
    )

    def test_get_block_returns_content_between_markers(self):
        self.assertEqual("- 来源：[[sources/a]]", blocks.get_block(self.TEXT, "source:a"))

    def test_replace_block_changes_only_the_target_block(self):
        replaced = blocks.replace_block(self.TEXT, "source:a", "- 来源：[[sources/b]]")
        self.assertIn("<!-- AUTO:BEGIN source:a -->\n- 来源：[[sources/b]]\n<!-- AUTO:END source:a -->", replaced)
        self.assertTrue(replaced.startswith("intro\n"))
        self.assertTrue(replaced.endswith("tail\n"))

    def test_missing_end_raises_clear_error(self):
        with self.assertRaises(blocks.BlockError) as caught:
            blocks.parse_blocks("<!-- AUTO:BEGIN source:a -->\n- a\n")
        self.assertIn("END", str(caught.exception))

    def test_end_without_begin_raises(self):
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks("<!-- AUTO:END source:a -->\n")

    def test_duplicate_block_name_raises(self):
        text = (
            "<!-- AUTO:BEGIN x -->\n1\n<!-- AUTO:END x -->\n"
            "<!-- AUTO:BEGIN x -->\n2\n<!-- AUTO:END x -->\n"
        )
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks(text)


if __name__ == "__main__":
    unittest.main()
