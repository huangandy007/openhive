"""正文抽取原语（FR-012 / FR-015 / FR-016，research D4）。

- docx：``zipfile`` 读 ``word/document.xml``，``w:tab`` → ``\\t``、``w:br`` →
  ``\\n``、段落结束 → ``\\n``，表格按行转 TSV；
- xlsx：``xl/workbook.xml`` 取表名与顺序，``xl/sharedStrings.xml`` 取共享字符串，
  ``xl/worksheets/*.xml`` 取单元格；按 ``limits`` 截断并返回 warning；
- html：标准库 ``html.parser``，跳过 ``script/style``，块标签换行、实体解码；
- md/txt/csv：UTF-8 优先、GBK 回退；
- pdf：不抽正文（由 CLI 直接返回元数据）。

只依赖 Python 标准库。解压上限在**读取任何成员之前**检查（``unzip_too_large``）。
"""

import html.parser
import io
import os
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile

from . import constants

TITLE_MAX_CHARS = 80
MARKDOWN_HEADING_RE = re.compile(r"^#{1,6}\s*")

# 二进制闸（移植 case-text.ts:45-58 的 ``怀疑二进制``）：
# NUL 立即判二进制；其余控制字符（除 \t \n \r）按比例判，> 1% 才拒绝，
# 单个 \f 的老日志不应被误杀。
BINARY_CONTROL_RATIO = 0.01

# 扩展名表的唯一出处是 constants（lint 与抽取共用，避免两套白名单）。
FORMAT_BY_EXTENSION = constants.FORMAT_BY_EXTENSION

BLOCK_TAGS = frozenset(
    {
        "address",
        "article",
        "aside",
        "blockquote",
        "br",
        "dd",
        "div",
        "dl",
        "dt",
        "fieldset",
        "figcaption",
        "figure",
        "footer",
        "form",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "header",
        "hr",
        "li",
        "main",
        "nav",
        "ol",
        "p",
        "pre",
        "section",
        "table",
        "tbody",
        "td",
        "tfoot",
        "th",
        "thead",
        "tr",
        "ul",
    }
)


class ExtractError(ValueError):
    """抽取失败；``code`` 对应 contracts/skill-cli.md §2 的错误码。"""

    def __init__(self, code, message):
        super().__init__("%s: %s" % (code, message))
        self.code = code
        self.message = message


def detect_format(path):
    """按扩展名返回格式名；``None`` 表示不支持。"""
    extension = os.path.splitext(path)[1].lower()
    return FORMAT_BY_EXTENSION.get(extension)


def filename_stem(path):
    """文件名去扩展名（标题回退值）。"""
    return os.path.splitext(os.path.basename(path))[0]


def _looks_binary(text):
    """NUL 或控制字符比例 > 1% 视为二进制（case-text.ts:50-58）。"""
    controls = 0
    for character in text:
        code = ord(character)
        if code == 0:
            return True
        if code < 0x20 and character not in ("\t", "\n", "\r"):
            controls += 1
    return controls > 0 and controls / len(text) > BINARY_CONTROL_RATIO


def decode_text(data):
    """UTF-8（含 BOM）优先、GBK 回退；疑似二进制或都失败抛 ``encoding_failed``。"""
    for encoding in ("utf-8-sig", "gbk"):
        try:
            text = data.decode(encoding)
        except UnicodeDecodeError:
            continue
        if _looks_binary(text):
            raise ExtractError(
                "encoding_failed",
                "文本疑似二进制或编码不支持（含 NUL 或控制字符比例过高），"
                "请另存为 UTF-8 后再登记",
            )
        return text
    raise ExtractError("encoding_failed", "文本既不是 UTF-8 也不是 GBK 编码")


def _normalize(text):
    return text.replace("\r\n", "\n").replace("\r", "\n").strip()


def _collapse_lines(raw):
    lines = [
        line.strip()
        for line in raw.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    ]
    return "\n".join(line for line in lines if line)


