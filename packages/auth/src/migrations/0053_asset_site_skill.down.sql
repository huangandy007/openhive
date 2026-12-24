-- 0053 回滚：先预检阻塞行，再还原两个闭集（asset.type / role_resource.resource_type），
-- 最后删除活跃站点标识唯一索引与 site_id 列。
--
-- ⚠️ `rollback()` **不包事务**（见 migrate.ts），所以 down 脚本必须自己保证失败时零 DDL 变化：
--   ① 开头 DO 预检：只要还有 `type = 'site_skill'` 的资产或 `resource_type = 'site_skill'` 的授权行，
--      在**任何 ALTER / DROP 之前** RAISE EXCEPTION。清理阻塞行后可直接重试（不是「改了一半」）。
--   ② 每条约束的 DROP + ADD 合进同一条 ALTER TABLE：即使将来预检漏了什么，单条语句内
--      ADD 失败会把 DROP 一并回滚，不会留下「约束缺失」的半套状态。
-- 静默改数据比回滚失败更难查（同 0022 / 0013 回滚约定）。

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM auth.asset WHERE type = 'site_skill') THEN
    RAISE EXCEPTION '0053 回滚失败：auth.asset 仍有 type=site_skill 的行，请先迁走或删除';
  END IF;
  IF EXISTS (SELECT 1 FROM auth.role_resource WHERE resource_type = 'site_skill') THEN
    RAISE EXCEPTION '0053 回滚失败：auth.role_resource 仍有 resource_type=site_skill 的授权行，请先清理';
  END IF;
END
$$;

--> statement-breakpoint

ALTER TABLE auth.asset
  DROP CONSTRAINT asset_type_check,
  ADD CONSTRAINT asset_type_check
    CHECK (type IN ('skill', 'mcp', 'knowledge_base'));

--> statement-breakpoint

ALTER TABLE auth.role_resource
  DROP CONSTRAINT role_resource_resource_type_check,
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
