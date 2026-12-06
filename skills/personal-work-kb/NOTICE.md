# NOTICE

本技能包 `personal-work-kb`（个人业务知识库）由 openhive 项目基于
[llm-wiki](https://github.com/sdyckjq-lab/llm-wiki-skill) 技能改造而来。

**本包为改造版；上游快照 `skills/llm-wiki/` 在改造版合并稳定后已删除（2026-12-06），归属与许可声明保留于此。**

## 上游归属

- 仓库：https://github.com/sdyckjq-lab/llm-wiki-skill
- 快照 commit：87ef029732a3175e65e9e6d77403e44892f9c045
- 版本：3.7.0
- 快照日期：2026-12-05
- 快照处置：`skills/llm-wiki/` 与 `vendor-manifest.sha256` 已于 2026-12-06
  删除；快照内容可从 Git 历史恢复（本包不依赖它运行）

## 改动说明

- 页面模板、校验与页面生成逻辑按 Python 标准库重写，适配本项目脚本目录；
- 去掉外网采集、工作台、平台适配、graph 等 v1 非目标内容；
- 新增民警向的建库、批量登记、台账、体检、归档删除与发布回滚流程；
- 脚本不联网、不调用外部命令，所有写入限制在项目根内。

## 许可

上游声明 MIT。本包以 MIT 许可发布，完整文本见同目录 `LICENSE`。
