import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createMemo, onCleanup, Show, type JSX } from "solid-js"
import type { ProjectEnablement } from "@/ai-assets/enable-state"
import { useAuthSession } from "@/auth/session-context"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { LocalProvider, useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { useServer } from "@/context/server"
import { SDKProvider } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync, type ServerSync } from "@/context/server-sync"
import { useSettings } from "@/context/settings"
import { useTabs } from "@/context/tabs"
import { CaseAlertEntryConnected } from "@/project/case-alert-entry-connected"
// 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-3 / C-INJ-7）个人记忆提醒横带与接口注入缝。
import { MemoryAlertBand } from "@/personal-memory/memory-alert-band"
import type { MemoryApi } from "@/personal-memory/memory-api"
// 【保留的定制 · 同步上游时不要丢】（028 T008 / US1）右栏「连接本机浏览器」接入引导卡与接口注入缝。
import { BrowserConnectionStatus } from "@/browser-automation/browser-connection-status"
import type { BrowserApi, BrowserPairingCode } from "@/browser-automation/browser-api"
import type { PreferencesApi } from "@/ai-assets/preferences-api"
import type { MemoryFormScopeOption } from "@/personal-memory/memory-form"
import { 案件动作列表 } from "@/project/case-actions"
import { projectFiles } from "@/project/project-files"
import { 是案件项目 } from "@/workspace/case-overview"
import { downloadSessionExport } from "@/utils/session-export"
import { showToast } from "@/utils/toast"
import { MANIFESTS } from "./capabilities"
import { 右栏上下文用量 } from "./context-usage"
import { 右栏模型控件 } from "./model-control"
import { projectCapabilities } from "./projection"
import { useProjectionModule } from "./projection-module"
import { 右栏打不开的说法 } from "./right-pane-failure"
import { createRightPaneSource, type RightPaneSource } from "./right-pane-source"
import { 右栏打不开 } from "./right-pane-unavailable"
import { 删除后去哪, 在途守卫, 导出会话, 建会话, 删会话, 重命名会话, 会话路径 } from "./session-actions"
import { SessionDocks } from "./session-docks"
import { 技能快捷二簇 } from "./skill-buttons"
import { SessionPanel } from "./session-panel"
import { isVoiceSupported } from "@/voice/support"
import { registerVoiceModelSource } from "@/voice/model-source"
import { submitRightPanePrompt } from "./submit-prompt"

