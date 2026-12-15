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
import io
import json
import os
import re
import subprocess
import tempfile
import tokenize
import unittest
import unittest.mock

from scripts.lib import blocks, constants, fsops
from scripts.tests import fixtures

SKILL_DIR = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)
REFERENCES_DIR = os.path.join(SKILL_DIR, "references")
SKILL_MD = os.path.join(SKILL_DIR, "SKILL.md")
REPO_ROOT = os.path.dirname(os.path.dirname(SKILL_DIR))
SNAPSHOT_DIR = os.path.join(REPO_ROOT, "skills", "llm-wiki")
VENDOR_MANIFEST = os.path.join(
    REPO_ROOT,
    "docs",
    "superpowers",
    "specs",
    "024-personal-work-kb",
    "vendor-manifest.sha256",
)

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
    ".venv",
}

NETWORK_MODULE_ROOTS = {"socket", "urllib", "requests", "http", "ftplib", "smtplib"}

EXEC_ATTRIBUTES = {"run", "call", "check_call", "check_output", "Popen"}
FORBIDDEN_COMMANDS = {"jq", "perl", "node"}
FORBIDDEN_COMMAND_PATTERN = re.compile(
    r"(?<![\w.-])(jq|perl|node)(?:\.exe)?(?![\w.-])", re.IGNORECASE
)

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
    ".conflicts.json",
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


def _is_external_exec_call(func):
    """``subprocess.<exec>`` 或 ``os.system``（契约禁止的外部命令执行点）。"""
    if not isinstance(func, ast.Attribute) or not isinstance(func.value, ast.Name):
        return False
    if func.value.id == "subprocess":
        return func.attr in EXEC_ATTRIBUTES
    return func.value.id == "os" and func.attr == "system"


def _constant_strings(node):
    """把命令参数里的静态字符串摊平（含 list/tuple、``+`` 拼接）。"""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        result = []
        for element in node.elts:
            result.extend(_constant_strings(element))
        return result
    if isinstance(node, ast.BinOp):
        return _constant_strings(node.left) + _constant_strings(node.right)
    return []


def _strip_comments(segment):
    """删掉片段中的注释；语法不完整时原样返回（片段来自 AST，正常可解析）。"""
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(segment).readline))
    except (tokenize.TokenError, IndentationError):
        return segment
    kept = [token for token in tokens if token.type != tokenize.COMMENT]
    try:
        return tokenize.untokenize(kept)
    except (ValueError, IndentationError):
        return segment


def _external_command_hits(path):
    """返回该脚本中外命令调用里的 ``jq`` / ``perl`` / ``node`` 命中。"""
    with open(path, "r", encoding="utf-8") as handle:
        source = handle.read()
    tree = ast.parse(source, filename=path)
    hits = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not _is_external_exec_call(node.func):
            continue
        command_parts = list(node.args) + [keyword.value for keyword in node.keywords]
        for part in command_parts:
            for literal in _constant_strings(part):
                for match in FORBIDDEN_COMMAND_PATTERN.finditer(literal):
                    hits.add(match.group(1).lower())
        # 文本兜底：调用片段的非注释文本也扫一遍（覆盖 f-string / 动态拼接）。
        segment = ast.get_source_segment(source, node) or ""
        for match in FORBIDDEN_COMMAND_PATTERN.finditer(_strip_comments(segment)):
            hits.add(match.group(1).lower())
    return sorted(hits)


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
    def test_references_are_exactly_the_ten_named_files(self):
        """发布材料齐全性检查；FR-042 的发布链路需真栈探针，见 RELEASE。"""
        self.assertEqual(EXPECTED_REFERENCES, set(os.listdir(REFERENCES_DIR)))

    def test_each_reference_starts_with_its_level_one_heading(self):
        for name in sorted(EXPECTED_REFERENCES):
            with self.subTest(reference=name):
                heading = _first_non_empty_line(
                    _read(os.path.join("references", name))
                )
                self.assertEqual("# " + name[: -len(".md")], heading)


