# Phase 1 Data Model：032-voice-glossary

**Date**: 2026-12-28 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

## 1. 实体与关系

### 1.1 `GlossaryTerm`（表 `auth.voice_glossary` 的一行）

| 属性 | 类型 | 约束/说明 |
|---|---|---|
| `id` | `text` | 主键；后端 `crypto.randomUUID()` 生成（不依赖 PG 扩展） |
| `scope` | `text` | `'global'` 或 `'project'`，DB CHECK 闭集 |
| `project_id` | `text` / NULL | `scope='global'` 时必须 NULL；`scope='project'` 时必须非 NULL；项目本体在每用户 SQLite，跨库无 FK（同 `project_member`/`project_asset_enablement` 约定） |
| `term` | `text` | 2–30 个字符（PostgreSQL `char_length`）；由服务层 trim 并校验无空白/逗号/顿号/换行；DB CHECK 长度 |
| `created_by` | `text` / NULL | `REFERENCES auth.user(id) ON DELETE SET NULL`；创建者账号注销不让共享词条消失（MVP 不写 audit_event） |
| `time_created` | `integer` | Unix 秒（`@opencode-ai/auth/time` 的 `nowSeconds()`，不是毫秒） |
| `time_updated` | `integer` | Unix 秒；整表替换时更新 |

### 1.2 作用域

- **Global Glossary**：`scope='global'` 的所有行；全局唯一（term unique）；上限 100 条；所有已登录用户可读，仅 `User.Info.isAdmin` 可写。
- **Project Glossary**：`scope='project', project_id=<id>` 的行；同一项目内 term 唯一；上限 200 条；项目成员可读，仅项目属主（`project_member.role='owner'`，含 `project-actor` 老项目属主认定）可写；项目间完全隔离。
- **Effective Glossary Snapshot**：项目词 + 全局词按项目优先合并、去重、最多 200 条；用于 UI/接口展示与 LLM 校对/段落/整理。

## 2. 迁移与 DDL

### 2.1 迁移文件

`packages/auth/src/migrations/0054_voice_glossary.sql`（新文件；最新已有迁移为 `0053_asset_site_skill`）：

```sql
-- 0054_voice_glossary：语音专有名词表（全局默认 + 项目/案件）
--
-- 设计取向：
-- - 项目级/全局共享态落 auth schema；与 project_member / project_asset_enablement 同层；
-- - project_id 无外键（项目本体在每用户 SQLite，跨库无 FK；悬空值由写入侧校验）；
-- - 条数上限（global 100 / project 200）是产品参数，由服务层事务校验，不写死 CHECK；
-- - 时间一律 Unix 秒（@opencode-ai/auth/time 的 nowSeconds），不要写毫秒；
-- - 不写 CREATE INDEX CONCURRENTLY：整轮迁移在事务里（见 migrations/README.md）。

CREATE TABLE auth.voice_glossary (
  id           text    PRIMARY KEY,
  scope        text    NOT NULL CONSTRAINT voice_glossary_scope_closed_check
                       CHECK (scope IN ('global', 'project')),
  project_id   text,
  term         text    NOT NULL CHECK (char_length(term) BETWEEN 2 AND 30),
  created_by   text    REFERENCES auth.user(id) ON DELETE SET NULL,
  time_created integer NOT NULL,
  time_updated integer NOT NULL,
  CONSTRAINT voice_glossary_scope_check CHECK (
    (scope = 'global'  AND project_id IS NULL) OR
    (scope = 'project' AND project_id IS NOT NULL)
  )
);

--> statement-breakpoint

CREATE UNIQUE INDEX voice_glossary_global_term_unique
  ON auth.voice_glossary (term) WHERE scope = 'global';

--> statement-breakpoint

CREATE UNIQUE INDEX voice_glossary_project_term_unique
  ON auth.voice_glossary (project_id, term) WHERE scope = 'project';

--> statement-breakpoint

CREATE INDEX voice_glossary_project_idx
  ON auth.voice_glossary (project_id) WHERE scope = 'project';
```

说明：`scope` 列级闭集 CHECK 必须显式命名 `voice_glossary_scope_closed_check`——若使用匿名列级 CHECK，PostgreSQL 会自动命名为 `voice_glossary_scope_check`，与下方表级一致性约束 `voice_glossary_scope_check` 撞名并报 `42710`（重复约束名）。交付迁移 `0054_voice_glossary.sql` 即采用此命名；`voice_glossary_scope_check` 保留给 scope/project 一致性约束。

随后为表/关键列补 `COMMENT ON` 说明（遵循 0019/0021/0053 迁移注释风格）；所有语句用单独成行 `--> statement-breakpoint` 分隔。

`packages/auth/src/migrations/0054_voice_glossary.down.sql`：

```sql
-- 0054 回滚：删除语音专有名词表（会丢失全部全局/项目词条；已上线环境先导出）。
DROP TABLE IF EXISTS auth.voice_glossary;
```

