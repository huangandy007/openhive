-- 0054 回滚：删除语音专有名词表（会丢失全部全局/项目词条；已上线环境先导出）。
DROP TABLE IF EXISTS auth.voice_glossary;
