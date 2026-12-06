"""模板与面向用户说明的内容契约（T006，FR-036、FR-037）。

断言对象是 ``assets/`` 下逐字节复制到项目根的模板：

- ``AGENTS.template.md``：首行标记、``# 个人业务知识库 · AI 工作合同``、
  十个二级标题逐字按序、每节硬约束关键词、相对技能目录的调用写法；
- ``使用说明.template.md``：十节逐字按序、零术语（contracts §3.2）、
  每节简短且给出「对 AI 说什么」；
- ``工作区-模板/`` 三份：首行 ``# 标题``、次行 ``日期：____``、3–6 个二级标题、零术语；
- 页面模板：通用 6 键 + 各 kind 专属键、必需二级标题按序、frontmatter 子集可解析；
- ``ledger.template.tsv``：与 ``constants.LEDGER_COLUMNS`` 逐字节一致；
- ``index.template.md``：与空台账渲染结果逐字一致（全零 + 空生成时间）；
- ``log.template.md``：仅追加式表头；
- ``schema.template.md``：合法 JSON 块（``kb_schema_version=1``）与别名表。

只依赖 Python 标准库。
"""

import json
import os
import re
import unittest

from scripts.lib import constants, index

ASSETS_DIR = os.path.join(
    os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ),
    "assets",
)
WORKSPACE_TEMPLATES_DIR = os.path.join(ASSETS_DIR, "工作区-模板")

AGENTS_MARKER = "<!-- personal-work-kb:agents:v1 -->"
AGENTS_TITLE = "# 个人业务知识库 · AI 工作合同"

AGENTS_HEADINGS = [
    "## 一、这是什么",
    "## 二、三个空间与写入规则",
    "## 三、台账是唯一事实源",
    "## 四、脚本与调用规则",
    "## 五、登记：先入库，不编译",
    "## 六、编译：按需生成摘要页",
    "## 七、查询：带出处、3–5 份来源",
    "## 八、归档与删除",
    "## 九、置信度与出处",
    "## 十、禁止事项",
]

AGENTS_REQUIRED_KEYWORDS = {
    "## 一、这是什么": ("个人业务知识库", "不编造"),
    "## 二、三个空间与写入规则": (
        "工作区",
        "唯一写作空间",
        "raw",
        "只追加",
        "wiki",
        "只由 AI 维护",
        "不得在 raw 里改原文",
    ),
    "## 三、台账是唯一事实源": (
        "台账是唯一事实源",
        "index.md",
        ".kb-cache.json",
        "派生物",
        "不得手工编造行",
    ),
    "## 四、脚本与调用规则": (
        "scripts/",
        "--dry-run",
        "impact",
        "ok=false",
        "必须停",
        "<技能目录>/scripts/init_kb.py",
        "Base directory for this skill",
    ),
    "## 五、登记：先入库，不编译": (
        "登记不跑模型",
        "需复核",
        "不编造",
        "文号",
        "日期",
        "机关",
    ),
    "## 六、编译：按需生成摘要页": (
        "validate_step1.py",
        "create_page.py",
        "AMBIGUOUS",
        "UNVERIFIED",
        "待核实",
    ),
    "## 七、查询：带出处、3–5 份来源": (
        "原文路径",
        "摘要页",
        "3–5",
        "找不到",
    ),
    "## 八、归档与删除": (
        "软删",
        "用户确认",
        "二次确认",
        "归档",
        "恢复",
    ),
    "## 九、置信度与出处": (
        "EXTRACTED",
        "INFERRED",
        "evidence",
        "低置信度",
    ),
    "## 十、禁止事项": (
        "不联网",
        "不外传",
        "项目根之外",
        "密级",
        ".opencode/",
    ),
}

USER_GUIDE_HEADINGS = [
    "## 1. 这是什么",
    "## 2. 第一次使用：先写清楚你的岗位",
    "## 3. 文件放在哪里",
    "## 4. 让 AI 帮你登记文件",
    "## 5. 让 AI 帮你整理一份文件",
    "## 6. 向知识库提问",
    "## 7. 把定稿文件归档",
    "## 8. 删除与恢复",
    "## 9. 定期体检",
    "## 10. 常见问题",
]

