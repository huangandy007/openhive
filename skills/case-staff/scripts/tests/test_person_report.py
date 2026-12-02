"""人员研判报告（收网下发版）脚本用例。

本文件由 020-person-report 的多个任务共同追加，所以夹具只在这里建一次：

- ``make_case(people=N)``：建临时案件根、跑 ``init_case``、经
  ``validate_fixtures`` 写人员台账 / 人员档案 / 抓捕对象清单，返回 ``root``；
- ``read(root, rel)``：按项目相对路径读生成物。

T001 只钉夹具本身（``test_fixture_smoke``）：``init_case`` 退出 0、台账存在、
追加一行后表体行数 +1。表头 10 列的断言归 T003/T004，本任务不做。

T004 追加 ``test_fixture_archive_skeleton_matches_template``：``assets/人员档案.template.md``
的标题行与表头行必须逐字出现在夹具生成的 ``P001-张三.md`` 里（模板与夹具同一骨架）。

T005 追加 ``Migrate8To10Test``：``migrate`` 把 8 列台账机械升级为 10 列（表头逐字、
数据行只多两个空单元格）、二次运行 skipped 且字节不变、坏表头退出 2 零写入。

T006 追加 ``ArchiveParseTest``：``lib.person_report_model.parse_archive`` 按 data-model
§2 解析档案骨架——四大块齐全时各表/正文落到 ``Archive``；缺块、坏表头、AI 建议缺
四要素各出对应 ``Warning``；``适用`` 缺省按「可能涉嫌罪名」。

T007 追加 ``LedgerLoadTest``：``load_people`` / ``load_arrest`` 按 data-model §1 / §4
读台账与抓捕清单——10 列逐字段、单位按清单首次出现顺序、缺抓捕单位逐行标记、
台账/清单缺失与表头不符转 ``LoadError``；另钉档案 H1 的 ``pid`` / ``name``。

T008 追加 ``GapComputeTest``：``compute_gaps`` 把档案空字段 / 空表 / 罪名无证据 /
台账对象页链接不一致算成非阻断缺口，每条带「找谁 / 去哪找」；档案缺失只出
``ARCHIVE_MISSING`` 且不出阻断级 code。

T016 追加 ``IdempotencyTest``：全案 render 跑两次，``written`` 与三份 Markdown
逐字节相等，且顺序恰为台账行序（不是 pid 字典序）；``check`` 前后目录快照相等。
"""

import datetime
import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest import mock

from scripts import person_report, validate_case
from scripts.lib import tables
from scripts.lib.constants import ARCHIVE_DIR, GAP_LOOKUP
from scripts.lib.person_report_model import (
    ArrestView,
    LoadError,
    Person,
    compute_gaps,
    load_arrest,
    load_people,
    parse_archive,
    render_main_doc,
    render_object_page,
)
from scripts.tests.validate_fixtures import (
    CASE_INFO,
    P_LEDGER,
    append_row,
    arrest_row,
    call_init,
    insert_before,
    p_row,
    project_path,
    read_text,
    write_text,
)

ARREST_LEDGER = "专案协同/07-抓捕筹备/00-抓捕对象清单.md"
ARREST_BLOCK_END = "<!-- AUTO:END 抓捕对象 -->"

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ARCHIVE_TEMPLATE = os.path.join(SKILL_DIR, "assets", "人员档案.template.md")
TABLE_SEPARATOR = re.compile(r"^\|(?: *:?-+:? *\|)+$")

NAMES = ("张三", "李四", "王五", "赵六", "钱七", "孙八")

# 逐字表头，不引用实现常量（020 data-model §1 / contract §3）。
HEADER_8 = (
    "P编号",
    "姓名",
    "身份",
    "角色/层级",
    "单位",
    "状态",
    "关联L/E",
    "备注",
)
HEADER_10 = (
    "P编号",
    "姓名",
    "别名",
    "身份",
    "角色/层级",
    "单位/组织",
    "状态",
    "关联L/E",
    "对象页",
    "备注",
)


def _name_for(index):
    if index <= len(NAMES):
        return NAMES[index - 1]
    return "测试人%03d" % index


def _archive_text(pid, name, role):
    """data-model §2.1 的固定骨架；字段留空即后续用例的「缺口」输入。"""
    return """# {pid} {name}

> 状态：在逃 ｜ 更新时间：2026-12-01 ｜ 来源：人员台账

## 一、人员信息

### 1.1 身份信息

| 字段 | 内容 | 来源 |
|---|---|---|
| 姓名 | {name} | 台账 |
| 别名 |  |  |
| 性别 |  |  |
| 出生日期 |  |  |
| 身份证号 |  |  |
| 户籍地 |  |  |
| 现居住地 |  |  |
| 籍贯 |  |  |
| 文化程度 |  |  |
| 职业 |  |  |
| 照片 |  |  |

### 1.2 家庭成员

| 关系 | 姓名 | 身份证号 | 联系方式 | 是否同案 | 去向 | 来源 |
|---|---|---|---|---|---|---|

### 1.3 同案人员

| P编号 | 姓名 | 关系/层级 | 资金往来 | 通讯频次 | 来源 |
|---|---|---|---|---|---|

## 二、涉案信息

角色/层级：{role}（来源：台账，已确认）

### 2.1 涉案事实摘要

### 2.2 证据支撑

| E编号 | 证据名称 | 证明目的 | 法定种类 |
|---|---|---|---|

### 2.3 证据缺口

## 三、支撑抓捕

### 3.1 轨迹与落脚点

| 项目 | 内容 | 来源 |
|---|---|---|
| 常住地 |  |  |
| 暂住地 |  |  |
| 工作地 |  |  |
| 活动规律 |  |  |
| 车辆 |  |  |
| 常去场所 |  |  |

### 3.2 通讯与社交

| 类型 | 内容 | 来源 |
|---|---|---|
| 手机号 |  |  |
| 微信/QQ |  |  |
| 常用账户 |  |  |
| 主要联系人 |  |  |

### 3.3 抓捕要点

| 项目 | 内容 | 来源 |
|---|---|---|
| 优先地点 |  |  |
| 最佳时机 |  |  |
| 风险等级 |  |  |
| 需携带手续 |  |  |

## 四、支撑审讯

### 4.1 搜查扣押重点

| 类别 | 重点 | 来源 |
|---|---|---|

### 4.2 需同步核查的线索

| L编号 | 一句话 | 来源 |
|---|---|---|

### 4.3 补证方向

| 方向 | 依据 |
|---|---|

## AI 建议区

## 溯源与置信度

| 判断/字段 | 来源（M/E/A/L/产物） | 置信度 |
|---|---|---|

## 待核实清单

| 字段/事项 | 找谁 / 去哪找 |
|---|---|
""".format(pid=pid, name=name, role=role)


def make_case(people=1):
    """建临时案件根并写入最小数据，返回项目根路径。"""
    root = os.path.join(tempfile.mkdtemp(prefix="person-report-"), "case")
    os.mkdir(root)
    code, _payload, stderr = call_init(root)
    if code != 0:
        raise AssertionError("init_case 退出 %d：%s" % (code, stderr))
    for index in range(1, people + 1):
        pid = "P%03d" % index
        name = _name_for(index)
        role = "主犯" if index == 1 else "从犯"
        append_row(root, P_LEDGER, p_row(pid=pid, name=name, role=role))
        write_text(
            project_path(root, "%s/%s-%s.md" % (ARCHIVE_DIR, pid, name)),
            _archive_text(pid, name, role),
        )
        insert_before(
            root,
            ARREST_LEDGER,
            ARREST_BLOCK_END,
            arrest_row(seq=str(index), pid=pid, name=name, role=role),
        )
    return root


def read(root, relative):
    """按项目相对路径读文件（与 validate_fixtures 同一换行归一）。"""
    return read_text(project_path(root, relative))


def _read_bytes(path):
    with io.open(path, "rb") as handle:
        return handle.read()


def _table_line(cells):
    return "| " + " | ".join(cells) + " |"


def _downgrade_to_8(root):
    """把夹具的 10 列台账改成旧 8 列，返回旧格式的数据行（元组列表）。"""
    lines = read(root, P_LEDGER).splitlines()
    out = []
    old_rows = []
    index = 0
    while index < len(lines):
        cells = tables.split_cells(lines[index])
        is_new_header = (
            cells == HEADER_10
            and index + 1 < len(lines)
            and tables.is_separator(lines[index + 1])
        )
        if not is_new_header:
            out.append(lines[index])
            index += 1
            continue
        out.append(_table_line(HEADER_8))
        out.append("|" + "|".join(["---"] * len(HEADER_8)) + "|")
        index += 2
        while index < len(lines):
            cells = tables.split_cells(lines[index])
            if cells is None:
                break
            if len(cells) != len(HEADER_10):
                raise AssertionError("台账数据行不是 10 列：%r" % (cells,))
            old = (
                cells[0],
                cells[1],
                cells[3],
                cells[4],
                cells[5],
                cells[6],
                cells[7],
                cells[9],
            )
            old_rows.append(old)
            out.append(_table_line(old))
            index += 1
    write_text(project_path(root, P_LEDGER), "\n".join(out) + "\n")
    return old_rows


def call_migrate(root, extra=None):
    argv = ["migrate", "--root", root, "--json"]
    if extra:
        argv.extend(extra)
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = person_report.main(argv)
    return code, json.loads(out.getvalue()), err.getvalue()


def _skeleton_lines(text):
    """模板骨架：所有 `## `/`### ` 标题行与表头行（`|` 开头且下一行是分隔行）。"""
    lines = text.splitlines()
    skeleton = []
    in_fence = False
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if stripped.startswith("## ") or stripped.startswith("### "):
            skeleton.append(stripped)
            continue
        if (
            stripped.startswith("|")
            and index + 1 < len(lines)
            and TABLE_SEPARATOR.match(lines[index + 1].strip())
        ):
            skeleton.append(stripped)
    return skeleton


def _people_rows(root):
    """台账里 P 编号表的行数（按表头找表，不依赖列数）。"""
    return sum(
        len(table.rows)
        for table in tables.parse_tables(read(root, P_LEDGER))
        if "P编号" in table.header
    )


def _arrest_rows(root):
    """抓捕对象清单 AUTO 块内的行数。"""
    return sum(
        len(table.rows)
        for table in tables.parse_tables(read(root, ARREST_LEDGER))
        if "抓捕单位" in table.header
    )


