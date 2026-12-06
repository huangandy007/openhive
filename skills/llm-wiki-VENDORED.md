# llm-wiki 上游快照（改造底稿）

- **来源**：https://github.com/sdyckjq-lab/llm-wiki-skill
- **快照 commit**：`87ef029732a3175e65e9e6d77403e44892f9c045`（2026-11-20，v3.7.0 稳定收官版）
- **版本**：3.7.0
- **快照日期**：2026-12-05
- **目录**：`skills/llm-wiki/`（原样快照，未做任何内容修改）
- **规模**：磁盘 1070 个文件、约 32 MB；按上游自带 `.gitignore` 提交入库 881 个（另 189 个属上游忽略项：`workbench/.claude/`、`TODOS.md`）

## 许可

README 声明 MIT，但该 commit 仓库根目录**没有 LICENSE 文件**。第三方依赖的许可证在
`deps/LICENSE-*.txt`，`workbench/LICENSE` 单独存在。改造前需向上游确认或补齐许可证文本。

## 约定

- 本目录**不含 `.git`**，是 vendored 快照；不要在此目录内 `git init`，避免外层仓库嵌套 git 仓库。
- 后续改造直接在本目录进行；与上游的差异用「快照 commit + 改造提交」对照，不再整包覆盖。
- 该目录已作为快照提交入库（2026-12-06），入库范围遵循上游 `.gitignore`。

## 已知待处理项（改造讨论时再看）

- 外网采集：`deps/baoyu-url-to-markdown`、`deps/youtube-transcript`、`adapters`、CDP 相关。
- 安装/平台入口：`install.sh`、`install.ps1`、`platforms/{codex,openclaw,hermes}`、SessionStart hook。
- 非主线目录：`workbench/`、`designs/`、`packages/`、`tests/`、`docs/`（是否保留待定）。
- 运行时依赖：`perl`（init）、`jq`（ingest 校验 / lint）、`node`（lint / status / graph）。