class StepOneExampleTest(unittest.TestCase):
    def test_compile_reference_documents_validate_step1_input(self):
        """整理.md 必须给出 validate_step1 的输入示例。

        真栈实测（2026-12-06，RELEASE §4.1 G3）：缺示例时模型按 source-page.json
        结构写，被 validate_step1 以 ``mode_missing`` / ``evidence_missing`` 拒绝，
        多耗一轮往返。示例必须同时含 ``mode`` 与 ``evidence`` 两个关键字段。
        """
        text = _read(os.path.join("references", "整理.md"))
        self.assertIn('"mode": "compile"', text)
        self.assertIn('"evidence"', text)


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


class NoExternalCommandTest(unittest.TestCase):
    def test_fr_039_scripts_do_not_invoke_jq_perl_or_node(self):
        """FR-039: 脚本 MUST NOT 通过 subprocess / os.system 调 jq/perl/node。"""
        offenders = {}
        for path in _script_sources():
            hits = _external_command_hits(path)
            if hits:
                offenders[os.path.relpath(path, SKILL_DIR)] = hits
        self.assertEqual({}, offenders)

    def test_fr_039_detector_catches_literal_and_comment_is_ignored(self):
        """FR-039: 检测器必须能抓字面量命令，且不把注释里的词当调用。"""
        with tempfile.TemporaryDirectory(prefix="pwk-cmd-") as directory:
            flagged = os.path.join(directory, "flagged.py")
            with open(flagged, "w", encoding="utf-8") as handle:
                handle.write(
                    "import subprocess\n"
                    "subprocess.run(['jq', '.x'])\n"
                    "subprocess.run('node script.js', shell=True)\n"
                )
            clean = os.path.join(directory, "clean.py")
            with open(clean, "w", encoding="utf-8") as handle:
                handle.write(
                    "import subprocess\n"
                    "# subprocess.run(['jq', '.x']) 旧写法\n"
                    "subprocess.run(['git', 'status'])\n"
                )
            self.assertEqual(
                ["jq", "node"],
                _external_command_hits(flagged),
            )
            self.assertEqual([], _external_command_hits(clean))


CONFLICT_BANNED_IMPORT_ROOTS = NETWORK_MODULE_ROOTS | {
    "urllib2",
    "urllib3",
    "httpx",
    "aiohttp",
    "websocket",
    "websockets",
    "paramiko",
    "client",
    "telnetlib",
    "subprocess",
    "pty",
    "openai",
    "anthropic",
    "transformers",
    "torch",
    "tensorflow",
    "litellm",
    "langchain",
    "ollama",
    "cohere",
    "mistralai",
    "vertexai",
    "huggingface_hub",
    "sentence_transformers",
    "vllm",
    "llama_cpp",
    "groq",
}
CONFLICT_BANNED_OS_ATTRS = {
    "system",
    "popen",
    "startfile",
    "posix_spawn",
    "posix_spawnp",
    "spawnl",
    "spawnle",
    "spawnlp",
    "spawnlpe",
    "spawnv",
    "spawnve",
    "spawnvp",
    "spawnvpe",
    "execl",
    "execle",
    "execlp",
    "execlpe",
    "execv",
    "execve",
    "execvp",
    "execvpe",
}
CONFLICT_EXPECTED_CLOSURE = frozenset(
    {
        "scripts/conflicts.py",
        "scripts/lib/__init__.py",
        "scripts/lib/blocks.py",
        "scripts/lib/conflict_store.py",
        "scripts/lib/constants.py",
        "scripts/lib/frontmatter.py",
        "scripts/lib/fsops.py",
        "scripts/lib/index.py",
        "scripts/lib/journal.py",
        "scripts/lib/schema.py",
        "scripts/lib/tsv.py",
    }
)


def _import_roots_from_source(source, filename="<synthetic>"):
    tree = ast.parse(source, filename=filename)
    roots = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                roots.add(node.module.split(".")[0])
    return roots


def _conflict_import_hits(source, filename="<synthetic>"):
    return sorted(
        _import_roots_from_source(source, filename)
        & CONFLICT_BANNED_IMPORT_ROOTS
    )


