/**
 * 首页 · 案件概览（US1「打开案子就看到家底」）。
 *
 * 只做一件事：把项目里的 `01-展示区/案件索引.md` 渲染成首页正文，并把四件事说清楚——
 * 还没有索引 / 读不到 / 正在读 / 就绪。索引正文复用文件预览那套 Markdown 渲染器
 * （`.md` 的元素级样式由它写入 `data-format="markdown"`），所以这里**不新造渲染轮子**。
 *
 * 边界（契约 `019-case-staff-phase2/contracts/frontend-seams.md` §4）：
 * - **不读 context**：`useServer()` / `useTabs()` 都不许出现在本文件。取数（`load`）与打开
 *   链接（`onOpen`）都由调用方注入；项目清单走**模块级信号** `projectFiles`（不是 context）。
 * - **只读**：全程零写请求。
 * - 重读只由 `props.projectId` / `props.索引存在` 变化触发；「首页重新可见」若需要，由
 *   `WorkspaceEntry` 接线时另加可选 prop，本组件不预留投机口子。
 *
 * 竞态：取数迟到回包与渲染迟到都由令牌作废（`LEARNINGS #008-03`）——快速换项目时，
 * 先发的那一趟不许把新项目的内容盖回去。
 */
import { createEffect, createSignal, onCleanup, untrack } from "solid-js"
import type { LoadFileContent } from "@/center/file-content"
import { resolveOpen, 清单含 } from "@/center/open-relative"
import { 造Markdown渲染器 } from "@/center/views/richtext-view"
import { projectFiles } from "@/project/project-files"

/** 案件索引在项目内的固定位置（调用方、校验脚本、本组件共用这一条字面路径）。 */
export const 索引路径 = "01-展示区/案件索引.md"

/**
 * 首次生成前索引是占位表，里面一定有「数据基准 —」这一行
 * （与 `validate_case.INDEX_PLACEHOLDER_RE` 同一形态；两侧各存一份，测试各钉一条）。
 * 命中即按「还没有生成索引」处理：占位表不是真实数据，不能当结论展示（spec Edge Case）。
 */
const 占位标记 = /数据基准\s+—/

/** 四态互斥；取值逐字进 `data-state`（测试与 `WorkspaceEntry` 共用）。 */
export type CaseOverviewState = "不存在" | "读取失败" | "待载入" | "就绪"

/**
 * 「这个项目是不是案件项目」——**唯一判据**（`WorkspaceEntry` 的首页槽与右栏快捷动作共用，
 * 后者在 `ai-session/ai-session-slot.tsx` 接线）。
 *
 * 清单未取回（`undefined`）时返回 `false`：那一刻既判不了「是」也判不了「否」，
 * 调用方据此保持上游原样（不闪、不误判）。
 */
export function 是案件项目(清单?: readonly string[]): boolean {
  if (清单 === undefined) return false
  return 清单含(清单, "案件信息.md")
}

export interface CaseOverviewProps {
  /** 当前项目 id；变化即重读一次索引。 */
  projectId: string
  /** 清单里有没有 `索引路径`（由调用方用 `projectFiles()` 算出）。 */
  索引存在: boolean
  /** 取文件内容；省略 ⇒ 停在「读取失败（没有取数出口）」，不无限转圈。 */
  load?: LoadFileContent
  /** 索引里的相对链接经 `resolveOpen` 判据通过后打开（参数是项目内路径）。 */
  onOpen?: (项目内路径: string) => void
}

/** 非就绪态的一句话。不存在 / 读取失败都要给出下一步怎么办，不静默留白。 */
function 提示语(状态: CaseOverviewState, 原因: string, 渲染失败: boolean): string {
  if (状态 === "不存在") return "这个案子还没有生成索引。在左栏点「刷新索引」后，再回到首页看看。"
  if (状态 === "读取失败") {
    // 渲染失败与「读不到」是两件事：前者内容已经到了、只是排版炸了，不该再报一遍
    // 「索引读取失败：<路径>」，否则拼出两句「可以先看左栏文件树」。
    if (渲染失败) return "索引渲染失败，可以先看左栏文件树。"
    return `索引读取失败：${索引路径}${原因 === "" ? "" : `（${原因}）`}。可以先看左栏文件树。`
  }
  return "正在读取索引…"
}

