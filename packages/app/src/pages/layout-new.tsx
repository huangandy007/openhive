import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createSignal, Suspense, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
// ⚠️ openhive 定制（006 修复）：这是要保留的定制 —— 合并上游时两侧都留着。
// 中栏在会话路由上让位给右栏，判据（`routeSessionID`）在下面 `routePageVisible` 那处用。
import { createAssetCatalog } from "@/ai-assets/asset-catalog"
import { createAssetCategories } from "@/ai-assets/categories"
// 【保留的定制 · 同步上游时不要丢】（2026-10-27 / Task 7）：项目级 skill 启用的唯一状态源。
import { createProjectEnablement } from "@/ai-assets/enable-state"
import { createMcpCapability } from "@/ai-assets/mcp-capability"
import { createPreferencesApi, PAGE_SIZE_KEY } from "@/ai-assets/preferences-api"
import { AiSessionSlot } from "@/ai-session/ai-session-slot"
import { SidebarSessions } from "@/ai-session/sidebar-sessions"
import { routeSessionID } from "@/ai-session/route-session"
import { DebugBar } from "@/components/debug-bar"
import { TabsInfoPopup } from "@/components/help-button"
import { Titlebar, type TitlebarUpdate } from "@/components/titlebar"
import { useCommand } from "@/context/command"
// ⚠️ openhive 定制（010 T001）：这是要保留的定制 —— 合并上游时两侧都留着。
// 治理后台是盖在三栏工作区上的一层；工作区不卸载，关掉后回到原来的 tab 与滚动位置。
import { GovernanceConsoleConnected } from "@/governance/console-connected"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
// ⚠️ openhive 定制（2026-10-13 用户实报）：这是要保留的定制 —— 合并上游时两侧都留着。
// 「AI 会话改了中栏打开着的文件」⇒ 那张 tab 上打标记、点一下才换新。挂在**这一层**的
// 理由（要 `useServerSDK()`，而 `WorkspaceEntry` 被测试裸挂、挂不了 provider）见那个模块的文件头。
import { 监听会话改过 } from "@/center/session-edits-wiring"
// 【保留的定制 · 同步上游时不要丢】（026 T017）：`.conflicts.json` 变化 → 横带 / 清单重读。
// 复用 `监听会话改过` 那一条唯一的内核事件流，只认当前项目根的冲突文件。
import { 记冲突文件变化 } from "@/project/conflict-file"
// 兼容既有类型导出；事件源接缝本身在 `@/center/session-edits-wiring`。
export type {
  会话事件条目 as 冲突事件条目,
  会话事件源 as 冲突事件源,
} from "@/center/session-edits-wiring"
// 【保留的定制 · 同步上游时不要丢】（026 T016 修复轮 1）：「去会话处理」跨会话出口。
// 本层是 Router owner（useLocation / useNavigate 都在这里），只把算好的能力注入叶组件，
// 叶层 Conflicts 不读 Router。
import { 创建去会话 } from "@/center/case-views/conflicts"
// ⚠️ openhive 定制（2026-10-09 #3 设置迁到 rail）：这是要保留的定制 —— 合并上游时两侧都留着。
// 图标栏底部「系统设置」那颗对话框的**动作在这里取**：`useSettingsDialog()` 要 `useParams()`
// 与 `useDialog()`，只有**落在路由根之内**的这一层拿得到（`WorkspaceEntry` 被测试裸挂，读不了
// Router——见它 `onOpenSettings` 那个 prop 上的注释）。
import { useSettingsDialog } from "@/components/settings-dialog"
// 【保留的定制 · 同步上游时不要丢】（2026-10-27 / Task 7）：当前项目是启用集合的绑定源。
import { currentProject } from "@/project/current-project"
// 【保留的定制 · 同步上游时不要丢】（2026-11-01 / skill 版本迭代）：项目清单是发起弹窗的候选项目源。
// `undefined` = 还没有来源（不是「一个项目都没有」），弹窗按「只能选当前项目」处理。
import { projectList } from "@/project/project-list"
// ⚠️ openhive 定制（005 T018）：这是要保留的定制 —— 合并上游时两侧都留着。
// 工作台「项目」那件事的数据源在这里注入（1 行 import ＋ 1 个 prop，见 `@/project/project-data`
// 文件头「为什么要有这一层」）。删掉这两处 = 面板/文件树退回「未接线即禁用」态。
import { PROJECT_DATA } from "@/project/project-data"
// ⚠️ openhive 定制（001/005，2026-10-12）：这是要保留的定制 —— 合并上游时两侧都留着。
// 中栏视图读文件内容的取数出口在这里注入（1 行 import ＋ 1 个 prop，与 `PROJECT_DATA` 同一个范式）。
// 为什么是个模块级常量而不是这里现写的箭头函数：见 `@/project/openhive-file-loader` 文件头。
import { LOAD_PROJECT_FILE } from "@/project/openhive-file-loader"
// 存盘那一侧（2026-10-12，同一个范式的反方向）：改完的文档写回盘上。省略它 = 视图只读。
import { SAVE_PROJECT_FILE } from "@/project/openhive-file-saver"
// 【保留的定制 · 同步上游时不要丢】（计划 7）：存盘后再把正文里的 `[[fact:…]]` 登记成产物引用。
import { createCaseArtifactSave } from "@/project/case-artifact-save"
// 【保留的定制 · 同步上游时不要丢】（计划 3，2026-11-06）：材料解析状态的建与绑定。
// 左栏文件树的入场标记 / 目录汇总 / 右键解析都读它；本层建好整份注入 `WorkspaceEntry`。
import { createCaseMaterials } from "@/project/case-materials-state"
// 【保留的定制 · 同步上游时不要丢】（计划 7，2026-11-06）：中栏案件视图（`case://`）的取数客户端。
// 模块级建一次，整份交给 `WorkspaceEntry`（本层只建、不读）。
import { createCaseDetailApi } from "@/center/case-detail-api"
// 【保留的定制 · 同步上游时不要丢】（027 T009b / C-UI-2）个人记忆 API 客户端。
import { createMemoryApi } from "@/personal-memory/memory-api"
import { memoryScopeOptionsFor } from "@/personal-memory/memory-controller"
// ⚠️ openhive 定制（2026-10-08 顶栏改造）：这三行是要保留的定制 —— 合并上游时两侧都留着。
// 顶栏（含品牌组 / 主页 / 站内信 / 全屏 / 用户区）从 `workspace-entry.tsx` 挪到这里挂：
// 它现在顶掉的是上游那条带子，必须跟 `Titlebar` 同一层（理由见 `@/topbar/titlebar-host`）。
import { TopbarConnected } from "@/topbar/topbar-connected"
import { useTitlebarHostMount } from "@/topbar/titlebar-host"
import { WorkspaceEntry } from "@/workspace/workspace-entry"
import { setV2Toast, ToastRegion } from "@/utils/toast"