def _conflict_external_command_hits(source, filename="<synthetic>"):
    tree = ast.parse(source, filename=filename)
    hits = set()
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == "os"
            and node.attr in CONFLICT_BANNED_OS_ATTRS
        ):
            hits.add("os." + node.attr)
        elif (
            isinstance(node, ast.ImportFrom)
            and node.level == 0
            and node.module == "os"
        ):
            for alias in node.names:
                if alias.name in CONFLICT_BANNED_OS_ATTRS:
                    hits.add("os." + alias.name)
    return sorted(hits)


def _conflict_dynamic_import_hits(source, filename="<synthetic>"):
    tree = ast.parse(source, filename=filename)
    importlib_names = {"importlib"}
    builtins_names = {"builtins"}
    import_module_names = set()
    builtin_import_names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "importlib" or alias.name.startswith("importlib."):
                    importlib_names.add(alias.asname or "importlib")
                elif alias.name == "builtins":
                    builtins_names.add(alias.asname or "builtins")
        elif (
            isinstance(node, ast.ImportFrom)
            and node.level == 0
            and node.module in ("importlib", "builtins")
        ):
            for alias in node.names:
                if node.module == "importlib" and alias.name == "import_module":
                    import_module_names.add(alias.asname or "import_module")
                elif node.module == "builtins" and alias.name == "__import__":
                    builtin_import_names.add(alias.asname or "__import__")
    hits = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Name):
            if func.id == "__import__":
                hits.add("__import__")
            elif func.id in import_module_names:
                hits.add("importlib.import_module")
            elif func.id in builtin_import_names:
                hits.add("builtins.__import__")
        elif isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            if func.attr == "import_module" and func.value.id in importlib_names:
                hits.add("importlib.import_module")
            elif func.attr == "__import__" and func.value.id in builtins_names:
                hits.add("builtins.__import__")
    return sorted(hits)


def _conflict_norm_path(path):
    return os.path.normpath(os.path.abspath(path))


def _conflict_within(root, path):
    root_norm = os.path.normcase(_conflict_norm_path(root))
    path_norm = os.path.normcase(_conflict_norm_path(path))
    try:
        return os.path.commonpath([root_norm, path_norm]) == root_norm
    except ValueError:
        return False


def _conflict_defined_exports(init_path):
    if not os.path.isfile(init_path):
        return set()
    try:
        with open(init_path, "r", encoding="utf-8") as handle:
            tree = ast.parse(handle.read(), filename=init_path)
    except (OSError, SyntaxError):
        return set()
    names = set()

    def add_target(target):
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                add_target(elt)

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                add_target(target)
        elif isinstance(node, ast.AnnAssign):
            add_target(node.target)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name != "*":
                    names.add(alias.asname or alias.name)
    return names


def _conflict_resolve_in_base(scripts_dir, base_dir, parts):
    base_dir = _conflict_norm_path(base_dir)
    if not os.path.isdir(base_dir) or not _conflict_within(scripts_dir, base_dir):
        return False, None, set()
    paths = set()
    base_init = os.path.join(base_dir, "__init__.py")
    if os.path.isfile(base_init):
        paths.add(base_init)
    if not parts:
        return True, base_dir, paths
    current = base_dir
    for index, part in enumerate(parts):
        if not isinstance(part, str) or not part or part in (".", ".."):
            return False, None, set()
        target = os.path.normpath(os.path.join(current, part))
        last = index == len(parts) - 1
        if not last:
            if not os.path.isdir(target):
                return False, None, set()
            target_init = os.path.join(target, "__init__.py")
            if os.path.isfile(target_init):
                paths.add(target_init)
            current = target
            continue
        module_file = target + ".py"
        package_init = os.path.join(target, "__init__.py")
        if os.path.isfile(module_file):
            paths.add(module_file)
            return True, None, paths
        if os.path.isfile(package_init):
            paths.add(package_init)
            return True, target, paths
        if os.path.isdir(target):
            return True, target, paths
        return False, None, set()
    return False, None, set()


