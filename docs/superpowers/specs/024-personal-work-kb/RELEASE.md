# 发布记录 · 个人业务知识库

本文件按 [contracts/asset-release.md](./contracts/asset-release.md) §8 的格式追加发布记录，
同时充当**发布运行手册 + 诚实记录**。

> **T018 本次未执行任何发布动作。** 执行环境没有平台 MCP 发布工具、没有真栈/治理台操作权限，
> 且发布是对外、不可逆的动作。本文只写本地可实测的事实；凡需要私有「技能发布」项目、治理台账号、
> 内核或真栈浏览器的步骤，一律标「未跑 — 需在真栈手工执行」，不伪造 assetId / 状态 / tag / 探针结果。

---

## v0 · 2026-12-06（未发布）

- assetId: **未创建**
- 资产状态: **未发布**（无草稿、无审核记录）
- tag: **未打**（`git tag --list '*024*'` 为空）
- 包：`skills/personal-work-kb` @ `fd4799b82d4db1c157e6dcff61cd65bffcdca54d`（`FINAL_CODE_SHA`，修复轮 2 Batch 4 冻结）
- 文件数/大小：**67 个文件 / 839,011 字节**（`git ls-tree -r -l fd4799b82d4db1c157e6dcff61cd65bffcdca54d -- skills/personal-work-kb` 的 blob 字节和与文件数；LF、仅 tracked、不含运行期缓存）
- 新增/修复：首版，无历史版本；修复轮 2 后代码未发布
- 已知缺口：发布四步、P1–P10 探针、回滚演练全部未跑（见 §6）
- 探针：P1–P10 **全部未跑**（逐项见 §4）
- 回滚点：`fd4799b82d4db1c157e6dcff61cd65bffcdca54d`（commit；tag 未打）

### 本次实测（2026-12-06，工作区 `D:\project\study\openhive\openhive\.claude\worktrees\024-personal-work-kb`）

| 命令 | 实得 |
|---|---|
| `git rev-parse fd4799b8` | `fd4799b82d4db1c157e6dcff61cd65bffcdca54d`（`FINAL_CODE_SHA`；B4 文档提交后 HEAD 已前移，取包只认该 SHA，不要用 HEAD） |
| `git ls-tree -r -l fd4799b82d4db1c157e6dcff61cd65bffcdca54d -- skills/personal-work-kb \| awk '{n++; s+=$4} END {print n, s}'` | `67 839011`（**唯一包体口径**） |
| `git ls-files -- skills/personal-work-kb \| wc -l` | `67`（提交树即发布包全集） |
| `wc -l docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256` | `881` |
| `cd skills/personal-work-kb && PYTHONDONTWRITEBYTECODE=1 timeout 300 python -m unittest scripts.tests.test_package` | `Ran 34 tests` / `OK`（耗时随机器波动） |
| `cd skills/personal-work-kb && PYTHONDONTWRITEBYTECODE=1 timeout 300 python -m unittest discover -s scripts/tests -p 'test_*.py'` | `Ran 510 tests in 28.184s` / `OK`（14 个 `test_*.py` 文件，无 skip；耗时随机器波动） |
| `git diff --stat packages/ skills/llm-wiki/` | 空 |
| `git status --porcelain` | 仅既有未跟踪 `?? skills/personal-work-kb/scripts/lib/__pycache__/`（未入库） |

> 工作树 `find ... -printf '%s'` 口径为 `67` 文件 / `845,586` 字节；与 blob 口径相差 6,575 字节，
> 差异来自 Git 检出时的 CRLF（blob 为 LF）。**发布与门禁只认 blob 口径 67 / 839,011。**
> 运行时生成的知识库文件不受检出 EOL 影响：`init_kb` 复制模板前统一归一化为 LF。

> `vendor-manifest.sha256` 位于 `docs/superpowers/specs/024-personal-work-kb/`，
> 由 `test_package.VendorManifestTest.test_fr_044_vendor_snapshot_matches_manifest` 校验：
> 文件集合取 `git ls-files -- skills/llm-wiki`（未跟踪辅助文件不计入），哈希取
> **Git index 的 blob 字节**（`git cat-file --batch`，不做任何行尾归一化；7 个
> `-text` 二进制按原样字节校验）。CRLF 检出因此天然不影响判定，也仍能抓住二进制
> 被改写。本次 34 条包测试全绿且无 skip，即校验通过。

重新生成清单（在仓库根执行；index 必须与 HEAD 一致）：

