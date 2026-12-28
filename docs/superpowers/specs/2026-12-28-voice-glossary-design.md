# 语音专有名词表设计（全局 + 项目/案件）

- **日期**：2026-12-28
- **状态**：设计待评审
- **范围**：openhive 文档语音输入 / 校对 / 段落排版 / 审讯整理 / STT 两遍识别启动层
- **前置验证**：
  - 2026-12-28 单人口述同一篇文章验证：校对提示词调整 + 10 个临时专名（STT 热词 + `OPENHIVE_VOICE_GLOSSARY`）后，专名与明显同音错词基本纠正、无 `〔?…〕` 过度标记、`stt_audio_dropped_total = 0`。
- **相关代码**：
  - `packages/opencode/src/server/openhive/voice-proofread.ts`
  - `packages/opencode/src/server/openhive/voice-structure.ts`
  - `packages/app/src/voice/*`、`packages/app/src/center/views/richtext/*`
  - `deploy/voice/stt/2pass/stt_2pass.py`、`diarization.py`
  - `packages/auth/src/migrations/`、`packages/auth/src/*`

## 1. 背景

当前语音链路有两处互相独立、无界面、非产品化的“词表”能力：

1. **STT 热词**：`deploy/voice/stt/2pass/configs/2pass.yaml` 的 `hotwords`，启动期静态配置，修改需重启 STT；全局生效。
2. **LLM 校对/结构词表**：`OPENHIVE_VOICE_GLOSSARY` 环境变量或请求体 `glossary`；已用于校对、段落排版、审讯整理与事实校验；前端只有透传 props，没有数据源/界面。

实测问题：

- 专名只能手工改配置文件或环境变量，普通用户不知道入口；
- 全局环境变量无法按项目隔离，案件敏感专名会串到其他项目；
- STT 热词改一次要重启服务，且所有会话共用同一份；
- 临时验证词表只能写在 `.env.local` 与 `%TEMP%\2pass-verify.yaml`，不能作为长期方案。

## 2. 目标与非目标

### 目标

1. 提供**一张对用户可见的专有名词表**，分**全局默认表**与**项目/案件词表**两层，自动合并使用。
2. 保存后自动作用于：
   - LLM 校对、段落排版、审讯整理/事实校验；
   - 当前项目下一次录音的 STT 热词。
3. 全局表由管理员维护、全项目继承；项目表由项目属主/管理员维护、成员只读。
4. STT 与 openhive 分离部署、STT 多 CPU 节点经 nginx 分发时，词表机制不冲突、不依赖 STT 节点共享状态。
5. 修改词表无需重启 STT/内核。

### 非目标（第一版不做）

- 自动从文档、案件实体库学习/导入候选词（第二阶段考虑）；
- “错误写法 → 正确写法”显式替换规则；
- 个人私有词表；
- 词表命中统计、纠错质量统计分析；
- 多节点 diarization 会话共享存储改造（作为部署约束单独记录）。

## 3. 核心概念

- **逻辑上只有一张“专有名词表”**，内容为专有名词 + 领域术语/固定表述（纯文本词条）。
- **两层作用域**：`global`（全局默认）与 `project`（项目/案件）。
- **两条作用通道**（同一个词表数据源的两种消费方式）：
  1. `STT hotwords`：声学偏置，影响离线定稿；
  2. `LLM glossary`：校对/排版/整理的专名保护与音近映射。
- 用户只维护词条，不需要关心技术通道。

## 4. 数据模型与存储

### 4.1 存储选择

- **PostgreSQL**，放在现有业务库的 `auth` schema，与 `auth.project_member`、`auth.project_meta`、`auth.project_asset_enablement` 等“项目级共享态”一致。
- **不用文档/项目目录文件**：无法跨项目/跨设备共享、无事务与权限控制、易覆盖。
- **不用 localStorage/每用户 SQLite**：全局与项目词表是共享态，必须服务端保存。
- **STT 节点不直接读写 PostgreSQL**：词表由 openhive 后端管理，STT 只按会话接收热词（见 §6）。

