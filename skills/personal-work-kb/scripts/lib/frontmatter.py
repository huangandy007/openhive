"""Wiki 页面 frontmatter 的解析与渲染（contracts/ledger-and-files.md §6.1）。

只支持文档写明的 YAML 子集，不依赖 PyYAML：

- 键：``^[a-z][a-z0-9_]*$``；
- 值：标量、``[a, b]`` 内联数组、``- item`` 块数组（只一层）；
- 标量含冒号/引号/首尾空白等需要保护时用双引号（``"..."``）；
- 不支持嵌套对象、多行字符串、锚点；任何越界写法抛 :class:`FrontmatterError`。

:func:`parse` 接收整份文档并返回 ``(values, body)``；:func:`render` 只渲染
frontmatter 块（以 ``---`` 起始并闭合，末尾带换行）。create_page 与 T015 的
页面写入必须复用本模块，不得另写第二套解析器。

只依赖 Python 标准库。
"""

import re

KEY_RE = re.compile(r"^[a-z][a-z0-9_]*$")
_BLOCK_ITEM_PREFIX = "  - "
# 需要引号的字符：冒号（含全角）、井号、引号、反斜杠，以及 YAML 行首敏感字符。
_QUOTE_CHARS = (":", "：", "#", '"', "\\")
_QUOTE_PREFIXES = ("-", "?", "[", "]", "{", "}", "!", "&", "*", "|", ">", "@", "`", "%", ",")


class FrontmatterError(ValueError):
    """frontmatter 不符合受支持子集。"""


def _unescape(raw):
    result = []
    position = 0
    while position < len(raw):
        character = raw[position]
        if character == "\\" and position + 1 < len(raw):
            result.append(raw[position + 1])
            position += 2
            continue
        result.append(character)
        position += 1
    return "".join(result)


def _parse_scalar(raw):
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        return _unescape(raw[1:-1])
    if raw == "true":
        return True
    if raw == "false":
        return False
    return raw


def _parse_inline(raw):
    inner = raw[1:-1].strip()
    if not inner:
        return []
    return [_parse_scalar(part.strip()) for part in inner.split(",")]


def _parse_value_line(line):
    """把 ``key: value`` 拆成 ``(key, raw_value)`` 并校验键。"""
    if ":" not in line:
        raise FrontmatterError("frontmatter 行缺少冒号：%r" % line)
    key, _, raw = line.partition(":")
    key = key.strip()
    if not KEY_RE.match(key):
        raise FrontmatterError("frontmatter 键不合法：%r" % key)
    return key, raw.strip()


def parse(text):
    """解析整份文档，返回 ``(values, body)``。

    ``body`` 是闭合 ``---`` 之后的原文（保留其后的空行与末尾换行）。
    """
    if not isinstance(text, str):
        raise FrontmatterError("frontmatter 输入必须是字符串")
    # 容忍 CRLF 页：解析前统一成 LF（渲染仍只输出 LF）。
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    if not lines or lines[0].lstrip("﻿") != "---":
        raise FrontmatterError("frontmatter 必须以单独一行 --- 开头")
    values = {}
    position = 1
    while position < len(lines):
        line = lines[position]
        if line == "---":
            body = "\n".join(lines[position + 1:])
            return values, body
        if not line.strip():
            raise FrontmatterError("frontmatter 不允许空行：第 %d 行" % (position + 1))
        if line.startswith(_BLOCK_ITEM_PREFIX):
            raise FrontmatterError(
                "块数组项必须跟在键后：第 %d 行 %r" % (position + 1, line)
            )
        if line[0] in (" ", "\t"):
            raise FrontmatterError("不支持嵌套结构：第 %d 行 %r" % (position + 1, line))
        key, raw = _parse_value_line(line)
        if key in values:
            raise FrontmatterError("frontmatter 键重复：%r" % key)
        if raw.startswith("[") and raw.endswith("]"):
            values[key] = _parse_inline(raw)
            position += 1
            continue
        if raw == "":
            items = []
            cursor = position + 1
            while cursor < len(lines) and lines[cursor].startswith(_BLOCK_ITEM_PREFIX):
                items.append(_parse_scalar(lines[cursor][len(_BLOCK_ITEM_PREFIX):].strip()))
                cursor += 1
            values[key] = items if items else ""
            position = cursor
            continue
        values[key] = _parse_scalar(raw)
        position += 1
    raise FrontmatterError("frontmatter 未闭合（缺结尾 ---）")


def parse_frontmatter(text):
    """只取 frontmatter 字典（忽略正文）。"""
    return parse(text)[0]


def _needs_quote(text):
    if text == "" or text != text.strip():
        return True
    if text in ("true", "false", "null", "~"):
        return True
    if any(character in text for character in _QUOTE_CHARS):
        return True
    return text[0] in _QUOTE_PREFIXES


def _render_scalar(value):
    if value is None:
        text = ""
    elif isinstance(value, str):
        text = value
    else:
        text = str(value)
    if "\n" in text or "\r" in text:
        raise FrontmatterError("标量不得含换行：%r" % text)
    if not _needs_quote(text):
        return text
    escaped = text.replace("\\", "\\\\").replace('"', '\\"')
    return '"%s"' % escaped


def render(values):
    """把字典渲染成 frontmatter 块（``---`` 起始并闭合，末尾带换行）。"""
    if not isinstance(values, dict):
        raise FrontmatterError("frontmatter 顶层必须是字典")
    lines = ["---"]
    for key, value in values.items():
        if not isinstance(key, str) or not KEY_RE.match(key):
            raise FrontmatterError("frontmatter 键不合法：%r" % (key,))
        if isinstance(value, bool):
            lines.append("%s: %s" % (key, "true" if value else "false"))
        elif isinstance(value, list):
            if not value:
                lines.append("%s: []" % key)
                continue
            lines.append("%s:" % key)
            for item in value:
                lines.append(_BLOCK_ITEM_PREFIX + _render_scalar(item))
        else:
            lines.append("%s: %s" % (key, _render_scalar(value)))
    lines.append("---")
    return "\n".join(lines) + "\n"


def render_document(values, body):
    """渲染整份文档：frontmatter 块 + 一个空行 + 正文。"""
    return render(values) + "\n" + body
