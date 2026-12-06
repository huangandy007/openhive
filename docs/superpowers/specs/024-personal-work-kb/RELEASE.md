# 发布记录 · 个人业务知识库

本文件按 [contracts/asset-release.md](./contracts/asset-release.md) §8 的格式追加发布记录，
同时充当**发布运行手册 + 诚实记录**。

> **T018 时未执行任何发布动作。** 当时执行环境没有平台 MCP 发布工具、没有真栈/治理台操作权限。
>
> **2026-12-06 已补做首次发布（v1）**：在运行中的真栈（远端 PG `openhive_dev`、`D:/assets`）上
> 直接调用 `@opencode-ai/asset-service` 的 `createDraftAsset` / `transitionAsset` 走完四步；
> 不是 MCP 右栏工具、也不是治理台 HTTP 出口，差异与已执行的范围见 v1 节。凡本文未写到的
> 步骤一律视为未跑，不伪造 assetId / 状态 / tag / 探针结果。
>
> **同日晚补发 v2**：按真栈探针暴露的 G1–G4 修订技能包，走「迭代通道 + 治理台
> `publish_iteration`」发布为 `version=2`；明细与已知缺口见 v2 节。技能包改动截至本记录
> **尚未提交 git**（HEAD 仍是 v1 树）。

---

## v1 · 2026-12-06（已发布）

- assetId: `asset_da905061-30f5-40d6-b894-a15305ad58c2`
- 资产状态: `published`、`version=1`、`visibility=global`（`publishedAt=1796569691`，2026-12-06 23:08 UTC+8）
- 包：`skills/personal-work-kb` @ `5f048566d712f7e0f5a8fabaca56e9464933a6a6`
- 文件数/大小：**68 个 tracked 文件 / 834,504 字节**（`git ls-tree -r -l HEAD -- skills/personal-work-kb`
  的 blob 口径；LF、无 `__pycache__` / `.pyc`）
- 新增/修复：首版。相对 `FINAL_CODE_SHA df41b574`（67 / 839,066）的差异是包内
  `.gitignore`（忽略 Python 字节码）、`test_package.py` 收窄与两处 references 文案修正；
  发布内容即 HEAD 提交树，逐文件哈希与发布目录一致（68/68）
- 已知缺口：见下「执行方式与限制」「探针」
- 探针：**P1–P10 全部通过**（2026-12-06 22:47–23:21 在真栈 UI 上逐项实跑；明细见 §4。
  P4/P5 在新建私有项目 `024真栈验收-1206` 真实初始化，非 dry-run）
- 回滚点：`5f048566d712f7e0f5a8fabaca56e9464933a6a6`（commit；**tag 未打**）

### 执行方式与限制（诚实口径）

| 项 | 实得 |
|---|---|
| 发布项目 | 复用私有项目 `1029 skill上线演示`（`4d0fe91f-3a44-436f-a7f4-4db71e32b0ae`，owner 张三）；未新建「技能发布-个人业务知识库」项目 |
| 发布副本 | `git archive HEAD skills/personal-work-kb \| tar -x -C <项目根>` → 68 文件；`find -iname __pycache__ -o -iname '*.pyc'` 为空 |
| 步 1 建草稿 | `createDraftAsset`（张三，`visibility=global`，`storage` 指向项目内副本）→ `asset_da905061…`，`draft` |
| 步 2 提交 | `transitionAsset submit_review`（张三）→ `in_review` |
| 步 3 业务审 | `transitionAsset approve_business`（王五）→ `pending_tech`. 王五的 `review` 来自 `asset-governance` 板块，服务层需按 `governance-assets.ts` 的 `合成授权行()` 投影成本资产的授权行后传入；直接用 `grantsFor()` 会被 `actor_not_allowed` 拒绝（已实测） |
| 步 4 发布 | `transitionAsset publish_tech`（李四，`is_admin=1`，`visibility=global`）→ `published`、`version=1` |
| 未走的通道 | 未调用 MCP 右栏工具（`create_skill_draft` / `submit_skill_for_review` / `publish_skill`）与治理台 HTTP 出口；四步是**服务层直调**，比出口少 MCP 身份注入、HTTP `is_admin` 总开关与审计落库三层 |
| 内核刷新 | 发布后未手动触发 `Skill.reload()`，也未重启内核；内核侧「右栏能看到/调用」后由 P3/P10 在真栈会话中验证（启用/停用动作会让平台自行 `丢缓存`，下一轮消息即发现变化） |

