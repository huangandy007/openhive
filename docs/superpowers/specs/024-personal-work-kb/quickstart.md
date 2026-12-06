# Quickstart · 验证「个人业务知识库」

**Feature**: 024-personal-work-kb | **Date**: 2026-12-06

本文件是**验收/运行指南**，不是实现代码。每条命令都能直接跑；期望结果是判据。
实现细节在 [plan.md](./plan.md) 的 T001–T012；字段定义在 [data-model.md](./data-model.md)；
CLI 参数在 [contracts/skill-cli.md](./contracts/skill-cli.md)。

---

## 0. 前置

| 项 | 要求 | 自查 |
|---|---|---|
| 仓库 | `D:\project\study\openhive\openhive`（本 fork） | `git rev-parse --show-toplevel` |
| Python | 3.8+，标准库即可（容器内为 `python3`） | `python --version` 或 `python3 --version` |
| Bun | 1.4.4（跑仓库门禁与真栈） | `bun --version` |
| 网络 | 不需要；测试也不许联网 | — |
| 操作系统 | Windows / Linux 均可；路径断言用 `/` | — |

本机跑长命令请带超时，避免同步死循环把终端挂住：

```bash
timeout 300 python -m unittest discover -s scripts/tests -v
```

> 退出码 124 = 超时，不要自动重跑（`LEARNINGS #003-04`：先查为什么挂）。

---

## 1. 包内测试（无模型、无网络）

```bash
cd skills/personal-work-kb
timeout 300 python -m unittest discover -s scripts/tests -v
```

期望：

- 全部 `ok`；`test_package.py` 断言文件数 < 80、总大小 < 2MB、frontmatter 精确两键；
- `test_traceability.py` 断言每条 `FR-001`～`FR-046` 至少一个用例名含该编号；
- 若有 `skipped`，必须打印原因；
- **不出现任何网络调用**；测试不读真实项目、不调模型。

只跑某一组：

```bash
timeout 120 python -m unittest scripts.tests.test_init_kb -v
timeout 120 python -m unittest scripts.tests.test_register_docs -v
timeout 120 python -m unittest scripts.tests.test_compile -v
```

---

## 2. 本地建库（CLI 手工验收）

在临时目录做，不污染仓库。以下命令都在 `skills/personal-work-kb/` 下执行（接 §1 的 `cd`）：

```bash
KB=$(mktemp -d)
command -v cygpath >/dev/null && KB=$(cygpath -m "$KB")  # Git Bash：/tmp 会被 argv 改写
python scripts/init_kb.py --root "$KB" --project-type private
```

期望 `data.status=created`，且：

```bash
find "$KB" -mindepth 1 -type d | wc -l   # 20（不含临时根自身）
find "$KB" -type f | wc -l     # 25
head -1 "$KB/台账.tsv"         # 16 列表头，Tab 分隔
```

再跑一次：

```bash
python scripts/init_kb.py --root "$KB" --project-type private
```

期望 `status=exists`、`created=[]`，**所有文件 mtime 不变**。

反例：

```bash
python scripts/init_kb.py --root "$KB" --project-type shared   # 退出 1，代码 not_private_project
touch "$KB/AGENTS.md"; rm "$KB/.kb-schema.md"                            # 造冲突
python scripts/init_kb.py --root "$KB" --project-type private   # 退出 1，agents_conflict，AGENTS.md 原样
```

---

## 3. 登记（docx / xlsx / md / txt / html / pdf）

测试夹具由 `scripts/tests/fixtures.py` 现场生成（仓库不提交二进制文件）。先产出一份目录：

```bash
mkdir -p "$KB/raw/documents/上级文件/2026"
python scripts/tests/fixtures.py \
  --docs-dir "$KB/raw/documents/上级文件/2026" \
  --json-dir "$KB/fixtures"
# 产出：通知.docx / 统计.xlsx / 简报.md / 扫描.pdf
#       fixtures/synthesis-min.json / fixtures/session-min.json（§8 用）

python scripts/register_docs.py --root "$KB" --dir raw/documents/上级文件 --recursive
```

期望：

- `data.added` 4 条；`data.failed` 为空；退出 0；
- `台账.tsv` 5 行（表头 + 4 条）；
- `.kb-text/` 3 个 `.txt`（docx/xlsx/md）；PDF 无正文（`正文路径` 为空）；
- `index.md` 计数为 4；
- xlsx 的 `data.added[].title` 是**文件名去扩展名**（与 data-model §3.3 一致）；
  表名摘要在该行 `正文路径` 指向的 `.kb-text` 正文里（`## 工作表：…`），
  `extract_text` 的 `sheets` 非空。