def _conflict_resolve_absolute(scripts_dir, parts):
    if not parts:
        return False, None, set(), True
    if parts[0] == "scripts":
        if len(parts) == 1:
            paths = set()
            init = os.path.join(scripts_dir, "__init__.py")
            if os.path.isfile(init):
                paths.add(init)
            if os.path.isdir(scripts_dir):
                return True, scripts_dir, paths, True
            return False, None, set(), True
        resolved, module_dir, paths = _conflict_resolve_in_base(
            scripts_dir, scripts_dir, parts[1:]
        )
        return resolved, module_dir, paths, True
    if parts[0] == "lib":
        base = os.path.join(scripts_dir, "lib")
        rest = [] if len(parts) == 1 else parts[1:]
        resolved, module_dir, paths = _conflict_resolve_in_base(
            scripts_dir, base, rest
        )
        return resolved, module_dir, paths, True
    bases = (scripts_dir, os.path.join(scripts_dir, "lib"))
    for base in bases:
        resolved, module_dir, paths = _conflict_resolve_in_base(
            scripts_dir, base, parts
        )
        if resolved:
            return True, module_dir, paths, True
    root = parts[0]
    local_looking = any(
        os.path.exists(os.path.join(base, root))
        or os.path.isfile(os.path.join(base, root) + ".py")
        or os.path.isdir(os.path.join(base, root))
        for base in bases
    )
    return False, None, set(), local_looking


def _conflict_resolve_relative(scripts_dir, current_file, level, module):
    base = os.path.dirname(_conflict_norm_path(current_file))
    for _ in range(level - 1):
        base = os.path.dirname(base)
    if not os.path.isdir(base) or not _conflict_within(scripts_dir, base):
        return False, None, set()
    parts = module.split(".") if module else []
    return _conflict_resolve_in_base(scripts_dir, base, parts)


def _conflict_import_label(node):
    if isinstance(node, ast.Import):
        return "import " + ", ".join(alias.name for alias in node.names)
    dots = "." * node.level
    module = node.module or ""
    names = ", ".join(
        alias.name + (" as " + alias.asname if alias.asname else "")
        for alias in node.names
    )
    return "from %s%s import %s" % (dots, module, names)


def _conflict_resolve_source_imports(
    scripts_dir, source, filename, display_path=None
):
    scripts_dir = _conflict_norm_path(scripts_dir)
    tree = ast.parse(source, filename=filename)
    display = display_path or filename
    found = set()
    unresolved = []

    def add_paths(paths):
        for path in paths:
            if os.path.isfile(path) and _conflict_within(scripts_dir, path):
                found.add(_conflict_norm_path(path))

    def check_alias(alias, module_dir, label):
        if alias.name == "*" or module_dir is None:
            return
        resolved, _, paths = _conflict_resolve_in_base(
            scripts_dir, module_dir, [alias.name]
        )
        if resolved:
            add_paths(paths)
            return
        exports = _conflict_defined_exports(
            os.path.join(module_dir, "__init__.py")
        )
        if alias.name in exports:
            return
        unresolved.append(
            "%s: %s (alias %s)" % (display, label, alias.name)
        )

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            label = _conflict_import_label(node)
            for alias in node.names:
                parts = alias.name.split(".")
                resolved, _, paths, local_looking = _conflict_resolve_absolute(
                    scripts_dir, parts
                )
                if resolved:
                    add_paths(paths)
                elif local_looking:
                    unresolved.append("%s: %s" % (display, label))
        elif isinstance(node, ast.ImportFrom):
            label = _conflict_import_label(node)
            if node.level > 0:
                resolved, module_dir, paths = _conflict_resolve_relative(
                    scripts_dir, filename, node.level, node.module
                )
                if not resolved:
                    unresolved.append("%s: %s" % (display, label))
                    continue
                add_paths(paths)
                for alias in node.names:
                    check_alias(alias, module_dir, label)
                continue
            parts = node.module.split(".") if node.module else []
            if not parts:
                unresolved.append("%s: %s" % (display, label))
                continue
            resolved, module_dir, paths, local_looking = _conflict_resolve_absolute(
                scripts_dir, parts
            )
            if not resolved:
                if local_looking or parts[0] in ("scripts", "lib"):
                    unresolved.append("%s: %s" % (display, label))
                continue
            add_paths(paths)
            for alias in node.names:
                check_alias(alias, module_dir, label)
    return found, sorted(unresolved)