export function CaseOverview(props: CaseOverviewProps) {
  const [状态, set状态] = createSignal<CaseOverviewState>(props.索引存在 ? "待载入" : "不存在")
  const [原因, set原因] = createSignal("")
  /** 这一档「读取失败」是不是排版（marked）炸了——决定提示语走独立一句话。 */
  const [渲染失败, set渲染失败] = createSignal(false)
  const [正文, set正文] = createSignal("")
  let 宿主!: HTMLDivElement
  /** 取数令牌：换项目 / 换索引存在性时作废旧回包。 */
  let 取数令牌 = 0
  /** 渲染令牌：换正文 / 卸载时作废迟到的渲染。 */
  let 渲染令牌 = 0
  /** 当前这份渲染持有的资源（图片 object URL 等），换内容 / 卸载时归还。 */
  let 待归还: (() => void) | undefined

  const 归还 = () => {
    // 先清空再调：清理函数本身若抛错，不至于让「待归还」永远指着一个已经还过的东西。
    const 持有 = 待归还
    待归还 = undefined
    if (!持有) return
    try {
      持有()
    } catch (错误) {
      // 清理函数是三方代码，它抛错不该把「换内容」本身搞砸。
      console.warn("[openhive] 案件概览的渲染清理抛错，已忽略", 错误)
    }
  }

  onCleanup(() => {
    取数令牌++
    渲染令牌++
    归还()
  })

  // 取数：只认 `projectId` / `索引存在` 两个开关。`load` 显式 untrack——调用方每次 render
  // 可能给一个新的函数身份，那不该被计入依赖（否则每帧重读一遍，不报错、只是变慢）。
  createEffect(() => {
    void props.projectId
    const 索引存在 = props.索引存在
    const load = untrack(() => props.load)
    const 这次 = ++取数令牌
    const 还在 = () => 这次 === 取数令牌

    set原因("")
    set渲染失败(false)
    if (!索引存在) {
      set状态("不存在")
      return
    }
    if (!load) {
      set状态("读取失败")
      set原因("没有取数出口")
      return
    }
    set状态("待载入")
    void load(索引路径)
      .then((内容) => {
        if (!还在()) return
        if (内容 === undefined) {
          set状态("读取失败")
          set原因("读不到这份文件")
          return
        }
        if (内容.type !== "text") {
          set状态("读取失败")
          set原因("索引不是文本文件")
          return
        }
        if (占位标记.test(内容.content)) {
          set状态("不存在")
          return
        }
        set正文(内容.content)
        set状态("就绪")
      })
      .catch(() => {
        if (!还在()) return
        set状态("读取失败")
        set原因("读取时出了错")
      })
  })

  // 呈现：非就绪态**不挂渲染器**，先收干净容器再写一句提示；就绪态交给 Markdown 渲染器
  // 就地写 DOM。容器就是根节点（`data-state` 在它身上，始终可观测）。
  createEffect(() => {
    const 状态值 = 状态()
    const 原因值 = 原因()
    const 渲染失败值 = 渲染失败()
    const 正文值 = 正文()
    const 容器 = 宿主
    const 这次 = ++渲染令牌
    const 还在 = () => 这次 === 渲染令牌

    // 下一轮 / 卸载前先作废迟到的渲染，并归还它占的资源。
    onCleanup(() => {
      if (这次 === 渲染令牌) 渲染令牌++
      归还()
    })

    if (!容器) return
    容器.replaceChildren()
    // 上一轮若渲染过 Markdown，`data-format` 会留在宿主上（`BinaryView` 同族的坑）：
    // 提示语不是 Markdown，别让它继承 `.md` 的元素级样式。
    delete 容器.dataset.format

    if (状态值 !== "就绪") {
      容器.textContent = 提示语(状态值, 原因值, 渲染失败值)
      return
    }

    void (async () => {
      try {
        const 清理 = await 造Markdown渲染器({
          path: 索引路径,
          load: untrack(() => props.load),
          onOpenRelative: (路径) => {
            // 渲染器交来的**已是解出的项目根相对路径**（`引用路径(索引路径, href)` 的结果，
            // 见 T006 的 `richtext-view.tsx`）。所以这里的基准是**项目根**（`""`）——
            // 若照契约 §4.3 的字面传 `索引路径`，会把 `材料/x.md` 再拼一层 `01-展示区/`
            // ⇒ 清单闸永远拒、合法链接打不开（2026-11-29 实测）。以 `""` 为基准时这一步
            // 是**恒等映射**（正是契约 §2 想要的那条），`resolveOpen` 真正要做的只剩清单闸：
            // 不存在 / 目录不跳，与文件预览共用同一判据，而不是两处各自信任。
            const 目标 = resolveOpen("", 路径, projectFiles() ?? [])
            if (目标) untrack(() => props.onOpen)?.(目标)
          },
        })(new TextEncoder().encode(正文值), 容器)
        if (!还在()) {
          // 迟到的这一份（或卸载后才到点的）：它自己占的资源立刻还掉，不入「待归还」。
          清理?.()
          return
        }
        待归还 = 清理 ?? undefined
      } catch {
        if (!还在()) return
        // 渲染器可能写了一半才抛：残片不跟提示同屏。
        容器.replaceChildren()
        set渲染失败(true)
        set状态("读取失败")
        set原因("")
      }
    })()
  })

  return (
    <div
      data-component="case-overview"
      data-state={状态()}
      class="w-full min-h-0 overflow-auto p-4 select-text"
      ref={宿主}
    />
  )
}
