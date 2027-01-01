-- 0055 回滚：移除命中统计与软删除列，恢复只按 scope 过滤的唯一索引。
-- 回滚会丢弃所有已软删除的词条行，避免恢复旧唯一索引时撞重复。

DELETE FROM auth.voice_glossary WHERE time_deleted IS NOT NULL;

--> statement-breakpoint

DROP INDEX auth.voice_glossary_global_term_unique;

--> statement-breakpoint

CREATE UNIQUE INDEX voice_glossary_global_term_unique
  ON auth.voice_glossary (term) WHERE scope = 'global';

--> statement-breakpoint

DROP INDEX auth.voice_glossary_project_term_unique;

--> statement-breakpoint

CREATE UNIQUE INDEX voice_glossary_project_term_unique
  ON auth.voice_glossary (project_id, term) WHERE scope = 'project';

--> statement-breakpoint

ALTER TABLE auth.voice_glossary
  DROP COLUMN time_deleted,
  DROP COLUMN last_matched_at,
  DROP COLUMN match_count;
