"""``init_kb.py`` 建库行为（T007，FR-001 / FR-002 / FR-003 / FR-004 / FR-040）。

用例全部在 ``tempfile.TemporaryDirectory`` 里运行，不读、不写仓库；
每个断言对照 ``scripts/lib/constants.py`` 的精确集合，不另抄一份。
"""

import contextlib
import importlib
import io
import json
import os
import re
import tempfile
import unittest
import unittest.mock

from scripts import init_kb
from scripts.lib import constants

SCHEMA_JSON_RE = re.compile(r"```json\n(.*?)\n```", re.DOTALL)
TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$")


def _run(argv):
    """跑 ``main``，返回 ``(exit_code, envelope, stderr)``。"""
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = init_kb.main(argv)
    payload = stdout.getvalue()
    envelope = json.loads(payload) if payload.strip() else None
    return code, envelope, stderr.getvalue()


def _init(root, *extra):
    return _run(["--root", root, "--project-type", "private"] + list(extra))


def _tree(root):
    """返回 ``(目录相对集合, 文件相对集合)``，分隔符统一为 ``/``。"""
    directories = set()
    files = set()
    for base, dirnames, filenames in os.walk(root):
        relative_base = os.path.relpath(base, root).replace(os.sep, "/")
        for name in dirnames:
            directories.add(name if relative_base == "." else relative_base + "/" + name)
        for name in filenames:
            files.add(name if relative_base == "." else relative_base + "/" + name)
    return directories, files


def _mtime_snapshot(root):
    snapshot = {}
    for base, dirnames, filenames in os.walk(root):
        for name in list(dirnames) + list(filenames):
            path = os.path.join(base, name)
            relative = os.path.relpath(path, root).replace(os.sep, "/")
            snapshot[relative] = os.stat(path).st_mtime_ns
    return snapshot


class PrivateProjectOnlyTest(unittest.TestCase):
    def test_fr_001_missing_project_type_is_rejected_with_zero_writes(self):
        """FR-001: 私有项目才可初始化；缺 ``--project-type`` ⇒ 退出 1 零写入。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _run(["--root", root])
            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("not_private_project", envelope["code"])
            self.assertEqual([], os.listdir(root))

    def test_fr_001_shared_project_type_is_rejected_with_zero_writes(self):
        """FR-001: 共享项目 MUST 被拒绝并说明原因。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _run(
                ["--root", root, "--project-type", "shared"]
            )
            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("not_private_project", envelope["code"])
            self.assertEqual([], os.listdir(root))


