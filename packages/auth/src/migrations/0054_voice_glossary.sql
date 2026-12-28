-- 0054_voice_glossary：语音专有名词表（全局默认 + 项目/案件）
--
-- 设计取向：
-- - 项目级/全局共享态落 auth schema；与 project_member / project_asset_enablement 同层；
-- - project_id 无外键（项目本体在每用户 SQLite，跨库无 FK；悬空值由写入侧校验）；
-- - 条数上限（global 100 / project 200）是产品参数，由服务层事务校验，不写死 CHECK；
-- - 时间一律 Unix 秒（@opencode-ai/auth/time 的 nowSeconds），不要写毫秒；
-- - scope 列级闭集 CHECK 显式命名为 voice_glossary_scope_closed_check：否则 PG 会自动命名为
--   voice_glossary_scope_check，与下方显式命名的 scope/project 一致性约束撞名（42710）；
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

--> statement-breakpoint

COMMENT ON TABLE auth.voice_glossary IS
  '语音专有名词表（全局默认 + 项目/案件）；032';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.id IS
  '词条 id（crypto.randomUUID() 生成，不依赖 PG 扩展）';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.scope IS
  '作用域，闭集：global（全局默认）/ project（项目/案件）';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.project_id IS
  '项目 id；scope=global 时必须 NULL，scope=project 时必须非 NULL（无外键：项目本体在每用户 SQLite）';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.term IS
  '专有名词/术语（2–30 个字符，char_length；全局与项目内各自唯一）';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.created_by IS
  '创建者（auth.user.id）；用户注销时置 NULL，共享词条不随之消失';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.time_created IS
  '创建时间（Unix 秒）';

--> statement-breakpoint

COMMENT ON COLUMN auth.voice_glossary.time_updated IS
  '最近更新时间（Unix 秒）；整表替换时更新';
