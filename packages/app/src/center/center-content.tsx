import { createEffect, createSignal, onCleanup, Show, type JSX, type ParentProps } from "solid-js"
import { Dynamic } from "solid-js/web"
import type { CaseDetailApi } from "./case-detail-api"
import { CaseView } from "./case-view"
import { 是案件路径, 解析案件路径 } from "./case-route"
import { DegradedView, type DegradedReason } from "./degraded-view"
import type { LoadFileContent, SaveFileContent } from "./file-content"
import { PaneVisibilityContext } from "./pane-visibility"
import { 当前重载代 } from "./session-edits"
import { useCenterTabs } from "./tab-context"
import { contentTabKey } from "./tab-store"
import { extensionOf, type ViewComponent, type ViewRegistry } from "./view-registry"

export interface CenterContentProps {
  registry: ViewRegistry
  load?: LoadFileContent
  /**
   * 存盘出口（2026-10-12），与 `load` 同一个注入点、同一条注入理由。
   *
   * ⚠️ 它**不在**「还是同一份」那个比较器的字段里（见 `还是同一份`）：`save` 换一个身份
   * 不该把视图卸载重挂——重挂会把编辑到一半的草稿一并丢掉。它按 `props` 那条响应式通道
   * 传下去（`<Dynamic … save={props.save} />`），换实现不换视图实例。
   */
  save?: SaveFileContent
  /**
   * 案件视图的数据源（`case://` 伪路径，计划 7）。
   *
   * 与 `load` / `save` 同一个注入理由：本组件被测试裸挂，自己去 fetch 就跑不成离线。
   * 省略 = `CaseView` 说「案件视图未接入」，一次请求都不发。
   * ⚠️ **不进** `还是同一份`：换 api 身份不该重挂视图（同 `save` 那条理由）。
   */
  caseApi?: CaseDetailApi
  /**
   * 「去会话处理」出口（026 T016 修复轮 1）：由 `layout-new.tsx` 用 Router 能力构造、经
   * `WorkspaceEntry → CenterSplit` 透传；本组件只认值，不读 Router。
   */
  去会话?: (文本: string, sessionId?: string | null) => void
  /**
   * 这一份内容区属于哪一栏（`0` 左/上、`1` 右/下）。
   *
   * 省略 ＝ `0`：与引入本 prop 之前**逐字同行为**（那时中栏只有一栏）。
   * ⚠️ 「还是同一份」那个比较器**不用**知道 pane：每个实例有自己的一份 `内容` 信号，
   * 栏的隔离是天然的——这也是为什么 `ContentTab` 的身份不必把栏编进去（`tab-store.ts`）。
   */
  pane?: 0 | 1
  /**
   * 调用方的页面（`children`）此刻**可不可以露出来**。省略 = 可以（与引入本 prop 之前逐字同行为）。
   *
   * **为什么需要它**：`children` 在生产里是**上游路由自己的页面**——在
   * `/server/:key/session/:id` 上就是 `pages/session.tsx`（一页完整的 AI 会话：消息流 ＋ composer）。
   * 而中栏按 design-v2 §8.2 是「用户看结果、改结果」的地方、右栏才是「让 AI 干活」的地方
   * ⇒ 在这一条路由上，中栏把上游会话页露出来就等于**同一场会话在屏幕上画了两遍**（两个输入框、
   * 两条消息流），且两个 composer 都在真的发消息。这是 2026-10-08 真栈上肉眼报出的缺陷。
   *
   * **为什么不在这里读路由**：本组件（以及它的挂载者 `workspace-entry.tsx`）被组件测试**裸挂**
   * （不挂 Router）⇒ 在这里 `useLocation()` 会当场抛。判据由**壳层**算好传进来
   * （`pages/layout-new.tsx` 的 `routeSessionID(location.pathname) === undefined`），
   * 与 `right` / `projectData` / `loadFile` 同一个注入理由：**能读 context 的那一层算，本层只认值**。
   */
  pageVisible?: boolean
  /**
   * 「页面不露、也没有激活的 tab」时拿什么替。省略 = 什么都不露（中栏空白）。
   *
   * 判据（三选一）在下面那段注释里：**tab 优先，其次页面，最后才是它**。它**不是**「没有内容时
   * 的通用空态」——tab 开着但内容看不了时仍然由内容区说话（`degraded`），轮不到它。
   *
   * ⚠️ `JSX` 必须**从这个 import 进来**，不能靠全局那个：本包同时装着 `@types/react`，**裸写
   * `JSX.Element` 解析到的是 React 的 `ReactElement`**，而本文件里 JSX 表达式产出的却是 solid 的
   * `JSX.Element`（`jsxImportSource: "solid-js"`）——两者互不兼容，报错长成
   * 「Type 'Element' is not assignable to type 'Element | undefined'」，看不出是两个 `Element`。
   * 这是 2026-10-08 当场探针量出来的（`LEARNINGS #003-04`），不是推断。
   */
  empty?: JSX.Element
}

