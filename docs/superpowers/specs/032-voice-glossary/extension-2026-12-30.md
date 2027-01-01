# 032 扩展（2026-12-30）：词表限额调大、导出/导入、实时超限提醒与 90 天未命中清理

> 本文件记录在 032 原 MVP 之上经用户确认的扩展；原 spec 的 MVP 边界（不做导出/导入、
> 不做命中统计、不做清理）按本扩展调整，其余条款不变。

## 1. 变更摘要

| 项 | 原值 / 行为 | 现行为 |
|---|---|---|
| 词表条数上限 | 全局 100 / 项目 200 / 生效 200 | **全局 1000 / 项目 1000 / 生效 2000**（`VOICE_GLOSSARY_LIMITS`，服务端唯一权威；2026-12-31 用户确认最终口径） |
| 词条规则 | 2–30 字符、禁空白/逗号/顿号 | 不变 |
| 项目/全局导出 | 无 | 导出 UTF-8 纯文本 `.txt`（每行一词，末尾换行）；项目成员可导出项目词，管理员可导出全局词 |
| 项目/全局导入 | 无 | 接受 `.txt` / `.csv`（按换行/中英文逗号/顿号切分），先出**导入预览**（总数/去重后/非法条目/超上限），非法或超限**禁止确认**；确认后只替换编辑框，仍需点击保存才落库 |
| 超限提示 | 仅在保存后由服务端 409 返回 | 编辑框实时显示「当前编辑 X/上限」，超过上限立即显示告警并**禁用保存**；项目+全局合并后超过生效上限显示生效告警（项目词优先，不阻止保存项目词） |
| 未命中清理 | 无命中统计、无清理 | 新增命中统计（`match_count` / `last_matched_at`）与软删除（`time_deleted`）；提供 **90 天**未命中列表、属主/管理员确认清理、恢复入口 |
| 降级 | — | 命中记录 fail-open（错误/超时不影响校对/段落/整理主流程）；清理/恢复均事务内软删除，错误与日志不带词条原文 |

> 90 天窗口：`VOICE_GLOSSARY_UNUSED_DAYS = 90`（用户 2026-12-30 明确将原拟 30 天调整为 90 天）。

## 2. 数据迁移（0055_voice_glossary_usage）

- 新增列：`match_count integer NOT NULL DEFAULT 0`、`last_matched_at integer`、`time_deleted integer`（Unix 秒）。
- 唯一索引改为只约束未删除行（`WHERE ... AND time_deleted IS NULL`）：全局 `(term)`、项目 `(project_id, term)`。
- 读取/合并/整表替换只认 `time_deleted IS NULL`；软删除行保留在库中供恢复。
- down 迁移会先删除已软删除行再恢复旧唯一索引并移除三列。

## 3. 后端接口

| 方法/路径 | 权限 | 说明 |
|---|---|---|
| `GET /openhive/voice/glossary/unused?projectId=&days=90` | 项目成员 | 返回 `{projectId, days, terms:[{term, matchCount, lastMatchedAt, timeCreated}]}`；`days` 允许 1–3650 整数，缺省 90 |
| `GET /openhive/voice/glossary/global/unused?days=90` | 系统管理员 | 返回 `{days, terms}` |
| `POST /openhive/voice/glossary/cleanup` | 项目属主 / 系统管理员 | 体 `{scope:"project"\|"global", projectId?, terms}`；软删除并返回 `{scope, cleaned}` |
| `POST /openhive/voice/glossary/restore` | 项目属主 / 系统管理员 | 体同上；恢复软删除并返回 `{scope, restored}`；同词已有活跃行时跳过，不撞部分唯一索引 |

**命中的定义与记录点**：校对 `/proofread`、段落 `/paragraph`、整理 `/record` 请求的数据库词表词条
在本次请求正文中**逐字出现**即记一次命中（`match_count + 1`、`last_matched_at = now`）；只更新活跃行，
项目仅更新当前项目词，全局词跨项目累计。记录在请求 fiber 内执行，失败/超时 fail-open。

## 4. 前端入口

- 文档语音面板「专有名词」弹窗（`voice-glossary-dialog.tsx`）与管理员全局词表设置页（`glossary.tsx`）：
  实时计数与超限告警、导出、导入预览/确认、清理 90 天未命中（有未保存编辑时禁用并提示）、恢复按钮。
- 上限/窗口一律取接口快照 `limits` 或后端默认，不在组件写死具体条数。
- 新增文案键 `voice.glossary.*`（导入导出/实时计数/清理恢复），中英文同步；全局设置页复用同一组文案键。

## 5. 验证记录