def _conflict_scan_closure(scripts_dir, seeds):
    scripts_dir = _conflict_norm_path(scripts_dir)
    validated = []
    for seed in seeds:
        seed_path = _conflict_norm_path(seed)
        if not os.path.isfile(seed_path):
            raise AssertionError("冲突扫描种子不存在或不是文件：%s" % seed_path)
        if not _conflict_within(scripts_dir, seed_path):
            raise AssertionError("冲突扫描种子不在脚本目录内：%s" % seed_path)
        validated.append(seed_path)
    seen = set()
    stack = list(validated)
    unresolved = []
    while stack:
        path = _conflict_norm_path(stack.pop())
        if path in seen:
            continue
        seen.add(path)
        with open(path, "r", encoding="utf-8") as handle:
            source = handle.read()
        display = os.path.relpath(
            path, os.path.dirname(scripts_dir)
        ).replace(os.sep, "/")
        found, entries = _conflict_resolve_source_imports(
            scripts_dir, source, path, display_path=display
        )
        unresolved.extend(entries)
        for target in found:
            if target not in seen:
                stack.append(target)
    return sorted(seen), sorted(unresolved)


def _conflict_module_sources():
    scripts_dir = os.path.join(SKILL_DIR, "scripts")
    seeds = [
        os.path.join(scripts_dir, "conflicts.py"),
        os.path.join(scripts_dir, "lib", "conflict_store.py"),
    ]
    return _conflict_scan_closure(scripts_dir, seeds)


