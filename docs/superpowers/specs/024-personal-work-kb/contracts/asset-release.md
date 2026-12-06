# 契约 · 资产发布（AI 资产通道）

**Feature**: 024-personal-work-kb | **Spec**: [../spec.md](../spec.md) | **Research**: [../research.md](../research.md)

本契约锁定「个人业务知识库」作为一个 **skill 类型 AI 资产**如何进入平台、如何被项目启用、
如何验收与回滚。全部复用既有资产通道，**零源码改动**（FR-045）。

---

## 1. 资产元数据

| 项 | 值 | 依据 |
|---|---|---|
| 类型 | `skill` | `knowledge_base` 生命周期未接入（`service.ts:665-676` 报 `unsupported_asset_type`），本 feature 不做平台改造 |
| 显示名 `name` | `个人业务知识库` | 与 `SKILL.md` frontmatter `name` 一致，便于 `skillNameOf` 与界面识别 |
| `SKILL.md` `name` | `个人业务知识库` | 内核按 frontmatter 名注册技能 |
| 描述 `description` | `面向民警的个人/岗位业务文档知识库：在私有项目里建库、批量登记、按需编译、带出处查询。` | ≤ 200 字，不使用「API/脚本/哈希」等词 |
| 分类 `category` | `internal-affairs`（内勤文字） | 命中 `categories.ts:17-27` 的 seed；新增分类只改 seed，不在工具里另列 |
| 标签 `tags` | `["知识库", "文档管理", "检索", "内勤", "写作"]` | 便于治理台筛选 |
| 可见范围 `visibility` | `global` | 面向全平台民警；`create_skill_draft` 默认是 `personal`，**必须显式传 global** |
| 图标 | 不单独提供 | 前端按分类给默认图标；不新增品牌资产 |
| 版本 | 由平台维护（`draft → 1`，迭代 +1） | 不写进 `SKILL.md`（避免双份版本号） |
| 许可 | `LICENSE` = MIT；`NOTICE.md` 注明 llm-wiki 上游 | FR-043 |

**`generator_version`**（写在 `.kb-schema.md`）是**知识库格式版本**，与资产版本无关；
用于探针判断已建库是否兼容新版脚本（不兼容时提示跑 `init_kb.py` 补文件，不自动迁移）。

---

## 2. 发布包

| 项 | 约束 | 校验 |
|---|---|---|
| 根目录 | `skills/personal-work-kb/` | `test_package.py` |
| 必备 | `SKILL.md`、`LICENSE`、`NOTICE.md`、`README`（可选） | 缺失即红 |
| 文件数 | < 80 | `test_package.py` |
| 总大小 | < 2MB | `test_package.py` |
| 禁止目录 | `deps/`、`workbench/`、`adapters/`、`platforms/`、`graph/`、`.git/`、`node_modules/` | 出现即红 |
| 上游快照 | `skills/llm-wiki/` 与 `vendor-manifest.sha256` 已删除（2026-12-06 裁定）；`llm-wiki-VENDORED.md` 保留处置记录 | `UpstreamAttributionTest` 断言两路径均不存在 |
| 上游归属 | `NOTICE.md` 写仓库 URL、commit `87ef029732a3175e65e9e6d77403e44892f9c045`、v3.7.0 | 人工核对 + 测试断言关键词 |

**发布包源**：仓库内 `skills/personal-work-kb/` 是唯一源；发布时整体复制到「技能发布」私有项目的
工作区，**不直接在仓库外改**。

---

## 3. 发布流程（MCP + 治理台）

### 3.1 前置

- 发布者：作者账号（`author`）建草稿并提交；业务审核人（`business_reviewer`）过业务关；
  系统管理员（`admin`）发布；
- 发布项目：一个**私有**项目（如「技能发布-个人业务知识库」），把包复制到其工作区；
- 同一源目录重复 `create_skill_draft` 会生成两份草稿（平台已知残差）——发布前先确认没有未清理的旧草稿。

### 3.2 步骤

