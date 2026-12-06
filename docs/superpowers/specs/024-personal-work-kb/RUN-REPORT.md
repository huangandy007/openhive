# 024 个人业务知识库 skill · 开发运行报告

- 日期：2026-12-06
- 分支：`worktree-024-personal-work-kb`（隔离 worktree）
- 任务范围：T001–T018（全部完成）
- 最终代码快照：`df41b574d063ac8462bd45c28f3fb6b04f4c3db4`（`FINAL_CODE_SHA`，修复轮 2 Batch 4 冻结；本报告所有数字均在该提交实测）
- 发布状态：**v0 未发布**（`assetId` 未创建、tag 未打，见 `RELEASE.md`）

## 1. 交付内容

`skills/personal-work-kb/` 一套可直接运行的 Python 标准库 CLI skill：

| 能力 | 入口 |
|---|---|
| 建库 | `scripts/init_kb.py` |
| 登记业务文档（`docx`/`xlsx`/`html`/`md`/`txt`/`csv`/`pdf`；`.pptx` 等返回 `unsupported_format`） | `scripts/register_docs.py` |
| 正文抽取（`.kb-text`） | `scripts/extract_text.py` |
| 建页：来源 / 主题 / 实体 | `scripts/create_page.py --kind source\|topic\|entity` |
| 建页：汇编 / 查询 / 会话结晶 | `scripts/create_page.py --kind synthesis\|query\|session` |
| 索引、体检、查询 | `scripts/rebuild_index.py`、`scripts/lint_kb.py`、`scripts/catalog_query.py` |
| 归档、删除、物理清除 | `scripts/archive_doc.py`、`scripts/delete_doc.py` |
| 缓存 | `scripts/cache.py` |
| 分析结果校验 | `scripts/validate_step1.py` |

规范、契约、数据模型、quickstart、发布运行手册均在
`docs/superpowers/specs/024-personal-work-kb/`。

## 2. 验证实得

| 项目 | 实得 |
|---|---|
| 单元/集成测试 | 14 个测试文件，**510 条全部 OK**（29.042s，`FINAL_CODE_SHA` 实测） |
| FR 追溯 | 45 条用例名命中 + FR-042 显式 `UNVERIFIABLE`；`missing_fr_references() == []`（门禁只认 `def test*` 方法名中的编号） |
| 包体 | 67 个 tracked 文件，**839,066 字节**（`git ls-tree -r -l df41b574d063ac8462bd45c28f3fb6b04f4c3db4 -- skills/personal-work-kb` 的 blob 字节和；上限 80 文件 / 2MB） |
| 上游快照 | 已按裁定删除（2026-12-06）：`skills/llm-wiki/`、`vendor-manifest.sha256` 均不存在；归属声明见 `NOTICE.md`，处置记录见 `skills/llm-wiki-VENDORED.md` |
| 内核/平台源码 | `packages/**` 零改动（FR-045） |
| 包内缓存 | tracked 树无 `__pycache__` / `.pyc` |
| quickstart | 本轮按 **§2→§3→§6 连续执行**：建库 20 目录 / 25 文件、登记 4 份、归档→软删→彻底删全部 exit 0（见 §2.1） |
| 工作区 | 无已跟踪改动；仅既有未跟踪 `scripts/lib/__pycache__/`（未入库） |

### 2.1 quickstart 连续执行口径

- 起点：`§2` 建库 → `§3` 登记（主流程 4 份）→ `§6` 归档 / 软删 / 彻底删。
- 主流程连续跑时，`§6` purge 后台账为 **5 行**（表头 + 4），与 §3 的「台账 5 行」衔接。
- 若 §3 再执行「去重与失败隔离」块（多一条 `坏.docx` 失败行），同一 KB 接着跑 §6 则为 **6 行**（表头 + 4 + 1 失败行）；两种起点都实测通过，差异仅来自 §3 是否含失败隔离块。

## 3. 最终复核与修复

整支分支复核（28 commits，`971a8043d4..4c343e7716`）判定 **With fixes**：

- **Critical C1**：FR-017 密级提醒缺失（命中绝密/机密/秘密 未提示）。
- **Important I1**：`cache clear` 越界时输出两个 JSON 信封且 exit 0。
- **Important I2**：live 行口径分裂（部分模块只看状态、不看回收站；大小写可绕过）。
- **Important I3**：quickstart 引用的夹具文件不存在，命令不可执行。
- **Important I4**：追溯门禁扫描任意字符串，注释即可冒充覆盖（23 条 FR 无编号方法）。
- **Important I5**：journal move 在目标已存在时静默覆盖。
- 7 条 Minor + 单写者并发说明。