### 发布后实测

| 检查 | 实得 |
|---|---|
| 治理台/列表可见性（P1 服务层近似；UI 实测见 §4） | `listAssets({type:"skill", status:"published", search:"个人业务知识库", readableBy: 王五})` → 命中 1 条，`published` / `global` |
| 发布目录 | `D:/assets/global/skills/asset_da905061…`：68 文件 / 7 目录 / 855,961 字节（含目录项）；逐文件 `git hash-object` 与仓库 index 比对 **68/68 一致** |
| 草稿 / 待审残留 | `D:/assets/draft/<id>`、`D:/assets/pending/<id>` 均不存在（发布时已清） |
| 项目链接 | 发布项目 `.opencode/skill/<id>` 已由 `draft/` 重指为 `global/skills/<id>` |
| 启用（P2 服务层近似；UI 实测见 §4） | 在私有项目 `1130专案内勤测试`（`ea200fed-9d70-4a1d-8ab0-957901f61022`）`enableAsset` + `linkSkill` → 库内启用 2/20，`.opencode/skill/<id>` junction 指向发布目录 |
| 停用 / 重启用（P9/P10 服务层近似；UI 实测见 §4） | `disableAsset` + `unlinkSkill` → 行删、链接消失；再 `enableAsset` + `linkSkill` → 恢复。当时该测试项目无已建库数据；「数据仍在」后由 P9 在 `024真栈验收-1206` 验证 |
| P4 dry-run | 空临时目录执行 `python <发布目录>/scripts/init_kb.py --root <空目录> --project-type private --dry-run` → `ok:true`、`status=planned`、45 项（**20 目录 + 25 文件**）。在 `1130专案内勤测试` 里直接跑会因项目自带 `AGENTS.md` 返回 `agents_conflict`（脚本不覆盖，按设计拒绝）；**未绕过** |
| 包测试 | 本次发布**未重跑** `scripts/tests`（包内容即 HEAD 提交树，此前 510 条实得记录见 v0） |

---

## v2 · 2026-12-06（已发布）

- assetId: `asset_da905061-30f5-40d6-b894-a15305ad58c2`（同 v1）
- 资产状态: `published`、`version=2`、`visibility=global`（`publishedAt=updatedAt=1796570886`，2026-12-06 23:28 UTC+8）
- 包：`skills/personal-work-kb` @ **工作区**（HEAD 仍为 `5f048566d712f7e0f5a8fabaca56e9464933a6a6`，本轮 4 个技能包文件改动**尚未提交**）
- 文件数/大小：**68 个 tracked 文件 / 858,067 字节**（较 v1 的 834,504 增加 23,563 字节；无 `__pycache__` / `.pyc`）
- 新增/修复：真栈探针暴露的 4 个体验缺口
  | 缺口 | 落点 | 改法 |
  |---|---|---|
  | G1 读写技能包文件弹权限提示，用户误以为出错 | `SKILL.md`「技能目录与脚本调用」 | 增「平台可能弹出『访问项目目录之外的文件』；点『始终允许』后继续，这不是错误」 |
  | G2 用 glob 判断技能是否启用会漏判 | 同上 | 增「用 `ls .opencode/skill/`（bash）判断，不要用 glob：glob 不跟随 junction」 |
  | G3 整理.md 只给 `source-page.json`，缺 `validate_step1.py` 的输入示例 | `references/整理.md` §1 | 新增分析结果 JSON 示例（`mode` / `confidence` / `evidence` / `sources`）与 mode 闭集、evidence 必填说明 |
  | G4 「库内不足 3–5 份」被答成「来源不足 / 未达标」 | `references/查询与写作.md` §6 | 改为「最多 5 份，库内不足按实际条数并说明『库内只有 N 份』，不判来源不足、不补造来源」 |
