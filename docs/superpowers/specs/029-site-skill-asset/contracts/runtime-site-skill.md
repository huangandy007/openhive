# Runtime Contract · 站点技能来源与 MCP 工具（029）

- 日期：2026-12-24
- 关联：`packages/opencode/src/server/openhive/browser-site-skill.ts`（解析器 + legacy 文件）、新增来源层、`browser-mcp-server.ts`、`browser-relay-http.ts`

## 1. 来源解析接口（内部契约）

新增 `SiteSkillSource`（opencode 侧，建议文件 `browser-site-skill-source.ts`）：

```ts
interface SiteSkillSource {
  listSystems(viewer: AssetViewer): Promise<SiteSkillResult<{ systems: SiteSkillSummary[] }>>
  getSiteSkill(viewer: AssetViewer, system: unknown): Promise<SiteSkillResult<{ system: string; content: string }>>
  loadSiteSkillDocument(viewer: AssetViewer, system: unknown): Promise<SiteSkillResult<{ system: string; skill: SiteSkillDocument }>>
}
```

语义要求：

1. **状态过滤**：只查询 `auth.asset.type = 'site_skill'` 且 `status IN ('published','iterating')`；`draft / in_review / pending_tech / offline / archived` 一律不参与。
2. **可见性**：查询条件必须包含 `readableAssetCondition(viewer)`（`packages/asset-service/src/readable-sql.ts` 单一判据）；`Offline` 虽然被 `SHARED_STATUSES` 视为可读，但状态过滤器将其排除。
3. **内容读取**：按 `publishDirectory(root, 'site_skill', { visibility, department }, assetId)` 读取 `SKILL.md`；用 `parseSiteSkill(content, site_id)` 复核；解析结果 `id` 必须等于数据库 `site_id`。
4. **错误隔离**：
   - 发布文件缺失/内容非法：记录告警并跳过（list）；`getSiteSkill` 返回 `site_skill_invalid`；`loadSiteSkillDocument` 返回失败，调用方（派发）沿用现有 fail-open：告警并按无 `_site_skill` 继续；
   - 不存在/不可见/状态不允许：`site_skill_not_found`（不泄露资产是否存在）；
   - 非法输入 id：`bad_input`（沿用 `isValidSiteSkillId`）。
5. **legacy 回退**（`OPENHIVE_SITE_SKILL_LEGACY_FILES`，MVP 默认开启，`"0"` 关闭）：
   - 仅当资产库中不存在该 `site_id` 的已发布/迭代记录时，读取旧 `systemSkillsRoot/browser-automation/sites/<id>.md`；
   - 若资产库存在同 `site_id` 记录但文件缺失/非法，**不**回落旧文件（资产优先、告警）；
   - `listSystems` 将 legacy 中未在资产库已发布集合的项追加（按 id 排序），并记录 legacy 告警；
   - 开关关闭或旧目录/文件不存在时，旧来源不可读；
   - 现有 `listSystems(env)` / `getSiteSkill(id, env)` / `loadSiteSkillDocument(id, env)` 可保留作为 legacy 实现或兼容导出，现有 028 测试继续通过。
6. **缓存**：不做进程级长期缓存；每次调用按数据库当前状态与发布目录读取，保证发布/迭代/下线下一次调用生效。

## 2. MCP 工具与 `_site_skill` 下发

`packages/opencode/src/server/openhive/browser-mcp-server.ts`：

- `BrowserMcpDeps` 增加 `siteSkills?: SiteSkillSource`（缺省保留 legacy 文件行为，兼容既有测试/未配 PG 场景）；
- 生产装配：`browser-relay-http.ts` 在 `createLayer` 中用 `OpenhivePg` 构造资产 resolver（惰性取 `pg()`，与现有 `audit` 同法），传给 `startBrowserRelayHttp` 再传给 `createBrowserMcpServer`；
- `viewer` 构造：由可信身份 `identity.userId` 查 `auth.user.dept`（沿用 `assets.ts` `取部门` 的 SQL 模式），组装 `{ userId, department }`；
- 三个调用点（`list_systems`、`get_site_skill`、`dispatchedSiteSkill`）必须使用同一 resolver 与同一 viewer；不得在工具层另写过滤；
- 返回形状保持不变：

| 工具/字段 | 形状 |
|---|---|
| `list_systems` | `{ ok: true, systems: [{ id, name }] }`（id = `site_id`，name = frontmatter `name`） |
| `get_site_skill` | `{ ok: true, system, content }`（原文） |
| `_site_skill` | `{ entry_urls, page_fingerprint, auth_signals, forbidden, writes }`（仅 5 个字段，不含正文/凭据） |

- 身份/会话门、配对/在线检查顺序与 028 现状一致：`list_systems` / `get_site_skill` 本地只读不要求桥在线；派发仍走现有 `isPaired` / 在线桥路径。

## 3. 配置

| 配置 | 默认 | 说明 |
|---|---|---|
| `OPENHIVE_SITE_SKILL_LEGACY_FILES` | 开启（仅显式 `"0"` 关闭） | MVP 过渡期旧文件回退开关；M2 清理完成后关闭并移除 legacy 读取 |
| `OPENHIVE_ASSETS_ROOT` | `/assets` | 资产根，发布目录从它派生（沿用现有） |
| `OPENHIVE_SYSTEM_SKILLS_ROOT` | `<assets>/system/skills` | legacy 站点技能目录来源（沿用现有 `systemSkillsRoot`） |

## 4. 安全与边界

- 运行时权限判定必须在服务端 resolver 执行（SQL 可见性 + 状态过滤），前端不可见/隐藏不算权限；
- 资产 id/系统 id 均复用现有 `assertSafeSegment`/`SITE_SKILL_ID_PATTERN` 校验，发布路径只用 `assetId` 拼接；
- 站点技能内容仍仅作为规则文本供工具/桥使用；写前确认卡、桥侧 `forbidden_action`、审计逻辑不变；
- 不新增普通 Skill 加载路径；`site-skills` 目录不在内核 `skill/index.ts` 扫描根内。
