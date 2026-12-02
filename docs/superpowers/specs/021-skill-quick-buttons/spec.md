# 021 · 右栏技能快捷按钮（spec / plan）

- 日期：2026-12-02
- 分支：`worktree-021-skill-quick-buttons`（基线 `multi-tenant` @ `063272f069`）
- 需求来源：用户 2026-12-01 口述 + 2026-12-02「开工」确认

## 1. 要解决的问题

右栏 AI 输入框上方已有「收口 / 归档 / 刷新索引」三颗案件快捷按钮，但**已启用的 skill 没有入口**：
民警要么去左栏能力 Tab 里拖拽，要么手打「请使用“X”技能帮我：」。要求给每个**已启用**的技能
在同一行补一颗同名按钮，点一下就在光标处插入同一句指令；停用即消失；常用的自动前移。

## 2. 交互规则（定稿）

### 2.1 哪些技能有按钮

- 数据源：右栏拿到 `enablement.skills()`——服务端对账后在**项目目录内**读到的内核技能清单
  （手动启用 + 自动送达 + 项目自带），因此天然等于「本项目已启用」。
- 「专案内勤」：同一条数据源，启用即显示、停用即消失。
- 其余技能：只要在当前项目启用就显示；换项目按新项目的启用集重画。
- 只读 `skills()`；`skills() === undefined`（这次没读到内核）时不画技能按钮，不拿旧项目/旧值补。

### 2.2 顺序

从左到右：

1. **固定组**（永不参与频次排序，且不横向滚动）：
   - 案件项目：「收口 → 归档 → 刷新索引」（现有 `案件动作列表`，仅案件项目）；
   - 「专案内勤」（已启用时）；
   - 非案件项目：固定组只有「专案内勤」；没有案件动作时保留原有「▸ 更多 skill」入口。
2. **其余技能**（横向滚动）：按当前用户的使用统计排序——
   `useCount` 降序 → `lastUsedAt` 降序 → 名称升序（码元 / UTF-16 比较，稳定可测）。
   固定组**不得被频次越过**；其余技能也不能排到固定组左边。

### 2.3 点击

- 复用唯一插入路径 `发送到会话(技能句子(name))`（`追加` 方式）：插在**当前光标处**，
  不发送、不替换已有正文，并把焦点交回输入框。
- 插入成功后记一次使用（见 §3）；插入失败按现有 `发送失败提示` toast，不计使用。
- 悬停提示（`TooltipV2`）显示**将插入的整句**：`请使用“{名称}”技能帮我：`。

### 2.4 拖拽

- 现有「能力面板拖技能到输入框」保留，仍按松手点插入。
- 拖拽插入成功同样记一次使用（与点击同一计数）。

### 2.5 布局

- 整行仍是 `session-tools` 横带（上下 muted 线、`px-3 py-1 text-[12px]`）。
- 结构改为：左簇 `shrink-0`（案件动作 / 抽屉入口 + 专案内勤）＋ 右簇
  `min-w-0 flex-1 overflow-x-auto`（其余技能）。按钮 `shrink-0`，不换行。
- 按钮过多时只有右簇滚动，固定组始终可见。
- 外层 `session-tools` 保留 `overflow-x-auto` 只作兜底：右簇 `flex-1 min-w-0` 会先吸收
  余量，正常永远不触发外层滚动；只有固定组自身宽过整带（极端窄窗）时它才滚。

## 3. 数据契约

### 3.1 为什么不用 `auth.asset_usage`

`asset_usage.asset_id` 外键指向 `auth.asset`；项目自带 / 手写技能没有资产行，记不进去。
本功能按**技能名**计数，独立成表，覆盖所有已启用技能。

### 3.2 新表（迁移 `0051_skill_quick_use`）

```sql
CREATE TABLE auth.skill_quick_use (
  user_id      text    NOT NULL REFERENCES auth.user(id) ON DELETE CASCADE,
  skill_name   text    NOT NULL,
  use_count    integer NOT NULL DEFAULT 0,
  last_used_at integer NOT NULL,
  PRIMARY KEY (user_id, skill_name)
);
```