```bash
python - <<'PY'
import hashlib, subprocess
prefix = "skills/llm-wiki/"
paths = subprocess.run(["git", "ls-files", "--", "skills/llm-wiki"],
                       capture_output=True, text=True, check=True,
                       encoding="utf-8").stdout.splitlines()
request = "".join(":%s\n" % p for p in paths).encode("utf-8")
data = subprocess.run(["git", "cat-file", "--batch"], input=request,
                      stdout=subprocess.PIPE, check=True).stdout
pos, rows = 0, []
for path in paths:
    end = data.index(b"\n", pos)
    size = int(data[pos:end].split()[2])
    start = end + 1
    rows.append((path[len(prefix):],
                 hashlib.sha256(data[start:start + size]).hexdigest()))
    pos = start + size + 1
rows.sort()
with open("docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256",
          "w", encoding="utf-8", newline="\n") as handle:
    for relative, digest in rows:
        handle.write("%s  %s\n" % (digest, relative))
PY
```

---

## 1. 发布前置检查清单

发布人执行 `create_skill_draft` **之前**逐项打勾。前 6 项已于 2026-12-06 在
`FINAL_CODE_SHA = fd4799b82d4db1c157e6dcff61cd65bffcdca54d` 本地实测；第 7–8 项只能在发布时执行，保持未勾选。

- [x] **14 个 Python 测试文件全绿**：`discover -s scripts/tests -p 'test_*.py'`
      → 合计 `Ran 510 tests`（无 skip；`FINAL_CODE_SHA` 实测）。
- [x] **追溯 45 命中 + FR-042 UNVERIFIABLE（`missing == []`）**：
      `test_traceability.TraceabilityTest.test_every_functional_requirement_has_a_test_reference`
      在套件中通过，判据是 **`def test...` 方法名**含 `fr_NNN`/`FR-NNN`（不再认注释）；
      `test_package.TraceabilityGateTest` 另断言 `missing_fr_references() == []`。
      FR-042（发布/启用/执行探针）标 **UNVERIFIABLE** —— 与 `test_traceability.UNVERIFIABLE`
      一致，不应用任何改名包装用例冒充覆盖；本次 P1–P10 未跑，故未验证。
- [x] **`vendor-manifest.sha256` 881 行校验通过**：行数实测 881；
      `test_package.VendorManifestTest` 按 `git ls-files` 文件集与 index blob 字节
      哈希校验 `skills/llm-wiki/` 快照，包测试全绿无 skip（CRLF 检出不影响判定，
      二进制按原样字节）。
- [x] **零平台源码改动**：`git diff --stat packages/ skills/llm-wiki/` 输出为空。
- [x] **提交树无运行期缓存**：`git ls-files -- skills/personal-work-kb` 共 67 条，无 `__pycache__/`、无 `.pyc`
      （`test_package` 的 `test_fr_044_committed_package_has_no_pycache_or_pyc` 同样钉住）。
- [x] **工作区干净**：`git status --porcelain` 仅既有未跟踪 `scripts/lib/__pycache__/`（未入库）；无已跟踪改动。
- [ ] **准备发布副本时排除运行期缓存**（发布时执行）：用 `git archive <commit> skills/personal-work-kb`
      解包，或只复制 `git ls-files -- skills/personal-work-kb` 列出的 67 个 tracked 文件；
      **不要**直接 `cp -r` 整个目录。若已复制，先执行
      `find <目标目录> -type d -name __pycache__ -prune -exec rm -rf {} +` 并确认无 `.pyc`。
      原因：包门禁只覆盖 tracked 文件（见 `.superpowers/sdd/tasks/task-17-report.md` §10.1），
      运行期缓存不会被 `git ls-files` 发现，但会被 `cp -r` 一起带进共享发布目录。
- [ ] **确认没有未清理的旧草稿**（发布时执行）：同一源目录重复 `create_skill_draft` 会生成两份草稿
      （平台已知残差），发布前在治理台确认无同源旧草稿。

资产元数据（照契约 §1，`create_skill_draft` 参数）：

| 项 | 值 |
|---|---|
| 类型 | `skill` |
| `name` | `个人业务知识库`（与 `SKILL.md` frontmatter 一致） |
| `description` | `面向民警的个人/岗位业务文档知识库：在私有项目里建库、批量登记、按需编译、带出处查询。` |
| `category` | `internal-affairs`（内勤文字） |
| `tags` | `["知识库", "文档管理", "检索", "内勤", "写作"]` |
| `visibility` | `global`（默认是 `personal`，**必须显式传**） |
| 图标 | 不单独提供，前端按分类给默认图标 |
| 版本 | 平台维护：草稿 → `1`，迭代 `+1`；不写进 `SKILL.md` |
| 许可 | `LICENSE` = MIT；`NOTICE.md` 注明 llm-wiki 上游（仓库、commit `87ef0297…`、v3.7.0、快照 2026-12-05） |

