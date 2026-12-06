"""T008 合成夹具：最小 docx / xlsx / html / pdf / 坏 zip（FR-012、FR-015、FR-016）。

只用 Python 标准库；构建函数返回 ``bytes``，``write_bytes`` 负责按调用方给的
绝对路径落盘。夹具刻意保持「最小但结构正确」：docx 只含本技能会读的
``word/document.xml`` 等部件，xlsx 含 workbook / rels / sharedStrings / worksheets。
"""

import argparse
import io
import json
import os
import zipfile
from xml.sax.saxutils import escape

# 段落内的特殊标记：``w:tab`` / ``w:br``（Builder 专用，不是文本）。
TAB = object()
BR = object()

DOCX_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XLSX_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
XLSX_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

DOCX_CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" '
    'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" '
    'ContentType="application/vnd.openxmlformats-officedocument.'
    'wordprocessingml.document.main+xml"/>'
    "</Types>"
)

DOCX_ROOT_RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<Relationships xmlns="%s">'
    '<Relationship Id="rId1" '
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
    'officeDocument" Target="word/document.xml"/>'
    "</Relationships>" % PKG_REL_NS
)


def _xml_text(value):
    return escape(str(value))


def _run_segment(segment):
    if segment is TAB:
        return "<w:tab/>"
    if segment is BR:
        return "<w:br/>"
    return '<w:t xml:space="preserve">%s</w:t>' % _xml_text(segment)


def _paragraph_xml(paragraph):
    segments = [paragraph] if isinstance(paragraph, str) else list(paragraph)
    runs = "".join(_run_segment(segment) for segment in segments)
    return "<w:p><w:r>%s</w:r></w:p>" % runs


def _table_xml(table):
    rows = []
    for row in table:
        cells = "".join(
            "<w:tc>%s</w:tc>" % _paragraph_xml(str(cell)) for cell in row
        )
        rows.append("<w:tr>%s</w:tr>" % cells)
    return "<w:tbl>%s</w:tbl>" % "".join(rows)


def build_docx(paragraphs=None, table=None, sdt=None):
    """构建最小 docx。

    ``paragraphs``：元素为 ``str``（整段文本）或 ``list``（混排 ``str`` / ``TAB`` /
    ``BR``）；``table``：二维列表，每格一个字符串；``sdt``：内容控件包装
    ``{"paragraphs": [...], "table": [...]}``，用于验证 ``w:sdt/w:sdtContent``。
    """
    parts = [_paragraph_xml(paragraph) for paragraph in (paragraphs or [])]
    if table:
        parts.append(_table_xml(table))
    if sdt:
        inner = [_paragraph_xml(paragraph) for paragraph in (sdt.get("paragraphs") or [])]
        if sdt.get("table"):
            inner.append(_table_xml(sdt["table"]))
        parts.append(
            '<w:sdt><w:sdtPr><w:tag w:val="fixture"/></w:sdtPr>'
            "<w:sdtContent>%s</w:sdtContent></w:sdt>" % "".join(inner)
        )
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:document xmlns:w="%s"><w:body>%s<w:sectPr/></w:body></w:document>'
        % (DOCX_NS, "".join(parts))
    )
    return build_zip(
        {
            "[Content_Types].xml": DOCX_CONTENT_TYPES,
            "_rels/.rels": DOCX_ROOT_RELS,
            "word/document.xml": document,
        }
    )


def _column_letter(index):
    letters = ""
    while index > 0:
        index, remainder = divmod(index - 1, 26)
        letters = chr(ord("A") + remainder) + letters
    return letters


def _sheet_name_attr(name):
    return escape(str(name), {'"': "&quot;"})


DEFAULT_XLSX_SHEETS = (
    {
        "name": "Sheet1",
        "rows": [["姓名", "年龄", "金额"], ["张三", 30, 1000.5]],
    },
    {
        "name": "Sheet2",
        "rows": [["项目", "值"], ["甲", "乙"]],
    },
)