class CreateSkeletonTest(unittest.TestCase):
    def test_fr_004_creates_exactly_twenty_directories_and_twenty_six_files(self):
        """FR-004: 三个空间、模板目录、台账、索引、配置、缓存、说明文件齐全。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertTrue(envelope["ok"])
            self.assertEqual("ok", envelope["code"])
            self.assertEqual("created", envelope["data"]["status"])
            self.assertEqual(".", envelope["data"]["root"])
            self.assertEqual(constants.SCHEMA_VERSION, envelope["data"]["schema_version"])
            self.assertEqual(
                constants.SKILL_VERSION, envelope["data"]["generator_version"]
            )
            directories, files = _tree(root)
            self.assertEqual(set(constants.INIT_DIRECTORIES), directories)
            self.assertEqual(set(constants.INIT_FILE_TARGETS), files)
            self.assertEqual(20, len(directories))
            self.assertEqual(26, len(files))

    def test_fr_004_generated_files_have_contract_contents(self):
        """FR-004/FR-041: 生成文件内容与原子写（无临时残留）。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)

            with open(os.path.join(root, ".kb-text", ".gitignore"), "rb") as handle:
                self.assertEqual(b"*\n!.gitignore\n", handle.read())

            with open(os.path.join(root, ".kb-cache.json"), "r", encoding="utf-8") as handle:
                self.assertEqual(
                    {"version": 1, "built_at": None, "files": {}},
                    json.load(handle),
                )

            for relative in constants.INIT_FILE_TARGETS:
                if relative.endswith("/.gitkeep"):
                    path = os.path.join(root, *relative.split("/"))
                    with self.subTest(target=relative):
                        with open(path, "rb") as handle:
                            self.assertEqual(b"", handle.read())

            leftovers = [
                name for _, _, names in os.walk(root) for name in names if name.endswith(".tmp")
            ]
            self.assertEqual([], leftovers)

    def test_fr_040_schema_json_is_parseable_with_limits_and_capabilities(self):
        """FR-040: ``.kb-schema.md`` 的 json 块含版本、能力探测与上限。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)

            with open(os.path.join(root, ".kb-schema.md"), "r", encoding="utf-8") as handle:
                text = handle.read()
            match = SCHEMA_JSON_RE.search(text)
            self.assertIsNotNone(match, "schema.template.md 的 json 块未被替换")
            schema = json.loads(match.group(1))

            self.assertEqual(1, schema["kb_schema_version"])
            self.assertEqual("personal-work-kb", schema["generator"])
            self.assertEqual(constants.SKILL_VERSION, schema["generator_version"])
            self.assertEqual("zh-CN", schema["language"])
            self.assertEqual("private", schema["project_type"])
            self.assertRegex(schema["created_at"], TIMESTAMP_RE)
            self.assertEqual(
                {
                    "docx": True,
                    "xlsx": True,
                    "html": True,
                    "pdf_metadata": True,
                },
                schema["capabilities"],
            )
            self.assertEqual(constants.SCHEMA_LIMITS, schema["limits"])
            # 模板其余部分（人类说明）必须保留。
            self.assertIn("## 目录职责", text)

    def test_fr_002_second_run_is_idempotent_and_keeps_mtimes(self):
        """FR-002: 二次执行 MUST NOT 修改任何文件，并报告「已存在」。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            first_code, first, _ = _init(root)
            self.assertEqual(0, first_code, first)
            self.assertEqual("created", first["data"]["status"])
            before = _mtime_snapshot(root)

            second_code, second, stderr = _init(root)
            self.assertEqual(0, second_code, second)
            self.assertTrue(second["ok"])
            self.assertEqual("exists", second["data"]["status"])
            self.assertEqual([], second["data"]["created"])
            self.assertEqual("", stderr)
            after = _mtime_snapshot(root)
            self.assertEqual(before, after, "二次执行改动了文件或目录 mtime")

    def test_fr_003_existing_agents_without_marker_is_a_conflict(self):
        """FR-003: 非知识库版 ``AGENTS.md`` MUST NOT 被覆盖、改名或删除。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            original = "# 已有合同\n\n不属于本技能。\n".encode("utf-8")
            agents = os.path.join(root, "AGENTS.md")
            with open(agents, "wb") as handle:
                handle.write(original)

            code, envelope, _ = _init(root)
            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("agents_conflict", envelope["code"])
            self.assertEqual("AGENTS.md", envelope["data"]["path"])
            with open(agents, "rb") as handle:
                self.assertEqual(original, handle.read())
            self.assertEqual(["AGENTS.md"], os.listdir(root))

    def test_existing_marker_reports_exists_and_lists_missing_as_warnings(self):
        """data-model §1.3: 任一标记存在 ⇒ status=exists、零写入、缺失项进 warning。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            with open(os.path.join(root, ".kb-schema.md"), "w", encoding="utf-8") as handle:
                handle.write("{}\n")

            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertEqual("exists", envelope["data"]["status"])
            self.assertEqual([], envelope["data"]["created"])
            self.assertIn("AGENTS.md", envelope["data"]["missing"])
            warning_paths = {warning.get("path") for warning in envelope["warnings"]}
            self.assertIn("AGENTS.md", warning_paths)
            self.assertEqual([".kb-schema.md"], os.listdir(root))

    def test_agents_marker_is_recognised_as_existing_knowledge_base(self):
        """data-model §1.3: 首行是 T006 标记的 ``AGENTS.md`` 视为已建库。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            with open(
                os.path.join(root, "AGENTS.md"), "w", encoding="utf-8"
            ) as handle:
                handle.write(init_kb.AGENTS_MARKER + "\n# 个人业务知识库 · AI 工作合同\n")

            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertEqual("exists", envelope["data"]["status"])
            self.assertEqual([], envelope["data"]["created"])

    def test_dry_run_plans_without_writing(self):
        """契约 §1: ``--dry-run`` 只输出将创建/保留的清单，零写入。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _init(root, "--dry-run")
            self.assertEqual(0, code, envelope)
            self.assertEqual("planned", envelope["data"]["status"])
            self.assertEqual([], os.listdir(root))
            created = set(envelope["data"]["created"])
            expected = {relative + "/" for relative in constants.INIT_DIRECTORIES}
            expected |= set(constants.INIT_FILE_TARGETS)
            self.assertEqual(expected, created)
            self.assertEqual([], envelope["data"]["kept"])

    def test_existing_targets_are_kept_not_overwritten(self):
        """契约 §1: 不覆盖任何已存在文件；已有同名项列入 ``kept``。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            os.makedirs(os.path.join(root, "工作区"))
            kept_file = os.path.join(root, "purpose.md")
            with open(kept_file, "wb") as handle:
                handle.write(b"user purpose\n")

            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertIn("工作区/", envelope["data"]["kept"])
            self.assertIn("purpose.md", envelope["data"]["kept"])
            with open(kept_file, "rb") as handle:
                self.assertEqual(b"user purpose\n", handle.read())

    def test_partial_failure_reports_init_failed_and_keeps_created_items(self):
        """契约 §1: 部分创建失败 ⇒ ``init_failed`` 退出 1，已创建项保留。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            original = init_kb.fsops.atomic_write

            def flaky(path, data):
                if path.endswith("purpose.md"):
                    raise OSError("模拟写入失败")
                return original(path, data)

            with unittest.mock.patch.object(init_kb.fsops, "atomic_write", flaky):
                code, envelope, _ = _init(root)

            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("init_failed", envelope["code"])
            self.assertEqual("created", envelope["data"]["status"])
            self.assertIn("purpose.md", envelope["data"]["missing"])
            self.assertTrue(os.path.exists(os.path.join(root, "AGENTS.md")))

    def test_unexpected_exception_is_reported_as_internal_error(self):
        """契约 §0.2: 未捕获异常也必须输出 ``internal_error`` 信封，退出 2。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:

            def boom(*_args, **_kwargs):
                raise RuntimeError("probe boom")

            with unittest.mock.patch.object(init_kb, "build_file_bytes", boom):
                code, envelope, stderr = _init(root)

            self.assertEqual(2, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("internal_error", envelope["code"])
            self.assertIn("probe boom", envelope["message"])
            self.assertEqual("", stderr)

    def test_degraded_capabilities_warn_with_the_underlying_reason(self):
        """FR-040: 探测失败 ⇒ 对应能力 false、degraded=true，warning 明说仅支持 md/txt。"""
        real_import = importlib.import_module

        def fake_import(name, *args, **kwargs):
            if name == "zipfile":
                raise ImportError("probe boom: zipfile 不可用")
            return real_import(name, *args, **kwargs)

        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            with unittest.mock.patch.object(
                init_kb.importlib, "import_module", fake_import
            ):
                code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertTrue(envelope["data"]["degraded"])
            messages = " ".join(
                warning.get("message", "") for warning in envelope["warnings"]
            )
            self.assertIn("仅支持 md/txt", messages)
            self.assertIn("probe boom", messages)

            with open(
                os.path.join(root, ".kb-schema.md"), "r", encoding="utf-8"
            ) as handle:
                schema = json.loads(SCHEMA_JSON_RE.search(handle.read()).group(1))
            self.assertFalse(schema["capabilities"]["docx"])
            self.assertFalse(schema["capabilities"]["xlsx"])
            self.assertTrue(schema["capabilities"]["html"])
            self.assertTrue(schema["capabilities"]["pdf_metadata"])

    def test_directory_named_like_schema_file_is_not_a_marker(self):
        """data-model §1.2: ``.kb-schema.md`` 是文件；同名目录不算已建库标记。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            os.makedirs(os.path.join(root, ".kb-schema.md"))

            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertEqual("created", envelope["data"]["status"])
            self.assertTrue(
                os.path.isdir(os.path.join(root, ".kb-schema.md")),
                "同名目录被覆盖/改动了",
            )
            self.assertTrue(os.path.isfile(os.path.join(root, "AGENTS.md")))

    def test_normal_path_keeps_stderr_empty(self):
        """契约 §0.2: 正常路径 stderr 为空。"""
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, stderr = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertEqual("", stderr)


