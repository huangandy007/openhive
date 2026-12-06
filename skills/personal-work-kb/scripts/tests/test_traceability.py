"""FR-046 追溯护栏：每条 FR-001～FR-046 至少有一个**用例方法名**含该编号。

T001 落地时**故意为红**：真实覆盖全部 FR 的用例只会随各实现任务逐步出现。
不要在实现任务里为了转绿而补假用例——转绿只能由真实覆盖该 FR 的用例完成。

判据是方法名（``def test_...``），不是注释/正文里顺带提到编号：后者会让
「同一文件里写过 FR-XXX」冒充覆盖（LEARNINGS #005-18 / #006-22）。
扫描对象是 ``scripts/tests/*.py``（排除本文件自身，避免自我满足）。
"""

import ast
import os
import re
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
SELF_PATH = os.path.abspath(__file__)
NAME_FR_PATTERN = re.compile(r"(?i)fr[_-]?(\d{3})(?!\d)")
EXPECTED = {"FR-%03d" % number for number in range(1, 47)}


def _test_source_files():
    for name in sorted(os.listdir(TESTS_DIR)):
        if not name.endswith(".py"):
            continue
        path = os.path.join(TESTS_DIR, name)
        if os.path.abspath(path) == SELF_PATH:
            continue
        yield path


def _test_method_names(path):
    """返回文件里所有 ``test`` 开头的方法名（只认定义名，不认注释）。"""
    with open(path, "rb") as handle:
        tree = ast.parse(handle.read(), filename=path)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.startswith("test"):
                yield node.name


def missing_fr_references():
    """返回 ``FR-001～FR-046`` 中尚无任何用例方法名携带的编号（已排序）。"""
    found = set()
    for path in _test_source_files():
        for name in _test_method_names(path):
            for match in NAME_FR_PATTERN.findall(name):
                found.add("FR-" + match)
    return sorted(EXPECTED - found)


class TraceabilityTest(unittest.TestCase):
    def test_every_functional_requirement_has_a_test_reference(self):
        """FR-046: 每条功能需求 MUST 至少有一条以 FR-XXX 编号命名的自动化用例。"""
        missing = missing_fr_references()
        self.assertEqual(
            [],
            missing,
            "46 条中缺 %d 条：%s" % (len(missing), " ".join(missing)),
        )


if __name__ == "__main__":
    unittest.main()