def title_hint_from_text(text, path):
    """首个非空行 ≤ 80 字；Markdown（``.md``）去掉行首标题标记，其余格式保留原文。

    没有非空行则回退文件名去扩展名。
    """
    is_markdown = os.path.splitext(path)[1].lower() == ".md"
    for line in text.splitlines():
        stripped = line.strip()
        candidate = (
            MARKDOWN_HEADING_RE.sub("", stripped).strip() if is_markdown else stripped
        )
        if candidate:
            return candidate[:TITLE_MAX_CHARS]
    return filename_stem(path)


# ---------------------------------------------------------------------------
# zip / XML 公共件
# ---------------------------------------------------------------------------


def _local_name(tag):
    if not isinstance(tag, str):
        return ""
    return tag.rsplit("}", 1)[-1]


def _children(element, name):
    if element is None:
        return []
    return [child for child in list(element) if _local_name(child.tag) == name]


def _child(element, name):
    for child in _children(element, name):
        return child
    return None


def _descendants(element, name):
    if element is None:
        return []
    return [node for node in element.iter() if _local_name(node.tag) == name]


def _open_zip(data, invalid_code):
    try:
        return zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError, ValueError) as error:
        raise ExtractError(invalid_code, "不是有效的 Office 压缩包：%s" % error)


def _check_unzip_bytes(archive, limits):
    total = sum(info.file_size for info in archive.infolist())
    limit = limits.get("max_unzip_bytes")
    if isinstance(limit, int) and total > limit:
        raise ExtractError(
            "unzip_too_large",
            "解压后 %d 字节，超过上限 %d 字节" % (total, limit),
        )


def _read_member(archive, name, invalid_code):
    try:
        return archive.read(name)
    except KeyError:
        raise ExtractError(invalid_code, "压缩包缺少 %s" % name)
    except (RuntimeError, zipfile.BadZipFile, OSError) as error:
        raise ExtractError(invalid_code, "无法读取 %s：%s" % (name, error))


def _parse_xml(data, invalid_code, label):
    try:
        return ET.fromstring(data)
    except ET.ParseError as error:
        raise ExtractError(invalid_code, "%s 解析失败：%s" % (label, error))


# ---------------------------------------------------------------------------
# docx
# ---------------------------------------------------------------------------


def _paragraph_text(paragraph):
    """按文档顺序映射 ``w:t`` / ``w:tab`` / ``w:br``。"""
    parts = []
    for node in paragraph.iter():
        name = _local_name(node.tag)
        if name == "t":
            parts.append(node.text or "")
        elif name == "tab":
            parts.append("\t")
        elif name in ("br", "cr"):
            parts.append("\n")
    return "".join(parts)


def _cell_text(cell):
    values = []
    for paragraph in _descendants(cell, "p"):
        value = _paragraph_text(paragraph).strip()
        if value:
            values.append(value)
    # 单元格内不能出现制表符/换行，否则 TSV 结构被破坏。
    return " ".join(" ".join(values).split())


def _iter_blocks(element):
    """按文档顺序产出 ``("p", node)`` / ``("tbl", node)``，并下潜内容控件。"""
    for child in list(element) if element is not None else []:
        name = _local_name(child.tag)
        if name == "p":
            yield "p", child
        elif name == "tbl":
            yield "tbl", child
        elif name in ("sdt", "sdtContent"):
            for block in _iter_blocks(child):
                yield block


def extract_docx(data, limits, path):
    """返回 ``(text, title_hint)``。"""
    archive = _open_zip(data, "docx_invalid")
    try:
        _check_unzip_bytes(archive, limits)
        document_xml = _read_member(archive, "word/document.xml", "docx_invalid")
    finally:
        archive.close()

    root = _parse_xml(document_xml, "docx_invalid", "word/document.xml")
    body = _child(root, "body")
    lines = []
    first_paragraph = ""
    for kind, child in _iter_blocks(body):
        if kind == "p":
            value = _paragraph_text(child)
            stripped = value.strip()
            if not first_paragraph and stripped:
                first_paragraph = stripped.splitlines()[0].strip()
            lines.append(value)
        else:  # tbl
            for row in _children(child, "tr"):
                cells = [_cell_text(cell) for cell in _children(row, "tc")]
                lines.append("\t".join(cells))

    text = _normalize("\n".join(lines))
    title = (
        first_paragraph[:TITLE_MAX_CHARS]
        if first_paragraph
        else filename_stem(path)
    )
    return text, title


