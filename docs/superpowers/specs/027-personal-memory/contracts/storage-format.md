# Contract: 存储格式与文件系统操作

**Feature**: `027-personal-memory` | **Entities**: [../data-model.md](../data-model.md)

定义个人记忆目录的磁盘契约、原子写入/并发/索引重建保证、长度与预算校验、导出/导入包的校验口径。测试直接对文件系统断言本契约（用临时目录夹具，脱敏数据）。

---

## C-STORAGE-1 目录与路径

- 根：`personalMemoryDirectory(root, userId)`（`packages/auth/src/workspace.ts` 导出），`root = workspaceRoot(env)`；入口必须先 `assertSafeUserId(userId, "读写个人记忆")`。
- 所有平台读写入口（工具、注入、HTTP、导入导出）都只经此函数取目录；任何 `..`、分隔符注入、其他用户路径都被拒绝（错误码 `bad_request` / `forbidden`）。
- 允许的相对路径白名单：`使用说明.md`、`AGENTS.md`、`rules/<pm_...>.md`、`memory/(experiences|procedures|knowledge|methods)/<pm_...>.md`、`_inbox/<pr_...>.json`、`_archive/<类别目录>/<pm_...>.md`（及 `_archive/_inbox/<pr_...>.json` 如需要）、`_conflicts.json`、`_promotions.json`、`_index.json`。
- 首次写入按需创建目录（`mkdir recursive`）；读取不存在目录返回「空记忆」（非错误）；读取存在但损坏/无权限返回 `read_failed`（页面显示「读取失败」，不显示 0 条）。

## C-STORAGE-2 条目文件格式

```markdown
---
id: pm_a1b2c3d4e5f6
kind: preference
scope: global
status: active
title: 结论先行
source:
  type: conversation
  ref: ses_xxx
confidence: CONFIRMED
confirmed_by: u_xxx
confirmed_at: 2026-12-20T10:00:00Z
created_at: 2026-12-20T10:00:00Z
updated_at: 2026-12-20T10:00:00Z
supersedes: null
superseded_by: null
review_at: null
---

先给结论，再给依据。
```

- frontmatter 为 YAML 子集，键顺序固定（上表顺序）以利字节稳定与差异比较；空值写 `null`；时间一律 UTC ISO 8601 秒精度（`YYYY-MM-DDTHH:mm:ssZ`）。
- 正文首尾空白裁剪后非空；正文中允许 Markdown，但禁止在正文里嵌入另一份 frontmatter（以 `---` 开头的首行转义或拒绝）。
- 解析失败（缺必填、未知 `kind/status/scope`、id 与文件名不一致、长度超限）：该条目移出索引并记日志，不删除文件；页面在该条目上显示异常提示；注入/检索跳过它（不阻断其他条目）。

## C-STORAGE-3 原子写与乐观并发

1. 写前校验 `expected_updated_at`（HTTP 请求可带；确认/工具内部写按读到的值）：与磁盘当前 `updated_at` 不一致 ⇒ 失败 `409 conflict`（返回磁盘当前 `updated_at`），不落半条。
2. 写路径：同目录临时文件 `<target>.tmp-<random>` 写入完整内容 → `fsync` → `rename` 覆盖目标；任何步骤失败清理临时文件并返回错误，原文件保持原样。
3. 多文件变更（如 REFINE：旧版归档 + 新版写入；导入：整目录替换）按「先写临时/新位置，再切换」顺序执行；中途失败不留下只写了一半的条目文件，必要时用 `_archive/` 旧版回退。
4. 写成功后同一次操作内更新 `_index.json`（bump `version`）；索引写失败只记日志 + 返回 `index_stale: true`，条目真相不受影响；下一次读取发现索引缺失/损坏则全量重建。
5. 写后写审计（`recordAuditEvent`），审计失败 warn 不阻断业务。

## C-STORAGE-4 索引重建

- 输入：扫描 `rules/` 与 `memory/` 下所有 `*.md` 及 `_archive/`（用于统计/回滚展示）+ `_inbox/*.json`（待确认计数）。
- 输出：`_index.json`（结构见 data-model §4.3）；`version = 旧索引 version + 1`（索引缺失或首次生成从 1 起，单调递增）；`stats` 合并保留已有键。
- 幂等：同一磁盘状态重建得到除 `generated_at` 与 `version` 外完全一致的内容；不修改任何条目文件。
- 损坏容错：解析失败的文件记入日志并跳过；索引文件本身损坏直接重建覆盖。

## C-STORAGE-5 校验规则（写入期，全部拒绝而非截断）

| 规则 | 拒绝错误码 | 提示口径（中文、不含内部术语） |
|---|---|---|
| kind 不在 9 类闭集 | `invalid_kind` | 类别不在可选范围内 |
| scope 非法 / 标签不合法 / 当前项目无法选该场景 | `invalid_scope` | 适用范围不可用 |
| title 超限（规矩 30 / 资料 50） | `title_too_long` | 标题过长，请精简 |
| body 超限（规矩 150 / 资料 2000） | `body_too_long` | 内容超出上限，请拆成多条，或改存项目 / 知识库文件指针 |
| 常驻预算满（写入后按**全量 active 常驻条目（所有作用域）**将超 1500 字或 30 条） | `rules_budget_exceeded` | 常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许 |
| `updated_at` 不一致 | `conflict` | 这条记忆已被修改，请刷新后再试 |
| 空标题/空正文 | `bad_request` | 标题和内容不能为空 |
| 保留名 skill 名（009 草稿/提交，跨模块校验） | `reserved_name` | 该名称为系统保留，不能作为资产 |

