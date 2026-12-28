# Quickstart / 验收指南：032-voice-glossary

**Date**: 2026-12-28 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

> 本文只列验证命令与验收场景；实现任务细节见 `tasks.md`，TDD 证据/验收记录/清理确认见 [tdd-evidence.md](./tdd-evidence.md)。
> **所有命令必须带 `timeout` 并在对应 package 目录执行；不要在仓库根运行 `bun test`（根脚本明确 exit 1）。**

## 1. 实现前/实现中的 TDD 顺序（每任务必须遵守）

1. 先写会红的自动化用例（用例名 MUST 含 `FR-NNN`，覆盖 FR-001..FR-024 至少各一条）；
2. 运行该用例并记录失败命令/输出（失败原因必须是「功能缺失」，不是导入/夹具错误）；
3. 写最小实现到绿；不添加 spec/plan/Out of Scope 未要求的功能；
4. 绿灯后做变异验证（拆掉/改错关键实现 → 对应用例红 → 还原并记录「拆哪 → 红哪几条」）；
5. 串行运行受影响 package 测试、typecheck、lint；未跑项如实写「未跑」。

## 2. 自动化门禁命令

### 2.1 `packages/auth`（数据模型/迁移）

```bash
cd packages/auth
timeout 300 bun test src/voice-glossary.test.ts
timeout 300 bun test src/migrate.test.ts src/project-member.test.ts
timeout 300 bun run typecheck
# 真 PG 迁移见证（默认由 realPgEnabled() skip；有目标 PG 时必须单独跑并记录）：
# timeout 300 bun run test:real-pg
```

- 新表加入 `migrate.real-pg.test.ts` 的 `auth` 表名精确清单。
- PGlite 仍是本地门禁驱动；覆盖 scope/project CHECK、长度 CHECK、全局/项目部分唯一索引、up/down、事务替换。
- `PG_POOL_MAX`/连接复用注意：复用现有 `startProductionDb()`/`PG_POOL_MAX=1` 夹具模式，避免 PGlite 预编译 42P05。

### 2.2 `packages/opencode`（内核路由/校对/结构接入）

```bash
cd packages/opencode
timeout 300 bun test test/server/openhive-voice-glossary-store.test.ts
timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts
timeout 300 bun test test/server/openhive-voice-glossary-e2e.test.ts
timeout 300 bun test test/server/openhive-voice-proofread.test.ts test/server/openhive-voice-proofread-prompt.test.ts test/server/openhive-voice-proofread-route.test.ts test/server/openhive-voice-proofread-context.test.ts
timeout 300 bun test test/server/openhive-voice-structure.test.ts test/server/openhive-voice-structure-prompt.test.ts test/server/openhive-voice-structure-route.test.ts
timeout 300 bun run typecheck
# 仓库根执行 oxlint（受影响文件）：
cd ../.. && timeout 120 bunx oxlint <改动的 src/test 文件...>
```

- 关键断言：
  - 4 个 glossary 管理接口的 401/400/403/409/200、权限（管理员全局 / owner 项目 / member 只读 / 非成员 403）、批量去重/非法/超限原子拒绝（FR-006/008–016）；
  - 保存后下一次 proofread/paragraph/record 假模型捕获 prompt 出现新词，合并顺序项目→全局→请求→环境、≤200（FR-017–022）；
  - DB 故障注入 fail-open；空 DB + 无词表时与既有行为一致；
  - 既有 025/030/031 语音校对/结构测试无回归；无 STT/Python 改动。

### 2.3 `packages/app`（前端 API/弹窗/设置页）

```bash
cd packages/app
timeout 300 bun test --conditions=solid --preload ./happydom.ts src/voice/glossary-api.test.ts
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-glossary-dialog.test.tsx
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel.test.tsx
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/components/settings-v2/glossary.test.tsx
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx src/center/views/richtext/voice031-panel.test.tsx
timeout 300 bun run typecheck
```

- 断言：入口按钮/弹窗槽位/只读权限/批量粘贴/保存失败保留输入/无 projectId 提示/设置页签仅管理员可见/不写 localStorage/IndexedDB（FR-008–016；复用 `voice-panel` 既有样式/语义槽断言）。

### 2.4 既有 STT/Python 回归（本 MVP 不新增 STT 功能）

```bash
cd deploy/voice/stt/2pass
PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 120 python -m pytest tests -q
cd ../../.. && timeout 120 bun deploy/voice/assert-assets.ts
```

