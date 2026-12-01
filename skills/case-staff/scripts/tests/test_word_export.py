"""Word 导出适配层（``scripts/lib/word_export.py``）的行为测试。

用**假 helper 脚本**钉住三步链路（Ruling 5 / Ruling 29）：

- ``md_to_word.py``：假脚本用 python-docx 造一份含标题与 2×2 表格的 docx；
- ``docx_formatter.py``：假脚本解析 ``format`` 子命令，把输入复制为 ``-o`` 目标，
  并把 ``resolved_fonts`` 写进 ``--report`` JSON（字体映射由环境变量注入）；
- 缺脚本、子进程非零退出、A4/表格字体后处理、回退告警、原子替换各一条用例。

A4 尺寸读回注意：OOXML 的 ``w:pgSz`` 以 twips 存储，``Mm(210)`` 写入再读回是
7560310 EMU（与 ``Mm(210)`` 的 7560000 差 310，不足 1 twip = 635 EMU），
故断言用「不超过 1 twip 误差 + 毫米取整」，而不是与 ``Mm(210)`` 精确相等。
"""

import io
import json
import os
import tempfile
import unittest
from unittest import mock

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Mm, Pt, Twips

from scripts.lib import word_export


MD_TO_WORD_SCRIPT = '''\
import sys
from docx import Document
from docx.shared import Pt

document = Document()
document.add_heading("测试标题", level=1)
document.add_paragraph("正文")
table = document.add_table(rows=2, cols=2)
for row in range(2):
    for column in range(2):
        table.cell(row, column).text = "R%dC%d" % (row, column)
for row in table.rows:
    for cell in row.cells:
        for paragraph in cell.paragraphs:
            for run in paragraph.runs:
                run.font.name = "微软雅黑"
                run.font.size = Pt(11)
document.save(sys.argv[2])
'''

DOCX_FORMATTER_SCRIPT = '''\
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
shutil.copyfile(source, output)
fonts = json.loads(os.environ.get("FAKE_RESOLVED_FONTS", '{"仿宋_GB2312": "仿宋_GB2312"}'))
with open(report, "w", encoding="utf-8") as handle:
    json.dump({"resolved_fonts": fonts}, handle, ensure_ascii=False)
'''

FAILING_MD_TO_WORD_SCRIPT = '''\
import sys
sys.stderr.write("boom failure\\n")
sys.exit(1)
'''

ENV_KEYS = ("OPENHIVE_MD_TO_WORD", "OPENHIVE_DOCX_FORMATTER", "FAKE_RESOLVED_FONTS")


