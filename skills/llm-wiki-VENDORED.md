# llm-wiki 上游快照（已删除）

- **来源**：https://github.com/sdyckjq-lab/llm-wiki-skill
- **快照 commit**：`87ef029732a3175e65e9e6d77403e44892f9c045`（2026-11-20，v3.7.0 稳定收官版）
- **版本**：3.7.0
- **快照日期**：2026-12-05
- **处置**：2026-12-06 改造版 `skills/personal-work-kb/` 合并入 `multi-tenant`
  后，整目录删除（881 个受跟踪文件 / 约 26.6MB，另有 189 个上游忽略项未入库）。
  删除前提交为 `eea43d56d6`，快照内容可从 Git 历史恢复。
- **现位置**：目录不再存在；归属与许可声明保留在
  `skills/personal-work-kb/NOTICE.md`，完整性清单 `vendor-manifest.sha256` 已同步删除。

## 许可

README 声明 MIT，但该 commit 仓库根目录**没有 LICENSE 文件**。第三方依赖的许可证在
`deps/LICENSE-*.txt`，`workbench/LICENSE` 单独存在（快照删除前的位置）。

## 为什么删除

- 改造版已自包含（Python 标准库重写），运行时不读取快照；
- 快照占 26.6MB、881 个文件，只用于改造期对照，改造完成并合并后已无引用；
- 保留归属声明（NOTICE.md）与本文档即可满足 MIT 署名要求。