- `packages/auth`: `timeout 240 bun test src/voice-glossary.test.ts src/voice-glossary-usage.test.ts src/migrate.test.ts` → **61 pass / 0 fail**。
- `packages/opencode`: `timeout 300 bun test test/server/openhive-voice-glossary-store.test.ts test/server/openhive-voice-glossary-route.test.ts test/server/openhive-voice-glossary-e2e.test.ts test/server/openhive-voice-proofread-context.test.ts test/server/openhive-voice-structure.test.ts test/server/openhive-voice-proofread-route.test.ts test/server/openhive-voice-structure-route.test.ts test/server/voice032-defaults.test.ts` → **197 pass / 0 fail**。
- `packages/app`: `timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/voice/glossary-api.test.ts src/center/views/richtext/voice-glossary-dialog.test.tsx src/components/settings-v2/glossary.test.tsx src/i18n/voice.test.ts src/center/views/richtext/voice-panel.test.tsx src/center/views/richtext/voice-richtext.test.tsx src/components/settings-v2/dialog-settings-v2.test.tsx` → **168 pass / 0 fail**。
- typecheck：`packages/auth` / `packages/opencode` / `packages/app` 的 `bun run typecheck` 均通过。
- 变异验证（改坏 → 对应用例变红 → 已还原）：
  - `VOICE_GLOSSARY_LIMITS.project` 1000→200 → auth `voice-glossary.test.ts` 3 条失败；
  - 读项目词表去掉 `time_deleted is null` → auth usage 软删除测试 1 条失败；
  - 清理路由 `要属主: true`→false → route 清理/恢复权限测试 1 条失败；
  - `生成导入预览.overLimit` 恒 false → glossary-api 导入预览测试 1 条失败；
  - 设置页 `可保存` 去掉 `!超限()` → 超限实时提醒测试 1 条失败；
  - 命中记录项目过滤恒空 → e2e 命中统计测试 1 条失败。
- **未跑**：`migrate.real-pg.test.ts`（远端真 PG 迁移验收）、真栈/真实 Chromium 手工验收未在本轮执行；单测/PGlite 不能替代真 PG 与真栈验证。

## 6. 2026-12-31 界面修复补充

- **限额数字仍显示旧值（6/200 · 0/100）的根因**：前端计数直接渲染接口快照的 `limits`，代码侧已是
  300/1000/1000（单测/接口测试与真 Chromium mock 均断言 6/1000 · 0/300）。真栈实测 4711 内核进程
  启动于 2026-12-30 17:39，早于限额修改（21:56）；运行中的旧内核仍返回 100/200，前端热更新后即呈现旧限额。
  重启内核（启动时自动应用 0055 迁移）后会显示新限额并具备新接口。
- **操作说明悬停气泡**：新增共用组件 `packages/app/src/voice/glossary-help.tsx`（项目弹窗与全局设置共用），
  导出/导入/清理按钮统一包 `TooltipV2`；提示宽 233px（与 144px 成黄金比）、行高 1.618，说明文档格式
  （导出 .txt；导入 .txt/.csv，每行一条，也可逗号/顿号分隔）与清理口径；按钮不再挂原生 `title`。
- **专有名词弹窗布局**：容器限高 `min(620px, calc(100vh - 48px))`，`DialogBody` 可滚动；文本框固定
  `h-52`、`resize-none`、`overflow-y-auto` 并显式 10px 垂直滚动条。输入多行时只有文本框内部滚动，
  计数/实时编辑/工具栏位置不变，底部取消/保存按钮位于文本框下方不再遮挡边框。
- **全局词表设置页布局**：`settings-glossary` 根节点 `h-full min-h-0`，内容区 `.settings-v2-tab-body`
  独立垂直滚动；文本框同样固定 `h-52` + 内部滚动条；输入多行不推走顶部计数/工具栏。
- **验证**：
  - `packages/app` 组件测试（含新增 `glossary-help.test.tsx` 与弹窗/设置页新增用例）：**177 pass / 0 fail**。
  - 新增真 Chromium e2e `packages/app/e2e/voice/glossary-dialog-geometry.spec.ts`：**2 pass / 0 fail**
    （限额 6/1000、三处悬停说明宽 233 + 行高比 1.618、文本框 208px 高 + 10px 滚动条、输入 40 行后
    body/contentArea scrollTop 仍为 0 且计数/工具栏 top 不变、textarea.bottom ≤ footer.top）。
  - `packages/app` typecheck 通过；`typecheck:e2e` 仍有既有 `e2e/real-stack/*` 类型错误（与本次文件无关）。
  - 变异验证（均已还原）：说明宽度 233→400 → 说明组件测试 1 条红；弹窗文本框去掉 `h-52/overflow-y-auto` → 布局组件测试 1 条红；设置页根节点去掉 `h-full min-h-0` → 设置页布局测试 1 条红。
  - 未跑：真栈内重启后的手工验收（待重启内核）。

## 7. 2026-12-31 后续调整

- 限额最终口径按用户确认改为 **项目 1000 / 全局 1000 / 生效 2000**：计数行展示
  `已用 6/1000 · 全局 0/1000 · 生效 6/2000`，实时编辑展示 `当前编辑 6/1000 条`。
- 项目专有名词弹窗移除「全局默认表（只读继承）」只读区块（全局数量仍在计数行展示；全局默认表在管理员设置页维护）。
- 弹窗改为 `fit` 自适应高度（仅受视口最大高度约束），取消/保存按钮顶部边缘与项目词表文本框底部边缘间距精确 **20px**
  （正文区 `pb-1` 4px + 底栏 `padding-top` 16px）；真 Chromium e2e 断言该 20px。