class WordExportTest(unittest.TestCase):
    def setUp(self):
        self._saved_env = {key: os.environ.get(key) for key in ENV_KEYS}
        for key in ENV_KEYS:
            os.environ.pop(key, None)
        self._temp = tempfile.TemporaryDirectory()
        self.addCleanup(self._temp.cleanup)
        self.base = self._temp.name
        self.out_dir = os.path.join(self.base, "out")
        os.makedirs(self.out_dir)
        self.md_path = os.path.join(self.base, "in.md")
        self._write(self.md_path, "# 测试\n\n正文\n")
        self.md_helper = os.path.join(self.base, "md_to_word.py")
        self.format_helper = os.path.join(self.base, "docx_formatter.py")
        self.failing_md_helper = os.path.join(self.base, "fail_md_to_word.py")
        self._write(self.md_helper, MD_TO_WORD_SCRIPT)
        self._write(self.format_helper, DOCX_FORMATTER_SCRIPT)
        self._write(self.failing_md_helper, FAILING_MD_TO_WORD_SCRIPT)

    def tearDown(self):
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def _write(self, path, text):
        with io.open(path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)

    def _use_helpers(self, fonts=None):
        os.environ["OPENHIVE_MD_TO_WORD"] = self.md_helper
        os.environ["OPENHIVE_DOCX_FORMATTER"] = self.format_helper
        if fonts is not None:
            os.environ["FAKE_RESOLVED_FONTS"] = json.dumps(fonts, ensure_ascii=False)

    def _out_path(self, name="报告.docx"):
        return os.path.join(self.out_dir, name)

    def test_locate_helpers_env_override(self):
        self._use_helpers()
        located = word_export.locate_helpers()
        self.assertEqual(located["md_to_word"], self.md_helper)
        self.assertEqual(located["docx_formatter"], self.format_helper)

    def test_export_missing_helper(self):
        out_path = self._out_path()
        with self.assertRaises(word_export.WordHelperMissing) as caught:
            word_export.export_docx(self.md_path, "标题", out_path)
        error = caught.exception
        self.assertEqual(error.code, "WORD_HELPER_MISSING")
        self.assertIn("md-to-word", str(error))
        self.assertIn("word-format-proofread", str(error))
        self.assertFalse(os.path.exists(out_path))

    def test_export_sets_a4_and_table_font(self):
        self._use_helpers({"仿宋_GB2312": "仿宋_GB2312"})
        out_path = self._out_path()
        warnings = word_export.export_docx(self.md_path, "标题", out_path)
        self.assertEqual(warnings, [])
        document = Document(out_path)
        self.assertTrue(document.sections)
        for section in document.sections:
            self.assertLessEqual(abs(int(section.page_width) - int(Mm(210))), int(Twips(1)))
            self.assertLessEqual(abs(int(section.page_height) - int(Mm(297))), int(Twips(1)))
            self.assertEqual(round(section.page_width.mm, 0), 210.0)
            self.assertEqual(round(section.page_height.mm, 0), 297.0)
        self.assertEqual(len(document.tables), 1)
        table = document.tables[0]
        self.assertEqual(len(table.rows), 2)
        for row_index, row in enumerate(table.rows):
            for cell in row.cells:
                for paragraph in cell.paragraphs:
                    for run in paragraph.runs:
                        east_asian = run._element.rPr.rFonts.get(qn("w:eastAsia"))
                        self.assertEqual(run.font.name, "仿宋_GB2312")
                        self.assertEqual(run.font.size, Pt(14))
                        self.assertEqual(east_asian, "仿宋_GB2312")
                        if row_index == 0:
                            self.assertTrue(run.bold)
                    if row_index == 0:
                        self.assertEqual(paragraph.alignment, WD_ALIGN_PARAGRAPH.CENTER)

    def test_export_font_fallback_warning(self):
        self._use_helpers({"仿宋_GB2312": "SimSun"})
        out_path = self._out_path()
        warnings = word_export.export_docx(self.md_path, "标题", out_path)
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["code"], "FONT_FALLBACK")
        self.assertIn("SimSun", warnings[0]["message"])
        self.assertTrue(os.path.isfile(out_path))

    def test_export_helper_failure_no_output(self):
        os.environ["OPENHIVE_MD_TO_WORD"] = self.failing_md_helper
        os.environ["OPENHIVE_DOCX_FORMATTER"] = self.format_helper
        out_path = self._out_path()
        with self.assertRaises(word_export.WordExportError) as caught:
            word_export.export_docx(self.md_path, "标题", out_path)
        error = caught.exception
        self.assertEqual(error.code, "WORD_EXPORT_FAILED")
        self.assertIn("boom failure", str(error))
        self.assertFalse(os.path.exists(out_path))
        leftovers = [
            name
            for name in os.listdir(self.out_dir)
            if name.startswith(".openhive-word-")
        ]
        self.assertEqual(leftovers, [])

    def test_export_replaces_existing(self):
        self._use_helpers()
        out_path = self._out_path()
        self._write(out_path, "旧内容，不是 docx")
        word_export.export_docx(self.md_path, "标题", out_path)
        document = Document(out_path)
        self.assertEqual(len(document.tables), 1)
        self.assertEqual(document.tables[0].cell(0, 0).text, "R0C0")


if __name__ == "__main__":
    unittest.main()
