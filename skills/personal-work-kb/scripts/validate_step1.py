#!/usr/bin/env python3
"""校验 AI 生成的分析结果（FR-018 / FR-019 / FR-020，contracts/skill-cli.md §6）。

调用形态::

    python scripts/validate_step1.py --root <项目根> (--input <json文件> | --stdin)

行为要点：

- 启动顺序同 §0.5：``--root`` 取 realpath → 不存在 ⇒ ``root_missing`` 退出 1 →
  ``journal.recover(root)`` → ``schema.load(root)``；
- 顶层与每条 claim/topic/entity/connection 的 ``confidence`` 必须是闭集；
- ``EXTRACTED`` / ``INFERRED`` 的条目必须有非空字符串 ``evidence``；
  ``AMBIGUOUS`` / ``UNVERIFIED`` 允许无证据（「缺置信度回退」）；
- ``sources[].path`` 必须是台账内的项目相对路径或 ``台账.tsv``；
  给了 ``sha256`` 就必须与当前真实文件哈希一致；
- ``query`` 模式必须有非空 ``question`` 与非空 ``sources``；
- 未知字段允许（前向兼容），未知 ``confidence`` 拒绝；
- **只读**：不写文件、不写 journal、不改缓存；§0.5 启动的 ``journal.recover``
  可能回滚/删除残留 journal，属启动例外，不算本脚本写入。

坏 JSON / 缺输入 ⇒ ``usage_error`` 退出 2；解析成功但违反业务规则 ⇒
``analysis_invalid`` 退出 1，逐项原因进 ``errors[]``。只依赖 Python 标准库。
"""

import argparse
import hashlib
import json
import os
import re
import sys

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import (  # noqa: E402
    constants,
    fsops,
    journal,
    schema,
    tsv,
)

MODES = ("compile", "query", "synthesis", "session")
# 闭集唯一定义在 lib/constants.py（LEARNINGS #002-06），本文件不另抄字面量。
CONFIDENCES = constants.CONFIDENCE_LEVELS
EVIDENCE_REQUIRED = ("EXTRACTED", "INFERRED")
CONFIDENT_LISTS = ("claims", "topics", "entities", "connections")
CHECKED_LISTS = (
    "claims",
    "topics",
    "entities",
    "connections",
    "contradictions",
    "new_vs_existing",
)
LEDGER_NAME = constants.LEDGER_NAME
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class UsageError(Exception):
    """参数或输入读取错误（映射 ``usage_error``，退出 2）。"""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageError(message)


def _configure_stdout():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # 非 TextIOWrapper / 已关闭
        pass


def _emit(payload):
    sys.stdout.write(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    sys.stdout.flush()


def _success(message, data):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": data.get("warnings", []),
        "errors": [],
    }


def _failure(code, message, data, exit_code, errors=None):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": data.get("warnings", []),
            "errors": errors or [{"code": code, "message": message}],
        }
    )
    return exit_code


def _error(code, message):
    return {"code": code, "message": message}


def _parse(argv):
    parser = _Parser(prog="validate_step1.py", description="校验分析结果")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--input", help="分析结果 JSON 文件")
    parser.add_argument(
        "--stdin", action="store_true", help="从标准输入读取分析结果 JSON"
    )
    return parser.parse_args(argv)


def _read_payload(args):
    """读入并解析输入；参数互斥/缺失、读失败、坏 JSON 一律 ``usage_error``。"""
    if bool(args.input) == bool(args.stdin):
        raise UsageError("--input 与 --stdin 必须二选一")
    if args.stdin:
        stream = getattr(sys.stdin, "buffer", None)
        try:
            raw = stream.read() if stream is not None else sys.stdin.read().encode("utf-8")
        except OSError as error:
            raise UsageError("读取标准输入失败：%s" % error)
        source = "标准输入"
    else:
        try:
            with open(os.path.abspath(args.input), "rb") as handle:
                raw = handle.read()
        except OSError as error:
            raise UsageError("无法读取输入文件 %s：%s" % (args.input, error))
        source = args.input
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise UsageError("%s 不是合法 UTF-8：%s" % (source, error))
    try:
        return json.loads(text)
    except RecursionError:
        raise UsageError("%s 的 JSON 嵌套过深" % source)
    except ValueError as error:
        raise UsageError("%s 不是合法 JSON：%s" % (source, error))


def _check_confidence(container, label, errors):
    value = container.get("confidence")
    if value is None:
        errors.append(
            _error(
                "confidence_missing",
                "%s缺少 confidence（允许：%s）"
                % (label, " / ".join(CONFIDENCES)),
            )
        )
        return
    if not isinstance(value, str) or value not in CONFIDENCES:
        errors.append(
            _error(
                "unknown_confidence",
                "%s的 confidence %r 不在闭集内（允许：%s）"
                % (label, value, " / ".join(CONFIDENCES)),
            )
        )


