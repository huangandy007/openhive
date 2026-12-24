-- 0053 回滚：还原两个闭集（asset.type / role_resource.resource_type），再删除活跃站点标识唯一索引与 site_id 列。
--
-- ⚠️ 顺序是语义：`rollback()` **不包事务**（见 migrate.ts）。先把两条 CHECK 收窄回旧值，
-- 有 `type = 'site_skill'` 的资产或 `resource_type = 'site_skill'` 的授权行时会在这一步失败——
-- 此时索引与 site_id 列都还完好，破坏性步骤一步都没做。回滚前必须先把这些行迁走 / 删掉，
-- 静默改数据比回滚失败更难查（同 0022 / 0013 回滚约定）。

ALTER TABLE auth.asset DROP CONSTRAINT asset_type_check;

--> statement-breakpoint

ALTER TABLE auth.asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('skill', 'mcp', 'knowledge_base'));

--> statement-breakpoint

ALTER TABLE auth.role_resource
  DROP CONSTRAINT role_resource_resource_type_check;

--> statement-breakpoint

ALTER TABLE auth.role_resource
  ADD CONSTRAINT role_resource_resource_type_check
  CHECK (resource_type IN ('skill', 'mcp', 'knowledge_base', 'governance'));

--> statement-breakpoint

DROP INDEX IF EXISTS auth.asset_site_skill_active_site_id;

--> statement-breakpoint

ALTER TABLE auth.asset DROP COLUMN IF EXISTS site_id;

--> statement-breakpoint

COMMENT ON COLUMN auth.asset.type IS
  '资产类型，闭集：skill / mcp / knowledge_base';

--> statement-breakpoint

COMMENT ON COLUMN auth.role_resource.resource_type IS
  '资源类型，闭集：skill / mcp / knowledge_base / governance';