/**
 * 右栏（AI 会话）的**生产组装**（T008 建、T010 接上提交）：把 context 接进
 * `createRightPaneSource` + `SessionPanel`。
 *
 * **分两层**：外面这一层只干一件事——**给右栏挂上它自己要用的两套 provider**
 * （`SDKProvider` ＋ `LocalProvider`，见下「右栏自挂两套 provider」）；里面 `右栏主体` 才是
 * 本体。分开的理由不是好看：`useLocal()` 只能在 **`LocalProvider` 之内**取，而本体的十来处
 * 回调、memo 全都要读它 ⇒ 本体必须整体挪进 provider 之内（同 `#005-27`：给组件加挂载前提时，
 * 「谁把它挂起来」要一起改）。
 *
 * ## 几份 context 各自解决什么
 *
 * - `useLocation()` → **当前会话 id**。右栏在 shell 层，拿不到 `:id` 路由参数（见 `route-session.ts`
 *   文件头）。
 * - `useServerSync()` → **会话数据**。`ServerSyncProvider` 由 `app.tsx` 的 `NewAppLayout`
 *   → `SelectedServerProviders` 提供，而 `NewLayout` 是它的后代 ⇒ 这一层**取得到**
 *   （⚠️ `SDKProvider` / `LocalProvider` **原本不在**这一层，见下面那一节）。
 * - `useServerSDK()` → **目录作用域的 `api`**（T010）。⚠️ 与上一条同理，`SDKProvider`
 *   在 shell 层取不到——但**它兜着的那两个工厂取得到**：`ensureDirSdkContext(目录)` 与
 *   `ensureDirSyncContext(目录)` 都是 `useServerSDK()` / `useServerSync()` 上的方法，而
 *   `DirectorySDK` / `DirectorySync` 这两个类型本来就是从它们反推出来的
 *   （`context/sdk.tsx` / `context/sync.tsx`）。⇒ 右栏**自己就能造出**目录作用域的 `api` / `sync`。
 * - `useCenterTabs()` → **当前模块**，用来算指令卡 / skill 的投影（`projectCapabilities`）。
 *   它由 `WorkspaceEntry` 自己建 ⇒ 本组件必须**创建在那个 provider 之内**（`right` 这个 prop
 *   收的是**访问器**而不是现成的元素，要的就是这条，见 `workspace-entry.tsx` 上那段注释）。
 * - `useLanguage()` / `showToast` → **提交失败时的回话**（T010）。`LanguageProvider` 在
 *   `app.tsx` 的很外层、`showToast` 是模块级函数 ⇒ 这一层都取得到。
 *
 * ## 右栏自挂两套 provider（2026-10-11 用户裁定「A. 右栏自挂 LocalProvider」）
 *
 * **为什么**：底栏那颗模型钮要的是**原生那颗**（搜索 / 分组 / 滚动 / 管理模型），而原生件不传
 * `model` 时效法 `useLocal().model`（`dialog-select-model.tsx:280`）⇒ 右栏必须自己有一套
 * `useLocal()`。这**不是**把上游的 provider 提上来（那要动 `app.tsx` / `layout-new.tsx`，是
 * 「改」不是「加」），而是**在右栏槽内部再挂一层**——上游 `LocalProvider` 本来就是可以多层挂的
 * 普通 context。
 *
 * ⚠️ **代价（据实记）**：中栏那一页在会话路由下**仍然挂着**（`center-content.tsx` 的
 * `pageVisible` 只是藏了它，没有卸载）⇒ 同一场会话可能同时存在**两份** `LocalProvider`
 * 实例。二者共用同一份 localStorage 账（`Persist.serverWorkspace(...)` 的 key 只由
 * server scope ＋ 目录 ＋ 会话 id 决定），但**各自的 signal 是独立的** ⇒ 在右栏选中的模型，
 * 藏起来的中栏那一份**要重新挂载才看得到**。今天中栏那一页在会话路由下**点不到**
 * （它被藏了），所以这一条**没有实测后果**，但它是真实存在的分叉，记在这里备查。
 *
 * ⚠️ **`useParams()` 这一条是本方案的前提，已核到库源码**：`useLocal()` 的 `id()` 取
 * `useParams().id`（`context/local.tsx:70`），决定「选中写进哪一场会话的账」。右栏虽然在 shell 层，
 * 但 `useParams()` 读的是**路由器全局**那份 params（`@solidjs/router` 0.15.4 的
 * `routing.js:130`：`export const useParams = () => useRouter().params`；同一个 `useRouter().location`
 * 右栏今天已经在用了）⇒ 拿得到。⚠️ 这与 `route-session.ts` 文件头那句「拿不到 `:id` 这个路由
 * 参数」**相反**——那句是对 `useParams()` 的误记（它真的拿不到的是**最近一层 `<Route>` 的**
 * 上下文，那是 `useRoute()`；`useParams()` 不走那里）。本文件**不改** `route-session.ts`：它按
 * URL 解析的做法仍然对、用例仍然绿，而它**不动**才是外科式的。（判据：真栈 T7——选中后重开页面
 * 还在，等于 `saved.session[<本场 id>]` 真的落了盘。）
 *
 * ## ⚠️ 两个 `ensureDir*Context` 只能在**有 owner 的计算里**取
 *
 * 它们都是 `createRefCountMap`（`utils/refcount.ts`），**释放动作写在 `onCleanup` 里**。
 * 在 `onSubmitPrompt` 那个事件处理器里现取，就是「加引用那一下没有 owner 兜住」
 * ——不报错、不变红，只是每次提交涨一份永不释放的目录上下文。所以下面那个 memo 是**必须**的，
 * 不是为了好看（`right-pane-source.ts` 文件头有同一件事的实测）。
 *
 * ## 这个文件为什么不带测试
 *
 * 它是**纯接线**（下面十几行没有分支、没有状态），而它依赖的 context 里，`useServerSync()`
 * 的 provider 要一个**活着的服务器连接**才建得起来 ⇒ 在 `bun test` 里挂不起来。按
 * `LEARNINGS #002-02`：**「测不了」要如实写成「缺口」，不能写成「覆盖」**——已记进
 * `docs/superpowers/specs/006-ai-session/state.md` 的缺口表。
 * 它里面**真正会出错**的四件事都单独抽出来测了：
 * ① 「路由 → id → 目录 → 数据」那条异步链（含竞态）＝ `right-pane-source.test.tsx`；
 * ② 投影本身 ＝ `projection.test.ts`；③ **提交那一句话** ＝ `submit-prompt.test.ts`；
 * ④ **会话动作里有判断的那一半** ＝ `session-actions.test.ts`（T015：目录参数怎么传、
 *    删完去哪一场、切会话的 URL 怎么拼；T016：导出取的是哪一场、拼成什么、文件名叫什么）。
 *    本文件只负责**把它们接对**。
 *
 * ⚠️ 但**不是本文件里的一切都被测到了**（「四件事都测了」读起来仍像全覆盖）：
 * 下面这几条**只在代码上核过、没有断言守着**（`#002-02` 的口径：这就是缺口）——
 * ① `提交态` 是 `createMemo`（引用随 memo 重算释放，上面那段 refcount 讲的就是它）；
 * ② 「**点击那一刻才读**」：`态()` 是 `<Show>` 的子访问器**参数**（⚠️ 原注释把它写成了
 *    memo，名字安错了——第二轮审查核出），真正读它的时刻是回调体内（`const 现在 = 态()`），
 *    也就是点下去那一刻；
 * ③ `Show` 非 keyed —— ⚠️ 它的作用**不是**「同会话内消息增长不重挂」（原注释因果挂错了）：
 *    消息增长压根不会让 `提交态` 重算（依赖是 `源.ready()`，只读 `sessionID` / `directory` /
 *    `data`，而 `data` 按目录缓存、引用稳）。非 keyed 真正防的是「条件**仍是真值**、
 *    但**引用变了**」——例如切目录时 `ready` 返回一个新对象。
 * ④ **T015 的三根线**：`onSelectSession` / `onNewSession` / `onDeleteSession` 各自那一句
 *    `navigate(...)`（含「一场都不剩 ⇒ `/new-session`」那条分支）没有断言守着——它要一个
 *    活的路由器与活服务器才跑得起来。**有判断的那一半**（拼哪个 URL、删完去哪一场）已经抽到
 *    `session-actions.ts` 并单测覆盖，所以这里剩下的**只是「调它、把结果交给 navigate」**。
 * ⑤ **`建在途` / `删在途` 这两份守卫的接线**（Step 5 的 R-01）——同上：`在途守卫` 本身有
 *    四条单测，而「有没有把它套在那两根线上」只有人读代码看得见。
 * ⑥ **T016 导出那一句落盘**（`.then((导出物) => downloadSessionExport(...))`）——同上：
 *    `导出会话` 有四条单测、上游 `downloadSessionExport` 有上游的单测，而「有没有把**这一份**
 *    交给它」只有人读代码看得见（同文件 `session-panel.test.tsx` 钉的是「点导出交出哪一场」，
 *    钉不到这一句）。⚠️ 它旁边那句 `.catch(报错)` 同理——报不报得出来，要靠人在浏览器里拉一次
 *    网络失败才看得见。
 * ⑦ **待答闸门的接线**（`dock={…}` 那一段，本次新增）——`SessionDocks` 自己有 8 条单测
 *    （`session-docks.test.tsx`：筛法 / 挑哪一场 / 回话三字段 / 在途），而「这三样东西有没有
 *    真的喂给它」只有人读代码看得见：`permission={态().data.permission}` 那张表要是喂错、
 *    `autoResponds` 忘了传目录、或 `reply` 接成了 `api.session` 而不是 `api.permission`
 *    （**两个不同命名空间**，接错了是 `undefined.reply` 那种运行时报错，也可能被 lazy Proxy
 *    安静吞掉——见 `LEARNINGS #006-01`），界面上都只是「闸门不弹」或「点了没反应」。
 *    ⚠️ 这条**不能**用 E2E 兜底：要弹一条真闸门得让真模型跑一次真工具调用
 *    （`Permission.ask`），成本与不确定性都不合适。
 * ⑧ **重命名那一句**（2026-10-09 用户下达，下面 `onRenameSession`）——同上：`重命名会话` /
 *    `改名草稿` 各有单测（`session-actions.test.ts`），交互由 `会话重命名输入` 承担且单测覆盖
 *    （`session-rename.test.tsx`），而「点提交那一刻**这一场的 id** 与哪个新名字被交出去」
 *    只有人读代码看得见——`session-panel.test.tsx` 钉的是「面板交出了 `props.sessionID` ＋ 那个
 *    标题」，钉不到这一句把它接到了 `重命名会话` 上。
 * ⑨ **模型那一半**（2026-10-11 本轮）：「底栏那颗钮是**原生那颗**」这一条**在这个文件里**
 *    同样只有人读代码看得见（`模型控件={<右栏模型控件 />}`）。它**不是**没有判据——判据在真栈
 *    （`e2e/real-stack/right-pane-slash-and-model-real.spec.ts` 的 T3–T7：搜索框在不在、
 *    过滤得动、滚得动、管理模型点得开、选中当场变 ＋ 重开页面还在），以及
 *    `session-panel.test.tsx` 那条「喂进去的元素原样落在原生 `modelControl` 口上」。
 *    本文件这一段（**有没有把 element 接对**）仍属缺口。
 * ⑩ **本场模型的来源**（同上）：「`现在认的模型()` 取的是 `local.model.current()`」这件事，
 *    以及它**按路由参数 `id` 记账**（不是全局一份 draft）——只有真栈 T7 钉得动。
 * ⑪ **「这场会话打不开」那张卡片的接线**（2026-10-11 本轮新增，修的是用户报的「整页空白」）：
 *    「哪种失败 ⇒ 什么说法」在 `right-pane-failure.test.ts`、渲染在
 *    `right-pane-unavailable.test.tsx`，而**这一段**（`源.failure()` 有值时把它画出来、
 *    那颗钮接的是 `tabs.removeSessionTab`、没标签时不画钮）只有**假后端 spec** 钉得动：
 *    `e2e/regression/right-pane-unavailable.spec.ts` 让假后端对 `GET /session/:id` 回 403，
 *    真 `AiSessionSlot` ⇒ DOM 上必须读得到「项目已归档，请先找回」。本文件这一段仍属缺口。
 * ⑫ **021 技能快捷按钮的三根线**（`固定技能` / `其他技能` / `on技能使用`）：
 *    「两簇怎么切」抽到了 `skill-buttons.ts` 的 `技能快捷二簇` 并有单测（`undefined` 不画 /
 *    空清单 / 出现消失 / 排序），`SessionPanel` 那一端也有单测（点击、拖拽都交回 `on技能使用`）；
 *    剩下「这三根线有没有接到对的地方」只有人读代码看得见——同 ①–⑪ 的口径，仍属缺口。
 * 这几条错了都**不报错、不变红**，只有人读代码才看得见。
 */