# contracts §3.2：面向用户文档禁用词（逐字子串匹配）。
BANNED_TERMS = (
    "API",
    "JSON",
    "YAML",
    "token",
    "prompt",
    "脚本",
    "命令行",
    "CLI",
    "frontmatter",
    "SHA256",
    "哈希",
    "路径",
    "索引文件",
    "Markdown",
    "目录树",
    "字段",
    "枚举",
    "journal",
    "cache",
)

WORKSPACE_TEMPLATES = ("文章.template.md", "方案.template.md", "简报.template.md")

COMMON_PAGE_KEYS = {"type", "title", "created", "updated", "confidence", "sources"}
CONFIDENCE_VALUES = {"EXTRACTED", "INFERRED", "AMBIGUOUS", "UNVERIFIED"}

PAGE_SPECS = {
    "source": {
        "file": "source-page.template.md",
        "keys": {"source_path", "source_sha256"},
        "headings": ["## 基本信息", "## 核心观点", "## 关键概念", "## 关联", "## 原文摘录", "## 待核实"],
    },
    "topic": {
        "file": "topic-page.template.md",
        "keys": {"topic"},
        "headings": ["## 核心观点", "## 来源", "## 关键概念", "## 待解问题"],
    },
    "entity": {
        "file": "entity-page.template.md",
        "keys": {"entity_type", "aliases"},
        "headings": ["## 简介", "## 关键信息", "## 详情", "## 不同说法"],
    },
    "synthesis": {
        "file": "synthesis-page.template.md",
        "keys": {"derived", "format"},
        "headings": ["## 来源集", "## 正文", "## 待核实"],
    },
    "query": {
        "file": "query-page.template.md",
        "keys": {"derived", "question"},
        "headings": ["## 问题", "## 回答", "## 出处"],
    },
    "session": {
        "file": "session-page.template.md",
        "keys": {"derived"},
        "headings": ["## 背景", "## 核心洞见", "## 关键决策与原因", "## 出处", "## 后续"],
    },
}

ALL_TEMPLATE_FILES = (
    "AGENTS.template.md",
    "使用说明.template.md",
    "purpose.template.md",
    "schema.template.md",
    "index.template.md",
    "log.template.md",
    "ledger.template.tsv",
    "source-page.template.md",
    "topic-page.template.md",
    "entity-page.template.md",
    "synthesis-page.template.md",
    "query-page.template.md",
    "session-page.template.md",
    os.path.join("工作区-模板", "文章.template.md"),
    os.path.join("工作区-模板", "方案.template.md"),
    os.path.join("工作区-模板", "简报.template.md"),
)

# contracts §6.1 写的是 ``^[a-z_]+$``，但同文件 §6.2 又把 ``source_sha256``
# 列为必需键；含数字的键必须可读，故这里放宽为「小写字母开头，只含小写字母/数字/下划线」。
KEY_RE = re.compile(r"^[a-z][a-z0-9_]*$")
H2_RE = re.compile(r"^## .+$", re.MULTILINE)


def _read_bytes(name):
    with open(os.path.join(ASSETS_DIR, name), "rb") as handle:
        return handle.read()


def _canonical_bytes(data):
    """按 LF 口径比较：``core.autocrlf=true`` 检出会给模板加 ``\\r``。"""
    return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _read(name):
    raw = _read_bytes(name)
    if raw.startswith(b"\xef\xbb\xbf"):
        raise AssertionError("%s 带 BOM，必须 UTF-8 无 BOM" % name)
    return _canonical_bytes(raw).decode("utf-8")


def _scalar(raw):
    if len(raw) >= 2 and raw[0] == raw[-1] == '"':
        return raw[1:-1]
    if raw == "true":
        return True
    if raw == "false":
        return False
    return raw