/**
 * 等一个视图 chunk 的上界。
 *
 * 为什么非要有个上界：`load()` 若**悬着不 settle**（网关把请求吃掉、网络卡在半路），
 * 上面那条「加载期间留着旧视图」的规矩就变成最糟的结果——民警对着「卷宗.pdf」的标题看立项书
 * 的内容，而且**永远等不到头**。失败至少还有个说法，悬挂连说法都没有。
 *
 * 上界只决定「什么时候不再干等」，不取消那次加载：chunk 若在到点后回来了，内容照常补上
 * （见测试「悬着的 chunk 到点后才回来」）。15 秒是「本地/内网拉一个 chunk」的极宽上限——
 * 正常是几十毫秒，超过这个数只可能是真出事了。
 */
export const 加载上界 = 15_000

/**
 * 内容区此刻该显示什么，三选一：
 * - `view`：解析到了视图，且它已经到场（**文件视图与 `case://` 案件视图共用这一档**，
 *   计划 7 裁定 4：不新开第三种 kind —— 比较器与重挂判据一字不用改）
 * - `degraded`：tab 开着，但这份内容**看不了**（没人认领的格式 / 预览组件没加载出来）
 * - `undefined`：没有激活的 tab —— 内容区交还调用方（生产里是上游路由页面）
 *
 * 「tab 开着」与「tab 没开」必须分开：前者内容区归 tab，哪怕看不了也得**由内容区说话**；
 * 后者才轮到调用方的页面（T015 之前这两种都落到 `undefined`，于是点开一个未知格式的文件
 * 会翻回路由页 —— 屏幕上看着像「点错了」，而不是「这个文件看不了」）。
 */
type 中栏内容 =
  | { kind: "view"; Component: ViewComponent; path: string; 代: number }
  | { kind: "degraded"; reason: DegradedReason; name: string }

/**
 * 「还是同一份内容吗」。**这不是省渲染的优化，是正确性的一部分。**
 *
 * 上游 `CenterTabsProvider` 每个动作都 `setState` 一个**新对象**，所以下面那个读了 `center.pane(props.pane ?? 0).tabs`
 * 的 effect 会为「关掉别的 tab」「切模块」这类**内容一字未变**的操作重跑。若 `内容` 用默认的 `===`
 * 比较，effect 里写入的新字面量永远算「变了」，`<Show keyed>` 就会把当前视图**卸载重挂**——文件字节
 * 重新拉一遍、渲染器重跑（pdfjs 重解析 / docx 重排版）、代码编辑器与 PDF 阅读位置归零。全静默发生，
 * 却正好踩碎 FR-006 的「不打扰」与 SC-002 的「内容不丢失」。
 *
 * 但「换了文件」必须**照旧**重建：两张同类型 tab 之间切换时组件是同一个，不重建它就不会按新 path
 * 重新取数。所以这里逐字段比，而不是一刀切「什么都不重建」。
 *
 * `代`（2026-10-13 用户实报「AI 改了中栏开着的文件，界面一点动静都没有」）：中栏的取数是
 * **一次性**的（`BinaryView` 的 effect 只依赖 `path`，`path` 不变就永不重读）。要让用户点了带
 * 圆点的 tab 之后看到盘上那份新的，就得让**同一个 path**也判成「换了」——`代` 就是这个会变的值
 * （`session-edits.ts` 的 `当前重载代`，点 tab 时 +1）。重挂 ⇒ 视图重读，与「存成功后回预览」
 * 走的是同一条机制，不新造刷新逻辑。⚠️ 它**只**该由用户点击推进（不自动重读），免得把编辑到
 * 一半的草稿冲掉——这也是 `save` 故意不进比较器的那条理由（见 prop 上注释）。
 */
function 还是同一份(a: 中栏内容 | undefined, b: 中栏内容 | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  if (a.kind === "view" && b.kind === "view")
    return a.Component === b.Component && a.path === b.path && a.代 === b.代
  if (a.kind === "degraded" && b.kind === "degraded") return a.reason === b.reason && a.name === b.name
  return false
}

/** 路径的末段（文件名）。两种分隔符都认：清单是 `/`，服务端原样给的可能是 `\`（win32）。 */
function 末段(path: string) {
  return path.split(/[\\/]/).pop() ?? path
}