def build_xlsx(sheets=None):
    """构建最小 xlsx（workbook + rels + sharedStrings + worksheets）。

    ``sheets``：``[{"name": str, "rows": [[值, ...], ...]}, ...]``；数值写成数值
    单元格，其余写成共享字符串单元格。
    """
    sheets = list(sheets) if sheets is not None else [
        {"name": sheet["name"], "rows": [list(row) for row in sheet["rows"]]}
        for sheet in DEFAULT_XLSX_SHEETS
    ]
    shared = []
    shared_index = {}

    def shared_id(value):
        text = str(value)
        if text not in shared_index:
            shared_index[text] = len(shared)
            shared.append(text)
        return shared_index[text]

    sheet_parts = []
    relationships = []
    for sheet_number, sheet in enumerate(sheets, 1):
        rows = []
        for row_number, row in enumerate(sheet["rows"], 1):
            cells = []
            for column_number, value in enumerate(row, 1):
                reference = "%s%d" % (_column_letter(column_number), row_number)
                if isinstance(value, dict):
                    kind = value.get("type")
                    if kind == "inlineStr":
                        cells.append(
                            '<c r="%s" t="inlineStr"><is><t>%s</t></is></c>'
                            % (reference, _xml_text(value.get("value", "")))
                        )
                    elif kind == "str":
                        cells.append(
                            '<c r="%s" t="str"><v>%s</v></c>'
                            % (reference, _xml_text(value.get("value", "")))
                        )
                    else:
                        raise ValueError("未知单元格类型：%r" % (kind,))
                elif isinstance(value, (int, float)) and not isinstance(value, bool):
                    cells.append('<c r="%s"><v>%s</v></c>' % (reference, value))
                else:
                    cells.append(
                        '<c r="%s" t="s"><v>%d</v></c>'
                        % (reference, shared_id(value))
                    )
            rows.append('<row r="%d">%s</row>' % (row_number, "".join(cells)))
        sheet_parts.append(
            (
                "xl/worksheets/sheet%d.xml" % sheet_number,
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                '<worksheet xmlns="%s"><sheetData>%s</sheetData></worksheet>'
                % (XLSX_NS, "".join(rows)),
            )
        )
        relationships.append(
            '<Relationship Id="rId%d" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
            'relationships/worksheet" Target="worksheets/sheet%d.xml"/>'
            % (sheet_number, sheet_number)
        )

    sheet_definitions = "".join(
        '<sheet name="%s" sheetId="%d" r:id="rId%d"/>'
        % (_sheet_name_attr(sheet["name"]), number, number)
        for number, sheet in enumerate(sheets, 1)
    )
    workbook = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<workbook xmlns="%s" xmlns:r="%s"><sheets>%s</sheets></workbook>'
        % (XLSX_NS, XLSX_R_NS, sheet_definitions)
    )
    shared_strings = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<sst xmlns="%s" count="%d" uniqueCount="%d">%s</sst>'
        % (
            XLSX_NS,
            len(shared),
            len(shared),
            "".join(
                "<si><t>%s</t></si>" % _xml_text(text) for text in shared
            ),
        )
    )
    workbook_relationships = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="%s">%s<Relationship Id="rIdS" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
        'relationships/sharedStrings" Target="sharedStrings.xml"/>'
        "</Relationships>" % (PKG_REL_NS, "".join(relationships))
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" '
        'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.'
        'spreadsheetml.sheet.main+xml"/>'
        "</Types>"
    )

    members = {
        "[Content_Types].xml": content_types,
        "_rels/.rels": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            '<Relationships xmlns="%s">'
            '<Relationship Id="rId1" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
            'relationships/officeDocument" Target="xl/workbook.xml"/>'
            "</Relationships>" % PKG_REL_NS
        ),
        "xl/workbook.xml": workbook,
        "xl/_rels/workbook.xml.rels": workbook_relationships,
        "xl/sharedStrings.xml": shared_strings,
    }
    for path, content in sheet_parts:
        members[path] = content
    return build_zip(members)


