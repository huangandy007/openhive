# 契约 · 前端三处接缝（首页 / 相对链接 / 案件动作）

**对应需求**: FR-001～FR-013（US1/US2/US3）
**⚠️ 已过时（2026-11-30）**: 第 3 节「案件动作」的落点已由用户裁定**迁到右栏输入框上方**
（`SessionPanel` 的 `快捷动作`），`caseAction` / `case-session` 已删除；现行口径见
`../运行报告.md` §10。本文件其余两节（首页 / 相对链接）仍然有效。
**落点**: `packages/app/src/{workspace,project,center,pages}` 的既有文件（新文件仅 `workspace/case-overview.tsx`、`project/case-actions.ts`、`center/open-relative.ts` 及各自用例）
**纪律**: 只做「加可选 prop / 加一个渲染分支 / 多传一行」，不改 `CenterContent` 三档判据，不改 `center-split.tsx`。

---

## 1. 依赖方向（谁能读 context）

```text
layout-new.tsx          ← 能读 useLocation / useServer / useTabs / currentProject / projectList
  └─ WorkspaceEntry     ← 裸挂测试：只认 props 值，不读上述 context
       ├─ 左栏动作条（case-actions 的话术常量 + 注入回调）
       └─ children 槽：CaseOverview（案件项目 + 首页）
```

- 新增 prop 一律**可选**：不传 ⇒ 与今天行为逐字节相同（既有 `workspace-entry.test.tsx` 全部原样通过）。
- 每一条从 context 取值的逻辑都落在 `layout-new.tsx` 的注入处；`WorkspaceEntry` 与 `CaseOverview` 里出现 `useServer()` / `useTabs()` 即为违约。

---

## 2. `WorkspaceEntry` 新增 props

```ts
/** 当前路由是不是首页（`/`）；省略 = 不是。用来决定 children 槽画首页还是上游路由页。 */
首页可见?: () => boolean
/**
 * 案件动作：把一句预设话术交给「开一张已绑定当前项目的新会话」。
 * 省略 = 动作条不画（裸挂测试与无注入场景）。
 */
caseAction?: (话术: string) => void
```

渲染规则（唯一判据 `是案件项目(清单)`）：

| `首页可见?.()` | 清单 | children 槽内容 |
|---|---|---|
| false / 省略 | — | `props.children`（原样） |
| true | `undefined` | `props.children`；并触发一次 `请求文件清单()` |
| true | 不含 `案件信息.md` | `props.children` |
| true | 含 `案件信息.md` | `<CaseOverview projectId 索引存在 load={props.loadFile} onOpen={...} />` |

- `projectId` 从既有 `currentProject()` 取值（`WorkspaceEntry` 已依赖它）；无项目 ⇒ 不替换。
- `索引存在 = projectFiles()!.includes("01-展示区/案件索引.md")`。
- `onOpen` 实现：`const 路径 = resolveOpen("", 相对目标, projectFiles() ?? [])`，非空则 `center.open({ module: center.module() ?? "project", title: 末段(路径), path: 路径 })`。`CaseOverview` 拿到的 `href` 来自渲染器（渲染器已把 href 解成项目相对路径，见 §3.2），**已经是项目根相对**；若以 `索引路径`（`01-展示区/案件索引.md`）为基准再解一次，会被二次解析成 `01-展示区/材料/…`，清单闸恒拒、合法链接全打不开。故基准取**项目根** `""`（这一步才是恒等映射）——**保留这一次调用**是为了让「渲染器回调」与「点击处理」共用同一判据，而不是两处各自信任；**清单闸仍在这一层**（不存在 / 目录不跳）。

动作条：

```tsx
<Show when={props.caseAction && 是案件项目(projectFiles())}>
  <div data-component="case-actions"> … 三个按钮 … </div>
</Show>
```

- 位置：`project-sidebar` 内、`ProjectAnchor` 行之后；位于文件树滚动区之外（打开文件后仍可见）。
- `data-action="收口" | "归档" | "刷新索引"` 作为测试与真栈验收的定位锚点。
- 点击只调 `props.caseAction?.(话术)`；本组件不发请求、不写 store。

---

## 3. 相对链接

### 3.1 纯函数 `center/open-relative.ts`

