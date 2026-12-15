"""技能包骨架与规则文件（T001）的结构测试。

断言对象是「包结构」而不是文案措辞：
- SKILL.md 的 frontmatter 精确只有 name / description 两键；
- references/ 精确是约定的 10 份文件；
- 每份文件的二级标题精确等于约定小节（不做子串/存在性判断）。
"""

import os
import re
import unittest

from scripts import init_case
from scripts.lib import constants, tables

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REFERENCES_DIR = os.path.join(SKILL_DIR, "references")
SKILL_MD = os.path.join(SKILL_DIR, "SKILL.md")
ASSETS_DIR = os.path.join(SKILL_DIR, "assets")

# 模板里用反引号写的项目内路径字面量（只查 `侦查/` 开头的）。
BACKTICK_PATH = re.compile(r"`(侦查/[^`]+)`")
# 含 `<…>` 的占位路径无法静态断言，按字面规则跳过。
PLACEHOLDER = re.compile(r"<[^<>]+>")

EXPECTED_REFERENCES = {
    "初始化.md",
    "内勤工作流.md",
    "证据规则.md",
    "研判规则.md",
    "命名与编号.md",
    "阶段检查表.md",
    "时限参考.md",
    "法律适用规范.md",
    "专案协同规则.md",
    "人员研判报告.md",
}

EXPECTED_SKILL_SECTIONS = {
    "何时使用",
    "入口一：建一个案件工作区",
    "入口二：记录今日动态",
    "入口三：收口",
    "入口四：人员研判报告",
    "入口五：使用说明（只读）",
    "无脚本步骤索引",
    "按需加载的规则文件",
    "硬边界",
}

EXPECTED_SECTIONS = {
    "初始化.md": {
        "触发与入场判断",
        "预检",
        "目录清单",
        "文件清单",
        "幂等与非覆盖",
        "只预演",
        "存量工作区升级",
        "无脚本步骤",
        "完成自检",
    },
    "内勤工作流.md": {
        "入口与固定顺序",
        "口述入账",
        "档案与台账双写",
        "材料摘录（Z）与文书登记（D）",
        "归档：材料入来源目录",
        "原始记录整理",
        "收口：一次分析结束",
        "收尾：校验与看板",
        "报告过期提示（第二刀口径）",
    },
    "证据规则.md": {
        "定位",
        "字段与分组",
        "法定种类与待定",
        "待证事实受控类别",
        "证明内容与法律结论边界",
        "来源与保管链",
        "F 清单",
        "状态与校验",
    },
    "研判规则.md": {
        "定位与组织方式",
        "索引字段与状态",
        "溯源块",
        "研判闭环",
        "结论边界",
        "修订与替代",
        "复核与校验",
    },
    "命名与编号.md": {
        "编号系统",
        "编号分配",
        "文件命名",
        "硬规则与禁用词",
        "目录创建白名单",
        "文件头 frontmatter",
        "外部来件豁免",
    },
    "阶段检查表.md": {
        "七阶段",
        "阶段看板字段",
        "状态五态",
        "法制审核闸门",
        "阶段检查表",
        "移送前自检",
    },
    "时限参考.md": {
        "边界说明",
        "程序性节点",
        "期限字段",
        "逾期判定",
        "提醒机制",
    },
    "法律适用规范.md": {
        "定位与边界",
        "存放规范",
        "文件命名与 frontmatter",
        "索引字段",
        "本案适用分析",
        "保密要求",
    },
    "专案协同规则.md": {
        "定位",
        "子目录与产物",
        "闭环",
        "每日动态与会议",
        "任务台账",
        "线索台账",
        "印证台账",
        "人员与组织",
        "抓捕筹备",
        "原始记录",
    },
    "人员研判报告.md": {
        "定位与何时用",
        "生成流程",
        "回执与退出码",
        "错误码处置",
        "无脚本兜底",
        "生成物使用",
    },
}

NUMBERING = re.compile(r"^\d+[.、]\s*")


