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

## 7. 2026-12-30 变更：技能按宽度横排，放不下的进「更多」弹出列表

用户实报：输入框上方横排技能在数量多时出现横向滚动条，10/20 个技能难以查找；要求把该区域右端「常用」按钮改为「更多」，点击向上弹出可纵向滚动的列表，每行一个 skill，悬停时左侧用深灰底浅色字显示简要说明，点击插入 `请使用“{技能名}”技能帮我：`，并取消横向滚动条、随右栏宽度自适应。用户补充澄清：**「更多」左侧可以安放 skill，只是放不下了才收进「更多」按钮呼出的列表**。

- 布局：`session-tools` 移除 `overflow-x-auto`（改 `flex-wrap`）与旧的 `session-tools-more` 滚动簇；新增 `[data-slot="session-tools-skill-inline"]` 横排前缀技能（`[data-slot="skill-quick-button"][data-skill]`）。
- 宽度自适应：`ResizeObserver` 量 `session-tools-skills` 容器宽，隐藏测量行量真实按钮宽；纯函数 `切分溢出技能`（`skill-buttons.ts`）按预算切分可见前缀 / `收进` 后缀。未量到宽（0/非有限）先全显示，不凭空藏技能。
- 触发入口：`[data-slot="skills-more"]`（文案「更多」/ `More`）；只在有技能溢出或 ≥1 轮有常用卡片时出现，位于横排技能右侧。
- 弹出层：`MenuV2` `placement="top-end"`；列表只列 `收进` 的技能（不重复列出已横排的）＋ 常用卡片（`common-menu-item`）；`[data-slot="skill-more-list"]` 纵向滚动（`max-h-[280px] overflow-y-auto`），每行 `[data-slot="skill-more-item"][data-skill]` 一个 skill。
- 悬停/聚焦：左侧 `[data-slot="skill-more-description"]` 显示名称与 `description`（缺省「暂无简要说明」）；背景 `bg-v2-background-bg-contrast`、文字 `text-v2-text-text-contrast`（与模式选中态一致，非纯黑）。
- 点击：复用 `发送到会话(技能句子(name))`，不发送、计一次使用；失败沿用 `发送失败提示`。常用卡片 0 轮仍平铺卡片行，≥1 轮收进同一「更多」菜单的「常用」分组，选中仍走 `选中常用卡` / `input.changed`。
- 模式选择按钮（`voice-panel.tsx`）同步改为 `rounded-lg` 圆角矩形。

### 7.1 TDD / 验证

- **RED**：新增/改写 `session-panel.test.tsx` 后，旧实现无 `[data-slot="skills-more"]`/描述区/内联前缀切分，工具行仍有 `overflow-x-auto`，用例失败；`voice031-panel.test.tsx` 圆角断言失败（旧 `rounded`）。
- **GREEN**：
  - `skill-buttons.test.ts` 新增纯函数切分用例；`session-panel.test.tsx` 全量 `175 pass`（含宽/窄横排切分、放不下进更多、20 个技能纵向列表、悬停说明、0 轮入口、无技能隐藏、常用卡片保留）。
  - `skill-buttons.test.ts` + `session-panel.test.tsx` + `voice031-panel.test.tsx`：`218 pass / 0 fail / 1507 expect()`。
  - `voice-geometry.spec.ts` 真 Chromium：`3 passed`（用例 C 验证 360px 宽时 4 个技能全部横排、180px 窄时仅留 1 个横排且其余 3 个进「更多」；向上弹出、悬停左侧深灰底浅色说明、无横向滚动条、点击插入整句）。
  - `voice031-three-modes.spec.ts` 模式选中态/入口真 Chromium：`2 passed`（含圆角 `borderRadius >= 6px`）。
  - `packages/app` `bun run typecheck` 通过；改动文件 oxlint `0 errors`（仅既有 warning）。
- **MUTATION**（均已还原）：
  - 模式按钮 `rounded-lg` 改回 `rounded` → 圆角单测 `1 failed`；
  - 描述区深灰底/浅色前景改回普通底色/正文色 → 悬停说明单测 `1 failed`；
  - `placement="top-end"` 改为 `"bottom-end"` → 真浏览器用例 C `1 failed`（菜单底边 `714` 未 <= 触发钮上沿 `613`）；
  - 让 `切分溢出技能` 恒返回全部可见 → 溢出切分单测/组件用例 `3 failed`；
  - 去掉 `ResizeObserver.observe(技能栏元素)` → 真浏览器用例 C 窄宽断言 `Expected: 1, Received: 4` `1 failed`（宽度变化不再重算）。