### 4.2 表结构（迁移编号预计 `0054_voice_glossary.sql`）

```sql
-- 示意；落地时按 packages/auth/src/migrations 既有风格补注释与 down。
CREATE TABLE auth.voice_glossary (
  id           text    PRIMARY KEY,
  scope        text    NOT NULL CHECK (scope IN ('global', 'project')),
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

CREATE UNIQUE INDEX voice_glossary_global_term_unique
  ON auth.voice_glossary (term) WHERE scope = 'global';

CREATE UNIQUE INDEX voice_glossary_project_term_unique
  ON auth.voice_glossary (project_id, term) WHERE scope = 'project';

CREATE INDEX voice_glossary_project_idx
  ON auth.voice_glossary (project_id) WHERE scope = 'project';
```

说明：

- `project_id` 无外键（与 `0005_project_member.sql` / `0021_project_asset_enablement.sql` 相同：项目本体在每用户 SQLite）。
- 时间统一 Unix 秒（`src/time.ts` 的 `nowSeconds()`）。
- `created_by` 使用 `ON DELETE SET NULL`：词表是项目/全局共享事实，不因创建者账号注销而消失；操作人快照另由审计事件承担。
- `id` 由后端生成（UUID/随机文本），不依赖数据库扩展。
- 条数上限、字符内容规则由服务层在事务内校验（与项目启用资产上限一致，不写死在 CHECK）。
- 另提供 down 迁移；同事务内不写 `CONCURRENTLY`。

### 4.3 额度与词条规则

| 项目 | 上限 |
|---|---:|
| 全局默认表 | 100 条 |
| 项目/案件词表 | 200 条 |
| 实际生效（供 LLM） | 200 条（项目词优先，全局词补足） |
| 下发给 STT 的热词 | 80 条（项目词优先；同层按 `time_created, term` 的稳定顺序截取） |

词条规范：

1. trim 首尾空白；
2. 长度 2–30 个字符；
3. 不允许包含空格、逗号、顿号、换行；
4. 自动去重（同层精确去重）；按保存顺序保存，读取时按 `time_created, term` 稳定排序；
5. 超限/非法统一返回明确错误，不静默截断用户提交；合并生效时的 200/80 截取是明确规则并在 UI 显示当前生效数量。
6. 保存语义为整表替换（full replace）；第一版不做乐观锁/版本冲突，并发保存以最后提交为准（UI 保存前重新拉取并提示覆盖）。

## 5. 入口、权限与交互

### 5.1 入口

1. **文档语音面板**：增加“专有名词”按钮，打开弹窗：
   - 本项目词表：可增删、批量粘贴；
   - 已继承的全局词表：只读列表；
   - 顶部显示项目已用/上限、全局已用/上限、合并生效数、STT 热词生效数；
   - 权限不足时编辑区禁用并提示只读。
2. **项目设置**：同一份项目词表的管理入口（与语音面板共用同一 API/组件）。
3. **系统管理**：全局默认表管理页，仅管理员可见可编辑。

### 5.2 权限

| 动作 | 全局表 | 项目/案件表 |
|---|---|---|
| 读取 | 所有登录用户 | 项目成员（owner/member） |
| 新增/修改/删除 | 系统管理员 | 项目属主（owner）/项目管理员 |
| 普通项目成员 | — | 只读 |

- 写接口在服务端校验身份/角色，不能依赖前端置灰。
- 涉及权限/越权：返回 401/403；非法输入 400；超限 409/422（具体状态码在任务契约固定）。
- 词条内容不写入日志/审计文本；审计只记操作元数据（谁、何时、作用域、条数）。

### 5.3 日常维护负担

- 全局表由管理员一次性维护常见机构/术语；普通用户不强制填写。
- 项目词表由项目属主按需添加，一次保存、全项目成员/后续录音自动复用；空词表不影响正常使用。
- 支持批量粘贴（换行/逗号/顿号分隔），保存时去重。
- 第二阶段再考虑：从案件实体库导入候选词、从校对结果 `〔?原词〕` 一键加入。

## 6. 生效链路

### 6.1 核对/段落/整理（LLM）