> 「超限拒绝新增并引导合并 / 降级 / 替换」同时适用于页面新增与确认卡确认；**不落半条**。

## C-STORAGE-6 导出件（FR-051）

- `GET /openhive/personal-memory/export?format=zip`（默认）返回 `application/zip`，文件名 `personal-memory-<userId>-<YYYYMMDD-HHmmss>.zip`。
- zip 内布局与 `manifest.json` 如 data-model §10；`manifest.files[].sha256` 对每个文件字节计算；`manifest.counts = { entries, rules, memories, pending, archived, conflicts, promotions }`。
- `format=markdown` 返回单个 `.md` 合并文档：每条含标题、类别、作用域、更新时间、条目 id（`pm_…`，便于对照）与正文；**不含** `_inbox/`、`_archive/`、`_conflicts.json`、`_promotions.json`、`_index.json`；仅用于阅读，**不能用于导入**（导入只接受 zip）。

## C-STORAGE-7 导入件（FR-051）两步契约

`POST /openhive/personal-memory/import/validate`（`multipart/form-data` 或 `application/octet-stream` 上传 zip，字段/正文 ≤50MB 硬上限）→ 成功：
```json
{
  "ok": true,
  "importId": "im_<12位>",
  "summary": { "entries": 42, "rules": 12, "memories": 30, "pending": 3, "archived": 5, "conflicts": 1 },
  "warnings": ["…"],
  "expiresAt": "2026-12-20T11:00:00Z"
}
```
失败：`{ "ok": false, "code": "invalid_export", "errors": [{ "path": "…", "code": "bad_frontmatter|too_large|bad_path|sha_mismatch|unsupported_version|limit_exceeded", "message": "…" }] }`，**现有目录零改动**。

`POST /openhive/personal-memory/import/commit` body `{ "importId": "im_…", "confirm": true }`：
1. `importId` 不存在/过期 ⇒ `409 import_expired`；`confirm !== true` ⇒ `400 confirm_required`。
2. 复制现有目录到回滚点 `{root}/{userId}/.openhive/personal-memory-rollback/<YYYYMMDD-HHmmss>/`（保留最近 3 份，超出删最旧；`rollbackId` = 该目录名）。
3. 新内容解压到 `personalMemoryDir` 同父目录临时目录 → 重建 `_index.json` → 旧目录改名为临时备份 → 新目录 rename 为 `personalMemoryDir`（同卷 rename）→ 删除临时备份。**任一步失败**：恢复旧目录、清理临时目录与临时备份，返回 `500 write_failed`，不留半换状态（旧目录保持原样）。
4. 写审计 `personal_memory.update`（`change_type: "import"`，`targetType: "personal_memory_import"`，`targetId: importId`，detail 只记计数与 `rollback_id`，不含正文）。
5. 返回 `{ ok: true, importId, rollbackId, summary }`。

超限默认值（环境变量可配）：zip 解压总大小 50MB、文件数 5000、单文件 2MB、条目数 5000。校验与解压必须防 zip slip（拒绝 `..`/绝对路径/符号链接）。

## C-STORAGE-8 环境变量（部署可配）

| 变量 | 默认 | 用途 |
|---|---|---|
| `OPENHIVE_WORKSPACE_ROOT` | `/workspaces` | 复用既有沙箱根 |
| `OPENHIVE_SYSTEM_SKILLS_ROOT` | `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills` | 系统内置 skill 固定目录（与 `/assets/global/skills` 并列） |
| `OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET` | `1500` | 常驻注入字数上限 |
| `OPENHIVE_PERSONAL_MEMORY_RULES_MAX_ENTRIES` | `30` | 常驻注入条数上限 |
| `OPENHIVE_PERSONAL_MEMORY_SESSION_SEARCH_BUDGET` | `6000` | FR-034 单会话检索累计字数上限 |
| `OPENHIVE_PERSONAL_MEMORY_PROPOSE_CALL_LIMIT` | `3` | 每会话 `memory_propose` 调用上限 |
| `OPENHIVE_PERSONAL_MEMORY_CARDS_PER_SESSION` | `2` | 每会话 AI 主动提议确认卡上限 |
| `OPENHIVE_PERSONAL_MEMORY_CHECKPOINT_TURNS` | `10` | 每 N 回合检查点 |
| `OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION` | `2` | 每会话轻量生效提示条数上限 |
| `OPENHIVE_PERSONAL_MEMORY_TIDY_PENDING_THRESHOLD` | `5` | 待确认累计到阈值提示「整理一下」 |

所有默认值在领域库 `constants.ts` 单一定义，通过环境变量覆盖；测试可注入配置对象（不依赖真实 env）。
