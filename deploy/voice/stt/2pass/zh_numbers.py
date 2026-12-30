"""Chinese numeral -> Arabic numeral normalization for STT final text.

FunASR 1.3.1 ships no ITN module, so the launcher does the smallest useful
part itself. Only spans that are clearly numbers are converted:

- followed by a measure word (47 秒 / 23 分钟 / 2 号楼);
- long enough to carry a magnitude (一百二十三 / 十五万);
- digit-wise years (二〇二三);
- 百分之 / 千分之 / X分之Y ratios.

Idiomatic uses ("一起", "十分", "千万不要", "十四五", "三番五次") are left
alone: converting them would make the text worse, not better.
"""

from __future__ import annotations

import re

_DIGIT = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_SECTION = {"十": 10, "百": 100, "千": 1000}
_BIG = {"万": 10_000, "亿": 100_000_000}
_CHARS = "零〇一二三四五六七八九十百千万亿两"
_MAGNITUDES = "十百千万亿"

_SPAN = re.compile(f"[{_CHARS}]+(?:点[{_CHARS}]+)?")
_PERCENT = re.compile(f"百分之([{_CHARS}]+(?:点[{_CHARS}]+)?)")
_PROMILLE = re.compile(f"千分之([{_CHARS}]+(?:点[{_CHARS}]+)?)")
_FRACTION = re.compile(f"([{_CHARS}]+)分之([{_CHARS}]+)")

# A span followed by one of these is a quantity.
_UNITS = (
    "分钟", "小时", "公里", "千米", "厘米", "毫米", "公斤", "毫升",
    "平方米", "立方米", "秒", "分", "时", "天", "年", "月", "日", "号",
    "个", "次", "位", "名", "人", "岁", "元", "块", "角", "毛", "米",
    "里", "斤", "克", "吨", "升", "度", "倍", "成", "份", "条", "件",
    "台", "辆", "架", "艘", "间", "层", "楼", "户", "家", "所", "张",
    "只", "头", "匹", "支", "根", "颗", "粒", "包", "箱", "瓶", "杯",
    "碗", "盘", "盒", "篇", "页", "章", "节", "段", "句", "字", "行",
    "列", "排", "组", "队", "班", "届", "期", "场", "局", "起", "宗",
    "笔", "步", "亩", "顷", "周", "季", "点", "把", "批", "项", "款",
    "多", "余", "来",
)

# Approximations and idioms where a numeral is not a quantity. A match that
# starts where one of these starts is left untouched.
_IDIOMS = (
    # adverbial / fixed compounds
    "十分", "千万", "万万", "万一", "一模一样", "一五一十", "三番五次",
    "九牛一毛", "一把手", "一把抓", "一家人", "一行人", "一路",
    "一点儿", "一点点", "一点也", "一点都", "一点不", "一点没", "一一",
    # approximate counts (十几个 / 数十人 / 七八十岁)
    "十几", "几十", "几百", "几千", "几万", "数十", "数百", "数千", "数万",
    "一两", "二三", "三四", "三五", "四五", "五六", "六七", "七八", "八九",
    # five-year plans
    "十四五", "十五五", "十三五", "十二五", "十一五",
)


def _parse_int(s: str) -> int:
    """Parse a standard Chinese integer (四十七 / 一百零三 / 两千)."""
    if ("〇" in s or "零" in s) and not any(c in _SECTION or c in _BIG for c in s):
        # Digit-wise style (二〇二三 = 2023), used for years.
        return int("".join(str(_DIGIT[c]) for c in s))
    total = section = number = 0
    for c in s:
        if c in _DIGIT:
            number = _DIGIT[c]
        elif c in _SECTION:
            section += (number or 1) * _SECTION[c]
            number = 0
        elif c in _BIG:
            section += number
            total += (section or 1) * _BIG[c]
            section = number = 0
        else:  # pragma: no cover - regex guarantees the alphabet
            raise ValueError(c)
    return total + section + number


def _parse(s: str) -> str:
    if "点" not in s:
        return str(_parse_int(s))
    whole, frac = s.split("点", 1)
    if any(c in _SECTION or c in _BIG for c in frac):  # 三点十五 -> 3.15? keep numeric
        tail = str(_parse_int(frac))
    else:
        tail = "".join(str(_DIGIT[c]) for c in frac)
    return f"{_parse_int(whole)}.{tail}"


def _in_idiom(text: str, start: int, end: int) -> bool:
    for word in _IDIOMS:
        p = text.find(word)
        while p != -1:
            if p == start or (p <= start and end <= p + len(word)):
                return True
            p = text.find(word, p + 1)
    return False


def _is_quantity(text: str, end: int, span: str) -> bool:
    rest = text[end:]
    if any(rest.startswith(unit) for unit in _UNITS):
        return True
    if "点" in span:
        return True
    if any(c in _MAGNITUDES for c in span) and len(span) >= 2:
        return True
    if ("〇" in span or "零" in span) and len(span) >= 2:
        return True
    return False


def to_arabic(text: str) -> str:
    """Rewrite clearly-numeric Chinese spans as Arabic numerals."""
    if not text:
        return text

    # Ratios first: they carry their own delimiters, and the general pass must
    # not see their spans afterwards.
    text = _PERCENT.sub(lambda m: f"{_parse(m.group(1))}%", text)
    text = _PROMILLE.sub(lambda m: f"{_parse(m.group(1))}‰", text)
    text = _FRACTION.sub(
        lambda m: f"{_parse(m.group(2))}/{_parse(m.group(1))}", text
    )

    def repl(m: re.Match[str]) -> str:
        span = m.group(0)
        rest = text[m.end():]
        if _in_idiom(text, m.start(), m.end()):
            return span
        # "一起" is usually the adverb (一起走), not the measure word
        # (一起案件). Keep the adverb; convert the measure.
        if span == "一" and rest.startswith("起") and not rest.startswith(
            ("起案", "起事故", "起纠纷", "起警情", "起火灾", "起交通", "起刑事", "起治安")
        ):
            return span
        # "上一个/下一个/第一个/另一个/每一个" are ordinals/demonstratives,
        # not counted quantities: keep Chinese 一.
        if span == "一" and rest.startswith("个"):
            before = text[m.start() - 1] if m.start() > 0 else ""
            if before and before in "上下第另每某这那同单逐":
                return span
        # "一点" is usually adverbial/quantity (有一点接触不良 / 一点水),
        # not clock time "1点"; keep only explicit clock continuations.
        if span == "一" and rest.startswith("点"):
            after = rest[1:2]
            if after not in "分刻钟整半":
                return span
        # "点" is both a decimal separator (三点五) and a clock marker
        # (十点三十). Magnitudes or a following 分/刻/钟/整 mean a time.
        if "点" in span:
            whole, frac = span.split("点", 1)
            if any(c in _MAGNITUDES for c in frac) or rest.startswith(
                ("分", "刻", "钟", "整")
            ):
                return f"{_parse_int(whole)}点{_parse_int(frac)}"
        if not _is_quantity(text, m.end(), span):
            return span
        try:
            return _parse(span)
        except (KeyError, ValueError):  # pragma: no cover - defensive
            return span

    return _SPAN.sub(repl, text)