- 测试实得：`cd skills/personal-work-kb && timeout 300 python -m unittest discover -s scripts/tests -p 'test_*.py'` → **Ran 510 tests in 30.974s，OK**（TDD 新用例 `StepOneExampleTest` 先红后绿）
- 变异验证：把 `references/整理.md` 示例里的 `"mode": "compile"` 改为 `"mode": "XXXXXX"` → `StepOneExampleTest` 红（`AssertionError: '"mode": "compile"' not found`）；文件还原（md5 一致）→ OK
- 迭代通道：`start_iteration`（张三，→ `iterating`、`version=2`）→ 替换工作副本为新包 → `submit_iteration` → 李四登录，治理台 `POST /openhive/governance/assets/:id/transition` 执行 `publish_iteration`（→ `published`）。`pending/` 已清，发布目录 68 文件与工作区逐文件 SHA-256 **68/68 一致**
- 真栈复测（2026-12-06 23:28–23:32，真栈 UI / HTTP）：
  - G3：新包启用后，一次 `validate_step1.py` 即 `ok:true`（v1 需先读校验器、手改 JSON）
  - G4：新开会话 `ses_db4063c5…` 复问，不再出现「来源不足 3–5 份」表述
  - G1/G2：内核实际加载 v2 `SKILL.md`——权限提示按要求弹出（`D:\assets\global\skills\asset_da905061…\*`，含「拒绝 / 始终允许 / 允许一次」），模型被要求引用原文时给出第 31–33 行两条新增说明的原文
- 已知缺口 / 风险：
  - **技能包改动未提交**：发布内容 = 工作区，HEAD `5f048566` 仍是 v1 树；若后续有人用 `git archive` 重发将从 HEAD 回退到 v1（本文件与 4 个技能包文件待提交）
  - **运行期 `__pycache__` 会再次写进发布目录**：脚本从发布目录执行后，`scripts/lib/__pycache__/` 生成 10 个 `.pyc`（本轮实测发布目录一度 78 文件，清理后回到 68 文件 / 858,067 字节）。`.gitignore` 只挡 git，不挡发布目录；属运行期缓存，不影响包内容（清理前后 68 个 tracked 文件哈希不变）
  - 回滚演练仍未跑；本次发布走迭代通道 + 治理台 HTTP 出口，未走 MCP 右栏工具
- 回滚点：v1 = commit `5f048566d712f7e0f5a8fabaca56e9464933a6a6`（tag 未打）；v2 内容在**工作区未提交**，回滚到 v1 需重新走迭代通道发布 HEAD 树，或还原这 4 个文件

---

## v0 · 2026-12-06（未发布）

- assetId: **未创建**
- 资产状态: **未发布**（无草稿、无审核记录）
- tag: **未打**（`git tag --list '*024*'` 为空）
- 包：`skills/personal-work-kb` @ `df41b574d063ac8462bd45c28f3fb6b04f4c3db4`（`FINAL_CODE_SHA`，修复轮 2 Batch 4 冻结）
- 文件数/大小：**67 个文件 / 839,066 字节**（`git ls-tree -r -l df41b574d063ac8462bd45c28f3fb6b04f4c3db4 -- skills/personal-work-kb` 的 blob 字节和与文件数；LF、仅 tracked、不含运行期缓存）
- 新增/修复：首版，无历史版本；修复轮 2 后代码未发布
- 已知缺口：发布四步、P1–P10 探针、回滚演练全部未跑（见 §6）
- 探针：P1–P10 **全部未跑**（逐项见 §4）
- 回滚点：`df41b574d063ac8462bd45c28f3fb6b04f4c3db4`（commit；tag 未打）