---

## 2. 发布手册（照契约 §3.2 抄成可执行步骤）

### 2.1 前置

1. 建一个**私有**项目「技能发布-个人业务知识库」，把 §1 的发布副本放进其工作区。
2. 三个角色就位：作者 `author`（建草稿/提交）、业务审核人 `business_reviewer`（治理台业务关）、
   系统管理员 `admin`（发布）。
3. 完成 §1 全部检查项。

### 2.2 四步操作

| 步 | 角色 | 动作 / 工具 | 参数 | 期望结果 | 发布人核对 |
|---|---|---|---|---|---|
| 1 | 作者 `author` | 右栏 `create_skill_draft` | `name=个人业务知识库`、`description=…`、`category=internal-affairs`、`tags=[…]`、`visibility=global`、`sourceDirectory=<发布副本的技能包路径>` | 返回 `assetId`；草稿状态 `draft` | **把 assetId 记到本文件 v0 节**；核对分类/标签/可见范围 |
| 2 | 作者 `author` | 右栏 `submit_skill_for_review` | 只传 `assetId` | `status=in_review`；内容从 `/draft/<assetId>` 复制 | 确认状态进入 `in_review` |
| 3 | 业务审核人 `business_reviewer` | 治理台 `approve_business`（**不是 MCP 工具**） | `assetId` | `in_review → pending_tech`；驳回则回 `draft` 且必须填理由 | 确认状态为 `pending_tech` |
| 4 | 系统管理员 `admin` | 右栏 `publish_skill`（工具映射 `publish_tech`） | `assetId` + `visibility=global` | `pending_tech → published` | 确认状态为 `published`、`version=1` |
| 5 | 管理员 `admin` | 治理台核对 | — | 列表可见；分类/标签正确；包内容与 `FINAL_CODE_SHA` `fd4799b8` 一致 | 抽查 `SKILL.md`、`references/` 10 份 |

**禁止**（契约 §3.2）：

- 用 `publish_skill` 跳过业务审核：`pending_tech` 是硬前置，`publish_tech` 的 `from` 只有它。
- 让 `review` 角色调 `publish_skill`：只有 `admin` 能发布，否则 `actor_not_allowed`。
- 发布后手改共享发布目录：改内容必须走 `start_iteration → submit_iteration → publish_iteration`。

### 2.3 首次发布验收（发布者自查，契约 §3.3）

全部在真栈上、用一个**私有测试项目**执行：

1. 治理台可见资产：`status=published`、`version=1`、`visibility=global`。
2. 项目资产页能搜到「个人业务知识库」并「启用」。
3. 启用后 `.opencode/skill/<assetId>/SKILL.md` 存在（Windows 为 junction）。
4. 右栏调用 skill，返回内容包含 `Base directory for this skill: <绝对路径>` 与包内 `SKILL.md` 正文。
5. 在项目内执行
   `python <技能目录>/scripts/init_kb.py --root <项目> --project-type private --dry-run`，
   期望 `data.status=planned`、`created` 为 **25 个文件 + 20 个目录**。

> 本节的验收动作同样需要真栈，本次**未跑**。第 1–4 项与 §4 的 P1/P2/P3 重合，执行时一并记录。

---

## 3. 资产启用契约（照契约 §4）

| 项 | 契约 |
|---|---|
| 入口 | 项目资产页「启用」/「停用」 |
| 启用前置 | 资产存在、`type=skill`、`status=published`、可见性允许、同名技能未占用、adapter id 未冲突 |
| 链接位置 | `<项目根>/.opencode/skill/<assetId>`（Windows `junction`，其他 `symlink`） |
| 停用 | 只删符号链接，不删共享发布目录 |
| 上限 | 每项目最多 20 个技能 |
| 刷新 | 启用/停用后需刷新内核技能缓存（`Skill.reload()`） |

启用失败按平台既有错误码转述（`asset_not_enabled`、`enablement_limit_reached` 等），
**不绕过**去手建 junction。

---

## 4. 探针 P1–P10（全部未跑）

前置：资产已 `published` + `global`；真栈运行中（`REAL_STACK_*` + 远端 PG）；一个私有测试项目
已启用该技能；执行人具备项目资产页与右栏操作权限。

