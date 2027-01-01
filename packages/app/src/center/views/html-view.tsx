import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { Dynamic, Portal } from "solid-js/web"
import { 发到会话 } from "@/center/ask-ai"
import { 匹配可编辑文档目标, 派发文档插入 } from "@/center/document-drop"
import { DegradedView } from "@/center/degraded-view"
import { decodeBytes } from "@/center/file-content"
import type { ViewProps } from "@/center/view-registry"
import { 加载代码编辑器, type CodeEditorComponent, type CodeEditorLoader } from "./code-view"
import {
  追加桥接脚本,
  匹配输入框,
  落在输入框,
  解析桥接消息,
  解析悬停消息,
  解析松手消息,
} from "./html-selection-bridge"

export interface HtmlViewProps extends ViewProps {
  /** 源码模式的编辑器加载器。留这个口子同 `code-view`：真编辑器要 worker + 高亮器，happy-dom 里跑不起来。 */
  editor?: CodeEditorLoader
}

/** 路径的最后一段。`\` 也认——同一条路径在 Windows 侧可能带着反斜杠过来。 */
const 文件名 = (path: string) => path.split(/[\\/]/).pop() || path

/** 服务端按 UTF-8 可解性判 text / binary，故这里也按 UTF-8 解——解不出的字节落成替换字符。 */
const 解码 = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

type 状态 =
  | { kind: "loading" }
  | { kind: "ready"; html: string }
  | { kind: "empty" }
  | { kind: "failed" }

/**
 * HTML 预览视图（2026-10-30）：把 `.html` / `.htm` **渲染成网页**，另给「预览 / 源码」切换。
 *
 * 从代码视图分出来的理由：代码视图只显示「这是代码文件」+ 一个打开编辑器的按钮，
 * 对网页文件来说等于什么都没看到——民警要的是页面本身，不是源码。
 *
 * **安全线**：页面里的脚本允许执行，但只能在一个 `sandbox="allow-scripts"` 的 iframe 里。
 * 不给 `allow-same-origin`——加了它，不可信页面就拿到了应用的来源，能读 cookie、碰宿主 DOM，
 * 沙箱等于不存在（文件内容是不可信输入：卷宗可能来自别的单位、别的系统）。
 *
 * **已知缺口（本轮不做）**：只支持单文件自包含的 HTML——`<img src="同目录/图.png">` 这类相对
 * 资源在 `srcdoc` 里没有基地址，加载不到；外链点了不跳（没有 `allow-top-navigation` /
 * `allow-popups`）；页面仍可向外部发请求（没有 `Content-Security-Policy` 兜底）。
 */