class ConflictScriptsZeroLlmStaticGuardTest(unittest.TestCase):
    """feat 026，T018：KB 冲突脚本零 LLM / 零网络 / 无外部命令静态扫描。"""

    def test_fr050_t018_conflict_modules_have_no_banned_imports_or_external_calls(self):
        scripts_dir = os.path.join(SKILL_DIR, "scripts")
        sources, unresolved = _conflict_module_sources()
        self.assertEqual(
            [], unresolved, "存在无法解析的本地/相对导入：%r" % unresolved
        )
        self.assertGreaterEqual(len(sources), 2, "扫描分母不足，门禁会空转")
        relative_paths = {
            os.path.relpath(path, SKILL_DIR).replace(os.sep, "/")
            for path in sources
        }
        self.assertEqual(
            set(CONFLICT_EXPECTED_CLOSURE),
            relative_paths,
            "冲突闭包文件集合变化：缺少 %r，多出 %r"
            % (
                sorted(set(CONFLICT_EXPECTED_CLOSURE) - relative_paths),
                sorted(relative_paths - set(CONFLICT_EXPECTED_CLOSURE)),
            ),
        )
        import_offenders = {}
        call_offenders = {}
        dynamic_offenders = {}
        scanned = 0
        for path in sources:
            with open(path, "r", encoding="utf-8") as handle:
                source = handle.read()
            self.assertTrue(source.strip(), "扫描到空源文件：%s" % path)
            scanned += 1
            relative = os.path.relpath(path, SKILL_DIR).replace(os.sep, "/")
            hits = _conflict_import_hits(source, filename=path)
            if hits:
                import_offenders[relative] = hits
            command_hits = _conflict_external_command_hits(
                source, filename=path
            )
            if command_hits:
                call_offenders[relative] = command_hits
            dynamic_hits = _conflict_dynamic_import_hits(source, filename=path)
            if dynamic_hits:
                dynamic_offenders[relative] = dynamic_hits
        self.assertEqual(len(sources), scanned)
        self.assertEqual({}, import_offenders)
        self.assertEqual({}, call_offenders)
        self.assertEqual({}, dynamic_offenders)

    def test_fr050_t018_closure_requires_existing_seed_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts_dir = os.path.join(tmp, "scripts")
            os.makedirs(scripts_dir)
            with self.assertRaises(AssertionError) as ctx:
                _conflict_scan_closure(
                    scripts_dir, [os.path.join(scripts_dir, "conflicts.py")]
                )
            self.assertIn("种子", str(ctx.exception))
            with self.assertRaises(AssertionError) as ctx:
                _conflict_scan_closure(scripts_dir, [scripts_dir])
            self.assertIn("种子", str(ctx.exception))

    def test_fr050_t018_closure_resolves_relative_packages_and_init_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts_dir = os.path.join(tmp, "scripts")
            lib_dir = os.path.join(scripts_dir, "lib")
            pkg_dir = os.path.join(lib_dir, "pkg")
            os.makedirs(pkg_dir)

            def write(path, text):
                with io.open(path, "w", encoding="utf-8") as handle:
                    handle.write(text)

            write(os.path.join(lib_dir, "__init__.py"), '"""lib"""\n')
            write(os.path.join(lib_dir, "sibling.py"), "import json\n")
            write(
                os.path.join(pkg_dir, "__init__.py"),
                '"""pkg"""\nthing = 1\nfrom . import sibling\n',
            )
            write(os.path.join(pkg_dir, "sub.py"), "import os\n")
            consumer = os.path.join(lib_dir, "consumer.py")
            write(
                consumer,
                (
                    '"""from . import missing_docstring"""\n'
                    "# from . import missing_comment\n"
                    "import scripts.lib.pkg.sub\n"
                    "from scripts.lib import sibling\n"
                    "from lib import sibling as sibling_alias\n"
                    "from . import sibling\n"
                    "from .pkg import thing\n"
                    "from .pkg import sub\n"
                ),
            )
            sources, unresolved = _conflict_scan_closure(
                scripts_dir, [consumer]
            )
            relative_paths = {
                os.path.relpath(path, os.path.dirname(scripts_dir)).replace(
                    os.sep, "/"
                )
                for path in sources
            }
            self.assertEqual(
                {
                    "scripts/lib/__init__.py",
                    "scripts/lib/consumer.py",
                    "scripts/lib/pkg/__init__.py",
                    "scripts/lib/pkg/sub.py",
                    "scripts/lib/sibling.py",
                },
                relative_paths,
            )
            self.assertEqual([], unresolved)

    def test_fr050_t018_closure_fails_closed_on_missing_local_and_relative_imports(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts_dir = os.path.join(tmp, "scripts")
            lib_dir = os.path.join(scripts_dir, "lib")
            os.makedirs(lib_dir)
            with io.open(
                os.path.join(lib_dir, "__init__.py"), "w", encoding="utf-8"
            ) as handle:
                handle.write('"""lib"""\n')
            consumer = os.path.join(lib_dir, "consumer.py")
            with io.open(consumer, "w", encoding="utf-8") as handle:
                handle.write(
                    (
                        "# from . import ghost_comment\n"
                        'DOC = "from . import ghost_string"\n'
                        "from . import missing_sibling\n"
                        "from .missing_rel import thing\n"
                        "from scripts.lib import missing_abs\n"
                        "import scripts.lib.missing_deep\n"
                        "from lib import missing_bare\n"
                    )
                )
            _, unresolved = _conflict_scan_closure(scripts_dir, [consumer])
            self.assertEqual(
                5, len(unresolved), "unresolved=%r" % unresolved
            )
            joined = "\n".join(unresolved)
            for expected in (
                "from . import missing_sibling",
                "from .missing_rel import thing",
                "from scripts.lib import missing_abs",
                "import scripts.lib.missing_deep",
                "from lib import missing_bare",
            ):
                self.assertIn(expected, joined)
            self.assertNotIn("ghost_comment", joined)
            self.assertNotIn("ghost_string", joined)

    def test_fr050_t018_scanner_catches_planted_banned_imports_and_ignores_text(self):
        clean = (
            "# import socket\n"
            'NOTE = "import openai; urllib.request; subprocess.run"\n'
            '"""from http import client"""\n'
            "import json\n"
        )
        self.assertEqual([], _conflict_import_hits(clean))
        self.assertEqual([], _conflict_external_command_hits(clean))

        banned = (
            '"""import socket 只是文档字符串"""\n'
            "# import anthropic 只是注释\n"
            "import ast\n"
            "import socket\n"
            "import urllib.request\n"
            "import urllib3\n"
            "from http import client\n"
            "from httpx import Client\n"
            "from websockets import connect\n"
            "import pty\n"
            "import subprocess\n"
            "import openai\n"
            "from anthropic import Anthropic\n"
            "import transformers\n"
            "import huggingface_hub\n"
            "import os\n"
            "from os import popen\n"
            'os.system("echo planted")\n'
        )
        self.assertEqual(
            [
                "anthropic",
                "http",
                "httpx",
                "huggingface_hub",
                "openai",
                "pty",
                "socket",
                "subprocess",
                "transformers",
                "urllib",
                "urllib3",
                "websockets",
            ],
            _conflict_import_hits(banned),
        )
        self.assertEqual(
            ["os.popen", "os.system"],
            _conflict_external_command_hits(banned),
        )

    def test_fr050_t018_scanner_catches_dynamic_import_calls_and_os_exec(self):
        clean = (
            "# importlib.import_module('socket')\n"
            'DOC = "__import__(\'openai\'); os.startfile(\'x\')"\n'
            "import importlib\n"
            "import builtins\n"
            "import os\n"
        )
        self.assertEqual([], _conflict_dynamic_import_hits(clean))
        self.assertEqual([], _conflict_external_command_hits(clean))

        banned = (
            "import importlib\n"
            "import importlib as il\n"
            "import builtins\n"
            "from importlib import import_module as load_module\n"
            "from builtins import __import__ as builtin_import\n"
            "import os\n"
            "from os import startfile\n"
            'importlib.import_module("json")\n'
            'il.import_module("openai")\n'
            'load_module("socket")\n'
            '__import__("requests")\n'
            'builtins.__import__("urllib3")\n'
            'builtin_import("http")\n'
            'os.startfile("x")\n'
            'os.posix_spawn("x", [], {})\n'
            'os.spawnv(0, "x", [])\n'
            '"""importlib.import_module("socket")"""\n'
            "# os.startfile('x')\n"
        )
        self.assertEqual(
            [
                "__import__",
                "builtins.__import__",
                "importlib.import_module",
            ],
            _conflict_dynamic_import_hits(banned),
        )
        self.assertEqual(
            ["os.posix_spawn", "os.spawnv", "os.startfile"],
            _conflict_external_command_hits(banned),
        )


class ScriptInventoryTest(unittest.TestCase):
    def test_scripts_top_level_has_twelve_python_entry_points(self):
        """包清单：``scripts/`` 顶层精确 12 个 .py（含 lint_kb、conflicts）。"""
        scripts_dir = os.path.join(SKILL_DIR, "scripts")
        names = sorted(
            name
            for name in os.listdir(scripts_dir)
            if name.endswith(".py") and os.path.isfile(os.path.join(scripts_dir, name))
        )
        self.assertEqual(12, len(names), names)
        self.assertIn("lint_kb.py", names)
        self.assertIn("conflicts.py", names)


class ConstantsContractTest(unittest.TestCase):
    def test_fr_008_ledger_columns_are_the_exact_sixteen(self):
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

    def test_init_files_are_the_exact_twenty_six(self):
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
        """FR-038: 根内路径经 realpath 解析后仍可用于读写。"""
        target = fsops.resolve_within(self.root, "sub/a.txt")
        self.assertEqual(os.path.realpath(os.path.join(self.root, "sub", "a.txt")), target)

    def test_resolve_within_rejects_parent_escape(self):
        """FR-038: ``..`` 越界必须 fail-closed。"""
        with self.assertRaises(fsops.OutsideRoot):
            fsops.resolve_within(self.root, "../outside.txt")

    def test_resolve_within_rejects_absolute_escape(self):
        """FR-038: 根外绝对路径必须 fail-closed。"""
        outside = os.path.join(tempfile.gettempdir(), "pwk-outside.txt")
        with self.assertRaises(fsops.OutsideRoot):
            fsops.resolve_within(self.root, outside)

    def test_fr_038_resolve_within_rejects_link_escape(self):
        """FR-038: 符号链接 / junction 逃逸必须 fail-closed。"""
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

    def test_fr_041_atomic_write_preserves_old_content_when_replace_fails(self):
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


class UpstreamAttributionTest(unittest.TestCase):
    def test_fr_044_upstream_snapshot_removed_and_notice_retains_attribution(self):
        """FR-044: 新实现只在 `personal-work-kb/`；上游快照已删除，归属声明保留。"""
        self.assertFalse(
            os.path.exists(SNAPSHOT_DIR),
            "skills/llm-wiki/ 快照应已删除（处置记录见 skills/llm-wiki-VENDORED.md）",
        )
        self.assertFalse(
            os.path.exists(VENDOR_MANIFEST),
            "vendor-manifest.sha256 应随快照一并删除",
        )
        notice = _read("NOTICE.md")
        for literal in (UPSTREAM_REPOSITORY, UPSTREAM_COMMIT, UPSTREAM_VERSION):
            with self.subTest(literal=literal):
                self.assertIn(literal, notice)


def _tracked_package_paths():
    """``git ls-files`` 列出的技能包文件（只读、不写任何东西）。"""
    result = subprocess.run(
        ["git", "-C", REPO_ROOT, "ls-files", "--", "skills/personal-work-kb"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    if result.returncode != 0:
        raise AssertionError("git ls-files 失败：%s" % result.stderr)
    return [line for line in result.stdout.splitlines() if line.strip()]


class CommittedPackageTest(unittest.TestCase):
    def test_fr_044_committed_package_has_no_pycache_or_pyc(self):
        """FR-044: 提交树里不得有 ``__pycache__/`` 或 ``.pyc``；只校验提交树，
        不校验未跟踪的运行期缓存。必须在 git 仓库内运行（与 FR-045 同）。"""
        paths = _tracked_package_paths()
        self.assertGreater(len(paths), 0, "git ls-files 结果为空，门禁会空转通过")
        self.assertIn(
            "skills/personal-work-kb/SKILL.md",
            paths,
            "git ls-files 未查到技能包，门禁会空转通过",
        )
        offenders = [
            path
            for path in paths
            if "__pycache__/" in path or path.endswith(".pyc")
        ]
        self.assertEqual(
            [],
            offenders,
            "发布包提交树里不得含缓存文件：\n%s" % "\n".join(offenders),
        )


class ZeroSourceDiffTest(unittest.TestCase):
    def test_fr_045_packages_have_no_worktree_changes(self):
        """FR-045: 只校验门禁工作区，不校验历史提交；``packages/`` 零改动。"""
        result = subprocess.run(
            [
                "git",
                "-C",
                REPO_ROOT,
                "status",
                "--porcelain",
                "--",
                "packages",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(
            "",
            result.stdout.strip(),
            "packages/ 有工作区改动：\n%s" % result.stdout,
        )


class TraceabilityGateTest(unittest.TestCase):
    def test_fr_046_traceability_expects_all_forty_six(self):
        """FR-046: 追溯表定义 ``EXPECTED``（46 条），且实际扫描后无缺失引用。"""
        from scripts.tests import test_traceability

        expected = {"FR-%03d" % number for number in range(1, 47)}
        self.assertTrue(hasattr(test_traceability, "EXPECTED"))
        self.assertEqual(expected, set(test_traceability.EXPECTED))
        self.assertEqual(46, len(test_traceability.EXPECTED))
        missing = test_traceability.missing_fr_references()
        self.assertEqual(
            [],
            missing,
            "有 FR 没有任何测试源码引用：%s" % " ".join(missing),
        )


class QuickstartFixturesTest(unittest.TestCase):
    def test_write_quickstart_fixtures_creates_six_non_empty_files(self):
        with tempfile.TemporaryDirectory(prefix="pwk-quickstart-") as directory:
            docs_dir = os.path.join(directory, "docs")
            json_dir = os.path.join(directory, "json")
            paths = fixtures.write_quickstart_fixtures(docs_dir, json_dir)
            relative = {
                os.path.relpath(path, directory).replace("\\", "/") for path in paths
            }
            self.assertEqual(
                {
                    "docs/通知.docx",
                    "docs/统计.xlsx",
                    "docs/简报.md",
                    "docs/扫描.pdf",
                    "json/synthesis-min.json",
                    "json/session-min.json",
                },
                relative,
            )
            for path in paths:
                self.assertGreater(
                    os.path.getsize(path), 0, "夹具为空：%s" % path
                )
            for name in ("synthesis-min.json", "session-min.json"):
                with open(os.path.join(json_dir, name), "rb") as handle:
                    payload = json.loads(handle.read().decode("utf-8"))
                self.assertIn("sections", payload)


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
