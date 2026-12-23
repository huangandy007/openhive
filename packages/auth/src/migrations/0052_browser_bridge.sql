-- 0052_browser_bridge：内网系统浏览器自动化的本机助手绑定（028，T002）。
--
-- 每用户 M1 至多一条有效绑定（revoked_at IS NULL），由部分唯一索引兜底；
-- 重新配对在同一事务内先撤销旧有效行、再插入新行。
-- 只存 bridge token 的 SHA-256，不存明文 token、配对码或任何业务系统凭据。
--
-- ⚠️ 不写 CREATE INDEX CONCURRENTLY：整轮迁移在一个事务里（见 migrations/README.md）。

CREATE TABLE auth.browser_bridge (
  id           text    NOT NULL,
  user_id      text    NOT NULL REFERENCES auth.user(id) ON DELETE CASCADE,
  name         text    NOT NULL,
  token_hash   text    NOT NULL UNIQUE,
  created_at   integer NOT NULL,
  last_seen_at integer NOT NULL,
  revoked_at   integer,
  PRIMARY KEY (id)
);

--> statement-breakpoint

CREATE UNIQUE INDEX browser_bridge_one_active_user
  ON auth.browser_bridge (user_id) WHERE revoked_at IS NULL;

--> statement-breakpoint

COMMENT ON TABLE auth.browser_bridge IS
  '本机浏览器助手与用户的绑定（每用户 M1 至多一条有效绑定）；028';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.id IS
  '绑定 id（bbr_ 前缀）；配对接口返回给本机助手';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.user_id IS
  '绑定的用户（auth.user.id）；用户注销时随外键级联删除';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.name IS
  '终端名称（本机助手自报，缺省「本机助手」）';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.token_hash IS
  'bridge token 的 SHA-256（不存明文；唯一）';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.created_at IS
  '配对时间（Unix 秒）';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.last_seen_at IS
  '最近一次认证/心跳时间（Unix 秒）';

--> statement-breakpoint

COMMENT ON COLUMN auth.browser_bridge.revoked_at IS
  '撤销时间（Unix 秒）；NULL = 有效；部分唯一索引据此保证每用户一条有效绑定';