去重与失败隔离：

```bash
cp "$KB/raw/documents/上级文件/2026/通知.docx" "$KB/raw/documents/上级文件/2026/通知-副本.docx"
python scripts/register_docs.py --root "$KB" --paths "raw/documents/上级文件/2026/通知-副本.docx"
# 期望 skipped reason=duplicate_hash，台账仍 4 行

printf 'not a zip' > "$KB/raw/documents/上级文件/2026/坏.docx"
python scripts/register_docs.py --root "$KB" --dir raw/documents/上级文件 --recursive
# 期望退出 3：failed 1 条（坏.docx）、skipped 4 条（通知-副本 duplicate_hash + 其余 3 条 unchanged）、
# updated 1 条（扫描.pdf：无缓存、无法证明未变 ⇒ updated）；
# 台账 6 行（表头 + 4 条好文件 + 1 条坏文件，坏 docx 行 消化状态=需人工处理）
```

---

## 4. 编译一份文档（无模型路径）

任选一份已入库的文件；若 §3 的夹具不存在，先造一份 md 并登记：

```bash
mkdir -p "$KB/raw/documents/上级文件/2026"
printf '请各单位做好反诈宣传工作。\n' > "$KB/raw/documents/上级文件/2026/通知.md"
python scripts/register_docs.py --root "$KB" --paths "raw/documents/上级文件/2026/通知.md"
```

再提取正文，把信封落到文件里；下一步的 JSON **从这份实际输出生成**，不写死
哈希或路径（否则换一份文件就跑不通）：

```bash
python scripts/extract_text.py --root "$KB" --path "raw/documents/上级文件/2026/通知.md" > "$KB/extract.json"
```

生成 `analysis.json`（给 `validate_step1.py`）与 `source-page.json`（给
`create_page.py`）：

```bash
python - "$KB/extract.json" "$KB/analysis.json" "$KB/source-page.json" <<'PY'
import json
import sys

extract_path, analysis_path, page_path = sys.argv[1:4]
with open(extract_path, encoding="utf-8") as handle:
    data = json.load(handle)["data"]

analysis = {
    "mode": "compile",
    "confidence": "EXTRACTED",
    "sources": [{"path": data["path"], "sha256": data["sha256"]}],
    "claims": [
        {
            "text": "要求各单位做好反诈宣传工作",
            "confidence": "EXTRACTED",
            "evidence": "请各单位做好反诈宣传工作。",
        }
    ],
}
page = {
    "title": "测试通知",
    "source_path": data["path"],
    "source_sha256": data["sha256"],
    "confidence": "EXTRACTED",
    "sections": {
        "基本信息": "标题：测试通知；原文：`%s`。" % data["path"],
        "核心观点": "- 要求各单位做好反诈宣传工作。",
        "关键概念": "- 反诈宣传",
        "关联": "无",
        "原文摘录": "> 请各单位做好反诈宣传工作。",
        "待核实": "无",
    },
    "tags": ["反诈", "宣传"],
    "topics": [
        {
            "title": "反诈宣传",
            "confidence": "INFERRED",
            "block": ["要求各单位做好反诈宣传工作"],
        }
    ],
}
for path, payload in ((analysis_path, analysis), (page_path, page)):
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
PY
```

校验并建页：

```bash
python scripts/validate_step1.py --root "$KB" --input "$KB/analysis.json"
# 期望 ok=true

python scripts/create_page.py --root "$KB" --kind source --input "$KB/source-page.json"
# 期望 status=created，path=wiki/sources/<日期>-测试通知.md，journal=committed
```

期望：

- 页面 frontmatter 含 `type/title/created/updated/confidence/sources/source_path/source_sha256`（`sources` 为 `[台账.tsv]`）；
- 二级标题齐全（基本信息 / 核心观点 / 关键概念 / 关联 / 原文摘录 / 待核实），且
  **正文是实际内容，不留模板占位文字**；
- 输入里的 `topics` 建出 `wiki/topics/反诈宣传.md`，其中
  `<!-- AUTO:BEGIN source:<页面 stem> -->` 块给出 `[[sources/<页面 stem>]]` 与要点；