首个修复轮 `56e8d9587a` 全部修复，随后限定复审（opus）判定
**Spec ✅ / Quality Approved，0 Critical / 0 Important**，9 次独立变异均可复现红。
复审新增 4 条 Minor（均为人工篡改台账才会触发的边缘口径），已裁定不阻塞，记录于下。

此后修复轮 2 分三批继续收敛：Batch 1（Critical/Important 复核项）、Batch 2（I/M 项 + 契约）、
Batch 3（残留 5 条 Minor + 最终实测）。最终代码快照 `e3c94f7d9a`：全量 508 条 OK，
包体 67 文件 / 833,207 字节，`packages/**`、`skills/llm-wiki/**`、`bun.lock` 零 diff。
修复轮（`417d8217f0..e3c94f7d9a`）新增 23 个 `test` 方法、改名 1 个，测试总数 486 → 508。

### 3.1 Batch 4：行尾口径修复（合并前发现）

**现象**：`worktree-024-personal-work-kb` 全量 508 条 OK，但合并到 `multi-tenant`
后的工作区出现 69 失败 / 8 错误（复审用旧包 + 全 CRLF 重建复现为 68/8，差异未
逐条归因；两者都指向同一根因）。这不是合并冲突，而是**行尾口径**：

- 本机 `core.autocrlf=true`，合并后的检出把包内 assets 模板写成 CRLF；
- `init_kb._template_bytes` 逐字节复制模板，生成的 `台账.tsv` 带 `\r`，
  `scripts/lib/tsv.py::_load` 按 data-model §1.4 直接拒绝；
- `vendor-manifest.sha256` 原按 worktree 的 CRLF 工作树生成，而仓库 blob 是 LF；
- `test_templates` 的 `_read` 直接解码原始字节，CRLF 时二级标题正则带 `\r`。

**worktree 内为什么是绿的**：包内 67 个文件 EOL 并不统一（55 LF / 11 CRLF /
1 个空文件，由创建方式与检出方式混合造成），assets 恰好是 LF，于是模板复制与
内容断言都没走到 CRLF 分支。这是一次**假绿**：没有任何一个统一 EOL 的检出能
同时满足修复前的测试与仓库 blob。本报告此前「508 OK 即通过」的说法在合并前
不成立，特此更正。

**修复**（Batch 4，提交 `9e566d8b` / `fd4799b8` / `df41b574`）：

| 落点 | 改动 |
|---|---|
| `init_kb._template_bytes` | 复制前 `\r\n` / `\r` → `\n`，知识库文件恒为 LF |
| `vendor-manifest.sha256` | 按 tracked 文件在 Git index 的 **blob 字节**重新生成（881 行不变；B4-1 曾按 LF 归一化，复审后改正） |
| `test_package` | 文件集取 `git ls-files`（未跟踪辅助文件不计入）；用 `git cat-file --batch` 读 index blob 字节算 sha256，不做行尾归一化，二进制按原样；新增临时仓库 CRLF 检出用例 |
| `test_templates` | `_read` 与台账字节断言按 LF 口径比较（仅用于模板文本内容） |

**TDD 实得**：

- 红：`CrlfAssetTest` 用全 CRLF 的 assets 副本建库，8/8 复制目标断言到 `\r`；
  旧清单 `skills/llm-wiki/.gitattributes` 实得 `bdcb605b…`，LF 口径应为 `96b80afb…`；
  B4-1 的归一化清单把 7 个二进制算错，`assets/graph-demo.gif` 清单
  `f45aa15a…` ≠ blob `99af157f…`。
- 变异：去掉 `_normalize_newlines` → 8 条子用例红；哈希改回原始字节
  → 2 条用例红；CRLF assets 下把 `_read` 改回直接解码 → 12 条 `test_templates` 红；
  对 blob 字节做 EOL 归一化 → 二进制条目红。
- 绿：worktree 全量 **510 条 OK**（29.042s）。

**复审收口**（`fix-round-2-batch4-rereview.md`，opus）：Spec ✅ / Quality
Changes needed —— I-1（二进制被归一化）已由 `fd4799b8` 修复；M-1（恒真断言）、
M-2（CRLF 用例不校验内容）、M-3（`text=True` 未指定编码）同批修复；M-4（69/8
未精确复现）与 M-5（EOL 计数漏空文件）已按实回填；M-6（生成命令）写入 RELEASE。
限定复审又发现 M-2 的补丁在干净 CRLF 检出下会假红（expected 读当前检出 assets），
`df41b574` 改为先把 expected 归一化为 LF 再比较，并在 CRLF/LF 两种 assets 状态
各复跑通过；`_tracked_package_paths` 同步补 `encoding="utf-8"`。