- openhive 内核在 `/openhive/voice/proofread`、`/paragraph`、`/record` 请求时，根据当前项目自动读取：
  1. 项目词表（若有）；
  2. 全局默认表；
  3. 兼容旧调用：请求体 `glossary` 与部署环境变量 `OPENHIVE_VOICE_GLOSSARY`（作为低优先级补充，保持旧测试/旧部署可用）。
- 合并顺序：**项目 → 全局 → 请求 → 环境**，去重、取前 200 条。
- 每次请求读取数据库（表小、索引覆盖），不缓存，保存后下一次请求立即生效。
- 数据库查询/解析失败：fail-open，继续使用原有请求/环境词表或空词表，不阻塞校对/录音。

### 6.2 STT 热词（按会话下发）

1. 用户开始录音前，前端向 openhive 后端获取当前项目生效的热词列表（≤80，项目优先、按保存顺序截取）。
2. WebSocket 建立后，前端在发送音频前发送一条配置消息（不进入 URL、不进入 nginx/STT access log）：
   ```json
   {"type":"voice_config","hotwords":["循证行动","无淡季"]}
   ```
3. STT 启动层（`deploy/voice/stt/2pass`）在 ASGI 中间件层拦截该消息，写入连接级 `ContextVar`；上游 `native_ws` 不感知该配置消息。
4. `TwoPassBackend.create_stream` 读取当前连接热词，与配置文件中运维默认 `hotwords` 合并去重，最多 80 条，传入该连接的 `TwoPassStream`。
5. 仅影响当前连接/流的离线定稿；连接结束状态释放；不同用户/会话互不串词。
6. 未发送配置消息（旧客户端/降级）：使用配置默认热词（当前默认空）；录音不受影响。
7. 热词内容不写日志；启动/运行日志仅记录数量（沿用 `hotword_count` 风格）。

### 6.3 前端获取失败处理

- 获取词表超时/失败/未登录：记录错误但不阻塞开始录音，按空热词继续；
- 录音过程中保存词表：当前会话使用启动时快照，下一次录音使用新词表；
- 词表不写 localStorage/IndexedDB。

## 7. 多节点部署与 STT 无状态约束

- STT 服务与 openhive 分离部署；STT 多 CPU 节点通过 nginx 分发；共用 PostgreSQL 仅用于 openhive 后端读写词表，**STT 节点无需数据库访问**。
- 热词随 WebSocket 连接下发到具体节点，任一节点可处理任一连接，词表功能不依赖节点间共享缓存或粘性会话。
- **独立约束（不在本功能中解决）**：031 说话人分离会话表为 STT 进程内内存；多 STT 节点部署时，nginx 需对同一轮录音的 WS 与 `GET /diarization/sessions/{id}` 做会话保持，或将元数据迁移到共享存储（PG/Redis）。该约束写入部署文档/计划检查项。
- nginx 模板无需为词表新增 location 或改动鉴权；配置消息走现有 WS 通道。

## 8. API 设计（设计级）

- `GET /openhive/voice/glossary`（当前项目作用域）：
  - 返回：`project`、`global`（只读）、`effective`（合并后 ≤200）、`sttHotwords`（≤80）、上限与当前用户 `canManageProject`/`canManageGlobal` 等元数据。
- `PUT /openhive/voice/glossary/project`：
  - 请求体：`{ terms: string[] }`（整表替换语义，便于批量粘贴/删除）；
  - 服务端事务内校验权限、词条规则、≤200 条，计算增删行并写库；返回最新快照；
  - 非项目属主/管理员 403。
- `PUT /openhive/voice/glossary/global`：
  - 请求体：`{ terms: string[] }`；仅管理员；≤100 条；返回最新全局列表。
- 状态码约定：200 成功；400 请求体/词条非法；401 未登录；403 无权限；409 超出条数上限或并发/约束冲突；500 数据库/内部错误。
- 错误结构统一 `{ error: string, details?: ... }`；不返回/不记录词条原文到错误日志。
- 路由挂载在既有 openhive 内核 HTTP 路由体系中（新增 `packages/opencode/src/server/openhive/voice-glossary.ts` 并注册到现有路由组合处），复用既有身份与目录→项目解析机制。
- 旧接口 `POST /openhive/voice/proofread` / `/paragraph` / `/record` 的请求体 `glossary` 字段保持兼容；新前端不再主动传。