- 台账该行 `消化状态=已编译`、`摘要页` 指向新页；
- `index.md` 已编译计数 +1，`log.md` 追加一行 `## <ISO> compile <页面路径>`；
- 以上页面 + 台账 + 索引 + 日志是**一次 journal 提交**，中途失败不留半成品；
- 再跑同一命令 ⇒ `page_exists`，退出 1，**不覆盖**；
- 把原文改一个字节后再跑 ⇒ `source_stale`，退出 1，零写入。

AI 路径（真栈）：右栏说「把 raw 里那份通知整理一下」，AI 自己完成
`extract → validate → create_page`，并报告页面路径。期望同上。

---

## 5. 查询

```bash
python scripts/catalog_query.py --root "$KB" --keyword 通知 --limit 5
```

期望：

- `data.matches` ≤ 5，每条含 `source_path`、`digest_page`、`excerpt`；
- 无命中时 `matches=[]`、`hint` 非空、退出 0；
- `--limit 6` ⇒ 退出 2，`bad_limit`；
- 正常态只读；若发现未完成 journal，启动会先回滚恢复（异常态可能写盘）。
  正常态可对 `$KB` 前后做 `find -newer` 或 SHA256 快照比对。

真栈路径：问「今年关于 X 的文件有哪些？」期望回答列出 1–5 份、每份带出处；
再问一个库里没有的主题，期望明确说「没有找到」，不编造。

---

## 6. 归档、软删、彻底删

```bash
mkdir -p "$KB/工作区/2026"
cat > "$KB/工作区/2026/我的简报.md" <<'MD'
# 我的简报

归档演练用，内容与原件不同。
MD
python scripts/register_docs.py --root "$KB" --paths "工作区/2026/我的简报.md"
# 期望 added=1（不复制已有文件，避免 duplicate_hash 后归档报 doc_not_found）

python scripts/archive_doc.py --root "$KB" --path "工作区/2026/我的简报.md" --category 简报
# 期望文件移到 raw/documents/简报/2026/我的简报.md；台账 状态=归档、存放位置=raw

python scripts/delete_doc.py --root "$KB" --path "raw/documents/简报/2026/我的简报.md"
# 期望 ok=false, confirm_required，data.impact 列出影响面；未移动任何文件

python scripts/delete_doc.py --root "$KB" --path "raw/documents/简报/2026/我的简报.md" --yes
# 期望软删：文件在 raw/_回收站/<日期>/raw/documents/简报/2026/我的简报.md；台账 已删除
```

彻底删除：

```bash
python scripts/delete_doc.py --root "$KB" --path "<回收站里的路径>" --purge --yes
# 期望台账行消失；log.md 有 16 列快照
```

---

## 7. 体检与重建

```bash
python scripts/lint_kb.py --root "$KB" --format json
# 期望 findings 里无 error；warning 可能含 CLASSIFICATION_MISSING

python scripts/rebuild_index.py --root "$KB" --check
# 期望 drift=false，退出 0

echo "擅自修改" >> "$KB/index.md"
python scripts/rebuild_index.py --root "$KB" --check
# 期望 drift=true，退出 1（lint 报 INDEX_DRIFT，但不自动修）

python scripts/rebuild_index.py --root "$KB"
# 期望 rebuilt=true，drift 消失
```

只读承诺：在 `lint_kb.py` 前后对 `$KB` 全量 SHA256 快照，必须完全一致。

---

## 8. 汇编与结晶

```bash
python scripts/create_page.py --root "$KB" --kind synthesis --input "$KB/fixtures/synthesis-min.json"
# 期望 wiki/synthesis/<主题>-report.md；frontmatter derived=true、format=report；来源集与输入一致

python scripts/create_page.py --root "$KB" --kind session --input "$KB/fixtures/session-min.json"
# 期望 wiki/synthesis/sessions/<主题>-<日期>.md；含 背景/核心洞见/关键决策与原因/出处/后续
```

---

## 9. 仓库门禁

在**仓库根**：

```bash
bun run lint                # 记录实得输出；平台基线可能在 worktree 失败
bun run typecheck
(cd packages/opencode && bun test)        # 仅受影响的既有包，验证零改动没有破坏
(cd packages/asset-service && bun test)
git diff --stat packages/         # 必须为空；本 feature 不新增 packages/** 文件（FR-045）
test ! -e skills/llm-wiki && test ! -e docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256  # 快照已删除（FR-044）
```

期望：