- 每用户每技能名一行；跨设备/跨项目全局（技能名即身份）。
- 停用技能**不清零**：再次启用沿用旧频次。
- 用户注销级联删除。
- 整轮迁移一个事务，禁止 `CREATE INDEX CONCURRENTLY`；`--> statement-breakpoint` 单独成行；
  提供 `.down.sql`（`DROP TABLE auth.skill_quick_use`）。

### 3.3 服务层 `packages/auth/src/skill-use.ts`

- `recordSkillUse(db, { userId, skillName, now? })`：upsert，`use_count = use_count + 1`，
  `last_used_at = now`（Unix 秒）。
- `readSkillUse(db, userId)`：`Record<skillName, { useCount, lastUsedAt }>`，按用户读全量。
- 只做存取，不判授权（与 `preference.ts` 同一条分层）。

### 3.4 HTTP 出口

**`POST /openhive/project/assets/skill-use`**（与启用状态同一前缀，复用成员校验）

请求：`{ projectId: string, skillName: string }`

- 无身份 → 401；体不是对象 / `projectId` 非法 / `skillName` 空或超 200 字 → 400；
- 不是项目成员 → 403；
- 成功 → `200 { recorded: true }`，写一行 `auth.skill_quick_use`。
- 不写审计：这是界面偏好，不是治理动作。

**`GET /openhive/project/assets?projectId=…` 回包新增字段**（与 `enabled`/`skills` 同形）：

```jsonc
"usage": { "技能名": { "useCount": 3, "lastUsedAt": 1764660000 } }
```

- 由 `对账并读()` 一并返回，所以 enable/disable/auto-delivery 的回包也带它。
- 客户端严格执行：键存在就必须是「非负整数 + 非负整数」；形状不对整份判错（`#002-02`）。
- 键缺席 = 这次没读到（老服务端，或频次表读失败——读失败**不连坐**整份启用状态，
  `GET` 仍 200）→ 前端**保留已知统计**（从未有过则按「无统计」排序），不伪造计数。
- 服务端读频次失败时键**缺席**、不回 `{}`：空统计与「不知道」不能混为一谈（`#002-02`）。

## 4. 前端改动

| 文件 | 改动 |
|---|---|
| `app/src/ai-assets/enable-api.ts` | `usage` 类型 + 严格解析；`recordUse()` 客户端方法 |
| `app/src/ai-assets/enable-state.ts` | `usage()` 访问器；`recordSkillUse(name)` 乐观 +1 后发请求 |
| `app/src/ai-session/skill-buttons.ts`（新） | 纯函数：去重、切固定组、频次排序 |
| `app/src/ai-session/session-panel.tsx` | 新 props：`固定技能` / `其他技能` / `on技能使用`；两簇布局；点击 / 拖拽计数 |
| `app/src/ai-session/ai-session-slot.tsx` | 接收 `enablement`，由 `skills()` 派生两簇并接线 |
| `app/src/pages/layout-new.tsx` | `<AiSessionSlot enablement={启用状态} />` |

## 5. 不做什么

- 不做按钮自定义排序 / 收藏置顶 / 手动隐藏（未要求）。
- 不改主会话区（中栏）的 AI 输入框。
- 不给「收口 / 归档 / 刷新索引」计频次、不参与排序（固定组）。
- 不把技能名当授权判据；按钮不新增任何权限。

## 6. 完成判据

1. `packages/auth`：迁移 + 服务层用例绿（真实 PGlite 迁移后读写）。
2. `packages/opencode`：路由用例绿（401 / 400 / 403 / 200 + `GET` 回包带 `usage`）。
3. `packages/app`：纯函数排序用例、`enable-api` 解析/请求用例、`enable-state` 乐观计数用例、
   `session-panel` 两簇渲染 + 点击插入 + 拖拽计数用例全绿；既有快捷动作用例不回归。
4. 三个包各自 `typecheck` + `test` + 仓库根 `oxlint`（受影响文件）通过。
5. 真栈手工验收（若本机栈可用）：启用/停用、点击插入、频次前移、横向滚动。