- 本机实测基线：`65 passed` / `164 项静态断言全部通过`（与本 MVP 无 STT 改动一致；数字随既有基线变化，按实际基线记录，不伪造成新增覆盖）。

## 3. 真栈/人工验收（在本地真栈或目标机执行，单列记录）

### 3.1 迁移与管理员全局表

1. 使用真栈/测试库运行 auth 迁移（`0054_voice_glossary`）；确认 `auth.voice_glossary` 存在且为空表，无预置文章词条。
2. 登录管理员账号：
   - 打开现有设置对话框 → 应看到“专有名词表”页签；非管理员不显示该页签；
   - 批量粘贴全局词（例如 3 条）保存；重开可见，条数/上限正确；
   - 直接以非管理员调 `PUT /openhive/voice/glossary/global` 必须 403（不可只靠隐藏页签验证）。
3. 对普通项目用户调 `PUT /openhive/voice/glossary/global` 必须 403；`GET /openhive/voice/glossary/global` 登录可读。

### 3.2 项目/案件词表与权限

1. 项目属主在 `.md`/`.txt` 文档编辑态打开语音面板 → 点击“专有名词”打开弹窗：
   - 看到项目词表编辑区、全局词只读列表、项目/全局/生效计数；
   - 批量粘贴多词（换行/逗号/顿号、含重复/首尾空白）保存 → 重新打开可见、去重成功、下次校对立即使用、无需重启内核/STT；
   - 输入非法词（单字/31 字/含空格）或 >200 条保存 → 明确错误、原词表不变、无部分写入。
2. 普通成员打开同一弹窗 → 只读、保存禁用；直接调 `PUT /openhive/voice/glossary/project` 必须 403。
3. 非项目成员 GET/PUT 项目词表 → 403 且不泄露词条；两个项目的词表互不影响。
4. 平台系统管理员非该项目 owner：可读写全局，但 PUT 该项目词表必须 403（澄清：仅项目属主）。

### 3.3 校对/段落/整理自动生效（真栈与真实模型另记）

1. 配好项目 + 全局词表（含验证文章专名）后，在同一篇 `.md` 单人口述录音：
   - 校对/段落结果使用词表专名、无 `〔?原词〕` 过度标注；具体文本质量以人工记录为准；
   - 修改词表（新增/删除）后下一次录音/校对立即变化，期间不重启内核或 STT。
2. 清空项目/全局词表 → 行为回到无词表基线；旧 `OPENHIVE_VOICE_GLOSSARY` / 请求 `glossary` 仍兼容但不会在管理界面显示为数据库词条（FR-021）。

### 3.4 清理与交付检查（必须做）

确认以下临时验证痕迹已移除/切回正式配置（本 MVP 不依赖它们）：

- 移除 `packages/opencode/.env.local` 中临时写入的 `OPENHIVE_VOICE_GLOSSARY` 词表行（保留其它本地配置；该文件被 git ignore）；
- 删除临时 STT 验证配置 `%TEMP%/2pass-verify.yaml`（以及临时启动命令引用；8002 若仍在使用它，切回仓库正式 `deploy/voice/stt/2pass/configs/2pass.yaml` 并重启确认 `hotword_count=0`）；
- 检查 `deploy/voice/stt/2pass/configs/2pass.yaml` 的 `hotwords: []` 默认保持为空，仓库中不包含“循证行动/无淡季/帕克兰/弗雷德·塞里斯/梅赫兰·阿萨迪”等验证文章词条；
- 确认未在 `packages/opencode/.env`/`.env.example` 写入文章词条；未新增 STT/WS 配置消息代码；
- 不改动/不删除 `D:\openhive-stack-state` 持久状态根。

## 4. 缺口/未跑登记模板（交付时填写实际结果）

| 项 | 本机状态 | 备注 |
|---|---|---|
| 全部自动化单测/路由/组件测试 | 实跑后填写 | 命令与输出为准 |
| `migrate.real-pg.test.ts` 真 PG | 默认 skip；目标机执行 | 记录结果 |
| 真栈真实浏览器验收（权限/弹窗/保存即生效/清理） | 人工执行记录 | 含截图/步骤摘要 |
| 真实模型/真实文章语音质量 | 人工执行记录 | 不以单测冒充 |
| 多 STT 节点/nginx/按会话热词 | Phase 2 / 不适用本 MVP | 不在本 feature 验收范围 |
