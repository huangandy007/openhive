"""共用口径源头与两份薄副本逐字同步测试（feat 026，FR-002）。

唯一源头：``docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json``；
两份薄副本：``skills/case-staff/scripts/lib/conflict_definition.json`` 与
``skills/personal-work-kb/scripts/lib/conflict_definition.json``。
逐份按字节比较，任一份或源头改动即红；测试只读文件，不放水为 skip。
"""

from pathlib import Path
import ast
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


    def test_fr001_conflict_scripts_only_in_two_existing_skills(self):
        skills_root = REPO_ROOT / "skills"
        scripts = sorted(
            str(path.relative_to(REPO_ROOT)).replace("\\", "/")
            for path in skills_root.rglob("conflicts.py")
        )
        self.assertEqual(
            scripts,
            [
                "skills/case-staff/scripts/conflicts.py",
                "skills/personal-work-kb/scripts/conflicts.py",
            ],
        )
        third_skill_dirs = [
            path.name
            for path in skills_root.iterdir()
            if path.is_dir() and "conflict" in path.name.lower()
        ]
        self.assertEqual(third_skill_dirs, [])
        self.assertTrue((skills_root / "case-staff" / "SKILL.md").is_file())
        self.assertTrue((skills_root / "personal-work-kb" / "SKILL.md").is_file())

    def test_fr003_each_skill_parses_own_inputs_without_cross_skill_imports(self):
        cases = (
            ("case-staff", "personal-work-kb", ("personal_work_kb", "personal-work-kb")),
            ("personal-work-kb", "case-staff", ("case_staff", "case-staff")),
        )
        for own, sibling, forbidden in cases:
            with self.subTest(skill=own):
                path = REPO_ROOT / "skills" / own / "scripts" / "conflicts.py"
                tree = ast.parse(path.read_text(encoding="utf-8"))
                imported = []
                for node in ast.walk(tree):
                    if isinstance(node, ast.Import):
                        imported.extend(alias.name for alias in node.names)
                    elif isinstance(node, ast.ImportFrom) and node.module:
                        imported.append(node.module)
                for name in imported:
                    self.assertNotIn(sibling, name)
                    for token in forbidden:
                        self.assertNotIn(token, name)
        local_parser_modules = sorted(
            str(path.relative_to(REPO_ROOT)).replace("\\", "/")
            for path in (REPO_ROOT / "skills").rglob("*conflict_parser*")
        )
        self.assertEqual(local_parser_modules, [])


if __name__ == "__main__":
    unittest.main()