/**
 * 右栏那个「源」的类型（`createRightPaneSource` 的实参类型）。
 *
 * ⚠️ `createRightPaneSource<T>` 是**泛型**的，而 `ReturnType<typeof createRightPaneSource>` 会把 `T`
 * 定成 `unknown`（实测：`tsgo` 当场红在「`unknown` 不能赋给 `SessionPanelData`」）——所以要**具名
 * 实例化**。`T` 就是 `ensureDirSyncContext(目录).data` 的类型，这里**从被调方反推**
 * （`#004-07`：按被调方的签名打勾），不自己复写一份 `data` 的形状。
 */
type 右栏源 = RightPaneSource<ReturnType<ServerSync["ensureDirSyncContext"]>["data"]>

/**
 * @param props.enablement 021：当前项目的技能启用状态（`layout-new.tsx` 建、这里只读）。
 * 省略 = 不画技能快捷按钮（组件测试裸挂时不受影响）。
 */
export function AiSessionSlot(
  props: {
    enablement?: ProjectEnablement
    /** 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4）个人记忆接口注入缝。 */
    memoryApi?: MemoryApi
    /** 【保留的定制 · 同步上游时不要丢】（028 T008 / US1）浏览器接入引导接口注入缝。 */
    browserApi?: BrowserApi
    /** 【保留的定制 · 同步上游时不要丢】（028 T008 / US1）「下载本机助手」落盘回调（默认同源下载）。 */
    onDownloadBrowserBridge?: (pairing: BrowserPairingCode) => void | Promise<void>
    /** 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-3）提醒入口 → 「我的记忆 · 待确认」。 */
    onOpenMemoryPending?: () => void
    /** 【保留的定制 · 同步上游时不要丢】（027 T010 / FR-041）生效提示「查看」→ 记忆条目。 */
    onOpenMemoryEntry?: (entryId: string) => void
    /** 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）会话内「改一改」作用域选项。 */
    memoryScopeOptions?: () => readonly MemoryFormScopeOption[]
    /** 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）账号偏好读/写接口（applyHint）。 */
    memoryPreferences?: Pick<PreferencesApi, "read" | "write">
  } = {},
): JSX.Element {
  const location = useLocation()
  const serverSync = useServerSync()
  const server = useServer()
  const tabs = useTabs()
  const language = useLanguage()

  const 源 = createRightPaneSource({
    pathname: () => location.pathname,
    // 目录**向会话要**，不是从 URL 解——新布局下 URL 里没有目录（`plan.md §②` 的更正）。
    directoryOf: (id) =>
      serverSync()
        .session.lineage.resolve(id)
        .then((血缘) => 血缘.session.directory),
    // `data` 就是 `DataProvider` 要的那一份（`session-panel.tsx` 的 `SessionPanelData` 同源）。
    // ⚠️ 这里必须在**有 owner 的计算里**被调用——`ensureDirSyncContext` 的释放走 `onCleanup`
    // ⇒ 由 `createRightPaneSource` 用 `createMemo` 兜住（那文件头写明了实测）。
    dataFor: (目录) => serverSync().ensureDirSyncContext(目录).data,
  })

  // 「这场会话问不出来」那张卡片要的那两句（判断在 `right-pane-failure.ts`，渲染在
  // `right-pane-unavailable.tsx`，这里只接线）：
  // ① 说法——`t` 包一层箭头，不把 `language.t` 直接当值传（它是个绑在 context 上的方法）；
  // ② 有没有标签可关——**没有就不画那颗钮**（点了没反应的钮是把「没路走」伪装成「可以试试」）。
  //    判据同 `sessionHasOpenTab`（`context/tabs.tsx:45`）：同一个键 + 同一个会话 id。
  const 有标签 = (sessionID: string) =>
    tabs.store.some((tab) => tab.type === "session" && tab.server === server.key && tab.sessionId === sessionID)

  // 三种「没有会话」的场合（首页 / 草稿页 / 路由里没有 id）这里什么都不渲染，`ThreePane`
  // 那边因此**整根右栏都不在**（它判的是 `props.right !== undefined`）。
  //
  // ⚠️ 第四种「有 id、但**取不到**」**不能**跟着一起静默（2026-10-11 用户报的那个缺陷）：
  // 中栏那一页在会话路由下被 `pageVisible` 藏掉（`center-content.tsx` 的 `display:none`，
  // 那是**故意的**——不藏就有两个输入框）⇒ 右栏再什么都不画，屏幕上就是**一个字都没有**，
  // 而服务端特意写好给人看的那句「项目已归档，请先找回」到不了屏幕。所以这一支要说一句话。
  // 它**排在前面**：失败与就绪互斥（失败 ⇒ 没有目录 ⇒ `ready` 为空），两条各画各的。
  return (
    <>
      <Show when={源.failure()}>
        {(失) => (
          <右栏打不开
            说法={右栏打不开的说法(失().error, 失().sessionID, (key) => language.t(key))}
            关闭标签={
              有标签(失().sessionID)
                ? () => tabs.removeSessionTab({ server: server.key, sessionId: 失().sessionID })
                : undefined
            }
          />
        )}
      </Show>
      <Show when={源.ready()?.directory}>
        {(目录) => (
          <SDKProvider directory={目录}>
            <LocalProvider>
              <右栏主体
                源={源}
                enablement={props.enablement}
                memoryApi={props.memoryApi}
                browserApi={props.browserApi}
                onDownloadBrowserBridge={props.onDownloadBrowserBridge}
                onOpenMemoryPending={props.onOpenMemoryPending}
                onOpenMemoryEntry={props.onOpenMemoryEntry}
                memoryScopeOptions={props.memoryScopeOptions}
                memoryPreferences={props.memoryPreferences}
              />
            </LocalProvider>
          </SDKProvider>
        )}
      </Show>
    </>
  )
}