/** 案件视图的取数客户端（计划 7）。无状态，模块级一份即可。 */
const CASE_DETAIL_API = createCaseDetailApi()
/** 【保留的定制 · 同步上游时不要丢】（027 T009b）个人记忆取数客户端。无状态，模块级一份即可。 */
const 记忆API = createMemoryApi()

// ⚠️ openhive 定制（计划 7）：这是要保留的定制 —— 合并上游时两侧都留着。
// 存盘后再登记产物引用（`[[fact:…]]`）；不带标记的文件一行请求都不发。
const SAVE_PROJECT_FILE_带引用 = createCaseArtifactSave(SAVE_PROJECT_FILE)

export default function NewLayout(props: ParentProps) {
  const platform = usePlatform()
  // ⚠️ openhive 定制（006 修复）：这是要保留的定制。本组件落在 `Router` 的 `root` 之内（`app.tsx`），
  // 所以 `useLocation()` 在这里可用——与 `AiSessionSlot` 读的是同一个产地。
  const location = useLocation()
  const navigate = useNavigate()
  const 去会话 = 创建去会话({
    取当前路径: () => location.pathname,
    导航: (路径) => navigate(路径),
  })
  // ⚠️ openhive 定制（2026-10-08 顶栏改造）：这是要保留的定制。
  // 顶栏那颗主页按钮的**语义直接借上游的**：`command.trigger("home.toggle")` 打的就是上游
  // `components/titlebar.tsx` 里 `command.register("titlebar-home", …)` 注册的那条（上游那颗按钮
  // 的 `onClick`；键盘 `mod+b` 走的也是它）。**刻意不在这里重写一遍 `toggleHome`**：那要连
  // `matchRoute`（home/draft/session 三支 ＋ 子会话回退到父 tab）一起抄，抄来的副本会与上游漂
  // （`LEARNINGS #003-05`）。上游那条注册在**被隐掉的那条带子里照样会跑**（CSS 隐藏不影响渲染）。
  // ⚠️ 代价：这条指令 id 是**字符串约定**（上游改名 ⇒ 本按钮静默无反应）。
  const layout = useLayout()
  const command = useCommand()
  /**
   * 图标栏那颗「系统设置」开对话框的动作（2026-10-09 #3）。
   *
   * **刻意用 `useSettingsDialog()` 而不是 `useSettingsCommand()`**：后者会**多注册一遍**
   * `settings.open`（`mod+,` 那条），而它已由 `pages/session.tsx` / `use-new-session-commands` /
   * `home-projects-controller` 在各自的页面上注册过——本组件罩着**所有**路由，再注册一次就是同一
   * 条指令的重复登记（这层不做那件事）。设置对话框这一侧本来就不用 `useCommand`。
   */
  const openSettings = useSettingsDialog()
  const titlebarHost = useTitlebarHostMount()
  const [state, setState] = createStore({ debugTools: true })
  // ⚠️ openhive 定制（010 T001）：这是要保留的定制。开合状态放在外壳这一层，
  // 顶栏只负责喊「打开」，覆盖层只负责画与关（`@/governance/console-host`）。
  const [治理后台, 设治理后台] = createSignal(false)
  // 【保留的定制 · 同步上游时不要丢】（027 T009 / C-UI-1）「我的记忆」入口信号。
  // 顶栏在 `CenterTabsProvider` 之外，只把信号置真往下传；`WorkspaceEntry` 切完模块回调清回 false。
  const [我的记忆, 设我的记忆] = createSignal(false)
  // 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-3）提醒入口进入「我的记忆 · 待确认」区。
  const [我的记忆待确认, 设我的记忆待确认] = createSignal(false)
  // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）「查看」定位条目；一次性信号，消费后清空。
  const [我的记忆条目, 设我的记忆条目] = createSignal<string | null>(null)
  // ⚠️ openhive 定制（T017 / 需求 6）：这是要保留的定制 —— 合并上游时两侧都留着。
  // AI 资产使用面的数据源在**这一层**建：拉取要走同源 HTTP（`@/ai-assets/asset-catalog-api`），
  // 而 `WorkspaceEntry` 被组件测试裸挂，不能自己 import 生产实现（见它 `catalog` prop 的注释）。
  // 什么时候拉由 `onAssetsOpen` 说（进入资产视图时）＋ 中栏换条件时由它自己 `load`。
  //
  // 每页条数在账号偏好里（跨设备一致）：进来先读一次，读到就设上；用户改了再写回去。
  // 读写都**不打断浏览**（`preferences-api.ts` 文件头）——偏好丢了只是回到默认 20。
  const 偏好 = createPreferencesApi()
  const 资产目录 = createAssetCatalog(undefined, {
    persistPageSize: (size) => void 偏好.write(PAGE_SIZE_KEY, String(size)),
  })
  // 【保留的定制 · 同步上游时不要丢】（需求 4，2026-10-27）左栏分类由管理员维护，来源是服务端
  // （`GET /openhive/categories`，只回启用项）。挂载时拉一次，之后每次进入资产视图再拉
  // （与 `资产目录.reload` 同一条时机，见 `onAssetsOpen`）——管理员改了分类，切回资产页就该看见。
  const 分类 = createAssetCategories()
  void 分类.reload()
  // 【保留的定制 · 同步上游时不要丢】项目级 skill 启用（2026-10-27 / Task 7）：
  // 绑定「当前项目」读口，项目一换就重拉启用集合；没选项目时整块功能禁用。
  //
  // ⚠️ `createProjectEnablement()` 与 `bind(...)` **都必须在组件体内**调用：`bind` 要
  // `getOwner()` 把内部 effect 挂到调用方 owner 上；放进事件回调 / `await` 之后调用，
  // owner 为 null ⇒ effect 静默泄漏、组件卸载也不拆（见 `enable-state.ts` 的 `bind` 注释）。
  const 启用状态 = createProjectEnablement()
  启用状态.bind(() => currentProject()?.id)
  // 【保留的定制 · 同步上游时不要丢】材料解析状态（计划 3，2026-11-06）：
  // 与启用状态同一条注入纪律——本层建、往里只传；项目一换就重拉，没选项目时整块不画。
  // `createCaseMaterials()` 与 `bind(...)` 都必须在本组件体内调用（`bind` 要 `getOwner()`
  // 把内部 effect 挂在调用方 owner 上，理由同 `启用状态` 那条注释）。
  const 材料状态 = createCaseMaterials()
  材料状态.bind(() => currentProject()?.id)
  // 【保留的定制 · 同步上游时不要丢】（2026-11-03）能力面板 MCP 组的真实清单。
  // 用户级（发布 + 授权即生效），与项目无关，所以**不用** bind 当前项目；展开时才拉
  // （见 `mcp-capability.ts` 文件头）。与上面同一条注入纪律：本层建、往里只传。
  const mcp能力 = createMcpCapability()
  void 偏好.read().then((映射) => {
    const 存过 = Number(映射?.[PAGE_SIZE_KEY])
    if (Number.isInteger(存过) && 存过 > 0) 资产目录.setPageSize(存过)
  })

  createEffect(() => setV2Toast(true))

  // ⚠️ openhive 定制（2026-10-13 用户实报）：这是要保留的定制 —— 合并上游时两侧都留着。
  // 一条调用：订上内核的 `file.edited`（AI 改文件）⇒ 登记「这份被改过」（`@/center/session-edits`）。
  // 只需落在 `ServerSDKProvider` 之内——`NewAppLayout` 已经保证了（见 `app.tsx` 的 `SelectedServerProviders`）。
  // 【保留的定制 · 同步上游时不要丢】（026 T017）：`.conflicts.json` 变化 ⇒ 横带 / 清单重读。
  // 复用同一条 `event.listen`（不新增监听器）；回调只在项目根 `.conflicts.json` 命中时触发。
  监听会话改过({ 冲突文件变化: 记冲突文件变化 })

  const update: TitlebarUpdate = {
    version: () => {
      const state = platform.updater?.state()
      if (state?.status !== "ready") return
      return state.version
    },
    installing: () => platform.updater?.state().status === "installing",
    install: () => void platform.updater?.install(),
  }

  return (
    /* ⚠️ openhive 定制（2026-10-08 顶栏改造）：`[&_header[data-slot=titlebar-v2]>div]:hidden`
       是本轮顶栏改造的**那一行**——它把上游标题栏那条内层带子（里面有：标签页条、渠道徽标
       DEV / BETA、上游那颗主页按钮 ＋ 新会话按钮）整个隐掉。**不改上游源码**（宪法 II）。
       · 锚点是上游的稳定钩子 `data-slot="titlebar-v2"`（`components/titlebar.tsx` 的 header 上）；
       · ⚠️ 它吃的是 header 的**所有** `div` 子元素——**包括** `<Portal>` 自己那个无名 div
         （2026-10-09 实测：宿主原先取 header 本身 ⇒ 顶栏 0×0 被同一条规则一起隐掉）。
         所以本产品自己的宿主是**自建的 `span[data-slot=topbar-host]`**（`@/topbar/titlebar-host`，
         Portal 那个无名 div 的取宽也在那里兜底——不必在这里补任意变体）；
       · 上游若改了元素类型 / 钩子名，症状是**上游那条带子重新露出来**（看得见，不静默）。
       ⚠️ 已知代价（已报备）：`#opencode-titlebar-right` 也在那条带子里 ⇒
       `session-header.tsx` 的状态/审查按钮与 `new-session.tsx` 的新会话状态一并不可见。 */
    <div
      class="relative bg-v2-background-bg-deep flex-1 min-h-0 min-w-0 flex flex-col select-none [&_header[data-slot=titlebar-v2]>div]:hidden [&_input]:select-text [&_textarea]:select-text [&_[contenteditable]]:select-text"
      style={{
        "padding-top": "env(safe-area-inset-top, 0px)",
        "padding-bottom": "env(safe-area-inset-bottom, 0px)",
      }}
    >
      <Titlebar
        update={update}
        debugTools={
          import.meta.env.DEV
            ? { visible: state.debugTools, toggle: () => setState("debugTools", (value) => !value) }
            : undefined
        }
      />
      {/* ⚠️ openhive 定制（2026-10-08 顶栏改造）：这是要保留的定制 —— 合并上游时两侧都留着。
          顶栏挂进**上游那条 header 的里面**（当静态子元素），不挂 `#opencode-titlebar-right`
          （那个注入点在刚被隐掉的那条带子里，投进去＝投进不可见容器；品牌要跑到最左，那个
          注入点在最右也够不到）。宿主是 `useTitlebarHostMount()` 自建的
          `span[data-slot=topbar-host]`（为什么是 span、为什么不能加宽高：`@/topbar/titlebar-host`
          与 `@/topbar/topbar-mount` 里那两处注释）——那条约束与上面那条隐藏规则是一对。
          「主页」那颗按钮的语义直接借上游的指令（见上面 `command.trigger` 那段注释）。 */}
      {/* ⚠️ openhive 定制（2026-10-09 用户下拉接线）：这是要保留的定制 —— 合并上游时两侧都留着。
          原先是 `TopbarMount` ＋ `user={currentUser()}`；换成 `TopbarConnected` 之后**身份与四个
          菜单项的动作都在那一层从 context 取**（`useAuthSession()` ＋ `useDialog()`，两者都只有
          这一层拿得到），本行只剩「宿主 + 按下态 + 主页语义」三样还是入口层的事。
          为什么身份也搬过去、以及那条「静默少一块」的代价：`@/topbar/topbar-connected` 文件头。 */}
      <TopbarConnected
        host={titlebarHost()}
        homeActive={layout.route().type === "home"}
        onOpenHome={() => command.trigger("home.toggle")}
        // ⚠️ openhive 定制（010 T001）：用户下拉「用户管理」⇒ 打开治理后台。
        onOpenGovernance={() => 设治理后台(true)}
        // 【保留的定制 · 同步上游时不要丢】（027 T009 / C-UI-1）用户下拉「我的记忆」。
        onOpenMemory={() => {
          设我的记忆条目(null)
          设我的记忆(true)
        }}
      />
      <main class="flex-1 min-h-0 min-w-0 overflow-x-hidden flex flex-col items-start contain-strict">
        {/* ⚠️ openhive 定制（010 T001 / T003）：这是要保留的定制 —— 合并上游时两侧都留着。
            治理后台盖在工作区之上，工作区**不卸载**（关掉后回到原来的三栏与已开的 tab）。
            打开期间背景 `inert` + `aria-hidden`、关闭后焦点回顶栏，全在 host 里；
            「这个管理员能看见哪几个板块」由 connected 层从会话身份里取
            （`@/governance/console-connected`）——本层不碰板块 id。 */}
        <GovernanceConsoleConnected open={治理后台()} onClose={() => 设治理后台(false)}>
          <WorkspaceEntry
            projectData={PROJECT_DATA}
            loadFile={LOAD_PROJECT_FILE}
            saveFile={SAVE_PROJECT_FILE_带引用}
            去会话={去会话}
            // ⚠️ openhive 定制（006 T008）：这是要保留的定制 —— 合并上游时两侧都留着。
            // 右栏（AI 会话）在这里挂进 `ThreePane` 的 `right` 槽（FR-010）。
            // **传访问器、不传元素**：内容要读的时候才创建、且创建在 `WorkspaceEntry` 自己建的
            // `CenterTabsProvider` 之内（`AiSessionSlot` 要按当前模块算投影）。理由与注意事项见
            // `workspace-entry.tsx` 的 `right` prop 上那段注释。
            right={() => (
              <AiSessionSlot
                enablement={启用状态}
                memoryApi={记忆API}
                // 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-3）提醒入口 → 待确认区。
                onOpenMemoryPending={() => {
                  // Solid 的 effect 同步执行：先置目标区，再打开模块，否则 effect 先消费「打开」那一下。
                  设我的记忆条目(null)
                  设我的记忆待确认(true)
                  设我的记忆(true)
                }}
                // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）生效提示「查看」→ 定位条目。
                onOpenMemoryEntry={(entryId) => {
                  设我的记忆条目(entryId)
                  设我的记忆(true)
                }}
                // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）改一改作用域选项随当前项目变化。
                memoryScopeOptions={() => memoryScopeOptionsFor(currentProject()?.id)}
                // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）账号偏好真实读/写（applyHint）。
                memoryPreferences={偏好}
              />
            )}
            // ⚠️ openhive 定制（2026-10-08）：这是要保留的定制 —— 合并上游时两侧都留着。
            // 左栏「会话」tab 在这里挂进 `SidebarTabs` 的会话 pane：列出**当前项目目录**下的会话，
            // 与右栏**共用同一份目录缓存槽**（两边都走 `ensureDirSyncContext(目录)`）。
            // 同样**传访问器**（与上面 `right` 逐条同因）。判据与缺口见
            // `ai-session/sidebar-sessions.tsx` 的文件头。
            sessions={() => <SidebarSessions />}
            // ⚠️ openhive 定制（006 修复）：这是要保留的定制 —— 合并上游时两侧都留着。
            // 中栏**只在会话路由上**让位：`children` 在那条路由下就是 `pages/session.tsx`
            // （一页完整的 AI 会话），中栏再露一遍 = 屏幕上两个输入框、两条消息流，且都在真发消息。
            // 判据只有这一行，且**只在这里算**——`WorkspaceEntry` 被测试裸挂（无 Router），
            // 在它里面读 location 会当场抛（见那个 prop 上的注释）。
            // `routeSessionID` 只认生产那一种形态（`/server/<key>/session/<id>`），其余路由一律
            // `undefined` ⇒ 中栏照旧露上游页面，行为与加这一行之前逐字相同。
            routePageVisible={() => routeSessionID(location.pathname) === undefined}
            // 【保留的定制 · 同步上游时不要丢】（019 T005）：中栏首页槽。路由是 `/` 时
            // `WorkspaceEntry` 自己判「是不是案件项目」并换成案件概览；普通项目照旧露上游页面。
            // 判据只在这里算——`WorkspaceEntry` 不读 Router（同 `routePageVisible` 那条）。
            首页可见={() => location.pathname === "/"}
            // 【保留的定制 · 同步上游时不要丢】（2026-11-30）：会话路由也算「要清单」的路径。
            // 右栏快捷动作（收口 / 归档 / 刷新索引）靠 `是案件项目(清单)` 决定画不画，而会话页
            // 通常不停在文件页签 ⇒ 不拨这一下，清单永远 `undefined`、三个按钮永远不出现。
            // 判据与 `routePageVisible` 同一处算：`WorkspaceEntry` 不读 Router。
            会话可见={() => routeSessionID(location.pathname) !== undefined}
            // ⚠️ openhive 定制（2026-10-09 #3 设置迁到 rail）：这是要保留的定制。
            // 图标栏底部那颗「系统设置」的动作——在本层取（要 Router ＋ DialogProvider），
            // 往里只传值（`WorkspaceEntry` 不读 Router）。
            onOpenSettings={openSettings}
            // ⚠️ openhive 定制（T017 / 需求 6）：这是要保留的定制。
            // 数据源整个交下去（清单 / 总数 / 页码 / 每页条数 / 错误 / 加载），中栏自己组装查询；
            // 「进入资产视图了，去拉一次」单独一条（切换视图要拿最新的，见 `asset-catalog.ts` 文件头）。
            catalog={资产目录}
            // 【保留的定制 · 同步上游时不要丢】（2026-10-27 / Task 7）：项目级启用状态整块交下去，
            // 中栏据此画「已启用 N/20」与卡片按钮（`AssetCenterProps.enablement`）。
            enablement={启用状态}
            // 【保留的定制 · 同步上游时不要丢】（2026-11-03）：能力面板「MCP」组的真实清单。
            mcpCapability={mcp能力}
            // 【保留的定制 · 同步上游时不要丢】（计划 3，2026-11-06）：左栏文件树的解析状态
            // 与右键解析动作。整份注入，`FileTree` 只读；省略时树不画标记、解析子菜单全灰。
            caseMaterials={材料状态}
            // 【保留的定制 · 同步上游时不要丢】（计划 7，2026-11-06）：中栏案件视图（`case://`）。
            caseDetailApi={CASE_DETAIL_API}
            // 【保留的定制 · 同步上游时不要丢】（2026-11-01 / skill 版本迭代）：发起新版本时要选
            // 「在哪个项目里改」。与上面那条同一条注入纪律——本层取、往里只传值。
            projects={projectList()}
            currentProjectId={currentProject()?.id}
            // 【保留的定制 · 同步上游时不要丢】（需求 4）：分类与清单同一时机重拉——
            // 只刷清单会让「刚发布到新分类的资产」在左栏找不到那个分类可点。
            categories={分类}
            onAssetsOpen={() => {
              资产目录.reload()
              分类.reload()
              // 启用集合与清单**同一时机**重拉（同一处回调，别另起一条链）：别的窗口刚启用/停用过，
              // 切回来就得看见；`reload` 自己守住「没选项目就不发请求」。
              启用状态.reload()
            }}
            // 【保留的定制 · 同步上游时不要丢】（027 T009 / C-UI-1）「我的记忆」入口信号与清信号回调。
            openMemory={我的记忆()}
            onMemoryOpened={() => 设我的记忆(false)}
            // 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-3）提醒入口的「待确认」目标区。
            openMemoryPending={我的记忆待确认()}
            onMemoryPendingOpened={() => 设我的记忆待确认(false)}
            // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）查看条目定位信号与消费回调。
            openMemoryEntry={我的记忆条目()}
            onMemoryEntryOpened={() => 设我的记忆条目(null)}
            // 【保留的定制 · 同步上游时不要丢】（027 T009b / C-UI-2）个人记忆 API 注入缝。
            memoryApi={记忆API}
            // 【保留的定制 · 同步上游时不要丢】（027 T017 / C-UI-7）工作足迹关闭开关的账号偏好。
            memoryPreferences={偏好}
          >
            <Suspense>{props.children}</Suspense>
          </WorkspaceEntry>
        </GovernanceConsoleConnected>
      </main>
      {import.meta.env.DEV && state.debugTools && <DebugBar inline />}
      <TabsInfoPopup />
      <ToastRegion v2 />
    </div>
  )
}
