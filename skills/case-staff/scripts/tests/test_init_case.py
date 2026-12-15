"""``init_case.py`` 的行为测试（T004 / TR-002、TR-003）。

断言对象是「行为与集合」而不是文案措辞（TR-011）：
- 精确集合：44 目录 / 26 模板文件 / 28 ``.gitkeep`` / 1 份规范空 ``.conflicts.json``
  （019 data-model §1 + 020-T004 + 022-T002 + 026 FR-034）；
- 摘录台账 Z：由模板逐字节生成、表头与 ``constants.Z_HEADER`` 逐字一致；
- 升级：旧项目补 ``摘录/`` 时只补 Z，既有文件 sha256 不变；
- 幂等：第二次 ``created_*`` 为空、既有文件内容哈希不变；
- 非覆盖：已存在文件记入 ``kept_files``、内容一字不改；
- ``使用说明.md``（022-T004）：老工作区只补建它、第二次运行零新增、
  成功回执仅在新建该文件时追加契约句；
- ``--dry-run`` 磁盘零改动；
- 预检拒绝（无关文件 / 半套工作区 / 非法字符与保留字 / symlink 越界 / 根缺失）
  退出码 1 且零写入；
- 占位替换只发生在新建的 ``案件信息.md``；
- ``--json`` 只输出一个 JSON 对象、列表字典序。

多数用例直接调用 ``init_case.main(argv)``（避免 Windows 子进程编码问题）；
另有若干条 ``python -I`` 子进程端到端用例钉住 CLI 契约与脚本模式导入回退。
「不存在」用布尔比较 / 精确集合（``#013-12``、``#006-22``）。
"""

import builtins
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from scripts import init_case, sync_docs
from scripts.lib import conflict_store, constants, tables

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS_DIR = os.path.dirname(HERE)
SCRIPT_PATH = os.path.join(SCRIPTS_DIR, "init_case.py")
ASSETS_DIR = os.path.join(os.path.dirname(SCRIPTS_DIR), "assets")

# 019 data-model §1.1 + 020-T004：44 个目录（父目录与子目录都列）。
EXPECTED_DIRECTORIES = {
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
    "专案协同/06-人员与组织/02-人员档案",
    "专案协同/07-抓捕筹备",
    "专案协同/07-抓捕筹备/04-对象资料",
    "专案协同/07-抓捕筹备/06-单位分册",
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
}

# 019 data-model §1.2 + 022 data-model §6：初始化写盘的 26 份模板。
EXPECTED_TEMPLATE_FILES = {
    "00-工作区/README.md",
    "01-展示区/案件索引.md",
    "案件信息.md",
    "AGENTS.md",
    "变更日志.md",
    "使用说明.md",
    "材料/00-材料登记表.md",
    "证据/证据索引.md",
    "研判/README.md",
    "研判/00-研判索引.md",
    "专案协同/README.md",
    "专案协同/03-任务盯办/00-任务台账.md",
    "专案协同/04-线索流转/00-线索台账.md",
    "专案协同/05-印证核实/00-印证台账.md",
    "专案协同/06-人员与组织/00-人员台账.md",
    "专案协同/06-人员与组织/01-组织架构.md",
    "专案协同/07-抓捕筹备/00-抓捕对象清单.md",
    "专案协同/07-抓捕筹备/01-抓捕方案.md",
    "专案协同/07-抓捕筹备/02-编组与保障.md",
    "专案协同/07-抓捕筹备/03-资料发放清单.md",
    "侦查/02-收网抓捕/00-收网记录.md",
    "侦查/03-询问讯问/00-讯问计划.md",
    "文书/00-文书登记表.md",
    "法律适用/README.md",
    "法律适用/00-索引.md",
    "摘录/00-材料摘录台账.md",
}

# 019 data-model §1.3 + 020-T004：28 个空叶子目录。
EXPECTED_GITKEEP_DIRECTORIES = {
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
    "专案协同/06-人员与组织/02-人员档案",
    "专案协同/07-抓捕筹备/04-对象资料",
    "专案协同/07-抓捕筹备/06-单位分册",
    "侦查/01-落地侦查",
    "侦查/02-收网抓捕/01-到案经过",
    "侦查/02-收网抓捕/02-案后处理",
    "侦查/04-沟通对接",
    "文书/报捕",
    "文书/起诉",
    "文书/内部审批",
}

EXPECTED_GITKEEP_FILES = {path + "/.gitkeep" for path in EXPECTED_GITKEEP_DIRECTORIES}
EXPECTED_CONFLICTS_FILE = ".conflicts.json"
EXPECTED_FILES = (
    EXPECTED_TEMPLATE_FILES | EXPECTED_GITKEEP_FILES | {EXPECTED_CONFLICTS_FILE}
)

# 022-T004 / contract §2.3：仅当「本次新建了 使用说明.md」时，成功回执追加这一句。
USAGE_GUIDE = "使用说明.md"
USAGE_GUIDE_RECEIPT = (
    "已生成 使用说明.md；不知道从哪开始就打开它，或直接问我“我现在该做什么”。"
)


def call_main(argv):
    """直接调用 ``main(argv)``，返回 (退出码, stdout, stderr)。"""
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = init_case.main(argv)
    return code, out.getvalue(), err.getvalue()


def call_json(argv):
    code, stdout, stderr = call_main(argv)
    return code, json.loads(stdout), stderr


def snapshot(root):
    """递归快照：相对路径 -> 内容 sha256；目录以尾部 ``/`` 标记。"""
    result = {}
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
        for name in dirnames:
            rel = name if rel_dir == "." else rel_dir + "/" + name
            result[rel + "/"] = "<dir>"
        for name in filenames:
            rel = name if rel_dir == "." else rel_dir + "/" + name
            full = os.path.join(dirpath, name)
            with open(full, "rb") as handle:
                result[rel] = hashlib.sha256(handle.read()).hexdigest()
    return result


def read_text(path):
    with io.open(path, "r", encoding="utf-8", newline="") as handle:
        return handle.read()


def read_bytes(path):
    with open(path, "rb") as handle:
        return handle.read()


def count_outside_fence_headings(text, heading="## 检索约定"):
    """数围栏代码块之外的二级标题（023 data-model §2.1）。

    围栏内的伪标题不是真章节；检测必须与 ``tables.FENCE_RE`` 同一口径，
    否则「已存在」判定会被示例代码骗过。
    """
    count = 0
    in_fence = False
    for line in text.splitlines():
        if tables.FENCE_RE.match(line.strip()):
            in_fence = not in_fence
            continue
        if not in_fence and line.strip() == heading:
            count += 1
    return count


def make_dir_link(target, link):
    """建一条目录链接（优先 ``os.symlink``，Windows 无权限时退回 junction）。

    平台的技能挂载在 Windows 上就是 junction；用例必须覆盖这种真实形态，
    不能因为测试机没开开发者模式就整条跳掉。
    """
    try:
        os.symlink(target, link, target_is_directory=True)
        return True
    except (OSError, NotImplementedError):
        pass
    if os.name != "nt":
        return False
    result = subprocess.run(
        ["cmd", "/c", "mklink", "/J", link, target],
        capture_output=True,
        text=True,
    )
    return result.returncode == 0


class InitCaseTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self._tmp.name, "case")
        os.mkdir(self.root)

    def tearDown(self):
        self._tmp.cleanup()

    def new_root(self, name="other"):
        path = os.path.join(self._tmp.name, name)
        os.mkdir(path)
        return path

    def init_ok(self, root=None, case_name="测试案件", case_no="", dry_run=False):
        root = self.root if root is None else root
        argv = ["--root", root, "--case-name", case_name, "--json"]
        if case_no:
            argv += ["--case-no", case_no]
        if dry_run:
            argv.append("--dry-run")
        code, payload, stderr = call_json(argv)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertTrue(payload["ok"])
        return payload