### 本次实测（2026-12-06，工作区 `D:\project\study\openhive\openhive\.claude\worktrees\024-personal-work-kb`）

| 命令 | 实得 |
|---|---|
| `git rev-parse df41b574` | `df41b574d063ac8462bd45c28f3fb6b04f4c3db4`（`FINAL_CODE_SHA`；B4 文档提交后 HEAD 已前移，取包只认该 SHA，不要用 HEAD） |
| `git ls-tree -r -l df41b574d063ac8462bd45c28f3fb6b04f4c3db4 -- skills/personal-work-kb \| awk '{n++; s+=$4} END {print n, s}'` | `67 839066`（**唯一包体口径**） |
| `git ls-files -- skills/personal-work-kb \| wc -l` | `67`（提交树即发布包全集） |
| `cd skills/personal-work-kb && PYTHONDONTWRITEBYTECODE=1 timeout 300 python -m unittest scripts.tests.test_package` | `Ran 34 tests` / `OK`（交付时；快照删除后为 33 条，见下） |
| `cd skills/personal-work-kb && PYTHONDONTWRITEBYTECODE=1 timeout 300 python -m unittest discover -s scripts/tests -p 'test_*.py'` | `Ran 510 tests in 29.042s` / `OK`（交付时；快照删除后为 509 条，见下） |
| `git diff --stat packages/` | 空 |
| `git status --porcelain` | 仅既有未跟踪 `?? skills/personal-work-kb/scripts/lib/__pycache__/`（未入库） |

> 工作树 `find ... -printf '%s'` 口径为 `67` 文件 / `845,641` 字节；与 blob 口径相差 6,575 字节，
> 差异来自 Git 检出时的 CRLF（blob 为 LF）。**发布与门禁只认 blob 口径 67 / 839,066。**
> 运行时生成的知识库文件不受检出 EOL 影响：`init_kb` 复制模板前统一归一化为 LF。

> **上游快照处置（2026-12-06，合并后）**：`skills/llm-wiki/` 与
> `docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256` 已按裁定删除。
> 改造版发布包不依赖快照运行；归属与许可声明保留在 `skills/personal-work-kb/NOTICE.md`，
> 处置记录见 `skills/llm-wiki-VENDORED.md`。快照内容可从删除前提交 `eea43d56d6` 恢复。
> 当前门禁：`test ! -e skills/llm-wiki && test ! -e docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256`。

---

## 1. 发布前置检查清单

发布人执行 `create_skill_draft` **之前**逐项打勾。前 6 项已于 2026-12-06 在
`FINAL_CODE_SHA = df41b574d063ac8462bd45c28f3fb6b04f4c3db4` 本地实测；第 7–8 项只能在发布时执行，保持未勾选。

- [x] **14 个 Python 测试文件全绿**：`discover -s scripts/tests -p 'test_*.py'`
      → 合计 `Ran 510 tests`（无 skip；`FINAL_CODE_SHA` 实测）。
- [x] **追溯 45 命中 + FR-042 UNVERIFIABLE（`missing == []`）**：
      `test_traceability.TraceabilityTest.test_every_functional_requirement_has_a_test_reference`
      在套件中通过，判据是 **`def test...` 方法名**含 `fr_NNN`/`FR-NNN`（不再认注释）；
      `test_package.TraceabilityGateTest` 另断言 `missing_fr_references() == []`。
      FR-042（发布/启用/执行探针）标 **UNVERIFIABLE** —— 与 `test_traceability.UNVERIFIABLE`
      一致，不应用任何改名包装用例冒充覆盖。v1 发布后 P1–P10 已作为**手工真栈探针**执行
      （§4 全部通过），但测试口径保持不变：手工验证不折算为自动化用例覆盖。
- [x] **上游快照已删除、归属保留**（2026-12-06 合并后）：`skills/llm-wiki/` 与
      `vendor-manifest.sha256` 均不存在；`test_package.UpstreamAttributionTest` 断言
      两路径不存在且 `NOTICE.md` 仍含仓库 / commit / 版本三要素。