def _parse_frontmatter(text):
    """按 contracts §6.1 的受支持子集解析 frontmatter。

    支持：标量、``[a, b]`` 内联数组、``- item`` 块数组（只一层）、双引号标量。
    其余（嵌套对象、锚点、多行字符串）一律报错。
    """
    lines = text.splitlines()
    if not lines or lines[0] != "---":
        raise AssertionError("frontmatter 必须以单独一行 --- 开头")
    result = {}
    position = 1
    while position < len(lines):
        line = lines[position]
        if line == "---":
            return result
        if line.startswith("  - "):
            raise AssertionError("块数组项只能跟在键后面：%r" % line)
        if ":" not in line:
            raise AssertionError("frontmatter 行缺少冒号：%r" % line)
        key, _, raw = line.partition(":")
        key = key.strip()
        if not KEY_RE.match(key):
            raise AssertionError("frontmatter 键不合法：%r" % key)
        if key in result:
            raise AssertionError("frontmatter 键重复：%r" % key)
        raw = raw.strip()
        if raw.startswith("[") and raw.endswith("]"):
            inner = raw[1:-1].strip()
            result[key] = [] if not inner else [part.strip() for part in inner.split(",")]
            position += 1
            continue
        if raw == "":
            items = []
            cursor = position + 1
            while cursor < len(lines) and lines[cursor].startswith("  - "):
                items.append(lines[cursor][4:].strip())
                cursor += 1
            result[key] = items if items else ""
            position = cursor
            continue
        result[key] = _scalar(raw)
        position += 1
    raise AssertionError("frontmatter 未闭合")


def _headings(text):
    return H2_RE.findall(text)


def _section(text, heading, following):
    start = text.index(heading)
    end = text.index(following, start) if following else len(text)
    return text[start:end]


class TemplateInventoryTest(unittest.TestCase):
    def test_fr036_all_sixteen_templates_exist_and_have_no_placeholders(self):
        """FR-036/FR-037：16 份模板齐全，且不靠双花括号占位符做替换。"""
        missing = [
            name for name in ALL_TEMPLATE_FILES
            if not os.path.isfile(os.path.join(ASSETS_DIR, name))
        ]
        self.assertEqual([], missing, "缺少模板：%s" % missing)
        for name in ALL_TEMPLATE_FILES:
            with self.subTest(template=name):
                text = _read(name)
                self.assertNotIn("{{", text, "%s 含占位符" % name)
                self.assertNotIn("}}", text, "%s 含占位符" % name)


class AgentsTemplateTest(unittest.TestCase):
    def setUp(self):
        self.text = _read("AGENTS.template.md")

    def test_fr036_first_line_marker_and_second_line_title(self):
        lines = self.text.splitlines()
        self.assertEqual(AGENTS_MARKER, lines[0])
        self.assertEqual(AGENTS_TITLE, lines[1])

    def test_fr036_ten_sections_exact_and_in_order(self):
        self.assertEqual(AGENTS_HEADINGS, _headings(self.text))

    def test_fr036_each_section_states_its_hard_constraints(self):
        for heading in AGENTS_HEADINGS:
            following = (
                AGENTS_HEADINGS[AGENTS_HEADINGS.index(heading) + 1]
                if AGENTS_HEADINGS.index(heading) + 1 < len(AGENTS_HEADINGS)
                else None
            )
            section = _section(self.text, heading, following)
            for keyword in AGENTS_REQUIRED_KEYWORDS[heading]:
                with self.subTest(heading=heading, keyword=keyword):
                    self.assertIn(keyword, section, "%s 缺少 %r" % (heading, keyword))

    def test_fr036_script_calls_are_relative_to_the_skill_directory(self):
        self.assertIn("<技能目录>/scripts/init_kb.py", self.text)
        self.assertIn("Base directory for this skill", self.text)
        self.assertNotIn("assetId", self.text, "不得写具体 assetId")

    def test_fr036_agents_stays_under_200_lines_without_forbidden_advice(self):
        self.assertLess(len(self.text.splitlines()), 200)
        for forbidden in ("可以联网查一下", "可以调用外部 API", ".opencode/skill/"):
            self.assertNotIn(forbidden, self.text)


