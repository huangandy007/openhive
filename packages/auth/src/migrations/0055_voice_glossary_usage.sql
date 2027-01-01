-- 0055_voice_glossary_usage：词表命中统计与软删除（032 扩展）
--
-- 设计取向：
-- - 命中统计：match_count / last_matched_at（Unix 秒）用于「90 天未命中」清理提示；
-- - 软删除：time_deleted 非空即隐藏（可恢复），读取/合并/保存只认 time_deleted IS NULL；
-- - 唯一索引改为只约束未删除行：软删除后允许重新加入同名活跃词条，恢复时再按活跃冲突跳过。

ALTER TABLE auth.voice_glossary
  ADD COLUMN match_count integer NOT NULL DEFAULT 0,
  ADD COLUMN last_matched_at integer,
  ADD COLUMN time_deleted integer;

--> statement-breakpoint

DROP INDEX auth.voice_glossary_global_term_unique;

--> statement-breakpoint

CREATE UNIQUE INDEX voice_glossary_global_term_unique
  ON auth.voice_glossary (term) WHERE scope = 'global' AND time_deleted IS NULL;

--> statement-breakpoint

DROP INDEX auth.voice_glossary_project_term_unique;

--> statement-breakpoint

CREATE UNIQUE INDEX voice_glossary_project_term_unique
  ON auth.voice_glossary (project_id, term) WHERE scope = 'project' AND time_deleted IS NULL;

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.match_count IS
  '命中次数：校对/段落/整理请求正文中逐字出现该词条时累加';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.last_matched_at IS
  '最近命中时间（Unix 秒）；从未命中为 NULL';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.time_deleted IS
  '软删除时间（Unix 秒）；NULL = 活跃，非 NULL 仅在清理记录中保留、可恢复';
