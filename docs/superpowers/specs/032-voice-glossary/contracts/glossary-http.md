# Contract: 语音专有名词表 HTTP 接口

**Feature**: `032-voice-glossary` | **Date**: 2026-12-28 | **Plan**: [../plan.md](../plan.md) | **Data model**: [../data-model.md](../data-model.md)

> 所有接口为 openhive 内核现有 `HttpRouter` 裸路由，鉴权复用现有用户身份 Cookie（`User.Service`）与项目权限门（`project-actor.ts`/`case-ui-routes.ts` 的 `成员角色`/`过门`）。前端路径字面量与后端独立维护（`#003-05` 风格）。
>
> **MVP 范围**：不包含 STT 热词下发/WS 配置消息；响应不含 `sttHotwords` 字段。

## 1. 路径与权限总表

| 方法 | 路径 | 作用域 | 认证/权限 | 成功响应 |
|---|---|---|---|---|
| `GET` | `/openhive/voice/glossary?projectId=<id>` | 项目快照（含全局继承/生效/权限） | 登录 + 项目成员（`过门`） | `200 GlossarySnapshot` |
| `PUT` | `/openhive/voice/glossary/project` | 替换项目词表 | 登录 + **项目属主 owner**（`过门(...,{要属主:true})`）；平台管理员非 owner 亦 403 | `200 GlossarySnapshot` |
| `GET` | `/openhive/voice/glossary/global` | 读取全局默认表 | 登录 | `200 GlobalGlossarySnapshot` |
| `PUT` | `/openhive/voice/glossary/global` | 替换全局默认表 | 登录 + `User.Info.isAdmin` | `200 GlobalGlossarySnapshot` |

- 管理路由采用显式 `projectId`（query/body），与 `case-ui-routes`/`case-ingest-routes` 的项目级出口同模式；前端从现有 `currentProject()?.id` 取得。
- 自动校对/段落/整理读取词表属于既有 `/proofread`、`/paragraph`、`/record` 的行为变化，不新增其请求字段（详见 §5）。
- 未注册路径/错误方法的框架默认行为不在本契约定义；实现须注册明确的 GET/PUT。

## 2. 类型

```ts
type GlossarySnapshot = {
  projectId: string
  project: string[]       // 项目词表（按 time_created, term 稳定排序）
  global: string[]        // 全局默认表（只读继承）
  effective: string[]     // 项目 + 全局 合并去重、≤200（项目优先）
  limits: {
    global: 100
    project: 200
    effective: 200
    termMin: 2
    termMax: 30
  }
  counts: {
    project: number
    global: number
    effective: number
  }
  canManageProject: boolean // role === 'owner'
  canManageGlobal: boolean  // user.isAdmin
}

type GlobalGlossarySnapshot = {
  global: string[]
  limits: {
    global: 100
    termMin: 2
    termMax: 30
  }
  counts: {
    global: number
  }
  canManageGlobal: boolean
}

type GlossaryError = {
  error: string
  code?: string
}
```

- 词条数组按服务端排序返回，客户端不得自行重排。
- `project` / `global` 只包含各自作用域行；`effective` 为 UI 展示合并结果（不包含旧请求 `glossary` 或环境变量）。
- `counts.effective = effective.length`（已被 effective 上限截断后的实际生效数量）。
- 除上述字段外不新增未约定字段；未来 Phase 2 STT 字段不得在本契约暗中出现。

## 3. 端点定义

### 3.1 `GET /openhive/voice/glossary?projectId=<id>`

请求：
- Query：`projectId` 必填；按既有项目出口口径必须是安全路径段（`User.isSafePathSegment`，即 UUID/安全 ID；非法 → 400）。
- 身份：现有登录 Cookie；无凭证 → 401。

响应 `200`：`GlossarySnapshot`。
- `project` = 该项目词表；`global` = 全局表；`effective` = `整理专名词表([...project, ...global])`；
- `canManageProject` = `成员角色(userId, projectId) === 'owner'`；
- `canManageGlobal` = `user.isAdmin`。