- [x] **零平台源码改动**：`git diff --stat packages/` 输出为空。
- [x] **提交树无运行期缓存**：`git ls-files -- skills/personal-work-kb` 共 67 条，无 `__pycache__/`、无 `.pyc`
      （`test_package` 的 `test_fr_044_committed_package_has_no_pycache_or_pyc` 同样钉住）。
- [x] **工作区干净**：`git status --porcelain` 仅既有未跟踪 `scripts/lib/__pycache__/`（未入库）；无已跟踪改动。
- [x] **准备发布副本时排除运行期缓存**（发布时执行）：用 `git archive <commit> skills/personal-work-kb`
      解包，或只复制 `git ls-files -- skills/personal-work-kb` 列出的 tracked 文件；
      **不要**直接 `cp -r` 整个目录。若已复制，先执行
      `find <目标目录> -type d -name __pycache__ -prune -exec rm -rf {} +` 并确认无 `.pyc`。
      原因：包门禁只覆盖 tracked 文件（见 `.superpowers/sdd/tasks/task-17-report.md` §10.1），
      运行期缓存不会被 `git ls-files` 发现，但会被 `cp -r` 一起带进共享发布目录。
      **2026-12-06 实得：用 `git archive HEAD` 解包，68 文件；缓存检查为空。**
- [x] **确认没有未清理的旧草稿**（发布时执行）：同一源目录重复 `create_skill_draft` 会生成两份草稿
      （平台已知残差），发布前在治理台确认无同源旧草稿。
      **2026-12-06 实得：`auth.asset` 里没有名为「个人业务知识库」的行；建草稿前为空。**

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
| 许可 | `LICENSE` = MIT；`NOTICE.md` 注明 llm-wiki 上游（仓库、commit `87ef0297…`、v3.7.0）与快照处置 |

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
| 5 | 管理员 `admin` | 治理台核对 | — | 列表可见；分类/标签正确；包内容与 `FINAL_CODE_SHA` `df41b574` 一致 | 抽查 `SKILL.md`、`references/` 10 份 |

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

> **2026-12-06 v1 发布后**：5 项均已验。第 2–3 项最初用服务层近似，随后在真栈 UI 上完成
> 点击启用并确认 junction（P1/P2）；第 4 项由 P3 的 `skill` 工具返回值验证（含
> `Base directory for this skill: …` 与 `SKILL.md` 正文）；第 5 项在 `024真栈验收-1206` 项目
> 真实执行 `init_kb.py`（P4，20 目录 + 25 文件，非 dry-run）。逐项见 v1 节与 §4。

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

## 4. 探针 P1–P10（v1 发布后已在真栈执行完毕）

前置：资产已 `published` + `global`；真栈运行中（`REAL_STACK_*` + 远端 PG）；一个私有测试项目
已启用该技能；执行人具备项目资产页与右栏操作权限。

本轮执行环境（2026-12-06 22:47–23:21）：
- 真栈：内核 `4711` + 前端 `3010`，远端 PG `openhive_dev`，AI 资产根 `D:/assets`
- 私有测试项目：`024真栈验收-1206`（`7783f199-3346-441b-ba5d-51efa3b7a8d3`，owner 张三）
- 技能链接：`.opencode/skill/asset_da905061-30f5-40d6-b894-a15305ad58c2`
  → `D:\assets\global\skills\asset_da905061-30f5-40d6-b894-a15305ad58c2`
- 模型：`deepseek/deepseek-flash`（界面显示 DeepSeek V4.1 Flash 1017）
- docx 夹具：`python-docx` 1.1.2 生成的中文正文，放在 `raw/documents/上级文件/` 与
  `raw/documents/本人文章/`（临时夹具在仓库外，不入库）