class FixtureSmokeTest(unittest.TestCase):
    def test_fixture_smoke(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        # 夹具内部跑过 init_case；在夹具根上重跑一次应仍退出 0（幂等）。
        code, payload, stderr = call_init(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(True, payload["ok"])

        self.assertTrue(os.path.isfile(project_path(root, P_LEDGER)))
        self.assertTrue(
            os.path.isfile(
                project_path(root, "%s/P001-张三.md" % ARCHIVE_DIR)
            )
        )
        self.assertEqual(1, _arrest_rows(root))

        before = _people_rows(root)
        self.assertEqual(1, before)

        append_row(root, P_LEDGER, p_row(pid="P900", name="追加人员"))
        self.assertEqual(before + 1, _people_rows(root))

    def test_fixture_archive_skeleton_matches_template(self):
        # Ruling 6：模板与夹具必须是同一骨架；模板标题/表头在夹具里逐字出现。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        skeleton = _skeleton_lines(read_text(ARCHIVE_TEMPLATE))
        self.assertGreater(len(skeleton), 0, "模板骨架为空")
        fixture_lines = {
            line.strip() for line in read(root, "%s/P001-张三.md" % ARCHIVE_DIR).splitlines()
        }
        missing = [line for line in skeleton if line not in fixture_lines]
        self.assertEqual([], missing, "模板骨架行不在夹具里：%r" % missing)


class Migrate8To10Test(unittest.TestCase):
    """T005：``migrate`` 只做 8 列 → 10 列机械升级，不改语义。"""

    def test_migrate_8_to_10(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        old_rows = _downgrade_to_8(root)
        self.assertEqual(2, len(old_rows))

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(True, payload["ok"])
        self.assertEqual([P_LEDGER], payload["written"])
        self.assertEqual([], payload["skipped"])
        self.assertEqual([], payload["errors"])

        text = read(root, P_LEDGER)
        header_lines = [
            line for line in text.splitlines() if tables.split_cells(line) == HEADER_10
        ]
        self.assertEqual([_table_line(HEADER_10)], header_lines)

        table = tables.find_table(text, HEADER_10)
        self.assertIsNotNone(table)
        expected = [
            (old[0], old[1], "", old[2], old[3], old[4], old[5], old[6], "", old[7])
            for old in old_rows
        ]
        actual = [tuple(row[column] for column in HEADER_10) for row in table.rows]
        self.assertEqual(expected, actual)

    def test_migrate_distinct_related_and_note_not_swapped(self):
        # 夹具默认 关联L/E 与 备注 都是空串，两列交换也不可见；这里给两列
        # 不同的非空值，钉死升级后的位置（交换 = 数据错位，破坏性错误）。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        ledger = project_path(root, P_LEDGER)
        lines = read(root, P_LEDGER).splitlines()
        old_row = "| P001 | 张三 | 嫌疑人 | 主犯 | 某单位 | 在逃 | L001/E001 | 备注甲 |"
        hits = 0
        for index, line in enumerate(lines):
            cells = tables.split_cells(line)
            if cells is not None and cells[0] == "P001":
                lines[index] = old_row
                hits += 1
        self.assertEqual(1, hits)
        write_text(ledger, "\n".join(lines) + "\n")

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(True, payload["ok"])

        table = tables.find_table(read(root, P_LEDGER), HEADER_10)
        self.assertIsNotNone(table)
        rows = [tuple(row[column] for column in HEADER_10) for row in table.rows]
        # 逐列相等：别名 / 对象页两列插入空串，关联L/E 与 备注 各归原位。
        self.assertEqual(
            [
                (
                    "P001",
                    "张三",
                    "",
                    "嫌疑人",
                    "主犯",
                    "某单位",
                    "在逃",
                    "L001/E001",
                    "",
                    "备注甲",
                )
            ],
            rows,
        )

    def test_migrate_idempotent(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual([P_LEDGER], payload["written"])
        ledger = project_path(root, P_LEDGER)
        upgraded = _read_bytes(ledger)

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(True, payload["ok"])
        self.assertEqual([], payload["written"])
        self.assertEqual([P_LEDGER], payload["skipped"])
        self.assertEqual([], payload["errors"])
        self.assertEqual(upgraded, _read_bytes(ledger))

    def test_migrate_bad_header_exit2(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        ledger = project_path(root, P_LEDGER)
        text = read(root, P_LEDGER)
        broken = text.replace("| 别名 |", "| 别称 |", 1)
        self.assertNotEqual(text, broken)
        write_text(ledger, broken)
        before = _read_bytes(ledger)

        code, payload, stderr = call_migrate(root)
        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(False, payload["ok"])
        self.assertEqual([], payload["written"])
        self.assertEqual([], payload["skipped"])
        self.assertEqual(1, len(payload["errors"]))
        self.assertEqual("LEDGER_INVALID", payload["errors"][0]["code"])
        self.assertEqual(before, _read_bytes(ledger))

    def test_migrate_ledger_missing_exit2(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        ledger = project_path(root, P_LEDGER)
        os.remove(ledger)
        self.assertEqual(False, os.path.exists(ledger))

        code, payload, stderr = call_migrate(root)
        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(False, payload["ok"])
        self.assertEqual([], payload["written"])
        self.assertEqual([], payload["skipped"])
        self.assertEqual(1, len(payload["errors"]))
        self.assertEqual("LEDGER_MISSING", payload["errors"][0]["code"])
        # 零写入：错误路径不得顺手把台账重建出来。
        self.assertEqual(False, os.path.exists(ledger))

    def test_migrate_preserves_crlf_line_endings(self):
        # 机械升级不重写换行风格：Windows 检出的 CRLF 台账升级后仍是 CRLF。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        ledger = project_path(root, P_LEDGER)
        data = _read_bytes(ledger).replace(b"\n", b"\r\n")
        with io.open(ledger, "wb") as handle:
            handle.write(data)

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        after = _read_bytes(ledger)
        self.assertEqual(True, b"\r\n" in after)
        self.assertEqual(0, after.replace(b"\r\n", b"").count(b"\n"))
        table = tables.find_table(read(root, P_LEDGER), HEADER_10)
        self.assertIsNotNone(table)

    def test_migrate_preserves_separator_alignment_markers(self):
        # 分隔行升级时保留原有对齐标记，只给两个新列补「---」。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        path = project_path(root, P_LEDGER)
        lines = read(root, P_LEDGER).splitlines()
        aligned = "| :--- | ---: | --- | --- | --- | --- | --- | --- |"
        hits = 0
        for index, line in enumerate(lines):
            if tables.split_cells(line) == HEADER_8:
                self.assertEqual(True, tables.is_separator(lines[index + 1]))
                lines[index + 1] = aligned
                hits += 1
        self.assertEqual(1, hits)
        write_text(path, "\n".join(lines) + "\n")

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        expected = (":---", "---:") + ("---",) * 8
        found = [
            line
            for line in read(root, P_LEDGER).splitlines()
            if tables.split_cells(line) == expected
        ]
        self.assertEqual(1, len(found))

    def test_migrate_ignores_fenced_example_header(self):
        # 围栏里的示例表头不是台账：只升级围栏外那张，示例原样保留。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        path = project_path(root, P_LEDGER)
        example = (
            "```\n"
            + _table_line(HEADER_8)
            + "\n|"
            + "|".join(["---"] * len(HEADER_8))
            + "|\n```\n"
        )
        write_text(path, example + read(root, P_LEDGER))

        code, payload, stderr = call_migrate(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        upgraded = read(root, P_LEDGER)
        self.assertEqual(True, upgraded.startswith(example))
        self.assertEqual(
            1,
            len(
                [
                    line
                    for line in upgraded.splitlines()
                    if tables.split_cells(line) == HEADER_10
                ]
            ),
        )

    def test_migrate_duplicate_header_exit2(self):
        # 两张 8/10 列表头 ⇒ 无法确定目标表，fail-closed 且零写入。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        path = project_path(root, P_LEDGER)
        duplicate = (
            _table_line(HEADER_8)
            + "\n|"
            + "|".join(["---"] * len(HEADER_8))
            + "|\n"
        )
        write_text(path, read(root, P_LEDGER).rstrip("\n") + "\n\n" + duplicate)
        before = _read_bytes(path)

        code, payload, stderr = call_migrate(root)
        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(False, payload["ok"])
        self.assertEqual("LEDGER_INVALID", payload["errors"][0]["code"])
        self.assertEqual(before, _read_bytes(path))

    def test_migrate_missing_separator_exit2(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        path = project_path(root, P_LEDGER)
        lines = read(root, P_LEDGER).splitlines()
        for index, line in enumerate(lines):
            if tables.split_cells(line) == HEADER_8:
                self.assertEqual(True, tables.is_separator(lines[index + 1]))
                del lines[index + 1]
                break
        else:
            self.fail("夹具里找不到 8 列表头")
        write_text(path, "\n".join(lines) + "\n")
        before = _read_bytes(path)

        code, payload, stderr = call_migrate(root)
        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(False, payload["ok"])
        self.assertEqual("LEDGER_INVALID", payload["errors"][0]["code"])
        self.assertEqual(before, _read_bytes(path))

    def test_migrate_dry_run_writes_nothing(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _downgrade_to_8(root)
        ledger = project_path(root, P_LEDGER)
        before = _read_bytes(ledger)

        code, payload, stderr = call_migrate(root, ["--dry-run"])
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(True, payload["ok"])
        self.assertEqual([], payload["skipped"])
        self.assertEqual([], payload["errors"])
        self.assertEqual(before, _read_bytes(ledger))


# --- T006：档案解析 ---------------------------------------------------------

ARCHIVE_SOURCE = "专案协同/06-人员与组织/02-人员档案/P001-张三.md"


def _ai_block(topic=None, suggestion="可能涉嫌诈骗罪", basis="E003（银行流水，证明资金汇集）",
              reasoning="① 资金汇入同一账户（E003）", confirmer="待签",
              marker="【AI 建议 · 待确认】"):
    """构造一条 ``>`` 引用建议块；参数为 ``None`` 时省略对应行。"""
    lines = ["> " + marker]
    if topic is not None:
        lines.append("> 适用：%s" % topic)
    lines.append("> 建议：%s" % suggestion)
    lines.append("> 依据：%s" % basis)
    lines.append("> 推理：%s" % reasoning)
    if confirmer is not None:
        lines.append("> 确认人：%s" % confirmer)
    return "\n".join(lines)


def _with_ai(*blocks):
    """在夹具骨架的 ``## AI 建议区`` 下插入若干引用块（空行分隔）。"""
    text = _archive_text("P001", "张三", "主犯")
    return text.replace(
        "## AI 建议区\n\n## 溯源与置信度",
        "## AI 建议区\n\n" + "\n\n".join(blocks) + "\n\n## 溯源与置信度",
        1,
    )


def _filled_archive():
    """夹具骨架 + 最小内容（各表一行、正文一行、一条完整 AI 建议）。"""
    text = _archive_text("P001", "张三", "主犯")
    replacements = (
        (
            "### 2.1 涉案事实摘要\n\n### 2.2 证据支撑",
            "### 2.1 涉案事实摘要\n\n- 2026-08-01，……（E003、M002）\n\n### 2.2 证据支撑",
        ),
        (
            "| 关系 | 姓名 | 身份证号 | 联系方式 | 是否同案 | 去向 | 来源 |\n|---|---|---|---|---|---|---|\n",
            "| 关系 | 姓名 | 身份证号 | 联系方式 | 是否同案 | 去向 | 来源 |\n"
            "|---|---|---|---|---|---|---|\n| 妻 | 李梅 |  | 13800000000 | 否 |  | 户籍 |\n",
        ),
        (
            "| E编号 | 证据名称 | 证明目的 | 法定种类 |\n|---|---|---|---|\n",
            "| E编号 | 证据名称 | 证明目的 | 法定种类 |\n|---|---|---|---|\n"
            "| E003 | 银行流水 | 证明资金汇集 | 书证 |\n",
        ),
        (
            "### 2.3 证据缺口\n\n## 三、支撑抓捕",
            "### 2.3 证据缺口\n\n- 要证明「资金归集」的用途：缺 E 类证据；找：银行补充调取\n\n## 三、支撑抓捕",
        ),
        (
            "| 字段/事项 | 找谁 / 去哪找 |\n|---|---|\n",
            "| 字段/事项 | 找谁 / 去哪找 |\n|---|---|\n| 身份证号 | 找：户籍材料 / 办案人 |\n",
        ),
        (
            "| P编号 | 姓名 | 关系/层级 | 资金往来 | 通讯频次 | 来源 |\n|---|---|---|---|---|---|\n",
            "| P编号 | 姓名 | 关系/层级 | 资金往来 | 通讯频次 | 来源 |\n"
            "|---|---|---|---|---|---|\n| P002 | 李四 | 同案 | 3 笔 | 12 次 | M002 |\n",
        ),
        (
            "| 类别 | 重点 | 来源 |\n|---|---|---|\n",
            "| 类别 | 重点 | 来源 |\n|---|---|---|\n| 物品 | 手机、银行卡 | 搜查笔录 |\n",
        ),
        (
            "| L编号 | 一句话 | 来源 |\n|---|---|---|\n",
            "| L编号 | 一句话 | 来源 |\n|---|---|---|\n| L001 | 核查收款账户 | 线索台账 |\n",
        ),
        (
            "| 方向 | 依据 |\n|---|---|\n",
            "| 方向 | 依据 |\n|---|---|\n| 银行流水补充 | E003 |\n",
        ),
        (
            "| 项目 | 内容 | 来源 |\n|---|---|---|\n| 优先地点 |  |  |\n"
            "| 最佳时机 |  |  |\n| 风险等级 |  |  |\n| 需携带手续 |  |  |\n",
            "| 项目 | 内容 | 来源 |\n|---|---|---|\n| 优先地点 | 暂住地 | 研判材料 |\n"
            "| 最佳时机 | 凌晨 | 研判材料 |\n| 风险等级 | 高 | 研判材料 |\n"
            "| 需携带手续 | 拘留证 | 法制审核 |\n",
        ),
        (
            "## AI 建议区\n\n## 溯源与置信度",
            "## AI 建议区\n\n" + _ai_block() + "\n\n## 溯源与置信度",
        ),
    )
    for old, new in replacements:
        if old not in text:
            raise AssertionError("夹具里找不到替换目标：%r" % old)
        text = text.replace(old, new, 1)
    return text


def _heading_line(text, heading):
    """``heading`` 在 ``text`` 中的 1 基行号。"""
    for index, line in enumerate(text.splitlines()):
        if line.strip() == heading:
            return index + 1
    raise AssertionError("找不到标题：%r" % heading)


def _marker_lines(text):
    """全部 ``【AI 建议`` 块的 1 基首行行号。"""
    return [
        index + 1
        for index, line in enumerate(text.splitlines())
        if "【AI 建议" in line
    ]


class ArchiveParseTest(unittest.TestCase):
    """T006：``parse_archive`` 的形状与分级 warning。"""

    def test_parse_archive_ok(self):
        text = _filled_archive()
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], warnings)

        self.assertEqual(11, len(archive.identity))
        self.assertEqual(
            {"字段": "姓名", "内容": "张三", "来源": "台账"}, archive.identity[0]
        )
        self.assertEqual("别名", archive.identity[1]["字段"])
        self.assertEqual("", archive.identity[1]["内容"])

        self.assertEqual(
            [
                {
                    "关系": "妻",
                    "姓名": "李梅",
                    "身份证号": "",
                    "联系方式": "13800000000",
                    "是否同案": "否",
                    "去向": "",
                    "来源": "户籍",
                }
            ],
            archive.family,
        )
        self.assertEqual(
            [
                {
                    "P编号": "P002",
                    "姓名": "李四",
                    "关系/层级": "同案",
                    "资金往来": "3 笔",
                    "通讯频次": "12 次",
                    "来源": "M002",
                }
            ],
            archive.accomplices,
        )

        self.assertEqual("- 2026-08-01，……（E003、M002）", archive.facts_summary)
        self.assertEqual(
            [
                {
                    "E编号": "E003",
                    "证据名称": "银行流水",
                    "证明目的": "证明资金汇集",
                    "法定种类": "书证",
                }
            ],
            archive.evidence,
        )
        self.assertEqual(
            "- 要证明「资金归集」的用途：缺 E 类证据；找：银行补充调取",
            archive.evidence_gaps,
        )

        self.assertEqual(6, len(archive.trajectory))
        self.assertEqual(
            {"项目": "常住地", "内容": "", "来源": ""}, archive.trajectory[0]
        )
        self.assertEqual("常去场所", archive.trajectory[-1]["项目"])
        self.assertEqual(4, len(archive.contact))
        self.assertEqual("手机号", archive.contact[0]["类型"])
        self.assertEqual(4, len(archive.arrest_points))
        self.assertEqual("优先地点", archive.arrest_points[0]["项目"])
        self.assertEqual(
            [{"类别": "物品", "重点": "手机、银行卡", "来源": "搜查笔录"}],
            archive.search_focus,
        )
        self.assertEqual(
            [{"L编号": "L001", "一句话": "核查收款账户", "来源": "线索台账"}],
            archive.clue_checks,
        )
        self.assertEqual(
            [{"方向": "银行流水补充", "依据": "E003"}],
            archive.supplement_dirs,
        )

        self.assertEqual(
            [{"字段/事项": "身份证号", "找谁 / 去哪找": "找：户籍材料 / 办案人"}],
            archive.pending_rows,
        )

        self.assertEqual(1, len(archive.ai_suggestions))
        self.assertEqual(
            {
                "topic": "可能涉嫌罪名",
                "suggestion": "可能涉嫌诈骗罪",
                "basis": "E003（银行流水，证明资金汇集）",
                "reasoning": "① 资金汇入同一账户（E003）",
                "confirmer": "待签",
                "line": _marker_lines(text)[0],
            },
            archive.ai_suggestions[0],
        )

    def test_parse_archive_missing_section(self):
        text = _archive_text("P001", "张三", "主犯").replace(
            "## 三、支撑抓捕", "## 三、抓捕支撑", 1
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual(1, len(warnings))
        warning = warnings[0]
        self.assertEqual("ARCHIVE_SECTION_MISSING", warning["code"])
        self.assertEqual(ARCHIVE_SOURCE, warning["file"])
        self.assertEqual(0, warning["line"])
        self.assertEqual("三、支撑抓捕", warning["field"])
        self.assertEqual("", warning["lookup"])

        # 缺的块给空结构（下游可继续渲染「待核实」），其它块照常解析。
        self.assertEqual([], archive.trajectory)
        self.assertEqual([], archive.contact)
        self.assertEqual([], archive.arrest_points)
        self.assertEqual(11, len(archive.identity))

    def test_parse_archive_bad_table(self):
        text = _archive_text("P001", "张三", "主犯").replace(
            "| 关系 | 姓名 | 身份证号 | 联系方式 | 是否同案 | 去向 | 来源 |",
            "| 关系 | 姓名 | 身份证 | 联系方式 | 是否同案 | 去向 | 来源 |",
            1,
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual(1, len(warnings), msg="warnings=%r" % (warnings,))
        warning = warnings[0]
        self.assertEqual("ARCHIVE_TABLE_INVALID", warning["code"])
        self.assertEqual(ARCHIVE_SOURCE, warning["file"])
        self.assertEqual(_heading_line(text, "### 1.2 家庭成员"), warning["line"])
        self.assertEqual("1.2 家庭成员", warning["field"])
        self.assertEqual("", warning["lookup"])

        self.assertEqual([], archive.family)
        self.assertEqual(11, len(archive.identity))

    def test_parse_archive_missing_subsection_line(self):
        # 大块在、小节标题缺失：告警行号回退到该大块标题的 1 基行号。
        text = _archive_text("P001", "张三", "主犯").replace(
            "### 4.2 需同步核查的线索", "### 4.2 线索核查", 1
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual(1, len(warnings), msg="warnings=%r" % (warnings,))
        warning = warnings[0]
        self.assertEqual("ARCHIVE_TABLE_INVALID", warning["code"])
        self.assertEqual("4.2 需同步核查的线索", warning["field"])
        self.assertEqual(_heading_line(text, "## 四、支撑审讯"), warning["line"])
        self.assertEqual([], archive.clue_checks)

    def test_ai_suggestion_requires_four_fields(self):
        text = _with_ai(
            _ai_block(reasoning=""),
            _ai_block(basis="银行流水，未见编号"),
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], archive.ai_suggestions)
        self.assertEqual(2, len(warnings))
        markers = _marker_lines(text)
        self.assertEqual(2, len(markers))

        self.assertEqual("AI_SUGGESTION_INCOMPLETE", warnings[0]["code"])
        self.assertEqual("推理", warnings[0]["field"])
        self.assertEqual(markers[0], warnings[0]["line"])
        self.assertEqual("找：办案人 / 补全建议四要素", warnings[0]["lookup"])

        self.assertEqual("AI_SUGGESTION_INCOMPLETE", warnings[1]["code"])
        self.assertEqual("依据", warnings[1]["field"])
        self.assertEqual(markers[1], warnings[1]["line"])
        self.assertEqual(ARCHIVE_SOURCE, warnings[1]["file"])

    def test_ai_suggestion_topic_default(self):
        text = _with_ai(
            _ai_block(suggestion="可能涉嫌诈骗罪"),
            _ai_block(topic="讯问要点", suggestion="围绕资金去向讯问"),
            _ai_block(topic="资金分析", suggestion="可能涉嫌洗钱罪"),
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], warnings)
        self.assertEqual(3, len(archive.ai_suggestions))
        self.assertEqual(
            ["可能涉嫌罪名", "讯问要点", "可能涉嫌罪名"],
            [item["topic"] for item in archive.ai_suggestions],
        )
        self.assertEqual(
            ["可能涉嫌诈骗罪", "围绕资金去向讯问", "可能涉嫌洗钱罪"],
            [item["suggestion"] for item in archive.ai_suggestions],
        )

    def test_ai_suggestion_basis_reference_boundary(self):
        # 「见PE003」里的 E003 不是独立编号（左侧紧邻字母）⇒ 按缺「依据」处理。
        text = _with_ai(_ai_block(basis="见PE003"))
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], archive.ai_suggestions)
        self.assertEqual(1, len(warnings))
        self.assertEqual("AI_SUGGESTION_INCOMPLETE", warnings[0]["code"])
        self.assertEqual("依据", warnings[0]["field"])

    def test_ai_suggestion_marker_must_start_block(self):
        # 首行只有「以 【AI 建议 开头」才算建议块；普通引用里提到它不算。
        marker_not_at_start = "\n".join(
            [
                "> 说明：【AI 建议 · 待确认】这是普通引用",
                "> 建议：不应收录",
                "> 依据：E003",
                "> 推理：不应收录",
                "> 确认人：不应收录",
            ]
        )
        text = _with_ai(marker_not_at_start, _ai_block(suggestion="可能涉嫌诈骗罪"))
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], warnings)
        self.assertEqual(1, len(archive.ai_suggestions))
        self.assertEqual("可能涉嫌诈骗罪", archive.ai_suggestions[0]["suggestion"])

    def test_ai_suggestion_confirmed_marker_rejected(self):
        # R9 / data-model §2.3：已确认建议必须移入正式字段、AI 建议区不再保留。
        # 渲染器不能把「已确认」块机械当作「待确认」输出（FR-008 的确认态）。
        text = _with_ai(
            _ai_block(marker="【AI 建议 · 已确认】", suggestion="可能涉嫌诈骗罪")
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], archive.ai_suggestions)
        self.assertEqual(1, len(warnings))
        self.assertEqual("AI_SUGGESTION_INCOMPLETE", warnings[0]["code"])
        self.assertEqual("块首", warnings[0]["field"])
        self.assertEqual("找：办案人 / 补全建议四要素", warnings[0]["lookup"])

    def test_ai_suggestion_missing_confirmer(self):
        text = _with_ai(_ai_block(confirmer=None))
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)

        self.assertEqual([], archive.ai_suggestions)
        self.assertEqual(1, len(warnings))
        self.assertEqual("AI_SUGGESTION_INCOMPLETE", warnings[0]["code"])
        self.assertEqual("确认人", warnings[0]["field"])
        self.assertEqual(_marker_lines(text)[0], warnings[0]["line"])

    def test_archive_h1_pid_name(self):
        # Ruling 16：档案 H1 `# P001 张三` 是 T009 判 ARCHIVE_ID_MISMATCH 的输入。
        archive, warnings = parse_archive(
            _archive_text("P001", "张三", "主犯"), ARCHIVE_SOURCE
        )
        self.assertEqual([], warnings)
        self.assertEqual("P001", archive.pid)
        self.assertEqual("张三", archive.name)

        # H1 不是 `<P 编号> <姓名>` 形态 ⇒ 两者都留空（下游据此判不一致）。
        archive, _warnings = parse_archive(
            _archive_text("P001", "张三", "主犯").replace(
                "# P001 张三", "# 人员档案", 1
            ),
            ARCHIVE_SOURCE,
        )
        self.assertEqual("", archive.pid)
        self.assertEqual("", archive.name)


# --- T007：台账与抓捕清单读取 -----------------------------------------------


def _arrest_line(seq, pid, name, role="主犯", unit="某所", risk="", evidence=""):
    """按《抓捕对象清单》12 列顺序造一行（列序同 data-model 的清单表头）。"""
    cells = [seq, pid, name, role, "诈骗", evidence, unit, "民警", "", "", "", risk]
    return "| " + " | ".join(cells) + " |"


def _row_line_for_pid(root, relative, pid):
    """该 P 编号数据行的 **1 基**行号；按单元格逐列判，不依赖实现的行号逻辑。"""
    for index, line in enumerate(read(root, relative).splitlines(), 1):
        cells = tables.split_cells(line)
        if cells is not None and len(cells) == 12 and cells[1] == pid:
            return index
    raise AssertionError("找不到 %s 的行：%s" % (pid, relative))


class LedgerLoadTest(unittest.TestCase):
    """T007：``load_people`` / ``load_arrest`` 的读取口径。"""

    def test_load_people_10_cols(self):
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        append_row(
            root,
            P_LEDGER,
            p_row(
                pid="P001",
                name="张三",
                role="主犯",
                status="在逃",
                related="L001/E003",
                alias="张三娃",
                object_page="02-人员档案/P001-张三.md",
            ),
        )
        append_row(
            root,
            P_LEDGER,
            p_row(pid="P002", name="李四", role="从犯", status="已到案"),
        )
        # P 编号为空的行是空白行：跳过，不占顺序。
        append_row(root, P_LEDGER, p_row(pid="", name="空白"))

        people = load_people(root)

        self.assertIsInstance(people[0], Person)
        self.assertEqual(
            [
                "pid",
                "name",
                "alias",
                "identity",
                "role",
                "org",
                "status",
                "related",
                "archive_link",
            ],
            list(Person.__dataclass_fields__),
        )
        self.assertEqual(
            [
                Person(
                    pid="P001",
                    name="张三",
                    alias="张三娃",
                    identity="嫌疑人",
                    role="主犯",
                    org="某单位",
                    status="在逃",
                    related="L001/E003",
                    archive_link="02-人员档案/P001-张三.md",
                ),
                Person(
                    pid="P002",
                    name="李四",
                    alias="",
                    identity="嫌疑人",
                    role="从犯",
                    org="某单位",
                    status="已到案",
                    related="",
                    archive_link="",
                ),
            ],
            people,
        )

    def test_units_order_is_first_appearance(self):
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        for seq, pid, name, unit in (
            ("1", "P001", "张三", "B单位"),
            ("2", "P002", "李四", "A单位"),
            ("3", "P003", "王五", "B单位"),
        ):
            insert_before(
                root,
                ARREST_LEDGER,
                ARREST_BLOCK_END,
                _arrest_line(seq=seq, pid=pid, name=name, unit=unit),
            )

        view = load_arrest(root)

        # 字典序会得到 ["A单位", "B单位"]，与首次出现顺序相反：此断言防假绿。
        self.assertEqual(["B单位", "A单位"], view.units)
        self.assertEqual(["P001", "P002", "P003"], list(view.by_pid))
        self.assertEqual("B单位", view.by_pid["P001"]["unit"])
        self.assertEqual("B单位", view.by_pid["P001"]["抓捕单位"])

    def test_arrest_missing_unit(self):
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        for seq, pid, name, unit, risk in (
            ("1", "P001", "张三", "第一组", ""),
            ("2", "P002", "李四", "", ""),
            ("3", "P003", "王五", "第二组", "高危"),
        ):
            insert_before(
                root,
                ARREST_LEDGER,
                ARREST_BLOCK_END,
                _arrest_line(seq=seq, pid=pid, name=name, unit=unit, risk=risk),
            )

        view = load_arrest(root)

        missing = view.by_pid["P002"]
        self.assertIs(True, missing["unit_missing"])
        # 「空串不在 units」用布尔比较（#013-12：不用只判非空的间接断言）。
        self.assertEqual(False, "" in view.units)
        self.assertEqual(["第一组", "第二组"], view.units)
        self.assertIs(False, view.by_pid["P001"]["unit_missing"])
        self.assertEqual("高危", view.by_pid["P003"]["risk"])
        # line 是 1 基：与按单元格独立算出的行号逐字相等。
        self.assertEqual(_row_line_for_pid(root, ARREST_LEDGER, "P002"), missing["line"])

    def test_load_people_missing_ledger_raises(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        ledger = project_path(root, P_LEDGER)
        os.remove(ledger)
        self.assertEqual(False, os.path.exists(ledger))

        with self.assertRaises(LoadError) as caught:
            load_people(root)

        error = caught.exception
        self.assertEqual("LEDGER_MISSING", error.code)
        self.assertEqual(P_LEDGER, error.file)
        self.assertEqual(0, error.line)
        self.assertEqual(False, error.message == "")

    def test_load_people_invalid_header_raises(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        text = read(root, P_LEDGER)
        broken = text.replace("| 别名 |", "| 别称 |", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, P_LEDGER), broken)

        with self.assertRaises(LoadError) as caught:
            load_people(root)

        error = caught.exception
        self.assertEqual("LEDGER_INVALID", error.code)
        self.assertEqual(P_LEDGER, error.file)

    def test_load_arrest_missing_list_raises(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        arrest = project_path(root, ARREST_LEDGER)
        os.remove(arrest)
        self.assertEqual(False, os.path.exists(arrest))

        with self.assertRaises(LoadError) as caught:
            load_arrest(root)

        error = caught.exception
        self.assertEqual("LEDGER_MISSING", error.code)
        self.assertEqual(ARREST_LEDGER, error.file)


# --- T008：缺口计算（含「找谁 / 去哪找」） ------------------------------------

CORRECT_LINK = "02-人员档案/P001-张三.md"


def _gap_person(**overrides):
    values = {"pid": "P001", "name": "张三", "archive_link": CORRECT_LINK}
    values.update(overrides)
    return Person(**values)


def _archive_with_only_missing(target):
    """骨架中恰好 ``target`` 一行为空：其余可补字段填上，1.2 / 1.3 各一行。"""
    text = _archive_text("P001", "张三", "主犯")
    base, warnings = parse_archive(text, ARCHIVE_SOURCE)
    if warnings:
        raise AssertionError("夹具档案解析告警：%r" % (warnings,))
    for name_key, rows in (
        ("字段", base.identity),
        ("项目", base.trajectory),
        ("类型", base.contact),
    ):
        for row in rows:
            name = row[name_key]
            if name == target or row["内容"].strip():
                continue
            old = "| %s |  |  |" % name
            if old not in text:
                raise AssertionError("夹具里找不到空行：%r" % name)
            text = text.replace(old, "| %s | 已补 | 台账 |" % name, 1)

    family_header = (
        "| 关系 | 姓名 | 身份证号 | 联系方式 | 是否同案 | 去向 | 来源 |\n"
        "|---|---|---|---|---|---|---|\n"
    )
    accomplices_header = (
        "| P编号 | 姓名 | 关系/层级 | 资金往来 | 通讯频次 | 来源 |\n"
        "|---|---|---|---|---|---|\n"
    )
    for header, row in (
        (family_header, "| 妻 | 李梅 | 110 | 13800000000 | 否 |  | 户籍 |\n"),
        (accomplices_header, "| P002 | 李四 | 同案 | 3 笔 | 12 次 | M002 |\n"),
    ):
        if header not in text:
            raise AssertionError("夹具里找不到表头：%r" % header)
        text = text.replace(header, header + row, 1)

    # 2.x / 3.3 / 4.x 也填上，否则「只缺 target 一项」的前提不成立（SC-003 后
    # 这些空表同样成缺口）。
    for old, new in (
        (
            "### 2.1 涉案事实摘要\n\n### 2.2 证据支撑",
            "### 2.1 涉案事实摘要\n\n- 已补事实（E001）\n\n### 2.2 证据支撑",
        ),
        (
            "| E编号 | 证据名称 | 证明目的 | 法定种类 |\n|---|---|---|---|\n",
            "| E编号 | 证据名称 | 证明目的 | 法定种类 |\n"
            "|---|---|---|---|\n| E001 | 已补证据 | 已补目的 | 书证 |\n",
        ),
        (
            "### 2.3 证据缺口\n\n## 三、支撑抓捕",
            "### 2.3 证据缺口\n\n- 已补（E001）\n\n## 三、支撑抓捕",
        ),
    ):
        if old not in text:
            raise AssertionError("夹具里找不到替换目标：%r" % old)
        text = text.replace(old, new, 1)
    for name in ("优先地点", "最佳时机", "风险等级", "需携带手续"):
        old = "| %s |  |  |" % name
        if old not in text:
            raise AssertionError("夹具里找不到空行：%r" % name)
        text = text.replace(old, "| %s | 已补 | 台账 |" % name, 1)
    for header, row in (
        ("| 类别 | 重点 | 来源 |\n|---|---|---|\n", "| 物品 | 已补 | 台账 |\n"),
        ("| L编号 | 一句话 | 来源 |\n|---|---|---|\n", "| L001 | 已补 | 台账 |\n"),
        ("| 方向 | 依据 |\n|---|---|\n", "| 银行流水补充 | E001 |\n"),
    ):
        if header not in text:
            raise AssertionError("夹具里找不到表头：%r" % header)
        text = text.replace(header, header + row, 1)
    return text


class GapComputeTest(unittest.TestCase):
    """T008：``compute_gaps`` 的缺口口径与「找谁 / 去哪找」。"""

    def test_gap_field_missing_has_lookup(self):
        archive, warnings = parse_archive(
            _archive_with_only_missing("身份证号"), ARCHIVE_SOURCE
        )
        self.assertEqual([], warnings)

        gaps = compute_gaps(_gap_person(), archive, set())

        # 断言恰好一条（不是只数 FIELD_MISSING），其余字段 / 空表不得误报。
        self.assertEqual(1, len(gaps), msg="gaps=%r" % (gaps,))
        gap = gaps[0]
        self.assertEqual("FIELD_MISSING", gap["code"])
        self.assertEqual(archive.source, gap["file"])
        self.assertEqual(0, gap["line"])
        self.assertEqual("身份证号", gap["field"])
        self.assertEqual("找：户籍材料 / 办案人", gap["lookup"])

    def test_gap_archive_missing_not_blocking(self):
        gaps = compute_gaps(_gap_person(), None, {"E001"})

        missing = [gap for gap in gaps if gap["code"] == "ARCHIVE_MISSING"]
        self.assertEqual(1, len(missing), msg="gaps=%r" % (gaps,))
        gap = missing[0]
        self.assertEqual(ARCHIVE_DIR + "/P001-张三.md", gap["file"])
        self.assertEqual("人员档案", gap["field"])
        self.assertEqual("找：办案人 / 建人员档案", gap["lookup"])
        self.assertNotEqual("", gap["lookup"])

        # 档案缺失是非阻断缺口：不得混入阻断级 code（布尔式空断言）。
        blocking = ("ARCHIVE_SECTION_MISSING", "ARCHIVE_TABLE_INVALID")
        self.assertEqual([], [item for item in gaps if item["code"] in blocking])
        # 链接正确时，整份返回值只有这一条缺口。
        self.assertEqual(["ARCHIVE_MISSING"], [item["code"] for item in gaps])

    def test_gap_evidence_gap(self):
        text = _with_ai(_ai_block())
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)
        self.assertEqual([], warnings)

        gaps = compute_gaps(_gap_person(), archive, {"E001"})

        evidence = [gap for gap in gaps if gap["code"] == "EVIDENCE_GAP"]
        self.assertEqual(1, len(evidence), msg="gaps=%r" % (gaps,))
        self.assertEqual("证据支撑", evidence[0]["field"])
        self.assertEqual(GAP_LOOKUP["证据支撑"], evidence[0]["lookup"])
        self.assertEqual(archive.source, evidence[0]["file"])
        # 行号指向那条「可能涉嫌罪名」建议块的 1 基首行（不写字面量）。
        self.assertEqual(_marker_lines(text)[0], evidence[0]["line"])

        # 证据表里有 E003 且合法集合含 E003 ⇒ 不出（布尔式空断言）。
        covered, _warnings = parse_archive(_filled_archive(), ARCHIVE_SOURCE)
        gaps = compute_gaps(_gap_person(), covered, {"E003"})
        self.assertEqual(
            [], [gap for gap in gaps if gap["code"] == "EVIDENCE_GAP"]
        )
        # 同一档案、E 编号不在合法集合 ⇒ 仍缺。
        gaps = compute_gaps(_gap_person(), covered, {"E999"})
        self.assertEqual(
            1, len([gap for gap in gaps if gap["code"] == "EVIDENCE_GAP"])
        )

    def test_gap_evidence_must_match_suggestion_basis(self):
        # FR-004：缺口按「罪名建议所依据的 E 编号」判定，不是「证据表里随便
        # 有一个合法 E 就算覆盖」。依据指向不存在的 E999 时仍应报缺口。
        text = _filled_archive().replace(
            "E003（银行流水，证明资金汇集）", "E999（不存在的证据）", 1
        )
        self.assertNotEqual(text, _filled_archive())
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)
        self.assertEqual([], warnings)

        # 证据表里的 E003 合法，但不是这条建议的依据 ⇒ 仍缺。
        gaps = compute_gaps(_gap_person(), archive, {"E001", "E003"})
        evidence = [gap for gap in gaps if gap["code"] == "EVIDENCE_GAP"]
        self.assertEqual(1, len(evidence), msg="gaps=%r" % (gaps,))

        # 依据改回合法的 E003 ⇒ 不再报缺口。
        text = _filled_archive()
        archive, _warnings = parse_archive(text, ARCHIVE_SOURCE)
        gaps = compute_gaps(_gap_person(), archive, {"E003"})
        self.assertEqual(
            [], [gap for gap in gaps if gap["code"] == "EVIDENCE_GAP"]
        )

    def test_gap_archive_source_recorded(self):
        archive, warnings = parse_archive(
            _archive_text("P001", "张三", "主犯"), ARCHIVE_SOURCE
        )
        self.assertEqual([], warnings)
        self.assertEqual(ARCHIVE_SOURCE, archive.source)

    def test_gap_archive_link_mismatch(self):
        expected = {
            "code": "P_ARCHIVE_LINK_MISMATCH",
            "file": P_LEDGER,
            "line": 0,
            "field": "对象页",
            "lookup": "找：办案人 / 更正台账对象页列",
        }
        for link in ("", "02-人员档案/P002-李四.md"):
            gaps = compute_gaps(_gap_person(archive_link=link), None, set())
            mismatches = [
                gap for gap in gaps if gap["code"] == "P_ARCHIVE_LINK_MISMATCH"
            ]
            self.assertEqual(1, len(mismatches), msg="link=%r gaps=%r" % (link, gaps))
            self.assertEqual(expected, mismatches[0])

        # 正确路径（首尾空白被忽略）不出。
        for link in (CORRECT_LINK, " " + CORRECT_LINK + " "):
            gaps = compute_gaps(_gap_person(archive_link=link), None, set())
            self.assertEqual(
                [], [gap for gap in gaps if gap["code"] == "P_ARCHIVE_LINK_MISMATCH"]
            )

    def test_gap_order_fixed(self):
        # 身份行序 → 1.2 → 1.3 → 2.1 → 2.3 → 3.1 → 3.2 → 3.3 → 4.1 → 4.2 → 4.3
        # → 证据 → 台账链接。
        archive, warnings = parse_archive(_with_ai(_ai_block()), ARCHIVE_SOURCE)
        self.assertEqual([], warnings)
        gaps = compute_gaps(_gap_person(archive_link=""), archive, set())

        expected = (
            [
                ("FIELD_MISSING", name)
                for name in (
                    "别名",
                    "性别",
                    "出生日期",
                    "身份证号",
                    "户籍地",
                    "现居住地",
                    "籍贯",
                    "文化程度",
                    "职业",
                    "照片",
                )
            ]
            + [
                ("FIELD_MISSING", "家庭成员"),
                ("FIELD_MISSING", "同案人员"),
            ]
            + [
                ("FIELD_MISSING", "涉案事实摘要"),
                ("FIELD_MISSING", "证据缺口"),
            ]
            + [
                ("FIELD_MISSING", name)
                for name in ("常住地", "暂住地", "工作地", "活动规律", "车辆", "常去场所")
            ]
            + [
                ("FIELD_MISSING", name)
                for name in ("手机号", "微信/QQ", "常用账户", "主要联系人")
            ]
            + [
                ("FIELD_MISSING", name)
                for name in ("优先地点", "最佳时机", "风险等级", "需携带手续")
            ]
            + [
                ("FIELD_MISSING", "搜查扣押重点"),
                ("FIELD_MISSING", "需同步核查的线索"),
                ("FIELD_MISSING", "补证方向"),
            ]
            + [
                ("EVIDENCE_GAP", "证据支撑"),
                ("P_ARCHIVE_LINK_MISMATCH", "对象页"),
            ]
        )
        self.assertEqual(expected, [(gap["code"], gap["field"]) for gap in gaps])

    def test_gap_covers_all_report_sections(self):
        # SC-003 / FR-004：2.1、2.2、2.3、3.3、4.1、4.2、4.3 的空缺也必须成缺口。
        archive, warnings = parse_archive(
            _archive_text("P001", "张三", "主犯"), ARCHIVE_SOURCE
        )
        self.assertEqual([], warnings)
        gaps = compute_gaps(_gap_person(), archive, set())

        by_field = {}
        for gap in gaps:
            by_field.setdefault(gap["field"], []).append(gap)
        for field in (
            "涉案事实摘要",
            "证据支撑",
            "证据缺口",
            "优先地点",
            "最佳时机",
            "风险等级",
            "需携带手续",
            "搜查扣押重点",
            "需同步核查的线索",
            "补证方向",
        ):
            self.assertEqual(True, field in by_field, msg="缺 %s：%r" % (field, gaps))
            for gap in by_field[field]:
                self.assertEqual(True, bool(gap["lookup"].strip()), msg=gap)
        # lookup 与 GAP_LOOKUP 同源（#002-06），不是另写一份文案。
        self.assertEqual(GAP_LOOKUP["优先地点"], by_field["优先地点"][0]["lookup"])
        self.assertEqual(GAP_LOOKUP["证据缺口"], by_field["证据缺口"][0]["lookup"])


# --- T009：check 预检装配 -----------------------------------------------------


def call_check(root, extra=None):
    argv = ["check", "--root", root, "--json"]
    if extra:
        argv.extend(extra)
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = person_report.main(argv)
    return code, json.loads(out.getvalue()), err.getvalue()


def _snapshot(root):
    """目录快照：相对路径（含目录）→ 文件字节；新建空目录也能被钉住。"""
    entries = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in dirnames:
            path = os.path.join(dirpath, name)
            entries[os.path.relpath(path, root).replace(os.sep, "/")] = None
        for name in filenames:
            path = os.path.join(dirpath, name)
            entries[os.path.relpath(path, root).replace(os.sep, "/")] = _read_bytes(path)
    return entries


def _rewrite_arrest_row(root, pid, unit):
    """把抓捕清单里 ``pid`` 行的「抓捕单位」改成 ``unit``（其余列不动）。"""
    text = read(root, ARREST_LEDGER)
    lines = text.splitlines()
    for index, line in enumerate(lines):
        cells = tables.split_cells(line)
        if cells is not None and len(cells) == 12 and cells[1] == pid:
            cells = list(cells)
            cells[6] = unit
            lines[index] = _table_line(cells)
            write_text(project_path(root, ARREST_LEDGER), "\n".join(lines) + "\n")
            return
    raise AssertionError("找不到 %s 的行：%s" % (pid, ARREST_LEDGER))


def _set_person_cells(root, pid, **values):
    """按列名改写台账里 ``pid`` 那行的若干单元格（10 列表头逐字定位）。"""
    lines = read(root, P_LEDGER).splitlines()
    header = None
    for index, line in enumerate(lines):
        cells = tables.split_cells(line)
        if cells is None:
            continue
        if header is None and tuple(cells) == HEADER_10:
            header = list(cells)
            continue
        if header is None:
            continue
        if len(cells) == len(header) and cells[header.index("P编号")] == pid:
            cells = list(cells)
            for column, value in values.items():
                cells[header.index(column)] = value
            lines[index] = _table_line(cells)
            write_text(project_path(root, P_LEDGER), "\n".join(lines) + "\n")
            return
    raise AssertionError("找不到 %s 的行：%s" % (pid, P_LEDGER))


def _write_archive_identity(root, pid, name, identity):
    """用固定骨架写档案，并把 1.1 的「身份证号」填成给定值。"""
    text = _archive_text(pid, name, "主犯")
    text = text.replace("| 身份证号 |  |  |", "| 身份证号 | %s | 户籍材料 |" % identity, 1)
    write_text(project_path(root, "%s/%s-%s.md" % (ARCHIVE_DIR, pid, name)), text)


class CheckCommandTest(unittest.TestCase):
    """T009：``check`` 的阻断 / 缺口分级、退出码与零写入。"""

    def test_check_blocks_missing_unit_zero_write(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _rewrite_arrest_row(root, "P001", "")
        expected_line = _row_line_for_pid(root, ARREST_LEDGER, "P001")
        self.assertGreater(expected_line, 0)
        before = _snapshot(root)

        code, payload, stderr = call_check(root)

        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        missing = [
            item for item in payload["errors"] if item["code"] == "ARREST_UNIT_MISSING"
        ]
        self.assertEqual(1, len(missing), msg="errors=%r" % (payload["errors"],))
        self.assertEqual(ARREST_LEDGER, missing[0]["file"])
        self.assertEqual("抓捕单位", missing[0]["field"])
        self.assertEqual(expected_line, missing[0]["line"])
        # message 必须是人可读的非空串（布尔式，不靠子串匹配）。
        self.assertEqual(False, missing[0]["message"] == "")
        # 零写入：目录（含目录项）与全部文件字节前后相等。
        self.assertEqual(before, _snapshot(root))

    def test_check_gaps_exit0(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        code, payload, stderr = call_check(root)

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        self.assertEqual([], payload["errors"])
        self.assertNotEqual([], payload["warnings"])
        # 具体缺口确实出现，而不是只凭「非空」判绿。
        self.assertIn("FIELD_MISSING", {item["code"] for item in payload["warnings"]})
        # 每条 warning 都带「找谁 / 去哪找」（SC-003）。
        self.assertEqual([], [item for item in payload["warnings"] if not item.get("lookup")])
        self.assertEqual(
            {"errors": 0, "warnings": len(payload["warnings"])}, payload["counts"]
        )

    def test_check_root_missing_exit2(self):
        parent = tempfile.mkdtemp(prefix="person-report-missing-")
        self.addCleanup(shutil.rmtree, parent, True)
        root = os.path.join(parent, "absent", "case")
        self.assertEqual(False, os.path.exists(root))

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        # 列表逐项相等（#013-12：不用子串 / 空转断言）。
        self.assertEqual(["ROOT_MISSING"], [item["code"] for item in payload["errors"]])
        self.assertEqual([], payload["warnings"])
        self.assertEqual({"errors": 1, "warnings": 0}, payload["counts"])
        # 零写入：根与父目录都不得被创建。
        self.assertEqual(False, os.path.exists(root))
        self.assertEqual([], os.listdir(parent))

    def test_check_duplicate_pid_blocks(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        append_row(root, P_LEDGER, p_row(pid="P001", name="张三"))

        code, payload, stderr = call_check(root)

        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        # 同一 P 编号重复只算 P_ID_DUPLICATE：完整 code 列表恰好一条
        # （防「重名无区分」误报，也防只筛某 code 漏噪音）。
        self.assertEqual(
            ["P_ID_DUPLICATE"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        duplicate = payload["errors"][0]
        self.assertEqual(P_LEDGER, duplicate["file"])
        self.assertEqual("P编号", duplicate["field"])
        self.assertEqual(0, duplicate["line"])

    def test_check_ambiguous_name_blocks(self):
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        append_row(root, P_LEDGER, p_row(pid="P001", name="张三"))
        append_row(root, P_LEDGER, p_row(pid="P002", name="张三"))

        code, payload, stderr = call_check(root)

        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        # 完整 code 列表恰好一条（不同 pid 同名且无可区分信息）。
        self.assertEqual(
            ["P_NAME_AMBIGUOUS"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        ambiguous = payload["errors"][0]
        self.assertEqual(P_LEDGER, ambiguous["file"])
        self.assertEqual("姓名", ambiguous["field"])
        self.assertEqual(0, ambiguous["line"])

        # 其中一人补别名 ⇒ 可区分，同名不再报（完整列表断言）。
        _set_person_cells(root, "P002", **{"别名": "阿三"})
        code, payload, stderr = call_check(root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        self.assertEqual([], [item["code"] for item in payload["errors"]])

    def test_check_ambiguous_name_distinguished_by_identity(self):
        # data-model §1：重名且无别名/身份证区分 ⇒ 阻断。档案里的身份证号
        # （非台账列）也是可区分依据；相同身份证仍属同一人重复，必须阻断。
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        append_row(root, P_LEDGER, p_row(pid="P001", name="张三"))
        append_row(root, P_LEDGER, p_row(pid="P002", name="张三"))
        _write_archive_identity(root, "P001", "张三", "110101199001011234")
        _write_archive_identity(root, "P002", "张三", "110101199002022345")

        code, payload, stderr = call_check(root)

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual([], [item["code"] for item in payload["errors"]])

        # 身份证号相同 ⇒ 不能据此区分两人，仍按重名歧义阻断。
        _write_archive_identity(root, "P002", "张三", "110101199001011234")
        code, payload, stderr = call_check(root)
        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["P_NAME_AMBIGUOUS"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )

    def test_check_ambiguous_name_pairwise(self):
        # 逐对口径：三人同名，仅两人无区分信息 ⇒ 仍阻断（all() 会漏报）。
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        for pid in ("P001", "P002", "P003"):
            append_row(root, P_LEDGER, p_row(pid=pid, name="张三"))
        _set_person_cells(root, "P002", **{"别名": "阿三"})

        code, payload, stderr = call_check(root)

        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["P_NAME_AMBIGUOUS"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )

    def test_check_evidence_index_missing_exit2(self):
        # 证据索引是必需台账：缺失不能静默当「没有证据」继续（EVIDENCE_GAP
        # 判定会因此失真），必须按级别 2 退出 2、零写入。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        evidence_index = project_path(root, "证据/证据索引.md")
        os.remove(evidence_index)
        before = _snapshot(root)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["LEDGER_MISSING"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual("证据/证据索引.md", payload["errors"][0]["file"])
        self.assertEqual(before, _snapshot(root))

    def test_check_evidence_index_invalid_exit2(self):
        # 表头被改坏同样按级别 2 处理，不能 fail-open 成空集合。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        text = read(root, "证据/证据索引.md")
        broken = text.replace("| E编号 |", "| 编号 |", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, "证据/证据索引.md"), broken)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["LEDGER_INVALID"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )

    def test_check_org_ledger_missing_exit2(self):
        # 契约 §1：check 也读组织架构（主档第三段数据源）；缺失按级别 2，
        # 不能等 render 走到主档阶段才失败。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        os.remove(project_path(root, validate_case.O_LEDGER))
        before = _snapshot(root)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["LEDGER_MISSING"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual(validate_case.O_LEDGER, payload["errors"][0]["file"])
        self.assertEqual(before, _snapshot(root))

    def test_check_org_ledger_invalid_exit2(self):
        # 表头被改坏同样按级别 2（与 E 索引同一口径）。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        relative = validate_case.O_LEDGER
        text = read(root, relative)
        broken = text.replace("| O编号 |", "| 编号 |", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, relative), broken)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["LEDGER_INVALID"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual(relative, payload["errors"][0]["file"])

    def test_check_clue_index_missing_exit2(self):
        # 契约 §1：check 读 L 索引；缺失按级别 2、零写入。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        os.remove(project_path(root, validate_case.L_LEDGER))
        before = _snapshot(root)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["LEDGER_MISSING"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual(validate_case.L_LEDGER, payload["errors"][0]["file"])
        self.assertEqual(before, _snapshot(root))

    def test_check_clue_index_invalid_exit2(self):
        # 表头被改坏同样按级别 2（与 E 索引同一口径）。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        relative = validate_case.L_LEDGER
        text = read(root, relative)
        broken = text.replace("| L编号 |", "| 编号 |", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, relative), broken)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["LEDGER_INVALID"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual(relative, payload["errors"][0]["file"])

    def test_check_ledger_invalid_exit2(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        text = read(root, P_LEDGER)
        broken = text.replace("| 别名 |", "| 别称 |", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, P_LEDGER), broken)
        before = _snapshot(root)

        code, payload, stderr = call_check(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual(["LEDGER_INVALID"], [item["code"] for item in payload["errors"]])
        self.assertEqual([], payload["warnings"])
        self.assertEqual(before, _snapshot(root))

    def test_check_archive_id_mismatch_blocks(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        relative = "%s/P001-张三.md" % ARCHIVE_DIR
        text = read(root, relative)
        broken = text.replace("# P001 张三", "# P002 张三", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, relative), broken)

        code, payload, stderr = call_check(root)

        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        mismatches = [
            item for item in payload["errors"] if item["code"] == "ARCHIVE_ID_MISMATCH"
        ]
        self.assertEqual(1, len(mismatches), msg="errors=%r" % (payload["errors"],))
        self.assertEqual(relative, mismatches[0]["file"])
        self.assertEqual(1, mismatches[0]["line"])
        self.assertEqual("P编号", mismatches[0]["field"])

    def test_check_blocking_suppresses_gaps(self):
        # Ruling 18：档案已产生阻断级 warning ⇒ 跳过该人的 compute_gaps。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        relative = "%s/P001-张三.md" % ARCHIVE_DIR

        # 对照：不断块时该人确有 FIELD_MISSING 缺口（证明用例不是空转）。
        _code, baseline, _stderr = call_check(root)
        baseline_gaps = [
            item
            for item in baseline["warnings"]
            if item["file"] == relative and item["code"] == "FIELD_MISSING"
        ]
        self.assertNotEqual([], baseline_gaps)

        text = read(root, relative)
        broken = text.replace("## 三、支撑抓捕", "## 三、抓捕支撑", 1)
        self.assertNotEqual(text, broken)
        write_text(project_path(root, relative), broken)

        code, payload, _stderr = call_check(root)

        self.assertEqual(1, code)
        person_errors = [
            item["code"] for item in payload["errors"] if item["file"] == relative
        ]
        self.assertEqual(["ARCHIVE_SECTION_MISSING"], person_errors)
        # 唯一一人，阻断后其 compute_gaps 被跳过 ⇒ 全案无缺口。
        self.assertEqual([], payload["warnings"])
        self.assertEqual({"errors": 1, "warnings": 0}, payload["counts"])


# --- T010：对象页渲染 -------------------------------------------------------

RENDER_DATE = "2026-12-08"


def _render(archive_text, person=None, evidence_ids=None, date=RENDER_DATE):
    """解析 ``archive_text`` 后走「缺口 → 对象页」全链路，返回 Markdown 全文。"""
    archive, warnings = parse_archive(archive_text, ARCHIVE_SOURCE)
    if warnings:
        raise AssertionError("夹具档案解析告警：%r" % (warnings,))
    if person is None:
        person = _gap_person()
    gaps = compute_gaps(person, archive, set() if evidence_ids is None else evidence_ids)
    return render_object_page(person, archive, gaps, date)


def _pending_section(rendered):
    """``## 待核实清单`` 起（含）到页脚前的全部行。"""
    lines = rendered.splitlines()
    start = lines.index("## 待核实清单")
    return lines[start:]


class ObjectPageRenderTest(unittest.TestCase):
    """T010：``render_object_page`` 的块序、页脚、空值「待核实」与 AI 待确认标识。"""

    def test_object_page_four_blocks_order(self):
        rendered = _render(_filled_archive())
        headings = [
            line
            for line in rendered.splitlines()
            if line.startswith("# ") or line.startswith("## ")
        ]
        # 逐字、逐项相等：多一块 / 少一块 / 调序都会红。
        self.assertEqual(
            [
                "# P001 张三 研判对象页",
                "## 一、人员信息",
                "## 二、涉案信息",
                "## 三、支撑抓捕",
                "## 四、支撑审讯",
                "## 待核实清单",
            ],
            headings,
        )

    def test_object_page_footer(self):
        rendered = _render(_filled_archive(), date=RENDER_DATE)
        non_empty = [line for line in rendered.splitlines() if line.strip()]
        # 逐字逐项：最后两个非空行恰为分隔线与页脚。
        self.assertEqual(
            ["---", "生成物，勿手改 ｜ 生成时间：2026-12-08"], non_empty[-2:]
        )
        # 文件以单个换行结尾（不是空行）。
        self.assertEqual(True, rendered.endswith("\n"))
        self.assertEqual(False, rendered.endswith("\n\n"))

    def test_object_page_blank_cell_is_pending(self):
        # 骨架 + 一条同名但文案不同的待核实行：验证自动缺口优先、去重。
        text = _archive_text("P001", "张三", "主犯").replace(
            "| 字段/事项 | 找谁 / 去哪找 |\n|---|---|\n",
            "| 字段/事项 | 找谁 / 去哪找 |\n"
            "|---|---|\n| 身份证号 | 找：办案人自填 |\n",
            1,
        )
        rendered = _render(text)
        lines = rendered.splitlines()

        # 1.1 空「内容」→ 待核实，其余单元格保持原样（来源为空）。
        self.assertEqual(True, "| 身份证号 | 待核实 |  |" in lines)
        # 待核实清单里自动缺口那一行逐字存在。
        section = _pending_section(rendered)
        self.assertEqual(True, "| 身份证号 | 找：户籍材料 / 办案人 |" in section)
        # 去重：同一事项只出现一次（自动缺口优先，档案待核实行被跳过）。
        self.assertEqual(1, len([line for line in section if "身份证号" in line]))

    def test_object_page_arrest_points_blank_is_pending(self):
        # SC-003：3.3 抓捕要点空「内容」必须显式「待核实」，并进缺口表带 lookup。
        rendered = _render(_archive_text("P001", "张三", "主犯"))
        lines = rendered.splitlines()
        section = _pending_section(rendered)
        for item in ("优先地点", "最佳时机", "风险等级", "需携带手续"):
            self.assertEqual(True, "| %s | 待核实 |  |" % item in lines, msg=item)
            self.assertEqual(
                True,
                "| %s | %s |" % (item, GAP_LOOKUP[item]) in section,
                msg=item,
            )

    def test_object_page_trajectory_contact_blank_is_pending(self):
        # SC-003：3.1 轨迹与落脚点 / 3.2 通讯与社交 空「内容」必须显式「待核实」，
        # 且各进待核实清单带该事项自己的 lookup（不是小节级兜底文案）。
        rendered = _render(_archive_text("P001", "张三", "主犯"))
        lines = rendered.splitlines()
        section = _pending_section(rendered)
        for item in (
            "常住地",
            "暂住地",
            "工作地",
            "活动规律",
            "车辆",
            "常去场所",
            "手机号",
            "微信/QQ",
            "常用账户",
            "主要联系人",
        ):
            self.assertEqual(True, "| %s | 待核实 |  |" % item in lines, msg=item)
            self.assertEqual(
                True,
                "| %s | %s |" % (item, GAP_LOOKUP[item]) in section,
                msg=item,
            )

    def test_object_page_trial_tables_blank_is_pending(self):
        # SC-003：4.1 / 4.2 / 4.3 空单元格同样显式「待核实」并进缺口表。
        text = _archive_text("P001", "张三", "主犯")
        for header, row in (
            ("| 类别 | 重点 | 来源 |\n|---|---|---|\n", "| 物品 |  |  |\n"),
            ("| L编号 | 一句话 | 来源 |\n|---|---|---|\n", "| L001 |  |  |\n"),
            ("| 方向 | 依据 |\n|---|---|\n", "| 银行流水补充 |  |\n"),
        ):
            text = text.replace(header, header + row, 1)
        rendered = _render(text)
        lines = rendered.splitlines()
        section = _pending_section(rendered)

        self.assertEqual(True, "| 物品 | 待核实 |  |" in lines)
        self.assertEqual(True, "| L001 | 待核实 |  |" in lines)
        self.assertEqual(True, "| 银行流水补充 | 待核实 |" in lines)
        self.assertEqual(
            True,
            "| 物品 | %s |" % GAP_LOOKUP["搜查扣押重点"] in section,
        )
        self.assertEqual(
            True,
            "| L001 | %s |" % GAP_LOOKUP["需同步核查的线索"] in section,
        )
        self.assertEqual(
            True,
            "| 银行流水补充 | %s |" % GAP_LOOKUP["补证方向"] in section,
        )

    def test_object_page_ai_pending_marker(self):
        rendered = _render(
            _with_ai(
                _ai_block(),
                _ai_block(topic="讯问要点", suggestion="重点问资金去向", basis="E003"),
            )
        )
        lines = rendered.splitlines()

        charge = (
            "- 可能涉嫌罪名：可能涉嫌诈骗罪"
            "（依据：E003（银行流水，证明资金汇集）；"
            "推理：① 资金汇入同一账户（E003）；确认人：待签）（待确认）"
        )
        # 与被构造的完整建议行逐字相等（含四要素与「待确认」），不做同义自证。
        self.assertEqual(True, charge in lines)

        bullet = (
            "- 重点问资金去向（依据：E003；"
            "推理：① 资金汇入同一账户（E003）；确认人：待签）（待确认）"
        )
        # 用精确行下标判位置，不在整份文件里做子串搜索。
        label_index = lines.index("**讯问要点**")
        bullet_index = lines.index(bullet)
        clue_index = lines.index("**需同步核查的线索**")
        self.assertEqual(True, label_index < bullet_index < clue_index)

    def test_object_page_blank_lookup_falls_back(self):
        # 档案待核实行与自动缺口都缺「找谁 / 去哪找」⇒ 统一兜底，无静默空白。
        text = _archive_text("P001", "张三", "主犯").replace(
            "| 字段/事项 | 找谁 / 去哪找 |\n|---|---|\n",
            "| 字段/事项 | 找谁 / 去哪找 |\n"
            "|---|---|\n| 照片 |  |\n| 无名项 |  |\n",
            1,
        )
        archive, warnings = parse_archive(text, ARCHIVE_SOURCE)
        self.assertEqual([], warnings)
        gap = {
            "code": "FIELD_MISSING",
            "file": "x",
            "line": 0,
            "field": "别名",
            "lookup": "",
        }
        rendered = render_object_page(_gap_person(), archive, [gap], RENDER_DATE)
        lines = rendered.splitlines()

        # GAP_LOOKUP 命中项按其文案；未命中项用统一兜底文案。
        self.assertEqual(True, "| 照片 | 找：户籍材料 / 办案人 |" in lines)
        self.assertEqual(True, "| 无名项 | 找办案人核实 |" in lines)
        self.assertEqual(True, "| 别名 | 找：户籍材料 / 办案人 |" in lines)

    def test_object_page_pending_dedup_across_gaps(self):
        # 1.1 两行同名空白字段 ⇒ 自动缺口之间也先见去重，清单里该事项只落一行。
        text = _archive_text("P001", "张三", "主犯").replace(
            "| 别名 |  |  |",
            "| 别名 |  |  |\n| 别名 |  |  |",
            1,
        )
        rendered = _render(text)
        section = _pending_section(rendered)
        self.assertEqual(1, len([line for line in section if "| 别名 |" in line]))

    def test_object_page_subheadings_and_empty_table(self):
        # Ruling 21(a)：1.1 / 1.2 / 1.3 三个 ### 小节逐字存在且顺序递增。
        rendered = _render(_filled_archive())
        lines = rendered.splitlines()
        first = lines.index("### 1.1 身份信息")
        second = lines.index("### 1.2 家庭成员")
        third = lines.index("### 1.3 同案人员")
        self.assertEqual(True, first < second < third)

        # Ruling 21(b)：空表（骨架的家庭成员 / 同案人员）⇒ 小节下恰一行 - 待核实。
        skeleton = _render(_archive_text("P001", "张三", "主犯"))
        skel_lines = skeleton.splitlines()
        start = skel_lines.index("### 1.2 家庭成员")
        end = skel_lines.index("### 1.3 同案人员")
        between = [line for line in skel_lines[start:end] if line.strip()]
        self.assertEqual(["### 1.2 家庭成员", "- 待核实"], between)

    def test_object_page_pending_empty_marker(self):
        # Ruling 21(c)：无任何缺口与档案待核实行 ⇒ 清单下恰一行 （无）。
        rendered = render_object_page(
            Person(pid="P001", name="张三"), None, [], RENDER_DATE
        )
        section = _pending_section(rendered)
        self.assertEqual(True, "（无）" in section)

    def test_object_page_interrogation_cap(self):
        # Ruling 21(d)：讯问要点最多 5 条，第 6 条不出现。
        blocks = [
            _ai_block(topic="讯问要点", suggestion="要点%d" % index, basis="E003")
            for index in range(1, 7)
        ]
        rendered = _render(_with_ai(*blocks))
        lines = rendered.splitlines()
        start = lines.index("**讯问要点**")
        end = lines.index("**需同步核查的线索**")
        bullets = [line for line in lines[start:end] if line.startswith("- ")]
        self.assertEqual(5, len(bullets))
        for index in range(1, 6):
            bullet = (
                "- 要点%d（依据：E003；"
                "推理：① 资金汇入同一账户（E003）；确认人：待签）（待确认）" % index
            )
            self.assertEqual(True, bullet in lines)
        # 布尔断言：第 6 条在任何位置都不存在。
        self.assertEqual(False, any("要点6" in line for line in lines))


# --- T012：主档渲染 ---------------------------------------------------------

MAIN_DATE = "2026-12-09"
MAIN_CASE_NAME = "测试案件"

MAIN_HEADINGS = [
    "# 测试案件人员研判报告",
    "## 一、封面与使用说明",
    "## 二、行动概览",
    "## 三、组织架构与对象总览",
    "## 四、分单位章节",
    "## 五、共性与风险",
    "## 六、附件索引",
]


def _strip_page_scaffold(page):
    """按契约独立实现「去 H1 与页脚 + 标题下沉两级」：返回内嵌正文行列表。

    与实现里的私有 helper 分开写，避免用被测代码自证；两端空行修剪。
    """
    lines = page.splitlines()
    if lines and lines[0].startswith("# "):
        lines = lines[1:]
    last_rule = None
    for index in range(len(lines) - 1, -1, -1):
        if lines[index].strip() == "---":
            last_rule = index
            break
    if last_rule is not None:
        below = [line for line in lines[last_rule + 1 :] if line.strip()]
        if below and below[0].strip().startswith("生成物，勿手改"):
            lines = lines[:last_rule]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    demoted = []
    for line in lines:
        match = re.match(r"^(#{1,6})(\s.*)$", line)
        if match:
            line = "#" * min(len(match.group(1)) + 2, 6) + match.group(2)
        demoted.append(line)
    return demoted


def _contains_block(container, block):
    """``block`` 是否作为**连续整行**出现在 ``container`` 里（不是子串比较）。"""
    if not block:
        return False
    for start in range(len(container) - len(block) + 1):
        if container[start : start + len(block)] == block:
            return True
    return False


def _main_case_pages(root, date=MAIN_DATE):
    """从真实案件根取 ``ArrestView`` 与按台账顺序生成的 ``{pid: 对象页全文}``。"""
    people = load_people(root)
    arrest = load_arrest(root)
    pages = {}
    for person in people:
        source = "%s/%s-%s.md" % (ARCHIVE_DIR, person.pid, person.name)
        archive, warnings = parse_archive(read(root, source), source)
        if warnings:
            raise AssertionError("夹具档案解析告警：%r" % (warnings,))
        gaps = compute_gaps(person, archive, set())
        pages[person.pid] = render_object_page(person, archive, gaps, date)
    return arrest, pages


def _main_section_headings(rendered):
    """主档自身的 `# `/`## ` 标题行。

    第四段内嵌的是整份对象页正文，它自带 `## 一、人员信息` 等标题，不能算主档
    结构；按「第四段之前 + 第五段起」取，才是主档自己的 7 行。
    """
    lines = rendered.splitlines()
    four = lines.index("## 四、分单位章节")
    five = lines.index("## 五、共性与风险")
    outside = lines[: four + 1] + lines[five:]
    return [
        line
        for line in outside
        if line.startswith("# ") or line.startswith("## ")
    ]


class MainDocRenderTest(unittest.TestCase):
    """T012：主档六段、内嵌正文去 H1/页脚、单位按清单顺序。"""

    def test_main_doc_six_sections(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        arrest, pages = _main_case_pages(root)
        rendered = render_main_doc(MAIN_CASE_NAME, arrest, pages, MAIN_DATE)

        # 逐字逐项：H1 + 六段标题，多一段/少一段/调序都会红。
        self.assertEqual(MAIN_HEADINGS, _main_section_headings(rendered))

        header = (
            "> 案名：测试案件 ｜ 生成时间：2026-12-09"
            " ｜ 密级：秘密★ ｜ 版本：第 1 版"
        )
        self.assertEqual(1, rendered.count(header))
        self.assertEqual(1, rendered.count("生成物，勿手改 ｜ 生成时间：2026-12-09"))

    def test_main_doc_embeds_same_text(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        arrest, pages = _main_case_pages(root)
        rendered = render_main_doc(MAIN_CASE_NAME, arrest, pages, MAIN_DATE)

        lines = rendered.splitlines()
        start = lines.index("## 四、分单位章节")
        end = lines.index("## 五、共性与风险")
        section = lines[start:end]

        # 每份对象页正文（去 H1 与页脚后）必须整行连续地出现在第四段里。
        for pid in sorted(pages):
            expected = _strip_page_scaffold(pages[pid])
            self.assertEqual(True, _contains_block(section, expected), msg=pid)

        # 页脚只在主档末尾出现一次（内嵌正文的页脚已去掉）。
        self.assertEqual(1, rendered.count("生成物，勿手改"))

    def test_main_doc_embedded_headings_sink_below_unit(self):
        # M5：第四段单位是 `###`；内嵌对象页的 `##`/`###` 必须整体下沉两级，
        # 否则 Word 大纲里对象页大块与主档六段同级，把单位小节撑散。
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        arrest, pages = _main_case_pages(root)
        rendered = render_main_doc(MAIN_CASE_NAME, arrest, pages, MAIN_DATE)

        lines = rendered.splitlines()
        start = lines.index("## 四、分单位章节")
        end = lines.index("## 五、共性与风险")
        section = lines[start + 1 : end]

        self.assertEqual([], [line for line in section if line.startswith("## ")])
        self.assertIn("#### 一、人员信息", section)
        self.assertIn("#### 待核实清单", section)
        self.assertIn("##### 1.1 身份信息", section)
        # 单位标题仍是 `###`（只下沉内嵌正文，不动主档结构）。
        self.assertTrue(
            [line for line in section if line.startswith("### ")],
            msg="第四段应仍有单位 ### 标题",
        )

    def test_main_doc_unit_order(self):
        arrest = ArrestView(
            units=["第二抓捕组", "第一抓捕组"],
            by_pid={
                "P001": {
                    "抓捕对象": "张三",
                    "unit": "第一抓捕组",
                    "risk": "高风险",
                    "unit_missing": False,
                    "line": 1,
                },
                "P002": {
                    "抓捕对象": "李四",
                    "unit": "第二抓捕组",
                    "risk": "",
                    "unit_missing": False,
                    "line": 2,
                },
            },
        )
        pages = {
            "P001": "# P001 张三 研判对象页\n\n对象正文P001\n",
            "P002": "# P002 李四 研判对象页\n\n对象正文P002\n",
        }
        rendered = render_main_doc(MAIN_CASE_NAME, arrest, pages, MAIN_DATE)
        unit_headings = [
            line for line in rendered.splitlines() if line.startswith("### ")
        ]
        # 单位顺序 = ArrestView.units（清单首现顺序），不是 sorted()。
        self.assertEqual(["### 第二抓捕组", "### 第一抓捕组"], unit_headings)

    def test_main_doc_unit_table_order_and_risk_summary(self):
        # 第三段「单位任务对照表」：行序 = 清单首现顺序（不是 sorted）；
        # 重点提示 = 本单位对象 risk 非空值按 P 编号去重后「、」连接，全空写「—」。
        arrest = ArrestView(
            units=["乙组", "甲组", "丙组"],
            by_pid={
                "P001": {
                    "抓捕对象": "张三",
                    "unit": "乙组",
                    "risk": "高风险",
                    "unit_missing": False,
                    "line": 1,
                },
                "P002": {
                    "抓捕对象": "李四",
                    "unit": "乙组",
                    "risk": "高风险",
                    "unit_missing": False,
                    "line": 2,
                },
                "P003": {
                    "抓捕对象": "王五",
                    "unit": "甲组",
                    "risk": "",
                    "unit_missing": False,
                    "line": 3,
                },
                "P004": {
                    "抓捕对象": "赵六",
                    "unit": "甲组",
                    "risk": "低风险",
                    "unit_missing": False,
                    "line": 4,
                },
                "P005": {
                    "抓捕对象": "钱七",
                    "unit": "甲组",
                    "risk": "中风险",
                    "unit_missing": False,
                    "line": 5,
                },
                "P006": {
                    "抓捕对象": "孙八",
                    "unit": "丙组",
                    "risk": "",
                    "unit_missing": False,
                    "line": 6,
                },
            },
        )
        pages = {pid: "对象正文%s\n" % pid for pid in arrest.by_pid}
        rendered = render_main_doc(MAIN_CASE_NAME, arrest, pages, MAIN_DATE)
        lines = rendered.splitlines()

        header_index = lines.index("| 单位 | 负责对象 | 人数 | 重点提示 |")
        self.assertEqual(
            [
                "| 乙组 | P001 张三、P002 李四 | 2 | 高风险 |",
                "| 甲组 | P003 王五、P004 赵六、P005 钱七 | 3 | 低风险、中风险 |",
                "| 丙组 | P006 孙八 | 1 | — |",
            ],
            lines[header_index + 2 : header_index + 5],
        )

    def test_main_doc_pid_numeric_order(self):
        arrest = ArrestView(
            units=["第一抓捕组"],
            by_pid={
                "P999": {
                    "抓捕对象": "乙",
                    "unit": "第一抓捕组",
                    "risk": "中风险",
                    "unit_missing": False,
                    "line": 1,
                },
                "P1000": {
                    "抓捕对象": "甲",
                    "unit": "第一抓捕组",
                    "risk": "低风险",
                    "unit_missing": False,
                    "line": 2,
                },
                "P101": {
                    "抓捕对象": "丙",
                    "unit": "第一抓捕组",
                    "risk": "高风险",
                    "unit_missing": False,
                    "line": 3,
                },
            },
        )
        pages = {
            "P999": "对象正文P999\n",
            "P1000": "对象正文P1000\n",
            "P101": "对象正文P101\n",
        }
        rendered = render_main_doc(MAIN_CASE_NAME, arrest, pages, MAIN_DATE)
        lines = rendered.splitlines()

        # 4 位号按数值排序：P101 < P999 < P1000（字典序会把 P1000 排到最前）。
        self.assertEqual(
            True,
            "本单位对象：P101 丙、P999 乙、P1000 甲" in lines,
        )
        # 第五段风险表用同一数字升序。
        risk_rows = [
            line
            for line in lines
            if line.startswith("| P") and not line.startswith("| P编号")
        ]
        self.assertEqual(
            [
                "| P101 | 丙 | 第一抓捕组 | 高风险 |",
                "| P999 | 乙 | 第一抓捕组 | 中风险 |",
                "| P1000 | 甲 | 第一抓捕组 | 低风险 |",
            ],
            risk_rows,
        )

    def test_main_doc_blank_case_name(self):
        arrest = ArrestView(units=[], by_pid={})
        for name in ("", "   "):
            with self.subTest(name=name):
                rendered = render_main_doc(name, arrest, {}, MAIN_DATE)
                lines = rendered.splitlines()
                # 空 / 纯空白案名 ⇒ H1 无前缀空白，头行与封面案名一律「—」。
                self.assertEqual("# 人员研判报告", lines[0])
                self.assertEqual(
                    True,
                    "> 案名：— ｜ 生成时间：2026-12-09"
                    " ｜ 密级：秘密★ ｜ 版本：第 1 版" in lines,
                )
                self.assertEqual(True, "- 案名：—" in lines)


class MainDocSpecContentTest(unittest.TestCase):
    """A-C2：主档二/三/四/六段必须落规格内容（FR-015 / SC-004）。"""

    def _root(self, people=2):
        root = make_case(people=people)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        return root

    def _render_full(self, root):
        code, _payload, stderr = call_render(
            root, ["--date", MAIN_DATE, "--no-word"]
        )
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        return read(root, "专案协同/07-抓捕筹备/05-人员研判报告.md")

    def test_main_doc_action_overview_reads_plan(self):
        root = self._root()
        relative = "专案协同/07-抓捕筹备/01-抓捕方案.md"
        text = read(root, relative).replace(
            "| 行动时间 | | | |",
            "| 行动时间 | 2026-12-10 凌晨 | 指挥员 | 异地同步 |",
            1,
        )
        write_text(project_path(root, relative), text)

        rendered = self._render_full(root)
        lines = rendered.splitlines()

        self.assertEqual(
            True,
            "| 行动时间 | 2026-12-10 凌晨 | 指挥员 | 异地同步 |" in lines,
        )
        self.assertEqual(False, "（详见《抓捕方案》行动要素表。）" in lines)

    def test_main_doc_org_overview_and_object_distribution(self):
        root = self._root()
        relative = "专案协同/06-人员与组织/01-组织架构.md"
        header = (
            "| O编号 | 名称 | 类型 | 上级O | 涉及人员P | 备注 |\n"
            "|---|---|---|---|---|---|\n"
        )
        text = read(root, relative).replace(
            header,
            header + "| O001 | 抓捕组 | 小组 |  | P001、P002 |  |\n",
            1,
        )
        write_text(project_path(root, relative), text)

        rendered = self._render_full(root)
        lines = rendered.splitlines()

        self.assertEqual(True, "| O001 | 抓捕组 | 小组 |  | P001、P002 |  |" in lines)
        self.assertEqual(
            True,
            "对象分布：P001 张三（主犯，在逃）、P002 李四（从犯，在逃）（共 2 人）。"
            in lines,
        )
        self.assertEqual(True, "**单位任务对照表**" in lines)

    def test_main_doc_unit_task_line(self):
        root = self._root()
        rendered = self._render_full(root)
        lines = rendered.splitlines()

        self.assertEqual(
            True,
            "本单位任务：负责对象 P001 张三、P002 李四（共 2 人）。" in lines,
        )

    def test_main_doc_material_index(self):
        root = self._root()
        relative = "%s/P001-张三.md" % ARCHIVE_DIR
        text = read(root, relative).replace(
            "### 2.1 涉案事实摘要\n\n### 2.2 证据支撑",
            "### 2.1 涉案事实摘要\n\n- 现场照片 M002。\n\n### 2.2 证据支撑",
            1,
        )
        write_text(project_path(root, relative), text)

        rendered = self._render_full(root)
        lines = rendered.splitlines()

        start = lines.index("**照片/证件（M 编号）**")
        self.assertEqual(True, "- M002" in lines[start:], msg=lines[start:])


# --- T011：render 写对象页 --------------------------------------------------

OBJECT_DIR = "专案协同/07-抓捕筹备/04-对象资料"

# T015：假 helper（写法照 test_word_export.py）——md_to_word 造真 docx，
# docx_formatter 解析 `format` 子命令、复制到 `-o` 目标并按真实形状写字体报告。
FAKE_MD_TO_WORD_SCRIPT = '''\
import sys

from docx import Document

document = Document()
document.add_heading("测试标题", level=1)
document.add_paragraph("正文")
table = document.add_table(rows=2, cols=2)
for row in range(2):
    for column in range(2):
        table.cell(row, column).text = "R%dC%d" % (row, column)
document.save(sys.argv[2])
'''

FAKE_DOCX_FORMATTER_SCRIPT = '''\
import json
import os
import shutil
import sys

args = sys.argv[1:]
if not args or args[0] != "format":
    sys.stderr.write("unknown arguments: %r\\n" % (args,))
    sys.exit(2)
source = args[1]
output = args[args.index("-o") + 1]
report = args[args.index("--report") + 1]
argv_path = os.environ.get("FAKE_ARGV_PATH")
if argv_path:
    title = args[args.index("--title") + 1] if "--title" in args else ""
    with open(argv_path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(
            {"title": title, "output": os.path.basename(output)},
            ensure_ascii=False,
        ) + "\\n")
shutil.copyfile(source, output)
fonts = json.loads(os.environ.get(
    "FAKE_RESOLVED_FONTS",
    '{"仿宋_GB2312": {"used": "仿宋_GB2312", "installed": true}}',
))
with open(report, "w", encoding="utf-8") as handle:
    json.dump({"resolved_fonts": fonts}, handle, ensure_ascii=False)
'''

FAKE_FAILING_MD_TO_WORD_SCRIPT = '''\
import sys
sys.stderr.write("中文错误：编码失败\\n")
sys.exit(1)
'''

# 每个用例前后清掉这些键：避免本机真 helper 路径 / 字体注入污染缺 helper 用例。
WORD_ENV_KEYS = (
    "OPENHIVE_MD_TO_WORD",
    "OPENHIVE_DOCX_FORMATTER",
    "FAKE_RESOLVED_FONTS",
    "FAKE_ARGV_PATH",
)


def call_render(root, extra=None):
    argv = ["render", "--root", root, "--json"]
    if extra:
        argv.extend(extra)
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = person_report.main(argv)
    return code, json.loads(out.getvalue()), err.getvalue()


def _docx_files(root):
    """项目根内全部 `.docx` 的绝对路径（用于「零 docx」断言）。"""
    found = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            if name.endswith(".docx"):
                found.append(os.path.join(dirpath, name))
    return found


class RenderCommandTest(unittest.TestCase):
    """T011：``render`` 隐式 check、原子写对象页、``--person`` 只写选中对象。"""

    def setUp(self):
        self._saved_env = {key: os.environ.get(key) for key in WORD_ENV_KEYS}
        for key in WORD_ENV_KEYS:
            os.environ.pop(key, None)
        self.addCleanup(self._restore_env)

    def _restore_env(self):
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def _word_helpers(self):
        """写一对假 helper，返回 ``(md_to_word, docx_formatter)`` 路径。"""
        directory = tempfile.mkdtemp(prefix="person-report-word-helpers-")
        self.addCleanup(shutil.rmtree, directory, True)
        md_helper = os.path.join(directory, "md_to_word.py")
        format_helper = os.path.join(directory, "docx_formatter.py")
        for path, script in (
            (md_helper, FAKE_MD_TO_WORD_SCRIPT),
            (format_helper, FAKE_DOCX_FORMATTER_SCRIPT),
        ):
            with io.open(path, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(script)
        return md_helper, format_helper

    def test_render_no_word_without_python_docx(self):
        # research R7：无 python-docx 时 --no-word 必须仍能出 Markdown。
        # 用 sys.modules 占位模拟导入失败，再验证不带 --no-word 会转
        # WORD_EXPORT_FAILED——证明隔离确实生效，不是空转。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        blocked = {
            "scripts.lib.word_export": None,
            "lib.word_export": None,
        }

        # mock.patch.dict(sys.modules) 只挡「尚未导入」的模块：父包已经缓存过
        # word_export 属性时，``from 包 import word_export`` 走属性缓存、不查
        # sys.modules，遮蔽会失效（#005-18：单跑绿、整文件跑红）。故同时摘掉
        # 父包属性，退出时按原对象还原。
        removed = []
        for package_name in ("scripts.lib", "lib"):
            package = sys.modules.get(package_name)
            if package is not None and hasattr(package, "word_export"):
                removed.append((package, package.word_export))
                delattr(package, "word_export")

        def restore_word_export():
            for package, module in removed:
                package.word_export = module

        self.addCleanup(restore_word_export)

        with mock.patch.dict(sys.modules, blocked):
            code, payload, stderr = call_render(
                root, ["--date", RENDER_DATE, "--no-word"]
            )
            self.assertEqual(0, code, msg="stderr=%s" % stderr)
            self.assertNotEqual([], payload["written"])
            self.assertEqual([], _docx_files(root))

            code, payload, stderr = call_render(root, ["--date", RENDER_DATE])
            self.assertEqual(2, code, msg="stderr=%s" % stderr)
            self.assertEqual(
                ["WORD_EXPORT_FAILED"],
                [item["code"] for item in payload["errors"]],
                msg="errors=%r" % (payload["errors"],),
            )
            # M6：file 不能留空，须指向首份未产出的 .docx（便于定位）。
            self.assertEqual(
                "%s/P001-%s.docx" % (OBJECT_DIR, _name_for(1)),
                payload["errors"][0]["file"],
            )

    @staticmethod
    def _word_args(md_helper, format_helper):
        return ["--md-to-word", md_helper, "--docx-formatter", format_helper]

    def test_render_person_writes_one_file(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        expected = "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md"

        code, payload, stderr = call_render(
            root, ["--person", "P001", "--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        # 精确列表：只写 P001 一份，顺序与路径逐字。
        self.assertEqual([expected], payload["written"])
        self.assertEqual([], payload["skipped"])

        path = project_path(root, expected)
        self.assertEqual(True, os.path.isfile(path), msg=expected)
        lines = read(root, expected).splitlines()
        self.assertEqual("# P001 张三 研判对象页", lines[0])

        # P002 的对象页不存在（布尔断言，不用空转/子串）。
        self.assertEqual(
            False,
            os.path.exists(project_path(root, "%s/P002-李四.md" % OBJECT_DIR)),
        )
        # 带 --person 不产主档（T013 起全案才产）。
        self.assertEqual(
            False,
            os.path.exists(
                project_path(root, "专案协同/07-抓捕筹备/05-人员研判报告.md")
            ),
        )
        object_dir = project_path(root, OBJECT_DIR)
        self.assertEqual(
            0, len([name for name in os.listdir(object_dir) if name.endswith(".docx")])
        )

    def test_render_multiple_person_ledger_order_no_main_doc(self):
        # --person 可重复：按台账顺序写选中对象页（不是参数顺序），重复编号
        # 去重只写一次；未选中对象与主档都不写（T013：带 --person 不产主档）。
        root = make_case(people=3)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        expected = [
            "%s/P001-张三.md" % OBJECT_DIR,
            "%s/P003-王五.md" % OBJECT_DIR,
        ]

        code, payload, stderr = call_render(
            root,
            [
                "--person",
                "P003",
                "--person",
                "P001",
                "--person",
                "P003",
                "--date",
                RENDER_DATE,
                "--no-word",
            ],
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        # 精确列表：台账顺序 P001 在 P003 之前，重复的 P003 只出现一次。
        self.assertEqual(expected, payload["written"])
        self.assertEqual([], payload["skipped"])
        for relative in expected:
            self.assertEqual(
                True, os.path.isfile(project_path(root, relative)), msg=relative
            )
        # 未选中的 P002 不写（布尔断言，不用空转/子串）。
        self.assertEqual(
            False,
            os.path.exists(project_path(root, "%s/P002-李四.md" % OBJECT_DIR)),
        )
        self.assertEqual(
            False,
            os.path.exists(
                project_path(root, "专案协同/07-抓捕筹备/05-人员研判报告.md")
            ),
        )

    def test_render_multiple_person_unknown_writes_nothing(self):
        # 多个 --person 中有一个台账没有：写盘前全部验完（Ruling 24），
        # 合法编号也一个都不写，退出 2。
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        before = _snapshot(root)

        code, payload, stderr = call_render(
            root,
            [
                "--person",
                "P001",
                "--person",
                "P999",
                "--date",
                RENDER_DATE,
                "--no-word",
            ],
        )

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual(
            ["PERSON_NOT_FOUND"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual(before, _snapshot(root))

    def test_render_blocked_writes_nothing(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _rewrite_arrest_row(root, "P001", "")
        before = _snapshot(root)

        code, payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(1, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual([], payload["written"])
        # 完整 code 列表：阻断恰好一条，且零写入。
        self.assertEqual(
            ["ARREST_UNIT_MISSING"],
            [item["code"] for item in payload["errors"]],
            msg="errors=%r" % (payload["errors"],),
        )
        self.assertEqual(before, _snapshot(root))

    def test_render_date_used_in_footer(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        code, payload, stderr = call_render(
            root, ["--person", "P001", "--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(
            ["专案协同/07-抓捕筹备/04-对象资料/P001-张三.md"], payload["written"]
        )
        rendered = read(root, payload["written"][0])
        non_empty = [line for line in rendered.splitlines() if line.strip()]
        # 页脚逐字：--date 原样写进「生成时间」。
        self.assertEqual(
            "生成物，勿手改 ｜ 生成时间：2026-12-08", non_empty[-1]
        )

    def test_render_all_writes_every_object_page(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
        ]

        code, payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        # 台账顺序逐项相等，不靠集合；T013 起全案在对象页之后追加主档，
        # 本用例只钉对象页这两项（主档归 test_render_full_case_four_artifacts）。
        self.assertEqual(expected, payload["written"][:2])
        for relative in expected:
            self.assertEqual(True, os.path.isfile(project_path(root, relative)))

    # --- T013：全案写主档 ---------------------------------------------------

    def test_render_full_case_four_artifacts(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
            "专案协同/07-抓捕筹备/05-人员研判报告.md",
        ]
        before = _snapshot(root)

        code, payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        # 计划缺陷已裁定为 3 份（2 对象页 + 主档），顺序逐字：对象页先、主档最后。
        self.assertEqual(expected, payload["written"])
        # 磁盘上恰好这 3 个 .md 被写（新建或内容变化），多写一个都会红。
        after = _snapshot(root)
        changed = sorted(
            relative
            for relative, data in after.items()
            if relative.endswith(".md") and before.get(relative) != data
        )
        self.assertEqual(sorted(expected), changed)

        main_lines = read(root, expected[2]).splitlines()
        self.assertEqual("# 测试案件人员研判报告", main_lines[0])
        # 主档第四段整行内嵌两份对象页正文（去 H1 与页脚后）。
        for relative, pid in zip(expected[:2], ("P001", "P002")):
            page = read(root, relative)
            self.assertEqual(
                True,
                _contains_block(main_lines, _strip_page_scaffold(page)),
                msg=pid,
            )

    def test_case_name_scoped_to_basic_info_section(self):
        # Ruling 26：案名只在 `## 基本信息` 段内找；段内案名为空不得向后扫。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        text = read(root, CASE_INFO)
        empty = text.replace("| 案件名称 | 测试案件 |", "| 案件名称 |  |", 1)
        self.assertNotEqual(text, empty)
        write_text(
            project_path(root, CASE_INFO),
            empty.rstrip("\n") + "\n\n| 案件名称 | 后置案名 |\n",
        )

        code, payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        main_text = read(root, "专案协同/07-抓捕筹备/05-人员研判报告.md")
        # 段内为空 ⇒ 空案名，主档 H1 无案名前缀（不得取到文末的「后置案名」）。
        self.assertEqual("# 人员研判报告", main_text.splitlines()[0])
        self.assertEqual(False, "后置案名" in main_text)

    def test_case_name_ignores_rows_before_basic_info(self):
        # 基本信息之前（段外）的同名行是诱饵，不得被采用。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        text = read(root, CASE_INFO)
        marker = "## 基本信息"
        self.assertEqual(1, text.count(marker))
        write_text(
            project_path(root, CASE_INFO),
            text.replace(
                marker, "| 案件名称 | 冒名案件 |\n\n" + marker, 1
            ),
        )

        code, payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        main_text = read(root, "专案协同/07-抓捕筹备/05-人员研判报告.md")
        self.assertEqual("# 测试案件人员研判报告", main_text.splitlines()[0])
        self.assertEqual(False, "冒名案件" in main_text)

    def test_case_name_section_heading_variants(self):
        # 评审 M7：分区标题变体（前置编号 / 全角空格）同样能取到案名。
        for heading in ("## 一、基本信息", "## 1. 基本信息", "##　基本信息"):
            with self.subTest(heading=heading):
                root = make_case(people=1)
                self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
                text = read(root, CASE_INFO)
                self.assertEqual(1, text.count("## 基本信息"))
                write_text(
                    project_path(root, CASE_INFO),
                    text.replace("## 基本信息", heading, 1),
                )

                code, payload, stderr = call_render(
                    root, ["--date", RENDER_DATE, "--no-word"]
                )

                self.assertEqual(0, code, msg="stderr=%s" % stderr)
                main_text = read(root, "专案协同/07-抓捕筹备/05-人员研判报告.md")
                self.assertEqual(
                    "# 测试案件人员研判报告", main_text.splitlines()[0]
                )

    def test_main_doc_only_once_footer(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        object_pages = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
        ]
        main_relative = "专案协同/07-抓捕筹备/05-人员研判报告.md"

        code, payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(3, len(payload["written"]))
        main_text = read(root, main_relative)
        # 页脚在主档只出一次，两份对象页各恰一次（内嵌正文的页脚已去掉）。
        self.assertEqual(1, main_text.count("生成物，勿手改"))
        for relative in object_pages:
            self.assertEqual(1, read(root, relative).count("生成物，勿手改"))
        # 主档内无对象页 H1（`# P001 张三 研判对象页` 类行不存在）。
        object_h1 = re.compile(r"^# P\d{3,}\s")
        self.assertEqual(
            False,
            any(object_h1.match(line) for line in main_text.splitlines()),
        )

    def test_render_unknown_person_exit2_zero_write(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        before = _snapshot(root)

        code, payload, stderr = call_render(
            root, ["--person", "P999", "--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual([], payload["written"])
        self.assertEqual("PERSON_NOT_FOUND", payload["errors"][0]["code"])
        self.assertEqual(P_LEDGER, payload["errors"][0]["file"])
        self.assertEqual(0, payload["errors"][0]["line"])
        self.assertEqual(before, _snapshot(root))

    def test_render_warnings_carry_gaps(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        # P002 无档案 ⇒ 它的 ARCHIVE_MISSING 不得混进 P001 的回执 warnings。
        os.remove(project_path(root, "%s/P002-李四.md" % ARCHIVE_DIR))

        code, payload, stderr = call_render(
            root, ["--person", "P001", "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        warnings = payload["warnings"]
        self.assertNotEqual([], warnings)
        # 只渲染 P001：未选中人员的缺口（P002 的 ARCHIVE_MISSING）不得混入。
        self.assertEqual(
            False, any(w["code"] == "ARCHIVE_MISSING" for w in warnings)
        )
        # 每条 warning 都带 code / file（不是空壳）。
        self.assertEqual([], [w for w in warnings if not w.get("code")])
        self.assertEqual([], [w for w in warnings if not w.get("file")])
        # 骨架档案的缺口确实在：FIELD_MISSING 且带 lookup。
        missing = [w for w in warnings if w["code"] == "FIELD_MISSING"]
        self.assertNotEqual([], missing)
        self.assertEqual([], [w for w in missing if not w.get("lookup")])
        # 阻断类不代表缺口，任何一条都不得混入 warnings。
        blocking = {
            "ARREST_UNIT_MISSING",
            "P_ID_DUPLICATE",
            "P_NAME_AMBIGUOUS",
            "ARCHIVE_SECTION_MISSING",
            "ARCHIVE_TABLE_INVALID",
            "ARCHIVE_ID_MISMATCH",
        }
        self.assertEqual(True, all(w["code"] not in blocking for w in warnings))

    def test_render_path_outside_root_exit2_zero_write(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        _set_person_cells(root, "P001", **{"姓名": "../../../../../../../../hack"})
        before = _snapshot(root)

        code, payload, stderr = call_render(
            root, ["--person", "P001", "--date", RENDER_DATE, "--no-word"]
        )

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual([], payload["written"])
        self.assertEqual("PATH_OUTSIDE_ROOT", payload["errors"][0]["code"])
        self.assertEqual(0, payload["errors"][0]["line"])
        # 零写入：目录（含目录项）与全部文件字节前后相等。
        self.assertEqual(before, _snapshot(root))

    def test_render_partial_write_reports_written(self):
        # 契约 §2 行为 5：中途失败时已写文件保留，回执列出 written。
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        original = person_report.fsops.atomic_write
        calls = []

        def flaky(path, text):
            calls.append(path)
            if len(calls) == 2:
                raise IOError("boom")
            return original(path, text)

        person_report.fsops.atomic_write = flaky
        try:
            code, payload, stderr = call_render(
                root, ["--date", RENDER_DATE, "--no-word"]
            )
        finally:
            person_report.fsops.atomic_write = original

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual("WRITE_FAILED", payload["errors"][0]["code"])
        self.assertEqual(0, payload["errors"][0]["line"])
        expected = "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md"
        # 精确列表：第 1 个已落盘并如实回执，第 2 个不出现。
        self.assertEqual([expected], payload["written"])
        self.assertEqual(True, os.path.isfile(project_path(root, expected)))

    # --- T015：Markdown 写完后接 Word ---------------------------------------

    def test_render_writes_docx_same_name(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_helper, format_helper = self._word_helpers()
        md_expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
            "专案协同/07-抓捕筹备/05-人员研判报告.md",
        ]
        docx_expected = [os.path.splitext(relative)[0] + ".docx" for relative in md_expected]
        argv_path = os.path.join(os.path.dirname(md_helper), "argv.jsonl")
        os.environ["FAKE_ARGV_PATH"] = argv_path

        code, payload, stderr = call_render(
            root,
            ["--date", RENDER_DATE] + self._word_args(md_helper, format_helper),
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        # 全局顺序：先全部 .md，再按 .md 同序各出同目录同名 .docx。
        self.assertEqual(md_expected + docx_expected, payload["written"])
        for relative in md_expected + docx_expected:
            self.assertEqual(
                True, os.path.isfile(project_path(root, relative)), msg=relative
            )
        # Ruling 2：title 取该 md 首行去掉 `# ` 前缀，逐份各调一次 formatter。
        titles = []
        with io.open(argv_path, "r", encoding="utf-8") as handle:
            for line in handle:
                if line.strip():
                    titles.append(json.loads(line)["title"])
        self.assertEqual(
            ["P001 张三 研判对象页", "P002 李四 研判对象页", "测试案件人员研判报告"],
            titles,
        )

    def test_render_person_writes_docx_same_name(self):
        # Ruling 7：带 --person 的对象页同样出 .docx。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_helper, format_helper = self._word_helpers()
        relative = "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md"

        code, payload, stderr = call_render(
            root,
            ["--person", "P001", "--date", RENDER_DATE]
            + self._word_args(md_helper, format_helper),
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual([relative, os.path.splitext(relative)[0] + ".docx"], payload["written"])
        self.assertEqual(1, len(_docx_files(root)))

    def test_render_no_word_skips_docx(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_helper, format_helper = self._word_helpers()
        expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
            "专案协同/07-抓捕筹备/05-人员研判报告.md",
        ]

        code, payload, stderr = call_render(
            root,
            ["--date", RENDER_DATE, "--no-word"]
            + self._word_args(md_helper, format_helper),
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        self.assertEqual(expected, payload["written"])
        self.assertEqual([], _docx_files(root))

    def test_render_word_helper_missing_exit2(self):
        # setUp 已清空 helper 环境变量；worktree 默认路径下无真 helper。
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
            "专案协同/07-抓捕筹备/05-人员研判报告.md",
        ]

        code, payload, stderr = call_render(root, ["--date", RENDER_DATE])

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        # 已写 .md 全部保留并如实回执；目标 .docx 一份都不产。
        self.assertEqual(md_expected, payload["written"])
        self.assertEqual(1, len(payload["errors"]))
        error = payload["errors"][0]
        self.assertEqual("WORD_HELPER_MISSING", error["code"])
        self.assertEqual("", error["file"])
        self.assertEqual(0, error["line"])
        # #006-22：不用「非空」敷衍——message 必须同时点名两个缺失 helper。
        self.assertEqual(
            True,
            "md_to_word.py" in error["message"]
            and "docx_formatter.py" in error["message"],
            msg=error["message"],
        )
        for relative in md_expected:
            self.assertEqual(True, os.path.isfile(project_path(root, relative)))
        self.assertEqual([], _docx_files(root))

    def test_render_second_docx_failure_keeps_first(self):
        # Ruling 30 行为 5：第 1 份真实落盘、第 2 份失败 ⇒ 已完成的 docx 保留在
        # written 且仍在磁盘，errors 恰一条并定位到失败的 docx。
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_helper, format_helper = self._word_helpers()
        from scripts.lib import word_export

        original = word_export.export_docx
        calls = []

        def flaky(*args, **kwargs):
            calls.append(args[0])
            if len(calls) == 2:
                raise word_export.WordExportError(
                    "docx_formatter", message="第二份失败"
                )
            return original(*args, **kwargs)

        word_export.export_docx = flaky
        try:
            code, payload, stderr = call_render(
                root,
                ["--date", RENDER_DATE] + self._word_args(md_helper, format_helper),
            )
        finally:
            word_export.export_docx = original

        md_expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/04-对象资料/P002-李四.md",
            "专案协同/07-抓捕筹备/05-人员研判报告.md",
        ]
        first_docx = "专案协同/07-抓捕筹备/04-对象资料/P001-张三.docx"
        second_docx = "专案协同/07-抓捕筹备/04-对象资料/P002-李四.docx"

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        # 全局顺序：3 份 md 全部在先，第 1 份 docx 追加在后，第 2 份不出现。
        self.assertEqual(md_expected + [first_docx], payload["written"])
        self.assertEqual(1, len(payload["errors"]))
        error = payload["errors"][0]
        self.assertEqual("WORD_EXPORT_FAILED", error["code"])
        self.assertEqual(second_docx, error["file"])
        self.assertEqual(
            [project_path(root, first_docx)], sorted(_docx_files(root))
        )

    def test_render_word_export_failure_exit2(self):
        # 行为 5：helper 非零退出 ⇒ WORD_EXPORT_FAILED，file 指向该份 docx。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_helper, format_helper = self._word_helpers()
        failing_helper = os.path.join(os.path.dirname(md_helper), "fail_md_to_word.py")
        with io.open(failing_helper, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(FAKE_FAILING_MD_TO_WORD_SCRIPT)
        md_expected = [
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.md",
            "专案协同/07-抓捕筹备/05-人员研判报告.md",
        ]

        code, payload, stderr = call_render(
            root,
            ["--date", RENDER_DATE]
            + self._word_args(failing_helper, format_helper),
        )

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(md_expected, payload["written"])
        self.assertEqual(1, len(payload["errors"]))
        error = payload["errors"][0]
        self.assertEqual("WORD_EXPORT_FAILED", error["code"])
        self.assertEqual(
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.docx", error["file"]
        )
        self.assertIn("中文错误：编码失败", error["message"])
        self.assertEqual([], _docx_files(root))

    def test_render_unexpected_word_exception_is_write_failed(self):
        # 行为 6：非 WordExportError 的异常（如 OSError）按 WRITE_FAILED 处理。
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        from scripts.lib import word_export

        original = word_export.export_docx

        def boom(*_args, **_kwargs):
            raise OSError("磁盘满了")

        word_export.export_docx = boom
        try:
            code, payload, stderr = call_render(root, ["--date", RENDER_DATE])
        finally:
            word_export.export_docx = original

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertEqual(1, len(payload["errors"]))
        error = payload["errors"][0]
        self.assertEqual("WRITE_FAILED", error["code"])
        self.assertEqual(
            "专案协同/07-抓捕筹备/04-对象资料/P001-张三.docx", error["file"]
        )
        self.assertIn("磁盘满了", error["message"])

    def test_render_font_fallback_warning(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        md_helper, format_helper = self._word_helpers()
        os.environ["FAKE_RESOLVED_FONTS"] = json.dumps(
            {"仿宋_GB2312": {"used": "SimSun", "installed": False}},
            ensure_ascii=False,
        )

        code, payload, stderr = call_render(
            root,
            ["--date", RENDER_DATE] + self._word_args(md_helper, format_helper),
        )

        # 字体回退不中断：退出码仍 0，回执 warnings 带 FONT_FALLBACK。
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        fallback = [w for w in payload["warnings"] if w["code"] == "FONT_FALLBACK"]
        self.assertNotEqual([], fallback)
        for item in fallback:
            # 告警必须带出假报告里的实际回退字体（used），不能只有空壳 message。
            self.assertEqual(True, "SimSun" in item["message"], msg=item["message"])
        docx_written = [path for path in payload["written"] if path.endswith(".docx")]
        self.assertNotEqual([], docx_written)
        # 每条回退告警对应一份已落盘的 docx。
        self.assertEqual(len(fallback), len(docx_written))
        for relative in docx_written:
            self.assertEqual(
                True, os.path.isfile(project_path(root, relative)), msg=relative
            )


class EmitTextModeTest(unittest.TestCase):
    """T011 fix：文本模式按命令分派后，内部异常载荷不得因缺键崩溃。"""

    def test_emit_check_internal_error_text_mode(self):
        payload = person_report._error_payload("INTERNAL_ERROR", "boom")
        err = io.StringIO()
        with redirect_stderr(err):
            person_report.emit(payload, False, command="check")

        text = err.getvalue()
        # 非空断言 + 两条精确子串：既证明没抛 KeyError，也证明错误真的落了盘。
        self.assertNotEqual("", text)
        self.assertEqual(True, "[INTERNAL_ERROR]" in text)
        self.assertEqual(True, "boom" in text)


# --- T016：幂等与零写入验收 --------------------------------------------------

# 远离当前时钟：若实现忽略 --date 改回「用今天」，固定日期断言必红（2099 不会被
# 今天的日期巧合满足）；下面再叠一条「不得出现今日日期」的双保险。
ORDER_DATE = "2099-12-31"
LEDGER_ORDER = ("P003", "P001", "P002")
MAIN_DOC = "专案协同/07-抓捕筹备/05-人员研判报告.md"


def _reorder_people_rows(root, order):
    """按 ``order`` 重排台账数据行（行文本原样，只换次序），返回实际 pid 序列。

    表体按 10 列表头定位；``order`` 必须与现有数据行 pid 集合一致，否则直接报错，
    避免用例在「少一行 / 多一行」的坏夹具上绿。
    """
    lines = read(root, P_LEDGER).splitlines()
    header_index = None
    for index, line in enumerate(lines):
        cells = tables.split_cells(line)
        if cells is not None and tuple(cells) == HEADER_10:
            header_index = index
            break
    if header_index is None:
        raise AssertionError("台账里找不到 10 列表头：%s" % P_LEDGER)

    start = header_index + 2
    stop = start
    rows = []
    while stop < len(lines):
        cells = tables.split_cells(lines[stop])
        if cells is None:
            break
        rows.append(lines[stop])
        stop += 1

    by_pid = {}
    for line in rows:
        pid = tables.split_cells(line)[0].strip()
        if pid in by_pid:
            raise AssertionError("台账里 P 编号重复：%s" % pid)
        by_pid[pid] = line
    if sorted(by_pid) != sorted(order):
        raise AssertionError(
            "重排顺序与台账行集合不一致：%r vs %r" % (order, sorted(by_pid))
        )

    reordered = [by_pid[pid] for pid in order]
    lines[start:stop] = reordered
    write_text(project_path(root, P_LEDGER), "\n".join(lines) + "\n")
    return [tables.split_cells(line)[0].strip() for line in reordered]


class IdempotencyTest(unittest.TestCase):
    """T016：全案 render 可重入、顺序取台账、check 零写入。

    覆盖边界：两条用例在同一进程、同一哈希种子下跑两次，只钉「同进程内可重入」；
    跨进程 / 不同 PYTHONHASHSEED 的集合 / 字典序漂移不在本用例射程。
    """

    def setUp(self):
        # 与 RenderCommandTest 同一隔离：本类只走 --no-word（在读取 Word 环境变量
        # 之前短路），仍清掉 helper 相关环境变量，避免本机真路径经默认值混入回执。
        self._saved_env = {key: os.environ.get(key) for key in WORD_ENV_KEYS}
        for key in WORD_ENV_KEYS:
            os.environ.pop(key, None)
        self.addCleanup(self._restore_env)

    def _restore_env(self):
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_render_twice_bytes_identical(self):
        root = make_case(people=3)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        # 台账序 ≠ pid 字典序：P003 在前，字典序排序会把 P001 顶到最前。
        self.assertEqual(
            list(LEDGER_ORDER), _reorder_people_rows(root, LEDGER_ORDER)
        )
        expected = [
            OBJECT_DIR + "/P003-王五.md",
            OBJECT_DIR + "/P001-张三.md",
            OBJECT_DIR + "/P002-李四.md",
            MAIN_DOC,
        ]
        args = ["--date", ORDER_DATE, "--no-word"]

        code, first, stderr = call_render(root, args)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        # written 逐字、逐项等于台账序（对象页随台账行序，主档最后）。
        self.assertEqual(expected, first["written"])
        first_bytes = {
            relative: _read_bytes(project_path(root, relative))
            for relative in expected
        }
        # 固定 --date 必须原样进页脚 / 头行，防止实现改回「用今天」；再用现算的
        # 今日日期反向断言一次，2099 与今天同时命中才算「双保险」失效。
        today = datetime.date.today().isoformat()
        for relative in expected:
            content = read(root, relative)
            self.assertEqual(
                True,
                "生成时间：%s" % ORDER_DATE in content,
                msg=relative,
            )
            self.assertNotIn("生成时间：%s" % today, content, msg=relative)

        code, second, stderr = call_render(root, args)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertEqual(first["written"], second["written"])
        self.assertEqual(expected, second["written"])
        # 逐文件字节相等：第二次渲染不得产生任何漂移（含换行 / 空格差异）。
        for relative in expected:
            self.assertEqual(
                first_bytes[relative],
                _read_bytes(project_path(root, relative)),
                msg=relative,
            )

    def test_check_writes_nothing(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        before = _snapshot(root)

        code, payload, stderr = call_check(root)

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
        # 零写入：目录项与全部文件字节前后相等（含内容被改一个字节也会红）。
        self.assertEqual(before, _snapshot(root))


# --- 终审修复：render 产物 ↔ validate_case 兼容 + finalize / --date 校验 ----

def _validate_run(root):
    """直接调 ``validate_case.run``（与 CLI 同一条路，不经过 JSON 解析）。"""
    return validate_case.run(SimpleNamespace(root=root))


E_LEDGER = "证据/证据索引.md"
M_LEDGER = "材料/00-材料登记表.md"
E_ROW = (
    "| E001 | 书证 | 银行流水 | M001 | 张三 | 2026-08-01 | 银行 | 调取→封存 |"
    " 资金汇集 | 犯罪数额 | 无 |  | 档案室 | sha256:abc |  | 已确认 | 张三 | 2026-08-02 |"
)
M_ROW = (
    "| M001 | 测试材料.txt | 材料/测试材料.txt | 书证 | 2026-08-01 | E001 | 已归档 |  |"
)


def _insert_table_row(root, relative, row):
    """在模板空表的表头分隔行后插入一行（模板表体为空，直接接在 --- 行下）。"""
    text = read(root, relative)
    for line in text.splitlines():
        cells = tables.split_cells(line)
        if cells and all(cell and set(cell) <= {"-", ":"} for cell in cells):
            write_text(
                project_path(root, relative),
                text.replace(line, line + "\n" + row, 1),
            )
            return
    raise AssertionError("%s 缺少表头分隔行" % relative)


def _register_evidence_chain(root):
    """把 E001（来自 M001）真实登记进索引，并给两份档案各插一条依据 E001 的建议。

    骨架模板的 AI 建议区是空的，正文也没有真实编号引用；不补这一步，validate
    的引用校验就是空转（零引用假绿）。
    """
    write_text(project_path(root, "材料/测试材料.txt"), "测试材料\n")
    _insert_table_row(root, M_LEDGER, M_ROW)
    _insert_table_row(root, E_LEDGER, E_ROW)
    block = _ai_block(
        basis="E001（银行流水）", reasoning="① 资金汇入同一账户（E001）"
    )
    marker = "## AI 建议区\n\n## 溯源与置信度"
    for index in (1, 2):
        relative = "%s/P%03d-%s.md" % (ARCHIVE_DIR, index, _name_for(index))
        text = read(root, relative)
        if text.count(marker) != 1:
            raise AssertionError("%s 缺唯一的 AI 建议区空位" % relative)
        write_text(
            project_path(root, relative),
            text.replace(marker, "## AI 建议区\n\n" + block + "\n\n## 溯源与置信度", 1),
        )


class RenderValidateIntegrationTest(unittest.TestCase):
    """I1：render 产物必须能原样交给 validate_case（FR-007 / FR-011 / FR-026）。

    修复前两条用例分别被 C1（档案与对象页同名被判 DUP_ID）与 C2（同名 .docx
    被 04-对象资料 的 .md 专属正则判 NAME_ILLEGAL）打红——见终审报告。
    """

    def test_render_output_passes_validate_case(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        # 先建真实引用链（E001 在索引 + 档案依据 E001），否则引用校验空转。
        _register_evidence_chain(root)

        code, _payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )
        self.assertEqual(0, code, msg="stderr=%s" % stderr)

        code, payload = _validate_run(root)

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual([], payload["errors"])

        # 反向：抽掉 E001 台账行后，档案 / 对象页 / 主档里的 E001 引用必须被
        # validate 抓住——证明上一步不是「零引用骨架」的空转绿灯。
        evidence = read(root, E_LEDGER)
        without = "\n".join(
            line for line in evidence.splitlines() if line != E_ROW
        ) + "\n"
        self.assertNotEqual(evidence, without)
        write_text(project_path(root, E_LEDGER), without)

        code, payload = _validate_run(root)

        self.assertEqual(2, code, msg=payload["errors"])
        self.assertEqual(
            {"REF_MISSING"}, {item["code"] for item in payload["errors"]}
        )
        self.assertIn(
            "E001 不在对应台账",
            [item["message"] for item in payload["errors"]],
        )

    def test_render_docx_same_name_passes_validate_case(self):
        root = make_case(people=2)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        code, _payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        # FR-026：Word 与源 Markdown 同名同目录；这里放空文件即可（命名规则不读内容）。
        for index in (1, 2):
            relative = "%s/P%03d-%s.docx" % (OBJECT_DIR, index, _name_for(index))
            write_text(project_path(root, relative), "")

        code, payload = _validate_run(root)

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual([], payload["errors"])

    def test_four_digit_pid_render_passes_validate_case(self):
        # data-model §2.1：P 编号 `P\d{3,}`；render 写 P1000 后 validate 不得拒绝。
        root = make_case(people=0)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        append_row(
            root,
            P_LEDGER,
            p_row(
                pid="P1000",
                name="甲",
                role="主犯",
                object_page="02-人员档案/P1000-甲.md",
            ),
        )
        write_text(
            project_path(root, "%s/P1000-甲.md" % ARCHIVE_DIR),
            _archive_text("P1000", "甲", "主犯"),
        )
        insert_before(
            root,
            ARREST_LEDGER,
            ARREST_BLOCK_END,
            arrest_row(seq="1", pid="P1000", name="甲"),
        )

        code, _payload, stderr = call_render(
            root, ["--date", RENDER_DATE, "--no-word"]
        )
        self.assertEqual(0, code, msg="stderr=%s" % stderr)

        code, payload = _validate_run(root)

        self.assertEqual(0, code, msg=payload["errors"])
        self.assertEqual([], payload["errors"])


def call_finalize(root, extra=None, as_json=True):
    argv = ["finalize", "--root", root]
    if as_json:
        argv.append("--json")
    if extra:
        argv.extend(extra)
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = person_report.main(argv)
    payload = json.loads(out.getvalue()) if as_json else None
    return code, payload, err.getvalue()


class FinalizeSubcommandTest(unittest.TestCase):
    """M1：契约 §4——本期只保留子命令位，返回 NOT_IMPLEMENTED（退出码 2）。"""

    def test_finalize_returns_not_implemented_exit2(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        before = _snapshot(root)

        code, payload, stderr = call_finalize(root)

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual(
            ["NOT_IMPLEMENTED"], [item["code"] for item in payload["errors"]]
        )
        # 零写入：占位实现不得碰盘。
        self.assertEqual(before, _snapshot(root))

    def test_finalize_text_mode_reports_code(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        code, _payload, stderr = call_finalize(root, as_json=False)

        self.assertEqual(2, code)
        self.assertIn("NOT_IMPLEMENTED", stderr)


class DateValidationTest(unittest.TestCase):
    """M2：``--date`` 必须是真实 ``YYYY-MM-DD``；非法值退出 2、零写入。"""

    def _assert_date_invalid(self, bad):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)
        before = _snapshot(root)

        code, payload, stderr = call_render(root, ["--date", bad, "--no-word"])

        self.assertEqual(2, code, msg="stderr=%s" % stderr)
        self.assertIs(False, payload["ok"])
        self.assertEqual(
            ["DATE_INVALID"], [item["code"] for item in payload["errors"]]
        )
        self.assertEqual(before, _snapshot(root), msg=bad)

    def test_slash_separated_date_is_invalid(self):
        self._assert_date_invalid("2026/12/01")

    def test_nonexistent_calendar_date_is_invalid(self):
        self._assert_date_invalid("2026-02-30")

    def test_iso_date_is_accepted(self):
        root = make_case(people=1)
        self.addCleanup(shutil.rmtree, os.path.dirname(root), True)

        code, payload, stderr = call_render(
            root, ["--date", "2026-12-08", "--no-word"]
        )

        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertIs(True, payload["ok"])