class UserGuideTemplateTest(unittest.TestCase):
    def setUp(self):
        self.text = _read("使用说明.template.md")

    def test_fr037_ten_sections_exact_and_in_order(self):
        self.assertEqual(USER_GUIDE_HEADINGS, _headings(self.text))

    def test_fr037_zero_banned_terms(self):
        offenders = [term for term in BANNED_TERMS if term in self.text]
        self.assertEqual([], offenders, "使用说明出现禁用词：%s" % offenders)

    def test_fr037_each_section_is_short_and_gives_a_prompt_to_say(self):
        for position, heading in enumerate(USER_GUIDE_HEADINGS):
            following = (
                USER_GUIDE_HEADINGS[position + 1]
                if position + 1 < len(USER_GUIDE_HEADINGS)
                else None
            )
            section = _section(self.text, heading, following).strip()
            with self.subTest(heading=heading):
                self.assertLessEqual(len(section), 300, "%s 超过 300 字" % heading)
        for heading in USER_GUIDE_HEADINGS[3:9]:
            following = USER_GUIDE_HEADINGS[USER_GUIDE_HEADINGS.index(heading) + 1]
            section = _section(self.text, heading, following)
            with self.subTest(heading=heading):
                self.assertIn("说", section, "%s 缺少「对 AI 说什么」示例" % heading)

    def test_fr037_mentions_classification_review_boundary(self):
        self.assertIn("涉密文件按单位规定管理", self.text)
        self.assertIn("不替代保密审查", self.text)


class WorkspaceTemplateTest(unittest.TestCase):
    def test_fr037_first_two_lines_and_section_count(self):
        for name in WORKSPACE_TEMPLATES:
            with self.subTest(template=name):
                text = _read(os.path.join("工作区-模板", name))
                lines = text.splitlines()
                self.assertEqual("# 标题", lines[0])
                self.assertEqual("日期：____", lines[1])
                self.assertNotEqual("---", lines[0], "工作区模板不得有机器文件头")
                headings = _headings(text)
                self.assertGreaterEqual(len(headings), 3)
                self.assertLessEqual(len(headings), 6)

    def test_fr037_workspace_templates_have_zero_banned_terms(self):
        for name in WORKSPACE_TEMPLATES:
            text = _read(os.path.join("工作区-模板", name))
            offenders = [term for term in BANNED_TERMS if term in text]
            with self.subTest(template=name):
                self.assertEqual([], offenders, "%s 出现禁用词：%s" % (name, offenders))


class PurposeTemplateTest(unittest.TestCase):
    def test_fr036_has_contract_skeleton_with_waiting_marks(self):
        text = _read("purpose.template.md")
        self.assertEqual("# 我的岗位与知识库范围", text.splitlines()[0])
        self.assertEqual(
            [
                "## 岗位与警种",
                "## 我主要收哪些文件",
                "## 我最常需要回答的问题",
                "## 本单位常用简称",
                "## 不放进这个库的内容",
            ],
            _headings(text),
        )
        self.assertEqual(5, text.count("（待填写）"))


class LedgerTemplateTest(unittest.TestCase):
    def test_fr036_header_is_exactly_constants_columns(self):
        expected = ("\t".join(constants.LEDGER_COLUMNS) + "\n").encode("utf-8")
        self.assertEqual(expected, _canonical_bytes(_read_bytes("ledger.template.tsv")))
        raw = _canonical_bytes(_read_bytes("ledger.template.tsv"))
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "不得写 BOM")
        self.assertNotIn(b"\r", raw)
        self.assertEqual(1, raw.count(b"\n"), "模板只能有表头一行")
        self.assertEqual(
            len(constants.LEDGER_COLUMNS), len(raw.split(b"\n")[0].split(b"\t"))
        )


