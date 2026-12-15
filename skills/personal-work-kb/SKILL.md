---
name: 个人业务知识库
description: 面向民警的个人/岗位业务文档知识库：在私有项目里建库、批量登记、按需编译、带出处查询。
---

# 个人业务知识库

把当前**私有项目**变成一个面向民警的业务文档知识库：先建三个空间与台账，再批量登记存量文档，
重要文档按需编译成摘要卡，查询与写作时带出处；归档、删除、汇编、体检都有固定流程。

## 何时使用

- 「建个人业务知识库」「初始化知识库」→ 走「建库」。
- 「把这些文件登记一下」「批量登记」→ 走「存资料」；登记确认前先用 `conflicts.py check --operation register_docs` 做知识库冲突比对。
- 「把这份整理一下」「编译这份」→ 走「整理」；整理/编译确认前先用 `conflicts.py check --operation create_page` 做冲突比对并写入页面「不同说法」。
- 「库内关于 X 有什么」「帮我写一份 Y」→ 走「查询与写作」。
- 「归档」「删掉这份」→ 走「归档与删除」。
- 「汇编」「结晶」「年度总结」→ 走「汇编与结晶」。
- 「体检一下」「库有没有问题」→ 走「体检」。
- 「目录怎么放」「台账怎么看」→ 走「目录与台账」。
- 「能不能联网」「涉密怎么办」→ 走「安全与边界」。
- 「发布」「启用」「回滚」→ 走「发布与回滚」。

## 技能目录与脚本调用

- 脚本目录 = 本次 skill 工具返回的 `Base directory for this skill` + `/scripts`。
- 参考文件里的 `python scripts/…` 示例以**技能目录**为工作目录；脚本路径可用绝对路径替换，`--root` 始终指向**当前项目根**。
- 所有 `--root` 必须是**当前项目根**；不确定时先 `pwd`。
- `python` 不存在时改用 `python3`。
- 只调用本技能 `scripts/` 下的脚本；先看 `--dry-run` 或影响面，`ok=false` 必须停。
- 首次读取技能包内 `references/`、`scripts/` 文件时，平台可能弹出「访问项目目录之外的文件」；
  点「始终允许」后继续，这不是错误。
- 判断技能是否已启用用 `ls .opencode/skill/`（bash），不要用 glob：glob 不跟随 junction。

## 按需加载的规则文件

| 场景 | 文件 |
|---|---|
| 建库与初始化 | [references/建库.md](references/建库.md) |
| 批量登记与入库 | [references/存资料.md](references/存资料.md) |
| 编译与摘要卡 | [references/整理.md](references/整理.md) |
| 查询、问答与写作参考 | [references/查询与写作.md](references/查询与写作.md) |
| 归档、软删除与彻底删除 | [references/归档与删除.md](references/归档与删除.md) |
| 汇编、年度整理与对话结晶 | [references/汇编与结晶.md](references/汇编与结晶.md) |
| 机械体检与一致性检查 | [references/体检.md](references/体检.md) |
| 三个空间、台账与索引 | [references/目录与台账.md](references/目录与台账.md) |
| 密级、敏感信息与网络边界 | [references/安全与边界.md](references/安全与边界.md) |
| 资产发布、启用、探针与回滚 | [references/发布与回滚.md](references/发布与回滚.md) |

## 硬边界

- 不联网、不把库内容发送到项目外。
- 不写项目根之外的路径。
- 不编造文号、日期、发文机关；不确定就留空并标「需复核」。
- 同一项目一次只跑一个写脚本（`.kb-journal.json` 无进程锁，并发写可能互相覆盖）。
