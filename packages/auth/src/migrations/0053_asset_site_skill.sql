-- 0053_asset_site_skill：站点技能纳入 AI 资产管理的最小表结构（029，T001）。
--
-- 三处改动：
-- ① `asset_type_check` 从三值扩到四值，新增 `'site_skill'`（旧定义见 `0009_asset.sql`）；
-- ② 新增 `site_id` 列：站点技能的规范系统标识（frontmatter `id`），普通资产为 NULL；
-- ③ 部分唯一索引 `asset_site_skill_active_site_id`：同一 `site_id` 在活跃状态内只能被一个
--    站点技能资产占用。`draft` 不占用（允许作者对同一系统做多份试验草稿）；`archived` 释放
--    供后续新资产使用；`offline` 仍占用（可重新上线，不能让另一个资产抢走标识）。
--    并发冲突由该索引兜底，提交/发布前的预检是应用层的第二道门（见 029 plan T005）。
--
-- ⚠️ 不写 CREATE INDEX CONCURRENTLY：整轮迁移在一个事务里（见 migrations/README.md）。

ALTER TABLE auth.asset DROP CONSTRAINT asset_type_check;

--> statement-breakpoint

ALTER TABLE auth.asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('skill', 'site_skill', 'mcp', 'knowledge_base'));

--> statement-breakpoint

ALTER TABLE auth.asset ADD COLUMN site_id text;

--> statement-breakpoint

CREATE UNIQUE INDEX asset_site_skill_active_site_id
  ON auth.asset (site_id)
  WHERE type = 'site_skill'
    AND status IN ('in_review', 'pending_tech', 'published', 'iterating', 'offline');

--> statement-breakpoint

COMMENT ON COLUMN auth.asset.type IS
  '资产类型，闭集：skill / site_skill / mcp / knowledge_base';

--> statement-breakpoint

COMMENT ON COLUMN auth.asset.site_id IS
  '站点技能规范系统标识（frontmatter id）；仅 type=site_skill 使用，普通资产为 NULL；活跃状态内唯一，archived 释放';
