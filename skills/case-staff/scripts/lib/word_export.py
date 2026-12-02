"""Word 导出适配层：调用两个既有技能脚本，再补 A4 与表格字体。

链路（Ruling 29）：

1. ``locate_helpers``：每个 helper 独立按「显式参数 > 环境变量 > ``__file__``
   上溯到 ``skills/`` 的默认路径」解析，只认 ``os.path.isfile``；任一缺失抛
   :class:`WordHelperMissing`（不静默跳过）。
2. ``md_to_word.py <md> <tmp1.docx>``；python-docx 适配层把 tmp1 处理成
   tmp2：所有 section 设 A4（210×297mm）；所有表格单元格 eastAsia
   ``仿宋_GB2312``、ascii/hAnsi ``Times New Roman``、14pt；表头行加粗居中
   （契约 person-report-format.md §3.1 的 ①→②→③，适配层在 formatter 之前）。
3. ``docx_formatter.py format <tmp2> -o <tmp3> --title <标题> --report
   <report.json>``；子进程 120s 超时、捕获输出，非零退出抛
   :class:`WordExportError`（含 helper 名与 stderr 尾）。
4. 读报告的 ``resolved_fonts``（真实形状 ``{角色: {"used", "installed"}}``），
   任一条 ``installed is False`` ⇒ ``FONT_FALLBACK``；报告缺失 / 不可解析 /
   形状不符 ⇒ 一条「无法核验」的 ``FONT_FALLBACK``（fail-closed）。
5. ``os.replace`` 原子落盘；``finally`` 清理同目录所有 ``.openhive-word-`` 临时文件。

临时文件与目标同目录，失败时目标文件不出现、不留半成品。
"""

import json
import os
import subprocess
import sys
import tempfile

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Mm, Pt

PAGE_WIDTH = Mm(210)
PAGE_HEIGHT = Mm(297)
TABLE_FONT_NAME = "仿宋_GB2312"
TABLE_LATIN_FONT = "Times New Roman"
TABLE_FONT_SIZE = Pt(14)
TIMEOUT_SECONDS = 120
TEMP_PREFIX = ".openhive-word-"
STDERR_TAIL = 500

HELPER_ENV = {
    "md_to_word": "OPENHIVE_MD_TO_WORD",
    "docx_formatter": "OPENHIVE_DOCX_FORMATTER",
}
HELPER_RELATIVE = {
    "md_to_word": ("md-to-word", "scripts", "md_to_word.py"),
    "docx_formatter": ("word-format-proofread", "scripts", "docx_formatter.py"),
}


class WordHelperMissing(Exception):
    """缺少 Word 辅助脚本；``paths`` 为缺失的期望路径。"""

    code = "WORD_HELPER_MISSING"

    def __init__(self, paths):
        self.paths = list(paths)
        super().__init__("缺少 Word 辅助脚本：" + "；".join(self.paths))


class WordExportError(Exception):
    """Word 导出失败；message 含 helper 名与 stderr 尾，或失败原因。"""

    code = "WORD_EXPORT_FAILED"

    def __init__(self, helper, stderr=None, returncode=None, message=None):
        self.helper = helper
        self.stderr = stderr or ""
        if message is None:
            tail = self.stderr.strip()[-STDERR_TAIL:]
            if returncode is None:
                message = "%s 执行失败：%s" % (helper, tail)
            else:
                message = "%s 执行失败（退出码 %s）：%s" % (helper, returncode, tail)
        super().__init__(message)


def _skills_root():
    """``scripts/lib/word_export.py`` 上溯三层：lib → scripts → case-staff → skills。"""
    return os.path.abspath(
        os.path.join(os.path.dirname(__file__), os.pardir, os.pardir, os.pardir)
    )


def locate_helpers(md_to_word=None, docx_formatter=None):
    """逐个解析 helper 的实际路径；任一缺失抛 :class:`WordHelperMissing`。"""
    explicit = {"md_to_word": md_to_word, "docx_formatter": docx_formatter}
    root = _skills_root()
    resolved = {}
    missing = []
    for name, parts in HELPER_RELATIVE.items():
        candidates = []
        if explicit[name]:
            candidates.append(explicit[name])
        environment = os.environ.get(HELPER_ENV[name])
        if environment:
            candidates.append(environment)
        candidates.append(os.path.join(root, *parts))
        for candidate in candidates:
            if os.path.isfile(candidate):
                resolved[name] = candidate
                break
        else:
            for candidate in candidates:
                if candidate not in missing:
                    missing.append(candidate)
    if missing:
        raise WordHelperMissing(missing)
    return resolved


def _temp_path(directory, suffix):
    descriptor, path = tempfile.mkstemp(
        prefix=TEMP_PREFIX, suffix=suffix, dir=directory
    )
    os.close(descriptor)
    return path