/**
 * 右栏本体。**必须挂在 `SDKProvider` / `LocalProvider` 之内**（`useLocal()` 的前置条件），
 * 所以它不能跟 {@link AiSessionSlot} 合成一个组件——那一层 provider 正夹在两者之间。
 *
 * `源` 由外面建好传进来（它只依赖 `location` 与 `serverSync()`，两样在 provider 内外都取得到；
 * 建在外面是为了让 provider 那一层能用 `源.ready()?.directory` 当挂载判据）。
 */
function 右栏主体(props: {
  源: 右栏源
  enablement?: ProjectEnablement
  /** 【保留的定制 · 同步上游时不要丢】（027 T010）个人记忆接口注入缝。 */
  memoryApi?: MemoryApi
  /** 【保留的定制 · 同步上游时不要丢】（028 T008 / US1）浏览器接入引导接口注入缝。 */
  browserApi?: BrowserApi
  /** 【保留的定制 · 同步上游时不要丢】（028 T008 / US1）「下载本机助手」落盘回调。 */
  onDownloadBrowserBridge?: (pairing: BrowserPairingCode) => void | Promise<void>
  /** 【保留的定制 · 同步上游时不要丢】（027 T010）提醒入口 → 待确认区。 */
  onOpenMemoryPending?: () => void
  /** 【保留的定制 · 同步上游时不要丢】（027 T010）生效提示「查看」→ 记忆条目。 */
  onOpenMemoryEntry?: (entryId: string) => void
  /** 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）作用域选项访问器。 */
  memoryScopeOptions?: () => readonly MemoryFormScopeOption[]
  /** 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）账号偏好接口。 */
  memoryPreferences?: Pick<PreferencesApi, "read" | "write">
}): JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  const serverSync = useServerSync()
  const serverSDK = useServerSDK()
  const projectionModule = useProjectionModule()
  const language = useLanguage()
  // 待答闸门的「自动放行」筛法（`SessionDocks` 的 `autoResponds`）。`PermissionProvider` 挂在
  // `app.tsx` 里、**在所有栏之上** ⇒ 右栏这一层拿得到（与 `useServerSync()` 同一层）。
  const permission = usePermission()
  // `/` 面板里属于上游内建命令的那一半。`CommandProvider` 挂在 `app.tsx` 的 `SharedProviders`
  // （路由根），右栏在它下面 ⇒ 与 `usePermission()` 同一层拿得到。
  const command = useCommand()

  /**
   * 025 T007：语音开关的两条来源——服务端显式开放（`identity.features.voice === true`）
   * **且**本机浏览器三能力齐全（`isVoiceSupported`）。两个条件缺一不可，这里只算一次。
   *
   * ⚠️ 在**这一层**读 `useAuthSession()`：右栏主体在 `<AuthGate>` 子树内；`SessionPanel`
   * 在组件测试里裸挂、没有 `AuthSessionProvider`（`LEARNINGS #005-27`：加挂载前提要改「谁挂它」）。
   */
  const 会话 = useAuthSession()
  const 语音可用 = () => 会话?.identity?.features?.voice === true && isVoiceSupported()
  /**
   * `SessionPanel` 交上来的切换入口。先存进一个可变盒子，`onSelect` 每次**现读**——
   * 面板替换本地函数后，已登记的 `voice.toggle` 不必重新注册（`LEARNINGS #005-48`）。
   */
  const 语音开关: { 当前?: () => void } = {}
  // 只在真正可用时才把命令放进面板（不可用时是空表，不是一条按不动的死项）。
  command.register("voice", () =>
    语音可用()
      ? [
          {
            id: "voice.toggle",
            title: language.t("voice.button.label"),
            category: language.t("command.category.session"),
            onSelect: () => 语音开关.当前?.(),
          },
        ]
      : [],
  )
  // 底栏模型那一半。**它就是本轮改造的全部要点**：这一句在 `AiSessionSlot` 里取不到
  // （那一层没有 `LocalProvider`），所以本体才必须整个挪进来。
  const local = useLocal()
  // 思考过程的显示开关。**就是主会话区读的那一个**（`message-timeline.tsx:1188` 的
  // `settings.general.showReasoningSummaries()`）——右栏此前从未接过这根线，于是吃到了
  // `SessionTurn` 的缺省 `true`、把思考全文铺满屏（2026-10-11 用户报的那个缺陷）。
  // ⚠️ 只能在**这一层**读：`SessionPanel` 的测试 harness 没有 `SettingsProvider`，
  // 在那边取会让那整个测试文件的每一处挂载当场抛（见 `session-panel.tsx` 该 prop 的注释）。
  const 设置 = useSettings()

  const 源 = props.源

  /**
   * 回话那一手要用的两件东西（`sync` 供乐观插入、`api` 供 `session.prompt`），
   * 外加那场会话自己（`agent` / `model` 从它身上取，见 `submit-prompt.ts`）。
   *
   * ⚠️ `session` 在这里**取态**（memo 里），但真正读它的时刻是**点提交那一刻**——所以整份
   * 返回值存进 memo、回调里再从 memo 的返回值里读，而不是把 `session.get(id)` 的**结果**
   * 冻进 memo：会话的 `agent` / `model` 会随会话里第一条消息落库而出现，冻住了就用不上。
   */
  const 提交态 = createMemo(() => {
    const 三样 = 源.ready()
    if (!三样) return undefined
    // 目录作用域那一份**只取一次**，两个属性各要一个（`createDirSdkContext` 同时给 `api` 与 `client`）：
    // `api.session` 给会话动作（新建 / 删除），`client`（**legacy** 客户端）给导出
    // ——`fetchSessionExport` 要的就是后者，上游三处传的也是 `sdk().client`（见 `导出会话` 的注释）。
    const 出口 = serverSDK().ensureDirSdkContext(三样.directory)
    return {
      ...三样,
      sync: serverSync().ensureDirSyncContext(三样.directory),
      api: 出口.api.session,
      client: 出口.client,
      // 待答权限的回话出口（`SessionDocks` 的 `reply`）。**与 `api` 分开取**：`api` 那一份是
      // `出口.api.session`（会话动作），权限在**另一个命名空间**上——同 `导出会话` 那条注释里
      // 说的「右栏那个会话出口上没有 `messages`」，这里只是同一件事的另一个命名空间。
      permissionApi: 出口.api.permission,
    }
  })

  /**
   * 本栏现在认的模型（**对象**形态，给 `建会话` / `submitRightPanePrompt` 用）。
   *
   * ⚠️ 判断**只有一处**：上游 `local.model.current()`（`context/local.tsx:233`：
   * 本场选的 → 本场 agent 默认 → 配置的 / 最近用过的 / 默认）。本函数只把那个「项」拆成
   * 请求要的 `{providerID, modelID}` 两个字段——**不重算该显示哪个**（`#002-06`：同一个判断
   * 不要两处各写一份）。这也是「底栏那颗钮显示什么」的**同一个来源**（`model-control.tsx`），
   * 所以「钮上写的」与「发出去的」恒一致。
   *
   * ⚠️ 认不出时是 `undefined`，那时 `submitRightPanePrompt` 一个字都不发（F3/F4 的收口，
   * 见 `#006-27`）；`建会话` 那边则是「不带模型建」，由服务端按会话默认走。
   *
   * ⚠️ **读的时刻**：本函数在**事件处理器里**被调用（提交 / 新建那一刻现读），不在渲染期预取。
   */
  const 现在认的模型 = () => {
    const 项 = local.model.current()
    return 项 ? { providerID: 项.provider.id, modelID: 项.id } : undefined
  }
  // 030 T015 / 契约 §4：把本栏当前选定的模型登记为共享语音层的模型来源（文档语音校对用）。
  // 不复制 `local.model.current()` 规则——直接交同一个解析器；卸载时只注销自己登记的那一份。
  // 登记即预热一次；`现在认的模型` 变化时在这里重新登记/预热（不依赖文档先发起一次校对），
  // 也保证工作区换项目清空来源后，模型再次变化能重新接上（FR-010 复审修复）。
  // `model-source` 会保留最近一次成功解析值作为注销后的回退（右栏折叠/卸载后文档校对仍可用）。
  let 注销语音模型来源: (() => void) | undefined
  createEffect(() => {
    现在认的模型()
    注销语音模型来源?.()
    注销语音模型来源 = registerVoiceModelSource(现在认的模型)
  })
  onCleanup(() => 注销语音模型来源?.())

  /**
   * 投影**只算一份**：四层内容同出一次投影，不给「模块 A 的卡 ＋ 模块 B 的命令」留缝。
   *
   * ⚠️ 读 `projectionModule()` 而不是 `center.module()`（009 T005 / D0-6）：进入「AI 资产」会
   * 把模块串换成 `ai-assets`，而它不是业务分析模块，直接读会让右栏三张指令卡整块空掉。
   * `useProjectionModule()` 记的是**进入前的业务模块**；没有 Provider 时退回当前模块，
   * 与改动前逐字相同（`ai-session-slot` 的单挂载测试不受影响）。
   */
  const 投影 = createMemo(() => projectCapabilities(MANIFESTS, projectionModule()))

  /**
   * 021：右栏技能快捷按钮的两簇。
   *
   * `skills()` 就是内核在**本项目目录**里看见的技能（服务端已按项目过滤）——天然等于
   * 「本项目已启用」，不必再和 `enabled` 对一次（`#002-06`：同一前提别两处各判一次）。
   * `undefined` = 这次没读到（`#002-02`）⇒ 不画按钮，也不拿空清单冒充「一条都没启用」。
   * 排序只有一处：`切分快捷技能`。
   */
  const 技能快捷 = createMemo(() => 技能快捷二簇(props.enablement))

  /**
   * 失败那一句话。**只有一处**——提交 / 新建 / 删除三条路都要说同一句
   * （`LEARNINGS #002-06`：同一个判断两处各写一份是缺陷的温床）。
   * 形状照上游 `open-in-app.tsx` 的 `notifyError`。
   */
  const 报错 = (err: unknown) =>
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: err instanceof Error ? err.message : String(err),
    })

  /**
   * 两根线各一份**在途守卫**（`session-actions.ts` 的 `在途守卫`，Step 5 的 R-01）。
   *
   * 各配一份、不共用一份：建与删是两件不相干的事，共用一份会让「建会话还没回来时删不了」
   * ——那不是这道守卫要管的事。**切换那条不配**：它是**同步**的（只 `navigate`），
   * 没有在途窗口，连点两下最多是导航两次同一个地址。守卫本身有单元测试
   * （`session-actions.test.ts` 三条）；**下面这处接线没有**（同本文件头那条口径）。
   */
  const 建在途 = 在途守卫()
  const 删在途 = 在途守卫()

  // 三样齐了才渲染（`ready` 由 `right-pane-source` 守着），省得在这里写三个 `!`
  // ——那种 `!` 没有东西守着，改了 `data` 的来历就会悄悄说谎。
  return (
    <Show when={提交态()}>
      {(态) => (
        <SessionPanel
          data={态().data}
          directory={态().directory}
          sessionID={态().sessionID}
          projection={投影()}
          // 思考过程的显示开关：**读的就是主会话区读的那一个**（`message-timeline.tsx:1188`
          // 的 `settings.general.showReasoningSummaries()`）。右栏此前从未接过这根线，于是
          // 吃到了 `SessionTurn` 的缺省 `true`、把每轮思考全文铺满屏（2026-10-11 用户报的
          // 那个缺陷：往上翻找之前的结论要先趟过一大片内心戏）。
          // ⚠️ 只在这一层读：`SessionPanel` 的测试 harness 没有 `SettingsProvider`，在那边
          // 取会让那整个测试文件的每一处挂载当场抛（见 `session-panel.tsx` 该 prop 的注释）。
          showReasoningSummaries={设置.general.showReasoningSummaries()}
          // 025 T007：语音只接线（麦克风钮 ＋ `voice.toggle`），状态机在 T008。
          语音可用={语音可用()}
          onVoiceToggleReady={(toggle) => {
            语音开关.当前 = toggle
          }}
          // 025 扩展（2026-12-13）：定稿校对用的就是**右栏当前选定的模型**——与上面那颗
          // 模型钮 / 提交时发出去的模型同源（`现在认的模型`，一处判断）。认不出 ⇒ 不校对。
          当前模型={现在认的模型}
          // 底栏那颗钮：**原生那颗**（搜索 / 分组 / 滚动 / 管理模型），本组件只负责把它挂上。
          // 它自己从 `useLocal()` 里读「显示哪个、选中写哪」（`model-control.tsx` 文件头）。
          // 右侧跟一颗上下文用量环（2026-12-12 用户裁定 A＋D）：模型按**访问器**交进去，
          // 这个 element 只建一次，传值会冻在挂载那一刻（`context-usage.tsx` 文件头）。
          模型控件={
            <>
              <右栏模型控件 />
              <右栏上下文用量 模型={() => local.model.current()} />
            </>
          }
          提醒入口={
            /* 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）统一单行提醒横带：案件提醒嵌入同一横带等宽并排。 */
            <MemoryAlertBand
              api={props.memoryApi}
              onOpen={props.onOpenMemoryPending}
              前置={<CaseAlertEntryConnected 嵌入 enablement={props.enablement} />}
              后置={
                <BrowserConnectionStatus
                  api={props.browserApi}
                  onDownload={props.onDownloadBrowserBridge}
                />
              }
            />
          }
          // 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4 / C-INJ-7）会话内记忆 UI 数据与回调。
          记忆接口={props.memoryApi}
          onOpenMemoryEntry={props.onOpenMemoryEntry}
          记忆作用域选项={props.memoryScopeOptions?.()}
          记忆偏好接口={props.memoryPreferences}
          // 案件快捷动作（2026-11-30 用户裁定：坐在输入框上方、替代「更多 skill」；
          // 2026-12-30 起「▸ 更多 skill」入口与抽屉不再显示）。
          // 判据复用 `是案件项目`（唯一判据），清单走模块级信号——`undefined`（还没回来）⇒ 不给，
          // 普通项目该位置留空。清单什么时候拨由 `WorkspaceEntry` 的 `会话可见` 闸负责。
          快捷动作={是案件项目(projectFiles()) ? 案件动作列表 : undefined}
          // 021：已启用技能的同名按钮。固定组（专案内勤）永远在案件动作之后；
          // 其余按当前用户的使用频次前移。计数走 `enablement.recordSkillUse`（服务端持久化）。
          固定技能={技能快捷()?.固定}
          其他技能={技能快捷()?.其余}
          on技能使用={(名) => props.enablement?.recordSkillUse(名)}
          斜杠内建命令={{
            选项: () => command.options,
            执行: (id) => command.trigger(id, "slash"),
          }}
          // T010 / FR-007：Hero 输入框那一行正文，交给 `submit-prompt.ts`（它再交给
          // 上游的 `sendFollowupDraft`）。`sendFollowupDraft` **失败时会把异常抛回来**
          // ⇒ 这里必须接住：不接就是一条没人看的 unhandled rejection，而界面上只是
          // 「消息闪了一下又没了」——按上游同款（`open-in-app.tsx` 的 `notifyError`）给一句回话。
          onSubmitPrompt={(text) => {
            const 现在 = 态()
            // ⚠️ 返回这个承诺（不 `void` 掉）：右栏按它的回话决定**要不要清空输入框**
            // ——`false` 时正文留着（`session-panel.tsx` 的 `onSubmit`）。`catch` 里回 `false`
            // 正是「抛了 ＝ 没发出去」这一支：toast 报完错，用户那句话还在框里，可以直接重试。
            return submitRightPanePrompt({
              text,
              sessionID: 现在.sessionID,
              sessionDirectory: 现在.directory,
              session: 现在.sync.session.get(现在.sessionID),
              // 模型的判断只有一处（上游 `local.model.current()`，见上面那段注释）；
              // 本栏认不出时是 `undefined`，那时 `submitRightPanePrompt` 一个字都不发
              // （F3/F4 的收口）。
              model: 现在认的模型(),
              api: 现在.api,
              serverSync: serverSync(),
              sync: 现在.sync,
            }).catch((err: unknown) => {
              报错(err)
              return false
            })
          }}
          // ── T015：会话管理三件事的**接线**（有判断的那一半在 `session-actions.ts`，有单测）──
          //
          // 三件事的落点**都是改路由**：右栏的会话 id 只有一个产地，就是 URL
          // （`route-session.ts` 文件头）。所以「切会话」不必自己维护状态——`源` 会跟着
          // `location.pathname` 重算（它的依赖就是它）。
          onSelectSession={(id) => {
            const 去 = 会话路径(location.pathname, id)
            if (去) navigate(去)
          }}
          onNewSession={() => {
            const 现在 = 态()
            // ⚠️ 建在**有目录作用域的那份 api** 上（`现在.api`），目录取自当前这场会话
            // （`建会话` 把它带进 `location.directory`）。
            //
            // ⚠️ **目录这一半曾经不生效，现在是「有条件生效」**（006 Step 5 · ②-1，2026-10-07 已修）：
            // 服务端的锚定（`anchor-workspace.ts`）把 `POST /api/session` 体里的 `location.directory`
            // **无条件**改写成沙箱根，而项目那一层（`project-location.ts`）只在拿到「当前项目」时
            // 才往上推进一段。SDK 这条链不发 `x-openhive-project` 头（带头的只有 005 那四个裸路由）
            // ⇒ 那条链**靠 cookie**：`setCurrentProject` 把当前项目写进 `openhive_project` cookie，
            // 浏览器自动带上它（`current-project.ts` 的 `writeProjectCookie`）。
            // ⇒ **当前项目选中了一个活跃项目时，会话落在它的目录里**；未选中 ⇒ 落沙箱根；
            // 选中的项目**已归档** ⇒ 当作没带、也落沙箱根（环境信号不构成归档意向，见那边文件头
            // 「第四笔裁定」）。⚠️ 别把上面那句读成「一律生效」——它的前提是**用户确实选了项目**。
            建在途(() => 建会话({ api: 现在.api, directory: 现在.directory, model: 现在认的模型() }))
              ?.then((id) => {
                const 去 = 会话路径(location.pathname, id)
                if (去) navigate(去)
              })
              .catch(报错)
          }}
          // ── 重命名会话的**接线**（判据在 `session-actions.ts` 的 `重命名会话` / `改名草稿`，有单测）──
          //
          // ⚠️ **它也不改路由**（同上一条）：改名只写一场会话的标题，当前还在这一场上。
          // ⚠️ **不配在途守卫**，而且理由是**结构**的而不是「小事一桩」：右栏那颗「重命名」钮一点就
          // 把那一格换成输入框（`session-panel.tsx` 的 `<Show when={在改名()}>`），提交那一刻编辑态
          // 就收了、输入框当场卸载 ⇒ **界面上没有第二次点击可发**。加一道走不到的守卫只会多一条
          // 「变异全绿」的假用例（`LEARNINGS #006-16`）。
          //
          // ⚠️ 失败走**全右栏唯一那处** `报错`（`LEARNINGS #002-06`）——与另外三颗钮同一句话。
          onRenameSession={(sessionID, title) => {
            const 现在 = 态()
            void 重命名会话({ api: 现在.api, sessionID, title }).catch(报错)
          }}
          onDeleteSession={(sessionID) => {
            const 现在 = 态()
            删在途(() => 删会话({ api: 现在.api, sessionID }))
              ?.then(() => {
                const 下一场 = 删除后去哪(现在.data.session ?? [], sessionID)
                const 去 = 下一场 === undefined ? undefined : 会话路径(location.pathname, 下一场)
                // 一场都不剩时落到**草稿页**——蓝本 `pages/session/session-archive.ts:35-38`
                // （那边是 `tabs.newDraft(...)`）。⚠️ 不能留在原地：URL 会继续指着一场已经不存在的
                // 会话，而右栏那条解析链是拿它去问服务器的（`right-pane-source.ts`）。
                navigate(去 ?? "/new-session")
              })
              .catch(报错)
          }}
          // ── T016：导出会话的**接线**（判据在 `session-actions.ts` 的 `导出会话`，有单测）──
          //
          // ⚠️ **它不在这段「落点都是改路由」的注释里**（上面那三件才是改路由）：导出的落点在
          // **文件系统**——取数回来交给上游 `downloadSessionExport`（blob ＋ `<a download>`）。
          // 这里只写「调它、把结果交给落盘」；**取的是哪一场、拼出来是什么、文件名叫什么**三件事
          // 都在单测里钉着（`session-actions.test.ts`）。
          //
          // ⚠️ 失败必须接住：`导出会话` 在「会话取不到」时**抛**（`fetchSessionExport` 那一支），
          // 不接就是一条没人看的 unhandled rejection，而界面上只是「点了导出，什么都没发生」
          // ——没有文件、也没有报错。走的是全右栏唯一那处 `报错`。
          //
          // ⚠️ 传的是 `现在.client`（**legacy**），不是 `现在.api`：右栏那个「会话出口」上
          // **没有 `messages`**（新协议的消息在另一个命名空间里）——tsgo 实测抓的，不是推断。
          onExportSession={(sessionID) => {
            const 现在 = 态()
            void 导出会话({ client: 现在.client, sessionID })
              .then((导出物) => downloadSessionExport(导出物.文件名, 导出物.数据))
              .catch(报错)
          }}
          // ── 待答闸门（权限 / 提问）的接线（本次新增）──
          //
          // ⚠️ **为什么闸门的宿主必须搬进右栏**：全仓唯一回话权限的地方是会话页级的
          // `session-composer-state.ts`，而它只被 `pages/session.tsx` 用；本次三栏改造把中栏
          // 那页在会话路由下**藏掉了**（`center-content.tsx` 的 `pageVisible`）⇒ 那两个 dock 还在
          // DOM 里但**没人点得到** ⇒ `Permission.ask` 会永远挂在 `Deferred` 上。
          // 判据与实现都在 `session-docks.tsx`；这里只负责把**三样取不到的东西**喂给它
          // （`autoResponds` 要 `usePermission()`、`reply` 要目录作用域的 api、`data` 三张表）。
          //
          // ⚠️ `sessions` / `permission` / `question` 取自 `态().data`——与右栏消息流**同一份数据**
          // （同一目录的 `DirectorySync.data`），不是另开一路取数。
          dock={
            <SessionDocks
              directory={态().directory}
              sessionID={态().sessionID}
              sessions={态().data.session}
              permission={态().data.permission}
              question={态().data.question}
              autoResponds={(请求) => permission.autoResponds(请求, 态().directory)}
              reply={(input) => 态().permissionApi.reply(input)}
            />
          }
        />
      )}
    </Show>
  )
}
