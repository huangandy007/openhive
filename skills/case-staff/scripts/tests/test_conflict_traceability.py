"""026 冲突提示 FR→测试 可机核追溯（spec TDD-001）。

只扫 **026 新增的 9 份测试文件**，避免把旧 feature 的同号 ``FR-XXX``
（例如 025 的 FR-012 / 010）误算成 026 覆盖。判据是测试定义名：
Python 的 ``def test_...frNNN...``（Python 标识符不能含 ``-``）与
TS/TSX 的 ``test("FR-NNN...")`` / ``it`` / ``describe``。

若某条 FR 没有 026 自有测试定义名携带其编号，本文件变红；禁止把它改成
skip 或对缺失项放行。
"""

import ast
from pathlib import Path
import re
import unittest


REPO_ROOT = Path(__file__).resolve().parents[4]

OWNED_TEST_FILES = (
    "skills/case-staff/scripts/tests/test_conflict_definition_sync.py",
    "skills/case-staff/scripts/tests/test_conflicts.py",
    "skills/personal-work-kb/scripts/tests/test_conflicts.py",
    "packages/app/src/center/case-views/conflicts.test.tsx",
    "packages/app/src/pages/layout-new.test.tsx",
    "packages/app/src/pages/layout-new-wiring.test.tsx",
    "packages/app/src/project/conflict-entry.test.tsx",
    "packages/app/src/project/conflict-file.test.ts",
    "packages/app/src/project/conflict-surface.test.ts",
)

FR_IN_NAME = re.compile(r"(?i)(?<![a-z0-9])fr[-_]?(\d{3})(?!\d)")
PY_TEST_DEF = re.compile(r"^\s*(?:async\s+)?def\s+(test\w*)\s*\(", re.MULTILINE)
TS_TEST_DEF = re.compile(
    r"""^\s*(?:test|it|describe)\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`)""",
    re.MULTILINE,
)


def owned_fr_numbers():
    found = {}
    definitions = 0
    for relative in OWNED_TEST_FILES:
        path = REPO_ROOT / relative
        if not path.is_file():
            raise AssertionError("缺少 026 测试文件：%s" % relative)
        text = path.read_text(encoding="utf-8")
        if path.suffix == ".py":
            tree = ast.parse(text, filename=str(path))
            names = [
                node.name
                for node in ast.walk(tree)
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                and node.name.startswith("test")
            ]
        else:
            names = [
                next(group for group in match.groups() if group is not None)
                for match in TS_TEST_DEF.finditer(text)
            ]
        for name in names:
            definitions += 1
            for match in FR_IN_NAME.findall(name):
                found.setdefault(int(match), []).append("%s :: %s" % (relative, name))
    return found, definitions


class ConflictTraceabilityTest(unittest.TestCase):
    def test_every_026_fr_has_direct_test_in_owned_files(self):
        found, definitions = owned_fr_numbers()
        self.assertGreater(definitions, 100, "测试定义扫描数为 0 会空转（#005-47）")
        missing = [number for number in range(1, 52) if number not in found]
        self.assertEqual(
            missing,
            [],
            "以下 FR 在 026 自有测试定义名中无直接覆盖：%s"
            % ", ".join("FR-%03d" % number for number in missing),
        )

    def test_positive_self_check_scans_known_026_tests(self):
        found, definitions = owned_fr_numbers()
        self.assertGreater(definitions, 100)
        self.assertIn("FR-051", {("FR-%03d" % number) for number in found})
        self.assertIn("FR-013", {("FR-%03d" % number) for number in found})


if __name__ == "__main__":
    unittest.main()
