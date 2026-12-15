"""共用口径源头与两份薄副本逐字同步测试（feat 026，FR-002）。

唯一源头：``docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json``；
两份薄副本：``skills/case-staff/scripts/lib/conflict_definition.json`` 与
``skills/personal-work-kb/scripts/lib/conflict_definition.json``。
逐份按字节比较，任一份或源头改动即红；测试只读文件，不放水为 skip。
"""

from pathlib import Path
import unittest


REPO_ROOT = Path(__file__).resolve().parents[4]
SOURCE = REPO_ROOT / "docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json"
COPIES = (
    ("case-staff", REPO_ROOT / "skills/case-staff/scripts/lib/conflict_definition.json"),
    ("personal-work-kb", REPO_ROOT / "skills/personal-work-kb/scripts/lib/conflict_definition.json"),
)


class ConflictDefinitionSyncTest(unittest.TestCase):
    def _read_bytes(self, path: Path) -> bytes:
        self.assertTrue(path.is_file(), f"缺少文件：{path}")
        self.assertGreater(path.stat().st_size, 0, f"文件为空：{path}")
        return path.read_bytes()

    def test_source_exists(self):
        self._read_bytes(SOURCE)

    def test_each_copy_is_byte_identical_to_source(self):
        source = self._read_bytes(SOURCE)
        for name, copy in COPIES:
            with self.subTest(skill=name):
                self.assertEqual(
                    self._read_bytes(copy),
                    source,
                    f"{name} 副本与源头逐字不一致：{copy}",
                )


if __name__ == "__main__":
    unittest.main()