def _check_items(name, items, errors):
    for index, item in enumerate(items):
        label = "%s[%d] " % (name, index)
        if not isinstance(item, dict):
            errors.append(_error("invalid_item", "%s必须是对象" % label))
            continue
        confidence = item.get("confidence")
        if confidence is None:
            errors.append(
                _error(
                    "confidence_missing",
                    "%s缺少 confidence（允许：%s）"
                    % (label, " / ".join(CONFIDENCES)),
                )
            )
            continue
        if not isinstance(confidence, str) or confidence not in CONFIDENCES:
            errors.append(
                _error(
                    "unknown_confidence",
                    "%s的 confidence %r 不在闭集内（允许：%s）"
                    % (label, confidence, " / ".join(CONFIDENCES)),
                )
            )
            continue
        if confidence not in EVIDENCE_REQUIRED:
            continue
        evidence = item.get("evidence")
        if not isinstance(evidence, str) or not evidence.strip():
            errors.append(
                _error(
                    "evidence_missing",
                    "%s的 confidence=%s 需要非空 evidence"
                    % (label, confidence),
                )
            )


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _check_sources(root, sources, errors):
    """校验来源列表；台账读写错误向上抛，由入口映射为环境错误。"""
    if not isinstance(sources, list):
        errors.append(_error("invalid_list", "sources 必须是数组"))
        return
    if not sources:
        return

    ledger = tsv.read_ledger(root)
    by_path = ledger["by_path"]
    for index, source in enumerate(sources):
        label = "sources[%d] " % index
        if not isinstance(source, dict):
            errors.append(_error("invalid_item", "%s必须是对象" % label))
            continue
        path = source.get("path")
        if not isinstance(path, str) or not path.strip():
            errors.append(_error("source_not_found", "%s缺少 path" % label))
            continue
        try:
            target = fsops.resolve_within(root, path)
        except fsops.OutsideRoot:
            errors.append(
                _error(
                    "path_outside_root",
                    "%spath 解析后越出项目根：%r" % (label, path),
                )
            )
            continue
        relative = os.path.relpath(target, root).replace(os.sep, "/")
        if relative != LEDGER_NAME and relative not in by_path:
            errors.append(
                _error(
                    "source_not_found",
                    "%spath 不在台账中：%r" % (label, path),
                )
            )
            continue
        if "sha256" not in source or source.get("sha256") is None:
            continue
        expected = source.get("sha256")
        if not isinstance(expected, str) or SHA256_RE.fullmatch(expected) is None:
            errors.append(
                _error(
                    "source_sha_invalid",
                    "%s的 sha256 必须是 64 位小写十六进制：%r"
                    % (label, expected),
                )
            )
            continue
        if not os.path.isfile(target):
            errors.append(
                _error(
                    "source_not_found",
                    "%s来源文件不存在，无法校验 sha256：%r" % (label, path),
                )
            )
            continue
        actual = _sha256_file(target)
        if expected != actual:
            errors.append(
                _error(
                    "source_sha_mismatch",
                    "%s的 sha256 与当前文件不一致：期望 %r，实际 %s"
                    % (label, expected, actual),
                )
            )


def _validate(root, payload):
    checked = {name: 0 for name in CHECKED_LISTS}
    if not isinstance(payload, dict):
        return {
            "mode": "",
            "checked": checked,
            "errors": [_error("input_invalid", "分析结果顶层必须是 JSON 对象")],
            "warnings": [],
        }

    errors = []
    if "mode" not in payload or payload.get("mode") is None:
        errors.append(
            _error(
                "mode_missing",
                "缺少 mode（允许：%s）" % " / ".join(MODES),
            )
        )
        mode_value = ""
    else:
        mode = payload["mode"]
        if not isinstance(mode, str) or mode not in MODES:
            errors.append(
                _error(
                    "mode_invalid",
                    "mode 必须是 %s 之一，实际 %r"
                    % (" / ".join(MODES), mode),
                )
            )
            mode_value = mode if isinstance(mode, str) else ""
        else:
            mode_value = mode

    _check_confidence(payload, "顶层", errors)

    for name in CHECKED_LISTS:
        if name not in payload:
            continue
        value = payload[name]
        if not isinstance(value, list):
            errors.append(_error("invalid_list", "%s 必须是数组" % name))
            continue
        checked[name] = len(value)
        if name in CONFIDENT_LISTS:
            _check_items(name, value, errors)
        else:
            for index, item in enumerate(value):
                if not isinstance(item, dict):
                    errors.append(
                        _error(
                            "invalid_item", "%s[%d] 必须是对象" % (name, index)
                        )
                    )

    if "sources" in payload:
        _check_sources(root, payload["sources"], errors)

    if mode_value == "query":
        question = payload.get("question")
        if not isinstance(question, str) or not question.strip():
            errors.append(
                _error("question_missing", "query 模式的 question 必须是非空字符串")
            )
        sources = payload.get("sources")
        if "sources" not in payload or (
            isinstance(sources, list) and not sources
        ):
            errors.append(
                _error("sources_empty", "query 模式的 sources 必须是非空数组")
            )

    return {
        "mode": mode_value,
        "checked": checked,
        "errors": errors,
        "warnings": [],
    }


def _exit_code_for_journal(error):
    if error.code == "path_outside_root":
        return 1
    if error.code == "commit_failed":
        return 4
    return 2


def _execute(argv):
    try:
        args = _parse(argv)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    root = os.path.realpath(os.path.abspath(args.root))
    if not os.path.isdir(root):
        return _failure(
            "root_missing",
            "项目根不存在或不是目录：%s" % args.root,
            {"path": args.root},
            1,
        )

    try:
        journal.recover(root)
    except journal.JournalError as error:
        return _failure(
            error.code, error.message, {}, _exit_code_for_journal(error)
        )

    try:
        schema.load(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        payload = _read_payload(args)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    try:
        data = _validate(root, payload)
    except tsv.LedgerError as error:
        return _failure(error.code, error.message, {}, 2)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    if data["errors"]:
        return _failure(
            "analysis_invalid",
            "分析结果不合法：共 %d 处问题" % len(data["errors"]),
            data,
            1,
            errors=data["errors"],
        )
    _emit(_success("分析结果校验通过", data))
    return 0


def main(argv=None):
    """CLI 入口：未知异常也必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