- 既有平台基线（`lint` / `typecheck` / 两个 package 的测试）**可能在 worktree 失败**；
  记录实得输出，不把基线失败算作本 feature 回归；
- 本 feature 的可执行门禁：Python 包内 unittest 全绿 + `packages/` 零 diff +
  上游快照确已删除 + `bun.lock` 零 diff；
- `packages/` 零 diff（本 feature 不新增 `packages/**` 文件，FR-045）；
- `skills/llm-wiki/` 与 `vendor-manifest.sha256` 均不存在（FR-044）；
- `git diff --stat bun.lock` 为空（`bun install` 若跑过，见 `CLAUDE.md` 锁文件污染）。

---

## 10. 真栈发布 / 启用 / 探针

### 10.1 启动真栈

本 feature **不新增 `packages/**` 测试文件**（FR-045）。直接用既有编排器起真栈，探针在 UI 手工执行：

```bash
REAL_STACK_DB=remote \
REAL_STACK_FRONT_PORT=3010 REAL_STACK_KERNEL_PORT=4711 \
bun run packages/app/e2e/real-stack/stack.ts
```

- 前门地址 `http://127.0.0.1:3010`；账号用编排器 seed 输出的账号登录；
- 端口被残留栈占用时改 `REAL_STACK_*_PORT`，不要杀进程（memory `real-stack-duplicate-stacks-hazard`）；
- 编排器把状态写到 `%TEMP%/openhive-real-stack.json` 与 `openhive-real-stack-state`，不要删。

- 本机浏览器路径见 memory `run-real-stack-e2e-on-this-machine`（chromium-1234）；
- 不想用编排器时，可直接按 `packages/app/e2e/real-stack/stack.ts` 的文件头说明手动起同源栈；
- 真栈不热重载内核：改完技能包要重启内核（`real-stack-serves-code-from-boot`）。

### 10.2 发布（人工 + 右栏）

按 [contracts/asset-release.md](./contracts/asset-release.md) §3 执行：

1. 私有「技能发布」项目，复制 `skills/personal-work-kb/`；
2. 右栏 `create_skill_draft`（`category=internal-affairs`、`visibility=global`）；
3. `submit_skill_for_review`；
4. 治理台业务审核；
5. 管理员 `publish_skill`。

期望：资产列表可见、`published`、`version=1`、`global`。

### 10.3 启用与探针

新建私有测试项目 → 项目资产页启用 → 按 asset-release §6 的 P1–P10 逐项执行。

| 探针 | 期望 |
|---|---|
| P1 | 搜到并可启用 |
| P2 | `.opencode/skill/<assetId>` 存在（Windows junction） |
| P3 | 技能列表/调用返回「个人业务知识库」 |
| P4 | 初始化后 20 目录 + 25 文件 |
| P5 | 二次初始化 `exists`，mtime 不变 |
| P6 | 2 份 docx 登记后台账 2 行、正文 2 份 |
| P7 | 编译出 `wiki/sources/*.md` |
| P8 | 回答带出处、来源 1–5 |
| P9 | 停用后链接消失、数据仍在 |
| P10 | 重新启用后仍可用 |

**未跑的探针必须写「未跑」**（TDD-009）；真栈探针只覆盖 UI 可达路径，模型生成质量不在自动断言内。

---

## 11. 缺口（本机/本阶段验不了）

| 项 | 为什么 | 如实登记 |
|---|---|---|
| FR-001 平台级强制私有项目 | 项目类型不在沙箱/系统提示里；零内核改动只能 `--project-type` fail-closed + AI 确认 | 写进 release 已知缺口 |
| FR-021 真实进程崩溃（断电/kill -9） | 单测只能注入异常与手写 journal | 演示环境手工演练「备份/恢复」，未跑写未跑 |
| FR-023/FR-024 语义质量、3–5 份来源 | 需真实模型；单测只断言不变量 | 真栈人工抽检，不声称自动覆盖 |
| 1000+ 文档性能 | 本机夹具不造千级 | 发布前用真实项目量一次，未测写未测 |
| Windows junction | Linux 容器内无法验证 | 本机手工启用一次并记录 |
| SC-010 连续 3 次运行一致 | 需真栈重复跑 | 探针里手工连跑 3 次，未跑写未跑 |
| 上游快照删除 | 2026-12-06 已执行；历史可由 Git 恢复 | `UpstreamAttributionTest` 断言两路径不存在且 NOTICE 保留三要素 |
