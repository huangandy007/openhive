"""FR-046 追溯护栏：每条 FR-001～FR-046 至少有一个**用例方法名**含该编号。

T001 落地时**故意为红**：真实覆盖全部 FR 的用例只会随各实现任务逐步出现。
不要在实现任务里为了转绿而补假用例——转绿只能由真实覆盖该 FR 的用例完成。

判据是方法名（``def test_...``），不是注释/正文里顺带提到编号：后者会让
「同一文件里写过 FR-XXX」冒充覆盖（LEARNINGS #005-18 / #006-22）。
扫描对象是 ``scripts/tests/*.py``（排除本文件自身，避免自我满足）。

``UNVERIFIABLE`` 是**显式缺口，不是覆盖**：FR-042 的发布/启用/执行探针链路
需要真栈，RELEASE P1–P10 未跑，因此不应用任何改名后的包装用例冒充覆盖。
"""

import ast
import os
import re
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
SELF_PATH = os.path.abspath(__file__)
NAME_FR_PATTERN = re.compile(r"(?i)fr[_-]?(\d{3})(?!\d)")
EXPECTED = {"FR-%03d" % number for number in range(1, 47)}
UNVERIFIABLE = {
    "FR-042": "发布/启用/执行探针链路需真栈，RELEASE P1–P10 未跑",
}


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
    return sorted(EXPECTED - found - set(UNVERIFIABLE))


ASSERT_CALL_PREFIXES = ("assert", "_assert", "fail")


def _has_assertion(node):
    """方法体内至少有一处 ``assert`` 语句或 assert/_assert/fail 前缀调用。"""
    for child in ast.walk(node):
        if isinstance(child, ast.Assert):
            return True
        if isinstance(child, ast.Call):
            func = child.func
            if isinstance(func, ast.Name):
                name = func.id
            elif isinstance(func, ast.Attribute):
                name = func.attr
            else:
                name = ""
            if name.startswith(ASSERT_CALL_PREFIXES):
                return True
    return False


def _test_methods_without_assertions():
    offenders = []
    for path in _test_source_files():
        with open(path, "rb") as handle:
            tree = ast.parse(handle.read(), filename=path)
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if not node.name.startswith("test"):
                continue
            if not _has_assertion(node):
                offenders.append(
                    "%s:%d %s"
                    % (os.path.basename(path), node.lineno, node.name)
                )
    return offenders


class TraceabilityTest(unittest.TestCase):
    def test_every_functional_requirement_has_a_test_reference(self):
        """FR-046: 每条功能需求 MUST 至少有一条以 FR-XXX 编号命名的自动化用例。"""
        missing = missing_fr_references()
        self.assertEqual(
            [],
            missing,
            "46 条中缺 %d 条：%s" % (len(missing), " ".join(missing)),
        )

    def test_unverifiable_set_is_exactly_fr_042(self):
        """UNVERIFIABLE 是显式缺口：只允许 FR-042，且理由非空。"""
        self.assertEqual({"FR-042"}, set(UNVERIFIABLE))
        for requirement, reason in UNVERIFIABLE.items():
            with self.subTest(requirement=requirement):
                self.assertTrue(reason.strip(), "UNVERIFIABLE 理由不得为空")


class TestMethodStructureTest(unittest.TestCase):
    def test_every_test_method_has_a_direct_or_delegated_assertion(self):
        """每个 ``test*`` 方法体内必须有 assert 或 assert/_assert/fail 前缀调用。

        局限（结构启发式）：``if False:`` 内的断言与空 ``_assert_*`` 委托可绕过；
        真实覆盖由变异验证保证，本护栏只防完全空转。
        """
        offenders = _test_methods_without_assertions()
        self.assertEqual(
            [],
            offenders,
            "以下用例没有任何断言（直接或委托）：\n" + "\n".join(offenders),
        )


if __name__ == "__main__":
    unittest.main()