export const HtmlView = (props: HtmlViewProps) => {
  const [状态, set状态] = createSignal<状态>({ kind: "loading" })
  /** 预览 / 源码二选一。**按文件重置**：上一份文件停在源码模式不该带到下一份（见下方 effect）。 */
  const [看源码, set看源码] = createSignal(false)
  const [编辑器, set编辑器] = createSignal<CodeEditorComponent | undefined>(undefined)
  const [编辑器加载中, set编辑器加载中] = createSignal(false)
  const [编辑器加载失败, set编辑器加载失败] = createSignal(false)

  /**
   * 预览 iframe 里起拖后的「拖拽中」状态（原因与链路见 `html-selection-bridge.ts` 顶部）。
   * `文本` 是松手时要发的那段；`在框上` 只驱动遮罩光标。
   */
  const [拖拽文本, set拖拽文本] = createSignal<string>()
  const [在框上, set在框上] = createSignal(false)
  /** 落点是分屏里的可编辑 `.md/.txt` 文档编辑框时记录目标（用于插入与提示文案）。 */
  const [文档目标, set文档目标] = createSignal<HTMLTextAreaElement>()
  /** 指针在有效落点（右栏输入框或可编辑文档）上时，高亮层要画的矩形（父文档坐标）。 */
  const [目标框, set目标框] = createSignal<{ left: number; top: number; width: number; height: number }>()
  /**
   * 拖拽中的指针位置（父文档坐标）：驱动跟随指针的「复制」徽标。
   *
   * 为什么不交给 CSS `cursor: copy`：真栈实测（2026-12-01）按住拖动全程系统光标句柄都是
   * `arrow`——浏览器不采用遮罩上的 CSS 光标；`.md` 原生拖入那个带「+」的 copy 光标在取消
   * 原生拖放后也拿不回来。用户要的「鼠标下方的小图标」只能自己画。
   */
  const [指针, set指针] = createSignal<{ x: number; y: number }>()
  /** 认亲用：只认这个 iframe 发来的 message。 */
  let 预览框: HTMLIFrameElement | undefined

  /**
   * 竞态令牌：`path` 一变就作废**进行中的那次读取**（写法同 `code-view.tsx`）。
   *
   * 取内容是异步的，民警点开「甲.html」又立刻切到「乙.html」，那次读取会在换完文件之后才到点，
   * 把旧页面的正文挂到新文件名下——同一个壳上叫「上一份卷宗」的那类错。
   */
  let token = 0

  const 名字 = () => 文件名(props.path)
  /** 只有「已取到」这一档带着正文，单独取出来给渲染用——免得在 JSX 里对联合类型做断言。 */
  const 正文 = createMemo(() => {
    const 此刻 = 状态()
    return 此刻.kind === "ready" ? 此刻.html : undefined
  })

  createEffect(() => {
    // 两个 prop 都必须在 effect 里读：否则换 `path` 或换注入的 `load` 都不会触发重取（`#006-21`）。
    const path = props.path
    const load = props.load
    token++
    const mine = token

    // 「每打开一份文件都从预览开始」：不重置的话，从 `甲.html` 切到 `乙.html`
    // 会直接呈现乙的源码——而民警刚才看的明明是甲的网页。
    set看源码(false)
    set状态({ kind: "loading" })

    if (!load) {
      // 省略 `load` 是合法的注入形态（数据轴视图自带内容），但对文件视图等于没有内容来源。
      set状态({ kind: "empty" })
      return
    }

    void (async () => {
      try {
        const content = await load(path)
        if (mine !== token) return
        // 解不出字节（损坏的 base64）与「没取到」同属「没有内容可看」。
        const bytes = decodeBytes(content)
        if (!bytes) {
          set状态({ kind: "empty" })
          return
        }
        set状态({ kind: "ready", html: 解码(bytes) })
      } catch {
        if (mine !== token) return
        set状态({ kind: "failed" })
      }
    })()
  })

  // 卸载时同样作废：迟到的结果若还认为自己有效，会往一个没人再看的树上写状态。
  onCleanup(() => {
    token++
  })

  /**
   * 第一次切到源码时才加载编辑器（同 `code-view`：`@pierre/diffs` 拖着 worker / 高亮器，
   * 没理由为「可能永远不会点的切换」提前拉）。加载失败给 `load-failed`，可再点重试。
   */
  const 切到源码 = async () => {
    set看源码(true)
    if (编辑器() || 编辑器加载中()) return
    set编辑器加载中(true)
    set编辑器加载失败(false)
    try {
      const 组件 = await (props.editor ?? 加载代码编辑器)()
      // ⚠️ Solid 的 setter 见到函数会当成 updater：直接 `set编辑器(组件)` 会把组件当 updater
      //    调用、静默存不进去。包一层 `() => 组件` 才是「把组件本身存进去」。
      set编辑器(() => 组件)
    } catch {
      set编辑器加载失败(true)
    } finally {
      set编辑器加载中(false)
    }
  }

  /** 摘掉拖拽期的全局监听器。收尾的第一步——先断事件，再撤界面。 */
  const 摘监听 = () => {
    window.removeEventListener("mousemove", 移动, true)
    window.removeEventListener("mouseup", 松手, true)
    window.removeEventListener("keydown", 按键, true)
    window.removeEventListener("blur", 窗口失焦)
  }

  /** 收尾中标记：`mouseup` 与 `keydown` 可能连着来，只允许收尾一次。 */
  let 收尾中 = false

  /**
   * 结束一次拖拽（幂等）。
   *
   * ⚠️ **监听器立即摘、遮罩推到微任务再撤**：收尾常常发生在事件派发途中（window 上的
   * capture 监听），而 happy-dom 在派发中途摘 `Portal` 会抛内部错（真浏览器不抛，但也没有
   * 理由在派发中途改这层 DOM）。监听器先摘掉 ⇒ 那一小段时间里也不会重复收尾。
   *
   * @returns 这一次是否真的由本调用收尾（已收过尾 / 无拖拽 ⇒ `false`）。松手发送必须看它：
   * 两条松手路径（父文档 `mouseup`、iframe 松手消息）可能接连到达，只允许发一次。
   */
  const 收尾 = (): boolean => {
    if (拖拽文本() === undefined || 收尾中) return false
    收尾中 = true
    摘监听()
    queueMicrotask(() => {
      set拖拽文本(undefined)
      set在框上(false)
      set文档目标(undefined)
      set目标框(undefined)
      set指针(undefined)
      收尾中 = false
    })
    return true
  }

  /**
   * 指针位置变化：更新「在框上」与高亮层矩形。
   *
   * 两条来源都走这里：父文档自己的 `mousemove`（拖拽中可能只有零星几条）、iframe 转发的
   * 悬停坐标（真实 OS 拖拽下稳定约 50ms 一条，见 `html-selection-bridge.ts` 顶部）。
   * 矩形没变就不重复写信号——悬停消息 50ms 一条，没必要每一条都让高亮层重画。
   */
  const 更新目标 = (x: number, y: number) => {
    // 徽标全程跟随指针（框外也要有），所以先记位置，再判落点。
    set指针({ x, y })
    const 输入框 = 匹配输入框(x, y)
    if (输入框 !== undefined) {
      set在框上(true)
      set文档目标(undefined)
      记目标矩形(输入框.getBoundingClientRect())
      return
    }
    const 文档 = 匹配可编辑文档目标(x, y)
    if (文档 !== undefined) {
      set在框上(true)
      set文档目标(文档.元素)
      记目标矩形(文档.矩形)
      return
    }
    set在框上(false)
    set文档目标(undefined)
    set目标框(undefined)
  }

  const 记目标矩形 = (矩形: { left: number; top: number; width: number; height: number }) => {
    const 旧 = 目标框()
    if (
      旧 !== undefined &&
      旧.left === 矩形.left &&
      旧.top === 矩形.top &&
      旧.width === 矩形.width &&
      旧.height === 矩形.height
    ) {
      return
    }
    set目标框({ left: 矩形.left, top: 矩形.top, width: 矩形.width, height: 矩形.height })
  }

  const 移动 = (事件: MouseEvent) => {
    if (拖拽文本() === undefined) return
    更新目标(事件.clientX, 事件.clientY)
  }

  /** 松手：父文档自己的 `mouseup` 与 iframe 转发的松手坐标都走这里（只认这两个字段）。 */
  const 松手 = (坐标: Pick<MouseEvent, "clientX" | "clientY">) => {
    const 文本 = 拖拽文本()
    if (文本 === undefined) return
    const 落会话 = 落在输入框(坐标.clientX, 坐标.clientY)
    const 落文档 = 落会话 ? undefined : 匹配可编辑文档目标(坐标.clientX, 坐标.clientY)
    // 另一条松手路径已经收过尾 ⇒ 这次什么都不做（两条路径不重复发送）。
    if (!收尾()) return
    // 落在框外 ⇒ 静默取消；落在右栏会话框 ⇒ 走中栏「问 AI」的同一个出口；
    // 落在可编辑 .md/.txt 文档 ⇒ 派发插入事件，让目标视图走自己的「插入文本」链路。
    if (落会话) 发到会话(文本)
    else if (落文档 !== undefined) 派发文档插入(落文档.元素, 文本)
  }

  /**
   * 原生拖拽**没被取消**时的路径（`preventDefault()` 被环境忽略）：松手发的是落在遮罩上的
   * `drop`，不是 `mouseup`——必须接住它。`dragover` 同样要 `preventDefault()`，否则浏览器
   * 根本不允许 `drop` 落地。
   *
   * 松手的三条来源（iframe `mouseup` 转发 / 父文档 `mouseup` / 这里的 `drop`）互斥或幂等，
   * 由 `收尾()` 的返回值保证只发送一次。
   */
  const 遮罩落点 = (x: number, y: number) => {
    if (落在输入框(x, y)) return { kind: "会话" as const }
    const 文档 = 匹配可编辑文档目标(x, y)
    return 文档 === undefined ? undefined : { kind: "文档" as const, 元素: 文档.元素 }
  }

  const 拖过遮罩 = (事件: DragEvent) => {
    if (拖拽文本() === undefined) return
    事件.preventDefault()
    更新目标(事件.clientX, 事件.clientY)
    // 光标交给浏览器按落点画：有效落点上「+」（copy），其他「禁止」（none）。
    if (事件.dataTransfer) {
      事件.dataTransfer.dropEffect = 在框上() ? "copy" : "none"
    }
  }

  const 放上遮罩 = (事件: DragEvent) => {
    const 文本 = 拖拽文本()
    if (文本 === undefined) return
    事件.preventDefault()
    const 落点 = 遮罩落点(事件.clientX, 事件.clientY)
    if (!收尾()) return
    if (落点?.kind === "会话") 发到会话(文本)
    else if (落点?.kind === "文档") 派发文档插入(落点.元素, 文本)
  }

  const 按键 = (事件: KeyboardEvent) => {
    if (事件.key === "Escape") 收尾()
  }

  const 窗口失焦 = () => 收尾()

  /** iframe 里的桥脚本发来的消息（`html-selection-bridge.ts`）。 */
  const 收到消息 = (事件: MessageEvent) => {
    if (事件.source !== 预览框?.contentWindow) return
    // 松手坐标先认：iframe 内的坐标换算到父文档坐标，再走与 `window.mouseup`（`松手`）
    // **同一条**落点判定。为什么需要：真实 OS 拖拽下 `mouseup` 被派发给按下点所在的 iframe
    // 文档（隐式鼠标捕获），父文档收不到（见 `html-selection-bridge.ts` 顶部实测）。
    const 松手点 = 解析松手消息(事件.data)
    if (松手点 !== undefined) {
      const 框 = 预览框?.getBoundingClientRect()
      if (框) 松手({ clientX: 框.left + 松手点.x, clientY: 框.top + 松手点.y })
      return
    }
    // 拖拽中的指针位置：iframe 转发上来，换算到父文档坐标后驱动光标与输入框高亮。
    const 悬停点 = 解析悬停消息(事件.data)
    if (悬停点 !== undefined) {
      if (拖拽文本() === undefined) return
      const 框 = 预览框?.getBoundingClientRect()
      if (框) 更新目标(框.left + 悬停点.x, 框.top + 悬停点.y)
      return
    }
    const 文本 = 解析桥接消息(事件.data)
    if (文本 === undefined) return
    // 已在拖拽中就忽略重复消息，免得监听器挂两遍。
    if (拖拽文本() !== undefined) return
    收尾中 = false
    set拖拽文本(文本)
    set在框上(false)
    window.addEventListener("mousemove", 移动, true)
    window.addEventListener("mouseup", 松手, true)
    window.addEventListener("keydown", 按键, true)
    window.addEventListener("blur", 窗口失焦)
  }

  onMount(() => {
    window.addEventListener("message", 收到消息)
  })
  onCleanup(() => {
    window.removeEventListener("message", 收到消息)
    // 组件要走了：只摘全局监听器，遮罩随这棵树一起销毁（这里再改信号没有意义）。
    摘监听()
  })

  return (
    <div
      data-component="html-view"
      data-mode={看源码() ? "source" : "preview"}
      class="flex h-full w-full flex-col"
    >
      <div
        data-slot="html-toolbar"
        class="flex shrink-0 items-center justify-between gap-2 border-b border-v2-border-border-muted bg-v2-background-bg-layer-02 px-3 py-2"
      >
        {/* 文件名是**不可信输入**：走 `textContent`，永不进 HTML */}
        <span data-slot="html-name" class="truncate text-[13px] font-[440] text-v2-text-text-muted">
          {名字()}
        </span>
        <div class="flex shrink-0 items-center gap-1">
          <ButtonV2
            data-slot="html-tab-preview"
            variant="neutral"
            aria-pressed={!看源码()}
            onClick={() => set看源码(false)}
          >
            预览
          </ButtonV2>
          <ButtonV2
            data-slot="html-tab-source"
            variant="neutral"
            // 没有正文时切源码只能看到一个空编辑器，不如让这扇门关着。
            disabled={正文() === undefined}
            aria-pressed={看源码()}
            onClick={() => void 切到源码()}
          >
            源码
          </ButtonV2>
        </div>
      </div>

      <div class="min-h-0 flex-1">
        <Show when={!看源码()}>
          <Show when={正文()} keyed>
            {(html) => (
              /**
               * 只写 `allow-scripts` 这一个词：**不加** `allow-same-origin` / `allow-popups` /
               * `allow-modals` / `allow-top-navigation`（理由见组件头注释）。
               *
               * `srcdoc` 的正文仍**原样**交给浏览器（页面不能被净化 / 改写），只在末尾追加
               * 一段受信任的拖拽桥脚本（见 `html-selection-bridge.ts`：没有它，sandbox 的
               * opaque origin 会让父文档收不到任何跨文档 drag 事件）。
               */
              <iframe
                data-slot="html-preview"
                ref={(元素) => (预览框 = 元素)}
                title={名字()}
                sandbox="allow-scripts"
                referrerpolicy="no-referrer"
                srcdoc={追加桥接脚本(html)}
                class="h-full w-full border-0"
              />
            )}
          </Show>
        </Show>

        <Show when={看源码()}>
          <Show when={编辑器()} keyed>
            {(组件) => <Dynamic component={组件} name={名字()} contents={正文() ?? ""} />}
          </Show>
          <Show when={编辑器加载中()}>
            <p
              data-slot="html-source-loading"
              class="p-6 text-center text-[13px] font-[440] text-v2-text-text-muted"
            >
              正在加载源码视图…
            </p>
          </Show>
          <Show when={编辑器加载失败()}>
            <DegradedView reason="load-failed" name={名字()} />
          </Show>
        </Show>

        <Show when={状态().kind === "empty"}>
          <DegradedView reason="empty" name={名字()} />
        </Show>

        <Show when={状态().kind === "failed"}>
          <DegradedView reason="error" name={名字()} />
        </Show>
      </div>

      {/* 拖拽遮罩：桥脚本取消原生拖拽**成功**时接管 mousemove/mouseup；取消**不生效**时
          原生拖拽继续，松手是落在遮罩上的 `drop`（两条路径都接，见 `拖过遮罩` / `放上遮罩`）。
          走 `Portal` 到 `body`（同 `components/drag-shield.tsx`），任何祖先的
          `overflow:hidden` / `transform` 都裁不到它。 */}
      <Show when={拖拽文本() !== undefined}>
        <Portal mount={document.body}>
          <div
            data-slot="html-drag-shield"
            onDragOver={拖过遮罩}
            onDrop={放上遮罩}
            style={{
              position: "fixed",
              top: "0px",
              left: "0px",
              right: "0px",
              bottom: "0px",
              "z-index": "2147483647",
              cursor: 在框上() ? "copy" : "no-drop",
            }}
          />
        </Portal>
      </Show>

      {/* 跟随指针的「复制」徽标：系统光标在按住拖动期间不认 CSS `cursor: copy`（真栈实测
          句柄恒为 arrow），`.md` 原生拖入的 copy 光标也拿不回来——这里自己画一个。偏移 14px
          避开指针热点，`pointer-events-none` 不挡遮罩的落点判定。 */}
      <Show when={拖拽文本() !== undefined ? 指针() : undefined}>
        {(点) => (
          <Portal mount={document.body}>
            <div
              data-slot="html-drag-cursor"
              class="pointer-events-none fixed flex items-center gap-1 rounded-md border border-v2-border-border-muted bg-v2-background-bg-base/95 px-1.5 py-1 text-[12px] font-[440] text-v2-text-text-base shadow-md"
              style={{
                left: `${点().x + 14}px`,
                top: `${点().y + 14}px`,
                "z-index": "2147483646",
              }}
            >
              <svg
                class="h-3.5 w-3.5 shrink-0 text-v2-icon-icon-info"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              复制
            </div>
          </Portal>
        )}
      </Show>

      {/* 拖入输入框的高亮：与 `.md` 拖入（prompt-input 的 `drag === "active"` 虚线框）同一种
          视觉。指针位置由桥从 iframe 转发——真实 OS 拖拽下父文档收不到稳定的 `mousemove`。
          放在遮罩下面一层：遮罩透明，高亮可见；光标仍由遮罩决定。 */}
      <Show when={目标框()}>
        {(矩形) => (
          <Portal mount={document.body}>
            <div
              data-slot="html-drop-target"
              data-target-type={文档目标() !== undefined ? "document" : "session"}
              class="pointer-events-none grid place-items-center rounded-xl border border-dashed border-v2-icon-icon-info bg-v2-background-bg-base/90 text-[13px] font-[440] text-v2-text-text-base"
              style={{
                position: "fixed",
                left: `${矩形().left}px`,
                top: `${矩形().top}px`,
                width: `${矩形().width}px`,
                height: `${矩形().height}px`,
                "z-index": "2147483646",
              }}
            >
              {文档目标() !== undefined ? "松手插入到光标位置" : "松手放入会话"}
            </div>
          </Portal>
        )}
      </Show>
    </div>
  )
}