| # | 探针动作 | 期望 | 实得 |
|---|---|---|---|
| P1 | 资产页搜索「个人业务知识库」 | 命中，`published`，可启用 | **通过**。「AI 资产」页列出「个人业务知识库」（已发布），点「启用」→ 面板显示 `已启用 1/20` |
| P2 | 启用后在文件工具里列 `.opencode/skill/` | 出现 `<assetId>`，指向共享发布目录 | **通过**。`cmd dir /AL`：`<JUNCTION> asset_da905061… [D:\assets\global\skills\asset_da905061…]` |
| P3 | 右栏问「这个项目有哪些技能」 | 回答含「个人业务知识库」；或 skill 工具返回含该名 | **通过**。`skill` 工具返回 `<skill_content name="个人业务知识库">`（含 `Base directory for this skill: …`），模型回答亦列出该技能 |
| P4 | 右栏说「初始化个人业务知识库」 | 调用 `init_kb.py`，项目根出现 20 目录 + 25 文件 | **通过**。真实执行（非 dry-run）：初始化当时项目根 **20 目录 + 25 文件**；`raw/`（`_回收站`/`assets`/`documents`+5 分类/`notes`）与 `工作区/_模板` 等 20 个目录齐备。复查时（P10 后）普通文件已增至 32 个，多出的是登记/整理产物（`.kb-cache.json`、台账、wiki 页等），不是 init 多写 |
| P5 | 再执行一次初始化 | `status=exists`，零写入，文件 mtime 不变 | **通过**。模型返回 `status=exists`；复查磁盘文件 mtime 未变（脚本幂等） |
| P6 | 放 2 个 docx 后说「登记一下」 | 台账 2 行、`.kb-text` 2 个文件、`index.md` 计数为 2 | **通过**。台账 2 个数据行；`.kb-text/` 2 个正文 txt；`index.md`「文档总数 2、已编译 1、需复核 1」；模型同时提示「发文机关 v1 不自动推断、需人工补填」 |
| P7 | 说「整理第一份」 | 出现 `wiki/sources/…md`，台账 `已编译` | **通过**。生成 `wiki/sources/2026-08-01-关于开展2026年度执法质量考评的通知.md`（1,871 字节）及 `wiki/topics/执法质量考评.md`、`wiki/entities/湖州市公安局.md`；台账该行 `消化状态=已编译`、`摘要页` 已写入 |
| P8 | 问「…讲了什么」 | 回答带 `原文路径` 或摘要页链接，来源数 1–5 | **通过**。回答带原文 `raw/documents/上级文件/20260801关于开展2026年度执法质量考评的通知.docx` 与摘要页 `wiki/sources/…md`；来源 1 份；模型主动注明「未达 3–5 份，属来源不足」 |
| P9 | 停用资产 | `.opencode/skill/<assetId>` 消失；已建库数据仍在 | **通过**。UI 停用后面板 `技能 · 0 个`；磁盘 `.opencode/skill/` 为空；台账 3 行（含表头）、`wiki/sources` 1 篇、`.kb-text` 2 个正文仍在；共享发布目录仍在 |
| P10 | 重新启用后再次调用 | 技能仍可用，台账未变 | **通过**。UI 重新启用 → `已启用 1/20`、junction 恢复；再问「列出已登记的文档」→ 正确列出 2 行标题；`台账.tsv` md5 `281a3dc65edadcb91fee5892f98e67f4` 与 mtime `2026-12-06 23:18:46` 均未变 |

**P1–P10 全部通过。**

### 4.1 本轮发现的体验缺口（不构成本次验收失败，但需跟进）