| 步 | 谁 | 动作 | 参数 / 结果 |
|---|---|---|---|
| 1 | 作者 | 右栏 `create_skill_draft` | `name=个人业务知识库`、`description=…`、`category=internal-affairs`、`tags=[…]`、`visibility=global`、`sourceDirectory=<相对调用目录的技能包路径>` |
| 2 | 作者 | 右栏 `submit_skill_for_review` | 只传 `assetId`；返回 `status=in_review`；内容从 `/draft/<assetId>` 复制 |
| 3 | 业务审核人 | 治理台执行 `approve_business` | **不是 MCP 工具**；状态 `in_review → pending_tech`；驳回则回 `draft` 且必须填理由 |
| 4 | 系统管理员 | 右栏 `publish_skill` | `assetId` + `visibility=global`；工具映射 `publish_tech`；状态 `pending_tech → published` |
| 5 | 管理员 | 治理台核对 | 列表可见、分类/标签正确、包内容与仓库一致 |

**禁止**：

- 用 `publish_skill` 跳过业务审核——`pending_tech` 是硬前置，`publish_tech` 的 `from` 只有它；
- 让 `review` 角色调 `publish_skill`——只有 `admin` 能发布（`actor_not_allowed`）；
- 发布后手改共享发布目录——改内容必须走 `start_iteration → submit_iteration → publish_iteration`。

### 3.3 首次发布验收（发布者自查）

1. 治理台能看到资产，`status=published`、`version=1`、`visibility=global`；
2. 新建一个私有测试项目，在项目资产页能搜到并「启用」；
3. 启用后 `.opencode/skill/<assetId>/SKILL.md` 存在（Windows 为 junction）；
4. 右栏调用 skill，工具返回包含 `Base directory for this skill: <绝对路径>` 与包内 `SKILL.md` 正文；
5. 在该项目执行 `python <技能目录>/scripts/init_kb.py --root <项目> --project-type private --dry-run`，
   `data.status=planned`、`created` 为 25 个文件 + 20 个目录。

---

## 4. 项目启用契约

| 项 | 契约 | 源码 |
|---|---|---|
| 入口 | 项目资产页「启用」/「停用」 | `project-assets.ts:114-115` |
| 启用前置 | 资产存在、`type=skill`、`status=published`、可见性允许、同名技能未占用、adapter id 未冲突 | `启用内核` |
| 链接位置 | `<项目根>/.opencode/skill/<assetId>` | `project-skill-link.ts:29` |
| 链接类型 | Windows `junction`；其他 `symlink` | `:101-118` |
| 停用 | 只删符号链接，不删共享发布目录 | `unlinkSkill` `:122-131` |
| 上限 | 每项目最多 20 个技能 | `enablement.ts:34` |
| 刷新 | 启用/停用后内核技能缓存需刷新；`Skill.reload()` 同时清发现与状态缓存 | `skill/index.ts:388` |
| 多租户隔离 | 共享项目不因启用而共享知识库内容：知识库只落在各自项目目录 | 本 feature 设计 |

**本 feature 不新增**：不新写启用接口、不新写链接逻辑、不改上限、不改前端页面。
若启用失败，按平台既有错误码转述（`asset_not_enabled`、`enablement_limit_reached` 等），
**不绕过**去手建 junction。

---

## 5. 技能调用契约（内核 → 技能）

| 项 | 契约 | 源码 |
|---|---|---|
| 发现 | `{skill,skills}/**/SKILL.md`，跟随符号链接 | `skill/index.ts:24` |
| 优先级 | 项目 `.opencode/skill/<assetId>` 最高 | TIER |
| 返回 | `<skill_content>` 正文 + `Base directory for this skill: <abs>` | `tool/skill.ts:48-60` |
| 相对路径 | 以技能目录为基准 | 同上 |
| 项目合同 | 项目根 `AGENTS.md` 自动加载（`findUp` 第一份命中） | `session/instruction.ts:110-140` |
| 工作目录 | shell 默认项目实例目录 | `tool/shell.ts:612-614` |

`SKILL.md` 必须：

- frontmatter 精确两键 `name` / `description`（`test_package.py` 断言）；
- 明确写「脚本目录 = `Base directory for this skill` + `/scripts`」；
- 明确写「所有 `--root` 必须是当前项目根；不确定时先 `pwd`」；
- 说明「`python` 不存在则用 `python3`」；
- 不写死 assetId / 租户 / 内网域名。

---

## 6. 探针（发布后验证，SC-009）

在真栈（`REAL_STACK_*`）上，用一个私有测试项目执行：