| # | 探针动作 | 期望 | 状态 |
|---|---|---|---|
| P1 | 项目资产页搜索「个人业务知识库」 | 命中，`published`，可启用 | **未跑 — 需在真栈手工执行** |
| P2 | 启用后在文件工具里列 `.opencode/skill/` | 出现 `<assetId>`，指向共享发布目录 | **未跑 — 需在真栈手工执行** |
| P3 | 右栏问「这个项目有哪些技能」 | 回答含「个人业务知识库」；或 skill 工具返回含该名 | **未跑 — 需在真栈手工执行** |
| P4 | 右栏说「初始化个人业务知识库」 | 调用 `init_kb.py`，项目根出现 20 目录 + 25 文件 | **未跑 — 需在真栈手工执行** |
| P5 | 再执行一次初始化 | `status=exists`，零写入，文件 mtime 不变 | **未跑 — 需在真栈手工执行** |
| P6 | 放 2 个 docx 后说「登记一下」 | 台账 2 行、`.kb-text` 2 个文件、`index.md` 计数为 2 | **未跑 — 需在真栈手工执行** |
| P7 | 说「整理第一份」 | 出现 `wiki/sources/…md`，台账 `已编译` | **未跑 — 需在真栈手工执行** |
| P8 | 问「…讲了什么」 | 回答带 `原文路径` 或摘要页链接，来源数 1–5 | **未跑 — 需在真栈手工执行** |
| P9 | 停用资产 | `.opencode/skill/<assetId>` 消失；已建库数据仍在 | **未跑 — 需在真栈手工执行** |
| P10 | 重新启用后再次调用 | 技能仍可用，台账未变 | **未跑 — 需在真栈手工执行** |

P1–P10 全部通过才算发布验收完成；任一失败按 §5 处理并记录缺口。
**未跑就是未跑，不得填「已验证」。**

### 4.1 执行记录表（空模板，人工执行后填写）

| 探针号 | 期望 | 实得 | 通过与否 | 执行人 | 日期 |
|---|---|---|---|---|---|
| P1 | 命中，`published`，可启用 | 未跑 | — | | |
| P2 | 出现 `<assetId>`，指向共享发布目录 | 未跑 | — | | |
| P3 | 回答/工具返回含「个人业务知识库」 | 未跑 | — | | |
| P4 | 20 目录 + 25 文件 | 未跑 | — | | |
| P5 | `status=exists`，零写入，mtime 不变 | 未跑 | — | | |
| P6 | 台账 2 行、`.kb-text` 2 文件、`index.md` 计数 2 | 未跑 | — | | |
| P7 | `wiki/sources/…md` 出现，台账 `已编译` | 未跑 | — | | |
| P8 | 带原文路径或摘要页链接，来源数 1–5 | 未跑 | — | | |
| P9 | 链接消失，知识库数据仍在 | 未跑 | — | | |
| P10 | 技能可用，台账未变 | 未跑 | — | | |

---

## 5. 迭代与回滚

### 5.1 正常迭代（契约 §7.1）

| 步 | 角色 | 动作 | 说明 |
|---|---|---|---|
| 1 | 治理台/作者 | `start_iteration` | 必填变更说明；版本 `+1`；发布目录复制回作者工作副本 |
| 2 | 作者 | 修改包 | 只改 `skills/personal-work-kb/`；重跑包测试与全量 Python 套件 |
| 3 | 作者 | `submit_iteration`（右栏） | 工作副本 → `pending/`；不改版本号 |
| 4 | 管理员 | `publish_iteration` | `pending/` → 发布目录；已启用项目链接指向同一发布目录，**自动生效** |
| 5 | 运维/管理员 | 重启内核或触发 `Skill.reload()` | 内核不热重载技能内容，改完必须重启 |

### 5.2 回滚设计（契约 §7.2）

平台**没有**「一键回滚到上一版」。

| 场景 | 做法 | 代价 |
|---|---|---|
| 刚发布就发现致命问题 | `take_offline`（admin） | 阻止**新**启用；**已启用项目的链接仍在**，需逐项目停用 |
| 已扩散，要退内容 | `start_iteration` → 用上一个 git tag/commit 的包覆盖 → `submit_iteration` → `publish_iteration` | 版本号继续 `+1`，不复用旧号 |
| 只影响新建库 | 新版 `init_kb.py` 保持向后兼容（只补缺失文件，不覆盖已有文件） | 旧库继续可用 |

> **诚实说明：`take_offline` 不是回滚。** 它只挡新启用，已启用项目的 junction 仍指向共享发布目录；
> 真正的回滚是「**用旧内容发一版新版本**」（版本号继续 +1）。

### 5.3 回滚演练手册（本次未跑）

前置：已有至少一个 `published` 版本（如 v1）；回滚目标有可取的 git tag 或 commit；
真栈运行中；操作人具备作者 + 管理员角色。