### 3.2 `PUT /openhive/voice/glossary/project`

请求体（JSON）：

```json
{
  "projectId": "550e8400-e29b-41d4-a716-446655440002",
  "terms": ["循证行动", "无淡季", "帕克兰"]
}
```

处理顺序（`#004-09` 权限先于字段校验）：
1. 身份：无凭证 → 401；
2. 请求体不是 JSON 对象 / `terms` 非字符串数组 / `projectId` 非字符串 → 400 `bad_request`；
3. 项目权限：`过门(…, { 已知身份, 要属主: true, 属主拒绝文案: "只有项目属主能维护专有名词表" })`；非成员/成员非 owner → 403 `forbidden`；无效 projectId → 400 `bad_request`；
4. 词条规范化与校验（服务端唯一权威）：
   - 逐项 trim、剔除空串；长度 2–30；不含空白/中英文逗号/顿号/换行；同层精确去重；
   - 单项非法 → 400 `{ error: "词条不合法", code: "invalid_term", index?: n }`（**不返回词条原文**）；
   - 去重后 >200 条 → 409 `{ error: "项目专有名词表最多 200 条", code: "too_many_terms" }`；
5. 事务内整表替换（advisory lock + 删/插/更新；详见 data-model §4.2）；数据库约束冲突（并发/其他）→ 409 `constraint_conflict`；
6. 成功 → 200 返回最新 `GlossarySnapshot`（与 GET 同形状，读取事务提交后的最新值）。

### 3.3 `GET /openhive/voice/glossary/global`

请求：登录身份；无查询参数。
响应 `200`：`GlobalGlossarySnapshot`（`global` 稳定排序、上限/计数/`canManageGlobal`）。
任何已登录用户可读；非管理员仅 `canManageGlobal=false`（前端不显示管理页签，见 UI 契约）。

### 3.4 `PUT /openhive/voice/glossary/global`

请求体：

```json
{ "terms": ["证据行动组织", "格洛丽亚"] }
```

处理顺序：
1. 无凭证 → 401；
2. body 不是 JSON 对象 / `terms` 非字符串数组 → 400 `bad_request`；
3. `user.isAdmin !== true` → 403 `{ error: "只有系统管理员能维护全局专有名词表", code: "forbidden" }`；
4. 校验：同 3.2（长度/字符/去重/超过 **100** 条 → 409 `too_many_terms`；非法 → 400 `invalid_term`）；
5. 事务内整表替换（scope=global，advisory lock `voice_glossary:global`）；
6. 成功 → 200 `GlobalGlossarySnapshot`。

## 4. 状态码与错误映射

| HTTP | code | 触发 |
|---:|---|---|
| 200 | — | 读取/保存成功 |
| 400 | `bad_request` | 身份存在但请求体非 JSON 对象、字段类型错误、缺少/非法 `projectId`（`过门` 的 400 保留既有文案） |
| 400 | `invalid_term` | 词条长度 <2/>30 或含禁用空白/逗号/顿号/换行（可带安全 `index`，不带词条原文） |
| 401 | `unauthorized` | 无有效登录身份（所有 4 个端点） |
| 403 | `forbidden` | 非成员 GET 项目；非 owner/非成员 PUT 项目；平台管理员非 owner PUT 项目；非管理员 PUT 全局 |
| 409 | `too_many_terms` | 项目 >200 / 全局 >100（整次拒绝，不写入任何行） |
| 409 | `constraint_conflict` | 事务/唯一约束/并发保存冲突（返回后客户端可重新 GET；无半截写入） |
| 500 | `internal_error` | 未预期的数据库/服务内部错误（不返回 SQL/词条原文；记安全日志） |