class ConflictsFileInitializationTest(unittest.TestCase):
    """026 FR-034：初始化生成规范空 ``.conflicts.json``，已有文件不覆盖。"""

    def test_fr_034_fresh_init_creates_canonical_empty_conflicts_file(self):
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            self.assertIn(".conflicts.json", envelope["data"]["created"])
            path = os.path.join(root, ".conflicts.json")
            with open(path, "rb") as handle:
                raw = handle.read()
            self.assertNotEqual(b"", raw)
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
            payload = json.loads(raw.decode("utf-8"))
            self.assertEqual({"version", "project", "records"}, set(payload.keys()))
            self.assertEqual(1, payload["version"])
            self.assertEqual([], payload["records"])
            self.assertEqual(os.path.basename(os.path.realpath(root)), payload["project"])

    def test_fr_034_project_is_normalized_basename_of_realpath(self):
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as base:
            root = os.path.join(base, "Case  　ＡＢ　１２")
            os.makedirs(root)
            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            with open(os.path.join(root, ".conflicts.json"), "r", encoding="utf-8") as handle:
                payload = json.load(handle)
            self.assertEqual("Case AB 12", payload["project"])

    def test_fr_034_project_uses_realpath_not_link_name(self):
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as base:
            real = os.path.join(base, "real-kb-root")
            os.makedirs(real)
            alias = os.path.join(base, "alias-link")
            try:
                os.symlink(real, alias, target_is_directory=True)
            except (OSError, NotImplementedError):
                if os.name != "nt":
                    self.skipTest("本机无法创建目录链接")
                import subprocess

                made = subprocess.run(
                    ["cmd", "/c", "mklink", "/J", alias, real],
                    capture_output=True,
                    text=True,
                )
                if made.returncode != 0:
                    self.skipTest("本机无法创建目录链接")
            code, envelope, _ = _init(alias)
            self.assertEqual(0, code, envelope)
            with open(
                os.path.join(alias, ".conflicts.json"), "r", encoding="utf-8"
            ) as handle:
                payload = json.load(handle)
            self.assertEqual("real-kb-root", payload["project"])
            direct = init_kb.build_file_bytes(
                constants.CONFLICTS_NAME,
                "2026-12-15T00:00:00+08:00",
                {"docx": True, "xlsx": True, "html": True, "pdf_metadata": True},
                root=alias,
            )
            self.assertEqual(
                "real-kb-root", json.loads(direct.decode("utf-8"))["project"]
            )

    def test_fr_034_existing_conflicts_file_is_preserved(self):
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            existing = b'{"version": 1, "project": "hand-made", "records": []}\n'
            path = os.path.join(root, ".conflicts.json")
            with open(path, "wb") as handle:
                handle.write(existing)

            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            with open(path, "rb") as handle:
                self.assertEqual(existing, handle.read())
            self.assertIn(".conflicts.json", envelope["data"]["kept"])
            self.assertNotIn(".conflicts.json", envelope["data"]["created"])

    def test_fr_034_corrupted_existing_conflicts_file_is_not_overwritten(self):
        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            corrupt = b"not json at all \x00\xff"
            path = os.path.join(root, ".conflicts.json")
            with open(path, "wb") as handle:
                handle.write(corrupt)

            code, envelope, _ = _init(root)
            self.assertEqual(0, code, envelope)
            with open(path, "rb") as handle:
                self.assertEqual(corrupt, handle.read())
            self.assertIn(".conflicts.json", envelope["data"]["kept"])
            self.assertNotIn(".conflicts.json", envelope["data"]["created"])

    def test_fr_034_build_file_bytes_three_arg_call_remains_compatible(self):
        capabilities = {
            "docx": True,
            "xlsx": True,
            "html": True,
            "pdf_metadata": True,
        }
        data = init_kb.build_file_bytes(
            "purpose.md", "2026-12-15T00:00:00+08:00", capabilities
        )
        self.assertIsInstance(data, bytes)
        with self.assertRaises(ValueError):
            init_kb.build_file_bytes(
                ".conflicts.json", "2026-12-15T00:00:00+08:00", capabilities
            )