| # | 探针 | 期望 |
|---|---|---|
| P1 | 项目资产页搜索「个人业务知识库」 | 命中，`published`，可启用 |
| P2 | 启用后在文件工具里列 `.opencode/skill/` | 出现 `<assetId>`，指向共享发布目录 |
| P3 | 右栏问「这个项目有哪些技能」 | 回答含「个人业务知识库」；或 skill 工具返回含该名 |
| P4 | 右栏说「初始化个人业务知识库」 | 调用 `init_kb.py`，项目根出现 20 目录 + 25 文件 |
| P5 | 再执行一次初始化 | `status=exists`，零写入，文件 mtime 不变 |
| P6 | 放 2 个 docx 后说「登记一下」 | 台账 2 行、`.kb-text` 2 个文件、`index.md` 计数为 2 |
| P7 | 说「整理第一份」 | 出现 `wiki/sources/…md`，台账 `已编译` |
| P8 | 问「…讲了什么」 | 回答带 `原文路径` 或摘要页链接，来源数 1–5 |
| P9 | 停用资产 | `.opencode/skill/<assetId>` 消失；已建库数据仍在 |
| P10 | 重新启用后再次调用 | 技能仍可用，台账未变 |

P1–P10 全部通过才算发布验收完成；任一失败按 §7 回滚并记录缺口。

---

## 7. 迭代与回滚

### 7.1 正常迭代

| 步 | 动作 | 说明 |
|---|---|---|
| 1 | `start_iteration`（治理台/作者） | 必填变更说明；版本 +1；发布目录复制回作者工作副本 |
| 2 | 修改包 | 只改 `skills/personal-work-kb/`；重跑包测试 |
| 3 | `submit_iteration`（右栏，作者） | 工作副本 → `pending/`；不改版本号 |
| 4 | `publish_iteration`（管理员） | `pending/` → 发布目录；已启用项目的链接指向同一发布目录，**自动生效** |
| 5 | 重启内核或触发 `Skill.reload()` | 内核不热重载技能内容（`real-stack-serves-code-from-boot`） |

### 7.2 回滚

平台**没有**「一键回滚到上一版」：

| 场景 | 做法 | 代价 |
|---|---|---|
| 刚发布就发现致命问题 | `take_offline`（admin） | 阻止新启用；**已启用项目链接仍在**，需逐项目停用 |
| 已扩散，要退内容 | `start_iteration` → 用上一个 git tag 的包覆盖 → `submit_iteration` → `publish_iteration` | 版本号继续 +1，不复用旧号 |
| 只影响新建库 | 新版本 `init_kb.py` 保持向后兼容（只补缺失文件，不覆盖） | 旧库继续可用 |

**诚实说明**：`take_offline` 不是回滚；真正的回滚是「用旧内容发一版新版本」。
`使用说明.md` / 发布记录必须写清这一点。

---

## 8. 发布记录（`RELEASE.md`，仓库内）

放在 `docs/superpowers/specs/024-personal-work-kb/RELEASE.md`，每次发布追加一节：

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

- `assetId` 只写在发布记录，**不写进包内任何文件**；
- 探针未跑必须写「未跑」，不得写「已验证」（TDD-009）。

---

## 9. 与平台既有能力的对应（防止重复造轮子）

| 需求 | 复用的既有能力 | 本 feature 是否新建 |
|---|---|---|
| 资产入库 | `create_skill_draft` | 否 |
| 提交审核 | `submit_skill_for_review` | 否 |
| 业务审核 | 治理台 `approve_business` | 否 |
| 发布 | `publish_skill` → `publish_tech` | 否 |
| 版本迭代 | `start_iteration` / `submit_iteration` / `publish_iteration` | 否 |
| 下线/归档 | `take_offline` / `archive` | 否 |
| 项目启用/停用 | `POST /openhive/project/assets/enable|disable` | 否 |
| 技能链接 | `project-skill-link.ts`（junction） | 否 |
| 启用上限 | `enablement.ts`（20） | 否 |
| 技能发现/缓存 | `skill/index.ts` + `Skill.reload()` | 否 |
| 项目合同 | 根 `AGENTS.md` 自动加载 | 否 |
| PDF 读取 | `tool/read.ts` 附件通道 | 否 |
| docx/xlsx 抽取算法 | `case-text.ts` / `case-sheet.ts` 移植 | 仅移植，不改源 |
| 文件工具 | 内核原生 read/write/edit/glob/grep | 否 |
| 前端页面 | 项目资产页 + 右栏 | 否 |

**零 `packages/*` 改动**是发布前置条件：`git diff --stat packages/` 必须为空。