| 步 | 角色 | 动作 | 断言 / 记录 |
|---|---|---|---|
| 1 | 作者/管理员 | 记录当前版本与回滚目标（版本、tag/commit、时间、原因） | 目标内容可从 git 直接取回 |
| 2 | 作者 | `start_iteration`（填变更说明） | 版本号 `+1`（如 v1 → v2）；发布目录复制回工作副本 |
| 3 | 作者 | 用回滚目标的包覆盖工作副本 | 文件与 `git show <tag>:…` 一致；重跑包测试全绿 |
| 4 | 作者 | `submit_iteration` | 进入 `pending/`；版本号不变 |
| 5 | 管理员 | `publish_iteration` | `pending/` → 发布目录；版本号仍为 `+1` 后的新号 |
| 6 | 运维/管理员 | 重启内核或 `Skill.reload()` | 已启用项目自动读新内容 |
| 7 | 管理员 | 抽查启用了该技能的项目 | 技能内容与回滚目标一致；台账/知识库数据未变 |

**本次状态：未跑 — 需在真栈手工执行。** 当前没有已发布版本、没有可回滚的 tag/commit，
演练无法开始；不得把 `take_offline` 演练当作回滚演练记录。

### 5.4 回滚点记录格式

每次发布/回滚在 `RELEASE.md` 追加一条：

| 字段 | 含义 |
|---|---|
| 版本 | 资产版本号（如 `v1`） |
| tag / commit | 可直接取回旧包内容的 git tag 或 commit（只写版本号不算回滚点） |
| 时间 | 记录时间（`YYYY-MM-DD HH:MM`） |
| 原因 | 发布/回滚原因 |
| 探针 | 本次 P1–P10 逐项结果（通过 / 未跑 + 原因） |
| 结果 | 回滚后版本号与抽查结论 |

模板（与契约 §8 一致）：

```markdown
## v<资产版本> · <YYYY-MM-DD>
- assetId: asset_xxx
- 包：skills/personal-work-kb @ <git commit>
- 文件数/大小：
- 新增/修复：
- 已知缺口：
- 探针：P1–P10 通过 / 未跑（逐项）
- 回滚点：<git tag 或 commit>
```

---

## 6. 未跑清单与前置条件

| 项 | 状态 | 需要的前置条件 |
|---|---|---|
| 发布步 1 `create_skill_draft` | **未跑** | 私有「技能发布-个人业务知识库」项目；作者账号；发布副本；MCP 右栏工具 |
| 发布步 2 `submit_skill_for_review` | **未跑** | 步 1 返回的 `assetId`；作者账号 |
| 发布步 3 治理台 `approve_business` | **未跑** | 业务审核人账号 + 治理台；资产处于 `in_review` |
| 发布步 4 `publish_skill` | **未跑** | 系统管理员账号；资产处于 `pending_tech` |
| 发布后自查（§2.3） | **未跑** | 资产 `published` + `global`；真栈；私有测试项目 |
| P1–P10 探针（§4） | **未跑** | 同上 + 私有测试项目已启用技能；内核/真栈浏览器 |
| 回滚演练（§5.3） | **未跑** | 已发布版本 + 可回滚的 git tag/commit；真栈；作者 + 管理员账号 |
| 打 tag（回滚点） | **未打** | 发布完成并经授权后，在发布提交上打 tag；本次无授权/无发布，未创建 |
| 根 `bun run lint` | **实跑失败（既有平台基线，非本 feature 改动）** | 2026-12-06 在 worktree 实跑：`Found 9991 warnings and 32 errors.` / `error: script "lint" exited with code 1`；错误集中在 `packages/app/e2e/**` 等既有 TS 文件 |
| 根 `bun run typecheck` | **实跑失败（既有平台基线，非本 feature 改动）** | 2026-12-06 实跑：`Tasks: 29 successful, 32 total` / `Failed: @opencode-ai/enterprise#typecheck`；另有 `@opencode-ai/console-app` 报找不到 `bun:test` / `vite` 等模块（TS2307） |
| 受影响包 `bun test`（零回归证明） | **未跑** | 需先让上述 `lint`/`typecheck` 基线恢复或按 CI 口径单独执行 |

**当前可确认的事实**：包本身的 Python 门禁已通过（§1 前 6 项）；根 `lint`/`typecheck` 实跑失败，
不得声称通过；发布链路与运行期行为（assetId、资产状态、tag、P1–P10、回滚）**一律未验证**。
发布前请按 §1–§5 在真栈逐项执行并回填。