### 2.2 同步测试与模式

- 更新 `packages/auth/src/migrate.real-pg.test.ts` 的表名精确清单，加入 `voice_glossary`（按字母序保持既有断言顺序；不跳过/不弱化）。
- `packages/auth/src/voice-glossary.ts` 使用 `authSchema.table("voice_glossary", {...})` 与 `rowsOf`/`nowSeconds`，与 `project-member.ts` 模型写法一致。
- 不在既有迁移上修改；不触碰 `sql.ts` / 上游 Drizzle schema 自动生成文件。

## 3. 限额与词条规则（唯一权威）

常量（`@opencode-ai/auth/voice-glossary` 导出）：

| 常量 | 值 |
|---|---:|
| `VOICE_GLOSSARY_LIMITS.global` | 100 |
| `VOICE_GLOSSARY_LIMITS.project` | 200 |
| `VOICE_GLOSSARY_LIMITS.effective` | 200 |
| `VOICE_GLOSSARY_LIMITS.termMin` | 2 |
| `VOICE_GLOSSARY_LIMITS.termMax` | 30 |

规范化/校验规则（`normalizeVoiceGlossaryTerms(raw: readonly string[])`；错误对象不携带词条原文）：

1. 输入必须是字符串数组（接口层先校验 JSON 类型；数组项非字符串 → `400 bad_request`）；
2. 每项 trim；trim 后空串剔除；
3. 长度（JS 按 Unicode 码点/字符计 vs PG `char_length`；实现约定用 `Array.from(term).length` 或与 PG 一致的字符计数，测试覆盖中文/英文/组合字符边界，确保与 DB 约束一致）；有效长度 2–30，否则 `400 invalid_term`；
4. 不允许任何空白字符（空格/制表/全角空格等）、中英文逗号（`,`/`，`）、顿号（`、`）、换行（`\n`/`\r`）；否则 `400 invalid_term`；
5. 同层精确去重（保留首次出现顺序）；不跨层合并（合并阶段去重，项目优先）；
6. 数量超过对应作用域上限 → `409 too_many_terms`；超限拒绝整次保存；不部分写入；
7. 返回 `{ ok: true, terms }` 或 `{ ok: false, code: "bad_request"|"invalid_term"|"too_many_terms", index?: number }`（`index` 只为排查，不返回词条文本）。

数据库约束为最后一道防线（scope/project 一致性、长度、唯一）；服务层先校验并满足 `#004-09` 的认证/权限先于词条细节校验；完整顺序见 §5（请求体形状 400 先于权限 403，权限 403 先于词条规范化/字段细节）。

## 4. 读写语义

### 4.1 读取

- 全局：`listGlobalVoiceGlossary(db)` → `WHERE scope='global' ORDER BY time_created ASC, term ASC`。
- 项目：`listVoiceGlossary(db, projectId)` → `WHERE scope='project' AND project_id=$1 ORDER BY time_created ASC, term ASC`。
- 只返回 `term` 字符串数组；不返回 `created_by` 等（MVP UI 只展示词条与计数）。
- 无缓存：每次请求直读 PG；保存成功后下一次请求立即可见。

### 4.2 整表替换（保存）

`PUT` 语义 = 以提交的完整 `terms` 数组替换该作用域词表：

1. 事务外：身份/权限/JSON/规范化/上限校验（失败不进入写事务）；
2. `inTransaction(pg, async (tx) => {...})`（复用 `case-store.ts` 的 `inTransaction`）内：
   - `select pg_advisory_xact_lock(hashtext($lockKey))`：`lockKey = scope === 'global' ? 'voice_glossary:global' : 'voice_glossary:project:' + projectId`；串行化同一作用域并发保存；
   - 读取现有行；计算删除（现有不在新列表）/新增（新列表不在现有）/保留；**新列表顺序按提交顺序**（见下方排序说明）；
   - 删除多余行；保留行更新 `time_updated`；新行插入新 `id`/`created_by`/`time_created=time_updated=now`；
   - 提交；任何 SQL/约束错误回滚整个事务（无半截状态）。
3. 并发语义：同一作用域并发提交以最后拿到锁的提交为准（MVP 明确不支持乐观锁）。
4. `created_by`：新行写入当前用户 `auth.user.id`；保留行不改 `created_by`；`created_by` 被引用的用户删除时 SET NULL。
5. 排序细节：不新增 `sort_order` 列；读取按 `time_created ASC, term ASC` 稳定排序。同一保存批次内多个新行同秒，因此以 `term` 作为确定性次级键；MVP 不承诺用户手工调整词条顺序。

### 4.3 合并算法（唯一实现复用）

- 管理快照 `effective`：
  `整理专名词表([...projectTerms, ...globalTerms])`（现有 `整理专名词表` 的 trim/去重/200 上限；无环境/请求词表；项目优先）。