def _run_helper(command, helper):
    environment = dict(os.environ)
    environment["PYTHONIOENCODING"] = "utf-8"
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=TIMEOUT_SECONDS,
            env=environment,
        )
    except subprocess.TimeoutExpired as exc:
        raise WordExportError(helper, "超时（%s 秒）" % TIMEOUT_SECONDS) from exc
    if completed.returncode != 0:
        raise WordExportError(helper, completed.stderr, completed.returncode)


def _unverifiable_warning(reason):
    return {
        "code": "FONT_FALLBACK",
        "message": "字体回退：无法核验（%s）" % reason,
    }


def _font_warnings(report_path):
    """读 ``resolved_fonts``（真实形状 ``{角色: {"used", "installed"}}``）。

    报告缺失 / 不可解析 / 形状不符一律 fail-closed：产一条「无法核验」，
    不静默放过。
    """
    try:
        with open(report_path, "r", encoding="utf-8") as handle:
            report = json.load(handle)
    except (OSError, ValueError) as exc:
        return [_unverifiable_warning(exc)]
    if not isinstance(report, dict):
        return [_unverifiable_warning("报告不是 JSON 对象")]
    fonts = report.get("resolved_fonts")
    if not isinstance(fonts, dict):
        return [_unverifiable_warning("resolved_fonts 不是对象")]
    warnings = []
    for role, entry in fonts.items():
        if not isinstance(role, str) or not isinstance(entry, dict):
            return [_unverifiable_warning("resolved_fonts 条目形状不符：%s" % role)]
        if not isinstance(entry.get("installed"), bool):
            return [
                _unverifiable_warning(
                    "resolved_fonts[%s].installed 不是布尔值" % role
                )
            ]
        if entry.get("installed") is False:
            warnings.append(
                {
                    "code": "FONT_FALLBACK",
                    "message": "字体回退：%s 使用 %s（未检测到安装）"
                    % (role, entry.get("used")),
                }
            )
    return warnings


def _postprocess(source, target):
    document = Document(source)
    for section in document.sections:
        section.page_width = PAGE_WIDTH
        section.page_height = PAGE_HEIGHT
    for table in document.tables:
        for row_index, row in enumerate(table.rows):
            for cell in row.cells:
                for paragraph in cell.paragraphs:
                    for run in paragraph.runs:
                        # 西文/数字走 ascii/hAnsi（Times New Roman），中文走
                        # eastAsia（仿宋_GB2312）——FR-022 的两条硬指标。
                        run.font.name = TABLE_LATIN_FONT
                        run.font.size = TABLE_FONT_SIZE
                        run._element.get_or_add_rPr().get_or_add_rFonts().set(
                            qn("w:eastAsia"), TABLE_FONT_NAME
                        )
                        if row_index == 0:
                            run.bold = True
                    if row_index == 0:
                        paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
    document.save(target)


def export_docx(md_path, title, out_path, *, md_to_word=None, docx_formatter=None):
    """把 ``md_path`` 导出为 ``out_path``，返回告警列表（``{code, message}``）。

    ``out_path`` 的父目录必须已存在；目录不存在或不可写时抛
    :class:`WordExportError`（message 含目标目录），不会新建目录。
    """
    helpers = locate_helpers(md_to_word, docx_formatter)
    directory = os.path.dirname(os.path.abspath(out_path))
    temporary = []
    try:
        try:
            intermediate = _temp_path(directory, ".docx")
            temporary.append(intermediate)
            formatted = _temp_path(directory, ".docx")
            temporary.append(formatted)
            report = _temp_path(directory, ".json")
            temporary.append(report)
            postprocessed = _temp_path(directory, ".docx")
            temporary.append(postprocessed)
        except OSError as exc:
            raise WordExportError(
                directory,
                message="无法在目标目录 %s 创建临时文件：%s" % (directory, exc),
            ) from exc

        _run_helper(
            [sys.executable, helpers["md_to_word"], md_path, intermediate],
            helpers["md_to_word"],
        )
        # 契约 person-report-format.md §3.1：① md_to_word → ② 适配层（表格字体 +
        # A4）→ ③ docx_formatter。适配层必须在 formatter 之前，否则 formatter
        # 的版式输出会被后处理覆盖。
        _postprocess(intermediate, postprocessed)
        command = [
            sys.executable,
            helpers["docx_formatter"],
            "format",
            postprocessed,
            "-o",
            formatted,
        ]
        if title:
            command.extend(["--title", title])
        command.extend(["--report", report])
        _run_helper(command, helpers["docx_formatter"])

        warnings = _font_warnings(report)
        os.replace(formatted, out_path)
        return warnings
    finally:
        for path in temporary:
            try:
                os.unlink(path)
            except OSError:
                pass