class IndexTemplateTest(unittest.TestCase):
    def test_fr036_is_empty_ledger_render_with_blank_generation_time(self):
        self.assertEqual(index.render_index([], generated_at=""), _read("index.template.md"))
        self.assertIn("生成时间：\n", _read("index.template.md"))
        self.assertIn("| 文档总数 | 0 |", _read("index.template.md"))


class LogTemplateTest(unittest.TestCase):
    def test_fr036_is_append_only_header_without_entries(self):
        text = _read("log.template.md")
        self.assertEqual("# 操作日志\n", text)
        self.assertNotIn("## ", text)


class SchemaTemplateTest(unittest.TestCase):
    def test_fr036_json_block_is_valid_and_has_contract_keys(self):
        text = _read("schema.template.md")
        match = re.search(r"```json\n(.*?)\n```", text, re.DOTALL)
        self.assertIsNotNone(match, "缺少 ```json 代码块")
        payload = json.loads(match.group(1))
        self.assertIsInstance(payload, dict)
        self.assertEqual(1, payload["kb_schema_version"])
        for key in ("generator_version", "limits", "capabilities"):
            self.assertIn(key, payload)
        self.assertEqual(constants.SKILL_VERSION, payload["generator_version"])
        self.assertIsInstance(payload["limits"], dict)
        self.assertIsInstance(payload["capabilities"], dict)

    def test_fr036_has_alias_table(self):
        self.assertIn("## 别名表", _read("schema.template.md"))
        self.assertIn("| 别名 | 规范名 |", _read("schema.template.md"))


class PageTemplateTest(unittest.TestCase):
    def test_fr036_common_and_kind_specific_frontmatter_keys(self):
        for kind, spec in PAGE_SPECS.items():
            text = _read(spec["file"])
            front = _parse_frontmatter(text)
            with self.subTest(kind=kind):
                self.assertTrue(
                    COMMON_PAGE_KEYS.issubset(front),
                    "%s 缺通用键：%s" % (spec["file"], sorted(COMMON_PAGE_KEYS - set(front))),
                )
                self.assertTrue(
                    spec["keys"].issubset(front),
                    "%s 缺专属键：%s" % (spec["file"], sorted(spec["keys"] - set(front))),
                )
                self.assertEqual(kind, front["type"])
                self.assertIn(front["confidence"], CONFIDENCE_VALUES)
                self.assertIsInstance(front["sources"], list)
                if "derived" in spec["keys"]:
                    self.assertIs(True, front["derived"])
                if "aliases" in spec["keys"]:
                    self.assertIsInstance(front["aliases"], list)

    def test_fr036_required_headings_exact_and_in_order(self):
        for kind, spec in PAGE_SPECS.items():
            with self.subTest(kind=kind):
                self.assertEqual(spec["headings"], _headings(_read(spec["file"])))

    def test_fr036_frontmatter_parser_supports_documented_subset(self):
        sample = (
            "---\n"
            'title: "含冒号：的标题"\n'
            "created: 2026-12-06\n"
            "derived: true\n"
            "sources:\n"
            "  - 台账.tsv\n"
            "  - raw/documents/a.docx\n"
            "tags: [反诈, 宣传]\n"
            "aliases: []\n"
            "---\n"
        )
        parsed = _parse_frontmatter(sample)
        self.assertEqual("含冒号：的标题", parsed["title"])
        self.assertEqual("2026-12-06", parsed["created"])
        self.assertIs(True, parsed["derived"])
        self.assertEqual(["台账.tsv", "raw/documents/a.docx"], parsed["sources"])
        self.assertEqual(["反诈", "宣传"], parsed["tags"])
        self.assertEqual([], parsed["aliases"])

    def test_fr036_page_templates_do_not_point_outside_the_project(self):
        for spec in PAGE_SPECS.values():
            text = _read(spec["file"])
            with self.subTest(template=spec["file"]):
                for forbidden in ("http://", "https://", "file://", "../"):
                    self.assertNotIn(forbidden, text)


if __name__ == "__main__":
    unittest.main()
