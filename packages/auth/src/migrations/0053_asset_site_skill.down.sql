-- 0053 回滚：删除活跃站点标识唯一索引与 site_id 列，并还原资产类型闭集。
--
-- ⚠️ 库里有 `type = 'site_skill'` 的行时，还原 `asset_type_check` 会失败——这是**故意**的：
-- 回滚前必须先把这些行迁走 / 删掉。静默改数据比回滚失败更难查（同 0022 回滚约定）。

DROP INDEX IF EXISTS auth.asset_site_skill_active_site_id;

--> statement-breakpoint

ALTER TABLE auth.asset DROP COLUMN IF EXISTS site_id;

--> statement-breakpoint

ALTER TABLE auth.asset DROP CONSTRAINT asset_type_check;

--> statement-breakpoint

ALTER TABLE auth.asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('skill', 'mcp', 'knowledge_base'));

--> statement-breakpoint

COMMENT ON COLUMN auth.asset.type IS
  '资产类型，闭集：skill / mcp / knowledge_base';
