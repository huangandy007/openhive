-- 0052 回滚：删除浏览器绑定表与每用户单有效绑定的部分唯一索引。

DROP INDEX IF EXISTS auth.browser_bridge_one_active_user;

--> statement-breakpoint

DROP TABLE IF EXISTS auth.browser_bridge;
