"""读取并校验 ``.kb-schema.md``（contracts/skill-cli.md §0.5）。

登记与缓存脚本都必须先过这道闸：文件缺失报 ``schema_missing``，
JSON 非法 / 版本不是 1 / limits 不是正整数报 ``schema_invalid``。
只依赖 Python 标准库。
"""

import json
import os
import re

from . import constants, fsops

JSON_BLOCK_RE = re.compile(
    r"```json[ \t]*\r?\n(?P<body>.*?)\r?\n```", re.DOTALL
)
ALIAS_HEADING = "## 别名表"
PLACEHOLDER_CELL = "（待填写）"
HEADING_RE = re.compile(r"^#{1,6}\s")
SEPARATOR_CELL_RE = re.compile(r"^:?-{3,}:?$")


class SchemaError(Exception):
    """``.kb-schema.md`` 缺失或结构非法。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _read_content(root):
    """读取 ``.kb-schema.md`` 文本；缺失/非 UTF-8 抛 :class:`SchemaError`。"""
    target = fsops.resolve_within(root, ".kb-schema.md")
    if not os.path.isfile(target):
        raise SchemaError("schema_missing", "找不到 .kb-schema.md，请先运行 init_kb.py")
    with open(target, "rb") as handle:
        raw = handle.read()
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise SchemaError(
            "schema_invalid", ".kb-schema.md 不是 UTF-8 编码：%s" % error
        )


def load(root):
    """返回 ``(limits, units)``；不合法时抛 :class:`SchemaError`。"""
    content = _read_content(root)
    match = JSON_BLOCK_RE.search(content)
    if match is None:
        raise SchemaError("schema_invalid", ".kb-schema.md 缺少 json 代码块")
    try:
        payload = json.loads(match.group("body"))
    except ValueError as error:
        raise SchemaError("schema_invalid", ".kb-schema.md 的 json 无法解析：%s" % error)
    if not isinstance(payload, dict):
        raise SchemaError("schema_invalid", ".kb-schema.md 的 json 顶层必须是对象")
    if payload.get("kb_schema_version") != constants.SCHEMA_VERSION:
        raise SchemaError(
            "schema_invalid",
            "不支持的 kb_schema_version：%r" % (payload.get("kb_schema_version"),),
        )

    merged = dict(constants.SCHEMA_LIMITS)
    limits = payload.get("limits")
    if not isinstance(limits, dict):
        raise SchemaError("schema_invalid", ".kb-schema.md 缺少 limits 对象")
    for key, value in limits.items():
        if key not in merged:
            continue  # 未知键前向兼容
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            raise SchemaError(
                "schema_invalid", "limits.%s 必须是正整数：%r" % (key, value)
            )
        merged[key] = value

    units = payload.get("units", [])
    if units is None:
        units = []
    if not isinstance(units, list) or any(
        not isinstance(unit, str) for unit in units
    ):
        raise SchemaError("schema_invalid", ".kb-schema.md 的 units 必须是字符串列表")
    return merged, [unit for unit in units if unit]


def load_aliases(root):
    """读取 ``## 别名表``，返回 ``(aliases, warnings)``。

    ``aliases`` 是 ``{别名: 规范名}``；别名与规范名都参与检索（data-model §2）。
    缺该小节视为无别名（不是错误）；表格行去掉首尾 ``|`` 后必须恰好有 2 个
    非空单元格，否则跳过并在 ``warnings`` 里记 ``alias_row_invalid``。
    表头（``别名`` / ``规范名``）与分隔行（``---``）不算数据行。
    初始化模板的占位行 ``（待填写）`` 整行跳过；重复别名（大小写不敏感）
    首次出现生效，其余记 ``alias_duplicate`` warning（含行号与词条），不中断查询。
    """
    content = _read_content(root)
    lines = content.splitlines()
    start = None
    for offset, line in enumerate(lines):
        if line.strip() == ALIAS_HEADING:
            start = offset + 1
            break
    if start is None:
        return {}, []

    aliases = {}
    seen = set()
    warnings = []
    for offset in range(start, len(lines)):
        stripped = lines[offset].strip()
        if HEADING_RE.match(stripped):
            break
        if not stripped.startswith("|"):
            continue
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        filled = [cell for cell in cells if cell]
        if filled == ["别名", "规范名"]:
            continue
        if filled and all(SEPARATOR_CELL_RE.fullmatch(cell) for cell in filled):
            continue
        if len(filled) != 2:
            warnings.append(
                {
                    "code": "alias_row_invalid",
                    "path": ".kb-schema.md",
                    "message": "别名表第 %d 行不是 2 个非空单元格，已跳过：%r"
                    % (offset + 1, stripped),
                }
            )
            continue
        alias, canonical = filled
        if alias == PLACEHOLDER_CELL or canonical == PLACEHOLDER_CELL:
            continue  # 初始化模板占位行
        key = alias.casefold()
        if key in seen:
            warnings.append(
                {
                    "code": "alias_duplicate",
                    "path": ".kb-schema.md",
                    "message": "别名表第 %d 行的别名 %r 重复，已忽略（首次出现生效）"
                    % (offset + 1, alias),
                }
            )
            continue
        seen.add(key)
        aliases[alias] = canonical
    return aliases, warnings