# ---------------------------------------------------------------------------
# xlsx
# ---------------------------------------------------------------------------


def _relationship_id(element):
    for key, value in element.attrib.items():
        if key.rsplit("}", 1)[-1] == "id":
            return value
    return None


def _sheet_definitions(workbook_root):
    sheets = _child(workbook_root, "sheets")
    definitions = []
    for sheet in _children(sheets, "sheet"):
        name = sheet.get("name") or "Sheet%d" % (len(definitions) + 1)
        definitions.append((name, _relationship_id(sheet)))
    return definitions


def _workbook_relationships(archive):
    try:
        data = archive.read("xl/_rels/workbook.xml.rels")
    except KeyError:
        return {}
    except (RuntimeError, zipfile.BadZipFile, OSError):
        return {}
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return {}
    relationships = {}
    for relationship in list(root):
        if _local_name(relationship.tag) != "Relationship":
            continue
        identifier = relationship.get("Id")
        target = relationship.get("Target")
        if not identifier or not target:
            continue
        if target.startswith("/"):
            member = target.lstrip("/")
        elif target.startswith("xl/"):
            member = target
        else:
            member = posixpath.normpath(posixpath.join("xl", target))
        relationships[identifier] = member
    return relationships


def _shared_strings(archive):
    try:
        data = archive.read("xl/sharedStrings.xml")
    except KeyError:
        return []
    except (RuntimeError, zipfile.BadZipFile, OSError) as error:
        raise ExtractError(
            "xlsx_invalid", "无法读取 xl/sharedStrings.xml：%s" % error
        )
    root = _parse_xml(data, "xlsx_invalid", "xl/sharedStrings.xml")
    values = []
    for item in _children(root, "si"):
        values.append(
            "".join(
                node.text or ""
                for node in item.iter()
                if _local_name(node.tag) == "t"
            )
        )
    return values


def _node_text(element, name):
    child = _child(element, name)
    return (child.text or "") if child is not None else ""


def _cell_value(cell, shared_strings):
    kind = cell.get("t")
    if kind == "s":
        raw = _node_text(cell, "v")
        try:
            return shared_strings[int(raw)]
        except (ValueError, IndexError):
            return ""
    if kind == "inlineStr":
        return "".join(
            node.text or ""
            for node in cell.iter()
            if _local_name(node.tag) == "t"
        )
    return _node_text(cell, "v")


def _column_index(reference):
    letters = "".join(
        character for character in (reference or "") if character.isalpha()
    )
    index = 0
    for character in letters.upper():
        index = index * 26 + (ord(character) - ord("A") + 1)
    return index


def _read_rows(archive, member, shared_strings):
    data = _read_member(archive, member, "xlsx_invalid")
    root = _parse_xml(data, "xlsx_invalid", member)
    sheet_data = _child(root, "sheetData")
    rows = []
    for row_element in _children(sheet_data, "row"):
        values = {}
        for position, cell in enumerate(_children(row_element, "c"), 1):
            column = _column_index(cell.get("r")) or position
            values[column] = _cell_value(cell, shared_strings)
        if values:
            width = max(values)
            rows.append([values.get(index, "") for index in range(1, width + 1)])
        else:
            rows.append([])
    return rows


def _limit(limits, key, default):
    value = limits.get(key, default)
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return default


def _warning(code, path, message):
    return {"code": code, "path": path, "message": message}