```ts
export function resolveOpen(
  当前文件: string,              // 项目相对，如 "01-展示区/案件索引.md"
  href: string,                  // 渲染器给的相对 href
  清单: readonly string[],       // projectFiles()；目录不在其中
): string | undefined
```

```ts
const 路径 = 引用路径(当前文件, href)          // 既有：拒协议/锚点/越界/编码
if (路径 === undefined) return undefined
if (!清单.includes(路径)) return undefined     // 不存在 或 目录
return 路径
```

- **不**在客户端做 realpath：远端沙箱的链接解析只有服务端能做（research R3）；服务端读口失败 ⇒ 视图降级。
- 大小写/分隔符：`引用路径` 已把 `\` 归一成 `/`；清单同口径。win32 盘上大小写差异导致的「清单里没有」按「不存在」处理（不跳），由服务端读口兜底——这是可接受的 fail-closed。

### 3.2 `造Markdown渲染器` 选项扩展

```ts
造Markdown渲染器({ path?, load?, onOpenRelative?: (路径: string) => void })
```

点击处理改为：

```text
锚点 / 无 href          → 交浏览器
协议 URL                → window.open（现状）
onOpenRelative 已给      → preventDefault；引用路径解出 ⇒ onOpenRelative(解出的路径)；解不出 ⇒ 同「其他」分支 warn
其他                    → preventDefault + console.warn（现状）
```

- `path` 缺省时（纯渲染入口 `renderMarkdown`）没有基准，**不调** `onOpenRelative`，保持 warn。
- 既有用例「相对链接只 warn 不开」不传回调 ⇒ 行为不变。

### 3.3 `ViewProps` 与中栏接线

```ts
// center/view-registry.ts
export interface ViewProps {
  path: string
  load?: LoadFileContent
  save?: SaveFileContent
  /** 文件视图里的相对链接：通过判据后由中栏打开。省略 = 保持只 warn。 */
  onOpenRelative?: (路径: string) => void
}
```

- `center-content.tsx` 的文件视图分支：

  ```tsx
  <Dynamic component={current.Component} path={current.path} load={props.load} save={props.save}
           onOpenRelative={(路径) => center.open({ module: center.module() ?? "project", title: 末段(路径), path: 路径 })} />
  ```

  （`末段` 已在 `center-content.tsx` 内，不新写一个。）
- `RichtextView` 把 `props.onOpenRelative` 透传给 `造Markdown渲染器`（`渲染器` memo 依赖它）。

---

## 4. `CaseOverview`（`workspace/case-overview.tsx`）

```ts
export interface CaseOverviewProps {
  projectId: string
  索引存在: boolean
  load?: LoadFileContent
  onOpen?: (项目内路径: string) => void
}
```

### 4.1 常量

```ts
const 索引路径 = "01-展示区/案件索引.md"
const 占位标记 = /数据基准\s+—/
```

### 4.2 读取与状态

```text
createEffect(projectId, 可见轮次):
  if (!索引存在) { set状态("不存在"); return }
  if (!load)    { set状态("读取失败")；说明="没有取数出口"; return }
  set状态("待载入")
  const 这次 = ++token
  load(索引路径).then(内容 => { if (这次 !== token) return; … })
      内容 undefined           → 读取失败（含路径）
      内容.type !== "text"     → 读取失败（「索引不是文本文件」）
      占位标记.test(内容.content) → 不存在
      否则                     → 就绪，保存正文
```

- 「首页重新可见」的轮次由 `WorkspaceEntry` 传一个递增信号（或 `索引存在`/`projectId` 变化即重读）；**不比对 mtime**（Assumptions：不做新鲜度判定）。
- 令牌丢弃迟到回包（`#008-03`）。

### 4.3 渲染

就绪时：

```tsx
<div data-component="case-overview" data-state={状态()} class="w-full min-h-0 overflow-auto p-4 select-text" ref={容器} />
```

用 `createEffect` 在正文/回调变化时：

```ts
const 清理 = await 造Markdown渲染器({ path: 索引路径, load, onOpenRelative: (路径) => {
  // 渲染器交来的已是项目根相对路径；以 "" 为基准才是恒等映射（以索引路径为基准会二次解析）。
  // 清单闸仍在这一层：不存在 / 目录不跳。
  const 目标 = resolveOpen("", 路径, projectFiles() ?? [])
  if (目标) props.onOpen?.(目标)
} })(new TextEncoder().encode(正文()), 容器)
onCleanup(清理)
```

