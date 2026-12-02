-- 0051_skill_quick_use：右栏技能快捷按钮的使用频次（021，2026-12-02）。
--
-- 为什么按 skill_name 而不是 asset_id：项目自带 / 手写的技能也可能被启用并显示按钮，
-- 它们没有 auth.asset 行；asset_usage 的外键会把这类技能挡在门外（0012）。
-- 每用户每技能名一行，跨设备、跨项目一致；停用技能不清零（再启用沿用旧频次）。
-- 用户注销级联删除。
--
-- ⚠️ 不写 CREATE INDEX CONCURRENTLY：整轮迁移在一个事务里（见 migrations/README.md）。

CREATE TABLE auth.skill_quick_use (
  user_id      text    NOT NULL REFERENCES auth.user(id) ON DELETE CASCADE,
  skill_name   text    NOT NULL,
  use_count    integer NOT NULL DEFAULT 0,
  last_used_at integer NOT NULL,
  PRIMARY KEY (user_id, skill_name)
);

--> statement-breakpoint

COMMENT ON TABLE auth.skill_quick_use IS
  '右栏技能快捷按钮的使用频次（每用户每技能名一行，跨设备一致）；021';

--> statement-breakpoint

COMMENT ON COLUMN auth.skill_quick_use.user_id IS
  '使用技能的民警（auth.user.id）；用户注销时随外键级联删除';

--> statement-breakpoint

COMMENT ON COLUMN auth.skill_quick_use.skill_name IS
  '技能 frontmatter name（不是资产 id：项目自带技能没有资产行）';

--> statement-breakpoint

COMMENT ON COLUMN auth.skill_quick_use.use_count IS
  '点击 / 拖拽插入的次数；排序第一关键字';

--> statement-breakpoint

COMMENT ON COLUMN auth.skill_quick_use.last_used_at IS
  '最近一次插入时间（Unix 秒）；次数相同时的排序第二关键字';