def extract_xlsx(data, limits, path):
    """返回 ``(text, title_hint, sheets, warnings)``。"""
    invalid_code = "xlsx_invalid"
    archive = _open_zip(data, invalid_code)
    try:
        _check_unzip_bytes(archive, limits)
        workbook_xml = _read_member(archive, "xl/workbook.xml", invalid_code)
        workbook_root = _parse_xml(
            workbook_xml, invalid_code, "xl/workbook.xml"
        )
        definitions = _sheet_definitions(workbook_root)
        relationships = _workbook_relationships(archive)
        shared_strings = _shared_strings(archive)

        max_sheets = _limit(limits, "max_xlsx_sheets", 8)
        max_rows = _limit(limits, "max_xlsx_rows_per_sheet", 200_000)
        max_sheet_cells = _limit(
            limits, "max_xlsx_sheet_cells", 20_000_000
        )
        max_workbook_cells = _limit(
            limits, "max_xlsx_workbook_cells", 40_000_000
        )

        warnings = []
        selected = definitions[:max_sheets]
        if len(definitions) > max_sheets:
            warnings.append(
                _warning(
                    "xlsx_sheets_truncated",
                    path,
                    "工作表 %d 个，超过上限 %d，已只取前 %d 个"
                    % (len(definitions), max_sheets, max_sheets),
                )
            )

        summaries = []
        sections = []
        workbook_cells = 0
        truncated_rows = False
        truncated_sheet_cells = False
        truncated_workbook_cells = False
        for index, (name, relationship_id) in enumerate(selected):
            member = relationships.get(relationship_id) or (
                "xl/worksheets/sheet%d.xml" % (index + 1)
            )
            raw_rows = _read_rows(archive, member, shared_strings)
            processed = []
            sheet_cells = 0
            stop_workbook = False
            for row in raw_rows:
                if len(processed) >= max_rows:
                    truncated_rows = True
                    break
                if workbook_cells + len(row) > max_workbook_cells:
                    truncated_workbook_cells = True
                    stop_workbook = True
                    break
                if sheet_cells + len(row) > max_sheet_cells:
                    truncated_sheet_cells = True
                    break
                processed.append(row)
                sheet_cells += len(row)
                workbook_cells += len(row)

            cols = max((len(row) for row in processed), default=0)
            summaries.append({"name": name, "rows": len(processed), "cols": cols})
            lines = ["## 工作表：%s（%d 行 × %d 列）" % (name, len(processed), cols)]
            lines.extend("\t".join(row) for row in processed)
            sections.append("\n".join(lines))
            if stop_workbook:
                break
    finally:
        archive.close()

    if truncated_rows:
        warnings.append(
            _warning(
                "xlsx_rows_truncated",
                path,
                "每表行数超过上限 %d，已截断" % max_rows,
            )
        )
    if truncated_sheet_cells:
        warnings.append(
            _warning(
                "xlsx_sheet_cells_truncated",
                path,
                "单表单元格数超过上限 %d，已截断" % max_sheet_cells,
            )
        )
    if truncated_workbook_cells:
        warnings.append(
            _warning(
                "xlsx_workbook_cells_truncated",
                path,
                "全簿单元格数超过上限 %d，已截断" % max_workbook_cells,
            )
        )

    return _normalize("\n".join(sections)), filename_stem(path), summaries, warnings


# ---------------------------------------------------------------------------
# html / 纯文本
# ---------------------------------------------------------------------------


class _HtmlTextExtractor(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self._skip_depth = 0

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag in ("script", "style"):
            self._skip_depth += 1
            return
        if self._skip_depth:
            return
        if tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_startendtag(self, tag, attrs):
        tag = tag.lower()
        if tag in ("script", "style"):
            return
        if self._skip_depth:
            return
        if tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag in ("script", "style"):
            if self._skip_depth:
                self._skip_depth -= 1
            return
        if self._skip_depth:
            return
        if tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._skip_depth:
            self.parts.append(data)


def extract_html(data, path):
    """返回 ``(text, title_hint)``。"""
    parser = _HtmlTextExtractor()
    parser.feed(decode_text(data))
    parser.close()
    text = _collapse_lines("".join(parser.parts))
    return text, title_hint_from_text(text, path)


def extract_plain(data, path):
    """md / txt / csv：解码后只做换行归一与首尾修剪。"""
    text = _normalize(decode_text(data))
    return text, title_hint_from_text(text, path)
