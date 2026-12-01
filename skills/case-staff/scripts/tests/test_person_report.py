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
"""

import io
import json
import os
import re
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from scripts import person_report
from scripts.lib import tables
from scripts.lib.constants import ARCHIVE_DIR
from scripts.tests.validate_fixtures import (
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