- 渲染失败（marked 抛错）⇒ 状态置「读取失败」并显示可读一句话（独立成句，不复用「索引读取失败：<路径>」前缀）；不留半个 DOM（先 `replaceChildren`）。
- 非就绪态渲染一句提示 + 路径，不挂渲染器。
- 全程零写请求。

### 4.4 样式

复用 `data-format="markdown"` 由渲染器写入容器（与文件预览同一套 `.md` 样式）；不新增 hex、字号、间距 token（§8 设计系统）。外壳留白与 `BinaryView` 同值（`p-4`）。

---

## 5. `layout-new.tsx` 注入

```ts
const 当前项目 = () => currentProject()
const 开案件会话 = (话术: string) => {
  const 目录 = projectList().find((项目) => 项目.id === 当前项目()?.id)?.directory
  if (!目录) return showToast("找不到这个项目的目录，请重新选择项目")
  void tabs.newDraft({ server: server.key, directory: 目录 }, 话术)   // 只预填，不发送
}

<WorkspaceEntry … 首页可见={() => location.pathname === "/"} caseAction={开案件会话} />
```

- `server` / `tabs` / `showToast` 都取 `layout-new` 既有的上下文变量（不得新增 provider）。
- 目录缺失 ⇒ 一句 toast（FR-037：被拒绝/不可用要有可读原因，不静默）。
- **不**使用 `/new-session?prompt=`：`DraftRoute` 无 `?draftId=` 时重定向回 `/`（research R2 证据）。

---

## 6. 测试矩阵（`packages/app`）

运行（`packages/app` 内，全部带 `timeout 300`）：

```bash
timeout 300 bun run test:components   # .tsx（happydom + solid-jsx）
timeout 300 bun run test:unit         # .ts（open-relative）
timeout 300 bun run typecheck
```

| # | 用例文件 | 钉住 |
|---|---|---|
| F1 | `workspace/case-overview.test.tsx` | 四态文案互斥；失败态含 `01-展示区/案件索引.md`；占位正文按「不存在」；就绪态渲染出表头 `案件索引`；假 `load` 计数 = 1（只读、单次取数） |
| F2 | `workspace/case-overview.test.tsx` | 点索引里 `../材料/00-材料登记表.md` ⇒ `onOpen` 收到 `材料/00-材料登记表.md`；越界 `../../x` 与清单外路径 ⇒ 不调 `onOpen` |
| F3 | `workspace/workspace-entry.test.tsx` | 首页可见 + 清单含 `案件信息.md` ⇒ children 槽是 CaseOverview；普通项目 ⇒ `props.children` 原样；清单 `undefined` ⇒ 原样且 `请求文件清单` 被调 1 次；`首页可见` 省略 ⇒ 原样 |
| F4 | `workspace/workspace-entry.test.tsx` | 案件项目 + `caseAction` ⇒ 三个按钮存在（`data-action`），点击各调一次、参数是常量话术；普通项目 ⇒ 不存在；`caseAction` 省略 ⇒ 不存在 |
| F5 | `center/open-relative.test.ts` | 正常 / 越界 / 清单外 / 目录（不在清单）/ `#锚点` / 绝对 URL 六档 |
| F6 | `center/views/richtext-view.test.tsx` | 传 `onOpenRelative` ⇒ 点击相对链接调回调且不跳；不传 ⇒ 仍 `console.warn`（既有用例） |
| F7 | `project/case-actions.test.ts` | 三句话术常量逐字（`收口` / `归档 材料/00-待归档/` / `刷新索引`）；**不**调 `newDraft`（纯常量模块） |
| F8 | `pages/layout-new` 相关既有/新增组件用例（如可行） | 注入可被调用；目录缺失 ⇒ toast。**若 `layout-new` 无现成组件测试夹具，此条降为真栈人工检查并写入缺口表** |

- 组件测试沿用既有纪律：`expect(元素 === null).toBe(true)`（`#013-12`）；不靠默认值满足断言（`#005-47`）；mount 泄漏（`#005-03`）。
- 每处新增行为至少一次变异：把「判据」拆掉（如 `是案件项目` 恒 false、`resolveOpen` 去掉清单检查）⇒ 对应用例必须红。