- LLM 运行词表（proofread/paragraph/record）：
  `整理专名词表([...projectTerms, ...globalTerms, ...(requestGlossary ?? [])], process.env[OPENHIVE_VOICE_GLOSSARY])`
  → 顺序项目 → 全局 → 请求旧 `glossary` → 环境变量；复用现有去重/200 上限；`requestGlossary` 与 env 保持旧兼容。
- 解析失败（DB/实例异常）：`projectTerms=[]`、`globalTerms=[]`；仍按旧 `requestGlossary`/env 逻辑工作；绝不因词表故障抛错/返回 500。
- 管理快照响应中的 `effective` 不包含 env/请求（只反映数据库两层的合并结果，供 UI 显示）。

## 5. 权限模型（服务端唯一判定）

| 操作 | 条件 | 结果 |
|---|---|---|
| 未登录任何词表接口 | 无有效身份 | 401 `{error:"unauthorized", code:"unauthorized"}` |
| `GET /glossary?projectId=` | 登录 + `过门` 成员（owner/member） | 200 快照；`canManageProject = role==='owner'`；非成员/无效 projectId 按 `过门` 400/403 |
| `PUT /glossary/project` | 登录 + 项目 **owner**（`过门(...,{要属主:true})`）；平台管理员非 owner 也 403 | 200 最新快照；成员只读 403；非成员 403 |
| `GET /glossary/global` | 登录 | 200 全局快照；`canManageGlobal=user.isAdmin` |
| `PUT /glossary/global` | 登录 + `user.isAdmin` | 200 全局快照；非管理员 403 |
| 自动校对/段落/整理读取项目词 | 登录 + 目录解析到项目 + `成员角色` 确认成员 | 项目词参与合并；非成员/解析失败时项目词为空（不泄露项目词）；全局词仅登录用户可读 |

说明：

- `过门`/`成员角色` 来自现有 `case-ui-routes.ts`/`project-actor.ts`，内含老项目（`project_ext`）属主 fallback；不在词表模块另查 `project_member`。
- 请求校验顺序与 `contracts/glossary-http.md` §3.2/§3.4 及路由实现一致（`#004-09`）：
  1. 未登录先返回 401（先于读取/校验请求体）；
  2. 请求体形状校验：非 JSON 对象、`projectId`/`terms` 类型错误 → 400 `bad_request`；
  3. 权限门：`projectId` 非法 → 400；非成员 / 成员非 owner / 平台管理员非 owner / 非管理员 → 403 `forbidden`；
  4. 词条规范化与字段细节校验：非法词条 → 400 `invalid_term`；超限 → 409 `too_many_terms`。
  即 **401 先于体校验，体形状 400 先于权限 403，权限 403 先于词条规范化/字段细节校验**；认证/权限拒绝与校验失败均发生在任何读写副作用之前，避免通过错误差异探测项目/词条。
- 管理路由用显式 `projectId`（query/body）以复用既有项目路由权限门；自动词表读取用当前请求目录（中间件已改写 `x-opencode-directory`）+ `InstanceRef.project.id` 解析，不要求前端新增 projectId 参数给 proofread/paragraph/record。

## 6. 错误结构与日志纪律

- 响应错误统一 `{ error: string, code?: string }`（见 `contracts/glossary-http.md`）；不返回词条数组/词条原文。
- 服务端日志只出现 operation/scope/projectId（若必要）、count、error 类型/数据库错误码；**绝不记录 term 文本、请求体 terms、或含词条的响应**。
- 校验失败的事务不写入；数据库无半截状态。
- 审计：仅表行 `created_by/time_created/time_updated`；不写 `auth.audit_event`、不保存差异摘要（spec 澄清④）。

## 7. 迁移/清理与生命周期

- 迁移只建空表；**不**预置任何词条（尤其不含 `循证行动/无淡季/帕克兰/弗雷德·塞里斯/梅赫兰·阿萨迪` 等验证文章词）。
- **不自动导入** `OPENHIVE_VOICE_GLOSSARY` 环境变量（spec 澄清⑤）；旧 env 仅作兼容读取。
- 词表行无清理 TTL（项目/全局长期保存）；删除全部词条是合法状态。
- 项目删除后的 `auth.voice_glossary` 项目级孤儿行（`project_id` 匹配不到项目）是 **MVP 已接受并刻意留在范围外的缺口**：现有项目删除流程已清理 `project_asset_enablement`（先例已不再适用），但本次 plan/tasks 不含 `archive.ts` 清理改动，故不在此处追加删除逻辑；`project_id` 不再解析，正常读取不可见，**风险为项目标识被复用后旧词条可能重新关联**。后续变更应补充项目删除时按 `project_id` 清理 `auth.voice_glossary` 行（与 `project_asset_enablement` 对齐），详见 `tdd-evidence.md §7` 缺口表。
- STT 热词（Phase 2）不存本表字段、本 MVP 不改 STT 配置默认值（`deploy/voice/stt/2pass/configs/2pass.yaml` 保持 `hotwords: []`）。