class CrlfAssetTest(unittest.TestCase):
    """仓库被 ``core.autocrlf=true`` 检出时，assets 模板是 CRLF。

    生成的知识库必须仍是 LF：``tsv`` 拒绝 ``\\r``（data-model §1.4），
    且 md 正文按 ``\\n`` 拼接。这里把 assets 复制成 CRLF 副本后建库，
    断言 8 个逐字节复制的目标全部是 LF。
    """

    def test_fr_004_crlf_asset_templates_are_written_as_lf(self):
        import shutil

        with tempfile.TemporaryDirectory(prefix="pwk-init-") as root:
            with tempfile.TemporaryDirectory(prefix="pwk-assets-") as assets:
                for base, _dirnames, filenames in os.walk(init_kb.ASSETS_DIR):
                    relative_root = os.path.relpath(base, init_kb.ASSETS_DIR)
                    target_root = os.path.join(assets, relative_root)
                    os.makedirs(target_root, exist_ok=True)
                    for name in filenames:
                        with open(os.path.join(base, name), "rb") as handle:
                            data = handle.read()
                        data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
                        with open(os.path.join(target_root, name), "wb") as handle:
                            handle.write(data)

                with unittest.mock.patch.object(init_kb, "ASSETS_DIR", assets):
                    code, envelope, _ = _init(root)
                self.assertEqual(0, code, envelope)

            for relative in init_kb.ASSET_COPIES:
                path = os.path.join(root, *relative.split("/"))
                template = os.path.join(
                    init_kb.ASSETS_DIR, *init_kb.ASSET_COPIES[relative].split("/")
                )
                with self.subTest(target=relative):
                    with open(path, "rb") as handle:
                        data = handle.read()
                    with open(template, "rb") as handle:
                        expected = init_kb._normalize_newlines(handle.read())
                    self.assertNotIn(b"\r", data, "CRLF 模板被原样复制进知识库")
                    self.assertEqual(expected, data, "归一化改动了模板内容")


if __name__ == "__main__":
    unittest.main()