def _read(relative):
    path = os.path.join(SKILL_DIR, relative)
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def _frontmatter(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        raise AssertionError("SKILL.md 缺少 frontmatter 起始行")
    result = {}
    for line in lines[1:]:
        if line.strip() == "---":
            return result
        if ":" not in line:
            raise AssertionError("frontmatter 行缺少冒号：%r" % line)
        key, _, value = line.partition(":")
        result[key.strip()] = value.strip()
    raise AssertionError("frontmatter 未闭合")


def _level_two_headings(text):
    headings = []
    in_fence = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if stripped.startswith("## "):
            headings.append(NUMBERING.sub("", stripped[3:].strip()))
    return headings


class SkillFrontmatterTest(unittest.TestCase):
    def test_frontmatter_has_exactly_name_and_description(self):
        front = _frontmatter(_read("SKILL.md"))
        self.assertEqual({"name", "description"}, set(front))
        self.assertEqual("专案内勤", front["name"])
        self.assertTrue(front["description"].strip(), "description 不得为空")


class SkillRoutingTest(unittest.TestCase):
    def test_skill_has_entry_routes_and_no_script_index(self):
        headings = _level_two_headings(_read("SKILL.md"))
        self.assertEqual(len(headings), len(set(headings)), "SKILL.md 二级标题重复")
        self.assertEqual(EXPECTED_SKILL_SECTIONS, set(headings))


class ReferencesTest(unittest.TestCase):
    def test_references_are_exactly_the_ten_named_files(self):
        self.assertEqual(EXPECTED_REFERENCES, set(os.listdir(REFERENCES_DIR)))

    def test_each_reference_has_the_agreed_sections(self):
        self.assertEqual(EXPECTED_REFERENCES, set(EXPECTED_SECTIONS))
        for name in sorted(EXPECTED_REFERENCES):
            with self.subTest(reference=name):
                headings = _level_two_headings(_read(os.path.join("references", name)))
                self.assertEqual(len(headings), len(set(headings)), "%s 二级标题重复" % name)
                self.assertEqual(EXPECTED_SECTIONS[name], set(headings), name)

    def test_all_package_files_are_utf8_and_non_empty(self):
        self.assertTrue(os.path.isfile(SKILL_MD))
        for name in sorted(EXPECTED_REFERENCES):
            with self.subTest(reference=name):
                self.assertTrue(_read(os.path.join("references", name)).strip())


class AssetPathTest(unittest.TestCase):
    """模板里的 `侦查/…` 路径字面量必须完整指向 init_case 创建的位置。

    规则（清单全部从 ``init_case`` 派生，不另抄一份，``#002-06``）：

    1. 含 ``<…>`` 的占位路径无法静态断言，跳过；
    2. 去掉尾 ``/`` 后整条路径命中 ``init_case.DIRECTORIES`` 或模板 / `.gitkeep`
       目标集合 ⇒ 通过；
    3. 目录字面量（尾 ``/``）必须精确命中目录集合，不回退父目录；
    4. 文件字面量的父目录必须命中目录集合——文件名允许是运行期按人 / 按案
       生成的实例文件（如 ``02-案后处理/P001-案后处理清单.md``），init_case 不预建。
    """

    @staticmethod
    def _created_paths():
        directories = set(init_case.DIRECTORIES)
        files = set(init_case.TEMPLATE_BY_TARGET) | set(init_case.GITKEEP_FILES)
        return directories, files

    def test_template_shenzhen_paths_point_to_created_directories(self):
        directories, files = self._created_paths()
        templates = 0
        matched = 0
        offenders = {}
        for name in sorted(os.listdir(ASSETS_DIR)):
            if not name.endswith(".template.md"):
                continue
            templates += 1
            text = _read(os.path.join("assets", name))
            for literal in BACKTICK_PATH.findall(text):
                if PLACEHOLDER.search(literal):
                    continue
                matched += 1
                path = literal.rstrip("/")
                if path in directories or path in files:
                    continue
                if literal.endswith("/"):
                    problem = "目录未创建"
                elif path.rpartition("/")[0] in directories:
                    continue
                else:
                    problem = "父目录未创建"
                offenders.setdefault(path, []).append(
                    "%s: %s（%s）" % (name, literal, problem)
                )
        self.assertGreater(templates, 0, "assets 下没有 .template.md，扫描为空")
        self.assertGreater(matched, 0, "模板里没有 `侦查/…` 路径字面量，扫描为空")
        self.assertEqual(
            {}, offenders, "模板引用了 init_case 未创建的路径：%r" % offenders
        )


class PersonReportSkillDocTest(unittest.TestCase):
    """020 T017：人员研判报告的入口、参考文件与双写/过期口径接线。

    断言用精确字符串与精确小节集合（``#006-22`` / ``#005-18``），
    不做「含某个词就算过」的宽断言。
    """

    def setUp(self):
        self.skill = _read("SKILL.md")
        self.reference = _read(os.path.join("references", "人员研判报告.md"))
        self.workflow = _read(os.path.join("references", "内勤工作流.md"))

    def test_skill_mentions_person_report(self):
        self.assertIn("生成人员研判报告", self.skill)
        self.assertIn("person_report.py", self.skill)
        self.assertIn("references/人员研判报告.md", self.skill)
        # 三步命令逐字可照抄（入口四）。
        self.assertIn(
            "python scripts/person_report.py check --root <项目根> --json",
            self.skill,
        )
        self.assertIn(
            "python scripts/person_report.py migrate --root <项目根> [--dry-run] --json",
            self.skill,
        )
        self.assertIn(
            "python scripts/person_report.py render --root <项目根> --date YYYY-MM-DD",
            self.skill,
        )

    def test_reference_documents_helper_escape_and_commands(self):
        for literal in ("WORD_HELPER_MISSING", "--no-word", "migrate", "render"):
            with self.subTest(literal=literal):
                self.assertIn(literal, self.reference)
        for code in (
            "ROOT_MISSING",
            "WORD_EXPORT_FAILED",
            "PERSON_NOT_FOUND",
            "PATH_OUTSIDE_ROOT",
            "WRITE_FAILED",
            "FONT_FALLBACK",
        ):
            with self.subTest(code=code):
                self.assertIn(code, self.reference)
        self.assertIn("档案与台账双写", self.workflow)
        self.assertIn("报告过期提示", self.workflow)

    def test_reference_has_exact_level_two_sections(self):
        headings = _level_two_headings(self.reference)
        self.assertEqual(len(headings), len(set(headings)), "人员研判报告.md 二级标题重复")
        # 小节集合与 ReferencesTest 共用 EXPECTED_SECTIONS（#002-06）。
        self.assertEqual(EXPECTED_SECTIONS["人员研判报告.md"], set(headings))

    def test_person_report_sections_are_single_sourced(self):
        # 不允许再单独定义一份小节集合，避免两处各写一遍（#002-06）。
        self.assertFalse(
            hasattr(type(self), "PERSON_REPORT_SECTIONS"),
            "人员研判报告小节应复用 EXPECTED_SECTIONS",
        )
        self.assertIn("人员研判报告.md", EXPECTED_SECTIONS)

    def test_person_report_trigger_and_exit_code_wording(self):
        # FR-001：「收网对象资料」是 spec 明列的触发语。
        self.assertIn("收网对象资料", self.skill)
        self.assertIn("收网对象资料", self.reference)
        # 退出码按代码事实分级：级别 1 阻断 ⇒ 1，级别 2 输入 ⇒ 2。
        for label, text in (("SKILL.md", self.skill), ("人员研判报告.md", self.reference)):
            with self.subTest(file=label):
                self.assertIn("级别 1", text)
                self.assertIn("级别 2", text)
                self.assertIn("退出 2", text)
        # 旧的「errors 非空即退出 1」口径不得残留。
        self.assertNotIn("`errors`（阻断项）非空", self.reference)
        self.assertNotIn("`errors` 非空", self.reference)
        self.assertNotIn("`errors` 非空", self.skill)

    def test_skill_migrate_skipped_wording(self):
        # skipped 是 migrate 回执字段，check 没有这个字段。
        self.assertIn("再跑一次 migrate 会进 `skipped`", self.skill)
        self.assertNotIn("再重新 `check`（已是 10 列会 `skipped`）", self.skill)

    def test_reference_no_script_fallback_is_interpreter_only(self):
        fallback = self.reference.split("## 无脚本兜底", 1)[1].split("\n## ", 1)[0]
        self.assertIn("没有 Python 解释器", fallback)
        # helper 缺失不属于「无脚本兜底」，render 已执行时不得宣称没跑脚本。
        self.assertIn("Word helper 缺失不属于本节", fallback)
        self.assertIn("`.md` 已生成、未导出 Word", fallback)

    def test_reference_documents_migration_link_gap(self):
        self.assertIn("P_ARCHIVE_LINK_MISMATCH", self.reference)
        self.assertIn("填链接属语义判断", self.reference)

    def test_reference_documents_reference_validation_handoff(self):
        # check 的契约只覆盖固定 code 集；引用完整性（REF_MISSING）靠生成后跑
        # validate_case 兜底，不能让这一步悄悄缺位（I6）。
        self.assertIn(
            "python scripts/validate_case.py --root <项目根> --json",
            self.reference,
        )
        self.assertIn(
            "`check` 不覆盖 `REF_MISSING`（档案 / 对象页里引用了不存在的 E/A/L 编号），以这一步为准。",
            self.reference,
        )

    def test_reference_documents_missing_archive_draft_flow(self):
        # FR-005：缺档案必须「列缺失 → 从台账与材料起草 → 人确认 → 建档」，
        # 不能跳过确认直接落盘，也不能只在回执里报一句缺档案就完事。
        self.assertIn("ARCHIVE_MISSING", self.reference)
        self.assertIn(
            "缺档案的，先列缺失项、从台账与材料起草草稿，经人确认后才建档案。",
            self.reference,
        )
        self.assertIn(
            "草稿按 `assets/人员档案.template.md` 骨架写，推断带「待确认」，不写罪名认定。",
            self.reference,
        )
        self.assertIn("未确认的草稿不得当作正式档案，也不得据此生成对象页。", self.reference)

    def test_workflow_expiry_section_states_mvp_and_second_cut(self):
        section = self.workflow.split("## 报告过期提示（第二刀口径）", 1)[1]
        self.assertIn("MVP 不检测", section)
        self.assertIn("不自动重写", section)
        self.assertIn("第二刀", section)

    def test_reference_snapshot_expiry_is_mvp_explicit(self):
        # 与《内勤工作流》同一口径：MVP 不检测、不主动提示，人工重跑（#002-06）。
        self.assertIn("MVP 不检测来源变更", self.reference)
        self.assertIn("人工重跑", self.reference)
        self.assertNotIn("「报告可能过期，建议重跑 render」", self.reference)


class Phase2DocGuardTest(unittest.TestCase):
    """019 T017：摘录流程、代办约定、收口登记核对与两份 references 的文档守护。

    断言逐字句而不是「含某标题」：每条都断整句（``#006-22``），
    句子在文档里各写一行，避免换行把整句拼成子串巧合（``#005-18``）。
    """

    def setUp(self):
        self.skill = _read("SKILL.md")
        self.workflow = _read(os.path.join("references", "内勤工作流.md"))
        self.init_reference = _read(os.path.join("references", "初始化.md"))
        self.naming = _read(os.path.join("references", "命名与编号.md"))

    def test_workflow_documents_excerpt_draft_and_verified_rules(self):
        # FR-014/FR-015/FR-019：AI 摘、人核对；草稿与已核对两条口径。
        # 2026-11-30 探测 F6：规则下沉到执行层（内勤工作流），SKILL.md 只留指针。
        self.assertIn("摘录/00-材料摘录台账.md", self.workflow)
        self.assertIn("AI 起草、人核对", self.workflow)
        self.assertIn("先按「草稿」入账，人核对后才把状态改成「已核对」", self.workflow)
        self.assertIn(
            "「已核对」行必须有要点（事实）与原文定位，草稿缺原文定位只报警告",
            self.workflow,
        )
        self.assertIn("资金流水与话单是结构化数据，不进摘录台账", self.workflow)
        self.assertIn("「材料摘录（Z）与文书登记（D）」", self.skill)

    def test_skill_md_documents_ingest_proxy_conventions(self):
        # US6：发现未解析先问；批量前列清单。
        self.assertIn(
            "分析中发现某份材料还没有解析、要代为发起解析（`enqueue_ingest`）时，先问人",
            self.skill,
        )
        self.assertIn(
            "一次要办多份时先列清单（文件 + 当前解析状态）给人确认，再逐份执行，不擅自批量发起",
            self.skill,
        )

    def test_skill_md_closeout_checks_each_topic_artifact_registration(self):
        # FR-035：收口时逐个核对专题产物是否已登记。
        self.assertIn("逐个专题产物核对是否已登记", self.skill)
        self.assertIn("对每份专题产物调用 `register_artifact`", self.skill)
        self.assertIn("未登记的当场补登记", self.skill)

    def test_skill_md_closeout_mentions_board_html(self):
        # T014 已落盘 01-展示区/看板.html，说明必须与索引、协同台账一起提。
        self.assertIn(
            "刷新展示区索引、协同台账与看板 `01-展示区/看板.html`",
            self.skill,
        )

    def test_workflow_closeout_has_artifact_registration_step(self):
        self.assertIn("逐个专题产物核对是否已登记", self.workflow)
        self.assertIn("`register_artifact`", self.workflow)
        self.assertIn("未登记的产物当场补登记", self.workflow)

    def test_workflow_closeout_reports_all_three_derived_files(self):
        self.assertIn(
            "整份重生 `01-展示区/案件索引.md`、`专案协同/00-协同台账.md`"
            " 与看板 `01-展示区/看板.html`",
            self.workflow,
        )

    def test_init_reference_counts_and_excerpt_rows(self):
        # 目录 44 / 模板 26 / assets 36 / 落盘 55；表里必须有摘录行与使用说明行。
        self.assertIn("初始化精确创建 **44 个目录**", self.init_reference)
        self.assertIn(
            "| 顶层（10） | `00-工作区/` `01-展示区/` `材料/` `证据/` `研判/`"
            " `专案协同/` `侦查/` `文书/` `法律适用/` `摘录/` |",
            self.init_reference,
        )
        self.assertIn("初始化精确写入 **26 个模板文件**", self.init_reference)
        self.assertIn(
            "| `摘录/00-材料摘录台账.md` | `材料摘录台账.template.md` |",
            self.init_reference,
        )
        self.assertIn(
            "| `使用说明.md` | `使用说明.template.md` |",
            self.init_reference,
        )
        self.assertIn(
            "`assets/` 共 **36 份模板** = 初始化写盘 26 份 + "
            "**仅做模板、初始化不写盘** 10 份",
            self.init_reference,
        )
        self.assertIn("44 个目录与「目录清单」精确一致", self.init_reference)
        self.assertIn("26 个模板文件与「文件清单」精确一致", self.init_reference)
        self.assertIn(
            "`created_files` 合计 55 个（26 份模板 + 28 份 `.gitkeep` + 1 份规范空 `.conflicts.json`）",
            self.init_reference,
        )
        # FR-018 / spec Edge「无解释器」：无脚本第 5 步必须明确包含复制《使用说明》模板。
        self.assertIn(
            "逐份核对「文件清单」26 项（含 `使用说明.md`）",
            self.init_reference,
        )

    def test_naming_reference_has_twelve_prefixes_including_z(self):
        section = self.naming.split("## 编号系统", 1)[1].split("\n## ", 1)[0]
        rows = [
            line
            for line in section.splitlines()
            if line.startswith("| ") and not line.startswith("| 前缀 |") and not line.startswith("|---")
        ]
        self.assertEqual(12, len(rows), msg=rows)
        self.assertIn("| Z | 摘录 | 摘录台账 | Z 号只在表里，不另建单文件 |", rows)

    def test_top_level_directory_count_matches_code_in_skill_docs(self):
        # 期望值从 init_case.DIRECTORIES 派生（#002-06），不再写死 7 / 10。
        top_level = [name for name in init_case.DIRECTORIES if "/" not in name]
        self.assertGreater(len(top_level), 0, "顶层目录派生为空，守护失效")
        sentence = "顶层 %d 个目录固定，AI 永不新建" % len(top_level)
        for relative in ("references/命名与编号.md", "assets/AGENTS.template.md"):
            with self.subTest(file=relative):
                self.assertIn(sentence, _read(relative))

    def test_excerpt_ledger_template_header_matches_constants(self):
        # 模板与 constants.Z_HEADER 同源（模板是写盘台账的唯一来源）。
        template = _read(os.path.join("assets", "材料摘录台账.template.md"))
        table = tables.require_table(template, constants.Z_HEADER)
        self.assertEqual(constants.Z_HEADER, table.header)
        self.assertEqual(9, len(table.header))


class UsageGuideCoachTest(unittest.TestCase):
    """022 T013：使用说明的教练入口（contract §4.1–§4.4）。

    触发词、标题与回执句按逐字契约断言；步骤按整句断言（``#005-18``），
    不用「含某个词就算过」的宽口径（``#006-22``）。
    """

    TRIGGER_WORDS = ("怎么用", "使用说明", "我能问什么", "第一次用", "我现在该做什么")

    def setUp(self):
        self.skill = _read("SKILL.md")
        self.front = _frontmatter(self.skill)
        self.when_to_use = self._section("何时使用")
        self.entry_one = self._section("入口一：建一个案件工作区")
        self.entry_five = self._section("入口五：使用说明（只读）")

    def _section(self, heading):
        parts = self.skill.split("## " + heading, 1)
        if len(parts) == 1:
            return ""
        return parts[1].split("\n## ", 1)[0]

    def test_description_and_when_to_use_contain_all_trigger_words(self):
        for word in self.TRIGGER_WORDS:
            with self.subTest(word=word):
                self.assertIn(word, self.front["description"])
                self.assertIn(word, self.when_to_use)

    def test_entry_five_heading_is_exact(self):
        self.assertIn("## 入口五：使用说明（只读）", self.skill)

    def test_entry_five_covers_workspace_check_and_missing_guide(self):
        self.assertIn(
            "先判断是否为案件工作区：根目录同时有 `案件信息.md` 与 `AGENTS.md`",
            self.entry_five,
        )
        self.assertIn(
            "不是 → 走「没有任何案件工作区」的提示：先引导初始化，"
            "说明建好后会生成《使用说明》，不编造说明内容",
            self.entry_five,
        )
        self.assertIn("读项目根 `使用说明.md`。缺失 → 走「已有工作区但缺说明」的提示", self.entry_five)
        self.assertIn("可重跑初始化补建", self.entry_five)
        self.assertIn("不编造内容、不自行写盘", self.entry_five)

    def test_entry_five_reports_stage_and_next_suggestions_only(self):
        self.assertIn("读 `案件信息.md` 的阶段看板", self.entry_five)
        self.assertIn(
            "只回三样：当前阶段判断、1–3 条「你可以这样说」、"
            "以及「涉及落账会先给你清单确认」",
            self.entry_five,
        )

    def test_entry_five_is_read_only(self):
        self.assertIn(
            "只读不写：不建目录、不分配编号、不改台账；"
            "补建只能由初始化完成，且需用户明确要求",
            self.entry_five,
        )

    def test_entry_one_receipt_mentions_created_guide_only(self):
        self.assertIn("本次创建了 `使用说明.md` 时，回执末尾加：", self.entry_one)
        self.assertIn(
            "已生成 使用说明.md；不知道从哪开始就打开它，或直接问我“我现在该做什么”。",
            self.entry_one,
        )


class RetrievalRulesDocTest(unittest.TestCase):
    """023 T014：存量补丁的触发词与说明（FR-024 / FR-025）。

    断言按逐字字面量（``#006-22``）；小节正文先切出来再断言，
    避免整份文件里别处的同名字面量蒙混过关（``#005-18``）。
    """

    UPGRADE_PHRASES = ("升级工作区", "补检索约定")

    def setUp(self):
        self.skill = _read("SKILL.md")
        self.front = _frontmatter(self.skill)
        self.when_to_use = self._section(self.skill, "何时使用")
        self.reference = _read(os.path.join("references", "初始化.md"))
        self.upgrade_section = self._section(self.reference, "存量工作区升级")

    def _section(self, text, heading):
        parts = text.split("## " + heading, 1)
        if len(parts) == 1:
            return ""
        return parts[1].split("\n## ", 1)[0]

    def test_skill_description_contains_both_upgrade_phrases(self):
        for phrase in self.UPGRADE_PHRASES:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, self.front["description"])

    def test_skill_when_to_use_contains_both_phrases_and_command(self):
        for phrase in self.UPGRADE_PHRASES:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, self.when_to_use)
        self.assertIn("--upgrade-rules", self.when_to_use)

    def test_reference_has_upgrade_section_and_documents_contract(self):
        self.assertIn("## 存量工作区升级", self.reference)
        self.assertTrue(self.upgrade_section.strip(), "存量工作区升级小节不得为空")
        self.assertIn("--upgrade-rules", self.upgrade_section)
        self.assertIn("--dry-run", self.upgrade_section)
        self.assertIn("幂等", self.upgrade_section)
        self.assertIn("skipped", self.upgrade_section)
        self.assertIn("变更日志", self.upgrade_section)


if __name__ == "__main__":
    unittest.main()