## 9. 失败与降级矩阵

| 场景 | 行为 |
|---|---|
| 词表读取失败（DB 异常） | LLM 使用请求/环境词表；STT 空热词；不阻塞录音/校对 |
| 保存时超限/非法字符 | 返回明确错误，保留原词表不变 |
| 非授权修改 | 403，提示无权限 |
| WS 配置消息非法/超长 | STT 忽略非法项/截断到上限，继续录音 |
| 旧客户端不发配置消息 | 使用配置文件默认热词（当前空） |
| 全局表为空 | 照常只使用项目表 |
| 项目表为空 | 照常使用全局表 |

## 10. 测试与验收

### 10.1 后端 / 数据层

- 迁移 up/down；约束：scope/project 一致性、全局/项目内唯一、长度 CHECK；
- 权限：管理员改全局、属主/api 改项目、普通成员只读、非成员拒绝；
- 额度：全局 100、项目 200、超限拒绝且不部分写入；
- 合并顺序与去重：项目优先 → 全局 → 请求 → 环境，生效 ≤200；
- STT 热词截取：项目优先、同层保存顺序、≤80；
- 失败降级：DB 查询失败 fail-open。

### 10.2 前端

- 语音面板弹窗：打开/读取/编辑/批量粘贴/保存/删除/取消；
- 只读权限态、数量提示、全局继承展示、错误提示；
- 词表不写 localStorage/IndexedDB；
- 开始录音前取词表并发送 `voice_config`，失败不阻塞录音；旧协议测试保持通过。

### 10.3 STT 启动层

- 中间件拦截首条 `voice_config` 且上游不收到该消息；无配置/旧客户端兼容；
- 连接级热词隔离：并发两个会话不同热词互不影响；
- 合并配置默认热词 + 会话热词；上限/去重；日志不出现词条原文；
- 现有 `pytest` 回归与 `assert-assets.ts` 静态断言保持全过。

### 10.4 真栈验收

- 同一篇文章实录：开/关项目词表对比（专名正确、无过度 `〔?〕`、丢帧 0）；
- 修改词表后不重启 STT/内核，下一次录音立即生效；
- 多 STT 节点（如适用）验证词表随会话路由不串词；diarization 粘性/共享约束单独登记；
- 验收后清理：
  - `packages/opencode/.env.local` 的临时 `OPENHIVE_VOICE_GLOSSARY`
  - `%TEMP%/2pass-verify.yaml` 及验证启动脚本
  - 8002 切回仓库正式配置（默认 `hotwords: []`）。

## 11. 迁移与实施顺序（概要）

1. 数据迁移 + `packages/auth` 读写/权限模型（含 PGlite 测试）；
2. 内核词表 API（GET/PUT）与目录→项目解析、权限校验；
3. LLM 三接口合并 DB 词表 + fail-open；
4. STT WS `voice_config` 中间件 + 按会话热词 + Python 测试；
5. 前端客户端/弹窗/项目设置/系统管理入口 + 组件测试；
6. 真栈验证、清理临时配置、文档更新。

## 12. 已确认的设计决定

| 议题 | 决定 |
|---|---|
| 词表内容 | 专有名词 + 领域术语/固定表述（B 方案） |
| 作用域 | 全局默认 + 项目/案件两层；不先做个人层 |
| 存储 | PostgreSQL `auth.voice_glossary`，不用文档/localStorage |
| 额度 | 全局 100、项目 200、生效 200、STT 热词 80 |
| 权限 | 全局管理员；项目属主/管理员写、成员读 |
| STT 多节点 | STT 不直连 PG，按会话下发；diarization 粘性/共享另列约束 |
| 第一版范围 | 仅词表 CRUD/继承/合并/两通道生效；自动候选词与错词映射留待后续 |