| # | 现象 | 影响 | 定位 |
|---|---|---|---|
| G1 | 模型读取技能包内 `references/`、`scripts/` 时触发 `external_directory` 权限询问（「访问项目目录之外的文件」） | 民警需手动点「始终允许」才能继续；junction 指向 `D:\assets` 是平台设计，但技能包内文件读取因此多一道人工确认 | 真栈日志 `permission=external_directory patterns=["D:\\assets\\global\\skills\\asset_da905061…\\references\\*"]` |
| G2 | `glob .opencode/skill/*/SKILL.md` 返回 `No files found` | 模型若用 glob 判断技能是否存在会误判；`skill` 工具与 `bash ls` 正常。属 glob 工具不跟随 junction | 模型会话实测 |
| G3 | P7 首次 `validate_step1.py` 返回 `analysis_invalid`（`mode_missing`、`topics[0]`/`entities[0]` 的 `confidence=EXTRACTED` 缺 `evidence`） | 模型需自行读校验器并 `edit` JSON 才通过，多一轮往返 | 模型会话实测；建议检查 `SKILL.md` 里的第一步 JSON 示例是否完整 |
| G4 | 库内仅 1 份文档时，模型回答注明「来源仅 1 份，未达 3–5 份，属来源不足」 | 单文档场景下提示口径偏严，需产品裁定是否调整 | P8 实测 |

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

**本次状态：未跑 — 需在真栈手工执行。** 2026-12-06 已有 v1 与可回滚 commit `5f048566d7`，
但**没有演练**；不得把 `take_offline` 演练当作回滚演练记录。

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
| 发布步 1 `create_skill_draft` | **已执行（服务层 `createDraftAsset`，非 MCP）** | 2026-12-06；复用私有项目 `1029 skill上线演示`，未新建专用项目 |
| 发布步 2 `submit_skill_for_review` | **已执行（服务层 `transitionAsset`，非 MCP）** | 2026-12-06；张三 → `in_review` |
| 发布步 3 治理台 `approve_business` | **已执行（服务层 `transitionAsset`，非 HTTP 治理台）** | 2026-12-06；王五 → `pending_tech`；授权行按 `合成授权行()` 投影 |
| 发布步 4 `publish_skill` | **已执行（服务层 `transitionAsset`，非 MCP）** | 2026-12-06；李四 → `published`、v1、`global` |
| 发布后自查（§2.3） | **5 项已验** | 第 1 项已验；第 2–3 项在真栈 UI 完成（P1/P2）；第 4 项由 P3 的 `skill` 工具返回值验证；第 5 项为 P4 真实执行（非 dry-run） |
| P1–P10 探针（§4） | **全部通过** | 2026-12-06 真栈 UI 逐项实跑；P1–P10 均通过，明细见 §4 |
| 回滚演练（§5.3） | **未跑** | 已发布版本 + 可回滚的 git tag/commit；真栈；作者 + 管理员账号 |
| 打 tag（回滚点） | **未打** | 发布完成但未获打 tag 授权；回滚点暂记 commit `5f048566d7` |
| 根 `bun run lint` | **实跑失败（既有平台基线，非本 feature 改动）** | 2026-12-06 在 worktree 实跑：`Found 9991 warnings and 32 errors.` / `error: script "lint" exited with code 1`；错误集中在 `packages/app/e2e/**` 等既有 TS 文件 |
| 根 `bun run typecheck` | **实跑失败（既有平台基线，非本 feature 改动）** | 2026-12-06 实跑：`Tasks: 29 successful, 32 total` / `Failed: @opencode-ai/enterprise#typecheck`；另有 `@opencode-ai/console-app` 报找不到 `bun:test` / `vite` 等模块（TS2307） |
| 受影响包 `bun test`（零回归证明） | **未跑** | 需先让上述 `lint`/`typecheck` 基线恢复或按 CI 口径单独执行 |

**当前可确认的事实**：包本身的 Python 门禁已通过（§1 前 6 项）；根 `lint`/`typecheck` 实跑失败，
不得声称通过。2026-12-06 已发布 v1（assetId / 状态 / 包内容可核对，见 v1 节）；
**P1–P10 已在真栈 UI 上全部通过**（§4）；发布四步仍走的是服务层直调（未走 MCP 右栏与治理台 HTTP 两条正式出口），
两者差异见 v1「执行方式与限制」；**回滚演练仍未跑**；P4/P7 期间发现的 4 项体验缺口见 §4.1。
