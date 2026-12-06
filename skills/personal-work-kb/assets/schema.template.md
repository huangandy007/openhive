# 知识库配置

<!-- 本文件由 init_kb.py 生成；机器读取下方 json 块，其余内容给人看。 -->

```json
{
  "kb_schema_version": 1,
  "generator": "personal-work-kb",
  "generator_version": "1.0.0",
  "language": "zh-CN",
  "created_at": "",
  "project_type": "private",
  "capabilities": {},
  "limits": {}
}
```

## 目录职责

- `工作区/`：唯一写作空间；用户与 AI 的新稿都放这里。
- `raw/`：原文只追加；登记后不再改动，归档只移动位置。
- `wiki/`：只由 AI 维护的摘要、主题、实体、汇编、查询与对话结晶。
- `.kb-text/`：可重建的正文缓存，不进 git。
- `台账.tsv`：唯一事实源；`index.md` 与 `.kb-cache.json` 都是派生物。

## 别名表

| 别名 | 规范名 |
|---|---|
| （待填写） | （待填写） |

别名与规范名都参与检索；回答中说明「按规范名『X』检索」。