def build_zip(members):
    """把 ``{zip 内路径: str|bytes}`` 打包成 bytes（ZIP_DEFLATED）。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in members.items():
            if isinstance(content, str):
                content = content.encode("utf-8")
            archive.writestr(name, content)
    return buffer.getvalue()


def build_html(
    title="测试标题",
    paragraphs=None,
    script="var secret = 1;",
    style="p { color: red; }",
):
    """构建含 ``script`` / ``style`` 的 HTML 片段（正文实体保持原样）。"""
    paragraphs = paragraphs or ["第一段 &amp; 实体", "第二段"]
    body = "".join("<p>%s</p>" % paragraph for paragraph in paragraphs)
    return (
        "<!doctype html>\n<html><head><meta charset=\"utf-8\">"
        "<title>%s</title><style>%s</style><script>%s</script></head>"
        "<body><h1>%s</h1>%s</body></html>"
        % (_xml_text(title), style, script, _xml_text(title), body)
    ).encode("utf-8")


def build_md(text="# 测试标题\n正文第一段\n"):
    return text.encode("utf-8")


def build_txt(text="第一行\n第二行\n", encoding="utf-8"):
    return text.encode(encoding)


def build_gbk_txt(text="中文内容\n"):
    return text.encode("gbk")


def build_utf16le_txt(text="plain text"):
    """UTF-16LE（无 BOM）：ASCII 内容在 UTF-8 下合法但夹 NUL，应被二进制闸拒绝。"""
    return text.encode("utf-16-le")


def inline_cell(value):
    """xlsx ``t="inlineStr"`` 单元格。"""
    return {"type": "inlineStr", "value": value}


def str_cell(value):
    """xlsx ``t="str"``（公式字符串结果）单元格。"""
    return {"type": "str", "value": value}


def build_csv(text="姓名,年龄\n张三,30\n"):
    return text.encode("utf-8")


def build_pdf():
    """最小 PDF 文件头（本技能只记元数据，不解析正文）。"""
    return (
        b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"
        b"trailer\n<< /Root 1 0 R >>\n%%EOF\n"
    )


def bad_zip_bytes():
    return b"not a zip file"


def write_bytes(path, data):
    """按绝对路径写 bytes，自动建父目录。"""
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(data)
    return path


QUICKSTART_DOCS = (
    ("通知.docx", lambda: build_docx(["关于做好反诈宣传工作的通知", "请各单位做好反诈宣传工作。"])),
    ("统计.xlsx", build_xlsx),
    ("简报.md", lambda: build_md("# 工作简报\n本周反诈宣传有序推进。\n")),
    ("扫描.pdf", build_pdf),
)

QUICKSTART_SYNTHESIS = {
    "title": "反诈工作汇编",
    "format": "report",
    "confirm_sources": True,
    "sources": ["台账.tsv"],
    "sections": {
        "来源集": "补充说明：来源为台账登记的通知。",
        "正文": "- 要求各单位做好反诈宣传工作。",
        "待核实": "无",
    },
}

QUICKSTART_SESSION = {
    "title": "一次会话结晶",
    "confirm_summary": True,
    "sources": ["台账.tsv"],
    "sections": {
        "背景": "围绕反诈宣传工作整理材料。",
        "核心洞见": "- 反诈宣传需要各警种协同。",
        "关键决策与原因": "- 先汇编上级通知，再形成工作简报。",
        "出处": "- 台账.tsv",
        "后续": "补充本年度宣传数据。",
    },
}


def write_quickstart_fixtures(docs_dir, json_dir):
    """把 quickstart 需要的 6 个夹具写到两个目录，返回绝对路径列表。

    - ``docs_dir``：``通知.docx`` / ``统计.xlsx`` / ``简报.md`` / ``扫描.pdf``；
    - ``json_dir``：``synthesis-min.json`` / ``session-min.json``。

    内容全部由本模块的内存构造器生成（不提交二进制夹具）。PDF 只要求是最小
    合法占位；登记阶段只记录元数据，不解析正文。
    """
    os.makedirs(docs_dir, exist_ok=True)
    os.makedirs(json_dir, exist_ok=True)
    paths = []
    for name, builder in QUICKSTART_DOCS:
        paths.append(write_bytes(os.path.join(docs_dir, name), builder()))
    for name, payload in (
        ("synthesis-min.json", QUICKSTART_SYNTHESIS),
        ("session-min.json", QUICKSTART_SESSION),
    ):
        paths.append(
            write_bytes(
                os.path.join(json_dir, name),
                (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode(
                    "utf-8"
                ),
            )
        )
    return paths


def _main(argv=None):
    parser = argparse.ArgumentParser(
        description="生成 quickstart 夹具（docx/xlsx/md/pdf + 汇编/结晶 JSON）"
    )
    parser.add_argument("--docs-dir", required=True, help="文档夹具输出目录")
    parser.add_argument("--json-dir", required=True, help="JSON 夹具输出目录")
    args = parser.parse_args(argv)
    for path in write_quickstart_fixtures(args.docs_dir, args.json_dir):
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
