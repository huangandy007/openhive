"""FR-046 追溯护栏：全部测试源码里 FR-001～FR-046 每条至少出现一次。

T001 落地时**故意为红**：真实覆盖全部 FR 的用例只会随各实现任务逐步出现。
不要在实现任务里为了转绿而补假用例——转绿只能由真实覆盖该 FR 的用例完成。

扫描对象是 ``scripts/tests/*.py``（排除本文件自身，避免自我满足）。
"""

import os
import re
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
SELF_PATH = os.path.abspath(__file__)
FR_PATTERN = re.compile(r"\bFR-(\d{3})\b")
EXPECTED = {"FR-%03d" % number for number in range(1, 47)}


def _test_source_files():
    for name in sorted(os.listdir(TESTS_DIR)):
        if not name.endswith(".py"):
            continue
        path = os.path.join(TESTS_DIR, name)
        if os.path.abspath(path) == SELF_PATH:
            continue
        yield path


def missing_fr_references():
    """返回 ``FR-001～FR-046`` 中尚未被任何测试源码引用的编号（已排序）。"""
    found = set()
    for path in _test_source_files():
        with open(path, "r", encoding="utf-8") as handle:
            for match in FR_PATTERN.findall(handle.read()):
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