- 401/403 必须发生在任何读取/写入副作用之前；不得通过 400/403 文案透露词条内容。
- 错误响应 `content-type: application/json`；统一 `{error, code}`（含 401）。本功能新路由未登录时返回 `{error:"unauthorized", code:"unauthorized"}`；`OPENHIVE_REQUIRE_USER_ID=1` 时全局身份中间件同样返回该 JSON 形状（不再回空体，见 `user-identity.ts`）；`过门` 既有其他出口分支行为不变。
- 数据库失败：管理接口返回错误（写 500/读 500），**但自动校对/段落/整理内部读取词表失败 fail-open**，不返回 500（见 §5）。

## 5. 自动生效接口（既有接口的适配契约）

既有：`POST /openhive/voice/proofread`、`POST /openhive/voice/paragraph`、`POST /openhive/voice/record`。

- 请求/响应形状**保持不变**；请求体 `glossary` 字段继续兼容（显式传入时作为较低优先级补充，位于项目/全局之后）。
- 后端在每次请求时自动解析当前目录对应项目，读取项目词表 + 全局词表，与请求 `glossary`、环境变量 `OPENHIVE_VOICE_GLOSSARY` 合并：
  - 最终词表顺序：**项目 → 全局 → 请求 `glossary` → 环境变量**；去重；上限 200（复用 `整理专名词表`）；
  - 不要求前端传词表/项目 ID；既有调用方式无需修改。
- 读取/解析失败（DB 异常、实例解析失败、成员判定异常、实例/成员/DB 挂起超过 2.5s 总时限等）：项目/全局按空处理，继续按旧请求/环境词表或空词表工作（fail-open）；不改变既有响应状态码/回退格式。
- 当前用户**不是项目成员**不是故障：项目层按空处理，但全局默认表仍可读（登录即可读，见 FR-006/FR-014），按项目→全局→请求→环境合并后继续工作。
- 自动读取在项目词与全局词读取处并行查询，并以总时限（默认 2500ms）有界 fail-open，避免 DB/实例挂起阻塞语音接口。
- 保存词表后下一次请求即使用最新数据库词表；无需重启内核/STT；不缓存（或实现不得产生跨请求陈旧值）。生产正线（真实 `HttpApiApp.routes` + 真实 `InstanceStore`/`Project.resolve` + 真实 PUT 词表 → `/proofread`、`/paragraph`、`/record` 的模型提示词）由 `test/server/openhive-voice-glossary-e2e.test.ts` 钉住。
- 契约测试点：
  - 同一请求分别在“空 DB + 无请求/env 词表”与“空 DB + 旧请求/env 词表”下，输出/提示词与当前基线一致；
  - 有项目/全局词表时，假模型调用捕获的提示词包含项目词在前、全局词补足、总数 ≤200；
  - DB 故障注入：响应仍为既有 fail-open 结果，不出现 500。

## 6. 示例

### 示例 A：成员读取项目词表

```
GET /openhive/voice/glossary?projectId=proj-1
Cookie: <既有登录 Cookie>

200
{
  "projectId": "proj-1",
  "project": ["循证行动", "无淡季"],
  "global": ["证据行动组织", "帕克兰"],
  "effective": ["循证行动", "无淡季", "证据行动组织", "帕克兰"],
  "limits": {"global":100,"project":200,"effective":200,"termMin":2,"termMax":30},
  "counts": {"project":2,"global":2,"effective":4},
  "canManageProject": false,
  "canManageGlobal": false
}
```

### 示例 B：项目属主批量保存（含非法项 → 整次拒绝）

```
PUT /openhive/voice/glossary/project
Content-Type: application/json

{"projectId":"proj-1","terms":[" 循证行动 ","无淡季","有无 空格"]}

400
{"error":"词条不合法","code":"invalid_term","index":2}
```

（原词表保持不变；不返回“有无 空格”原文。）

### 示例 C：非 owner 保存

```
PUT /openhive/voice/glossary/project
{"projectId":"proj-1","terms":["循证行动"]}

403
{"error":"只有项目属主能维护专有名词表","code":"forbidden"}
```