export function CenterContent(props: ParentProps<CenterContentProps>) {
  const center = useCenterTabs()
  const [内容, set内容] = createSignal<中栏内容 | undefined>(undefined, { equals: 还是同一份 })

  const 栏 = () => center.pane(props.pane ?? 0)

  /**
   * 本内容区所在栏的可见性（030 FR-016）：右栏收起时节点仍在但 `display:none`，
   * 分屏变化也不会卸载视图 —— 由这里把「哪一栏 / 是否分屏 / 可不可见」交给视图，
   * 让文档语音在分屏变化或栏隐藏时取消录音/在途校对（不是等卸载）。
   */
  const 栏位 = () => props.pane ?? 0
  const 栏可见 = () => 栏位() === 0 || center.split()
  const 栏可见性 = {
    pane: 栏位,
    split: () => center.split(),
    visible: 栏可见,
  }

  createEffect(() => {
    const 本栏 = 栏()
    const key = 本栏.active
    const tab = key ? 本栏.tabs.find((candidate) => contentTabKey(candidate) === key) : undefined

    if (!tab) {
      set内容(undefined)
      return
    }

    /**
     * 这一份被要求重读了几次（`session-edits.ts`，用户点带圆点的 tab 时 +1）。**必须在这里同步读**：
     * 下面的 `load().then(...)` 是**异步回调**，在它里面读信号**不进依赖图**（Solid 的动态作用域
     * 只在 effect 同步执行期间跟踪）⇒ 这样写「重载」会**静默失效**（点了没反应），而且三层测试
     * 全绿也抓不到——所以本文件在 `center-content.test.tsx` 里有一条专门钉它的用例。
     */
    const 代 = 当前重载代(tab.path)

    // `case://` 不是文件：先认前缀。`extensionOf` 会从材料路径的末段取出**真实扩展名**
    // （`case://…/话单.xlsx` ⇒ `.xlsx`），而 `.xls/.xlsx/.csv` 是**已注册**的表格视图扩展名
    // ——不先认前缀，它就会被表格视图认领、打开**错的视图**（不是「没人认领」的降级档）。
    // ⚠️ 这一支必须**在 `extensionOf` 之前**：挪到后面，案件 tab 会按扩展名打开错的视图。
    // 认得出前缀、解不出段：这是**坏路径**，与「这份文件看不了」同一档呈现。
    if (是案件路径(tab.path)) {
      if (解析案件路径(tab.path)) {
        // 复用 `view` 这一档（裁定 4）：比较器按 `Component`（恒为 `CaseView`）＋ `path` ＋ `代`
        // 判「还是同一份」，换案件路径照旧重挂，一字不用改。
        set内容({ kind: "view", Component: CaseView, path: tab.path, 代 })
        return
      }
      set内容({ kind: "degraded", reason: "unsupported", name: tab.title })
      return
    }

    const extension = extensionOf(tab.path)
    const load = extension ? props.registry.resolve(extension) : undefined

    if (!load) {
      // 没人认领这个格式（未知扩展名，或者干脆没有扩展名）。**不白屏**：内容区当场给出
      // 降级提示，且说得出是哪个文件——这一步没有 chunk 要等，同步给（T015 / FR-007）。
      set内容({ kind: "degraded", reason: "unsupported", name: tab.title })
      return
    }

    // 视图是**懒加载**的（注册表存的是 `load: () => Promise<组件>`），拿到它要等一个 chunk。
    // 结果可能**迟到**：用户等不及已经切走了。`alive` 在 effect 重跑 / 组件卸载时被 Solid 置否，
    // 迟到的结果就此丢弃——否则上一个文件的组件会盖掉后选中的文件。
    let alive = true
    let 计时器: ReturnType<typeof setTimeout> | undefined
    onCleanup(() => {
      alive = false
      clearTimeout(计时器)
    })

    /**
     * 没等到 chunk 就收手（失败到点 / 干脆悬着不回来都走这条）。
     *
     * 收手清空是不能省的：留着旧文件会让民警对着「卷宗.pdf」这个标题看立项书的内容。
     * 但**只是收手还不够**——tab 还开着，内容区得说清这一回是「预览组件没到位」，
     * 与「这个文件坏了」分开说（两者对民警是两件事）。
     */
    const 收手 = () => {
      if (alive) set内容({ kind: "degraded", reason: "load-failed", name: tab.title })
    }
    计时器 = setTimeout(收手, 加载上界)

    // 加载期间**不清空**旧视图：一清空，下面那层就会把调用方的路由页翻出来闪一下。这个空档只有
    // 一次 chunk 拉取那么长（同一类格式还只在首次进入时拉），但闪一下的观感像是「点错了」。
    // 视图组件自己管「内容读取中」那一档（`BinaryView` 的 pending 态），这里只管 chunk 这一小段。
    void load().then(
      (Component) => {
        clearTimeout(计时器)
        // 到点收过手之后 chunk 才回来：照样把内容补上——那个提示说的是「不再干等」，
        // 不是「这次一定看不了」。晚到的比永远不到强。
        // `代` 是 effect 顶上同步读下来的那一份（在异步回调里读信号不进依赖图，见那里的注释）。
        if (alive) set内容({ kind: "view", Component, path: tab.path, 代 })
      },
      () => {
        // 失败与悬挂在这里合流：对民警是同一件事——**预览组件没到位**，说法也只该有一种。
        clearTimeout(计时器)
        收手()
      },
    )
  })

  /**
   * 页面此刻露不露。省略 `pageVisible` 即恒真（与引入这个 prop 之前逐字同行为）。
   * 读一次 props 就够了——调用方传的是 getter，Solid 会把这条访问挂进依赖图。
   */
  const 露页 = () => props.pageVisible ?? true

  return (
    <PaneVisibilityContext.Provider value={栏可见性}>
      <>
        {/*
        页面**常驻**，不看它时只把它藏起来（`display:none`），而不是从树上摘掉。
        生产里 `children` 是上游路由页面，卸载重挂会丢掉整页状态（滚动位置、已取的数据、表单填写）。
        可见时用 `contents` 而非 `block`：不引入多余盒，页面仍是中栏原本的 flex 子项。

        三档，优先级从上到下（与上面 `中栏内容` 那段注释同一套判据，别在别处再写一份）：
        ① tab 开着（含降级提示）⇒ 藏页面，由内容区说话（否则未知格式看起来像「点错了」）；
        ② 没 tab 且 `露页()` ⇒ 露页面 —— 这是引入 `pageVisible` 之前的唯一形态；
        ③ 没 tab 且 `!露页()` ⇒ 页面不露，交 `empty`（会话路由下中栏让位给右栏，见 prop 上注释）。
      */}
      <div data-slot="center-page" style={{ display: 内容() || !露页() ? "none" : "contents" }}>
        {props.children}
      </div>
      <Show when={!内容() && !露页()}>{props.empty}</Show>
      <Show when={内容()} keyed>
        {(current) =>
          current.kind === "view" ? (
            // 案件视图与文件视图共用 `view` 这一档（见 `中栏内容` 的注释）；靠**组件身份**分开：
            // 案件那一支挂的是本文件 import 进来的 `CaseView`；它不收 `load` / `save`，
            // 只收 `api` 与冲突清单直读 `.conflicts.json` 用的透传读文件 `读文件`。
            current.Component === CaseView ? (
              // 档案页 / 关系图的跳转在这一层落地：`CaseView` 自己不读 context（见它的注释），
              // 由这里把「开一条新 tab」的出口传下去。模块沿用当前值（同一场分析不该跳模块），
              // 栏默认沿用当前激活栏（在右栏点开的，新 tab 也开在右栏）。
              //
              // `选项.另一栏`：关系图的「打开档案」在分屏时要并排看，新 tab 去**另一栏**——
              // 关系图原地留着，用户不必来回切 tab。判「另一栏」按**本内容区挂在哪栏**
              // （`props.pane`），不按受焦栏：受焦态依赖鼠标最后点过哪，图在哪栏是确定的。
              // 未分屏时回落成原行为（右栏本来就藏起来了）。
              <CaseView
                path={current.path}
                api={props.caseApi}
                读文件={props.load}
                去会话={props.去会话}
                open={(输入, 选项) => {
                  const 本栏 = props.pane ?? 0
                  const 目标栏 =
                    选项?.另一栏 === true && center.split() ? (本栏 === 0 ? 1 : 0) : center.activePane()
                  center.open({ module: center.module() ?? "project", title: 输入.title, path: 输入.path }, 目标栏)
                }}
              />
            ) : (
              <Dynamic
                component={current.Component}
                path={current.path}
                load={props.load}
                save={props.save}
                // 文件视图里的相对链接（渲染器已解成项目内路径）：按**末段**作标题开一张新 tab。
                // 模块沿用当前值，与 `CaseView` 那条跳转同一口径（同一场分析不该跳模块）。
                onOpenRelative={(路径) =>
                  center.open({ module: center.module() ?? "project", title: 末段(路径), path: 路径 })
                }
              />
            )
          ) : (
            <DegradedView reason={current.reason} name={current.name} />
          )
        }
      </Show>
      </>
    </PaneVisibilityContext.Provider>
  )
}