class PrecheckTest(InitCaseTestBase):
    def test_missing_root_is_rejected_without_creating_it(self):
        missing = os.path.join(self._tmp.name, "nope")
        code, payload, _ = call_json(
            ["--root", missing, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        self.assertTrue(payload["errors"][0].startswith("ROOT_MISSING:"))
        self.assertEqual(False, os.path.exists(missing))

    def test_root_that_is_a_file_is_rejected(self):
        path = os.path.join(self._tmp.name, "afile")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("x")
        code, payload, _ = call_json(
            ["--root", path, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertTrue(payload["errors"][0].startswith("ROOT_NOT_DIR:"))

    def test_case_name_is_required_on_a_fresh_root(self):
        code, payload, _ = call_json(["--root", self.root, "--json"])
        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertTrue(payload["errors"][0].startswith("CASE_NAME_MISSING:"))
        self.assertEqual({}, snapshot(self.root))

    def test_illegal_case_names_are_rejected(self):
        bad_names = [
            "CON",
            "con.txt",
            "PRN",
            "AUX",
            "NUL",
            "COM1",
            "com9.log",
            "LPT1",
            "lpt9.txt",
            "a/b",
            "a\\b",
            "bad:name",
            "bad?name",
            "bad*name",
            'bad"name',
            "bad<name",
            "bad>name",
            "bad|name",
            " leading",
            "trailing ",
            "trailing.",
            "a\nb",
            "a\tb",
        ]
        for name in bad_names:
            with self.subTest(name=name):
                root = self.new_root("name-" + str(len(os.listdir(self._tmp.name))))
                code, payload, _ = call_json(
                    ["--root", root, "--case-name", name, "--json"]
                )
                self.assertEqual(1, code)
                self.assertFalse(payload["ok"])
                self.assertTrue(
                    any(e.startswith("CASE_NAME_ILLEGAL:") for e in payload["errors"]),
                    msg=payload["errors"],
                )
                self.assertEqual({}, snapshot(root))

    def test_chinese_case_name_is_legal(self):
        payload = self.init_ok(case_name="张三盗窃案", case_no="")
        self.assertEqual(EXPECTED_FILES, set(payload["created_files"]))
        self.assertIn(
            "| 案件名称 | 张三盗窃案 |",
            read_text(os.path.join(self.root, "案件信息.md")),
        )

    def test_illegal_case_no_is_rejected(self):
        for bad in ["A:1", "A/1", "A|1", "CON", "x\ny"]:
            with self.subTest(case_no=bad):
                root = self.new_root("no-" + str(len(os.listdir(self._tmp.name))))
                code, payload, _ = call_json(
                    [
                        "--root",
                        root,
                        "--case-name",
                        "测试案件",
                        "--case-no",
                        bad,
                        "--json",
                    ]
                )
                self.assertEqual(1, code)
                self.assertTrue(
                    any(e.startswith("CASE_NO_ILLEGAL:") for e in payload["errors"]),
                    msg=payload["errors"],
                )
                self.assertEqual({}, snapshot(root))

    def test_unrelated_file_rejects_with_zero_writes(self):
        with open(os.path.join(self.root, "notes.txt"), "w", encoding="utf-8") as handle:
            handle.write("hello")
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertFalse(payload["ok"])
        self.assertTrue(
            any(e.startswith("UNRELATED_ENTRY:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))

    def test_unrelated_directory_rejects(self):
        os.mkdir(os.path.join(self.root, "材料"))
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertTrue(
            any(e.startswith("UNRELATED_ENTRY:") for e in payload["errors"])
        )
        self.assertEqual(before, snapshot(self.root))

    def test_project_base_whitelist_is_accepted(self):
        os.mkdir(os.path.join(self.root, ".git"))
        os.mkdir(os.path.join(self.root, ".opencode"))
        with open(os.path.join(self.root, ".gitignore"), "w", encoding="utf-8") as handle:
            handle.write("node_modules/\n")
        with open(os.path.join(self.root, "opencode.json"), "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        with open(os.path.join(self.root, ".env.local"), "w", encoding="utf-8") as handle:
            handle.write("X=1\n")
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(0, code, msg=payload["errors"])
        self.assertTrue(payload["ok"])
        self.assertEqual(
            EXPECTED_DIRECTORIES, set(payload["created_directories"])
        )

    def test_half_workspace_with_only_case_info_is_rejected(self):
        path = os.path.join(self.root, "案件信息.md")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("已有内容\n")
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertFalse(payload["ok"])
        self.assertTrue(
            any(e.startswith("WORKSPACE_INCOMPLETE:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))

    def test_half_workspace_with_only_agents_is_rejected(self):
        path = os.path.join(self.root, "AGENTS.md")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("已有内容\n")
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertTrue(
            any(e.startswith("WORKSPACE_INCOMPLETE:") for e in payload["errors"])
        )
        self.assertEqual(before, snapshot(self.root))

    def test_write_probe_failure_rejects_root_with_zero_writes(self):
        before = snapshot(self.root)
        with mock.patch(
            "scripts.init_case.os.open", side_effect=PermissionError("denied")
        ):
            code, payload, _ = call_json(
                ["--root", self.root, "--case-name", "测试案件", "--json"]
            )
        self.assertEqual(1, code)
        self.assertFalse(payload["ok"])
        self.assertTrue(
            payload["errors"][0].startswith("ROOT_NOT_WRITABLE:"),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))

    def test_dry_run_skips_the_write_probe(self):
        with mock.patch(
            "scripts.init_case.os.open", side_effect=PermissionError("denied")
        ) as patched:
            code, payload, _ = call_json(
                [
                    "--root",
                    self.root,
                    "--case-name",
                    "测试案件",
                    "--dry-run",
                    "--json",
                ]
            )
        self.assertEqual(0, code, msg=payload["errors"])
        patched.assert_not_called()

    def test_symlink_pointing_outside_root_is_rejected(self):
        outside = self.new_root("outside")
        with open(os.path.join(outside, "secret.txt"), "w", encoding="utf-8") as handle:
            handle.write("secret\n")
        link = os.path.join(self.root, "evil-link")
        try:
            os.symlink(outside, link, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(
                "本机无法创建符号链接（%s: %s），越界拒绝未实跑" % (type(exc).__name__, exc)
            )
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertFalse(payload["ok"])
        self.assertTrue(
            any(e.startswith("SYMLINK_OUTSIDE:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))
        self.assertFalse(os.path.exists(os.path.join(self.root, "案件信息.md")))

    def test_dot_prefixed_symlink_outside_is_also_rejected(self):
        outside = self.new_root("outside-dot")
        link = os.path.join(self.root, ".cache-link")
        try:
            os.symlink(outside, link, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(
                "本机无法创建符号链接（%s: %s），越界拒绝未实跑" % (type(exc).__name__, exc)
            )
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertTrue(
            any(e.startswith("SYMLINK_OUTSIDE:") for e in payload["errors"])
        )
        self.assertEqual(before, snapshot(self.root))

    def _create_skill_mount(self, target_name, with_skill_md):
        target = self.new_root(target_name)
        if with_skill_md:
            with open(os.path.join(target, "SKILL.md"), "w", encoding="utf-8") as handle:
                handle.write("---\nname: 测试技能\n---\n")
        mount = os.path.join(self.root, ".opencode", "skill")
        os.makedirs(mount)
        link = os.path.join(mount, "asset_test")
        if not make_dir_link(target, link):
            self.skipTest("本机无法创建目录链接（symlink 与 junction 均失败）")
        return link

    def test_platform_skill_mount_is_not_treated_as_symlink_outside(self):
        # 平台把技能挂成 `<project>/.opencode/skill/<assetId>` → 发布目录（junction）。
        # 它不是「越界写入风险」，初始化不该因此拒跑；拒跑会逼出「复制副本」，
        # 副本被对账判为手写目录后永不更新（2026-11-27 真栈实测）。
        link = self._create_skill_mount("assets-global", with_skill_md=True)
        payload = self.init_ok()
        self.assertFalse(
            any(e.startswith("SYMLINK_OUTSIDE:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(True, os.path.isdir(os.path.join(self.root, "材料/06-话单与资金/资金")))
        self.assertEqual(True, os.path.isfile(os.path.join(link, "SKILL.md")))

    def test_skill_mount_without_skill_md_is_still_rejected(self):
        # 放行只给「真的是技能挂载」的目录；目标没有 SKILL.md 仍按越界拒绝。
        self._create_skill_mount("assets-empty", with_skill_md=False)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertFalse(payload["ok"])
        self.assertTrue(
            any(e.startswith("SYMLINK_OUTSIDE:") for e in payload["errors"]),
            msg=payload["errors"],
        )


class CreationSetTest(InitCaseTestBase):
    def test_exact_directory_set_is_created(self):
        payload = self.init_ok()
        self.assertEqual(EXPECTED_DIRECTORIES, set(payload["created_directories"]))
        self.assertEqual(44, len(payload["created_directories"]))
        for rel in payload["created_directories"]:
            full = os.path.join(self.root, *rel.split("/"))
            self.assertTrue(os.path.isdir(full), msg=rel)

    def test_top_two_directories_are_workspace_and_display(self):
        payload = self.init_ok()
        self.assertEqual(
            ["00-工作区", "01-展示区"], payload["created_directories"][:2]
        )

    def test_exact_template_file_set_is_created(self):
        payload = self.init_ok(case_name="张三案", case_no="A2026-001")
        created = set(payload["created_files"])
        self.assertEqual(EXPECTED_TEMPLATE_FILES, created & EXPECTED_TEMPLATE_FILES)
        self.assertEqual(26, len(created & EXPECTED_TEMPLATE_FILES))

    def test_exact_gitkeep_file_set_is_created(self):
        payload = self.init_ok()
        created = set(payload["created_files"])
        self.assertEqual(EXPECTED_GITKEEP_FILES, created & EXPECTED_GITKEEP_FILES)
        self.assertEqual(28, len(created & EXPECTED_GITKEEP_FILES))

    def test_created_files_total_is_55_and_sorted(self):
        payload = self.init_ok()
        self.assertEqual(EXPECTED_FILES, set(payload["created_files"]))
        self.assertEqual(55, len(payload["created_files"]))
        self.assertEqual(sorted(payload["created_files"]), payload["created_files"])
        self.assertEqual(
            sorted(payload["created_directories"]), payload["created_directories"]
        )
        self.assertEqual([], payload["kept_files"])

    def test_root_snapshot_keys_are_exactly_44_dirs_and_55_files(self):
        self.init_ok()
        keys = set(snapshot(self.root))
        expected = {directory + "/" for directory in EXPECTED_DIRECTORIES}
        expected |= EXPECTED_FILES
        self.assertEqual(expected, keys)
        self.assertEqual(99, len(keys))

    def test_person_archive_dir_whitelisted(self):
        # 020-T004：人员档案与单位分册是初始化即建的固定目录，各带一个 .gitkeep。
        payload = self.init_ok()
        for relative in (
            "专案协同/06-人员与组织/02-人员档案",
            "专案协同/07-抓捕筹备/06-单位分册",
        ):
            with self.subTest(directory=relative):
                self.assertIn(relative, payload["created_directories"])
                self.assertTrue(
                    os.path.isdir(os.path.join(self.root, *relative.split("/")))
                )
                self.assertTrue(
                    os.path.isfile(
                        os.path.join(self.root, *relative.split("/"), ".gitkeep")
                    )
                )

    def test_upload_dependency_structures_exist(self):
        self.init_ok()
        self.assertTrue(os.path.isdir(os.path.join(self.root, "材料", "00-待归档")))
        self.assertTrue(
            os.path.isfile(os.path.join(self.root, "材料", "00-材料登记表.md"))
        )
        self.assertTrue(
            os.path.isdir(os.path.join(self.root, "专案协同", "00-原始记录"))
        )

    def test_gitkeep_files_are_empty(self):
        self.init_ok()
        for rel in EXPECTED_GITKEEP_FILES:
            full = os.path.join(self.root, *rel.split("/"))
            self.assertEqual(b"", read_bytes(full), msg=rel)


class ConflictsFileInitializationTest(InitCaseTestBase):
    """026 FR-034：初始化生成规范空 ``.conflicts.json``，已有文件不覆盖。"""

    def conflicts_path(self, root=None):
        return os.path.join(root or self.root, EXPECTED_CONFLICTS_FILE)

    def test_fr_034_fresh_init_creates_canonical_empty_conflicts_file(self):
        payload = self.init_ok(case_name="张三案", case_no="A2026-001")
        self.assertIn(EXPECTED_CONFLICTS_FILE, payload["created_files"])
        self.assertNotIn(EXPECTED_CONFLICTS_FILE, payload["kept_files"])
        raw = read_bytes(self.conflicts_path())
        self.assertTrue(raw.strip(), ".conflicts.json 不得为零字节")
        self.assertEqual(False, raw.startswith(b"\xef\xbb\xbf"))
        data = json.loads(raw.decode("utf-8"))
        self.assertEqual(
            {"version": 1, "project": "case", "records": []},
            data,
        )
        self.assertEqual(["version", "project", "records"], list(data))
        self.assertEqual(
            conflict_store.resolve_project(self.root), data["project"]
        )

    def test_fr_034_project_is_normalized_basename_of_realpath(self):
        root = self.new_root("Case  　ＡＢ　１２")
        self.init_ok(root=root)
        data = json.loads(read_text(self.conflicts_path(root)))
        self.assertEqual("Case AB 12", data["project"])

    def test_fr_034_project_uses_realpath_not_link_name(self):
        real = self.new_root("real-case-root")
        alias = os.path.join(self._tmp.name, "alias-link")
        if not make_dir_link(real, alias):
            self.skipTest("本机无法创建目录链接")
        self.init_ok(root=alias)
        data = json.loads(read_text(self.conflicts_path(alias)))
        self.assertEqual("real-case-root", data["project"])

    def test_fr_034_existing_conflicts_file_is_preserved_on_fresh_init(self):
        existing = b'{"version": 1, "project": "hand-made", "records": []}\n'
        path = self.conflicts_path()
        with open(path, "wb") as handle:
            handle.write(existing)
        payload = self.init_ok()
        self.assertNotIn(EXPECTED_CONFLICTS_FILE, payload["created_files"])
        self.assertIn(EXPECTED_CONFLICTS_FILE, payload["kept_files"])
        self.assertEqual(existing, read_bytes(path))

    def test_fr_034_corrupted_existing_conflicts_file_is_not_overwritten(self):
        self.init_ok()
        corrupted = b"not json at all \x00\xff"
        path = self.conflicts_path()
        with open(path, "wb") as handle:
            handle.write(corrupted)
        before = snapshot(self.root)
        payload = self.init_ok()
        self.assertIn(EXPECTED_CONFLICTS_FILE, payload["kept_files"])
        self.assertEqual([], payload["created_files"])
        self.assertEqual(before, snapshot(self.root))
        self.assertEqual(corrupted, read_bytes(path))

    def test_fr_034_existing_workspace_missing_conflicts_is_not_backfilled(self):
        # 契约 §7：已有工作区不自动补建，由首次成功 check 创建。
        self.init_ok(case_name="旧案", case_no="A001")
        os.remove(self.conflicts_path())
        payload = self.init_ok(case_name="旧案", case_no="A001")
        self.assertEqual([], payload["created_files"])
        self.assertEqual(False, os.path.exists(self.conflicts_path()))


class PlaceholderTest(InitCaseTestBase):
    def test_case_name_and_no_are_substituted_in_case_info(self):
        self.init_ok(case_name="张三盗窃案", case_no="A2026-001")
        text = read_text(os.path.join(self.root, "案件信息.md"))
        self.assertIn("| 案件名称 | 张三盗窃案 |", text)
        self.assertIn("| 案件编号 | A2026-001 |", text)
        self.assertEqual(False, "{{案名}}" in text)
        self.assertEqual(False, "{{案号}}" in text)

    def test_index_title_substitutes_case_name(self):
        # 索引模板是「占位版」，落盘时标题必须已换成真案名：
        # 否则民警第一眼看到的是 `{{案名}}`，且要到首次 digest 才被覆盖。
        self.init_ok(case_name="张三盗窃案")
        text = read_text(os.path.join(self.root, "01-展示区", "案件索引.md"))
        self.assertIn("# 案件索引 · 张三盗窃案", text)
        self.assertEqual(False, "{{" in text)
        template = read_text(os.path.join(ASSETS_DIR, "案件索引.template.md"))
        self.assertIn("{{案名}}", template)

    def test_missing_case_no_leaves_blank_cell(self):
        self.init_ok(case_name="张三案", case_no="")
        text = read_text(os.path.join(self.root, "案件信息.md"))
        self.assertIn("| 案件编号 |  |", text)
        self.assertEqual(False, "{{案号}}" in text)

    def test_all_templates_are_copied_or_substituted_byte_for_byte(self):
        name, case_no = "张三案", "A2026-001"
        self.init_ok(case_name=name, case_no=case_no)
        self.assertEqual(26, len(init_case.TEMPLATE_FILES))
        for target, template in init_case.TEMPLATE_FILES:
            with self.subTest(target=target):
                expected = read_bytes(os.path.join(ASSETS_DIR, template))
                if target in init_case.IDENTITY_TEMPLATE_FILES:
                    expected = (
                        expected.decode("utf-8")
                        .replace("{{案名}}", name)
                        .replace("{{案号}}", case_no)
                        .encode("utf-8")
                    )
                created = read_bytes(os.path.join(self.root, *target.split("/")))
                self.assertEqual(expected, created)


class ExcerptLedgerTest(InitCaseTestBase):
    """T010：摘录台账 Z 的落盘契约（019 data-model §1 / §2.1）。"""

    Z_LEDGER = "摘录/00-材料摘录台账.md"
    Z_TEMPLATE = "材料摘录台账.template.md"

    def test_z_ledger_is_generated_from_the_template_byte_for_byte(self):
        self.init_ok()
        created = read_bytes(os.path.join(self.root, *self.Z_LEDGER.split("/")))
        template = read_bytes(os.path.join(ASSETS_DIR, self.Z_TEMPLATE))
        self.assertEqual(template, created)
        self.assertEqual(False, created.startswith(b"\xef\xbb\xbf"))

    def test_z_template_matches_existing_line_endings_and_has_no_example_rows(self):
        template = read_bytes(os.path.join(ASSETS_DIR, self.Z_TEMPLATE))
        # 行尾与既有模板同一种风格（本机检出为 CRLF），不把宿主换行策略写死：
        # 仓库 blob 统一 LF，checkout 是否转 CRLF 由 core.autocrlf 决定。
        reference = read_bytes(os.path.join(ASSETS_DIR, "材料登记表.template.md"))
        self.assertEqual(
            reference.count(b"\r\n") == reference.count(b"\n"),
            template.count(b"\r\n") == template.count(b"\n"),
        )
        text = template.decode("utf-8")
        table = tables.require_table(text, constants.Z_HEADER)
        self.assertEqual([], table.raw_rows)
        self.assertEqual(False, "Z001" in text)

    def test_z_header_matches_constants_exactly(self):
        text = read_bytes(os.path.join(ASSETS_DIR, self.Z_TEMPLATE)).decode("utf-8")
        table = tables.require_table(text, constants.Z_HEADER)
        self.assertEqual(constants.Z_HEADER, table.header)
        self.assertEqual(9, len(table.header))

    def test_second_run_creates_nothing_and_changes_no_file_mtime(self):
        self.init_ok()
        before = {
            rel: os.stat(os.path.join(self.root, *rel.split("/"))).st_mtime_ns
            for rel in sorted(EXPECTED_FILES)
        }
        payload = self.init_ok()
        self.assertEqual([], payload["created_directories"])
        self.assertEqual([], payload["created_files"])
        after = {
            rel: os.stat(os.path.join(self.root, *rel.split("/"))).st_mtime_ns
            for rel in sorted(EXPECTED_FILES)
        }
        self.assertEqual(before, after)

    def test_old_project_backfills_only_z_and_keeps_existing_hashes(self):
        self.init_ok(case_name="旧案", case_no="A001")
        before = snapshot(self.root)
        shutil.rmtree(os.path.join(self.root, "摘录"))
        payload = self.init_ok(case_name="旧案", case_no="A001")
        self.assertEqual(["摘录"], payload["created_directories"])
        self.assertEqual([self.Z_LEDGER], payload["created_files"])
        self.assertEqual(
            sorted(EXPECTED_FILES - {self.Z_LEDGER}), payload["kept_files"]
        )
        after = snapshot(self.root)
        self.assertEqual(set(before), set(after))
        for rel, digest in before.items():
            if rel in ("摘录/", self.Z_LEDGER):
                continue
            self.assertEqual(digest, after[rel], msg=rel)
        self.assertEqual(
            True,
            os.path.isfile(os.path.join(self.root, *self.Z_LEDGER.split("/"))),
        )


class UsageGuideBackfillTest(InitCaseTestBase):
    """022-T004 / contract §2.2：老工作区缺《使用说明》时只补建该文件。"""

    def test_old_workspace_backfills_only_usage_guide_and_keeps_hashes(self):
        self.init_ok(case_name="旧案", case_no="A001")
        usage = os.path.join(self.root, USAGE_GUIDE)
        self.assertEqual(True, os.path.isfile(usage), msg="首次初始化应落盘 %s" % USAGE_GUIDE)
        original = read_bytes(usage)
        before = snapshot(self.root)
        os.remove(usage)

        payload = self.init_ok(case_name="旧案", case_no="A001")

        self.assertEqual([], payload["created_directories"])
        self.assertEqual([USAGE_GUIDE], payload["created_files"])
        self.assertEqual(
            sorted(EXPECTED_FILES - {USAGE_GUIDE}), payload["kept_files"]
        )
        self.assertEqual(54, len(payload["kept_files"]))
        after = snapshot(self.root)
        self.assertEqual(set(before), set(after))
        for rel, digest in before.items():
            if rel == USAGE_GUIDE:
                continue
            self.assertEqual(digest, after[rel], msg=rel)
        self.assertEqual(original, read_bytes(usage), msg="补建内容应与模板逐字节一致")


class UsageGuideIdempotencyTest(InitCaseTestBase):
    """022-T004 / contract §2.2：第二次初始化零新增、说明哈希不变。"""

    def test_second_run_creates_nothing_and_keeps_usage_guide_hash(self):
        self.init_ok(case_name="张三案", case_no="A2026-001")
        usage = os.path.join(self.root, USAGE_GUIDE)
        self.assertEqual(True, os.path.isfile(usage), msg="首次初始化应落盘 %s" % USAGE_GUIDE)
        before = read_bytes(usage)

        payload = self.init_ok(case_name="张三案", case_no="A2026-001")

        self.assertEqual([], payload["created_directories"])
        self.assertEqual([], payload["created_files"])
        self.assertEqual(sorted(EXPECTED_FILES), payload["kept_files"])
        self.assertEqual(55, len(payload["kept_files"]))
        self.assertEqual(before, read_bytes(usage))

    def test_user_edited_usage_guide_is_not_overwritten(self):
        # spec US4-AS2：用户改过《使用说明》后重跑，内容哈希不变（不是拿未改模板自比）。
        self.init_ok(case_name="张三案", case_no="A2026-001")
        usage = os.path.join(self.root, USAGE_GUIDE)
        with io.open(usage, "a", encoding="utf-8", newline="") as handle:
            handle.write("\n用户补充：我自己的备注\n")
        before = read_bytes(usage)

        payload = self.init_ok(case_name="张三案", case_no="A2026-001")

        self.assertEqual([], payload["created_files"])
        self.assertIn(USAGE_GUIDE, payload["kept_files"])
        self.assertEqual(before, read_bytes(usage))
        self.assertIn("用户补充：我自己的备注", read_text(usage))


class UsageGuideReceiptTest(InitCaseTestBase):
    """022-T004 / contract §2.3：成功回执只在本次新建说明时追加一句。"""

    def test_new_workspace_receipt_includes_usage_guide_hint(self):
        code, stdout, _ = call_main(["--root", self.root, "--case-name", "测试案件"])
        self.assertEqual(0, code)
        lines = stdout.splitlines()
        self.assertEqual(1, lines.count(USAGE_GUIDE_RECEIPT), msg=stdout)

    def test_second_run_receipt_omits_usage_guide_hint(self):
        self.init_ok()
        self.assertEqual(
            True,
            os.path.isfile(os.path.join(self.root, USAGE_GUIDE)),
            msg="第二次运行前应已存在 %s，否则「不含回执句」是空转" % USAGE_GUIDE,
        )
        code, stdout, _ = call_main(["--root", self.root])
        self.assertEqual(0, code)
        self.assertEqual(False, USAGE_GUIDE_RECEIPT in stdout, msg=stdout)

    def test_dry_run_receipt_omits_hint_and_plans_the_file(self):
        before = snapshot(self.root)
        code, stdout, _ = call_main(
            ["--root", self.root, "--case-name", "测试案件", "--dry-run"]
        )
        self.assertEqual(0, code)
        lines = stdout.splitlines()
        self.assertIn("- " + USAGE_GUIDE, lines)
        self.assertEqual(False, USAGE_GUIDE_RECEIPT in stdout, msg=stdout)
        self.assertEqual(before, snapshot(self.root))


class IdempotencyTest(InitCaseTestBase):
    def test_second_run_creates_nothing_and_keeps_everything(self):
        self.init_ok(case_name="张三案", case_no="A2026-001")
        before = snapshot(self.root)
        payload = self.init_ok(case_name="张三案", case_no="A2026-001")
        self.assertEqual([], payload["created_directories"])
        self.assertEqual([], payload["created_files"])
        self.assertEqual(sorted(EXPECTED_FILES), payload["kept_files"])
        self.assertEqual(before, snapshot(self.root))

    def test_existing_files_are_not_overwritten(self):
        self.init_ok(case_name="原名案", case_no="A001")
        changelog = os.path.join(self.root, "变更日志.md")
        with io.open(changelog, "a", encoding="utf-8", newline="") as handle:
            handle.write("\n人工追加一行\n")
        case_info_before = read_bytes(os.path.join(self.root, "案件信息.md"))
        payload = self.init_ok(case_name="改名案", case_no="A999")
        self.assertEqual([], payload["created_directories"])
        self.assertEqual([], payload["created_files"])
        self.assertIn("变更日志.md", payload["kept_files"])
        self.assertIn("人工追加一行", read_text(changelog))
        self.assertEqual(
            case_info_before, read_bytes(os.path.join(self.root, "案件信息.md"))
        )

    def test_case_name_is_optional_in_workspace_mode(self):
        self.init_ok()
        code, payload, _ = call_json(["--root", self.root, "--json"])
        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual([], payload["created_files"])
        self.assertEqual(sorted(EXPECTED_FILES), payload["kept_files"])

    def test_missing_items_are_backfilled_in_workspace_mode(self):
        self.init_ok()
        shutil.rmtree(os.path.join(self.root, "研判", "01-专题研判"))
        os.remove(os.path.join(self.root, "证据", "证据索引.md"))
        payload = self.init_ok()
        self.assertEqual(["研判/01-专题研判"], payload["created_directories"])
        self.assertEqual(
            sorted(["研判/01-专题研判/.gitkeep", "证据/证据索引.md"]),
            payload["created_files"],
        )
        self.assertEqual(
            sorted(EXPECTED_FILES - {"研判/01-专题研判/.gitkeep", "证据/证据索引.md"}),
            payload["kept_files"],
        )
        self.assertTrue(
            os.path.isfile(os.path.join(self.root, "研判", "01-专题研判", ".gitkeep"))
        )
        self.assertTrue(os.path.isfile(os.path.join(self.root, "证据", "证据索引.md")))


class PathConflictTest(InitCaseTestBase):
    def test_file_position_taken_by_directory_is_rejected(self):
        self.init_ok()
        target = os.path.join(self.root, "证据", "证据索引.md")
        os.remove(target)
        os.mkdir(target)
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertTrue(
            any(e.startswith("PATH_CONFLICT:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))

    def test_directory_position_taken_by_file_is_rejected(self):
        self.init_ok()
        target = os.path.join(self.root, "研判", "01-专题研判")
        shutil.rmtree(target)
        with open(target, "w", encoding="utf-8") as handle:
            handle.write("x\n")
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--json"]
        )
        self.assertEqual(1, code)
        self.assertTrue(
            any(e.startswith("PATH_CONFLICT:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))


class DryRunTest(InitCaseTestBase):
    def test_dry_run_writes_nothing_and_reports_full_plan(self):
        before = snapshot(self.root)
        payload = self.init_ok(dry_run=True)
        self.assertEqual(True, payload["dry_run"])
        self.assertEqual(EXPECTED_DIRECTORIES, set(payload["created_directories"]))
        self.assertEqual(EXPECTED_FILES, set(payload["created_files"]))
        self.assertEqual([], payload["kept_files"])
        self.assertEqual(before, snapshot(self.root))
        self.assertEqual([], sorted(os.listdir(self.root)))

    def test_dry_run_on_workspace_reports_only_missing(self):
        self.init_ok()
        os.remove(os.path.join(self.root, "证据", "证据索引.md"))
        before = snapshot(self.root)
        payload = self.init_ok(dry_run=True)
        self.assertEqual([], payload["created_directories"])
        self.assertEqual(["证据/证据索引.md"], payload["created_files"])
        self.assertEqual(54, len(payload["kept_files"]))
        self.assertEqual(before, snapshot(self.root))

    def test_human_output_lists_every_planned_item(self):
        # FR-006：只预演时人读输出必须给出「将创建 / 将保留清单」，
        # 不是只给计数（`--json` 不是民警的默认视角）。
        code, stdout, _ = call_main(
            ["--root", self.root, "--case-name", "测试案件", "--dry-run"]
        )
        self.assertEqual(0, code)
        lines = stdout.splitlines()
        self.assertIn("将创建目录：", lines)
        self.assertIn("将创建文件：", lines)
        self.assertIn("将保留文件：", lines)
        for path in sorted(EXPECTED_DIRECTORIES):
            self.assertIn("- " + path, lines)
        for path in sorted(EXPECTED_FILES):
            self.assertIn("- " + path, lines)

    def test_dry_run_with_unrelated_file_still_rejects(self):
        with open(os.path.join(self.root, "extra.md"), "w", encoding="utf-8") as handle:
            handle.write("x\n")
        before = snapshot(self.root)
        code, payload, _ = call_json(
            ["--root", self.root, "--case-name", "测试案件", "--dry-run", "--json"]
        )
        self.assertEqual(1, code)
        self.assertTrue(
            any(e.startswith("UNRELATED_ENTRY:") for e in payload["errors"])
        )
        self.assertEqual(before, snapshot(self.root))


class JsonContractTest(InitCaseTestBase):
    def test_json_payload_has_contract_keys_and_lists(self):
        code, payload, stderr = call_json(
            [
                "--root",
                self.root,
                "--case-name",
                "张三案",
                "--case-no",
                "A2026-001",
                "--json",
            ]
        )
        self.assertEqual(0, code)
        self.assertEqual(
            {
                "ok",
                "root",
                "dry_run",
                "created_directories",
                "created_files",
                "kept_files",
                "warnings",
                "errors",
            },
            set(payload.keys()),
        )
        self.assertEqual(True, payload["ok"])
        self.assertEqual(False, payload["dry_run"])
        self.assertEqual(os.path.abspath(self.root), payload["root"])
        self.assertEqual([], payload["warnings"])
        self.assertEqual([], payload["errors"])
        self.assertEqual("", stderr)

    def test_non_json_mode_does_not_print_json(self):
        code, stdout, _ = call_main(
            ["--root", self.root, "--case-name", "测试案件"]
        )
        self.assertEqual(0, code)
        # 空 stdout 也会让 json.loads 抛 ValueError，所以必须先钉住人读输出存在。
        lines = stdout.splitlines()
        self.assertNotEqual([], lines, "非 JSON 模式必须输出人读文本")
        self.assertEqual("案件工作区初始化完成", lines[0])
        self.assertIn("根目录：%s" % os.path.abspath(self.root), lines)
        self.assertIn("新建目录：%d 个" % len(EXPECTED_DIRECTORIES), lines)
        self.assertIn("新建文件：%d 个" % len(EXPECTED_FILES), lines)
        with self.assertRaises(ValueError):
            json.loads(stdout)

    def test_subprocess_e2e_outputs_single_json_object(self):
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        proc = subprocess.run(
            [
                sys.executable,
                "-I",
                SCRIPT_PATH,
                "--root",
                self.root,
                "--case-name",
                "张三盗窃案",
                "--case-no",
                "A2026-001",
                "--json",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=120,
        )
        stdout = proc.stdout.decode("utf-8")
        stderr = proc.stderr.decode("utf-8", "replace")
        self.assertEqual(0, proc.returncode, msg=stderr)
        payload = json.loads(stdout)
        self.assertEqual(True, payload["ok"])
        self.assertEqual(EXPECTED_DIRECTORIES, set(payload["created_directories"]))
        self.assertEqual(EXPECTED_FILES, set(payload["created_files"]))
        self.assertIn("张三", read_text(os.path.join(self.root, "案件信息.md")))


class AgentsTemplateInitTest(InitCaseTestBase):
    """023 T002 / design §3.1：新工作区的 AGENTS.md 带「检索约定」，重跑字节不变。"""

    AGENTS = "AGENTS.md"
    SECTION = "## 检索约定"

    def _agents_path(self):
        return os.path.join(self.root, self.AGENTS)

    def test_new_workspace_agents_md_contains_retrieval_rules_section(self):
        self.init_ok()
        text = read_text(self._agents_path())
        matches = [
            line.strip() for line in text.splitlines() if line.strip() == self.SECTION
        ]
        self.assertEqual(
            1,
            len(matches),
            "新初始化的 %s 应恰好含一节 `%s`，实得 %d 次"
            % (self.AGENTS, self.SECTION, len(matches)),
        )

    def test_second_init_leaves_agents_md_byte_identical(self):
        # T-003 回归钉：重复初始化不得重写 AGENTS.md。
        self.init_ok(case_name="张三案", case_no="A2026-001")
        path = self._agents_path()
        before = read_bytes(path)

        payload = self.init_ok(case_name="张三案", case_no="A2026-001")

        self.assertEqual([], payload["created_files"])
        self.assertIn(self.AGENTS, payload["kept_files"])
        self.assertEqual(before, read_bytes(path))

    def test_initialized_section_equals_template_section(self):
        # FR-005：初始化写出的「检索约定」必须与模板该节逐字一致（LF 归一后）。
        self.init_ok()
        template_text = read_text(os.path.join(ASSETS_DIR, "AGENTS.template.md"))
        expected = init_case._extract_section(template_text, self.SECTION)
        actual = init_case._extract_section(
            read_text(self._agents_path()), self.SECTION
        )
        self.assertIsNotNone(expected, "前置：模板必须含「%s」" % self.SECTION)
        self.assertIsNotNone(actual, "初始化后的 AGENTS.md 必须含「%s」" % self.SECTION)
        self.assertEqual(
            expected.replace("\r\n", "\n"),
            actual.replace("\r\n", "\n"),
            "初始化写出的「%s」与模板该节内容不一致" % self.SECTION,
        )


class UpgradeRulesTestBase(InitCaseTestBase):
    """023 T005：``--upgrade-rules`` 的最小工作区与调用辅助。

    只建升级路径需要的前置（``案件信息.md`` + 无「检索约定」的 ``AGENTS.md``），
    不复刻整套初始化夹具；需要完整工作区的用例仍用 ``InitCaseTestBase.init_ok``。
    """

    CASE_INFO = "案件信息.md"
    AGENTS = "AGENTS.md"

    def setUp(self):
        super().setUp()
        self.write_text(self.CASE_INFO, "| 案件名称 | 测试案件 |\n")
        self.write_text(self.AGENTS, "# AGENTS\n\n已有内容。\n")

    def write_text(self, relative, text):
        path = os.path.join(self.root, relative)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def agents_path(self):
        return os.path.join(self.root, self.AGENTS)

    def call_upgrade(self, *extra_args):
        """实调 CLI：``--root <root> --upgrade-rules --json``，返回 (退出码, payload)。"""
        argv = ["--root", self.root, "--upgrade-rules", "--json"]
        argv.extend(extra_args)
        code, payload, _ = call_json(argv)
        return code, payload


class SectionExtractTest(UpgradeRulesTestBase):
    """023 T005 / data-model §2.1：章节检测只认围栏外的真标题。"""

    SECTION = "## 检索约定"

    def test_fenced_pseudo_heading_does_not_count_as_existing_section(self):
        path = self.write_text(
            self.AGENTS,
            "# AGENTS\n\n"
            "下面围栏里的标题只是示例，不是真章节。\n\n"
            "```text\n"
            + self.SECTION
            + "\n"
            "这是围栏里的示例标题，不算真章节。\n"
            "```\n",
        )
        # 前置：夹具里围栏外确实没有真章节，否则「追加」会退化成 skipped。
        self.assertEqual(
            0,
            count_outside_fence_headings(read_text(path), self.SECTION),
            msg="前置：围栏外不应有真章节",
        )
        before = read_bytes(path)

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        self.assertEqual([], payload["skipped"])
        after = read_bytes(path)
        self.assertEqual(True, after.startswith(before), msg="升级只追加，原文必须是前缀")
        self.assertEqual(1, count_outside_fence_headings(after.decode("utf-8")))

    def test_template_without_section_fails_and_writes_nothing(self):
        assets = os.path.join(self._tmp.name, "assets-no-section")
        os.mkdir(assets)
        with io.open(
            os.path.join(assets, "AGENTS.template.md"),
            "w",
            encoding="utf-8",
            newline="",
        ) as handle:
            handle.write("# AGENTS 模板\n\n## 硬边界\n\n该模板没有检索约定。\n")
        patcher = mock.patch.object(init_case, "ASSETS_DIR", assets)
        patcher.start()
        self.addCleanup(patcher.stop)

        before = snapshot(self.root)
        code, payload = self.call_upgrade()

        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertEqual(
            True,
            any(e.startswith("TEMPLATE_SECTION_MISSING:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before, snapshot(self.root))


class UpgradeAppendTest(UpgradeRulesTestBase):
    """023 T006 / contract §5、data-model §2.2-§2.3：追加语义。

    全部断言走原始字节（``read_bytes``），不经文本模式重写——文本解码会把
    CRLF/BOM 的缺陷掩盖成「读起来一样」。
    """

    SECTION_HEADING = "## 检索约定"

    def write_bytes(self, relative, data):
        path = os.path.join(self.root, relative)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def test_successful_append_keeps_original_bytes_as_prefix(self):
        path = self.agents_path()
        before = read_bytes(path)

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        self.assertEqual([], payload["skipped"])
        after = read_bytes(path)
        # 契约 §5.1：原文必须是写入后内容的逐字前缀（字节级，不是文本等值）。
        self.assertEqual(True, after.startswith(before), msg="原文必须是新内容的前缀")
        self.assertGreater(len(after), len(before), msg="必须真的追加了内容")
        # 围栏外恰好一节（data-model §2.1 / §6 不变量 2）。
        self.assertEqual(
            1,
            count_outside_fence_headings(after.decode("utf-8"), self.SECTION_HEADING),
        )

    def test_crlf_line_endings_survive_in_old_and_appended_bytes(self):
        before = "# AGENTS\r\n\r\n已有内容。\r\n".encode("utf-8")
        self.assertNotIn(b"\n", before.replace(b"\r\n", b""), msg="夹具必须全 CRLF")
        path = self.write_bytes(self.AGENTS, before)

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        after = read_bytes(path)
        # 前缀逐字相等 ⇒ 原有行仍是 CRLF。
        self.assertEqual(before, after[: len(before)])
        appended = after[len(before):]
        self.assertGreater(len(appended), 0, msg="必须真的追加了内容")
        bare_lf = appended.count(b"\n") - appended.count(b"\r\n")
        self.assertEqual(0, bare_lf, msg=repr(appended[:120]))
        self.assertEqual(True, appended.endswith(b"\r\n"), msg=repr(appended[-20:]))

    def test_bom_is_kept_exactly_once(self):
        bom = b"\xef\xbb\xbf"
        before = bom + "# AGENTS\n\n已有内容。\n".encode("utf-8")
        path = self.write_bytes(self.AGENTS, before)

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        after = read_bytes(path)
        self.assertEqual(before, after[: len(before)])
        # 非空转：零写入时下面四条 BOM/前缀断言会全部成立，必须钉住「真的写了」。
        self.assertGreater(len(after), len(before), msg="必须真的追加了内容")
        # 契约 §5.3：开头一个 BOM，全文不得出现第二个。
        self.assertEqual(bom, after[: len(bom)])
        self.assertEqual(1, after.count(bom), msg="全文只允许一个 UTF-8 BOM")
        self.assertEqual(
            False, after[len(before):].startswith(bom), msg="追加内容不得带 BOM"
        )

    def test_no_trailing_newline_gets_blank_line_before_heading(self):
        before = "# AGENTS\n\n已有内容。".encode("utf-8")
        self.assertEqual(False, before.endswith(b"\n"), msg="夹具必须不以换行结尾")
        path = self.write_bytes(self.AGENTS, before)

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        after = read_bytes(path)
        self.assertEqual(before, after[: len(before)])
        appended = after[len(before):]
        # data-model §2.2：补一个 NL 续行，再补一个 NL 形成空行，标题独立成行。
        self.assertEqual(
            True,
            appended.startswith(b"\n\n" + self.SECTION_HEADING.encode("utf-8")),
            msg=repr(appended[:40]),
        )

    def test_dry_run_previews_section_and_writes_nothing(self):
        before = snapshot(self.root)

        code, payload = self.call_upgrade("--dry-run")

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["dry_run"])
        self.assertIn(self.SECTION_HEADING, payload["preview"])
        self.assertEqual([], payload["changed_files"])
        # data-model §6 不变量 4：整棵工作区快照不变（零写入）。
        self.assertEqual(before, snapshot(self.root))


class UpgradePrecheckTest(UpgradeRulesTestBase):
    """023 T007 / contract §1.1、§2、§4：参数冲突与前置缺失。

    两类失败都必须「退出 1、零写入」：参数冲突在预检最前拦截，
    缺前置文件在写盘前拦截；用整棵工作区快照钉住「净写入为零」。
    """

    def assert_zero_write_rejection(self, code, payload, before, prefix):
        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertEqual(
            True,
            any(e.startswith(prefix + ":") for e in payload["errors"]),
            msg=payload["errors"],
        )
        # 字节级快照相等：不只看文件是否还在，还要钉住内容一字未改。
        self.assertEqual(before, snapshot(self.root))

    def test_case_name_with_upgrade_rules_is_arg_conflict(self):
        before = snapshot(self.root)

        code, payload = self.call_upgrade("--case-name", "X")

        self.assert_zero_write_rejection(code, payload, before, "ARG_CONFLICT")

    def test_case_no_with_upgrade_rules_is_arg_conflict(self):
        before = snapshot(self.root)

        code, payload = self.call_upgrade("--case-no", "A2026-001")

        self.assert_zero_write_rejection(code, payload, before, "ARG_CONFLICT")

    def test_empty_case_name_with_upgrade_rules_is_arg_conflict(self):
        # 契约 §1.1「同传即冲突」不区分值是否为空：空串仍是传了参数。
        # 前置：空串确实没有被 argparse 吞成 None（否则本用例测不到冲突判定）。
        before = snapshot(self.root)

        code, payload = self.call_upgrade("--case-name", "")

        self.assert_zero_write_rejection(code, payload, before, "ARG_CONFLICT")

    def test_missing_agents_md_is_workspace_incomplete(self):
        os.remove(self.agents_path())
        # 前置：确实已删掉，否则下面的拒绝可能来自别的原因（空转）。
        self.assertEqual(False, os.path.exists(self.agents_path()))
        before = snapshot(self.root)

        code, payload = self.call_upgrade()

        self.assert_zero_write_rejection(code, payload, before, "WORKSPACE_INCOMPLETE")
        self.assertEqual(False, os.path.exists(self.agents_path()))

    def test_missing_case_info_is_workspace_incomplete(self):
        case_info = os.path.join(self.root, self.CASE_INFO)
        os.remove(case_info)
        self.assertEqual(False, os.path.exists(case_info))
        before = snapshot(self.root)

        code, payload = self.call_upgrade()

        self.assert_zero_write_rejection(code, payload, before, "WORKSPACE_INCOMPLETE")
        self.assertEqual(False, os.path.exists(case_info))


class UpgradeChangelogRuntimeFailureTest(UpgradeRulesTestBase):
    """023 终审 I-2 / contract §6：``sync_docs`` 运行时不可导入只 warning，不失败。

    两次惰性导入（``from scripts import sync_docs`` 与回退 ``import sync_docs``）
    都在 ``try`` 之外时，环境损坏会让已写好的 AGENTS.md 冒泡成 ``INTERNAL_ERROR``
    （退出 2），违背「日志任何问题只 warning」。本用例钉住修好后的契约。
    """

    CHANGELOG = "变更日志.md"
    OLD_ROW = "| 2026-01-02 | 既有旧行 | AGENTS.md | 人工 | 历史 |"

    def write_changelog(self):
        header = tuple(sync_docs.CHANGELOG_HEADER)
        text = (
            "# 变更日志\n\n"
            "> 只追加，不修改历史行。\n\n"
            "| " + " | ".join(header) + " |\n"
            "|" + "---|" * len(header) + "\n"
            + self.OLD_ROW + "\n"
        )
        path = os.path.join(self.root, self.CHANGELOG)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def test_sync_docs_import_failure_only_warns_and_keeps_log(self):
        changelog = self.write_changelog()
        before_changelog = read_bytes(changelog)
        before_agents = read_bytes(self.agents_path())
        real_import = builtins.__import__

        def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "scripts" and fromlist and "sync_docs" in fromlist:
                raise ImportError("模拟 scripts.sync_docs 不可用")
            if name == "sync_docs":
                raise ImportError("模拟 sync_docs 不可用")
            return real_import(name, globals, locals, fromlist, level)

        with mock.patch("builtins.__import__", side_effect=guarded_import):
            code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        self.assertEqual([], payload["skipped"])
        self.assertEqual(
            True,
            any(w.startswith("CHANGELOG_UNAVAILABLE:") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        # 日志问题不影响已完成的 AGENTS.md 追加。
        after_agents = read_bytes(self.agents_path())
        self.assertEqual(before_agents, after_agents[: len(before_agents)])
        self.assertGreater(len(after_agents), len(before_agents))
        # 无法导入 ⇒ 不改写日志，既有字节逐字不动。
        self.assertEqual(before_changelog, read_bytes(changelog))


class UpgradeIdempotencyTest(UpgradeRulesTestBase):
    """023 T008 / contract §6、§7、data-model §4、§6：幂等与变更日志留痕。

    全部文件断言走原始字节（``read_bytes``）：变更日志的旧行必须逐字不变，
    只钉「文件变长了」会把整份覆盖的缺陷放过去。每个用例各自独立，
    基础夹具提供全新的最小工作区。
    """

    CHANGELOG = "变更日志.md"
    SECTION_HEADING = "## 检索约定"
    OLD_ROW = "| 2026-01-02 | 既有旧行 | AGENTS.md | 人工 | 历史 |"
    NEW_CONTENT = "补建 AGENTS.md「检索约定」"
    NEW_AFFECTED = "AGENTS.md"
    NEW_OPERATOR = "AI"
    NEW_NOTE = "init_case.py --upgrade-rules"

    def changelog_path(self):
        return os.path.join(self.root, self.CHANGELOG)

    def write_changelog(self, header=None):
        """写一份标准 5 列表头的变更日志，已含一条既有行。"""
        header = (
            tuple(sync_docs.CHANGELOG_HEADER) if header is None else tuple(header)
        )
        text = (
            "# 变更日志\n\n"
            "> 只追加，不修改历史行。\n\n"
            "| " + " | ".join(header) + " |\n"
            "|" + "---|" * len(header) + "\n"
            + self.OLD_ROW + "\n"
        )
        path = self.changelog_path()
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def assert_section_appended(self, before_bytes):
        """钉住 AGENTS.md 真的追加了唯一一节，且原文逐字为前缀。"""
        after = read_bytes(self.agents_path())
        self.assertGreater(
            len(after), len(before_bytes), msg="AGENTS.md 必须真的被追加"
        )
        self.assertEqual(before_bytes, after[: len(before_bytes)])
        self.assertEqual(
            1,
            count_outside_fence_headings(
                after.decode("utf-8"), self.SECTION_HEADING
            ),
        )
        return after

    def test_second_run_is_skipped_and_touches_neither_file(self):
        self.write_changelog()
        initial_agents = read_bytes(self.agents_path())
        initial_changelog = read_bytes(self.changelog_path())

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        self.assertEqual([], payload["skipped"])
        # 前置：首跑必须真的改了两份文件，否则二次「字节不变」是空转。
        self.assert_section_appended(initial_agents)
        self.assertNotEqual(
            initial_changelog, read_bytes(self.changelog_path()), msg="首跑应写变更日志"
        )
        agents_before = read_bytes(self.agents_path())
        changelog_before = read_bytes(self.changelog_path())

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        self.assertEqual(["AGENTS.md"], payload["skipped"])
        self.assertEqual([], payload["changed_files"])
        self.assertEqual(agents_before, read_bytes(self.agents_path()))
        self.assertEqual(changelog_before, read_bytes(self.changelog_path()))

    def test_changelog_gets_exactly_one_new_row_and_keeps_old_row_bytes(self):
        path = self.write_changelog()
        before = read_bytes(path)
        old_row_bytes = (self.OLD_ROW + "\n").encode("utf-8")
        self.assertEqual(1, before.count(old_row_bytes), msg="前置：旧行应恰好一次")

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        self.assertEqual([], payload["warnings"], msg=payload["warnings"])
        after = read_bytes(path)
        # 契约 §6：追加前后既有行的字节逐字不变（不是「文件变长」）。
        self.assertIn(old_row_bytes, after, msg="旧行必须逐字保留")
        table = tables.require_table(after.decode("utf-8"), sync_docs.CHANGELOG_HEADER)
        self.assertEqual(2, len(table.rows), msg=table.raw_rows)
        date, content, affected, operator, note = table.raw_rows[-1]
        self.assertRegex(date, r"^\d{4}-\d{2}-\d{2}$")
        self.assertEqual(self.NEW_CONTENT, content)
        self.assertEqual(self.NEW_AFFECTED, affected)
        self.assertEqual(self.NEW_OPERATOR, operator)
        self.assertEqual(self.NEW_NOTE, note)
        # data-model §4：恰一行新记录，不重复追加。
        self.assertEqual(1, after.decode("utf-8").count(self.NEW_CONTENT))

    def test_missing_changelog_warns_but_still_appends_agents(self):
        path = self.changelog_path()
        self.assertEqual(False, os.path.exists(path), msg="前置：变更日志不存在")
        before_agents = read_bytes(self.agents_path())

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        # m7：警告必须钉到具体码，不能只断言「有警告」（别的 warning 也算过）。
        self.assertEqual(
            True,
            any(w.startswith("CHANGELOG_MISSING:") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        self.assert_section_appended(before_agents)
        # 契约 §6：日志缺失只进 warnings，不代建文件。
        self.assertEqual(False, os.path.exists(path))

    def test_broken_changelog_header_warns_and_leaves_changelog_untouched(self):
        broken = ("日子",) + tuple(sync_docs.CHANGELOG_HEADER[1:])
        path = self.write_changelog(header=broken)
        before_changelog = read_bytes(path)
        before_agents = read_bytes(self.agents_path())
        # 前置：坏表头确实不是契约表头，否则本用例退化成「正常写入」。
        self.assertEqual(
            True,
            tables.find_table(
                before_changelog.decode("utf-8"), sync_docs.CHANGELOG_HEADER
            )
            is None,
        )

        code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        self.assertEqual(
            True,
            any(w.startswith("CHANGELOG_HEADER_MISSING:") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        self.assertEqual(before_changelog, read_bytes(path))
        self.assert_section_appended(before_agents)


class UpgradeRollbackTest(UpgradeRulesTestBase):
    """023 T013b / contract §4、§5：回读校验失败必须截断回滚。

    这是对**已实现行为**（T011 的 ``_rollback_append`` + ``APPEND_VERIFY_FAILED``）
    的回归钉，因此本用例一开始就是绿的，不是红先写。

    变异点：把模块全局的 ``_append_section_bytes`` 换成返回
    「原文 + 无章节垃圾」。垃圾前缀仍等于原文（过 ``startswith``），
    但围栏外没有真正的 ``## 检索约定`` ⇒ 回读校验必然失败。
    这样用例只考验一件事：失败后文件是否真的被截回原文长度。
    """

    CHANGELOG = "变更日志.md"
    CORRUPTION = b"\n\nCORRUPTED-NO-SECTION"
    SECTION_HEADING = "## 检索约定"

    def test_verify_failure_rolls_back_agents_and_leaves_changelog_alone(self):
        agents = self.agents_path()
        before_agents = read_bytes(agents)
        before_snapshot = snapshot(self.root)
        changelog = os.path.join(self.root, self.CHANGELOG)
        self.assertEqual(False, os.path.exists(changelog), msg="前置：变更日志初始不存在")
        # 前置：注入的垃圾里确实没有真章节，否则失败可能来自别的原因（空转）。
        self.assertEqual(
            0,
            count_outside_fence_headings(
                self.CORRUPTION.decode("utf-8"), self.SECTION_HEADING
            ),
        )

        def corrupt(data, section):
            # 真实形状：``_append_section_bytes`` 返回的是「分隔符 + 章节」尾段，
            # 不含原文；这里同样只返回尾段，避免用例靠「原文被重复」蒙混过关。
            return self.CORRUPTION

        with mock.patch.object(
            init_case, "_append_section_bytes", side_effect=corrupt
        ):
            code, payload = self.call_upgrade()

        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertEqual(
            True,
            any(e.startswith("APPEND_VERIFY_FAILED:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual([], payload["changed_files"])
        # contract §4「零（净）」：截断回滚后 AGENTS.md 逐字节等于原文。
        self.assertEqual(before_agents, read_bytes(agents))
        # 回滚发生在留痕之前：变更日志不得被创建或修改。
        self.assertEqual(False, os.path.exists(changelog))
        self.assertEqual(before_snapshot, snapshot(self.root))


class UpgradeReadFailureTest(UpgradeRulesTestBase):
    """023 终审：读 AGENTS.md 失败必须报 ``AGENTS_UNREADABLE`` 且零写入。

    这是对**已实现行为**的回归钉，一开始就是绿的；不声称它是 TDD 新红。
    """

    def test_unreadable_agents_reports_error_with_zero_writes(self):
        before_snapshot = snapshot(self.root)
        real_read = init_case._read_bytes

        def read(path):
            if os.path.basename(path) == self.AGENTS:
                raise OSError("模拟读取失败")
            return real_read(path)

        with mock.patch.object(init_case, "_read_bytes", side_effect=read):
            code, payload = self.call_upgrade()

        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertEqual(
            True,
            any(e.startswith("AGENTS_UNREADABLE:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual(before_snapshot, snapshot(self.root))


class UpgradeDuplicateSectionTest(UpgradeRulesTestBase):
    """023 终审 / contract §5：回读必须确认围栏外**恰好一节**，不是「存在即可」。

    并发升级两次追加会让同一节出现两遍；若只查「存在」，两个进程都会报 ok。
    这里注入「同一节出现两次」的真实尾段形状，要求升级失败并回滚。
    """

    SECTION_HEADING = "## 检索约定"

    def test_duplicate_section_from_append_fails_and_rolls_back(self):
        agents = self.agents_path()
        before_agents = read_bytes(agents)
        before_snapshot = snapshot(self.root)

        def duplicate(data, section):
            # 尾段 = 分隔符 + 章节；重复一遍章节模拟并发二次追加。
            section_bytes = section.encode("utf-8")
            return b"\n\n" + section_bytes + b"\n\n" + section_bytes + b"\n"

        with mock.patch.object(
            init_case, "_append_section_bytes", side_effect=duplicate
        ):
            code, payload = self.call_upgrade()

        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self.assertEqual(
            True,
            any(e.startswith("APPEND_VERIFY_FAILED:") for e in payload["errors"]),
            msg=payload["errors"],
        )
        self.assertEqual([], payload["changed_files"])
        # 回滚后 AGENTS.md 与整棵树都必须逐字节回到升级前。
        self.assertEqual(before_agents, read_bytes(agents))
        self.assertEqual(before_snapshot, snapshot(self.root))


class UpgradeRealEntryTest(UpgradeRulesTestBase):
    """023 终审 I-2：``python -I`` 子进程真实入口（回归钉，一开始就是绿的）。

    覆盖「``scripts`` 不是包 ⇒ 回退 ``import sync_docs``」这条真实导入路径；
    子进程环境与主进程隔离，能抓到只在 CLI 入口才出现的错误。
    """

    CHANGELOG = "变更日志.md"
    SECTION_HEADING = "## 检索约定"

    def test_upgrade_rules_via_isolated_subprocess(self):
        agents = self.agents_path()
        before = read_bytes(agents)
        changelog = os.path.join(self.root, self.CHANGELOG)
        self.assertEqual(False, os.path.exists(changelog), msg="前置：变更日志不存在")
        env = dict(os.environ, PYTHONIOENCODING="utf-8")

        result = subprocess.run(
            [
                sys.executable,
                "-I",
                SCRIPT_PATH,
                "--root",
                self.root,
                "--upgrade-rules",
                "--json",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
            env=env,
        )

        self.assertEqual(0, result.returncode, msg=result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(True, payload["ok"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        after = read_bytes(agents)
        self.assertEqual(before, after[: len(before)], msg="原文必须是新内容前缀")
        self.assertGreater(len(after), len(before), msg="必须真的追加了内容")
        self.assertEqual(
            1, count_outside_fence_headings(after.decode("utf-8"), self.SECTION_HEADING)
        )
        self.assertEqual(False, os.path.exists(changelog), msg="日志缺失不得代建")
        self.assertEqual(
            True,
            any(w.startswith("CHANGELOG_MISSING:") for w in payload["warnings"]),
            msg=payload["warnings"],
        )

    def test_upgrade_rules_with_changelog_reaches_script_mode_import(self):
        # 上一条用例没有变更日志，``_append_changelog`` 在读取阶段就返回
        # ``CHANGELOG_MISSING``，走不到 ``import sync_docs``。这里放一份合法日志，
        # 让子进程真正执行「``scripts`` 不是包 ⇒ 回退 ``import sync_docs``」并留痕；
        # 若回退导入分支不可用，会落到 ``CHANGELOG_UNAVAILABLE``（或退出 2）。
        old_row = "| 2026-01-02 | 既有旧行 | AGENTS.md | 人工 | 历史 |"
        header = tuple(sync_docs.CHANGELOG_HEADER)
        changelog = os.path.join(self.root, self.CHANGELOG)
        with io.open(changelog, "w", encoding="utf-8", newline="") as handle:
            handle.write(
                "# 变更日志\n\n"
                "| " + " | ".join(header) + " |\n"
                "|" + "---|" * len(header) + "\n"
                + old_row + "\n"
            )
        before_changelog = read_bytes(changelog)
        before_agents = read_bytes(self.agents_path())
        env = dict(os.environ, PYTHONIOENCODING="utf-8")

        result = subprocess.run(
            [
                sys.executable,
                "-I",
                SCRIPT_PATH,
                "--root",
                self.root,
                "--upgrade-rules",
                "--json",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
            env=env,
        )

        self.assertEqual(0, result.returncode, msg=result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(True, payload["ok"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        # 导入成功且留痕正常时不应有任何 warning；出现 CHANGELOG_UNAVAILABLE
        # 就说明回退导入分支没走到/走不通。
        self.assertEqual([], payload["warnings"], msg=payload["warnings"])
        after_changelog = read_bytes(changelog)
        self.assertEqual(
            before_changelog,
            after_changelog[: len(before_changelog)],
            msg="变更日志旧字节必须是新内容前缀",
        )
        self.assertEqual(
            1,
            after_changelog.decode("utf-8").count("补建 AGENTS.md「检索约定」"),
        )
        table = tables.require_table(
            after_changelog.decode("utf-8"), sync_docs.CHANGELOG_HEADER
        )
        self.assertEqual(2, len(table.rows), msg=table.raw_rows)
        self.assertEqual("补建 AGENTS.md「检索约定」", table.raw_rows[-1][1])
        after_agents = read_bytes(self.agents_path())
        self.assertEqual(before_agents, after_agents[: len(before_agents)])


class UpgradeHumanOutputTest(UpgradeRulesTestBase):
    """023 终审 I-3：``emit_upgrade`` 人读输出四态（回归钉，一开始就是绿的）。

    一律走 ``call_main([...])``（不带 ``--json``），断言 stdout / stderr 的关键行；
    dry-run 另钉「跑前跑后 AGENTS.md 字节不变」。
    """

    def call_upgrade_human(self, *extra_args):
        argv = ["--root", self.root, "--upgrade-rules"]
        argv.extend(extra_args)
        return call_main(argv)

    def test_success_output(self):
        code, out, err = self.call_upgrade_human()

        self.assertEqual(0, code, msg=err)
        for expected in (
            "已补建 AGENTS.md「检索约定」",
            "根目录：",
            "变更文件：1 个",
            "- AGENTS.md",
            "跳过文件：0 个",
            "警告：",
            "- CHANGELOG_MISSING:",
        ):
            self.assertIn(expected, out)

    def test_skipped_output(self):
        code, _out, err = self.call_upgrade_human()
        self.assertEqual(0, code, msg=err)

        code, out, err = self.call_upgrade_human()

        self.assertEqual(0, code, msg=err)
        self.assertIn("AGENTS.md 已有「检索约定」，未改动", out)
        self.assertIn("变更文件：0 个", out)
        self.assertIn("跳过文件：1 个", out)

    def test_dry_run_output_and_zero_write(self):
        before = read_bytes(self.agents_path())

        code, out, err = self.call_upgrade_human("--dry-run")

        self.assertEqual(0, code, msg=err)
        self.assertIn("预演完成（未写盘）", out)
        self.assertIn("将追加到 AGENTS.md：", out)
        self.assertIn("## 检索约定", out)
        self.assertEqual(before, read_bytes(self.agents_path()))

    def test_failure_output_goes_to_stderr(self):
        os.remove(self.agents_path())
        self.assertEqual(False, os.path.exists(self.agents_path()), msg="前置：已删除")

        code, out, err = self.call_upgrade_human()

        self.assertEqual(1, code)
        self.assertEqual("", out)
        self.assertIn("升级失败（详见 errors）", err)
        self.assertIn("- WORKSPACE_INCOMPLETE:", err)


class UpgradeWriteFailureIntegrationTest(UpgradeRulesTestBase):
    """023 终审 I-4：写失败 / 回读失败 / 日志写失败的集成回滚链。

    三条都真实走到 ``_apply_upgrade`` 的写盘 / 回读 / 留痕路径（不是只调 helper），
    且都是对**已实现行为**的回归钉，一开始就是绿的。
    """

    CHANGELOG = "变更日志.md"
    OLD_ROW = "| 2026-01-02 | 既有旧行 | AGENTS.md | 人工 | 历史 |"

    def write_changelog(self):
        header = tuple(sync_docs.CHANGELOG_HEADER)
        text = (
            "# 变更日志\n\n"
            "> 只追加，不修改历史行。\n\n"
            "| " + " | ".join(header) + " |\n"
            "|" + "---|" * len(header) + "\n"
            + self.OLD_ROW + "\n"
        )
        path = os.path.join(self.root, self.CHANGELOG)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    @staticmethod
    def _assert_rolled_back_error(payload):
        for error in payload["errors"]:
            if error.startswith("AGENTS_UNREADABLE:") and "，已回滚" in error:
                return
        raise AssertionError("缺少带「，已回滚」的 AGENTS_UNREADABLE：%r" % payload["errors"])

    def test_write_failure_midway_rolls_back_agents(self):
        agents = self.agents_path()
        before_agents = read_bytes(agents)
        before_snapshot = snapshot(self.root)
        changelog = os.path.join(self.root, self.CHANGELOG)
        self.assertEqual(False, os.path.exists(changelog), msg="前置：日志不存在")
        real_open = open
        state = {"triggered": False}

        class HalfWriteHandle:
            """代理真实句柄：首次写入只落一半字节，然后抛 OSError。"""

            def __init__(self, handle):
                self._handle = handle

            def __getattr__(self, name):
                return getattr(self._handle, name)

            def __enter__(self):
                return self

            def __exit__(self, *exc_info):
                self._handle.close()
                return False

            def write(self, data):
                half = len(data) // 2
                self._handle.write(data[:half])
                self._handle.flush()
                raise OSError("模拟写入中途失败")

        def guarded(path, mode="r", *args, **kwargs):
            if (
                not state["triggered"]
                and os.path.basename(os.fspath(path)) == "AGENTS.md"
                and mode == "r+b"
            ):
                state["triggered"] = True
                return HalfWriteHandle(real_open(path, mode, *args, **kwargs))
            return real_open(path, mode, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=guarded):
            code, payload = self.call_upgrade()

        self.assertEqual(True, state["triggered"], msg="前置：写失败分支未被触发")
        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        self._assert_rolled_back_error(payload)
        self.assertEqual(before_agents, read_bytes(agents))
        self.assertEqual(False, os.path.exists(changelog))
        self.assertEqual(before_snapshot, snapshot(self.root))

    def test_verify_readback_failure_rolls_back_agents(self):
        agents = self.agents_path()
        before_agents = read_bytes(agents)
        before_snapshot = snapshot(self.root)
        real_read = init_case._read_bytes
        counters = {"agents": 0}

        def reader(path):
            if os.path.basename(path) == self.AGENTS:
                counters["agents"] += 1
                if counters["agents"] == 1:
                    return real_read(path)
                raise OSError("模拟回读失败")
            return real_read(path)

        with mock.patch.object(init_case, "_read_bytes", side_effect=reader):
            code, payload = self.call_upgrade()

        # 前置：第 1 次是第 5 步读原文，第 2 次正是回读校验。
        self.assertEqual(2, counters["agents"], msg="AGENTS.md 读取次数前提不成立")
        self.assertEqual(1, code)
        self.assertEqual(False, payload["ok"])
        for error in payload["errors"]:
            if error.startswith("APPEND_VERIFY_FAILED:") and "，已回滚" in error:
                break
        else:
            raise AssertionError(
                "缺少带「，已回滚」的 APPEND_VERIFY_FAILED：%r" % payload["errors"]
            )
        self.assertEqual(before_agents, read_bytes(agents))
        self.assertEqual(before_snapshot, snapshot(self.root))

    def test_changelog_write_failure_only_warns(self):
        changelog = self.write_changelog()
        before_changelog = read_bytes(changelog)
        before_agents = read_bytes(self.agents_path())
        real_open = open

        def guarded(path, mode="r", *args, **kwargs):
            if (
                os.path.basename(os.fspath(path)) == self.CHANGELOG
                and mode == "wb"
            ):
                raise OSError("模拟日志写入失败")
            return real_open(path, mode, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=guarded):
            code, payload = self.call_upgrade()

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual(True, payload["ok"])
        self.assertEqual(["AGENTS.md"], payload["changed_files"])
        self.assertEqual(
            True,
            any(w.startswith("CHANGELOG_WRITE_FAILED:") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        self.assertEqual(before_changelog, read_bytes(changelog))
        after_agents = read_bytes(self.agents_path())
        self.assertEqual(before_agents, after_agents[: len(before_agents)])
        self.assertGreater(len(after_agents), len(before_agents))


class RollbackAppendIfUnchangedTest(unittest.TestCase):
    """023 修复轮 2 / contract §4、§5：部分写失败也必须截断回滚。

    直接调用 ``_rollback_append_if_unchanged``，用临时文件分别构造四种真实落盘：

    - 只写进半截尾段（写失败，如 ENOSPC）→ 长度小于 ``expected_size``，必须截断；
    - 尾段写完整 → 长度等于 ``expected_size``，必须截断；
    - 并发写入者又追加了字节（大于 ``expected_size``）→ 绝不能截断（会误删别人内容）；
    - 并发写入者覆盖了尾段（长度相同但内容不同）→ 也绝不能截断。

    其中只有「半截尾段」是旧实现的退化面：旧实现只认 ``size == expected_size``，
    半截尾段会被判「已改动」而拒绝截断，残留半截内容，违反「净写入为零」。
    其余三条钉住新守卫的边界（完整写入仍截断、并发写入一律不截断）。
    """

    ORIGINAL = "# AGENTS\n\n已有内容。\n".encode("utf-8")
    TAIL = b"\n\n## \xe6\xa3\x80\xe7\xb4\xa2\xe7\xba\xa6\xe5\xae\x9a\n\n- x\n"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = os.path.join(self._tmp.name, "AGENTS.md")
        self.expected_size = len(self.ORIGINAL) + len(self.TAIL)

    def write(self, data):
        with open(self.path, "wb") as handle:
            handle.write(data)

    def read(self):
        with open(self.path, "rb") as handle:
            return handle.read()

    def call(self):
        return init_case._rollback_append_if_unchanged(
            self.path, len(self.ORIGINAL), self.expected_size, self.TAIL
        )

    def test_partial_tail_is_truncated_back_to_original(self):
        partial = self.TAIL[: len(self.TAIL) // 2]
        self.write(self.ORIGINAL + partial)
        size = os.path.getsize(self.path)
        # 前置：确实是「原文 + 半截尾段」，长度落在原文与完整尾段之间。
        self.assertEqual(True, len(self.ORIGINAL) < size < self.expected_size)

        rolled_back = self.call()

        self.assertEqual(True, rolled_back)
        self.assertEqual(self.ORIGINAL, self.read())

    def test_full_tail_is_truncated_back_to_original(self):
        self.write(self.ORIGINAL + self.TAIL)
        self.assertEqual(self.expected_size, os.path.getsize(self.path))

        rolled_back = self.call()

        self.assertEqual(True, rolled_back)
        self.assertEqual(self.ORIGINAL, self.read())

    def test_concurrent_extra_suffix_is_not_truncated(self):
        concurrent = self.ORIGINAL + self.TAIL + b"# other writer\n"
        self.write(concurrent)
        self.assertEqual(True, os.path.getsize(self.path) > self.expected_size)

        rolled_back = self.call()

        self.assertEqual(False, rolled_back)
        self.assertEqual(concurrent, self.read())

    def test_concurrent_overwrite_of_tail_is_not_truncated(self):
        # 长度相同、内容不同：单看大小会误判成「本进程尾段」。
        overwritten = self.ORIGINAL + b"Z" * len(self.TAIL)
        self.write(overwritten)
        self.assertEqual(self.expected_size, os.path.getsize(self.path))

        rolled_back = self.call()

        self.assertEqual(False, rolled_back)
        self.assertEqual(overwritten, self.read())


if __name__ == "__main__":
    unittest.main()