**同族落点排查**：`grep -rn 'ASSETS_DIR' scripts/` 后逐个确认——
`build_schema_bytes`（文本模式读取，自动归一）、`_read_agents_marker`（显式
`rstrip("\r\n")`）、`create_page._required_headings`（文本模式读取）均已免疫；
其余 `open(..., "rb")` 读的是生成物或用户输入，不涉及 assets 模板。

最终代码快照 `df41b574`：全量 510 条 OK，包体 67 文件 / 839,066 字节，
`packages/**`、`skills/llm-wiki/**`、`bun.lock` 零 diff。

## 4. 未跑 / 环境缺口（不得视为已验证）

| 项目 | 状态 |
|---|---|
| `bun run lint` | 实跑失败（exit 1）：`Found 9991 warnings and 32 errors.`（既有 `packages/**` 基线，本 feature 未改；2026-12-06 本轮复跑确认） |
| `bun run typecheck` | 实跑失败（exit 2）：`Tasks: 29 successful, 32 total`，`Failed: @opencode-ai/enterprise#typecheck`（worktree 无完整 node_modules） |
| 受影响包 `bun test` | 实跑失败：`packages/opencode` exit 1（`preload not found "@opentui/solid/preload"`）；`packages/asset-service` `102 pass / 23 fail / 23 errors`（既有平台基线，缺依赖） |
| 10,000 份容量 / 容量上限 | 未跑（本机只做千级以下夹具；`kb-skill-capacity-limits` 记录约 3–4 千份为真实行长上限） |
| `.markdown` 扩展的标题行为 | **已知边缘**：`.markdown` 在格式表映射为 `md`，但标题去 Markdown 标记仅对 `.md` 生效（B3-0d 按任务书字面实现）；`.markdown` 文件的 `title_hint` 会保留行首 `#`，无用例覆盖。修正需改代码并重新冻结 `FINAL_CODE_SHA`，本轮裁定为发布前缺口，不阻塞 |
| 真栈探针 P1–P10 | 未跑，需在真栈手工执行（`RELEASE.md` §6 有期望值与记录表） |
| 发布四步 / 回滚演练 | 未跑；`assetId`、tag 均未创建 |
| 真模型回答质量 | 不在自动断言内；quickstart 覆盖无模型路径 |
| journal 多进程并发 | 无进程锁；TOCTOU 仅单进程模拟，文档已声明单写者 |

## 5. 残留 Minor 裁定

1. `catalog_query --status` 显式查询绕过 live 过滤 —— 显式状态是运维覆盖口；默认检索守 live 定义。
2. index 的「已删除」计数 = 非 live 行数 —— 标签语义为「非 live」，总数正确。
3. `register --paths` 对「回收站前缀但状态非已删除」的异常行走更新 —— 仅手工改台账可触发，更新反而恢复一致性。
4. 反斜杠归一化无自动化用例 —— 探针已验证实现通过，记为加固项。

## 6. 复现命令

```bash
cd skills/personal-work-kb
PYTHONDONTWRITEBYTECODE=1 timeout 300 python -m unittest discover -s scripts/tests -p 'test_*.py'
# 实得：Ran 510 tests in 29.042s / OK
```

单文件调试：`python -m unittest scripts.tests.test_register_docs -v`。
根目录禁止 `bun test`（脚本强制 exit 1）。

## 7. 结论

T001–T018 全部实现并通过本 feature 的 Python 门禁与追溯门禁；
最终复核发现的问题已全部修复并经独立复审确认。**未推送**；发布动作待在真栈
按 `RELEASE.md` 手工执行。

### 7.1 合并结果（2026-12-06）

`worktree-024-personal-work-kb` 已本地合入 `multi-tenant`，合并提交
`2fae7110e8`（`--no-ff`）。合并后的检出是 `core.autocrlf=true` 的全 CRLF
工作树（实测 `init_kb.py`、`ledger.template.tsv` 均为 CRLF），在该树上复跑
全量：**Ran 510 tests in 28.479s / OK**。合并 diff 仅 024 相关路径；
`packages/**`、`skills/llm-wiki/**`、`bun.lock`、`bunfig.toml` 与合并前
`971a8043d4` 相比零差异。未推送。

### 7.2 上游快照删除（2026-12-06，合并后）

设计文档 §486 留的处置项（「32MB 快照是否保留 → 改造版稳定后再决定」）已裁定：
**整目录删除**。`skills/llm-wiki/`（881 个受跟踪文件 / 26.6MB）与
`docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256` 一并删除；
快照内容可从删除前提交 `eea43d56d6` 恢复。FR-044 同步改为「新实现只放新 skill 目录、
归属声明保留在 `NOTICE.md`」；`test_package` 的清单校验替换为
`UpstreamAttributionTest`（断言两路径不存在 + NOTICE 三要素）。包体不变（67 文件），
测试数 510 → 509。
