import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Message, Part, Session } from "@opencode-ai/sdk/v2"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { FileComponentProvider } from "@opencode-ai/ui/context/file"
import { SessionTurn } from "@opencode-ai/session-ui/session-turn"
import { toaster } from "@opencode-ai/ui/toast"
import { createSignal, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { ToastRegion } from "@/utils/toast"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { 内容菜单 } from "@/center/content-menu"
import { 案件动作列表, type 案件动作定义 } from "@/project/case-actions"
import { SessionPanel, type SessionPanelData } from "./session-panel"
import { type 内建命令条 } from "./command-palette"
import { GENERIC_MODULE, type CapabilityManifest, type SkillCapability } from "./capabilities"
import { projectCapabilities } from "./projection"
import { 取最近回复, 发送失败提示, 发送到会话, 登记待预填, 订阅会话输入, 订阅最近回复 } from "./send-to-session"
import { 技能句子 } from "./skill-drop"
import type { VoiceRuntimeDeps } from "@/voice/support"
import type { ProofreadApi, ProofreadOutcome } from "@/voice/proofread-api"
import { createVoiceCaptureCoordinator, type VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import { DocumentVoice } from "@/center/views/richtext/voice-panel"
import type {
  ConflictChoice,
  MemoryApi,
  MemoryConflict,
  MemoryProposal,
} from "@/personal-memory/memory-api"
import { MemoryAlertEntryConnected } from "@/personal-memory/memory-alert-entry-connected"

/**
 * 右栏「最小可用会话」（T008 / FR-010 / DESIGN §4.7.5）。
 *
 * ## 这一条的第一件事是「证伪一个错觉」
 *
 * 计划 §② 的裁定 U1(c) 说右栏要**自挂一份 `DataProvider``**，理由那节写着「路由的 `DataProvider`
 * 是 `WorkspaceEntry` 的**后代**、不是祖先」。这是一条**推断**——推断要落地成**会红的对照**才算数
 * （`LEARNINGS #003-04`：推断落笔前先复现）。所以本文件的第一组就是那条对照：**不挂**时
 * `SessionTurn` 当场抛错（它 `useData()`，而 `createSimpleContext` 的 `use()` 在无 provider 时
 * `throw new Error("Data context must be used within a context provider")`）。
 *
 * ⚠️ 顺带记一笔：`SessionTurn` 只用**两个** provider——`useData()` 与 `useFileComponent()`。
 * `useI18n()` 不在此列：`@opencode-ai/ui/context/i18n` 的 `createContext` 带一份 `fallback`
 * （`locale: () => "en"`）⇒ **不挂也不抛**。夹具因此只需包 `FileComponentProvider`。
 */

/** 挂过的卸载函数，`afterEach` 里统一收（`LEARNINGS #005-03`：谁建的响应式作用域谁收）。 */
const 挂过的: Array<() => void> = []

afterEach(() => {
  // ⚠️ 顺序：**先 dispose、再清 body**。反过来的话 dispose 会去碰已经摘掉的节点。
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  // ⚠️ **模块级收件口**是另一件事：组件卸载会经 `onCleanup` 收回它，但那要有 `onCleanup`
  // 真的跑过。这里兜底一次，保证**下一条用例**不会站在上一条的收件口上（同 Task 1 那条口径）。
  订阅会话输入(undefined)
  // 反向读取口同一条纪律（2026-10-31）：右栏挂载时登记，卸载会收回；这里再兜底一次。
  订阅最近回复(undefined)
  // toast 的 store 是模块级 ⇒ 不清的话上一条的提示会残到下一条（同 file-tree 那条口径）。
  toaster.clear()
})

/** 挂一棵树，返回宿主（本文件所有判据都在它上面取）。 */
function 挂(内容: () => JSX.Element): HTMLElement {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(render(内容, 宿主))
  return 宿主
}

/**
 * 挂一棵树 ＋ **真 toast 区域**——要断提示，就得先把提示的落点挂起来（订阅者要先在）。
 * 配方见 `file-tree.test.tsx` 的 `挂带提示`：不 mock 任何模块，判据走 `showToast` → 真 toast 组件的真那条路。
 */
function 挂带提示(内容: () => JSX.Element): HTMLElement {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(render(() => <><ToastRegion v2={false} />{内容()}</>, 宿主))
  return 宿主
}

/** `FileComponentProvider` 要一个 `ValidComponent`；夹具塞个空组件即可（本文件不渲染文件）。 */
const 假文件 = () => <div data-component="fake-file" />

/**
 * 会话原语链上要的那几个 provider，**除 `DataProvider` 之外**全在这儿——
 * 它是被测项（右栏要不要自挂），不能被夹具预先满足，否则第一条对照就失去意义。
 *
 * 清单是**跑出来的**，不是猜的：先只挂 `FileComponentProvider`，红出 `useDialog`；
 * 补上 `DialogProvider` 才过。`useI18n()` 不在列表里——`ui/context/i18n` 的 `createContext`
 * 带 `fallback`（`locale: () => "en"`），不挂也不抛（`#004-13`：能一次解释掉全部现象的说法才是根因）。
 */
const 原语环境 = (内容: () => JSX.Element) => (
  // 025 T008：`SessionPanel` 自己也要 `useLanguage()`（语音错误的 toast 文案）⇒ Language 与它
  // 依赖的 Platform 成了**所有**挂载的前提（`LEARNINGS #005-27`：加挂载前提要改「谁挂它」）。
  // 早先只有语音那一组单独套；现在提到公共夹具里，免得两处各写一份（`LEARNINGS #002-06`）。
  <PlatformProvider value={语音假平台}>
    <LanguageProvider locale="en">
      <DialogProvider>
        <FileComponentProvider component={假文件}>{内容()}</FileComponentProvider>
      </DialogProvider>
    </LanguageProvider>
  </PlatformProvider>
)

// ── 夹具：最小可渲染的会话数据 ───────────────────────────────────────────────
// 形状照 `packages/app/src/context/global-sync/event-reducer.test.ts` 的仓库惯例写
// （`({…最小字段}) as Session`）——sdk 那两个类型字段多，逐字段填是给夹具加噪音。

// ⚠️ 这一条断言就地关掉，理由写在这儿（`lint:openhive` 的判据是「**本次新增/改动文件 0 命中**」）：
// 夹具只需要 `id` / `title` / `time` 三个字段，逐字段填是给夹具加噪音，且**上游给 `Session` 加一个
// 必填字段就红**——红的还是我们这条夹具。同族写法（同样触发这条规则、上游未关）见
// `context/global-sync/event-reducer.test.ts`。
//
// ⚠️ `oxlint-disable-next-line` **必须贴着断言那一行**（不是贴着 `const`）：Step 5 的 D1 给
// `造会话` 加了 `额外` 展开之后，这条命中的报告节点从左值那一行挪到了**断言表达式**那一行
// ——实测同一个文件、HEAD 版本 0 warnings、加了展开就 1 warning（`LEARNINGS #003-04`：
// 位置类的事落笔前先量）。贴在 `const` 上时它挡的是**前一行的隔壁**，看着像在关、其实没关。
const 造会话 = (id: string, title: string, 额外: Partial<Session> = {}) =>
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码；理由见上。
  ({ id, title, time: { created: 1, updated: 1 }, ...额外 }) as Session

/**
 * 造一条消息。
 *
 * ⚠️ 第二版才长出 `角色` 这个参数（缺陷修复那条线）。第一版把 `role` **写死成 `"user"`**
 * ⇒ 本文件全部既有用例喂的都是 user ⇒ 「喂一条 assistant 会怎样」**在测试里压根不存在**
 * （而生产里 `message[]` 是一场对话的两倍长：user 与 assistant 各占一半）。这正是那条缺陷
 * 能一路绿到真栈才现形的原因——`LEARNINGS #006-08` 的同型：**夹具喂给被测组件的那一支
 * 只覆盖了一半，另一支没有观测面**。默认值保持 `"user"`，既有 40 余条用例逐字不变。
 */
const 造消息 = (id: string, sessionID: string, 角色: Message["role"] = "user") =>
  ({
    id,
    sessionID,
    role: 角色,
    time: { created: 1 },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

const 造文本块 = (id: string, messageID: string, 文本: string) =>
  ({
    id,
    messageID,
    sessionID: "ses_1",
    type: "text",
    text: 文本,
  }) as Part

const 夹具数据 = (条数 = 1): SessionPanelData => ({
  session: [造会话("ses_1", "资金分析会话")],
  session_status: {},
  session_diff: {},
  message: {
    ses_1: Array.from({ length: 条数 }, (_, i) => 造消息(`msg_${i + 1}`, "ses_1")),
  },
  part: { msg_1: [造文本块("prt_1", "msg_1", "帮我看看这个账户")] },
  command: [],
})

/**
 * 一场**真实形状**的对话：`message[]` 里 user 与 assistant **各占一半**，交替落下。
 *
 * ⚠️ 上面那份 `夹具数据(条数)` 是「N 条全是 user」——它造不出这条缺陷（`LEARNINGS #006-08`：
 * 夹具绕开了那一支，于是那一支没有观测面）。上游 SSE 落的正是这一份形状：
 * 用户一问、助手一答，`message[]` 长度是**轮数的两倍**。真栈实测的现场是 4 轮 ⇒ `message[]` 8 条
 * ⇒ 屏上 8 格、其中 4 格是空壳（`session-turn` 的根 div 无条件渲染，见 `数容器` 的注释）。
 */
const 对话 = (轮数: number): SessionPanelData => {
  const 消息: Message[] = []
  const 块: Record<string, Part[]> = {}
  for (let i = 1; i <= 轮数; i++) {
    消息.push(造消息(`usr_${i}`, "ses_1", "user"), 造消息(`ast_${i}`, "ses_1", "assistant"))
    块[`usr_${i}`] = [造文本块(`prt_${i}`, `usr_${i}`, `第 ${i} 问`)]
  }
  return {
    session: [造会话("ses_1", "资金分析会话")],
    session_status: {},
    session_diff: {},
    message: { ses_1: 消息 },
    part: 块,
    command: [],
  }
}

/**
 * 一条 `reasoning`（思考）块。
 *
 * ⚠️ 上面两份夹具都**造不出这一支**：`夹具数据` / `对话` 的 part 表里只有 `text`
 * ⇒「思考要不要落屏」这件事**在测试里压根没有观测面**，这正是右栏把思考全文铺出来的缺陷
 * 能一路绿到用户肉眼报的原因（`LEARNINGS #006-08`：夹具绕开的那一支没有观测面）。
 * 形状照上游 SSE 落的：一条助手消息先落 `reasoning`、再落 `text`。
 */
const 造思考块 = (id: string, messageID: string, 文本: string) =>
  ({ id, messageID, sessionID: "ses_1", type: "reasoning", text: 文本 }) as Part

/**
 * 造一条**助手**消息（挂上 `parentID`）。
 *
 * ⚠️ `parentID` 不是装饰，是**必需的前提**：`session-turn.tsx:284` 用
 * `item.parentID === msg.id` 认领助手消息 ⇒ 不挂时助手那条**一个块都不渲染**，
 * 而症状是「夹具静默造出一个空助手」（观测面归零、断言恒空）。这正是本组第一版夹具
 * 踩到的坑——与 `LEARNINGS #006-08` 同族（夹具绕开那一支 ⇒ 那一支没有观测面）。
 * 既有夹具（`夹具数据` / `对话`）**都没有**这条：它们只数 turn 个数，用不到助手内容。
 */
const 造助手消息 = (id: string, parentID: string) =>
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码；理由同上。
  ({ ...造消息(id, "ses_1", "assistant"), parentID }) as Message

/**
 * 一轮「问 ＋ 答」，且**助手那条里带一段思考**（供「思考显示跟随全局设置」那组用）。
 */
const 带思考的对话 = (): SessionPanelData => ({
  session: [造会话("ses_1", "资金分析会话")],
  session_status: {},
  session_diff: {},
  message: { ses_1: [造消息("usr_1", "ses_1", "user"), 造助手消息("ast_1", "usr_1")] },
  part: {
    usr_1: [造文本块("prt_1", "usr_1", "帮我看看这个账户")],
    ast_1: [
      造思考块("prt_think_1", "ast_1", "先查流水，再比对 IP 归属地……这段是思考，不该铺满屏"),
      造文本块("prt_2", "ast_1", "结论：3 笔异常"),
    ],
  },
  command: [],
})

/** 当前会话里 `session-turn` 根节点的个数。 */
const 数turn = (宿主: HTMLElement) => 宿主.querySelectorAll('[data-component="session-turn"]').length

/**
 * 当前会话里**真装进了内容**的 turn 个数。
 *
 * ⚠️ 为什么要有第二个数量：`session-turn` 的根 div 是**无条件渲染**的
 * （`session-turn.tsx` 的 `return <div data-component="session-turn">…`），而里面那层
 * `[data-slot="session-turn-message-container"]` 走在 `<Show when={message()}>` 之下
 * ——`message()` 对非 user 消息恒为 `undefined`（同一文件两处 `msg.role !== "user"`）。
 * ⇒ **光数根节点分不出「4 格真的」与「8 格其中 4 格是空壳」**，那是这条缺陷的原始症状。
 * `数turn` 钉的是「渲染了几格」，`数容器` 钉的是「几格真的有东西」——两条都要。
 */
const 数容器 = (宿主: HTMLElement) =>
  宿主.querySelectorAll('[data-slot="session-turn-message-container"]').length

/**
 * 每格**实际渲的是哪条**消息（`session-turn.tsx` 在容器上写着 `data-message={message()!.id}`）。
 *
 * 比数个数更硬的一层：只数个数的话，「多渲了两格 assistant 空壳」与「漏渲了两格 user」
 * 在数字上**长得一样**（8 ＝ 6＋2 也 ＝ 6＋2）。列出 id 才能把两个方向分开。
 */
const 渲出的消息 = (宿主: HTMLElement) =>
  [...宿主.querySelectorAll('[data-slot="session-turn-message-container"]')].map((节点) =>
    节点.getAttribute("data-message"),
  )

/**
 * 往 Hero 的编辑器里打一段字。
 *
 * 走的是**真实那条链**（`index.tsx` 的 `onInput`）：`parsePromptInputV2Editor` 读 DOM
 * → `controller.onInput(...)` → 状态机。**不**绕过组件直接调 controller —— 那样测的是
 * 「controller 能用」（T007 已经证过），不是「右栏把它接上了」。
 *
 * 定义在**模块级**（T009 起两组用例都要用它）：留一份、别抄第二份——两处各写一遍
 * 「打字怎么打」就会在有人改一处时静默分家（`LEARNINGS #002-06` 的同型）。
 */
const 打字 = (宿主: HTMLElement, 串: string) => {
  const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
  if (!编辑器) throw new Error("没找到 Hero 输入的编辑器（`[data-component=\"prompt-input\"]`）")
  编辑器.textContent = 串
  编辑器.dispatchEvent(new Event("input", { bubbles: true }))
}

/** Hero 编辑器当下**真的**装着什么文字（读 DOM，不读 store）。 */
const 输入框里的话 = (宿主: HTMLElement) =>
  宿主.querySelector('[data-component="prompt-input"]')?.textContent ?? undefined

/**
 * 在 Hero 编辑器里按回车。
 *
 * 挂点就是 `打字` 用的那个编辑器：`index.tsx` 的 `onKeyDown` 在它身上，且弹层没开时
 * `controller.onKeyDown` 不消费这个键（用例都不打 `/`）。走的是真实那条链，与 `打字` 同理。
 *
 * 定义在**模块级**：提交组与自动跟随组都要用它（`LEARNINGS #002-06`——两处各写一遍
 * 「回车怎么按」，改一处就静默分家）。
 */
const 回车 = (宿主: HTMLElement) => {
  const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
  if (!编辑器) throw new Error("没找到 Hero 输入的编辑器（`[data-component=\"prompt-input\"]`）")
  编辑器.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
}

/** 让提交收尾那几条微任务跑完（`onSubmit` 里没有 `await`，只挂了 `.then` 与一处副作用）。 */
const 歇 = () => new Promise((r) => setTimeout(r, 0))

/** 指令卡行的卡（`data-slot="card"` 是共用语法的卡面）。 */
const 卡们 = (宿主: HTMLElement) => [...宿主.querySelectorAll<HTMLElement>('[data-slot="card"]')]

/**
 * 一份**四层都空**的投影，给不关心能力清单的用例用。
 *
 * `projection` 是**必填**的（理由同 `commands` 曾经那条：可选就等于「忘了传也没人红」，
 * 而忘传的表现是「右栏空着」，与「这个模块还没有 skill」在界面上分不开）。
 */
const 空投影 = projectCapabilities([], undefined)

/** 内建命令的夹具（形状照 `CommandOption` 里真读的那六项）。 */
const 内建夹具: 内建命令条[] = [
  { id: "session.new", title: "New session", slash: "new" },
  { id: "session.hidden", title: "没有 slash 的", slash: undefined },
]

/**
 * 带「内建命令」那一半的摆法。
 *
 * 本组件**取不到** `useCommand()`（测试里只裹 `DialogProvider` / `FileComponentProvider`），
 * 所以这两件由调用方供料——`执行` 传 spy，好让「选中内建 ⇒ 它被调用」这条判据有牙。
 */
const 摆右栏带命令 = (收到的: string[]) =>
  挂(() =>
    原语环境(() => (
      <SessionPanel
        data={夹具数据()}
        directory="/tmp/openhive-test"
        sessionID="ses_1"
        projection={空投影}
        斜杠内建命令={{ 选项: () => 内建夹具, 执行: (id) => void 收到的.push(id) }}
        模型控件={<button data-probe="模型控件">右栏这一颗</button>}
        showReasoningSummaries={false}
      />
    )),
  )

/**
 * 摆一棵右栏（默认一场会话）。**模块级**——hover 面那组与版面那组都要用，
 * 两处各写一遍「右栏怎么摆」就会在有人改一处时静默分家（`LEARNINGS #002-06`；本文件里
 * 同一条纪律的既有落点是 `打字` / `回车` / `数容器`）。
 *
 * 可选 `额外`：与 `SessionPanel` **同挂一棵树**的额外内容（中栏右键那条端到端用——让
 * `内容菜单` 与真 `SessionPanel` 在同一个模块域、同一棵树里），不传就照旧只摆右栏。
 */
const 摆右栏 = (额外?: () => JSX.Element) =>
  挂(() =>
    原语环境(() => (
      <>
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
        {额外?.()}
      </>
    )),
  )

/** 某个槽**自己**的 `className` 串（不是它的子孙的）。槽不在时**当场抛**，红会点名是哪个槽。 */
const 串 = (宿主: HTMLElement, 名: string) => {
  const 元素 = 宿主.querySelector<HTMLElement>(`[data-slot="${名}"]`)
  if (!元素) throw new Error(`没找到 [data-slot="${名}"]`)
  return 元素.className
}

/**
 * 把 `className` 串切成**类名集合**再断言。
 *
 * ⚠️ 为什么不能直接对串用 `toContain`：那是**子串**匹配，会被别的类名的**后缀**满足。实测
 * （2026-10-08，变异 M3）：把 `border-b` 从顶栏摘掉、只留颜色类，`expect(串).toContain("border-b")`
 * **照样绿**——因为 `border-v2-border-border-base` 的后半段 `border-base` 里就含 `border-b`。
 * 也就是说那条断言**从来没有钉住「有线」**，而它读起来完全像钉住了（`LEARNINGS #003-03` 第 ③ 类：
 * 变异全绿 ⇒ 要先怀疑断言，别先怀疑被测物）。
 */
const 类集 = (类串: string) => 类串.split(/\s+/)

describe("右栏会话的 `DataProvider`（FR-010 / 计划 §② 的那道接线）", () => {
  test("对照：`SessionTurn` 不挂 `DataProvider` 直接渲染 ⇒ 当场抛错", () => {
    // 这一条**不测产品码**，它测的是一条**事实**（也是 T008 的第一条 RED）：会话原语要
    // `DataProvider`，而中栏那份挂不到右栏。把它写成断言的理由是——它是「右栏为什么要自挂」
    // 的**唯一证据**，将来谁把 `DataProvider` 摘了，这条会先红（哨兵，`LEARNINGS #005-15`）。
    expect(() =>
      挂(() => 原语环境(() => <SessionTurn sessionID="ses_1" messageID="msg_1" />)),
    ).toThrow()
  })

  test("`SessionPanel` 自挂 `DataProvider` ⇒ 同样的 `SessionTurn` 渲染得出来", () => {
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

    expect(宿主.querySelectorAll('[data-component="session-turn"]').length).toBe(1)
  })
})

describe("消息流（FR-010）", () => {
  const 挂会话 = (data: SessionPanelData, sessionID = "ses_1") =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={data}
          directory="/tmp/openhive-test"
          sessionID={sessionID}
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

  test("条数跟着会话走：3 条消息 ⇒ 3 个 turn（不是恒一个）", () => {
    // 上一条只钉了「1 条 ⇒ 1 个」，**恒渲染一个 turn 也能过**。这一条才是把「跟着数据走」钉住的那条
    // ——两条一起才有牙（同 `#005-07`：一个约定写正反两面，别只写正向）。
    expect(数turn(挂会话(夹具数据(3)))).toBe(3)
  })

  test("空会话 ⇒ 一个 turn 都没有（不占位、不抛错）", () => {
    expect(数turn(挂会话({ ...夹具数据(), message: { ses_1: [] } }))).toBe(0)
  })

  test("每格 turn 外面包着一层「高度 auto ＋ 不许收缩」的盒子（「没有垂直滚动」的修复面）", () => {
    // ⚠️ **这条断的是结构，不是几何**——happy-dom 不跑布局，量不出「容器能不能滚」
    // （`LEARNINGS #005-07`：视觉约定在组件测试里只能退化成 class 串）。几何判据在真栈 E2E
    // 那条「turn 高度 ≠ 容器高 / 条数」。**但结构这条不是凑数的**：它是修复的**必需条件**，
    // 且是唯一能在单测里挡住回归的那个条件。
    //
    // 修的是什么（2026-10-08 真栈肉眼报，根因实测）：`SessionTurn` 自带
    // `[data-component="session-turn"]{height:100%}`，设计前提是**父层高度 auto**。而列表
    // （`[data-slot="session-turns"]`）是限高的 flex 容器 ⇒ turn 直接当它的 flex item 时，
    // `height:100%` 解析成**容器全高** ⇒ n 条 `flex-basis` 全等 ⇒ 被压成 `容器高 / n`
    // （实测 637÷6＝106.17、637÷3＝212.33，精确吻合）⇒ 长内容在格内滚（`content` 那条
    // `overflow-y:auto`）、外层 `scrollHeight` 恒等于 `clientHeight` ⇒ **永远没有滚动条**。
    // 包一层有两个作用，**实测缺一不可**（只治 `content` 那侧不够，turn 仍被压成 `容器高/n`）：
    // ① 它高度 auto ⇒ 内层 `height:100%` 相对它解析为 auto；② `shrink-0` 让它不被收缩。
    //
    // 变异（两条各自有牙）：去掉包层 ⇒ 父层变成列表本身（第一组断言红）；包层留着但去掉
    // `shrink-0` ⇒ 第二组断言红。
    const 格子 = [...挂会话(夹具数据(3)).querySelectorAll('[data-component="session-turn"]')]
    expect(格子.length).toBe(3)

    const 包层 = 格子.map((格) => 格.parentElement)
    // 父层存在、且**不是列表本身**（中间真的隔了一层）。
    // ⚠️ 读出来的是字符串 / `null`（原语）——别把节点当实得值，`toBeNull` 失败时打印 Solid
    // 节点会把整轮 `bun test` 挂哑（`LEARNINGS #005-01`）。
    expect(包层.map((层) => 层?.getAttribute("data-slot") ?? "（无 data-slot）")).toEqual([
      "（无 data-slot）",
      "（无 data-slot）",
      "（无 data-slot）",
    ])
    expect(包层.every((层) => 层?.classList.contains("shrink-0") === true)).toBe(true)
    // 对照：列表自己**不带** `shrink-0`——否则上面那条可能是在断一个恒真的东西。
    expect(
      挂会话(夹具数据(3)).querySelector('[data-slot="session-turns"]')?.classList.contains("shrink-0"),
    ).toBe(false)
  })

  test("每轮的内层滚动盒带上了 `!overflow-visible`（上游同款中和）：用户气泡被上一轮回复遮掉的那条", () => {
    // ⚠️ 与上一条同型：断的是**结构**，不是几何（happy-dom 不跑布局）。
    //
    // 修的是什么（2026-10-11 真栈实测定的根因，用户报「提交后自己的消息被上一轮的回复挡住一部分」）：
    // 思考行里那个 `TextReveal`（`travel={25}`）的 `leaving` span 静止态就带
    // `transform: translateY(25px)`（`ui/components/text-reveal.css` 那行），**挂在 track 下方 25px**
    // ⇒ 它把自己的 `scrollHeight` 从 20 撑到 45（实测 `rev sh=45 ch=20`）。
    // 这 25px 在 `overflow:visible` 的祖先链上畅通无阻，一路落到**本轮自己的**滚动盒
    // `[data-slot="session-turn-content"]`（`session-turn.css` 里写着 `overflow-y:auto`）
    // ⇒ 实测 `sh=143 ch=118 st=25`：滚动盒被拉到盒底，把**盒顶那 25px**（正是用户气泡的顶边）
    // 顶出盒外裁掉（实测气泡 `108..166` 而本轮盒顶 `133`）；屏幕上那块地方被上一轮占着。
    //
    // 修法＝把内层滚动盒中和掉，**本栏的滚动只由外层 `[data-slot="session-turns"]` 承担**。
    // 这不是我们的发明：`SessionTurn` 的契约就是「内层是滚动盒、调用方按需中和」，上游两处
    // 权威用法（`enterprise/routes/share/[shareID].tsx`、`session-ui/.../timeline-playground.stories.tsx`）
    // 都传 `content: "… !overflow-visible"`。本仓此前**有意不传**（理由写着「实测不需要」——
    // 那条理由的前提「内容不溢出」已被上面的实测推翻）。
    //
    // 判据的牙（变异）：把 `classes={{ content: "!overflow-visible" }}` 摘掉 ⇒ 本条红。
    // ⚠️ 它**只**能证明「类传下去了」，证明不了「滚动真的停了」——后者是几何，本机唯一能出事实的
    // 途径是真栈（本轮实测：加类前 `内 sh=143 st=25`、加类后 `内 sh=143 st=0` 且气泡回到 `133..191`）。
    // 真栈 E2E **今天自动不了**：它需要 `session-turn-thinking` 在场，而那需要真模型流式输出
    // （`e2e/real-stack/ai-session-real.spec.ts` 文件头已写明「本栈没有模型」）⇒ 记进缺口表。
    const 宿主 = 挂会话(夹具数据(3))
    const 内层 = [...宿主.querySelectorAll('[data-slot="session-turn-content"]')]
    expect(内层.length).toBe(3)
    expect(内层.map((盒) => 盒.classList.contains("!overflow-visible"))).toEqual([true, true, true])
    // 对照：外层列表自己**不带**——否则上面那条可能是在断一个恒真的东西。
    expect(
      宿主.querySelector('[data-slot="session-turns"]')?.classList.contains("!overflow-visible"),
    ).toBe(false)
  })

  test("别会话的消息不进这一栏（本栏只认传进来的 `sessionID`）", () => {
    // 「切换会话」的**底层性质**就靠这条钉着：同一份 data 里有两场会话，右栏只渲染当前那一场。
    // 若哪天实现改成「把所有 session 的消息拼起来」（或忘了按 id 取），这条会红。
    const 两场: SessionPanelData = {
      ...夹具数据(),
      session: [造会话("ses_1", "资金分析会话"), 造会话("ses_2", "话单分析会话")],
      message: { ses_1: [造消息("msg_1", "ses_1")], ses_2: [造消息("msg_9", "ses_2")] },
    }

    expect(数turn(挂会话(两场))).toBe(1)
    expect(数turn(挂会话(两场, "ses_2"))).toBe(1)
  })

  /**
   * 「展示过程」的**动态**那一半（T010 / FR-007 的出参）。
   *
   * 上面三条喂的都是**进栏那一刻的静态夹具**，所以「首屏渲染对了」就全绿——而「过程」这个词
   * 指的就是**后来才写进去的那些**：用户自己那条（乐观插入）、助手的回复与工具调用（SSE）。
   * 右栏手里那份 `data` 是一个**身份稳定**的 store（生产里是 `directory-sync.ts` 的 Proxy，
   * `server-session.ts` 的 `optimistic.add` 落的也是 `setData("message", …)`，SSE 走同一处）
   * ⇒ 判据是：**同一次挂载里**往 `data` 里再写一条，消息流当场长一个 turn。
   *
   * ⚠️ **这一条今天就是绿的，所以它是回归网，不是缺陷探测器**（`LEARNINGS #005-15`：
   * 「这条拦住了 X」要靠变异去证，不能靠「它看起来会红」）。它拦的是「有人把 `data`
   * 冻成一份快照 / 深拷贝一次」这一类改法——那时右栏**只显示进栏那一刻的历史**，新消息
   * 再也不出现，而本文件所有静态用例照旧全绿。冻快照那种改法本文件**造不出来**
   * （要么改产品码、要么改成断言一个别的机制），故不写变异，只如实标注它是回归网。
   */
  test("写了新消息就跟着长：往 `data` 里再加一条 ⇒ 当场多一个 turn（不重挂、不刷新）", () => {
    const [数据, 改数据] = createStore<SessionPanelData>(夹具数据(1))
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={数据}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

    expect(数turn(宿主)).toBe(1)

    改数据("message", "ses_1", (旧) => [...旧, 造消息("msg_2", "ses_1")])

    expect(数turn(宿主)).toBe(2)
  })
})

/**
 * 一「轮」＝ 一条 **user** 消息（缺陷修复 · 右栏空壳，2026-10-08 真栈上肉眼报出）。
 *
 * ## 症状与根因
 *
 * 真栈：一场 4 轮对话的右栏有 **8 格**，其中 4 格是**空壳**（无 `session-turn-message-container`）。
 * 根因是渲染那条 `<For>` 喂错了东西——它喂 `data.message[sessionID]` 的**每一条**
 * （user 与 assistant 各占一半），而 `SessionTurn` 只接受 user 的 id，根节点却无条件渲染。
 *
 * ## 这几条判据各自拦什么（变异能证的）
 *
 * - 把过滤摘掉（退回 `props.data.message[sessionID] ?? []`）⇒ ① 当场红成 **8 格 / 4 容器**、
 *   id 列成 `['usr_1','ast_1',…]`。⚠️ 这就是**修之前**那条代码，所以 ① 是缺陷探测器、不是回归网
 *   （`LEARNINGS #005-15`：这条要拿变异去证，不是靠「它看着会红」）。
 * - 把判据换成「只留最后一条」「按别的字段筛」这类**过度过滤** ⇒ ① 的 id 列短了，红。
 * - ② 是 ① 的**反向对照**（`LEARNINGS #005-07`）：只有 assistant 的会话必须 **0 格**。
 *   少了它，一个「恒留一格」的实现也能让 ① 过。
 *
 * ⚠️ `data-message` 这个锚点来自上游 `session-turn.tsx` 的容器元素，**不是我们加的**
 * （同 `#005-15`：注释别比断言强——这里的锚点是什么、不是什么是查过的）。
 */
describe("消息流：一「轮」＝ 一条 user 消息（缺陷修复 · 右栏空 turn）", () => {
  const 挂对话 = (data: SessionPanelData) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={data}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

  test("① 4 轮对话（4 user ＋ 4 assistant）⇒ 恰好 4 格，渲的是那 4 条 user，assistant 一条都不在", () => {
    const 宿主 = 挂对话(对话(4))

    expect(数turn(宿主)).toBe(4)
    expect(数容器(宿主)).toBe(4)
    expect(渲出的消息(宿主)).toEqual(["usr_1", "usr_2", "usr_3", "usr_4"])
  })

  test("② 对照：只有 assistant 的会话 ⇒ 一格都没有（防「恒留一格」也能过 ①）", () => {
    const 只有答: SessionPanelData = {
      ...对话(2),
      message: { ses_1: [造消息("ast_1", "ses_1", "assistant"), 造消息("ast_2", "ses_1", "assistant")] },
    }

    expect(数turn(挂对话(只有答))).toBe(0)
    expect(数容器(挂对话(只有答))).toBe(0)
  })

  test("③ 对照：全是 user（3 条）⇒ 3 格全装内容——筛的是 assistant，不是「把一半滤掉」", () => {
    // 上面两条合起来只证明「assistant 不进」。这一条说的是**另一半没被误伤**：
    // 一场只有 user 的会话（`夹具数据` 那份形状）必须一条不少地渲出来。
    const 宿主 = 挂对话(夹具数据(3))

    expect(数turn(宿主)).toBe(3)
    expect(数容器(宿主)).toBe(3)
  })
})

/**
 * 自动跟随底部（缺陷修复 · 2026-10-08 真栈肉眼报的）。
 *
 * 现场：**发完问题之后，AI 的回答不在视野里**，要用鼠标往上滚才看得见。根因是右栏这个滚动容器
 * （`session-panel.tsx` 的 `[data-slot="session-turns"]`）是个**裸 `overflow-y-auto`**，全仓在它上面
 * 没有任何自动滚动逻辑；上游会话页则一直有（`createAutoScroll` ＋ 虚拟化时间线的 `scrollToEnd`）。
 *
 * ⚠️ 判据是几何的，而 happy-dom **不跑布局**——`scrollHeight` / `clientHeight` / `scrollTop` 恒为 0
 * （`LEARNINGS #005-07` / `#006-15`：几何约定在 happy-dom 里量不出）。本组因此分两层下判：
 *
 * - **①② 断结构**：钉住「让几何判据能成立的两个前提」，各配一条变异。
 * ① `overflow-anchor: none` 是 `createAutoScroll` **在 `scrollRef` 真接上之后**才写上去的
 *    （`create-auto-scroll.tsx` 的 `createEffect` 里 `if (!el) return`）⇒ 它非空就等于
 *    「`ref={自动跟随.scrollRef}` 真接上了」。摘掉那个 `ref` ⇒ 本文件其余用例一条都不红
 *    （`#005-11`：接线只写不测，红不了），**只有这一条红**。
 * ② turn **不是**滚动容器的直接子元素——中间隔着一层内容包裹层。这不是排版癖好：`contentRef`
 *    必须是那个**随内容长高**的元素（`createResizeObserver` 观测它），而容器是 `flex-1`
 *    （高度确定）⇒ 把 `contentRef` 挂到容器上，容器在内容增长时**根本不会 resize**，
 *    自动跟随静默失效（`#006-15` 的同型：上游 CSS 的前提被自己的容器违背）。这一条钉住那个前提。
 *
 * - **③④ 断几何**：给容器装一副**假几何**（`装假几何`），让原语在 happy-dom 里真跑起来。
 *   假的是它拿来算的**输入**，不是它算的**东西**——原语的数学、以及提交那条真实链路
 *   （`打字` → 回车 → controller → `view.submit.onSubmit`）一行都没假（`#006-08`：某条支路在某个
 *   测试层里没有观测面时，是**给它开一个观测面**，不是把断言换弱）。
 *
 * ⚠️ ③④ **仍然观测不到**的那一半：「内容长高 ⇒ 自动跟随」（`ResizeObserver` 那条支路）。
 * 2026-10-08 实测（happy-dom 20.12.0）：`typeof ResizeObserver` **是 `function`**，但 `observe()`
 * 之后、动过 DOM 与几何之后，回调次数**恒为 0**——`#006-08` 那句「happy-dom 里 ResizeObserver
 * 不存在」在 20.12.0 上已不准，**不触发**才是事实（`#003-04`：数字与机制落笔前先复现）。
 * ⇒ 这一半只能靠真栈 E2E（`packages/app/e2e/real-stack/ai-session-real.spec.ts`）。本组**不假装**
 * 覆盖了它。
 */
describe("自动跟随底部（缺陷修复 · 2026-10-08 真栈肉眼报的）", () => {
  const 挂对话 = (data: SessionPanelData) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={data}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

  const 滚动容器 = (宿主: HTMLElement) => 宿主.querySelector<HTMLElement>('[data-slot="session-turns"]')
  const 内容包裹层 = (宿主: HTMLElement) =>
    宿主.querySelector<HTMLElement>('[data-slot="session-turns"] > [data-slot="session-turns-content"]')
  /** 断言断**布尔**：把 Solid 渲染过的节点当实得值，失败时 bun 的打印器会挂死（`LEARNINGS #005-01`）。 */
  const turn直接挂在容器下 = (宿主: HTMLElement) =>
    宿主.querySelector('[data-slot="session-turns"] > [data-component="session-turn"]') !== null

  test("① 滚动容器接上了自动滚动原语（`overflow-anchor: none` 是它自己写上去的）", () => {
    const 容器 = 滚动容器(挂对话(对话(1)))

    expect(容器?.style.overflowAnchor).toBe("none")
  })

  test("② turn 不直接挂在滚动容器下——中间那层才是 `contentRef`（容器自己不长高，观测它没用）", () => {
    const 宿主 = 挂对话(对话(2))

    expect(内容包裹层(宿主) !== null).toBe(true)
    expect(turn直接挂在容器下(宿主)).toBe(false)
  })

  // ── ③④ 的夹具 ──────────────────────────────────────────────────────────
  //
  // 与 `挂对话` 只差 `onSubmitPrompt`（③ 要真提交，④ 要「没接回调」那一支）。两处各自最小。
  const 挂提交对话 = (onSubmitPrompt?: (text: string) => Promise<boolean> | void) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onSubmitPrompt={onSubmitPrompt}
        />
      )),
    )

  const 取容器 = (宿主: HTMLElement) => {
    const 容器 = 滚动容器(宿主)
    if (!容器) throw new Error('没找到 `[data-slot="session-turns"]`（滚动容器换地方了？）')
    return 容器
  }

  /**
   * 给滚动容器装一副**假几何**。
   *
   * 只假三样读法：`scrollHeight` / `clientHeight` / `scrollTop`。`scrollTop` 的 setter **按真浏览器
   * 的语义夹进 `[0, 可滚量]`**——原语正是靠 `el.scrollTop = el.scrollHeight` 这个**越界赋值**来
   * 「到底」的（`create-auto-scroll.tsx` 的 `scrollToBottomNow`），不夹的话它的产物与真栈不同型。
   *
   * 开局在**最底**：真栈里首屏本来就在底部（下面那条前置的比较基准就是它）。
   */
  const 装假几何 = (容器: HTMLElement, 内容高: number, 视口高: number) => {
    const 可滚量 = Math.max(0, 内容高 - 视口高)
    let 位置 = 可滚量
    Object.defineProperty(容器, "scrollHeight", { get: () => 内容高, configurable: true })
    Object.defineProperty(容器, "clientHeight", { get: () => 视口高, configurable: true })
    Object.defineProperty(容器, "scrollTop", {
      get: () => 位置,
      set: (值: number) => {
        位置 = Math.min(Math.max(0, 值), 可滚量)
      },
      configurable: true,
    })
    return { 可滚量: () => 可滚量, 位置: () => 位置, 距底: () => 可滚量 - 位置 }
  }

  /**
   * 模拟「用户往上滚」：把容器挪到顶部，再派发一个**滚轮**事件。
   *
   * ⚠️ 为什么用滚轮，而**不**用真栈 E2E 那条写法（改 `scrollTop` 再派发 `scroll`）——
   * 原语里「用户往上滚」有**两个**入口：`handleWheel`（滚轮，直接 `stop()`）与 `handleScroll`
   * （滚动事件，要先过一道「这次滚动是不是我们自己干的」的判据）。那道判据是**时间窗 ＋ 数值**的：
   * `isAuto(el)` ＝「记账在 1500ms 内」**且** `|el.scrollTop - 记下的 maxScroll| < 2`。
   * 而本层里那个「记下的 maxScroll」**恰好是 0**：挂载时几何还是 0（happy-dom 不跑布局），原语
   * 内部那个 `on(options.working)` 副作用**却在 ref 接上之后才跑**（2026-10-08 探针实测：它跑了，
   * 且那一刻 `scrollHeight - clientHeight` ＝ 0 ⇒ 记账 0）。⇒ 我把 `scrollTop` 置 0 正落在它 ±2 里
   * ⇒ `handleScroll` 把这次置 0 认成「它自己刚滚到底」⇒ **当场把视野弹回底部**，`userScrolled`
   * 一直是假，用例会「绿得毫无观测力」。**这正是 `LEARNINGS #006-17` 记的那个坑**（上一轮在真栈
   * 上踩过一次，那次靠「等 2 秒让时间窗过期」绕开）。⇒ 本层改走**滚轮**：它是原语里专为「用户意图」
   * 设的入口，不经时间窗，确定、不需要 sleep。
   *
   * ⚠️ 真栈 E2E 那边用「改 `scrollTop` 再派发 `scroll`」是**对的**，别照抄这条改过去：那边几何是真的，
   * 记下的 maxScroll 与 0 必然不等（E2E ⑥ 的前置就在证明这一点）。
   */
  const 上滚 = (容器: HTMLElement) => {
    容器.scrollTop = 0
    容器.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }))
  }

  test("③ 用户滚上去之后再提交 ⇒ 视野回到底部（`resume()` 那一句的正解）", async () => {
    const 宿主 = 挂提交对话(async () => true)
    const 容器 = 取容器(宿主)
    const 尺 = 装假几何(容器, 1000, 400)

    上滚(容器)
    // 前置：**真的滚上去了**。少了这一条，「回到 0」在「本来就在底部」时也一样算过
    // （`#006-17`：先在**缺陷态**下证明那个破坏动作成立，否则这条用例对缺陷毫无观测力）。
    expect(尺.位置()).toBe(0)
    expect(尺.距底()).toBe(600)

    打字(宿主, "查一下这个账户的资金流向")
    回车(宿主)
    await 歇()

    expect(尺.距底()).toBe(0)
  })

  test("④ 对照：没接 `onSubmitPrompt` ⇒ 回车**不动视野**（触发条件是「交出去了」，与清空同一条判据）", async () => {
    const 宿主 = 挂提交对话()
    const 容器 = 取容器(宿主)
    const 尺 = 装假几何(容器, 1000, 400)

    上滚(容器)
    expect(尺.位置()).toBe(0)

    打字(宿主, "查一下这个账户的资金流向")
    回车(宿主)
    await 歇()

    // 一个字都没发出去 ⇒ 没有「新的」可看，把视野拽到底只是莫名其妙。
    // 这条同时是 ③ 的对照：它证明 ③ 里那次移动是**提交**带来的，不是「回车这个键」带来的。
    expect(尺.位置()).toBe(0)
    expect(输入框里的话(宿主)).toBe("查一下这个账户的资金流向")
  })
})

describe("会话行：新建与切换（FR-010 / 2026-10-07 裁定：做在右栏内）", () => {
  const 两场 = (): SessionPanelData => ({
    ...夹具数据(),
    session: [造会话("ses_1", "资金分析会话"), 造会话("ses_2", "话单分析会话")],
    message: { ses_1: [造消息("msg_1", "ses_1")], ses_2: [造消息("msg_9", "ses_2")] },
  })

  /** 造一次「点了哪个槽」。返回 `[宿主, 记下的动作]`。 */
  const 摆好 = (sessionID = "ses_1") => {
    const 事件: string[] = []
    /** 改名交出去的那一对，**成对记**——「改的是谁」与「改成什么」都要能分辨（夹具里两场不同 id）。 */
    const 改名过: Array<[string, string]> = []
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={两场()}
          directory="/tmp/openhive-test"
          sessionID={sessionID}
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onSelectSession={(id) => 事件.push(`切到 ${id}`)}
          onNewSession={() => 事件.push("新建")}
          onRenameSession={(id, title) => 改名过.push([id, title])}
        />
      )),
    )
    const 点 = (选择器: string) => {
      const 元素 = 宿主.querySelector<HTMLElement>(选择器)
      if (!元素) throw new Error(`没找到 ${选择器}`)
      元素.click()
    }
    return { 宿主, 事件, 改名过, 点 }
  }

  /**
   * 会话行里**直接子元素**的 `data-slot`，按 DOM 顺序。
   *
   * 只取直接子元素（`children`，不是 `querySelectorAll`）：`session-toggle` 里还嵌着
   * `session-current`，全量查会把它也数进来，顺序判据就被噪声淹了。
   */
  const 行里的槽 = (宿主: HTMLElement) =>
    [...(宿主.querySelector('[data-slot="session-row"]')?.children ?? [])].map((el) => el.getAttribute("data-slot"))

  /** 就地改名那个框（编辑态才有）。 */
  const 改名框 = (宿主: HTMLElement) =>
    宿主.querySelector<HTMLInputElement>('[data-slot="session-rename-input"]')

  /** 往改名框里打字。Solid 的 `onInput` 读 `event.currentTarget.value`。 */
  const 改打字 = (宿主: HTMLElement, 值: string) => {
    const el = 改名框(宿主)
    if (!el) throw new Error("改名框不在——这条用例的前提不成立（#004-14）")
    el.value = 值
    el.dispatchEvent(new Event("input", { bubbles: true }))
  }

  const 改敲 = (宿主: HTMLElement, key: string) => {
    const el = 改名框(宿主)
    if (!el) throw new Error("改名框不在——这条用例的前提不成立（#004-14）")
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
  }

  const 列出的会话 = (宿主: HTMLElement) =>
    [...宿主.querySelectorAll('[data-slot="session-option"]')].map((元素) => 元素.textContent)

  test("收起时：行上写着**当前**会话名，但不展开列表（也不占位）", () => {
    const { 宿主 } = 摆好()

    expect(宿主.querySelector('[data-slot="session-current"]')?.textContent).toContain("资金分析会话")
    expect(列出的会话(宿主)).toEqual([])
  })

  test("点 ▾ ⇒ 展开列出**全部**会话（含当前那条）", () => {
    const { 宿主, 点 } = 摆好()

    点('[data-slot="session-toggle"]')

    expect(列出的会话(宿主)).toEqual(["资金分析会话", "话单分析会话"])
  })

  test("点列表里的一条 ⇒ `onSelectSession` 收到**那一条**的 id（不是当前那条）", () => {
    // 钉的是「点到谁就切到谁」：夹具里第二条与第一条**不同名不同 id**，所以索引写错会红。
    const { 点, 事件, 宿主 } = 摆好()

    点('[data-slot="session-toggle"]')
    const 第二条 = 宿主.querySelectorAll<HTMLElement>('[data-slot="session-option"]')[1]
    第二条.click()

    expect(事件).toEqual(["切到 ses_2"])
  })

  /**
   * 2026-12-12 用户实报：「选择对应的会话后，下拉列表不收缩，让用户误认为还在跳转中」。
   * 期望是**选中即收**——不等跳转完成（`onSelectSession` 只负责把 id 交出去，导航由调用方做）。
   */
  test("点列表里的一条 ⇒ 列表**立即**收起（不用再点一次 ▾）", () => {
    const { 点, 宿主 } = 摆好()

    点('[data-slot="session-toggle"]')
    // 前置：真开着。少了这一条，「收起了」在一个从没展开过的实现上照样绿。
    expect(宿主.querySelectorAll('[data-slot="session-option"]').length).toBe(2)

    const 第二条 = 宿主.querySelectorAll<HTMLElement>('[data-slot="session-option"]')[1]
    第二条.click()

    // ⚠️ 断「不在」用**布尔比较**，不用 `toBeNull()`（`LEARNINGS #013-12`：happy-dom 里
    // `toBeNull()` 在元素存在时也通过过）。选项个数是第二条同等判据。
    expect(宿主.querySelector('[data-slot="session-list"]') === null).toBe(true)
    expect(宿主.querySelectorAll('[data-slot="session-option"]').length).toBe(0)
  })

  test("点「＋ 新会话」⇒ `onNewSession` 被调（且不误报成切换）", () => {
    const { 点, 事件 } = 摆好()

    点('[data-slot="session-new"]')

    expect(事件).toEqual(["新建"])
  })

  // ── 顶栏「重命名」（2026-10-09 用户下达）───────────────────────────────────────
  //
  // 用户的原话是「在『新会话』右侧、『导出』左侧添加『重命名』按钮，并实际实现其功能，
  // **与 1 中的功能一致，直接复用，不要重复造轮子**」。所以这一组只钉**本层真做的事**：
  // 那颗钮在**哪个位置**、点了进编辑态、编辑态里怎么退出来、交出去的是**哪一场**。
  // 编辑器本身的键盘语义（Enter / Escape / 失焦 / 空草稿 / 合成中）与请求那一半在
  // `session-rename.test.tsx` / `session-actions.test.ts` 里各钉一遍，**不在这里复写**
  // （`LEARNINGS #002-06`）。

  test("① 位置：`session-rename` 就在 `session-new` 与 `session-export` **之间**（顺序即整个行的槽序）", () => {
    const { 宿主 } = 摆好()

    // 断**整个**顺序而不是「它在不在」：只判在不在的话，把它插到「删除」后面也照样绿，
    // 而用户说的是「新会话右侧、导出左侧」——**位置**就是他要的那件事。
    expect(行里的槽(宿主)).toEqual([
      "session-toggle",
      "session-new",
      "session-rename",
      "session-export",
      "session-delete",
    ])
  })

  test("② 点它 ⇒ 当前会话名就地变成输入框，**预填着那一场的名字**", () => {
    const { 宿主, 点 } = 摆好("ses_2")

    点('[data-slot="session-rename"]')

    expect(改名框(宿主)?.value).toBe("话单分析会话")
  })

  /**
   * ⚠️ `<input>` 塞进 `<button>` 是**非法嵌套**（浏览器会把 DOM 拆开）⇒ 编辑态必须**换掉**
   * `session-toggle` 那颗钮，而不是往它里头加一条 `<Show>`。这条判据就是那句话本身：
   * 那个框**不在**任何 `<button>` 里。
   */
  test("③ 那个框**不在** `<button>` 里（`<button>` 里放 `<input>` 是非法嵌套，必须换结构）", () => {
    const { 宿主, 点 } = 摆好()

    点('[data-slot="session-rename"]')

    expect(改名框(宿主)?.closest("button") !== null).toBe(false)
  })

  test("④ 编辑态里按 Enter ⇒ `onRenameSession` 收到**当前那一场**与新名字，行退回展示态", () => {
    const { 宿主, 改名过, 点 } = 摆好("ses_2")

    点('[data-slot="session-rename"]')
    改打字(宿主, "话单分析（8·17）")
    改敲(宿主, "Enter")

    // 夹具里两场不同 id ⇒「改当前那场」与「改列表第一条」实得值分得开。
    expect(改名过).toEqual([["ses_2", "话单分析（8·17）"]])
    expect(改名框(宿主) === null).toBe(true)
    expect(宿主.querySelector('[data-slot="session-current"]')?.textContent?.trim()).toBe("话单分析会话")
  })

  test("⑤ 编辑态里按 Escape ⇒ 什么都不喊，行退回展示态、名字没变", () => {
    const { 宿主, 改名过, 点 } = 摆好()

    点('[data-slot="session-rename"]')
    改打字(宿主, "改到一半")
    改敲(宿主, "Escape")

    expect(改名过).toEqual([])
    expect(改名框(宿主) === null).toBe(true)
    expect(宿主.querySelector('[data-slot="session-current"]')?.textContent?.trim()).toBe("资金分析会话")
  })

  /** 编辑态里**不许**顺带把列表展开（`session-toggle` 那个动作跟着被换掉了，别让它漏出去）。 */
  test("⑥ 进编辑态不会顺手展开会话列表（toggle 那个动作跟着一起被换掉了）", () => {
    const { 宿主, 点 } = 摆好()

    点('[data-slot="session-rename"]')

    expect(列出的会话(宿主)).toEqual([])
  })

  // ── 视觉约定（节奏铁律 #2：happy-dom **无 CSS 引擎**，颜色量不出来，只能钉 `className` 串）──
  //
  // 「右栏的行底色 = `layer-01`，不是白」这条约定在本 feature **已有两处**断言
  // （`common-cards.test.tsx` / `context-cards.test.tsx` 各一条）。会话行是**第三处**，
  // 按 `LEARNINGS #005-07`「一个约定落 N 处就写 N 条」补齐——不是凑数：这条约定在这栏里
  // 是按「行」数的，少钉一处就等于把那一处留给下一个人随手改回白底（§4.7.1 给的理由：
  // 白卡片叠白底，`--v2-elevation-raised` 那点阴影**无处着力**，卡片与底面糊成一片）。
  //
  // ⚠️ 这条是**实现之后**补的（不是先红后绿）⇒ 它的牙靠**变异**证（摘成白底应当恰红一条）。
  test("会话行取 `layer-01`（与卡行同档），且**展开的列表**才是白底——两处底色必须不同", () => {
    const { 宿主, 点 } = 摆好()
    const 行 = 宿主.querySelector('[data-slot="session-row"]')!
    const 行串 = 行.className

    expect(行串).toContain("bg-v2-background-bg-layer-01")
    // 对照（同一条断言的反面）：行**不能**是白底。只写正向那条时，把行刷成白底也算过。
    expect(行串).not.toContain("bg-v2-background-bg-base")

    点('[data-slot="session-toggle"]')

    // 另半条对照：列表是**浮层**、取白底；与行不同色才叫「分层」。
    // 两条一起才有牙——反过来说，两处写成同一个色也能过其中任意一条。
    expect(宿主.querySelector('[data-slot="session-list"]')!.className).toContain("bg-v2-background-bg-base")
  })

  test("列表只列**顶层且未归档**的会话：子会话与已归档的不出现（筛法与 `session-actions.ts` 同一份）", () => {
    // 「列表里点得进去的那几场」与「删完该跳到哪一场」是**同一个判断**
    // （`session-actions.ts` 的 `可列出的会话`）。两处各写一遍，这两个集合就会分家
    // （`LEARNINGS #002-06`）——而右边那个集合今天**没有**筛（本组 ②③ 两条用例里
    // 两场都是顶层会话，分辨不出来）。
    //
    // 今天这两类真的点得进去：点进子会话，右栏就换成一条带 `parentID` 的会话的时间线；
    // 点进已归档的，等于把「归档＝冻结」绕过——那道门住在 `project-location.ts` 的路径前缀
    // 中间件上，管的是**请求**，而这里只是从一份已经取回来的清单里点一下（`#005-11` 同族）。
    const 混杂: SessionPanelData = {
      ...夹具数据(),
      session: [
        造会话("ses_1", "资金分析会话"),
        造会话("ses_子", "子会话", { parentID: "ses_1" }),
        造会话("ses_档", "已归档会话", { time: { created: 1, updated: 1, archived: 1 } }),
        造会话("ses_2", "话单分析会话"),
      ],
    }
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={混杂}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

    宿主.querySelector<HTMLElement>('[data-slot="session-toggle"]')!.click()

    // 顺序也要与表一致：这里断的是**筛选后**的全表，不是「筛掉的那几个不在」——
    // 后者在「顺序被换过」时照样绿（`LEARNINGS #003-03` ②：集合对了、形态不一定对）。
    expect(列出的会话(宿主)).toEqual(["资金分析会话", "话单分析会话"])
  })

  test("注入的提醒入口紧跟会话行；省略时一个节点都不多", () => {
    const 摆 = (提醒入口?: JSX.Element) =>
      挂(() =>
        原语环境(() => (
          <SessionPanel
            data={两场()}
            directory="/tmp/openhive-test"
            sessionID="ses_1"
            projection={空投影}
            斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
            模型控件={<button data-probe="模型控件">右栏这一颗</button>}
            showReasoningSummaries={false}
            提醒入口={提醒入口}
          />
        )),
      )

    const 有 = 摆(<button data-probe="提醒入口">提醒</button>)
    const 入口 = 有.querySelector<HTMLElement>('[data-probe="提醒入口"]')
    expect(入口).not.toBeNull()
    // 位置是判据：提醒是「会话行下面的一条」，不是塞进行里、也不是掉到输入框附近。
    expect(有.querySelector('[data-slot="session-row"]')!.nextElementSibling).toBe(入口)

    expect(摆(undefined).querySelector('[data-probe="提醒入口"]')).toBeNull()
  })
})

describe("Hero 输入（FR-010 / §4.7.5 / T007 📤 的那一根线）", () => {
  // 这一组**不复写 T007 的断言**（`tasks.md` 的 T013 📤 也这么要求）：两源合成与适配形状
  // 由 `command-palette.test.tsx` 钉着。这里钉的是**最后一公里**——右栏真的把注入进来的
  // `commands`（服务端命令表 ＋ 上游内建）交到了原生 controller 手上、且打 `/` 真的会开那个弹层。
  const 两条能力: SkillCapability[] = [
    造能力("fund-link-analysis", "资金关联分析", "按账户拉资金往来的关联图"),
    造能力("call-record-analysis", "话单关联分析", "按号码拉通话频次的关联图"),
  ]
  /** 服务端命令表（`data.command`）里与那两条能力同名的命令——只补被调方真读的 `name`。 */
  const 两条服务端命令 = [{ name: "fund-link-analysis" }, { name: "call-record-analysis" }]
  /**
   * 喂给面板的**投影结果**——它的 `all` 那两支继续有活干：给服务端命令提供**中文显示名**
   * （`右栏斜杠源` 的第三源）。池子本身的**第一源**是 `data.command`（见上面 `摆好`）。
   *
   * ⚠️ 期望值**不是**由实现算出来的：下面那两条 id 是**字面量**（`custom.` 前缀是 `右栏斜杠源`
   * 给服务端命令编的 id）。若实现里把喂给 controller 的那一支换掉（比如换成 `drawer` 或
   * `common`），断言会红（`LEARNINGS #004-02`：两个投影要有一条故意会红的相等断言，别让
   * 两边各自长）。
   */
  const 命令投影 = projectCapabilities([{ module: GENERIC_MODULE, capabilities: 两条能力 }], undefined)

  /** 一条能力。`capabilities.ts` 的形状，只填本组用得着的字段。 */
  function 造能力(skill: string, name: string, description: string): SkillCapability {
    return { skill, name, description, group: "业务研判", cards: [] }
  }

  /** `useFilteredList` 底下是 `createResource`——结果**不是同步**就绪的。 */
  const 歇 = () => new Promise((r) => setTimeout(r, 10))

  /** 弹层里列出的建议 id。原生浮层的条目是 `[data-suggestion-id]`。 */
  const 列出的建议 = (宿主: HTMLElement) =>
    [...宿主.querySelectorAll<HTMLElement>("[data-suggestion-id]")].map((元素) => 元素.dataset.suggestionId)

  const 摆好 = () =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={{ ...夹具数据(), command: 两条服务端命令 }}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={命令投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onSubmitPrompt={() => {}}
        />
      )),
    )

  test("右栏带 Hero 输入（原生 `v2/prompt-input` 外壳）", () => {
    const 宿主 = 摆好()

    expect(宿主.querySelector('[data-component="prompt-input-v2"]')).not.toBeNull()
    // 外壳的 class 是原生的实况（§4.7.5：**原样**沿用，不新增 app 级 CSS 覆盖）。
    expect(宿主.querySelector('[data-component="prompt-input-v2"]')!.className).toContain("rounded-xl")
  })

  test("打 `/` ⇒ 弹层列出**注入给它的** skill 全集（T007 那根线接上了）", async () => {
    const 宿主 = 摆好()

    打字(宿主, "/")
    await 歇()

    expect(列出的建议(宿主)).toEqual(["custom.fund-link-analysis", "custom.call-record-analysis"])
  })

  test("对照：打普通字 ⇒ 弹层**不开**（证明上一条不是「浮层恒开」也能过）", async () => {
    const 宿主 = 摆好()

    打字(宿主, "帮我看看这个账户")
    await 歇()

    expect(列出的建议(宿主)).toEqual([])
  })

  test("继续打字真的在**筛**（打中文显示名命中一条，不是把全集一直列着）", async () => {
    const 宿主 = 摆好()

    打字(宿主, "/话单")
    await 歇()

    expect(列出的建议(宿主)).toEqual(["custom.call-record-analysis"])
  })
})

describe("常用操作行 + 更多 skill 抽屉（T004 📥 / T006 📥 交来的两笔）", () => {
  const 造能力 = (
    skill: string,
    name: string,
    description: string,
    cards: SkillCapability["cards"] = [],
  ): SkillCapability => ({ skill, name, description, group: "业务研判", cards })

  /** 一份清单。`module` 用 `GENERIC_MODULE`——它**永远算数**（`projection.ts` 的取清单规则）。 */
  const 造清单 = (capabilities: SkillCapability[]): CapabilityManifest => ({ module: GENERIC_MODULE, capabilities })

  const 通用两张卡 = 造能力("analysis-common", "通用分析", "通用", [
    { label: "资金穿透", prompt: "帮我做资金穿透", layer: "common" },
    { label: "关系图谱", prompt: "帮我画关系图谱", layer: "common" },
  ])
  const 第二份 = 造能力("call-record", "话单分析", "话单", [
    { label: "通话频次", prompt: "帮我统计通话频次", layer: "common" },
  ])

  const 投影 = (能力集: CapabilityManifest[]) => projectCapabilities(能力集, undefined)

  // 025 T016（US4）：常用卡片只在 **0 轮**（新会话）渲染；≥1 轮收起为「常用」菜单
  // （见下面 `常用卡片按轮次收起为「常用」菜单` 那组）。本组钉的是卡片**本身**的接线，
  // 所以夹具用 0 轮——用 1 轮会连卡片都不渲染，红的样子与「接线坏了」分不开。
  const 摆好 = (能力集: CapabilityManifest[] = [造清单([通用两张卡])]) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据(0)}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={投影(能力集)}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

  test("常用操作行接进右栏了：标题「常用操作」＋ 卡的张数跟着投影走（T004 📥 ①）", () => {
    expect(摆好().querySelectorAll('[data-slot="card-row"]').length).toBe(1)
    expect(摆好().querySelector('[data-slot="card-row-title"]')?.textContent).toBe("常用操作")

    // 换一份注入的清单 ⇒ 张数跟着变。只钉「有卡行」的话，写死一张卡也能过。
    expect(摆好().querySelectorAll('[data-slot="card"]').length).toBe(2)
    expect(摆好([造清单([通用两张卡, 第二份])]).querySelectorAll('[data-slot="card"]').length).toBe(3)
  })

  test("卡行的宽度**真的量得到**：装得上 `ResizeObserver` 时它观察的是卡行自己（T004 📥 ①）", () => {
    // 这条钉的是 T004 📥 写的那个后果——「本行自己会量，但没接进右栏就量不到 ⇒ 生产里永远不溢出」。
    // happy-dom **没有** `ResizeObserver`（行内那句 `typeof … === "undefined"` 就是为它写的），
    // 所以这里**换上一个会记账的**：它观察到的元素 = 卡行 ⇒ 在真浏览器里 `量到的()` 会拿到真宽。
    // 不断言「量到了几 px」（happy-dom 拿不到布局）——只断言**观察发生了、且对象是卡行**
    // （`LEARNINGS #004-13`：「没有现成观测面」≠「没有观测面」）。
    const 被观察的: Element[] = []
    class 记账观察器 {
      // ⚠️ **故意不写 `constructor(回调)`**：它是空体，而 oxlint 的 `no-useless-constructor` 会红。
      // 删掉不欠任何东西——本类是从 `unknown` 槽位塞进 `globalThis` 的，构造签名不在任何检查里；
      // 而运行时 `new ResizeObserver(回调)` 多传的那个实参 JS 本来就忽略（被调的只有 `observe`）。
      observe(元素: Element) {
        被观察的.push(元素)
      }
      // 三个方法都给全：只给 `observe` 时，链上别的 usages 会去调 `unobserve` / `disconnect`，
      // 报出来的是一句与本用例无关的 `undefined is not an object`（实测踩到）。
      unobserve() {}
      disconnect() {}
    }
    const 原物 = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = 记账观察器
    try {
      const 宿主 = 摆好()

      // 断「**卡行在其中、且恰好被观察一次**」，不断「只有它一个」——实测这棵树里
      // `SessionTurn` 自己也挂了一个 `ResizeObserver`（观察的是
      // `session-turn-message-container`）。把「只有它一个」写死，等于把**上游**的内部实现
      // 变成我们这条断言的一部分：上游哪天多挂一个观察器，红的是我们（第一号约束：
      // 与上游的冲突面越小越好）。断「它在、且一次」既够证据，也不绑上游。
      const 卡行 = 宿主.querySelector('[data-slot="card-row"]')
      expect(被观察的.filter((元素) => 元素 === 卡行).length).toBe(1)
    } finally {
      // ⚠️ 还原：`ResizeObserver` 是**全局**的，留在这儿会污染同一进程里后面的用例。
      ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = 原物
    }
  })

  test("不再渲染「▸ 更多 skill」入口与抽屉（2026-12-30 用户裁定）", () => {
    const 宿主 = 摆好()

    expect(宿主.querySelector("[data-slot='drawer-entry']") === null).toBe(true)
    expect(宿主.querySelector("[data-slot='skill-drawer']") === null).toBe(true)
  })
})

/**
 * 常用卡片按轮次收起为「常用」菜单（025 T016 / US4）。
 *
 * 裁定（task-16-brief）：`轮次().length === 0`（新会话）⇒ 照旧渲染 `CommonCards`；
 * `>= 1` ⇒ **不渲染**卡片行，改在 `session-tools` 这一行的右端渲染「常用」按钮 ＋ `MenuV2`
 * 浮层。两者**互斥**——同一时刻只能有一个入口。
 *
 * 菜单项的出处与卡片**同一支**（`props.projection.common`），顺序与文字逐个对应；
 * 选中走**同一条** `onPick` 路径（`input.changed`），不另写填充逻辑（`LEARNINGS #002-06`：
 * 同一个判断/动作不要两处各写一份）。
 *
 * ⚠️ 浮层开合的判据按 `LEARNINGS #005-29`：Kobalte 的 `Presence` 等退场动画，而组件测试
 * 没样式表 ⇒ 节点**永不摘除**。本组因此**不**断「菜单关了没有」，只断「开着时列出了什么」
 * 与「选中后输入框里是什么」。
 */
describe("常用卡片按轮次收起为「更多」菜单（025 T016 / US4 / 2026-12-30）", () => {
  const 造能力 = (skill: string, name: string, cards: SkillCapability["cards"]): SkillCapability => ({
    skill,
    name,
    description: "通用",
    group: "业务研判",
    cards,
  })

  /** 两张常用卡：选中**第二张**才能在实得值上把「填了第一张」与「填了那张」分开。 */
  const 两张卡 = 造能力("analysis-common", "通用分析", [
    { label: "资金穿透", prompt: "帮我做资金穿透", layer: "common" },
    { label: "关系图谱", prompt: "帮我画关系图谱", layer: "common" },
  ])
  const 投影 = projectCapabilities([{ module: GENERIC_MODULE, capabilities: [两张卡] }], undefined)
  const 卡文字 = ["资金穿透", "关系图谱"]
  const 卡的句子 = ["帮我做资金穿透", "帮我画关系图谱"]

  const 摆好 = (选项: { 轮次?: number; 内建?: 内建命令条[] } = {}) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据(选项.轮次 ?? 1)}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={投影}
          斜杠内建命令={{ 选项: () => 选项.内建 ?? [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

  const 常用钮 = (宿主: HTMLElement) => 宿主.querySelector<HTMLElement>('[data-slot="skills-more"]')

  /**
   * 开「更多」菜单。
   *
   * ⚠️ **不能用 `.click()`**：Kobalte 的 Trigger 只在 `pointerdown`（主键、非 touch）时开
   * （`dropdown-menu` 的 `MenuTrigger.onPointerDown`），`click` 那条分支只服务 touch。
   * 同 `common-cards.test.tsx` 的 `开菜单`（那里已实测过一次）。
   */
  const 开菜单 = (钮: HTMLElement) =>
    钮.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "" }))

  /** 菜单项在 Portal 里（`document.body`），宿主里查不到——同 `common-cards.test.tsx` 的 `体槽`。 */
  const 菜单项 = () => [...document.body.querySelectorAll<HTMLElement>('[data-slot="common-menu-item"]')]

  /** Kobalte 的 Item 在 **`pointerup`（主键）**时选中（`menu-item-base` 的 `onPointerUp`）。 */
  const 点菜单项 = (项: HTMLElement) =>
    项.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }))

  /** `/` 弹层里列出的建议条数（`useFilteredList` 底下是 `createResource`，要等一拍）。 */
  const 建议数 = (宿主: HTMLElement) => 宿主.querySelectorAll("[data-suggestion-id]").length
  const 歇 = () => new Promise((r) => setTimeout(r, 10))

  test("[FR-037] 0 轮（新会话）⇒ 照旧渲染常用卡片行，且没有更多菜单按钮（无技能/卡片入口）", () => {
    const 宿主 = 摆好({ 轮次: 0 })

    expect(宿主.querySelectorAll('[data-slot="card-row"]').length).toBe(1)
    expect(宿主.querySelectorAll('[data-slot="card"]').length).toBe(2)
    // 反面：0 轮且没有技能时，不凭空出现更多入口。
    expect(常用钮(宿主) === null).toBe(true)
  })

  test("≥1 轮 ⇒ 卡片行不渲染，改成 `session-tools` 右端的「更多」按钮", () => {
    const 宿主 = 摆好({ 轮次: 1 })

    // 用布尔/计数比较，不用 `toBeNull()`（`LEARNINGS #013-12`：happy-dom 里它假绿过）。
    expect(宿主.querySelectorAll('[data-slot="card-row"]').length).toBe(0)
    expect(宿主.querySelectorAll('[data-slot="card"]').length).toBe(0)

    const 钮 = 常用钮(宿主)
    expect(钮 === null).toBe(false)
    // 位置：就在输入框上方那一行里（`session-tools` 内）。
    expect(宿主.querySelector('[data-slot="session-tools"] [data-slot="skills-more"]') === null).toBe(false)
    // 键盘可达：原生 `<button>`（Tab 聚焦；Enter / Space 由 Kobalte Trigger 接）。
    expect(钮!.tagName).toBe("BUTTON")
    // 可见文字与可读名都走 i18n（en 侧 `More`），不是硬编码中文字面量。
    expect(钮!.textContent?.trim()).toBe("More")
    expect(钮!.getAttribute("aria-label")).toBe("More")
  })

  test("键盘可达：焦点在「更多」按钮上按 Enter ⇒ 菜单打开并列出菜单项", () => {
    const 宿主 = 摆好()

    常用钮(宿主)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))

    expect(菜单项().map((项) => 项.textContent)).toEqual(卡文字)
  })

  test("菜单项 = `projection.common` 的顺序与文字（与卡片一一对应）", () => {
    const 宿主 = 摆好()

    开菜单(常用钮(宿主)!)

    expect(菜单项().map((项) => 项.textContent)).toEqual(卡文字)
  })

  test("选中菜单项 ⇒ 把**那一张**卡的句子填进输入框（读 DOM，不读 store）", () => {
    const 宿主 = 摆好()

    开菜单(常用钮(宿主)!)
    expect(输入框里的话(宿主)).toBe("")

    点菜单项(菜单项()[1])

    // 点第二项：只点第一项时「填了第一张」与「填了任意一张」在实得值上分不开。
    expect(输入框里的话(宿主)).toBe(卡的句子[1])
  })

  test("选中仍走 onPick 的 `input.changed` 路径：会经状态机顺手关掉已打 `/` 的弹层", async () => {
    // 这一条是**变异探测器**：把菜单项点击改成 `草稿操作.setText(卡.prompt)` 直写草稿，
    // 输入框里的字**一样**（dispatch 最终也是执行 `draft.setText`），唯一分得开的是
    // 「经不经状态机」——`inputChanged` 会把非 `command-menu` 的 popover 关掉，直写不会。
    const 宿主 = 摆好({ 内建: 内建夹具 })

    打字(宿主, "/")
    await 歇()
    // 前置：弹层真开着（少了这条，「关掉了」在一个从没开过的实现上照样绿）。
    expect(建议数(宿主) > 0).toBe(true)

    开菜单(常用钮(宿主)!)
    点菜单项(菜单项()[0])
    await 歇()

    expect(输入框里的话(宿主)).toBe(卡的句子[0])
    // 走 `input.changed` ⇒ popover 被状态机置回 closed ⇒ 建议整段不在；
    // 直写草稿不会碰 interaction state ⇒ 建议还挂着。
    expect(建议数(宿主)).toBe(0)
  })
})

/**
 * 案件快捷动作条（收口 / 归档 / 刷新索引）——2026-11-30 用户实报的三件事，各钉一条：
 *
 * ① **位置**：坐在右栏输入框上方（`session-tools` 那一行），案件项目里替代「▸ 更多 skill」——
 *    用户原话「更多 skill 的预留区域应当让位给这种快捷输入」。
 * ② **点按落点**：话术填进**右栏**输入框（只预填、不发送），不能再开中栏的 AI 会话输入框
 *    （中栏是产物阅读区、右栏才是交互区）。
 * ③ **悬停说明**：每个按钮各套一层 `TooltipV2`，说明与按钮文字分开（初次使用看不懂三个词）。
 * ④ **带的样子**（2026-11-30 用户二次裁定）：这一行不是裸行，而是与上面「提醒条」
 *    （`case-alert-entry`：`px-3 py-1 text-[12px] muted border-b muted`）同一种横带——
 *    上沿、下沿各一条 muted 线，自成一带；按钮同 12px；按钮多了横向滚动。
 *
 * ⚠️ happy-dom 里 hover **打不开** Kobalte 浮层（`LEARNINGS #006-18`，与 `tab-bar.test.tsx`
 * 同一口径）⇒ 这里钉的是**接线**（触发壳在不在、说明挂在哪个按钮上），「悬停真的弹出来」
 * 只有真浏览器验得了。⚠️ 点按后的正文读 **DOM**（`输入框里的话`）不读 store：store 绿而 DOM
 * 不更新正是 `#005-47` 的假绿形状。
 */
describe("案件快捷动作条（收口 / 归档 / 刷新索引）", () => {
  const 摆好 = (选项: {
    快捷动作?: readonly 案件动作定义[]
    onSubmitPrompt?: (text: string) => Promise<boolean> | void
  } = {}) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          快捷动作={选项.快捷动作}
          onSubmitPrompt={选项.onSubmitPrompt}
        />
      )),
    )

  /** 工具行里的三个动作钮（`data-slot="session-tools"` 就是输入框上方那一行）。 */
  const 动作钮 = (宿主: HTMLElement) => [
    ...宿主.querySelectorAll<HTMLButtonElement>(
      "[data-slot='session-tools'] [data-component='case-actions'] [data-action]",
    ),
  ]

  test("案件项目：三个按钮按序出现在输入框上方的工具行，文字来自唯一出处", () => {
    const 宿主 = 摆好({ 快捷动作: 案件动作列表 })

    expect(动作钮(宿主).map((按钮) => 按钮.dataset.action)).toEqual(["收口", "归档", "刷新索引"])
    expect(动作钮(宿主).map((按钮) => 按钮.textContent?.trim())).toEqual(["收口", "归档", "刷新索引"])
  })

  test("案件项目：「▸ 更多 skill」让位（工具行里不再有它）", () => {
    const 宿主 = 摆好({ 快捷动作: 案件动作列表 })

    expect(宿主.querySelector("[data-slot='session-tools'] [data-slot='drawer-entry']") === null).toBe(true)
  })

  test("普通项目（省略快捷动作）：不画三个按钮，也不再画「▸ 更多 skill」", () => {
    const 宿主 = 摆好()

    expect(动作钮(宿主)).toHaveLength(0)
    expect(宿主.querySelector("[data-slot='drawer-entry']") === null).toBe(true)
  })

  test("每个按钮各在一层提示壳里，按钮的可读名带着那句说明（悬停说明的接线）", () => {
    const 宿主 = 摆好({ 快捷动作: 案件动作列表 })
    const 钮们 = 动作钮(宿主)
    // 护栏：三个都在，后面的逐条断言才有意义（`#013-12`：节点判断用布尔比较）。
    expect(钮们).toHaveLength(3)

    for (const 动作 of 案件动作列表) {
      const 钮 = 钮们.find((候选) => 候选.dataset.action === 动作.dataAction)
      expect(钮 === undefined).toBe(false)
      // 单一提示源（与 `hgraph/toolbar.tsx` 同一口径）：不挂原生 title。
      expect(钮!.hasAttribute("title")).toBe(false)
      expect(钮!.getAttribute("aria-label")).toBe(`${动作.文字}：${动作.说明}`)
      expect(钮!.closest("[data-component='tooltip-v2-trigger']") === null).toBe(false)
    }
  })

  test("点「归档」：完整话术**替换**进右栏输入框，且一个字都不发送", () => {
    const 已发送: string[] = []
    const 宿主 = 摆好({
      快捷动作: 案件动作列表,
      onSubmitPrompt: (text) => {
        已发送.push(text)
      },
    })
    打字(宿主, "先打的半句")

    动作钮(宿主)
      .find((按钮) => 按钮.dataset.action === "归档")!
      .click()

    expect(输入框里的话(宿主)).toBe("归档 材料/00-待归档/")
    expect(已发送).toEqual([])
  })

  test("三个按钮各点一次：各自把**自己的**话术填进去（不是写死一句）", () => {
    for (const 动作 of 案件动作列表) {
      const 宿主 = 摆好({ 快捷动作: 案件动作列表 })

      动作钮(宿主)
        .find((按钮) => 按钮.dataset.action === 动作.dataAction)!
        .click()

      expect(输入框里的话(宿主)).toBe(动作.话术)
    }
  })

  /**
   * ④ 带的样子。⚠️ happy-dom 不跑布局、不解析 Tailwind ⇒ 这里只断 class（`#005-07`）；
   * 「真的等高、线真的一样」要真浏览器复核（缺口表）。类名一律经 `类集` 再 `toContain`：
   * 子串匹配会被同族后缀满足（`#003-03`，本文件 `类集` 的注释）。
   */
  test("输入框上方自成一带：上下各一条 muted 线，与提醒条同高同边距同字号", () => {
    const 宿主 = 摆好({ 快捷动作: 案件动作列表 })

    const 类 = 类集(串(宿主, "session-tools"))
    expect(类).toContain("border-y")
    expect(类).toContain("border-v2-border-border-muted")
    expect(类).toContain("px-3")
    expect(类).toContain("py-1")
    expect(类).toContain("text-[12px]")
    expect(类).toContain("text-v2-text-text-muted")
    // 旧形状（无线的裸行 `pt-2`）不许留：留着说明只加了线、没换成带。
    expect(类).not.toContain("pt-2")
  })

  test("带上按钮与提醒条同字号；窄了换行适配右栏宽度，不出现横向滚动条", () => {
    const 宿主 = 摆好({ 快捷动作: 案件动作列表 })

    const 带 = 类集(串(宿主, "session-tools"))
    expect(带).toContain("flex-wrap")
    expect(带).not.toContain("overflow-x-auto")
    expect(带).toContain("whitespace-nowrap")

    const 钮们 = 动作钮(宿主)
    expect(钮们).toHaveLength(3) // 护栏：后面逐条断言才有意义（`#013-12`）
    for (const 钮 of 钮们) {
      expect(类集(钮.className)).toContain("text-[12px]")
      expect(类集(钮.className)).toContain("shrink-0")
    }

    // 三个按钮装在同一个可换行壳里；按钮自身不折字。
    const 壳 = 宿主.querySelector<HTMLElement>("[data-slot='session-tools'] [data-component='case-actions']")
    expect(壳 === null).toBe(false)
    expect(类集(壳!.className)).toContain("flex-wrap")
  })

  test("普通项目不再渲染「▸ 更多 skill」，但输入框上方横带仍保留", () => {
    const 宿主 = 摆好()

    expect(类集(串(宿主, "session-tools"))).toContain("border-y")
    expect(宿主.querySelector("[data-slot='drawer-entry']") === null).toBe(true)
  })
})

/**
 * 技能更多菜单（021 / 2026-12-30 用户要求）。
 *
 * 启用技能不再在输入框上方横排（多到 10/20 个时横向滚动找不到）。
 * 改为右端「更多」按钮，点击向上弹出可纵向滚动的列表：每行一个 skill；
 * 悬停时左侧深灰底浅色字显示该 skill 简要说明；点击按既有 `技能句子` 插入。
 *
 * ⚠️ 排序本身是纯函数（`skill-buttons.test.ts`）；这里钉右栏接线与交互。
 */
describe("技能更多菜单（021 / 2026-12-30）", () => {
  const 摆好 = (选项: {
    轮次?: number
    固定技能?: readonly { name: string; description?: string }[]
    其他技能?: readonly { name: string; description?: string }[]
    技能栏可用宽?: number
    on技能使用?: (name: string) => void
    快捷动作?: readonly 案件动作定义[]
    onSubmitPrompt?: (text: string) => Promise<boolean> | void
  } = {}) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据(选项.轮次 ?? 1)}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          快捷动作={选项.快捷动作}
          固定技能={选项.固定技能}
          其他技能={选项.其他技能}
          技能栏可用宽={选项.技能栏可用宽}
          on技能使用={选项.on技能使用}
          onSubmitPrompt={选项.onSubmitPrompt}
        />
      )),
    )

  const 更多钮 = (宿主: HTMLElement) => 宿主.querySelector<HTMLElement>('[data-slot="skills-more"]')
  const 开菜单 = (钮: HTMLElement) =>
    钮.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "" }))
  const 技能项们 = () => [...document.body.querySelectorAll<HTMLElement>('[data-slot="skill-more-item"]')]
  const 悬停 = (项: HTMLElement) => 项.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }))
  const 点项 = (项: HTMLElement) =>
    项.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }))
  const 描述区 = () => document.body.querySelector<HTMLElement>('[data-slot="skill-more-description"]')

  test("宽度足够时技能横排在「更多」左侧；工具行可换行、无横向滚动条", () => {
    const 宿主 = 摆好({
      快捷动作: 案件动作列表,
      固定技能: [{ name: "专案内勤", description: "固定技能说明" }],
      其他技能: [{ name: "资金分析", description: "资金说明" }, { name: "话单分析", description: "话单说明" }],
      技能栏可用宽: 600,
    })

    const 内联 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='session-tools-skill-inline'] [data-skill]")]
    expect(内联.map((项) => 项.dataset.skill)).toEqual(["专案内勤", "资金分析", "话单分析"])
    expect(宿主.querySelector("[data-slot='session-tools-more']") === null).toBe(true)
    const 工具行 = 宿主.querySelector<HTMLElement>("[data-slot='session-tools']")
    expect(工具行 === null).toBe(false)
    expect(类集(工具行!.className)).not.toContain("overflow-x-auto")
    expect(类集(工具行!.className)).toContain("flex-wrap")
    expect(宿主.querySelector("[data-component='case-actions']") === null).toBe(false)
    // 全部放得下且没有常用卡片要收进时不凭空显示「更多」。
    expect(更多钮(宿主) === null).toBe(true)
  })

  test("宽度不够：左侧留能放下的前缀，放不下的进「更多」向上菜单（每行一个，可纵向滚动）", () => {
    const 宿主 = 摆好({
      固定技能: [{ name: "专案内勤", description: "固定技能说明" }],
      其他技能: [{ name: "资金分析", description: "资金说明" }, { name: "话单分析", description: "话单说明" }],
      技能栏可用宽: 150,
    })

    const 内联 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='session-tools-skill-inline'] [data-skill]")]
    expect(内联.map((项) => 项.dataset.skill)).toEqual(["专案内勤"])

    const 钮 = 更多钮(宿主)
    expect(钮 === null).toBe(false)
    expect(钮!.tagName).toBe("BUTTON")
    expect(钮!.textContent?.trim()).toBe("More")
    expect(钮!.getAttribute("aria-label")).toBe("More")

    开菜单(钮!)

    expect(技能项们().map((项) => 项.dataset.skill)).toEqual(["资金分析", "话单分析"])
    expect(技能项们().map((项) => 项.textContent?.trim())).toEqual(["资金分析", "话单分析"])
    const 菜单 = document.body.querySelector<HTMLElement>('[data-slot="skills-more-content"]')
    expect(菜单 === null).toBe(false)
    const 列表 = document.body.querySelector<HTMLElement>('[data-slot="skill-more-list"]')
    expect(列表 === null).toBe(false)
    expect(类集(列表!.className)).toContain("overflow-y-auto")
    expect(类集(列表!.className)).toContain("max-h-[280px]")
  })

  test("技能很多（20 个）且宽度不足时全部进入纵向滚动菜单，不挤在横条里", () => {
    const 很多技能 = Array.from({ length: 20 }, (_, 序号) => ({
      name: `技能${序号 + 1}`,
      description: `技能${序号 + 1}的简要说明`,
    }))
    const 宿主 = 摆好({ 其他技能: 很多技能, 技能栏可用宽: 80 })

    expect(宿主.querySelectorAll("[data-slot='session-tools-skill-inline'] [data-skill]").length).toBe(0)
    开菜单(更多钮(宿主)!)
    expect(技能项们()).toHaveLength(20)
    expect(技能项们().map((项) => 项.dataset.skill)).toEqual(很多技能.map((项) => 项.name))
    const 列表 = document.body.querySelector<HTMLElement>('[data-slot="skill-more-list"]')
    expect(列表 === null).toBe(false)
    expect(类集(列表!.className)).toContain("overflow-y-auto")
    expect(类集(列表!.className)).toContain("max-h-[280px]")
  })

  test("悬停 skill：左侧显示该 skill 简要说明，深灰底+浅色前景（与模式选中态一致）", async () => {
    const 宿主 = 摆好({
      技能栏可用宽: 80,
      其他技能: [
        { name: "资金分析", description: "按账户汇总资金流向" },
        { name: "话单分析", description: "碰撞共同联系人" },
      ],
    })

    开菜单(更多钮(宿主)!)
    const 区 = 描述区()
    expect(区 === null).toBe(false)
    // 默认展示第一项，避免左侧空着。
    expect(区!.textContent).toContain("资金分析")
    expect(区!.textContent).toContain("按账户汇总资金流向")
    expect(类集(区!.className)).toContain("bg-v2-background-bg-contrast")
    expect(类集(区!.className)).toContain("text-v2-text-text-contrast")

    悬停(技能项们()[1])
    await Promise.resolve()
    await Promise.resolve()

    expect(区!.querySelector('[data-slot="skill-more-description-name"]')?.textContent).toBe("话单分析")
    expect(区!.querySelector('[data-slot="skill-more-description-text"]')?.textContent).toBe("碰撞共同联系人")
  })

  test("点击 skill 项：整句插在光标处，不发送，并计一次使用", () => {
    const 已发送: string[] = []
    const 计数: string[] = []
    const 宿主 = 摆好({
      技能栏可用宽: 50,
      其他技能: [{ name: "资金分析", description: "资金说明" }],
      on技能使用: (名) => 计数.push(名),
      onSubmitPrompt: (text) => {
        已发送.push(text)
      },
    })
    打字(宿主, "先打的半句")

    开菜单(更多钮(宿主)!)
    const 项 = 技能项们()[0]
    expect(项 === undefined).toBe(false)
    点项(项!)

    expect(输入框里的话(宿主)).toBe(`先打的半句${技能句子("资金分析")}`)
    expect(已发送).toEqual([])
    expect(计数).toEqual(["资金分析"])
  })

  test("skill 无描述时左侧显示占位；0 轮有技能且放不下时也保留「更多」入口", () => {
    const 宿主 = 摆好({
      轮次: 0,
      技能栏可用宽: 50,
      其他技能: [{ name: "无说明技能" }],
    })

    const 钮 = 更多钮(宿主)
    expect(钮 === null).toBe(false)
    开菜单(钮!)
    expect(技能项们().map((项) => 项.dataset.skill)).toEqual(["无说明技能"])
    expect(
      描述区()?.querySelector('[data-slot="skill-more-description-text"]')?.textContent,
    ).toBe("No description")
  })

  test("没给技能也没有常用卡：不画「更多」入口，案件动作仍保留", () => {
    const 宿主 = 摆好({ 快捷动作: 案件动作列表 })

    expect(更多钮(宿主) === null).toBe(true)
    expect(宿主.querySelector("[data-slot='session-tools']") === null).toBe(false)
    expect(宿主.querySelector("[data-component='case-actions']") === null).toBe(false)
  })
})

describe("点指令卡 ＝ 填入一句话（T009 / FR-007；T004 📥 那一笔的产源）", () => {
  // 这一组钉的是 **T004 📥 交来的那一笔**：`InstructionCardRow` 的 `activePrompt` 与 `onPick`
  // 两个接缝在 T004/T005 就已经在了（组件层的断言在 `common-cards.test.tsx` / `context-cards.test.tsx`），
  // 缺的**不是接缝本身**，是**右栏把不把它接上**——今天两个 prop 生产里都是空的，
  // 即 §4.7.1 的选中态**在生产里看不见**（`state.md` 缺口表那一行）。
  //
  // 所以本组的判据一律取**右栏这一层**的实得值：① 编辑器 DOM 里的字（不是 store、不是 prop）；
  // ② 卡面的 `className` 串（happy-dom 没有 CSS 引擎 ⇒ 量不出颜色，只能钉 class，`LEARNINGS #005-07`）。

  const 造清单 = (capabilities: SkillCapability[]): CapabilityManifest => ({
    module: GENERIC_MODULE,
    capabilities,
  })

  const 两张卡 = {
    skill: "analysis-common",
    name: "通用分析",
    description: "通用",
    group: "业务研判",
    cards: [
      { label: "资金穿透", prompt: "帮我做资金穿透", layer: "common" },
      { label: "关系图谱", prompt: "帮我画关系图谱", layer: "common" },
    ],
  } satisfies SkillCapability

  // 025 T016：卡片只在 0 轮（新会话）渲染；这里钉的是「点卡 ⇒ 填入」，所以夹具用 0 轮。
  const 摆好 = () =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据(0)}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={projectCapabilities([造清单([两张卡])], undefined)}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

  /** §4.7.1 的选中态底色。任意值写法——`--v2-background-bg-accent-soft` **没有** Tailwind 孪生（§4.7.0）。 */
  const 浅金 = "bg-[var(--v2-background-bg-accent-soft)]"

  /** 每张卡亮不亮，按 DOM 顺序。 */
  const 亮着的 = (宿主: HTMLElement) => 卡们(宿主).map((卡) => 卡.className.includes(浅金))

  /**
   * 点**第二张**卡。
   *
   * ⚠️ 不写成 `卡们(宿主)[1].click()` 三遍：那三遍里每一遍都要在「恒点第一张」的实现上过得去
   * ——而这条正是本组第一句断言要打的东西。收成一个点了名说「第二张」的动作，读的时候
   * 就不必再逐句确认「这处点的是第几张」（`LEARNINGS #005-12`：一条断言要能与「只做了这一个」相区别）。
   */
  const 点第二张卡 = (宿主: HTMLElement) => 卡们(宿主)[1].click()

  test("点卡 ⇒ 输入框里出现**那张卡**的句子（点第二张，不是第一张、也不是空）", () => {
    // 点**第二张**是故意的：只点第一张时，「填了第一张」与「填了任意一张 / 填了第一张写死」
    // 在实得值上分不开（`LEARNINGS #005-12`：一条断言要能把「整组都做了」与「只做了这一个」分开）。
    const 宿主 = 摆好()

    expect(输入框里的话(宿主)).toBe("")

    点第二张卡(宿主)

    expect(输入框里的话(宿主)).toBe("帮我画关系图谱")
  })

  test("点卡 ⇒ **那张**亮浅金、其余不亮（§4.7.1 选中态；负向对照）", () => {
    // 初始态先断一次「一张都不亮」：少了这半条，一个「恒全亮」的实现也能过
    // （`LEARNINGS #005-07` ③：只写正向那条时，把整行刷成浅金也算过）。
    const 宿主 = 摆好()

    expect(亮着的(宿主)).toEqual([false, false])

    点第二张卡(宿主)

    expect(亮着的(宿主)).toEqual([false, true])
  })

  test("点卡是**替换**、不是追加（先打过字 ⇒ 只剩卡片的句子，先打的半句不在了）", () => {
    // 这一条盯的是**「写入语义」这一轴**，是 T009 审查（R1）补的：前面三条都从**空输入框**起手，
    // 而空框下「替换」与「追加」的实得值**逐字相同** ⇒ 三条合起来也分辨不出这两种实现。
    // 实测（2026-10-07 审查）：把 `onPick` 换成在游标处 `addText` 的写法 ⇒ 旧三条 **全绿**
    // （`LEARNINGS #005-12`：同一轴上两种实现要各有一条用例，别指望一组合起来就认得出）。
    //
    // 判据必须是**恰好相等**（`toBe`）——用 `toContain` 的话「先打的半句＋卡片句子」照样通过，
    // 那就把这条又变回一条认不出追加的断言了。
    //
    // 顺序按 `LEARNINGS #004-14`：先钉**被测属性**（输入框里到底剩下什么，用户看得见的那份），
    // 再钉**伴随信号**（选中态）——后面半条是反证：选中态的判据是「输入框那句话 == 卡片句子」
    // （§4.7.1），所以它能一并证明「替换」不是只换了个 DOM 样子、store 里也只留了卡片那一句。
    //
    // ⚠️ **一条已知的脆性依赖**（T009 审查第二轮 F3 实测，**不修**、只记）：本用例读的是**编辑器 DOM**，
    // 而它要靠上游 `prompt-input/index.tsx` 那个 `localInput` 守卫（**一次性**：DOM input 置位、
    // effect 命中后即清）在 `打字` 这一步**被消费掉**——否则点卡的程序化改文不会重渲染 DOM。
    // 两个探针各测了一遍：**把守卫整段删掉 ⇒ 照样 22 pass**（说明绿不是守卫给的，是「store 变 ⇒
    // 重渲染」这条真链）；**把守卫改成不复位 ⇒ 恰好本用例红**（`Received: "先打的半句"`）。
    // ⇒ 判据一句话：它**脆**（上游改守卫语义会误红）但**不瞎**（不会掩盖被测语义——守卫滞留时
    // DOM 停在 `"先打的半句"`，仍 ≠ 卡片句子，照样红）。上游若真动了那个守卫，先怀疑这条的**测量**，
    // 别去改 `onPick`（`LEARNINGS #003-01`：先怀疑测量，再怀疑被测物）。
    const 宿主 = 摆好()

    打字(宿主, "先打的半句")

    点第二张卡(宿主)

    expect(输入框里的话(宿主)).toBe("帮我画关系图谱")
    expect(亮着的(宿主)).toEqual([false, true])
  })

  test("改输入框 ⇒ 选中态灭（产源是输入框的**实时那句话**，不是点击时记下的一份）", () => {
    // 这一条是**变异探测器**：若把 `activePrompt` 实现成「点击时 set 一个信号」，前两条照样绿、
    // 只有这条红。它同时是 §4.7.1 那句 ⚠️（「若哪天判定这个态不稳定（输入框一改就掉）…」）
    // 的**落点**——本实现就是「一改就掉」，因为选中态的判据按 §4.7.1 的定义是
    // 「输入框里那句话来自这张卡」，句子改了就不再是那张卡的句子。
    // ⇒ 这条把「掉」写成**期望**（设计侧若要改成「填过就一直亮」，红的就是它）。
    const 宿主 = 摆好()

    点第二张卡(宿主)
    expect(输入框里的话(宿主)).toBe("帮我画关系图谱")

    打字(宿主, "帮我画关系图谱，按近一个月")

    expect(亮着的(宿主)).toEqual([false, false])
  })
})

/**
 * 提交一句话（T010 / FR-007 / US4 场景 1）——**右栏这一半**。
 *
 * ⚠️ 这一组测不到「AI 真的跑起来了」：`bun test` 里起不了 opencode 服务器（T008 已实测），
 * 那一半在 `packages/opencode/test/server/openhive-prompt-minimal.test.ts`（假模型回真 SSE ＋ 真库）。
 * 本组钉的是**收官那一下**：交出去的正文取自输入框，且**交出去之后**输入框才清空。
 *
 * 宿主与 Hero 组那份只差投影（本组不关心 `/` 面板，用 `空投影`）——两处各自最小，不抽公共层。
 */
describe("提交一句话（T010 / FR-007 / US4 场景 1）", () => {
  const 摆好 = (onSubmitPrompt?: (text: string) => Promise<boolean> | void) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onSubmitPrompt={onSubmitPrompt}
        />
      )),
    )

  test("回车 ⇒ 交出去的是**输入框里那句话**，交出去之后输入框才清空", async () => {
    const 收到: string[] = []
    const 宿主 = 摆好(async (text) => {
      收到.push(text)
      return true
    })

    打字(宿主, "查一下这个账户的资金流向")
    expect(输入框里的话(宿主)).toBe("查一下这个账户的资金流向")

    回车(宿主)
    await 歇()

    // 先钉「交出去的是哪句」：它是下面那条清空的**前置条件**——没交出去就清空才是错的
    // （`LEARNINGS #004-14`：一条用例里，书写顺序决定你拿到哪条证据）。
    expect(收到).toEqual(["查一下这个账户的资金流向"])
    expect(输入框里的话(宿主)).toBe("")
  })

  test("提交回话 `false`（没发出去）⇒ 正文**留在**输入框里", async () => {
    const 宿主 = 摆好(async () => false)

    打字(宿主, "查一下这个账户的资金流向")
    回车(宿主)
    await 歇()

    expect(输入框里的话(宿主)).toBe("查一下这个账户的资金流向")
  })

  test("对照：没接 `onSubmitPrompt` ⇒ 回车一个字都不动（清空的含义是「已经交出去了」）", async () => {
    const 宿主 = 摆好()

    打字(宿主, "查一下这个账户的资金流向")
    回车(宿主)
    await 歇()

    expect(输入框里的话(宿主)).toBe("查一下这个账户的资金流向")
  })

  test("回话**迟迟不来**，用户先打了新的一句 ⇒ 老正文不回填（不吃掉新输入）", async () => {
    let 回话!: (值: boolean) => void
    const 宿主 = 摆好(
      () =>
        new Promise<boolean>((resolve) => {
          回话 = resolve
        }),
    )

    打字(宿主, "查一下这个账户的资金流向")
    回车(宿主)
    await 歇()
    // 清空是**当时**就发生的（不等回话）——这一条同时钉住「清空不是等回话才做」。
    expect(输入框里的话(宿主)).toBe("")

    打字(宿主, "再查一下这个人的通话记录")
    回话(false)
    await 歇()

    // 老那句失败回来了，但用户已经在写新的 ⇒ 回填会把新输入**当场吃掉**。
    expect(输入框里的话(宿主)).toBe("再查一下这个人的通话记录")
  })
})

/**
 * 删除会话（T015 / FR-010 / US4 场景 2）。
 *
 * ## 为什么要二次确认（2026-10-07 用户裁定：**就地**二次确认）
 *
 * 删会话是**不可逆**的（上游文案：「Delete a session and permanently remove all associated data,
 * including messages and history」）。执行层的 `permission.bash` 那道闸门**管不到**它——那道门
 * 筛的是 shell 命令的 pattern，而这条走的是 `api.session.remove` 这条 HTTP 出口（F4 的裁定：
 * 闸门住在执行层、按 pattern 匹配）⇒ **要拦只能在前端拦**，形态由用户定为「就地」：不弹窗、
 * 不新增全局浮层，钮自己改成「确认删除？」再点一下才真删。
 *
 * ## 确认态为什么挂在**会话 id** 上、而不是一个 `boolean`
 *
 * 这是本组最重要的一条：用户点过删除（钮已变成「确认删除？」）之后，完全可能去点列表里**另一场**
 * 会话——此时如果确认态只是一个 `boolean`，钮上那句「确认删除？」**还在**，而下一次点击删掉的
 * 是**新那场**——用户从没想过要删的那场。`LEARNINGS #004-02` 的同款：两个投影（钮上的文案 与
 * 它真会删的那一场）必须**按构造**一致，不能靠注释约定同步。把「待删的是哪一场」存成 id，
 * 判据写 `待删() === props.sessionID`，这条一致性就是结构性的：④ 那条用例钉的就是它。
 */
describe("删除会话（T015 / FR-010 / US4 场景 2·二次确认）", () => {
  const 两场 = (): SessionPanelData => ({
    ...夹具数据(),
    session: [造会话("ses_1", "资金分析会话"), 造会话("ses_2", "话单分析会话")],
    message: { ses_1: [造消息("msg_1", "ses_1")], ses_2: [造消息("msg_9", "ses_2")] },
  })

  /** 摆一棵树。`sessionID` 传访问器时是**活**的（④ 那条要切换它）。 */
  const 摆好 = (sessionID: string | (() => string) = "ses_1") => {
    const 事件: string[] = []
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={两场()}
          directory="/tmp/openhive-test"
          sessionID={typeof sessionID === "function" ? sessionID() : sessionID}
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onDeleteSession={(id) => 事件.push(id)}
        />
      )),
    )
    const 删除钮 = () => {
      const 钮 = 宿主.querySelector<HTMLElement>('[data-slot="session-delete"]')
      if (!钮) throw new Error('没找到删除钮（`[data-slot="session-delete"]`）')
      return 钮
    }
    return { 宿主, 事件, 删除钮, 点删除: () => 删除钮().click() }
  }

  test("① 第一下**不删**：钮自己改成「确认删除？」（`onDeleteSession` 一次都没被调）", () => {
    const { 事件, 删除钮, 点删除 } = 摆好()

    expect(删除钮().textContent).toBe("删除")

    点删除()

    // 被测属性（`LEARNINGS #004-14`：被测的那条写在伴随信号前）——**一个字节的数据都没动**。
    // 没有这条，「点了就删」的实现照样能过 ②（它只是少一次点击）。
    expect(事件).toEqual([])
    expect(删除钮().textContent).toBe("确认删除？")
  })

  test("② 第二下才删：收到**当前**会话 id，且钮回到「删除」（不给下一场留一个已确认的钮）", () => {
    const { 事件, 删除钮, 点删除 } = 摆好()

    点删除()
    点删除()

    expect(事件).toEqual(["ses_1"])
    expect(删除钮().textContent).toBe("删除")
  })

  test("③ 问的是**当前那一场**：当前是 ses_2 ⇒ 收到 ses_2（不是列表第一条 ses_1）", () => {
    // 夹具里两场**不同名不同 id**，所以「删列表第一条」与「删当前那场」在实得值上分得开。
    const { 事件, 点删除 } = 摆好("ses_2")

    点删除()
    点删除()

    expect(事件).toEqual(["ses_2"])
  })

  test("④ 确认态挂在**哪一场**上：确认到一半切换会话 ⇒ 钮当场回到「删除」，且不会顺手删掉新那场", () => {
    // 这一条是本组的**数据丢失守卫**（见上面「为什么挂在会话 id 上」）。写成 `boolean` 的实现
    // 在这一条上红：切过去之后钮**仍写着「确认删除？」**，再点一下就删掉了 ses_2。
    const [id, setId] = createSignal("ses_1")
    const { 事件, 删除钮, 点删除 } = 摆好(id)

    点删除()
    expect(删除钮().textContent).toBe("确认删除？")

    setId("ses_2")

    expect(删除钮().textContent).toBe("删除")
    点删除()
    // 切过来之后这一下只是**重新问一次**，不是「把上一条确认带过来」。
    expect(事件).toEqual([])
  })

  test("⑤ 视觉：确认态取 `danger` 前景色，平时不取（负向对照；happy-dom 量不出色 ⇒ 钉 `className`）", () => {
    // `text-v2-state-fg-danger` 是仓里现成的语义 token（`auth/change-password.tsx` 的报错行、
    // `dialog-connect-provider.tsx` 同款）——**不是**随手挑的颜色。
    // 只写正向那条时，把「删除」也刷成红色照样过（`LEARNINGS #005-07` ③）。
    const { 删除钮, 点删除 } = 摆好()

    expect(删除钮().className).not.toContain("text-v2-state-fg-danger")

    点删除()

    expect(删除钮().className).toContain("text-v2-state-fg-danger")
  })
})

/**
 * 导出会话（T016 / FR-010 · [出参：右栏能把当前会话导出成 JSON 落盘]）。
 *
 * ## 本组件这一侧只管什么
 *
 * 上游三件套（取数 / 起名 / 落盘）与「有判断的那一半」在 `session-actions.ts`（`导出会话`，
 * 那边 4 条单测）。本组件这一侧只有**一件事**要钉：**入口坐在哪、点下去交出哪一场**。
 *
 * ## 为什么入口与「删除」同居会话行（不许发明的第一条）
 *
 * 判据与 T015 给「删除」的那条**同**：它是**对当前会话**的动作（不是「切到哪一场」），
 * ⇒ 放会话行。列表里那些行是「切到哪一场」，动作自然不挂在那儿——② 就是这条的判据。
 *
 * ## 与「导出」有关的另外两条边界（写在这里免得下一个人当成漏做）
 *
 * - **失败回话不在这里**：本组件接的是 `void`（和 `onSelectSession` / `onNewSession` 一样，
 *   不回话），生产侧 `.catch(报错)` —— 全右栏只有那一处 `报错`（`#002-06`）。
 * - **不配在途守卫**：导出是可重复的读操作（连点两下最多下载两个文件），不是 T015 那两根
 *   「不可重入的写」；`在途守卫` 的注释里点名它守的是**新建 / 删除两根线**。
 */
describe("导出会话（T016 / FR-010）", () => {
  const 两场 = (): SessionPanelData => ({
    ...夹具数据(),
    session: [造会话("ses_1", "资金分析会话"), 造会话("ses_2", "话单分析会话")],
    message: { ses_1: [造消息("msg_1", "ses_1")], ses_2: [造消息("msg_9", "ses_2")] },
  })

  const 摆好 = (sessionID = "ses_1") => {
    const 事件: string[] = []
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={两场()}
          directory="/tmp/openhive-test"
          sessionID={sessionID}
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onExportSession={(id) => 事件.push(id)}
        />
      )),
    )
    const 导出钮 = () => {
      const 钮 = 宿主.querySelector<HTMLElement>('[data-slot="session-export"]')
      if (!钮) throw new Error('没找到导出钮（`[data-slot="session-export"]`）')
      return 钮
    }
    return { 宿主, 事件, 导出钮, 点导出: () => 导出钮().click() }
  }

  test("① 点了才交出去，交的是**当前**那一场（不是列表第一条）", () => {
    const { 事件, 点导出 } = 摆好("ses_2")

    // 被测属性：点之前**一次都没调**。少了这一半，「挂载即导出」的实现也能过下面那条。
    expect(事件).toEqual([])

    点导出()

    // 夹具里两场不同名不同 id ⇒「导出列表第一条」与「导出当前那场」实得值分得开。
    expect(事件).toEqual(["ses_2"])
  })

  test("② 入口坐在**会话行**上：展开列表之后，导出钮仍然只有一颗", () => {
    // 它是**对当前会话**的动作，所以与「删除」同居会话行；列表里那些行只做「切到哪一场」。
    // 变异：把导出钮渲染进列表的每一行 ⇒ 下面是红的（实得 3，期望 1）。
    const { 宿主 } = 摆好()

    宿主.querySelector<HTMLElement>('[data-slot="session-toggle"]')!.click()

    const 数 = (名: string) => 宿主.querySelectorAll(`[data-slot="${名}"]`).length
    // 对照：列表**确实**展开了（两场都在）——没有这一条，「压根没展开」也让上面那个 1 成立。
    expect(数("session-option")).toBe(2)
    expect(数("session-export")).toBe(1)
  })
})

/**
 * hover 面：**每一处各钉一条**（Step 5 · F-01）。
 *
 * ## 补的是什么
 *
 * `hover:bg-v2-overlay-simple-overlay-hover` 在本 feature 的源码里落在 **9 处**
 * （`instruction-cards.tsx` 2 处 ＋ `session-panel.tsx` **7** 处），而 Step 5 清点时**只有 1 处**
 * 有断言守着（`common-cards.test.tsx` 的溢出钮那条）。另 8 处**改回旧 token 也全套绿**
 * ——`LEARNINGS #005-07` 的老形状：一个视觉约定落 N 处，只钉一处等于没钉。
 * 本文件这 7 处 ＋ `common-cards.test.tsx` 那 2 处（卡面与溢出钮）＝ 9 处齐。
 *
 * ⚠️ 数字是 **2026-10-09** 重数的（`grep -rn 'hover:bg-v2-overlay-simple-overlay-hover'
 * packages/app/src --include=*.tsx` 去掉 `*.test.*`）：第 ⑥ 条是 2026-10-08 T016 新加的导出钮、
 * 第 ⑦ 条是 2026-10-09 新加的重命名钮——**加了出口就要回来补一条**，别让「8 处齐」这句话在
 * 新出口上悄悄失效（`LEARNINGS #005-11`）。⚠️ 第 ⑦ 条是**实现之后**补的（不是先红后绿），
 * 它的牙同样靠变异证（摘掉那颗钮的 token ⇒ 恰红 ⑦ 一条）。
 *
 * ## 为什么是 7 条、不是 1 条遍历
 *
 * `LEARNINGS #005-12`：约定落在 N 个动作上就写 N 条用例。合成一条「把这 7 个槽过一遍」时，
 * 摘掉其中一处的 token 只会让**那一条**红，而红的集合读不出「是哪个落点漏了」——这条纪律要的
 * 正是那个信息。7 条各查自己的槽 ⇒ **摘哪处、红哪条**。
 *
 * ## 判据的边界（`LEARNINGS #002-02` / `#005-15`：注解不许比断言强）
 *
 * - 只断 `className` **串**：happy-dom 不跑布局、不解析 CSS（`#005-07`）⇒ **hover 真的会不会
 *   变色量不出来**，这里证的是「那串类名还在」。它因此是**弱判据**（token 改名就失效）——
 *   每处注释里写清它守的是哪一条设计约定，免得下一个人当成随手挑的颜色改掉。
 * - 每条的**对照**是「那一处的**容器**不带 hover」：判的是「hover 落在**可点的那个叶子**上，
 *   不落在它所在的容器上」。⚠️ 它**不**防「容器与叶子同时带上」——那种改法两条都还是绿的。
 * - ⚠️ 这 5 条有一处**不是**先红后绿（实现早就在，缺的是断言）⇒ 牙靠**变异**证：
 *   逐个摘掉某一处的 token，应当**恰红那一条**（账记在 `state.md` 的 Step 5 一节）。
 */
describe("hover 面：每一处各钉一条（Step 5 · F-01）", () => {
  const HOVER = "hover:bg-v2-overlay-simple-overlay-hover"

  test("① `session-toggle`：会话名那颗钮（名字与 ▾ 是**同一颗钮**，不是一个标签）", () => {
    const 宿主 = 摆右栏()

    expect(串(宿主, "session-toggle")).toContain(HOVER)
    // 对照：`session-row` 是整行**容器**（底色 layer-01），hover 不在它身上。
    expect(串(宿主, "session-row")).not.toContain(HOVER)
  })

  test("② `session-new`：`＋ 新会话`（与同栏 `session-delete` 取同一档 token）", () => {
    const 宿主 = 摆右栏()

    expect(串(宿主, "session-new")).toContain(HOVER)
    expect(串(宿主, "session-row")).not.toContain(HOVER)
  })

  test("③ `session-delete`：确认态换的是**前景色**，hover 底色两态都在", () => {
    const 宿主 = 摆右栏()

    // 第一态（「删除」）。
    expect(串(宿主, "session-delete")).toContain(HOVER)
    // ⚠️ 第二态（「确认删除？」）也要有——`classList` 里那两项只换**前景色**，
    // 若改成「确认态顺手把 hover 也摘了」，下面是红的那一条。
    宿主.querySelector<HTMLElement>('[data-slot="session-delete"]')!.click()
    expect(串(宿主, "session-delete")).toContain(HOVER)
    expect(串(宿主, "session-row")).not.toContain(HOVER)
  })

  test("④ `session-option`：列表里能切过去的那一场（展开之后才在 DOM 里）", () => {
    const 宿主 = 摆右栏()

    // 列表用 `Show`（收起时整段不在 DOM 里），所以先展开——**不是**为了让选择器找得到而放宽判据。
    宿主.querySelector<HTMLElement>('[data-slot="session-toggle"]')!.click()

    expect(串(宿主, "session-option")).toContain(HOVER)
    // 对照：`session-list` 是浮层**容器**（白底），hover 不在它身上。
    expect(串(宿主, "session-list")).not.toContain(HOVER)
  })

  test("⑤ `skills-more`：`更多`（输入框上方右侧那颗）", () => {
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          固定技能={[{ name: "专案内勤" }]}
          技能栏可用宽={50}
        />
      )),
    )

    expect(串(宿主, "skills-more")).toContain(HOVER)
    // 对照：`session-tools` 是那一行**容器**，hover 不在它身上。
    expect(串(宿主, "session-tools")).not.toContain(HOVER)
  })

  test("⑥ `session-export`：`导出`（T016 新加的那颗，与同栏 `session-new` / `session-delete` 同档 token）", () => {
    const 宿主 = 摆右栏()

    expect(串(宿主, "session-export")).toContain(HOVER)
    // 对照同上：`session-row` 是整行**容器**，hover 不在它身上。
    expect(串(宿主, "session-row")).not.toContain(HOVER)
  })

  test("⑦ `session-rename`：`重命名`（2026-10-09 新加的那颗，与同栏 `session-export` 同档 token）", () => {
    const 宿主 = 摆右栏()

    expect(串(宿主, "session-rename")).toContain(HOVER)
    // 对照同上：`session-row` 是整行**容器**，hover 不在它身上。
    expect(串(宿主, "session-row")).not.toContain(HOVER)
  })
})

/**
 * 右栏版面（2026-10-08 用户第二次裁定）。
 *
 * 要求原话：「右栏容器上沿往下 40px 位置，水平绘制横线，用以区分右栏的顶栏区域，水平线的颜色
 * DFDFDF，右栏容器左侧、右侧留出 10px 的空白区域，目前，输出的文字紧贴着边缘，十分丑陋。」
 *
 * ⚠️ 上面那句里的「10px」**已由用户于同日改口**：「这里的 10px 还是要调整为 16px」⇒ 落地的数是
 * **16px**（`px-4`）。原话留着只作来历，**当前值一律以下面的断言与产品码为准**——别照那句抄 10px。
 *
 * 三条裁定（提问后用户选定）：
 * 1. 横线颜色**复用** `border-border-base`：仓里**没有**等于 #DFDFDF 的 token（`grey-400`
 *    = #dbdbdb 差 4/255、`grey-300` = #eeeeee 差 15/255），而该 token 在顶栏自身的 `layer-01`
 *    （#FAFAFA）上合成 ≈ #E1E1E1（差 2/255）。为一个肉眼分不出的差去新增 token = 白给
 *    `theme.css` 两处镜像 ＋ 重跑两个生成物，不划算。
 * 2. 16px **只垫内容区**——顶栏那条 `layer-01` 灰底仍要铺满卡片全宽。
 * 3. 40px 是用户给的**数**，所以顶栏用 `h-10` **钉死**（而非「自然高度是多少算多少」）。
 *
 * ⚠️ **2026-10-14 用户第三次改了口径**：右侧 16 → **28px**（左仍 16）⇒ 落地类是 `pl-4 pr-7`，
 * 不再是 `px-4`。上面第 2 条的**落点**约束不变（仍只垫内容区），只是右侧的数变了。
 *
 * ⚠️「文字贴边」的落点已定性（读源码，不是推断）：`session-turn.css` 的
 * `[data-component="session-turn"]` 与 `[data-slot="session-turn-message-content"]`
 * **都没有水平 padding**（整个文件只有 `padding-top` / `padding-bottom` 四条），而右栏的滚动区
 * `[data-slot="session-turns"]` 也没有 ⇒ 文字一路贴到卡片边。同栏的 `session-tools`（`px-3`
 * = 12px）与 `session-hero`（`p-3` = 12px）**不动**——只改坏了的那一层（外科手术）。
 *
 * ⚠️ happy-dom 不跑布局、不解析 Tailwind ⇒ 本组只能断 class 串（`LEARNINGS #005-07`）。
 * 「真的是 40px / 16px」这两个**像素数**要真浏览器复核，见 E2E。
 */
describe("右栏版面：顶栏分界线 ＋ 内容区左右留白", () => {
  test("顶栏钉在 40px 高，下沿一条 border-base 横线（把顶栏区域划出来）", () => {
    const 顶栏 = 串(摆右栏(), "session-row")

    // `h-10` = 2.5rem = 40px（根字号未被改，实测确认；像素值仍待真浏览器复核）。
    // 之所以**钉死**而不是让它按内容自然高：用户给的是一个**数**（40px），自然高（≈36px）
    // 会让横线落在不是他要的那条线上。
    const 类 = 类集(顶栏)
    expect(类).toContain("h-10")
    expect(类).toContain("border-b")
    expect(类).toContain("border-v2-border-border-base")
  })

  /**
   * 2026-10-14 用户实报「短横（索引轨）压住了输入输出的内容」⇒ 右侧留白 16 → **28px**
   * （`px-4` ⇒ `pl-4 pr-7`）。右边多出来的 12px 是**给索引轨让的走廊**：轨道浮在滚动条内侧，
   * 短横能压到正文就说明它没落在留白里（真栈实测改前正文右缘与短横左缘**正好相等**，间隙 0）。
   *
   * ⚠️ 左右**故意不对称**（16 / 28）：别为了让这条断言看着顺眼把左边也加到 28。
   * 两个数的合起来的效果（正文与短横之间**恒 17px**，与滚动条宽度无关）是几何 ⇒ 真判据在
   * `e2e/real-stack/session-nav-real.spec.ts` 的 ①b（`LEARNINGS #005-07`：这里只能断 class 串）。
   */
  test("消息流左留 16px、右留 28px（输出文字不贴边，右边还给索引轨让出走廊）", () => {
    const 类 = 类集(串(摆右栏(), "session-turns"))
    expect(类).toContain("pl-4")
    expect(类).toContain("pr-7")
  })

  /**
   * 对照（`#005-07` 第 ② 条）：这 16px **只许**落在内容区那一层，不许落在顶栏、也不许落在
   * **容器**上。
   *
   * 两个落点各钉一条，因为它们是**两种不同的错法**，而第一版只写了第一个：
   *
   * - **落在顶栏自己身上** ⇒ 顶栏那条 `layer-01` 灰底左右各被截掉 16px，「铺满卡片全宽」落空。
   * - **落在外层容器上**（`session-panel` 根节点）⇒ 整块内容一起内缩，顶栏的灰底同样被截窄
   *   ——**这条第一版漏了**：变异实测（把内缩类从 `session-turns` 挪到根节点）时，
   *   第一版那条对照**照样绿**，只有上面那条正向断言红了。也就是说第一版的注释
   *   （「一个把内缩加到根节点的实现照样全绿」）**把这条断言说强了**——`LEARNINGS #005-15`：
   *   别让注释比断言强，要么补牙、要么改描述。这里选**补牙**。
   *
   * ⚠️ 但这不是「灰底铺满全宽」的**完整**判据：真正的几何（灰底到底铺到哪儿）happy-dom 量不出来
   * ——`LEARNINGS #005-07`。本组是那条真浏览器判据的**形状哨兵**，不是它的替代。
   */
  test("对照：左右留白不落在顶栏上——灰底仍要铺满卡片全宽", () => {
    const 类 = 类集(串(摆右栏(), "session-row"))
    expect(类).not.toContain("pl-4")
    expect(类).not.toContain("pr-7")
  })

  test("对照：左右留白也不落在外层容器上（否则整块内容一起内缩，顶栏灰底照样被截窄）", () => {
    const 根 = 摆右栏().querySelector<HTMLElement>('[data-component="session-panel"]')
    if (!根) throw new Error('没找到 [data-component="session-panel"]')
    const 类 = 类集(根.className)
    expect(类).not.toContain("pl-4")
    expect(类).not.toContain("pr-7")
  })
})

/**
 * `/` 面板的池子（2026-10-11）——旧的池子是 `projection.all`（本机 2 条开发工具 skill），
 * 新的池子是「服务端命令 ＋ 上游内建」，两源都由外面喂进来（本组件取不到 context）。
 *
 * ⚠️ 本组只钉「池子里有什么」：浮层几何、滚动、模糊匹配归真栈
 * （`e2e/real-stack/right-pane-slash-and-model-real.spec.ts`；`LEARNINGS #005-07`：
 * happy-dom 没有 CSS 引擎）。
 */
describe("`/` 面板的池子（两源）", () => {
  /** `useFilteredList` 底下是 `createResource`——结果**不是同步**就绪的（同 Hero 那组的 10ms）。 */
  const 歇 = () => new Promise((r) => setTimeout(r, 10))

  test("服务端命令进池子：`data.command` 的每一条都画出来了，`label` 带斜杠", async () => {
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={{
            ...夹具数据(),
            // ⚠️ 形状按被调方真读的两项（`name` / `description`）——`Data` 是巨型类型，
            // 这里用收窄不是 `as`（同本文件既有口径）。
            command: [{ name: "write-as-huzhou-gongan", description: "写湖州公安材料" }],
          }}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

    打字(宿主, "/")
    await 歇()
    const 项 = [...宿主.querySelectorAll("[data-suggestion-id]")]

    expect(项.map((el) => el.getAttribute("data-suggestion-id"))).toEqual(["custom.write-as-huzhou-gongan"])
    expect(项[0].textContent).toContain("/write-as-huzhou-gongan")
  })

  test("上游内建命令也进池子（这是旧的 skill 池子从来没有的那一半）", async () => {
    const 宿主 = 摆右栏带命令([])

    打字(宿主, "/")
    await 歇()
    const id们 = [...宿主.querySelectorAll("[data-suggestion-id]")].map((el) => el.getAttribute("data-suggestion-id"))

    // 没有 slash 的那条不进（`session.hidden`），带 slash 的进。
    expect(id们).toEqual(["session.new"])
  })

  test("选中内建 ⇒ 调执行（选中即执行那一半）", async () => {
    const 收到: string[] = []
    const 宿主 = 摆右栏带命令(收到)

    打字(宿主, "/")
    await 歇()
    const 项 = 宿主.querySelector<HTMLElement>('[data-suggestion-id="session.new"]')
    expect(项, "内建那条没画出来").not.toBeNull()
    // 浮层的条目是**原生** `v2/prompt-input` 的普通 `<button>`（不是 Kobalte 菜单项）⇒ `.click()` 就够。
    项!.click()

    expect(收到).toEqual(["session.new"])
  })
})

/**
 * 底栏模型控件（2026-10-11 用户报缺陷后改造）。
 *
 * 改造前：本面板把调用方给的 `PromptInputV2SelectControl`「形状」塞进 controller 的
 * `view.model` ⇒ 原生 `PromptInputV2` 走**它自己那条 fallback**，画出一颗平铺的单选列表
 * （`session-ui/v2/components/prompt-input/index.tsx:228-244` → `:527-599`）——没有搜索框、
 * 没有滚动容器、没有「管理模型」。用户报的正是这个（截图里的体验差）。
 * 改造后：本面板收**现成的元素**，原样交给原生件的 `modelControl` 口
 * （同文件 `:43` 的 prop、`:228` 处「有它就优先用」）——**原生口优先**。
 *
 * 本组钉两件，都是**本组件这一层**的性质：
 * ① 喂进来的那个节点**原样**落在 Hero 那一块里（在、而且就是**那一个**节点）；
 * ② 喂了 `modelControl` ⇒ 原生那颗平铺控件一条都不渲染（`[aria-label="Choose model"]`）。
 *    这一条是**对上游「谁优先」那条判据的镜像**（`#003-05`）：上游哪天把优先级翻过来，
 *    它会红。⚠️ 它的 `aria-label` 串是实测来的（不是猜的）：上游那颗触发器
 *    `aria-label={i18n.t("ui.promptInput.chooseModel")}`（`index.tsx:577`），而 `useI18n()`
 *    在组件测试里 fallback 到 `en`（`ui/context/i18n.tsx` 的 `createContext(fallback)`，
 *    `en.ts` 里 = `"Choose model"`）。
 *
 * ## 它**钉不到**什么（据实记，别把它读成覆盖）
 *
 * - 「那颗钮是不是**原生富弹层**」（搜索 / 分组 / 滚动 / 管理模型）：生产喂的是
 *   `model-control.tsx` 的 `右栏模型控件`，它要 `useLocal()`——那套 context 在 `bun test` 里
 *   挂不起来（`ai-session-slot.tsx` 文件头的缺口表）。判据在**真栈**：
 *   `e2e/real-stack/right-pane-slash-and-model-real.spec.ts` 的 T3–T7。
 * - **几何**（钮坐在底栏哪一行、有没有被裁掉）：happy-dom 没有布局引擎（`#005-07`）。
 * - 「`available 的候选从哪来、选中写去哪一场会话」：那是 `useLocal()` 的判断，同样是真栈的活。
 */
describe("底栏模型控件", () => {
  /** 喂进去的**探针元素**（上面三条 `摆` 用的都是它）。 */
  const 取模型控件 = (宿主: HTMLElement) => {
    const 元素 = 宿主.querySelector<HTMLElement>('[data-probe="模型控件"]')
    if (!元素) throw new Error('没找到 [data-probe="模型控件"]')
    return 元素
  }

  test("喂进来的那个节点原样落在 Hero 输入框里", () => {
    const 宿主 = 摆右栏()

    const 底栏 = 宿主.querySelector<HTMLElement>('[data-slot="session-hero"]')
    expect(底栏, "右栏没有 Hero 那一块").not.toBeNull()
    expect(底栏!.contains(取模型控件(宿主)), "模型控件没落在 Hero 那一块里").toBe(true)
    // 「原样」还要看一眼**内容**：换了个同形状的空壳也算没接对。
    expect(取模型控件(宿主).textContent).toBe("右栏这一颗")
  })

  /**
   * ⚠️ **这一条不是那次改动的守护者**（2026-10-11 ④ 步变异实测，据实记，`#003-03` 第三类）：
   * 把修复拆掉（`modelControl={undefined}`）之后它**照旧绿**——因为上游
   * `prompt-input/index.tsx:228-244` 的 fallback 只有在 `view.model` **也给上了**时才画那颗平铺控件，
   * 而本组件这次已经把 `view.model` 整个摘掉了 ⇒ 两个分支都不画。
   * 它真正钉的是**上游那句 `<Show>` 的优先级**（喂了 `modelControl` 就不走 fallback），
   * 也就是「本组件将来若把 `view.model` 加回来」时的第一道网——留着有用，但别读成
   * 「这次改动被它守着」。这次改动的那条守护者是上面那条（拆掉后恰好 1 条红，就是它）。
   */
  test("喂了 `modelControl` ⇒ 原生那颗平铺控件一条都不渲染（原生口优先，钉的是上游那句 `Show`）", () => {
    const 宿主 = 摆右栏()

    expect(宿主.querySelectorAll('[aria-label="Choose model"]')).toHaveLength(0)
  })
})

/**
 * 思考过程的显示：**右栏跟随全局设置**（2026-10-11 用户报文）。
 *
 * 现场：右栏把每轮思考全文按 markdown 铺开 ⇒ 屏幕被「内心戏」占满，用户往上翻找之前的
 * 结论要先趟过一大片。根因是**右栏这一处从未接线**——`session-panel.tsx` 调 `SessionTurn`
 * 时没传 `showReasoningSummaries`，于是吃到上游默认值 `true`（`session-turn.tsx:332` 的
 * `props.showReasoningSummaries ?? true`）⇒ `partState` 把 reasoning 判为 `"visible"`
 * （同文件 `:109-112`）⇒ 整段展开。主会话区（`message-timeline.tsx:1188`）传了
 * `settings.general.showReasoningSummaries()`（默认 `false`）⇒ 只显示「思考中… ＋ 首行标题」。
 * **两块面从此同一条口径。**
 *
 * 缺口（如实记，`LEARNINGS #006-27`）：「设置 ↦ 这个 prop」那一条接线在
 * `ai-session-slot.tsx`（该层挂不起来测），本组只钉**收到 prop 之后**的行为。
 */
describe("思考过程的显示：右栏跟随全局设置（showReasoningSummaries）", () => {
  /**
   * 摆一棵**带思考**的右栏，`showReasoningSummaries` 由参数给。
   *
   * ⚠️ 与 `摆右栏` 同源、只换夹具与这一个 prop（`#002-06`：同一个判断不要两处各写一份）。
   */
  const 摆带思考 = (showReasoningSummaries: boolean) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={带思考的对话()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={showReasoningSummaries}
        />
      )),
    )

  const 数思考 = (宿主: HTMLElement) => 宿主.querySelectorAll('[data-component="reasoning-part"]').length
  const 数回答 = (宿主: HTMLElement) => 宿主.querySelectorAll('[data-component="text-part"]').length

  test("设置关 ⇒ 右栏不铺思考全文（0 个 reasoning-part），而回答照旧落屏", () => {
    const 宿主 = 摆带思考(false)

    // 被测属性（放最前，`#004-14`：红时要先看到是哪条）。
    expect(数思考(宿主), "设置关着，右栏还是把思考全文铺出来了").toBe(0)
    // 只该藏思考，不该连回答一起藏——防「一关就把整条助手消息藏没」的假修。
    expect(数回答(宿主), "连回答都被一起藏掉了").toBe(1)
  })

  test("设置开 ⇒ 思考全文照旧展开（反面：不是「一律不渲染思考」）", () => {
    // ⚠️ 这条钉的是「设置开时行为与改前逐字相同」——防有人为了修这个缺陷把思考**无条件**藏掉。
    // 它**不是**上面那条的守护者；真正的守护者是上面那条（拆掉 prop 传递后它会红）。
    const 宿主 = 摆带思考(true)

    expect(数思考(宿主), "设置开着，思考却没渲染（把思考一律藏掉了？）").toBe(1)
    expect(数回答(宿主)).toBe(1)
  })
})

describe("拖文件 / 文件夹行到右栏会话框 ⇒ 自动填路径引用（005 · 2026-10-13 用户提出）", () => {
  /**
   * 在右栏会话框的表单上发一次**真实的** `drop`。
   *
   * ⚠️ happy-dom **没有 `DragEvent`** ⇒ `dataTransfer` 只能自己造一个替身，且只实现被测代码
   * 真读的那一个方法 `getData("text/plain")`（替身只需喂到被测项）。载荷为 `undefined` 时
   * 连 `dataTransfer` 都不给（模拟「没有 dataTransfer 的 drop」）。
   *
   * 发在**表单**上（不是编辑器上）：`interaction.ts` 的 `onDrop` 挂的就是表单那句 JSX，
   * 且本用例要的正是「经右栏真正读的那道口进来」。
   */
  const 拖入 = (宿主: HTMLElement, 载荷: string | undefined) => {
    const 表单 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input-v2"]')
    if (!表单) throw new Error('没找到右栏会话框的表单（[data-component="prompt-input-v2"]）')
    const 事件 = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(事件, "dataTransfer", {
      value: 载荷 === undefined ? undefined : { getData: (型: string) => (型 === "text/plain" ? 载荷 : "") },
    })
    表单.dispatchEvent(事件)
  }

  /** 编辑器里当下的路径引用——读**DOM**（`data-mention` / `data-path`），不读 store。 */
  const 读引用 = (宿主: HTMLElement) =>
    [...宿主.querySelectorAll<HTMLElement>('[data-component="prompt-input"] [data-mention]')].map((节点) => ({
      类型: 节点.dataset.mention,
      路径: 节点.dataset.path,
      字: 节点.textContent,
    }))

  test("拖一个文件行 ⇒ 会话框里出现引用，且指向的正是被拖的那个文件", () => {
    const 宿主 = 摆右栏()

    拖入(宿主, "file:报告.docx")

    const 引用 = 读引用(宿主)
    expect(引用.length, "拖完一个文件，会话框里一条引用都没出现").toBe(1)
    // ⚠️ 只钉「有东西」不够：作用对象也得钉（`LEARNINGS #005-19`：能开 ≠ 开在谁身上）。
    expect(引用[0]?.路径, "引用指向的不是被拖的那个文件").toBe("报告.docx")
    expect(引用[0]?.字).toBe("@报告.docx")
  })

  test("拖一个文件夹行 ⇒ 尾斜杠留在引用里（文件夹与文件在会话框里分得开）", () => {
    const 宿主 = 摆右栏()

    拖入(宿主, "file:资金流水/")

    expect(读引用(宿主)[0]?.路径, "文件夹的尾斜杠被吃掉了").toBe("资金流水/")
  })

  test("拖一段普通文本（不是文件引用）⇒ 当正文插进会话框", () => {
    const 宿主 = 摆右栏()

    拖入(宿主, "张三\t1200\r\n李四\t880\r\n")

    expect(输入框里的话(宿主) ?? "", "普通文本没被当正文插进去").toContain("张三")
    // 反面：也不许把它当引用（`#005-19`：能开 ≠ 开在谁身上）
    expect(读引用(宿主).length, "普通文本被当成了文件路径引用").toBe(0)
  })

  test("拖超过 50 行 ⇒ 一个字都不插", () => {
    const 宿主 = 摆右栏()
    const 五十一行 = Array.from({ length: 51 }, (_, i) => `第${i}行`).join("\r\n")

    拖入(宿主, 五十一行)

    expect((输入框里的话(宿主) ?? "").trim(), "超限的文本被插进去了").toBe("")
  })

  test("拖 51 行 ⇒ 屏幕上出现提示（判据 8 拖拽路的『提示』后半）", async () => {
    // 走 `挂带提示`（并排挂真 toast 区域），其余与上面那条同型。
    const 宿主 = 挂带提示(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )
    const 五十一行 = Array.from({ length: 51 }, (_, i) => `第${i}行`).join("\r\n")

    拖入(宿主, 五十一行)
    await 歇()

    // 断在**字符串**上、不把 DOM 节点交给 `expect`（`LEARNINGS #005-01`）。
    expect(document.body.textContent ?? "").toContain(发送失败提示("行数超限"))
  })

  test("会话框里已打的字不被吞：引用追加在后面，原文照旧在", () => {
    const 宿主 = 摆右栏()
    打字(宿主, "帮我看看")

    拖入(宿主, "file:报告.docx")

    const 话 = 输入框里的话(宿主) ?? ""
    expect(话.startsWith("帮我看看"), `已经打好的字被吞了或被挤到后面：${JSON.stringify(话)}`).toBe(true)
    expect(读引用(宿主)[0]?.路径).toBe("报告.docx")
  })

  /**
   * 用户实报（2026-10-13）：**只能拖一个，拖第二个没有任何反应**。
   *
   * 根因在上游 `prompt-input/store.ts` 的 `addMention`：它用
   * `text.slice(0, cursor).lastIndexOf("@")` 反推「要替换的 @ 在哪」，前提是**调用前用户刚敲了一个 @**
   * （提示列表选中那一刻）。拖拽这个入口没敲 @ ⇒ 第二次拖时，文本里唯一的 @ 来自**上一次插进去的
   * 引用自己**（`@报告.docx` 的 content 以 @ 开头）⇒ 它会去替换「从上一次的 @ 到光标」这一整段，
   * 而这段**跨越了那个引用 part** ⇒ `insertMention` 里没有文本片段容纳得下 ⇒ 原样返回 ⇒ 新引用被
   * 静默丢弃（连用户打的字都不动）。第一次之所以能成，只因为初始文本里没有 @。
   *
   * ⚠️ 这一条**必须连拖两次**：单拖那条（上面第 1 条）在缺陷态下也是绿的——它正好落在
   * 「文本里没有 @" 的那个特例上（`LEARNINGS #005-19`：能开 ≠ 开在谁身上；这里是「一次能成 ≠ 次次能成」）。
   */
  test("连着拖第二个 ⇒ 两条引用都在，各自指向被拖的那个", () => {
    const 宿主 = 摆右栏()

    拖入(宿主, "file:报告.docx")
    拖入(宿主, "file:资金流水/")

    const 引用 = 读引用(宿主)
    expect(引用.length, `拖了两个，会话框里只有 ${引用.length} 条引用（第二个被静默吞了）`).toBe(2)
    // 两条**各自**指向被拖的那个：既不是第二条把第一条替换掉，也不是同一条复制了两份。
    expect(引用[0]?.路径).toBe("报告.docx")
    expect(引用[1]?.路径, "第二条引用指错了对象").toBe("资金流水/")
  })
})

/**
 * 索引轨 / 快速跳转（2026-10-14，用户点名照 DeepSeek 的做法做）。
 *
 * 用户报的痛点是：「AI 会话区域，用户的提问逐步增加、模型输出的内容也不断增加，这就带来了一个
 * 用户困惑：不能在大量的信息中快速找到之前的用户输入和对应的模型输出内容。」
 *
 * 轨本身（短横 / 面板 / 悬停预览 / 点击回调）已经由 `session-nav.test.tsx` 单独钉住了。**这一组
 * 只管本组件这边那一半**——数据喂得对不对、位置算得对不对、点下去之后视野动没动。
 *
 * ⚠️ 三条**本层量不到**的东西（`LEARNINGS #005-07`：happy-dom 不跑布局）：
 * 「短横是不是真落在右侧那条留白里」「面板有没有被祖先裁掉」「滚过去之后自动跟随会不会把视野拽回来」
 * ——这三条的真判据在真栈 `e2e/real-stack/session-nav-real.spec.ts`。本层不假装覆盖了它们。
 */
describe("索引轨 / 快速跳转（2026-10-14 用户点名照 DeepSeek 的做法做）", () => {
  /**
   * 摆一棵右栏，**会话 id 与数据都可由用例改**（切会话那条要它）。
   *
   * 与模块级的 `摆右栏` 的差别只有这一点：那个是「一场会话摆到死」的，测不了「换了会话会怎样」。
   */
  const 摆会话 = (data: SessionPanelData, 初会话 = "ses_1") => {
    const [sessionID, setSessionID] = createSignal(初会话)
    const [数据, set数据] = createSignal(data)
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={数据()}
          directory="/tmp/openhive-test"
          sessionID={sessionID()}
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onSubmitPrompt={() => Promise.resolve(true)}
        />
      )),
    )
    return { 宿主, setSessionID, set数据 }
  }

  const 轨 = (宿主: HTMLElement) => 宿主.querySelector<HTMLElement>('[data-slot="session-nav"]')
  const 刻度 = (宿主: HTMLElement) =>
    [...宿主.querySelectorAll<HTMLElement>('[data-slot="session-nav-tick"]')]
  /**
   * 带强调色的那一枚的**序号**（不在 / 一枚都不带 ⇒ `-1`）。
   *
   * 断**序号**而不是断某个 id：轨上只有 `data-active` 这一个记号，而序号恰好也是「第几轮」——
   * 两个方向都能分辨（点第 2 枚有没有生效、清掉之后是不是回到了最后一条）。
   */
  const 活跃序号 = (宿主: HTMLElement) =>
    刻度(宿主).findIndex((枚) => 枚.getAttribute("data-active") === "true")

  const 滚动盒 = (宿主: HTMLElement) => {
    const 盒 = 宿主.querySelector<HTMLElement>('[data-slot="session-turns"]')
    if (!盒) throw new Error('没找到 `[data-slot="session-turns"]`（滚动容器换地方了？）')
    return 盒
  }

  /**
   * 给滚动盒装一副**假滚动条**（只假 `offsetWidth` / `clientWidth` 这两个读法）。
   *
   * ⚠️ **必须在挂载之后才装得上去**（元素还不存在时没有对象可定义），所以「量一次」那件事只能靠
   * **再触发一次量**来观测（本组用「再来一轮」触发）。这与自动跟随那组的 `装假几何` 是同一个思路：
   * 假的是它拿来算的**输入**，不是它算的**东西**（`LEARNINGS #006-08`）。
   */
  const 装滚动条宽 = (盒: HTMLElement, 宽: number) => {
    Object.defineProperty(盒, "offsetWidth", { get: () => 400, configurable: true })
    Object.defineProperty(盒, "clientWidth", { get: () => 400 - 宽, configurable: true })
  }

  /** 给一个元素装一副假矩形（只填 `滚到那一轮` 真读的那一项）。 */
  const 装矩形 = (元素: Element, 顶: number) =>
    Object.defineProperty(元素, "getBoundingClientRect", { value: () => ({ top: 顶 }), configurable: true })

  /**
   * 把滚动盒的 `scrollTo` 换成一个**只记账、不动**的空实现。
   *
   * 用来把「滚没滚」这件事从「强调色落在哪一枚」那几条判据里摘出去：不摘的话，那几条要先有一副
   * 真几何才跑得起来，而它们想说的根本是另一件事（`LEARNINGS #005-19`：作用对象与「有没有发生」
   * 是两条独立判据）。真正量「滚到哪」的是下面那条 ⑥。
   */
  const 静音滚动 = (盒: HTMLElement) =>
    Object.defineProperty(盒, "scrollTo", { value: () => {}, configurable: true })

  // ── 夹具：一场三轮、一场两轮（切会话那条要两场） ────────────────────────────────
  const 两场多轮 = (): SessionPanelData => ({
    session: [造会话("ses_1", "资金分析会话"), 造会话("ses_2", "话单分析会话")],
    session_status: {},
    session_diff: {},
    message: {
      ses_1: [造消息("usr_1", "ses_1"), 造消息("usr_2", "ses_1"), 造消息("usr_3", "ses_1")],
      ses_2: [造消息("oth_1", "ses_2"), 造消息("oth_2", "ses_2")],
    },
    part: {
      usr_1: [造文本块("prt_1", "usr_1", "第一问")],
      usr_2: [造文本块("prt_2", "usr_2", "第二问")],
      usr_3: [造文本块("prt_3", "usr_3", "第三问")],
    },
    command: [],
  })

  test("① 只有一轮 ⇒ 轨不出现；两轮起才出现（一轮的会话没什么可跳的）", () => {
    expect(轨(摆会话(对话(1)).宿主)).toBe(null)
    expect(轨(摆会话(对话(2)).宿主), "两轮就该出现了").not.toBe(null)
  })

  test("② 每一轮一枚短横，顺序就是时间顺序", () => {
    expect(刻度(摆会话(对话(3)).宿主).length).toBe(3)
  })

  test("③ 轨是滚动盒的**兄弟**、同挂在那层包壳下（放进去会被 `overflow-y:auto` 连它一起裁）", () => {
    const { 宿主 } = 摆会话(对话(2))
    const 盒 = 滚动盒(宿主)
    const 导航 = 轨(宿主)!

    // 判据是**两件一起**：不落在滚动盒里（裁不掉），但和它同父（于是 `absolute` 的定位基准就是
    // 滚动区那一块，而不是整根右栏——右栏上面还有会话行、下面还有输入框）。
    expect(盒.contains(导航), "轨落进滚动盒里了 ⇒ 那颗往左弹的面板会被裁掉").toBe(false)
    expect(导航.parentElement).toBe(盒.parentElement)
  })

  test("④ 默认「当前」是最后一条（用户原话：「最下面的表示最近的一次」）", () => {
    expect(活跃序号(摆会话(对话(3)).宿主)).toBe(2)
  })

  test("⑤ 点第 2 枚 ⇒ 强调色落到**第 2 枚**上（不是第一枚、也不是最后一枚）", () => {
    const { 宿主 } = 摆会话(对话(3))
    静音滚动(滚动盒(宿主))

    刻度(宿主)[1].click()

    expect(活跃序号(宿主)).toBe(1)
  })

  test("⑥ 点某一枚 ⇒ 真把滚动盒滚到**那一轮**（锚点是 `[data-message]`，不是按序号数子节点）", () => {
    const { 宿主 } = 摆会话(对话(3))
    const 盒 = 滚动盒(宿主)

    // 假几何：盒子此刻停在 100，盒顶在屏幕 200；第 2 轮那个气泡的顶边在屏幕 500。
    // ⇒ 它现在在盒子里位于 500-200 = 300 处，而盒顶那条线对应 `scrollTop` ⇒ 要滚到 100+300。
    let 位置 = 100
    Object.defineProperty(盒, "scrollTop", {
      get: () => 位置,
      set: (值: number) => void (位置 = 值),
      configurable: true,
    })
    装矩形(盒, 200)
    装矩形(宿主.querySelector('[data-message="usr_2"]')!, 500)
    const 滚过: Array<{ top?: number; behavior?: string }> = []
    Object.defineProperty(盒, "scrollTo", {
      value: (选项: { top?: number; behavior?: string }) => void 滚过.push(选项),
      configurable: true,
    })

    刻度(宿主)[1].click()

    expect(滚过).toEqual([{ top: 400, behavior: "smooth" }])
  })

  test("⑦ 右偏移 ＝ **实量**的滚动条宽 ＋ 2（不是一个拍出来的数）", async () => {
    const { 宿主, set数据 } = 摆会话(对话(2))
    const 盒 = 滚动盒(宿主)

    // 没装假几何 ⇒ 量出来是 0 ⇒ 只剩那条 2px 的缝。
    expect(轨(宿主)!.style.right).toBe("2px")

    // 装一副「有 15px 滚动条」的几何，再来一轮让重量一次。**两句话都不能省**：只钉一边的话，
    // 一个写死的字面量总能满足其中一句。
    装滚动条宽(盒, 15)
    set数据(对话(3))
    await 歇()

    expect(轨(宿主)!.style.right).toBe("17px")
  })

  test("⑧ 换会话 ⇒ 把「点过的」清掉（再切回来时强调色在最新那条，不在上次点的那条）", async () => {
    const { 宿主, setSessionID } = 摆会话(两场多轮())
    静音滚动(滚动盒(宿主))

    刻度(宿主)[0].click()
    expect(活跃序号(宿主), "先证「点得动」").toBe(0)

    setSessionID("ses_2")
    await 歇()
    setSessionID("ses_1")
    await 歇()

    expect(活跃序号(宿主)).toBe(2)
  })

  test("⑨ 提交一句话 ⇒ 把「点过的」清掉（视野回底部了，强调色也得跟着回最新那条）", async () => {
    const { 宿主 } = 摆会话(对话(3))
    静音滚动(滚动盒(宿主))

    刻度(宿主)[0].click()
    expect(活跃序号(宿主), "先证「点得动」").toBe(0)

    打字(宿主, "再查一下这个账户")
    回车(宿主)
    await 歇()

    expect(活跃序号(宿主)).toBe(2)
  })
})

/**
 * 中栏「发到会话」在**右栏这一头**的接线（2026-10-14）。
 *
 * ⚠️ 这一组测的是**模块级接线盒**（`send-to-session.ts`）⇒ 它在用例之间活着。
 * 本文件底层已有 `afterEach` 收 `挂过的`，但收的是组件；收件口是**另一件事**。
 * 每条用例自己开、本文件的 `afterEach` 兜底（见下方那条补充）。
 */
describe("中栏发来的文本（接线盒那一头，2026-10-14）", () => {
  test("挂上之后 ⇒ 收到的文本进输入框", () => {
    const 宿主 = 摆右栏()

    expect(发送到会话("张三\t1200")).toEqual({ ok: true })
    expect(输入框里的话(宿主) ?? "").toContain("张三")
  })

  /**
   * 判据 9：**逐字等于**所选内容 —— 不多一个 `@`、不少一字。
   * ⚠️ 必须 `toBe` 全等，**不能**用 `toContain`：正文路若照抄文件引用那条的 `addText("@")`
   * （见 `onDrop` 注释），`toContain("张三")` 照样绿 —— 那条断言是空转的。
   * 变异：在登记的收件口里、`addText(文本)` **之前**加一句 `addText("@")` ⇒ 这条必红。
   */
  test("正文逐字进框：不多一个 `@`、不少一字", () => {
    const 宿主 = 摆右栏()

    发送到会话("张三\t1200")

    expect(输入框里的话(宿主)).toBe("张三\t1200")
  })

  /**
   * 009 T015：详情页「▶ 让 AI 助手执行此 skill」用**替换**方式，与指令卡「点卡片 = 填入一句话」
   * 同一个语义（`input.changed` 也是替换）。用户已在框里打了半句时，替换后**只剩新指令**——
   * 追加会拼成「我原来写的半句请使用「…」这个 skill：…」，谁也读不通。
   *
   * 变异：把收件口里的 `setText` 换回 `addText`（或忽略 `方式`）⇒ 本条必红（实得原半句 + 新指令）。
   */
  test("「替换」方式 ⇒ 框里只剩新指令，不粘在原有半句后面", async () => {
    const 宿主 = 摆右栏()

    打字(宿主, "我原来写的半句")
    await 歇()
    expect(输入框里的话(宿主)).toBe("我原来写的半句") // 先证「原有半句真的在框里」

    发送到会话("请使用「资金流向研判」这个 skill：按账户汇总资金往来", "替换")
    await 歇()

    expect(输入框里的话(宿主)).toBe("请使用「资金流向研判」这个 skill：按账户汇总资金往来")
  })

  /**
   * 判据 6 的前半：插完把焦点交还输入框（用户可直接接着打字）。
   *
   * ⚠️ 插完聚焦走 `controller.restoreFocus()`（`session-panel.tsx:585`），其 rAF 在
   * `session-ui/src/v2/components/prompt-input/interaction.ts:246-251`
   * （`const restoreFocus = … => { requestAnimationFrame(() => editor?.focus()) }`）⇒
   * **等条件、不等时间**（`LEARNINGS #006-31`）：happy-dom 的 rAF 什么时候跑、跑不跑，是它的事；
   * 钉死「让一拍」等于把判据押在环境的调度细节上（`#006-19` 同族：API 在、回调不触发）。
   *
   * 被聚焦的元素已核实是**编辑器自己**：`data-component="prompt-input"` 挂在那个
   * `contenteditable` 的 div 上（`prompt-input/index.tsx:147-157`），而 `editor` 正是它
   * （ref 回调里 `controller.setEditor(element)`）⇒ 断言 `document.activeElement` 就是它。
   *
   * 若这条**等满轮数仍不成立**：那是 happy-dom 的 rAF 真不跑（环境），按缺口表口径把那半句挪到
   * 真栈（Task 6 Step 3）人眼确认，**不要**留一条恒绿/恒红的用例充数。
   */
  test("插完之后 ⇒ 焦点落在输入框上", async () => {
    const 宿主 = 摆右栏()
    const 编辑器 = 宿主.querySelector('[data-component="prompt-input"]')

    发送到会话("张三")
    for (let i = 0; i < 50 && document.activeElement !== 编辑器; i++) await 歇()

    // ⚠️ 比较**布尔**，不把节点喂给 `expect`（`LEARNINGS #005-01`：红了会把整轮挂死）
    expect(document.activeElement === 编辑器, "焦点没交还给输入框").toBe(true)
  })

  /**
   * 判据 6 / 9 的**端到端**：中栏右键点「发送到会话」⇒（接线盒）⇒ 真 `SessionPanel` 的输入框
   * ⇒ 焦点回输入框。上面那条「正文逐字进框」只钉了**右栏这一头**（直接调 `发送到会话`），
   * `content-menu.test.tsx` 只钉了**中栏那一头**（收件口是手工 `订阅会话输入` 的替身）；这一条把
   * 两头接起来，钉的是**一整条链**。
   *
   * ⚠️ 为什么组件层能成立（评审已核实，别重新论证）：`摆右栏` 挂的是真 `SessionPanel`、经
   * `订阅会话输入` 登记的是**真收件口**；而 `内容菜单` import 的 `@/ai-session/send-to-session`
   * 与本文件 import 的 `./send-to-session` 是**同一个模块实例**（同一模块域）⇒ 点菜单那一下
   * 会走到右栏真正的 `addText` + `restoreFocus`。只有「原生拖拽 / 原生选区 / 裸键盘打字」三样
   * 才真的需要浏览器。
   *
   * 变异：把 `content-menu.tsx` 里 `发送` 对 `发送到会话(这次的选区)` 的那次调用注释掉
   * （`content-menu.tsx:58`）⇒ 「点之后文本逐字进框」那句必红（实得 `""`）——文本没经这条链
   * 到不了输入框。
   */
  test("中栏右键 ⇒ 真收件口 ⇒ 真输入框 ⇒ 焦点回输入框", async () => {
    const 宿主 = 摆右栏(() => (
      <内容菜单 取选区={() => "张三\t1200"}>
        <div data-slot="内容区">正文</div>
      </内容菜单>
    ))

    // 点之前：真编辑器是空的——让「文本是经这条链来的」当场自明。
    expect(输入框里的话(宿主)).toBe("")

    // 在内容区上派一次右键（happy-dom 没有真实指针，直接派事件）。
    宿主.querySelector("[data-slot='内容区']")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
    )
    await 歇()

    // 点「发送到会话」那一项：**真实指针序列** `pointerdown` + `pointerup`，不能用 `.click()`——
    // Kobalte 的选择发生在 `pointerup`，`.click()` 触发不到 `onSelect`（`LEARNINGS #006-37`）。
    // 菜单渲染在 Portal（`document.body`）里，不在宿主里；找不到就**抛**，不静默（`#005-38`）。
    const 项 = [...document.querySelectorAll<HTMLElement>("[data-slot='context-menu-item']")].find(
      (el) => el.textContent?.includes("发送到会话"),
    )
    if (!项) throw new Error("菜单里没有「发送到会话」这一项")
    for (const 类型 of ["pointerdown", "pointerup"])
      项.dispatchEvent(
        new PointerEvent(类型, { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }),
      )
    await 歇()

    // 点之后：文本**逐字等于**所选内容——`toBe` 全等，不能用 `toContain`（正文路若多插一个 `@`，
    // `toContain("张三")` 照样绿，`LEARNINGS #006-22` 同族）。
    expect(输入框里的话(宿主)).toBe("张三\t1200")

    // 焦点回到输入框（判据 6 的前半）：等条件、不等时间；比较**布尔**，不喂节点（`#005-01`）。
    const 编辑器 = 宿主.querySelector('[data-component="prompt-input"]')
    for (let i = 0; i < 50 && document.activeElement !== 编辑器; i++) await 歇()
    expect(document.activeElement === 编辑器, "焦点没交还给输入框").toBe(true)
  })

  test("卸载之后 ⇒ 收件口收回，发送报「没有会话」", () => {
    摆右栏()
    挂过的.pop()!() // 卸载这一棵——`afterEach` 就是这么收的（33-37 行）

    expect(发送到会话("张三")).toEqual({ ok: false, 原因: "没有会话" })
  })

  /**
   * 反向读取口（2026-10-31）：「从 AI 回复填入」取的是右栏登记的**最后一条助手正文**。
   *
   * ⚠️ 这一条钉的是**面板真的登记了**（`session-panel.tsx` 的 `订阅最近回复`）：详情页那组
   * 用例手工登记替身，面板不登记也照样绿。变异：删掉面板里那次 `订阅最近回复(...)` ⇒
   * 本条第 ① 句实得 `undefined`、必红。
   *
   * ① 顺带钉「正文从 `data.part[消息.id]` 拼出来」：`message[]` 的元素本身没有 `parts`，
   * 若照 `message` 里的字段硬读，这里永远取不到。
   */
  test("登记最近回复：取到最后一个助手的正文；卸载后收回", () => {
    /**
     * ⚠️ 助手消息**故意不挂 `parentID`**：挂上就会被 `SessionTurn` 认领并渲染成 Markdown，
     * 而本文件前面的「思考过程」用例已经把 session-ui 的 markdown worker 异步打成 disabled
     * （happy-dom 起不了 worker）⇒ 再渲染一次会同步抛 `MarkdownWorkerUnavailableError`。
     * 本条要钉的是**登记的那条链**（`data.message` ＋ `data.part` ⇒ 取最近回复），不是渲染，
     * 所以让助手消息留在「不被任何 turn 认领」的状态——观测面不变，也不受那个环境缺陷牵连。
     */
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={{
            ...夹具数据(),
            message: { ses_1: [造消息("usr_1", "ses_1", "user"), 造消息("ast_1", "ses_1", "assistant")] },
            part: {
              usr_1: [造文本块("prt_1", "usr_1", "帮我看看")],
              ast_1: [造文本块("prt_2", "ast_1", "第一段"), 造文本块("prt_3", "ast_1", "第二段")],
            },
          }}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
        />
      )),
    )

    expect(取最近回复()).toBe("第一段\n第二段")

    挂过的.pop()!() // 卸载这一棵
    expect(取最近回复()).toBeUndefined()
  })
})

/**
 * 真实 SessionPanel 生命周期下的跨会话一次性预填槽（026 T016 修复轮 1）。
 *
 * ⚠️ 旧用例手工 `订阅会话输入` 替身、`活着` 默认 `() => true`，绕开了真生命周期的两个事实：
 * ① `session-panel.tsx` 在 setup 阶段订阅，此时根节点 ref 尚未赋值 ⇒ `活着()` 初始为 false；
 * ② 非 keyed `<Show>` 切会话不会重跑订阅。修复靠微任务排空，让 setup 返回、ref 赋值、DOM
 * 连接完成后再消费。这一组所以**必须挂真 SessionPanel**，否则修复拆掉也不红（`#008-02`）。
 */
describe("真实 SessionPanel 生命周期下的跨会话待预填槽（026 T016 修复轮 1）", () => {
  const 会话键 = "c2VydmVy"
  const 会话页 = (id: string) => `/server/${会话键}/session/${id}`
  const 暂歇 = () => new Promise((resolve) => setTimeout(resolve, 0))

  const 摆真右栏 = (提交: string[]) =>
    挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          onSubmitPrompt={async (文本) => {
            提交.push(文本)
            return true
          }}
        />
      )),
    )

  test("FR-027：先登记再挂真右栏 ⇒ 等微任务后输入框 DOM 真的出现预填，且无自动发送", async () => {
    const 文本 = "冲突 cf-1：我选 ④ 非冲突（记误报）"
    const 提交: string[] = []
    登记待预填(文本, "ses_1", () => 会话页("ses_1"))
    const 宿主 = 摆真右栏(提交)
    expect(document.body.contains(宿主)).toBe(true)

    await 暂歇()

    expect(输入框里的话(宿主)).toBe(文本)
    expect(提交).toEqual([])
  })

  test("FR-027：无收件口时首轮排空留槽，随后挂真右栏仍能消费（订阅也要排微任务）", async () => {
    const 文本 = "冲突 cf-2：我选 ① 以新为准"
    const 提交: string[] = []
    登记待预填(文本, "ses_1", () => 会话页("ses_1"))
    await 暂歇() // 此时无收件口：首轮排空不能丢槽

    const 宿主 = 摆真右栏(提交)
    await 暂歇()

    expect(输入框里的话(宿主)).toBe(文本)
    expect(提交).toEqual([])
  })

  test("FR-027：槽只消费一次 ⇒ 第二块真右栏收不到同一条预填", async () => {
    const 文本 = "冲突 cf-3：我选 ② 以旧为准"
    const 提交甲: string[] = []
    const 提交乙: string[] = []
    登记待预填(文本, "ses_1", () => 会话页("ses_1"))
    const 宿主甲 = 摆真右栏(提交甲)
    await 暂歇()
    expect(输入框里的话(宿主甲)).toBe(文本)

    const 宿主乙 = 摆真右栏(提交乙)
    await 暂歇()
    expect(输入框里的话(宿主乙) ?? "").toBe("")
  })

  test("FR-027：当前路由不是目标 ⇒ 不消费且清槽；之后回到目标也不补发", async () => {
    const 文本 = "冲突 cf-4：我选 ③ 暂存待核实"
    let 当前 = 会话页("ses_其他")
    const 提交甲: string[] = []
    const 提交乙: string[] = []
    登记待预填(文本, "ses_1", () => 当前)
    const 宿主甲 = 摆真右栏(提交甲)
    await 暂歇()
    expect(输入框里的话(宿主甲) ?? "").toBe("")
    expect(提交甲).toEqual([])

    当前 = 会话页("ses_1")
    const 宿主乙 = 摆真右栏(提交乙)
    await 暂歇()
    expect(输入框里的话(宿主乙) ?? "").toBe("")
    expect(提交乙).toEqual([])
  })

  test("FR-027：卸载不泄漏 ⇒ 卸载后微任务不写旧面板，之后新面板仍可消费", async () => {
    const 文本 = "冲突 cf-5：我选 ④ 非冲突（记误报）"
    const 提交旧: string[] = []
    const 提交新: string[] = []
    登记待预填(文本, "ses_1", () => 会话页("ses_1"))
    const 旧宿主 = 摆真右栏(提交旧)
    挂过的.pop()!() // 立即卸载这一棵（真生命周期：setup 已跑、ref 随后被摘）
    await 暂歇()
    expect(旧宿主.querySelector("[data-component='session-panel']") === null).toBe(true)
    expect(输入框里的话(旧宿主) ?? "").toBe("")
    expect(提交旧).toEqual([])

    const 新宿主 = 摆真右栏(提交新)
    await 暂歇()
    expect(输入框里的话(新宿主)).toBe(文本)
    expect(提交新).toEqual([])
  })
})

/**
 * 拖技能卡片到右栏会话框 ⇒ 在输入框里插「请使用“X”技能帮我：」（2026-10-29 用户提出）。
 *
 * 起拖那一头在 `project/capability-panel.tsx`（只交出「谁能拖、带什么」）；这里钉的是收货：
 * 认哪个型、插什么话、以及**不许**把它当成文件引用。
 *
 * ⚠️ **测不到的那一段**：用户要的落点是「松手那一点」，靠 `document.caretRangeFromPoint`
 * 把像素换成偏移——happy-dom 没有这两个 API（也没有布局），量出来恒是 `undefined`。
 * 本文件钉的是**退回原光标也照样插**那一支；「真落在松手处」只有真栈用例能验，已记为缺口。
 */
describe("拖技能卡片到右栏会话框（2026-10-29 用户提出）", () => {
  /** 发一次真实的 `drop`，替身 `dataTransfer` 按**型**取载荷（同上面那条 `拖入` 的注记）。 */
  const 拖入带型 = (宿主: HTMLElement, 载荷们: Record<string, string>) => {
    const 表单 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input-v2"]')
    if (!表单) throw new Error('没找到右栏会话框的表单（[data-component="prompt-input-v2"]）')
    const 事件 = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(事件, "dataTransfer", {
      value: { getData: (型: string) => 载荷们[型] ?? "" },
    })
    表单.dispatchEvent(事件)
  }

  /**
   * ⚠️ 只带自定义型、**不带 `text/plain`**。
   *
   * 卡片两样都写（`text/plain` 是给别的应用看的人话），可那句人话本身就能走正文那条老路插进来
   * ——两条路产出一模一样，那这几条用例在**没有**技能识别分支的实现上照样全绿（假绿）。
   * 只给自定义型，才逼出「认得出技能」这一支：认不出就一个字都没有。
   */
  const 技能载荷们 = (名: string) => ({ "application/x-openhive-skill": `skill:${名}` })

  test("拖一张技能卡 ⇒ 会话框里出现整句，名字带中文弯引号", () => {
    const 宿主 = 摆右栏()

    拖入带型(宿主, 技能载荷们("话单分析"))

    expect(输入框里的话(宿主), "拖了技能卡，会话框里没出现那句话").toBe("请使用“话单分析”技能帮我：")
  })

  test("技能卡被当成正文，不是文件引用", () => {
    const 宿主 = 摆右栏()

    拖入带型(宿主, 技能载荷们("话单分析"))

    const 引用 = 宿主.querySelectorAll('[data-component="prompt-input"] [data-mention]')
    expect(引用.length, "技能卡片被错认成了文件路径引用").toBe(0)
  })

  test("会话框里已打的字不被吞：整句接在原文后面", () => {
    const 宿主 = 摆右栏()
    打字(宿主, "帮我看看")

    拖入带型(宿主, 技能载荷们("话单分析"))

    const 话 = 输入框里的话(宿主) ?? ""
    expect(话.startsWith("帮我看看"), `已经打好的字被吞了或被挤到后面：${JSON.stringify(话)}`).toBe(true)
    expect(话).toContain("请使用“话单分析”技能帮我：")
  })

  test("连着拖两张 ⇒ 两句话都在（各自是自己的技能名）", () => {
    const 宿主 = 摆右栏()

    拖入带型(宿主, 技能载荷们("话单分析"))
    拖入带型(宿主, 技能载荷们("资金流向分析"))

    const 话 = 输入框里的话(宿主) ?? ""
    expect(话.indexOf("请使用“话单分析”技能帮我：") >= 0, `第一句丢了：${JSON.stringify(话)}`).toBe(true)
    expect(话.indexOf("请使用“资金流向分析”技能帮我：") >= 0, `第二句丢了：${JSON.stringify(话)}`).toBe(true)
  })

  /**
   * 兜底路：有的拖拽来源只肯带 `text/plain`。卡片写进 `text/plain` 的**就是整句人话**
   * （给别的应用看的），所以这一类掉进来的照样是一句能用的正文——只是它走的是正文那条路。
   */
  test("只剩 text/plain 的来源 ⇒ 整句当正文插进来（不是哑拖）", () => {
    const 宿主 = 摆右栏()

    拖入带型(宿主, { "text/plain": "请使用“话单分析”技能帮我：" })

    expect(输入框里的话(宿主)).toBe("请使用“话单分析”技能帮我：")
  })

  test("反面：自定义型里不是技能载荷 ⇒ 一个字都不插", () => {
    const 宿主 = 摆右栏()

    // 没有前缀（不是 `skill:` 开头）⇒ 认不出来；也没有 text/plain 可以退。
    拖入带型(宿主, { "application/x-openhive-skill": "话单分析" })

    expect(输入框里的话(宿主) ?? "", "认不出的载荷被当正文插进去了").toBe("")
  })

  test("拖成功也计一次使用（021：点击与拖拽都是真实使用）", () => {
    const 计数: string[] = []
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={夹具数据()}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          on技能使用={(名) => 计数.push(名)}
        />
      )),
    )

    拖入带型(宿主, 技能载荷们("话单分析"))

    expect(输入框里的话(宿主)).toBe(技能句子("话单分析"))
    expect(计数).toEqual(["话单分析"])
  })
})

// ── 025 T007：右栏的语音槽位 ─────────────────────────────────────────────────
//
// 这一组只钉**接线**：`语音可用` 不传时工具栏结构原样不动；传了之后 T006 的麦克风钮
// 坐在**发送钮左侧**（尾部槽，留 18px 防误触；2026-12-14 用户要求从动作区首位挪过来），
// 并且 `onVoiceToggleReady` 把切换函数交上来。
// 状态机行为与「final 插入到编辑器」的观测在下面 T008 / T009 组。

/** `LanguageProvider` 的 `init` 会取 platform（经 `persisted`）；公共夹具只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本组只用到 `platform` 字段。
const 语音假平台 = { platform: "web" } as unknown as Platform

/**
 * 语音用例的环境。T008 起 `原语环境` 已包含 Platform ＋ Language（`SessionPanel` 自己读
 * `useLanguage`），这里只保留一个名字，避免两处各包一套。
 */
const 语音原语环境 = 原语环境

/** FR-018 固定中文文案用：`LanguageProvider` 默认 en，用前先 `await loadLocaleDict("zh")`。 */
const 语音中文环境 = (内容: () => JSX.Element) => (
  <PlatformProvider value={语音假平台}>
    <LanguageProvider locale="zh">
      <DialogProvider>
        <FileComponentProvider component={假文件}>{内容()}</FileComponentProvider>
      </DialogProvider>
    </LanguageProvider>
  </PlatformProvider>
)

/** 025 T008：右栏语音用例的注入面（三条真实工厂 ＋ 两个可观测接缝）。 */
interface 语音右栏参 {
  语音可用?: boolean
  onVoiceToggleReady?: (toggle: () => void) => void
  语音依赖?: VoiceRuntimeDeps
  onSubmitPrompt?: (text: string) => Promise<boolean> | void
  /** 025 扩展：右栏当前选定的模型（生产由 `ai-session-slot.tsx` 的 `现在认的模型` 喂）。 */
  当前模型?: () => { providerID: string; modelID: string } | undefined
  /** 025 扩展：校对请求的注入点（省略 = 真 `fetch`；本组一律注入假件）。 */
  校对接口?: ProofreadApi
  /** 030 T015：互斥协调器（省略时**每次挂载**新建独立实例，避免页面级单例跨用例串扰）。 */
  语音采集协调器?: VoiceCaptureCoordinator
  /** 030 T015：断言固定中文提示时用 `"zh"`（默认 en 保持既有断言逐字不变）。 */
  语言?: Locale
}

/**
 * 一棵右栏本体（不含挂载）。`会话id` 做成访问器：T008 的「切换会话取消」要靠它改 `sessionID`。
 * 一份、不抄第二份——T007 与 T008 两组都用它（`LEARNINGS #002-06`）。
 */
const 语音右栏 = (props: 语音右栏参, 会话id: () => string) => {
  const 协调器 = props.语音采集协调器 ?? createVoiceCaptureCoordinator()
  const 内容 = () => (
    <SessionPanel
      data={夹具数据()}
      directory="/tmp/openhive-test"
      sessionID={会话id()}
      projection={空投影}
      斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
      模型控件={<button data-probe="模型控件">右栏这一颗</button>}
      showReasoningSummaries={false}
      语音可用={props.语音可用}
      onVoiceToggleReady={props.onVoiceToggleReady}
      语音依赖={props.语音依赖}
      onSubmitPrompt={props.onSubmitPrompt}
      当前模型={props.当前模型}
      校对接口={props.校对接口}
      语音采集协调器={协调器}
    />
  )
  return props.语言 === "zh" ? 语音中文环境(内容) : 语音原语环境(内容)
}

function 摆语音右栏(props: 语音右栏参) {
  return 挂(() => 语音右栏(props, () => "ses_1"))
}

/** 工具栏那一行（`flex h-11`，`form` 的最后一个子元素）。 */
const 语音工具行 = (宿主: HTMLElement) => {
  const form = 宿主.querySelector<HTMLElement>('[data-component="prompt-input-v2"]')
  if (!form) throw new Error("没找到 prompt-input-v2 外壳")
  const 行 = form.lastElementChild
  if (!(行 instanceof HTMLElement)) throw new Error("外壳的最后一个子元素不是工具栏")
  return 行
}

/** 工具栏里的动作区（内建件的 `flex min-w-0 flex-1` 那一簇）。 */
const 语音动作区 = (宿主: HTMLElement) => {
  const 子 = 语音工具行(宿主).firstElementChild
  if (!(子 instanceof HTMLElement)) throw new Error("工具栏没有动作区")
  return 子
}

describe("025 T007：右栏语音槽位（只接线，不含状态机）", () => {
  test("不传 `语音可用` ⇒ 工具栏结构原样：两个直接子元素、动作顺序不变、没有麦克风钮", () => {
    const 宿主 = 摆语音右栏({})

    const 行 = 语音工具行(宿主)
    expect(行.children.length).toBe(2)
    // 动作区仍是「附件触发 ＋ 模型控件」两件（本组没传 agent / variant）。
    expect(语音动作区(宿主).children.length).toBe(2)
    expect(
      [...行.querySelectorAll<HTMLElement>("[data-action]")].map((元素) => 元素.dataset.action),
    ).toEqual(["prompt-attach", "prompt-submit"])
    expect(宿主.querySelector('button[aria-label="Voice input"]') === null).toBe(true)
  })

  test("传 `语音可用` ⇒ 麦克风钮坐在发送钮左侧（动作区之外、留间距），并交上切换函数", () => {
    const 收到: Array<() => void> = []
    // T008 评审 Minor #5：注入假件，别让「入口能调」这条落到真 navigator / WebSocket / AudioContext。
    const 设施 = 造语音设施()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 收到.push(toggle),
    })

    const 钮 = 宿主.querySelector<HTMLElement>('button[aria-label="Voice input"]')
    expect(钮 !== null).toBe(true)
    // ① 不再坐在左侧动作区：鼠标从文字区滑到发送钮的路径上不再先撞麦克风。
    expect(语音动作区(宿主).contains(钮)).toBe(false)
    // ② 就在发送钮左侧：文档顺序上，发送钮的前一个兄弟（尾部槽）包含它。
    const 提交 = 宿主.querySelector<HTMLElement>('[data-action="prompt-submit"]')
    expect(提交 !== null).toBe(true)
    const 尾部槽 = 提交?.previousElementSibling
    expect(尾部槽 !== null).toBe(true)
    expect(尾部槽?.contains(钮)).toBe(true)
    // ③ 间距是尾部槽的视觉契约（18px，防误触；几何在真栈量）。
    expect(尾部槽?.classList.contains("mr-[18px]")).toBe(true)

    // 交上来的是调用本地可变函数的**稳定入口**（T008 建 controller 后仍走这条转调）；调用它
    // 会驱动真 controller，但三件浏览器能力都换成了假件（T008 评审 Minor #5），不得抛。
    expect(收到.length).toBe(1)
    expect(typeof 收到[0]).toBe("function")
    expect(() => 收到[0]()).not.toThrow()
  })
})

// ── 025 T008：录音期原地替换 session-tools ＋ 四条取消接缝 ─────────────────────
//
// 这一组把 **T004 的真 controller** 接进右栏，只替换三件浏览器能力（`getUserMedia` /
// `createWebSocket` / `createAudioContext`）。判据只钉**接线**：进入 recording / finalizing 时
// 预览带占住工具条那一格、工具条不在 DOM；四条出口（取消钮、提交、切会话、卸载）都落到
// `controller.cancel()`。几何（FR-040 输入框上沿不动）归 T017 真浏览器。

/** controller 在 WS 握手成功后 `new AudioWorkletNode(...)`；happy-dom 没有这个全局。 */
class 假工作节点 {
  port = { onmessage: null as ((event: { data: unknown }) => void) | null }
  connect(_destination: unknown) {}
  disconnect() {}
}

/**
 * `AudioWorkletNode` 只在测试期临时装到全局。读写走 `Reflect` 而不是断言 `globalThis`：
 * 本仓同一手法见 `voice/support.ts`（Bun 的类型里不一定有这个全局）。
 */
let 原工作节点: unknown

class 假语音轨道 {
  停止次数 = 0
  stop() {
    this.停止次数++
  }
}

/** T004 用例里那份假 WebSocket 的右栏版：只留本组要驱动的那几个动作。 */
class 假语音套接字 {
  url: string
  sent: Array<string | ArrayBuffer> = []
  bufferedAmount = 0
  readyState = 0
  closeCalls = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string) {
    this.url = url
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls++
    this.readyState = 3
  }

  开启() {
    this.readyState = 1
    this.onopen?.()
  }

  下行(事件: unknown) {
    this.onmessage?.({ data: JSON.stringify(事件) })
  }

  报错() {
    this.onerror?.()
  }
}

class 假音频上下文 {
  destination = {}
  audioWorklet = { addModule: (_url: string) => Promise.resolve() }
  createMediaStreamSource(_stream: MediaStream) {
    // controller 的采集图会做 source.connect(workletNode)；假件必须接受这一跳。
    return { connect: (_node: unknown) => {}, disconnect: () => {} }
  }
  async close() {}
}

/** 一套可观测的语音依赖（三条真实工厂的假件）。 */
function 造语音设施() {
  const 轨道 = new 假语音轨道()
  const 套接字: 假语音套接字[] = []
  let 捕获次数 = 0
  const deps: VoiceRuntimeDeps = {
    getUserMedia: () => {
      捕获次数++
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试假件：只实现 controller 真用到的那一件（getTracks）。
      return Promise.resolve({ getTracks: () => [轨道] } as unknown as MediaStream)
    },
    createWebSocket: (url) => {
      const socket = new 假语音套接字(url)
      套接字.push(socket)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试假件：只实现 controller 真用到的那几件（send/close/回调位）。
      return socket as unknown as WebSocket
    },
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试假件：只实现 controller 真用到的那几件（audioWorklet/createMediaStreamSource）。
    createAudioContext: () => new 假音频上下文() as unknown as AudioContext,
  }
  return {
    deps,
    轨道,
    捕获次数: () => 捕获次数,
    ws: () => {
      const socket = 套接字.at(-1)
      if (!socket) throw new Error("还没建 WebSocket（切换入口没接到 controller？）")
      return socket
    },
  }
}

/** 排空微任务（授权返回、addModule 都是 promise 接续）。 */
async function 排空() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

/**
 * 走到 recording。
 *
 * 握手成功（`开启()`）之后主动回放一条 `partial`：controller 的 onPreview 是本任务唯一
 * 会的「状态已变」回调——没有它，预览带要等组件的 100ms 轮询才出现。走真实那条链，不直接改 signal。
 */
async function 开始录音(设施: ReturnType<typeof 造语音设施>, 切换: Array<() => void>) {
  const 入口 = 切换.at(-1)
  if (!入口) throw new Error("没收到切换入口（onVoiceToggleReady？）")
  入口()
  await 排空()
  设施.ws().开启()
  await 排空()
  设施.ws().下行({ type: "partial", seq: 1, stable_text: "你好", volatile_text: "世界" })
}

/** 等一个条件成立（组件对 `session.closed → idle` 只有 100ms 轮询这一条通知路径）。 */
async function 等到(条件: () => boolean, 时限 = 1000) {
  const 起 = Date.now()
  while (!条件()) {
    if (Date.now() - 起 > 时限) throw new Error("等待超时")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * 把光标收进编辑器末尾。
 *
 * T001 的 `insertPromptInputText` 在浏览器没有 `execCommand` 时走 Range 回退，而回退要求
 * 「选区锚点在目标元素内」；happy-dom 没有 `execCommand` ⇒ 不先放光标，插入会按失败返回。
 * 这是**测试装置**，不是产品行为：真实浏览器走 `execCommand` 分支，不依赖这里的选区。
 */
function 把光标放进编辑器(编辑器: HTMLElement) {
  const 范围 = document.createRange()
  范围.selectNodeContents(编辑器)
  范围.collapse(false)
  const 选区 = window.getSelection()
  if (!选区) throw new Error("happy-dom 没有 Selection")
  选区.removeAllRanges()
  选区.addRange(范围)
}

/** 挂一棵树并按需**提前卸载**（卸载取消那条用例要它）；卸载幂等，afterEach 再收一次也无害。 */
function 挂可卸(内容: () => JSX.Element) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  const 原生卸载 = render(内容, 宿主)
  let 已卸 = false
  const 卸载 = () => {
    if (已卸) return
    已卸 = true
    原生卸载()
  }
  挂过的.push(卸载)
  return { 宿主, 卸载 }
}

describe("025 T008：录音期原地替换与取消接缝", () => {
  beforeEach(() => {
    原工作节点 = Reflect.get(globalThis, "AudioWorkletNode")
    Reflect.set(globalThis, "AudioWorkletNode", 假工作节点)
  })

  afterEach(() => {
    if (原工作节点 === undefined) Reflect.deleteProperty(globalThis, "AudioWorkletNode")
    else Reflect.set(globalThis, "AudioWorkletNode", 原工作节点)
  })

  test("FR-005/040：recording 时预览带占住 session-tools 的槽位，工具条不在 DOM", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })

    // 基线：idle 时只有工具条，绝无预览带。
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)

    await 开始录音(设施, 切换)

    const 带 = 宿主.querySelector<HTMLElement>('[data-slot="voice-preview-strip"]')
    expect(带 !== null).toBe(true)
    // 40px 是用户给的数（`h-10`），与工具条同一槽位：紧贴在输入区之前。
    expect(带!.classList.contains("h-10")).toBe(true)
    const 输入区 = 宿主.querySelector<HTMLElement>('[data-slot="session-hero"]')
    expect(输入区 !== null).toBe(true)
    expect(带!.nextElementSibling === 输入区).toBe(true)
    // 工具条**不在 DOM**（不是被隐藏）。
    expect(宿主.querySelector('[data-slot="session-tools"]') === null).toBe(true)
    // 预览内容来自真实下行的 partial。
    expect(带!.querySelector('[data-slot="voice-preview-stable"]')?.textContent).toBe("你好")
    expect(带!.querySelector('[data-slot="voice-preview-volatile"]')?.textContent).toBe("世界")
    // 录音中麦克风钮仍在（工具条之外）。
    expect(宿主.querySelector('button[aria-label="Stop voice input"]') !== null).toBe(true)
  })

  test("FR-009：finalizing 清空半成品、显示「正在完成…」；session.closed 后回 idle、工具条恢复", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })
    await 开始录音(设施, 切换)

    // 再按一次＝结束录音 ⇒ finalizing（同步发生，不靠轮询）。
    切换.at(-1)!()
    const 带 = 宿主.querySelector<HTMLElement>('[data-slot="voice-preview-strip"]')
    expect(带 !== null).toBe(true)
    expect(带!.querySelector('[data-slot="voice-preview-status"]')?.textContent).toBe("Finishing…")
    expect(带!.querySelector('[data-slot="voice-preview-stable"]')?.textContent).toBe("")
    expect(带!.querySelector('[data-slot="voice-preview-volatile"]')?.textContent).toBe("")
    // T008 评审 Minor #4：finalizing 阶段工具条**不在 DOM**（不是被遮住）。布尔比较，见 `#013-12`。
    expect(宿主.querySelector('[data-slot="session-tools"]') === null).toBe(true)

    设施.ws().下行({ type: "session.closed" })
    await 等到(() => 宿主.querySelector('[data-slot="session-tools"]') !== null)
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)

    // 再起一轮：预览带不得先闪上一轮的残句（开录时清空）。
    切换.at(-1)!()
    await 排空()
    设施.ws().开启()
    await 等到(() => 宿主.querySelector('[data-slot="voice-preview-strip"]') !== null)
    const 新一轮 = 宿主.querySelector('[data-slot="voice-preview-strip"]')
    expect(新一轮!.querySelector('[data-slot="voice-preview-stable"]')?.textContent).toBe("")
    expect(新一轮!.querySelector('[data-slot="voice-preview-volatile"]')?.textContent).toBe("")
  })

  test("[FR-012] 取消接缝①：预览带右侧取消 ⇒ controller.cancel()，工具条当场恢复", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })
    await 开始录音(设施, 切换)

    const 取消钮 = 宿主.querySelector<HTMLElement>('[data-slot="voice-preview-strip"] button')
    expect(取消钮 !== null).toBe(true)
    取消钮!.click()

    expect(设施.ws().closeCalls).toBe(1)
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)
  })

  test("取消接缝②：提交输入 ⇒ **先** cancel 再走提交（提交时 WS 已关）", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 提交时: Array<{ 正文: string; 关闭次数: number }> = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      onSubmitPrompt: (正文) => {
        提交时.push({ 正文, 关闭次数: 设施.ws().closeCalls })
        return Promise.resolve(false)
      },
    })
    await 开始录音(设施, 切换)

    打字(宿主, "帮我看看这个账户")
    回车(宿主)

    expect(提交时.length).toBe(1)
    expect(提交时[0].正文).toBe("帮我看看这个账户")
    // 「先 cancel 再提交」：回调被调用的那一刻，取消已经发生（WS 已 close）。
    expect(提交时[0].关闭次数).toBe(1)
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)
  })

  test("取消接缝③：切换会话（sessionID 变化）⇒ 取消旧会话", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const [会话id, set会话id] = createSignal("ses_1")
    const 宿主 = 挂(() =>
      语音右栏(
        { 语音可用: true, 语音依赖: 设施.deps, onVoiceToggleReady: (toggle) => 切换.push(toggle) },
        会话id,
      ),
    )
    await 开始录音(设施, 切换)

    set会话id("ses_2")
    await 排空()

    expect(设施.ws().closeCalls).toBe(1)
    await 等到(() => 宿主.querySelector('[data-slot="session-tools"]') !== null)
  })

  test("取消接缝④：组件卸载 ⇒ 取消在途录音（麦克风不得残留）", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const { 卸载 } = 挂可卸(() =>
      语音右栏(
        { 语音可用: true, 语音依赖: 设施.deps, onVoiceToggleReady: (toggle) => 切换.push(toggle) },
        () => "ses_1",
      ),
    )
    await 开始录音(设施, 切换)

    卸载()

    expect(设施.ws().closeCalls).toBe(1)
    expect(设施.轨道.停止次数).toBe(1)
  })

  test("[FR-010] T009：final 落到 onEditor 捕获的编辑器（真 helper），且不自动提交", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 提交: string[] = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      onSubmitPrompt: (文本) => void 提交.push(文本),
    })
    await 开始录音(设施, 切换)

    // 插入目标**就是**原生件 `onEditor` 交回的那个元素（DOM 里唯一那个编辑器）；
    // 真 helper 的 Range 回退要求光标在编辑器内，所以先把光标放进去。
    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    expect(编辑器 !== null).toBe(true)
    把光标放进编辑器(编辑器!)

    设施.ws().下行({ type: "final", text: "帮我看看这个账户" })

    // 文字真的进了编辑器（不是只走到某个内部回调），且不自动发送。
    expect(输入框里的话(宿主)).toBe("帮我看看这个账户")
    expect(提交.length).toBe(0)
  })

  test("[FR-010][FR-070] T009：编辑器从未获得焦点（未点输入框就点麦克风）时，final 仍落到编辑器末尾", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })
    await 开始录音(设施, 切换)

    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    expect(编辑器 !== null).toBe(true)
    // 复现真实浏览器实测（2026-12-13，3012 + 真 Chromium）：点麦克风后
    // `document.activeElement` 是按钮，`Selection.anchorNode` 是 `BODY`——
    // 用户没先点输入框时，文档选区根本不在编辑器里。
    const 当前焦点 = document.activeElement
    if (当前焦点 instanceof HTMLElement) 当前焦点.blur()
    window.getSelection()?.removeAllRanges()

    设施.ws().下行({ type: "final", text: "帮我看看这个账户" })

    // 期望：插入前把光标兜底放进编辑器（末尾），文字落地而不是只弹「插入失败」。
    expect(输入框里的话(宿主)).toBe("帮我看看这个账户")
  })

  test("FR-067：组合态期间不插入；compositionend 后按到达顺序逐段插入", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })
    await 开始录音(设施, 切换)

    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    expect(编辑器 !== null).toBe(true)
    编辑器!.dispatchEvent(new Event("compositionstart"))

    把光标放进编辑器(编辑器!)
    设施.ws().下行({ type: "final", text: "第一段" })
    设施.ws().下行({ type: "final", text: "第二段" })
    // 组合串还在候选框里：一个字都不许动 DOM。
    expect(输入框里的话(宿主)).toBe("")

    编辑器!.dispatchEvent(new Event("compositionend"))

    expect(输入框里的话(宿主)).toBe("第一段第二段")
  })

  test("切会话清空组合态待插段：旧会话的 final 不落到新会话输入框", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const [会话id, set会话id] = createSignal("ses_1")
    const 宿主 = 挂(() =>
      语音右栏({ 语音可用: true, 语音依赖: 设施.deps, onVoiceToggleReady: (toggle) => 切换.push(toggle) }, 会话id),
    )
    await 开始录音(设施, 切换)

    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    if (!编辑器) throw new Error("没找到 Hero 输入的编辑器")
    编辑器.dispatchEvent(new Event("compositionstart"))
    // 光标先在编辑器里：不清队列时，旧文字会真的插进来（不给它这条假绿的退路）。
    把光标放进编辑器(编辑器)
    设施.ws().下行({ type: "final", text: "旧会话的句子" })

    // 组合还没结束就切走：旧会话的 final 仍暂存在队列里。
    set会话id("ses_2")
    await 排空()

    编辑器.dispatchEvent(new Event("compositionend"))

    expect(输入框里的话(宿主)).toBe("")
  })

  test("onCleanup 摘掉组合态监听（卸载时两个监听都被移除）", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const { 宿主, 卸载 } = 挂可卸(() =>
      语音右栏(
        { 语音可用: true, 语音依赖: 设施.deps, onVoiceToggleReady: (toggle) => 切换.push(toggle) },
        () => "ses_1",
      ),
    )
    await 开始录音(设施, 切换)

    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    if (!编辑器) throw new Error("没找到 Hero 输入的编辑器")
    // 监听是组件在 `onEditor` 里用**这个元素**挂的；卸载时它必须原样摘掉。
    // 包一层 `removeEventListener` 才能从外面看到「摘」这个动作本身（不是只看不抛）。
    const 摘掉: string[] = []
    const 原生移除 = 编辑器.removeEventListener.bind(编辑器)
    编辑器.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
      摘掉.push(type)
      if (listener) 原生移除(type, listener, options)
    }) as typeof 编辑器.removeEventListener

    卸载()

    expect(摘掉.includes("compositionstart")).toBe(true)
    expect(摘掉.includes("compositionend")).toBe(true)
  })

  test("onError ⇒ 翻译后的 toast 提示（不抛、不断链）", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 挂(() => (
      <>
        <ToastRegion v2={false} />
        {语音右栏(
          { 语音可用: true, 语音依赖: 设施.deps, onVoiceToggleReady: (toggle) => 切换.push(toggle) },
          () => "ses_1",
        )}
      </>
    ))
    await 开始录音(设施, 切换)

    设施.ws().报错()

    await 等到(() => (document.body.textContent ?? "").includes("Voice service connection lost"))
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)
    // T008 评审 Minor #4：error 阶段工具条**恢复**（且仍是 DOM 节点，不是隐藏）。
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)
  })
})

// ── 025 扩展：定稿后的 LLM 校对（2026-12-13）─────────────────────────────────
//
// 这一组只钉**接线**：一轮语音**自然收尾**（`finalizing` → 服务端 `session.closed` → `idle`）
// 触发一次校对，请求正文 = 本轮 final 按到达顺序拼接、模型 = 右栏当前选定；`checking`
// 期间状态带原地占住工具条那一格；结果按 `corrected` 落地或跳过。四条更细的编排前置
// （无编辑器 / 还在插入 / 无原文 / 原文不唯一 / 代次）在 `voice/proofread-run.test.ts` 已钉。

interface 校对记录 {
  text: string
  providerID: string
  modelID: string
}

/** 可**手动落定**的假校对接口：先让 `checking` 停在屏幕上，再由用例决定结果。 */
function 造价校对() {
  const 请求: 校对记录[] = []
  let 落定: ((结果: ProofreadOutcome) => void) | undefined
  const api: ProofreadApi = {
    proofread: (输入) => {
      请求.push({ text: 输入.text, providerID: 输入.providerID, modelID: 输入.modelID })
      return new Promise<ProofreadOutcome>((resolve) => {
        落定 = resolve
      })
    },
  }
  return {
    api,
    请求,
    落定(结果: ProofreadOutcome) {
      if (!落定) throw new Error("还没有校对请求，无从落定")
      落定(结果)
    },
  }
}

const 校对状态文本 = (宿主: HTMLElement) =>
  宿主.querySelector('[data-slot="voice-proofread-status"]')?.textContent

describe("025 扩展：定稿后校对接线", () => {
  // 与 T008 同一套装置：controller 握手后 `new AudioWorkletNode(...)`，happy-dom 没有这个全局。
  beforeEach(() => {
    原工作节点 = Reflect.get(globalThis, "AudioWorkletNode")
    Reflect.set(globalThis, "AudioWorkletNode", 假工作节点)
  })

  afterEach(() => {
    if (原工作节点 === undefined) Reflect.deleteProperty(globalThis, "AudioWorkletNode")
    else Reflect.set(globalThis, "AudioWorkletNode", 原工作节点)
  })

  test("自然收尾触发一次校对：正文＝本轮定稿、模型＝当前模型；checking 占槽，校正原地落地", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => ({ providerID: "prov", modelID: "mod" }),
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "这个帐户进账" })
    expect(输入框里的话(宿主)).toBe("这个帐户进账")

    切换.at(-1)!() // 结束录音 ⇒ finalizing
    设施.ws().下行({ type: "session.closed" })

    // 组件只有 100ms 轮询这一条路看到 idle；等状态带出现即已发起校对。
    await 等到(() => 宿主.querySelector('[data-slot="voice-proofread-strip"]') !== null)
    expect(校对.请求).toEqual([{ text: "这个帐户进账", providerID: "prov", modelID: "mod" }])
    // checking 期间状态带占住工具条那一格（工具条不在 DOM），文案说明期间编辑会跳过。
    expect(宿主.querySelector('[data-slot="session-tools"]') === null).toBe(true)
    expect(校对状态文本(宿主)).toBe("Proofreading… (editing now will skip it)")

    校对.落定({ kind: "ok", text: "这个账户进账", corrected: true })
    await 等到(() => 输入框里的话(宿主) === "这个账户进账")
    expect(校对状态文本(宿主)).toBe("Proofread applied. Press Ctrl+Z to undo.")
    // 终态停留的两秒里槽位仍归校状态，工具条不许提前回来。
    expect(宿主.querySelector('[data-slot="session-tools"]') === null).toBe(true)
  })

  test("校对期间用户改了编辑器 ⇒ 放弃替换，用户文字原样保留", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => ({ providerID: "prov", modelID: "mod" }),
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "这个帐户进账" })
    切换.at(-1)!()
    设施.ws().下行({ type: "session.closed" })
    await 等到(() => 校对.请求.length === 1)

    打字(宿主, "我自己改过的内容")
    校对.落定({ kind: "ok", text: "这个账户进账", corrected: true })

    await 等到(() => 校对状态文本(宿主) === "Proofread skipped; your original text is kept.")
    expect(输入框里的话(宿主)).toBe("我自己改过的内容")
  })

  test("finalizing 途中取消 ⇒ 一次模型都不调，工具条直接恢复", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => ({ providerID: "prov", modelID: "mod" }),
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "不要校对这一句" })
    切换.at(-1)!() // finalizing

    const 取消钮 = 宿主.querySelector<HTMLElement>('[data-slot="voice-preview-strip"] button')
    expect(取消钮 !== null).toBe(true)
    取消钮!.click()
    await 排空()

    expect(校对.请求.length).toBe(0)
    expect(宿主.querySelector('[data-slot="voice-proofread-strip"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)
  })

  test("认不出当前模型 ⇒ 一次模型都不调，也不显示状态带（原文照旧）", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => undefined,
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "这个帐户进账" })
    切换.at(-1)!()
    设施.ws().下行({ type: "session.closed" })

    await 等到(() => 宿主.querySelector('[data-slot="session-tools"]') !== null)
    await 排空()
    expect(校对.请求.length).toBe(0)
    expect(宿主.querySelector('[data-slot="voice-proofread-strip"]') === null).toBe(true)
    expect(输入框里的话(宿主)).toBe("这个帐户进账")
  })

  test("两段 final ⇒ 校对请求正文按到达顺序拼接（无分隔）", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => ({ providerID: "prov", modelID: "mod" }),
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "第一段" })
    设施.ws().下行({ type: "final", text: "第二段" })
    expect(输入框里的话(宿主)).toBe("第一段第二段")

    切换.at(-1)!()
    设施.ws().下行({ type: "session.closed" })
    await 等到(() => 校对.请求.length === 1)
    expect(校对.请求[0].text).toBe("第一段第二段")
  })

  test("新一轮录音清掉上一轮定稿：第二次收尾的请求正文只含新一轮", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => ({ providerID: "prov", modelID: "mod" }),
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "第一轮" })
    切换.at(-1)!()
    设施.ws().下行({ type: "session.closed" })
    await 等到(() => 校对.请求.length === 1)
    校对.落定({ kind: "failed" })
    await 等到(() => 校对状态文本(宿主) === "Proofread did not finish; your original text is kept.")

    // 第二轮：新起一轮录音，收尾后的请求正文必须只含本轮的字。
    切换.at(-1)!()
    await 排空()
    设施.ws().开启()
    await 排空()
    设施.ws().下行({ type: "final", text: "第二轮" })
    切换.at(-1)!()
    设施.ws().下行({ type: "session.closed" })
    await 等到(() => 校对.请求.length === 2)
    expect(校对.请求[1].text).toBe("第二轮")
  })

  test("校对请求失败 ⇒ failed 状态，原文保留", async () => {
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 宿主 = 摆语音右栏({
      语音可用: true,
      语音依赖: 设施.deps,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
      当前模型: () => ({ providerID: "prov", modelID: "mod" }),
      校对接口: 校对.api,
    })
    await 开始录音(设施, 切换)
    设施.ws().下行({ type: "final", text: "这个帐户进账" })
    切换.at(-1)!()
    设施.ws().下行({ type: "session.closed" })
    await 等到(() => 校对.请求.length === 1)

    校对.落定({ kind: "failed" })
    await 等到(() => 校对状态文本(宿主) === "Proofread did not finish; your original text is kept.")
    expect(输入框里的话(宿主)).toBe("这个帐户进账")
  })
})

// ── 030 T015：单路采集协调与互斥提示（FR-017 / FR-018）────────────────────────
//
// 右栏与文档共享同一个 `VoiceCaptureCoordinator`，owner 每实例唯一（`prompt#<n>`）。
// 这一组钉**接线**：被文档占用时按钮禁用并提示、点击与 `voice.toggle` 都不申请麦克风；
// 释放后恢复；右栏正常开始取得 prompt；自然收尾/取消/出错/切会话/卸载都释放。

function 取右栏麦克风(宿主: HTMLElement): HTMLButtonElement {
  const 钮们 = [...宿主.querySelectorAll<HTMLButtonElement>("button[data-component='icon-button-v2']")]
  const 钮 = 钮们.find((候选) => (候选.getAttribute("aria-label") ?? "").includes(中文词典["voice.button.label"]))
  expect(钮 !== undefined).toBe(true)
  if (!钮) throw new Error("缺少右栏麦克风按钮")
  return 钮
}

describe("[FR-018] 右栏语音单路采集协调（与文档互斥）", () => {
  // 与 T008 / 校对组同一装置：controller 握手后 `new AudioWorkletNode(...)`，happy-dom 无此全局。
  beforeEach(() => {
    原工作节点 = Reflect.get(globalThis, "AudioWorkletNode")
    Reflect.set(globalThis, "AudioWorkletNode", 假工作节点)
  })

  afterEach(() => {
    if (原工作节点 === undefined) Reflect.deleteProperty(globalThis, "AudioWorkletNode")
    else Reflect.set(globalThis, "AudioWorkletNode", 原工作节点)
  })

  test("[FR-018] 协调器预持文档 owner：右栏麦克风禁用 + 提示，点击与 voice.toggle 均不申请麦克风；释放后恢复并取得 prompt", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 文档owner = "document:/p/纪要.md#1"
    expect(协调器.tryAcquire(文档owner)).toBe(true)
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语言: "zh",
      语音可用: true,
      语音依赖: 设施.deps,
      语音采集协调器: 协调器,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })

    const 钮 = 取右栏麦克风(宿主)
    expect(钮.disabled).toBe(true)
    expect(钮.getAttribute("title")).toBe(中文词典["voice.capture.busy"])
    const 标签 = 钮.getAttribute("aria-label") ?? ""
    expect(标签.includes(中文词典["voice.button.label"])).toBe(true)
    expect(标签.includes("另一处正在语音输入")).toBe(true)
    expect(标签.includes(中文词典["voice.capture.busy"])).toBe(true)

    钮.click()
    钮.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    // `voice.toggle` 命令入口同样必须被 guard 拦住（不能只靠按钮 disabled）。
    const 切换入口 = 切换.at(-1)
    expect(切换入口 !== undefined).toBe(true)
    切换入口!()
    await 排空()
    expect(设施.捕获次数()).toBe(0)
    expect(协调器.activeOwner()).toBe(文档owner)
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)

    // 释放后恢复可用：标签回基础文案、无 title、可点击；点击启动并取得 prompt。
    协调器.release(文档owner)
    await 排空()
    const 恢复钮 = 取右栏麦克风(宿主)
    expect(恢复钮.disabled).toBe(false)
    expect(恢复钮.getAttribute("title") === null).toBe(true)
    expect(恢复钮.getAttribute("aria-label")).toBe(中文词典["voice.button.label"])
    恢复钮.click()
    await 排空()
    expect(设施.捕获次数()).toBe(1)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)
  })

  test("[FR-018] 文档占用/释放动态驱动右栏禁用态与提示（响应式）", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施 = 造语音设施()
    const 宿主 = 摆语音右栏({
      语言: "zh",
      语音可用: true,
      语音依赖: 设施.deps,
      语音采集协调器: 协调器,
    })

    // 空闲基线：不是「一开始就禁用」。
    expect(取右栏麦克风(宿主).disabled).toBe(false)
    expect(取右栏麦克风(宿主).getAttribute("aria-label")).toBe(中文词典["voice.button.label"])

    const 文档owner = "document:/p/a.md#2"
    expect(协调器.tryAcquire(文档owner)).toBe(true)
    await 排空()
    const 被占钮 = 取右栏麦克风(宿主)
    expect(被占钮.disabled).toBe(true)
    expect(被占钮.getAttribute("title")).toBe(中文词典["voice.capture.busy"])
    expect((被占钮.getAttribute("aria-label") ?? "").includes("另一处正在语音输入")).toBe(true)

    协调器.release(文档owner)
    await 排空()
    expect(取右栏麦克风(宿主).disabled).toBe(false)
  })

  test("[FR-018] 右栏正常开始取得 prompt；自然收尾（finalizing→idle）释放", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语言: "zh",
      语音可用: true,
      语音依赖: 设施.deps,
      语音采集协调器: 协调器,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })

    // 直接点麦克风按钮（用户入口）开始：取得 prompt + 申请麦克风。
    取右栏麦克风(宿主).click()
    await 排空()
    expect(设施.捕获次数()).toBe(1)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)
    设施.ws().开启()
    await 排空()
    // 回放一条 partial 让组件同步到 recording（同 `开始录音` 的等待路径），按钮文案变成「结束语音输入」。
    设施.ws().下行({ type: "partial", seq: 1, stable_text: "你好", volatile_text: "" })
    await 排空()
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)

    // 再点一次（结束）→ finalizing → 服务端 session.closed → idle。
    const 录音钮 = 宿主.querySelector<HTMLButtonElement>('button[aria-label="结束语音输入"]')
    expect(录音钮 !== null).toBe(true)
    录音钮!.click()
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') !== null).toBe(true)
    设施.ws().下行({ type: "session.closed" })

    await 等到(() => 协调器.activeOwner() === undefined)
    expect(协调器.activeOwner()).toBe(undefined)
    await 等到(() => 宿主.querySelector('[data-slot="session-tools"]') !== null)
  })

  test("[FR-018] 预览带取消释放 prompt", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语言: "zh",
      语音可用: true,
      语音依赖: 设施.deps,
      语音采集协调器: 协调器,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })
    await 开始录音(设施, 切换)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)

    const 取消钮 = 宿主.querySelector<HTMLElement>('[data-slot="voice-preview-strip"] button')
    expect(取消钮 !== null).toBe(true)
    取消钮!.click()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)
  })

  test("[FR-018] 出错释放 prompt；error 上再次切换只 dismiss 不申请采集权，下一次从 idle 点击才重新获取", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 宿主 = 摆语音右栏({
      语言: "zh",
      语音可用: true,
      语音依赖: 设施.deps,
      语音采集协调器: 协调器,
      onVoiceToggleReady: (toggle) => 切换.push(toggle),
    })
    await 开始录音(设施, 切换)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)
    expect(设施.捕获次数()).toBe(1)

    设施.ws().报错()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)
    expect(设施.捕获次数()).toBe(1)

    // 之前阶段为 error：toggle 仅 dismiss 回 idle，不 acquire、不 getUserMedia。
    切换.at(-1)!()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(设施.捕获次数()).toBe(1)
    expect(宿主.querySelector('[data-slot="voice-preview-strip"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="session-tools"]') !== null).toBe(true)

    // 下一次从 idle 点击才重新 acquire + toggle。
    切换.at(-1)!()
    await 排空()
    expect(设施.捕获次数()).toBe(2)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)
  })

  test("[FR-018] 切换会话释放 prompt", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const [会话id, set会话id] = createSignal("ses_1")
    const 宿主 = 挂(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 设施.deps,
          语音采集协调器: 协调器,
          onVoiceToggleReady: (toggle) => 切换.push(toggle),
        },
        会话id,
      ),
    )
    await 开始录音(设施, 切换)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)

    set会话id("ses_2")
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
    await 等到(() => 宿主.querySelector('[data-slot="session-tools"]') !== null)
  })

  test("[FR-018] 同页两个右栏实例共享协调器：各持唯一 owner，互斥且卸载只释放自己的锁", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施A = 造语音设施()
    const 设施B = 造语音设施()
    const 甲 = 挂可卸(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 设施A.deps,
          语音采集协调器: 协调器,
        },
        () => "ses_1",
      ),
    )
    const 乙 = 挂可卸(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 设施B.deps,
          语音采集协调器: 协调器,
        },
        () => "ses_1",
      ),
    )

    // 甲开始录音：取得自己的唯一 owner。
    取右栏麦克风(甲.宿主).click()
    await 排空()
    expect(设施A.捕获次数()).toBe(1)
    const owner甲 = 协调器.activeOwner()
    expect(owner甲).toMatch(/^prompt#\d+$/)

    // 乙被甲占用：麦克风禁用，程序化点击也不得申请麦克风。
    const 乙麦克风 = 取右栏麦克风(乙.宿主)
    expect(乙麦克风.disabled).toBe(true)
    expect(乙麦克风.getAttribute("title")).toBe(中文词典["voice.capture.busy"])
    乙麦克风.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 排空()
    expect(设施B.捕获次数()).toBe(0)
    expect(协调器.activeOwner()).toBe(owner甲)

    // 乙卸载：只能释放自己的 owner，不能误放甲持有的锁。
    乙.卸载()
    await 排空()
    expect(协调器.activeOwner()).toBe(owner甲)

    // 甲卸载释放自己的锁；随后乙（重挂）可拿到与甲不同的唯一 owner。
    甲.卸载()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
    const 丙 = 挂可卸(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 设施B.deps,
          语音采集协调器: 协调器,
        },
        () => "ses_1",
      ),
    )
    取右栏麦克风(丙.宿主).click()
    await 排空()
    expect(设施B.捕获次数()).toBe(1)
    const owner丙 = 协调器.activeOwner()
    expect(owner丙).toMatch(/^prompt#\d+$/)
    expect(owner丙 === owner甲).toBe(false)
  })

  test("[FR-018] 卸载释放自己持有的 prompt", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const { 卸载 } = 挂可卸(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 设施.deps,
          语音采集协调器: 协调器,
          onVoiceToggleReady: (toggle) => 切换.push(toggle),
        },
        () => "ses_1",
      ),
    )
    await 开始录音(设施, 切换)
    expect(协调器.activeOwner()).toMatch(/^prompt#\d+$/)

    卸载()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
  })

  test("[FR-018] 右栏被文档占用时卸载：不得释放文档的锁", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 文档owner = "document:/p/b.md#1"
    expect(协调器.tryAcquire(文档owner)).toBe(true)
    const 设施 = 造语音设施()
    const { 卸载 } = 挂可卸(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 设施.deps,
          语音采集协调器: 协调器,
        },
        () => "ses_1",
      ),
    )

    卸载()
    await 排空()
    expect(协调器.activeOwner()).toBe(文档owner)
    // 文档自己释放才恢复空闲。
    协调器.release(文档owner)
    expect(协调器.activeOwner()).toBe(undefined)
  })
})

// ---------------------------------------------------------------------------
// 027 T010 · 会话内确认卡 / 冲突卡 / 生效提示挂载（C-UI-4 / C-INJ-7）
// ---------------------------------------------------------------------------

const 记忆未实现 = async () => ({ kind: "failed" as const, message: "未实现" })

/** 测试替身的完整 `MemoryApi`：默认两份清单都成功且为空，其余一律显式失败。 */
const 造记忆接口 = (部分: Partial<MemoryApi> = {}): MemoryApi => ({
  overview: 记忆未实现,
  alerts: 记忆未实现,
  listEntries: 记忆未实现,
  getEntry: 记忆未实现,
  createEntry: 记忆未实现,
  updateEntry: 记忆未实现,
  correctEntry: 记忆未实现,
  disableEntry: 记忆未实现,
  enableEntry: 记忆未实现,
  deleteEntry: 记忆未实现,
  restoreEntry: 记忆未实现,
  listPending: async () => ({ kind: "ok", value: { pending: [], pendingCount: 0, tidyHint: false } }),
  getPending: 记忆未实现,
  confirmPending: 记忆未实现,
  keepInProject: 记忆未实现,
  rejectPending: 记忆未实现,
  deferPending: 记忆未实现,
  listConflicts: async () => ({ kind: "ok", value: { conflicts: [] } }),
  resolveConflict: 记忆未实现,
  // 【保留的定制 · 同步上游时不要丢】（027 T017）辅助视图 / 导入导出接口替身。
  footprint: 记忆未实现,
  tidySuggest: 记忆未实现,
  checkup: 记忆未实现,
  validateImport: 记忆未实现,
  commitImport: 记忆未实现,
  exportArchive: 记忆未实现,
  ...部分,
})

/** 两轮对话：usr_1 ← ast_1，usr_2 ← ast_2；可按助手消息 id 挂 UI 元数据。 */
const 造记忆对话 = (元数据: Record<string, Record<string, unknown>> = {}): SessionPanelData => {
  const 助手 = (id: string, parentID: string): Message => {
    const 基础 = 造助手消息(id, parentID)
    const metadata = 元数据[id]
    if (metadata === undefined) return 基础
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码
    return { ...基础, metadata } as unknown as Message
  }
  return {
    session: [造会话("ses_1", "资金分析会话")],
    session_status: {},
    session_diff: {},
    message: {
      ses_1: [
        造消息("usr_1", "ses_1", "user"),
        助手("ast_1", "usr_1"),
        造消息("usr_2", "ses_1", "user"),
        助手("ast_2", "usr_2"),
      ],
    },
    part: {
      usr_1: [造文本块("prt_u1", "usr_1", "第一问")],
      usr_2: [造文本块("prt_u2", "usr_2", "第二问")],
    },
    command: [],
  }
}

const 提议夹具 = (额外: Partial<MemoryProposal> = {}): MemoryProposal => ({
  id: "pr_sess_secret01",
  action: "corroborate",
  kind: "iron_rule",
  kindLabel: "铁律",
  kindReason: "用户明确要求",
  scope: "project:p-9",
  title: "金额必须标注来源文件与页码",
  body: "涉及金额的结论必须写明来源文件与页码。",
  bodyExcerpt: "涉及金额的结论必须写明来源文件与页码。",
  bodyTruncated: false,
  sourceLabel: "来自会话『周例会记录』· 2026-12-20 18:30",
  applicableWhen: "引用数字或结论时",
  notApplicableWhen: "",
  confidence: "CONFIRMED",
  targetEntryId: "pm_target_secret01",
  createdAt: "2026-12-20T18:30:00.000Z",
  state: "pending",
  messageId: "ast_2",
  sessionId: "ses_1",
  cardAvailable: true,
  ...额外,
})

const 冲突夹具 = (额外: Partial<MemoryConflict> = {}): MemoryConflict => ({
  id: "cf_sess_secret01",
  proposalId: "pr_sess_secret01",
  targetEntryId: "pm_target_secret01",
  new: {
    title: "金额必须标注来源文件与页码",
    body: "涉及金额的结论必须写明来源文件与页码。",
    kind: "iron_rule",
    scope: "project:p-9",
    confirmedAt: null,
  },
  old: {
    title: "数字尽量注明出处",
    body: "引用数字时尽量注明文件出处。",
    kind: "iron_rule",
    scope: "global",
    confirmedAt: "2026-12-18T09:00:00.000Z",
    usageCount: 5,
  },
  createdAt: "2026-12-21T08:15:00.000Z",
  ...额外,
})

const 摆记忆右栏 = (
  data: SessionPanelData,
  api: MemoryApi,
  额外: Partial<Parameters<typeof SessionPanel>[0]> = {},
) =>
  挂(() =>
    原语环境(() => (
      <SessionPanel
        data={data}
        directory="/tmp/openhive-test"
        sessionID="ses_1"
        projection={空投影}
        斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
        模型控件={<button data-probe="模型控件">右栏这一颗</button>}
        showReasoningSummaries={false}
        记忆接口={api}
        {...额外}
      />
    )),
  )

const 取文本 = (节点: Element | null | undefined) => (节点?.textContent ?? "").replace(/\s+/g, " ").trim()

const 某轮 = (宿主: HTMLElement, userId: string): HTMLElement => {
  const 容器 = 宿主.querySelector<HTMLElement>(
    `[data-slot="session-turn-message-container"][data-message="${userId}"]`,
  )
  const 轮 = 容器?.closest<HTMLElement>('[data-component="session-turn"]')
  if (!轮) throw new Error(`没找到用户轮次 ${userId}`)
  return 轮
}

const 消息历史文本 = (轮: HTMLElement) =>
  取文本(轮.querySelector('[data-slot="session-turn-message-container"]'))

const 历史快照 = (data: SessionPanelData) => JSON.stringify({ message: data.message, part: data.part })

const 改输入 = (元素: HTMLInputElement | HTMLTextAreaElement, 值: string) => {
  元素.value = 值
  元素.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("SessionPanel 会话内记忆卡片挂载（T010 / C-UI-4）", () => {
  test("按助手消息 parentID 把确认卡挂到正确 user turn；不写消息历史", async () => {
    const data = 造记忆对话()
    const 前 = 历史快照(data)
    const 提议 = 提议夹具()
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-card"]') !== null)

    const 二轮 = 某轮(宿主, "usr_2")
    const 一轮 = 某轮(宿主, "usr_1")
    const 卡 = 二轮.querySelector('[data-slot="memory-confirm-card"]')
    expect(卡 !== null).toBe(true)
    expect(取文本(二轮.querySelector('[data-slot="memory-confirm-header"]'))).toBe("记忆提议 · AI 想记住")
    expect(取文本(二轮.querySelector('[data-slot="memory-confirm-title"]'))).toBe("金额必须标注来源文件与页码")
    expect(一轮.querySelector('[data-slot="memory-confirm-card"]') === null).toBe(true)

    // 卡片是 SessionTurn children（在消息容器之外），消息历史里不多出任何文本。
    expect(二轮.querySelector('[data-slot="session-turn-message-container"]')!.contains(卡!)).toBe(false)
    expect(消息历史文本(二轮).includes("记忆提议")).toBe(false)
    expect(消息历史文本(二轮).includes("金额必须标注来源文件与页码")).toBe(false)
    expect(历史快照(data)).toBe(前)
  })

  test("消息不存在 / 会话不符 / cardAvailable=false 的提议不挂卡", async () => {
    const data = 造记忆对话()
    const 提议们 = [
      提议夹具({ id: "pr_ok", messageId: "ast_1" }),
      提议夹具({ id: "pr_missing_msg", messageId: "ast_missing" }),
      提议夹具({ id: "pr_other_session", messageId: "ast_2", sessionId: "ses_other" }),
      提议夹具({ id: "pr_no_card", messageId: "ast_2", cardAvailable: false }),
    ]
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({
          kind: "ok",
          value: { pending: 提议们, pendingCount: 提议们.length, tidyHint: false },
        }),
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-card"]') !== null)
    expect(宿主.querySelectorAll('[data-slot="memory-confirm-card"]').length).toBe(1)
    expect(某轮(宿主, "usr_1").querySelector('[data-slot="memory-confirm-card"]') !== null).toBe(true)
    expect(某轮(宿主, "usr_2").querySelector('[data-slot="memory-confirm-card"]') === null).toBe(true)
  })

  test("确认只调一次接口、成功后留一行 ≤20 字本地状态且移走卡片；历史不变", async () => {
    const data = 造记忆对话()
    const 前 = 历史快照(data)
    const 提议 = 提议夹具()
    const 确认调用: Array<{ id: string; edits: unknown }> = []
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
        confirmPending: async (id, edits) => {
          确认调用.push({ id, edits })
          return { kind: "ok", value: { state: "confirmed", entryId: "pm_new_secret01" } }
        },
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-confirm"]') !== null)
    const 按钮 = 宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-confirm"]')!
    按钮.click()
    按钮.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-session-status"]') !== null)

    expect(确认调用.length).toBe(1)
    expect(确认调用[0]!.id).toBe("pr_sess_secret01")
    expect(确认调用[0]!.edits === undefined).toBe(true)

    const 二轮 = 某轮(宿主, "usr_2")
    const 状态 = 二轮.querySelector('[data-slot="memory-session-status"]')
    expect(状态 !== null).toBe(true)
    expect(取文本(状态)).toBe("已保存到我的记忆")
    expect(取文本(状态).length <= 20).toBe(true)
    expect(二轮.querySelector('[data-slot="memory-confirm-card"]') === null).toBe(true)
    expect(消息历史文本(二轮).includes("已保存到我的记忆")).toBe(false)
    expect(历史快照(data)).toBe(前)
  })

  test("确认返回 pending（生成冲突）：不显示已保存状态，刷新后换成冲突卡", async () => {
    const data = 造记忆对话()
    const 前 = 历史快照(data)
    const 提议 = 提议夹具()
    let 确认调用 = 0
    let 已确认 = false
    let 放冲突!: () => void
    const 冲突闸 = new Promise<void>((resolve) => {
      放冲突 = resolve
    })
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({
          kind: "ok",
          value: { pending: [提议], pendingCount: 1, tidyHint: false },
        }),
        listConflicts: async () => {
          if (!已确认) return { kind: "ok", value: { conflicts: [] } }
          await 冲突闸
          return { kind: "ok", value: { conflicts: [冲突夹具()] } }
        },
        confirmPending: async (id) => {
          确认调用 += 1
          expect(id).toBe("pr_sess_secret01")
          已确认 = true
          return { kind: "ok", value: { state: "pending", conflictId: "cf_sess_secret01" } }
        },
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-confirm"]') !== null)
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-confirm"]')!.click()
    await 等到(() => 确认调用 === 1)
    for (let 趟 = 0; 趟 < 8; 趟 += 1) await Promise.resolve()
    // 冲突刷新尚未返回：卡片必须仍未冒充「已保存」。
    expect(宿主.querySelector('[data-slot="memory-session-status"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="memory-confirm-status"]') === null).toBe(true)
    expect((宿主.textContent ?? "").includes("已保存到我的记忆")).toBe(false)

    放冲突()
    await 等到(() => 宿主.querySelector('[data-slot="memory-conflict-card"]') !== null)
    expect(确认调用).toBe(1)
    expect(宿主.querySelector('[data-slot="memory-session-status"]') === null).toBe(true)
    expect((宿主.textContent ?? "").includes("已保存到我的记忆")).toBe(false)
    expect(某轮(宿主, "usr_2").querySelector('[data-slot="memory-conflict-card"]') !== null).toBe(true)
    expect(历史快照(data)).toBe(前)
  })

  test("只留本项目返回 pending（生成冲突）：同样不显示已保存状态，刷新后换成冲突卡", async () => {
    const data = 造记忆对话()
    const 提议 = 提议夹具()
    let 本项目调用 = 0
    let 已确认 = false
    let 放冲突!: () => void
    const 冲突闸 = new Promise<void>((resolve) => {
      放冲突 = resolve
    })
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({
          kind: "ok",
          value: { pending: [提议], pendingCount: 1, tidyHint: false },
        }),
        listConflicts: async () => {
          if (!已确认) return { kind: "ok", value: { conflicts: [] } }
          await 冲突闸
          return { kind: "ok", value: { conflicts: [冲突夹具()] } }
        },
        keepInProject: async (id) => {
          本项目调用 += 1
          expect(id).toBe("pr_sess_secret01")
          已确认 = true
          return { kind: "ok", value: { state: "pending", conflictId: "cf_sess_secret01" } }
        },
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-keep-in-project"]') !== null)
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-keep-in-project"]')!.click()
    await 等到(() => 本项目调用 === 1)
    for (let 趟 = 0; 趟 < 8; 趟 += 1) await Promise.resolve()
    expect(宿主.querySelector('[data-slot="memory-session-status"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="memory-confirm-status"]') === null).toBe(true)
    expect((宿主.textContent ?? "").includes("已保存到我的记忆")).toBe(false)

    放冲突()
    await 等到(() => 宿主.querySelector('[data-slot="memory-conflict-card"]') !== null)
    expect(本项目调用).toBe(1)
    expect(宿主.querySelector('[data-slot="memory-session-status"]') === null).toBe(true)
    expect((宿主.textContent ?? "").includes("已保存到我的记忆")).toBe(false)
    expect(某轮(宿主, "usr_2").querySelector('[data-slot="memory-conflict-card"]') !== null).toBe(true)
  })

  test("只留本项目 / 不要 各自调用对应接口一次并留下对应状态", async () => {
    const 留调用: string[] = []
    const 拒调用: string[] = []
    const 留宿主 = 摆记忆右栏(
      造记忆对话(),
      造记忆接口({
        listPending: async () => ({
          kind: "ok",
          value: { pending: [提议夹具()], pendingCount: 1, tidyHint: false },
        }),
        keepInProject: async (id) => {
          留调用.push(id)
          return { kind: "ok", value: { state: "confirmed", entryId: "pm_project_secret01" } }
        },
      }),
    )
    await 等到(() => 留宿主.querySelector('[data-slot="memory-confirm-keep-in-project"]') !== null)
    留宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-keep-in-project"]')!.click()
    await 等到(() => 留宿主.querySelector('[data-slot="memory-session-status"]') !== null)
    expect(留调用).toEqual(["pr_sess_secret01"])
    expect(取文本(留宿主.querySelector('[data-slot="memory-session-status"]'))).toBe("已保存到我的记忆")

    const 拒宿主 = 摆记忆右栏(
      造记忆对话(),
      造记忆接口({
        listPending: async () => ({
          kind: "ok",
          value: { pending: [提议夹具()], pendingCount: 1, tidyHint: false },
        }),
        rejectPending: async (id) => {
          拒调用.push(id)
          return { kind: "ok", value: { state: "rejected" } }
        },
      }),
    )
    await 等到(() => 拒宿主.querySelector('[data-slot="memory-confirm-reject"]') !== null)
    拒宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-reject"]')!.click()
    await 等到(() => 拒宿主.querySelector('[data-slot="memory-session-status"]') !== null)
    expect(拒调用).toEqual(["pr_sess_secret01"])
    expect(取文本(拒宿主.querySelector('[data-slot="memory-session-status"]'))).toBe("已忽略这条提议")
  })

  test("改一改：打开预填表单（内容/类别/作用域），保存时带编辑值只调一次确认接口，失败保留待确认并显示错误", async () => {
    const data = 造记忆对话()
    const 前 = 历史快照(data)
    const 提议 = 提议夹具({ messageId: "ast_1", kind: "iron_rule", scope: "project:p-9" })
    const 保存调用: Array<{ id: string; edits: unknown }> = []
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
        confirmPending: async (id, edits) => {
          保存调用.push({ id, edits })
          if (保存调用.length === 1) {
            return { kind: "rejected", code: "title_too_long", error: "标题过长：最多 150 字" }
          }
          return { kind: "ok", value: { state: "confirmed", entryId: "pm_edited_secret01" } }
        },
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-edit"]') !== null)
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-edit"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-form"]') !== null)

    const 一轮 = 某轮(宿主, "usr_1")
    const 标题 = 一轮.querySelector<HTMLInputElement>('[data-slot="memory-form-title"]')!
    const 正文 = 一轮.querySelector<HTMLTextAreaElement>('[data-slot="memory-form-body"]')!
    const 作用域 = 一轮.querySelector<HTMLSelectElement>('[data-slot="memory-form-scope"]')!
    const 类别 = 一轮.querySelector<HTMLElement>('[data-slot="memory-form-kind"][data-kind="iron_rule"]')!
    expect(标题.value).toBe("金额必须标注来源文件与页码")
    expect(正文.value).toBe("涉及金额的结论必须写明来源文件与页码。")
    expect(类别.getAttribute("aria-checked")).toBe("true")
    expect(作用域.value).toBe("project:p-9")
    expect(一轮.querySelector('[data-slot="memory-confirm-card"]') === null).toBe(true)

    改输入(标题, "金额与结论必须标注来源文件与页码")
    改输入(正文, "涉及金额与结论时，都必须写明来源文件与页码。")
    一轮.querySelector<HTMLButtonElement>('[data-slot="memory-form-submit"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-form-error"]') !== null)

    expect(保存调用.length).toBe(1)
    expect(保存调用[0]!.id).toBe("pr_sess_secret01")
    expect(保存调用[0]!.edits).toEqual({
      title: "金额与结论必须标注来源文件与页码",
      body: "涉及金额与结论时，都必须写明来源文件与页码。",
      kind: "iron_rule",
      scope: "project:p-9",
    })
    expect(取文本(宿主.querySelector('[data-slot="memory-form-error"]'))).toBe("标题过长：最多 150 字")
    expect(宿主.querySelector('[data-slot="memory-session-status"]') === null).toBe(true)
    expect(宿主.querySelector('[data-slot="memory-form"]') !== null).toBe(true)

    一轮.querySelector<HTMLButtonElement>('[data-slot="memory-form-submit"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-session-status"]') !== null)

    expect(保存调用.length).toBe(2)
    expect(宿主.querySelector('[data-slot="memory-form"]') === null).toBe(true)
    expect(取文本(一轮.querySelector('[data-slot="memory-session-status"]'))).toBe("已保存到我的记忆")
    expect(历史快照(data)).toBe(前)
  })

  test("冲突选 keep_both：带提议作用域提交（scope 由前端明确给出，不依赖服务端默认）", async () => {
    const data = 造记忆对话()
    const 提议 = 提议夹具({ messageId: "ast_1", scope: "project:p-9" })
    const 冲突 = 冲突夹具()
    const 解决调用: Array<{ id: string; 入参: { choice: ConflictChoice; scope?: string } }> = []
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
        listConflicts: async () => ({ kind: "ok", value: { conflicts: [冲突] } }),
        resolveConflict: async (id, 入参) => {
          解决调用.push({ id, 入参 })
          return {
            kind: "ok",
            value: {
              conflictId: 冲突.id,
              state: "keep_both",
              entryId: "pm_both_secret01",
              archivedEntryId: null,
              warning: null,
            },
          }
        },
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-conflict-card"]') !== null)
    宿主
      .querySelector<HTMLButtonElement>('[data-slot="memory-conflict-choice"][data-choice="keep_both"]')!
      .click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-session-status"]') !== null)

    expect(解决调用).toEqual([
      { id: "cf_sess_secret01", 入参: { choice: "keep_both", scope: "project:p-9" } },
    ])
  })

  test("改一改可改作用域：提交时带所选作用域，不只限全局/当前", async () => {
    const data = 造记忆对话()
    const 提议 = 提议夹具({ messageId: "ast_1", scope: "global" })
    const 保存调用: Array<{ id: string; edits: unknown }> = []
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
        confirmPending: async (id, edits) => {
          保存调用.push({ id, edits })
          return { kind: "ok", value: { state: "confirmed", entryId: "pm_scope_secret01" } }
        },
      }),
      {
        记忆作用域选项: [
          { value: "global", label: "全局（所有项目）" },
          { value: "project:p-77", label: "具体项目" },
        ],
      },
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-edit"]') !== null)
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-edit"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-form-scope"]') !== null)
    const 作用域 = 某轮(宿主, "usr_1").querySelector<HTMLSelectElement>('[data-slot="memory-form-scope"]')!
    expect([...作用域.options].map((项) => 项.value)).toEqual(["global", "project:p-77"])
    作用域.value = "project:p-77"
    作用域.dispatchEvent(new Event("change", { bubbles: true }))
    某轮(宿主, "usr_1").querySelector<HTMLButtonElement>('[data-slot="memory-form-submit"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-session-status"]') !== null)
    expect(保存调用.length).toBe(1)
    expect((保存调用[0]!.edits as { scope: string }).scope).toBe("project:p-77")
  })

  test("冲突卡挂到提议对应的 user turn；选择只调一次处理接口并留下已处理状态", async () => {
    const data = 造记忆对话()
    const 前 = 历史快照(data)
    const 提议 = 提议夹具({ messageId: "ast_1" })
    const 冲突 = 冲突夹具()
    const 解决调用: Array<{ id: string; 入参: { choice: ConflictChoice; scope?: string } }> = []
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
        listConflicts: async () => ({ kind: "ok", value: { conflicts: [冲突] } }),
        resolveConflict: async (id, 入参) => {
          解决调用.push({ id, 入参 })
          return {
            kind: "ok",
            value: {
              conflictId: 冲突.id,
              state: "keep_old",
              entryId: null,
              archivedEntryId: null,
              warning: null,
            },
          }
        },
      }),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-conflict-card"]') !== null)
    const 一轮 = 某轮(宿主, "usr_1")
    expect(一轮.querySelector('[data-slot="memory-conflict-card"]') !== null).toBe(true)
    expect(一轮.querySelector('[data-slot="memory-confirm-card"]') === null).toBe(true)
    expect(某轮(宿主, "usr_2").querySelector('[data-slot="memory-conflict-card"]') === null).toBe(true)

    const 保留旧 = 一轮.querySelector<HTMLButtonElement>('[data-slot="memory-conflict-choice"][data-choice="keep_old"]')!
    保留旧.click()
    保留旧.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-session-status"]') !== null)

    expect(解决调用.length).toBe(1)
    expect(解决调用[0]!.id).toBe("cf_sess_secret01")
    expect(解决调用[0]!.入参).toEqual({ choice: "keep_old" })
    expect(取文本(一轮.querySelector('[data-slot="memory-session-status"]'))).toBe("已处理")
    expect(取文本(一轮.querySelector('[data-slot="memory-session-status"]')).length <= 20).toBe(true)
    expect(一轮.querySelector('[data-slot="memory-conflict-card"]') === null).toBe(true)
    expect(历史快照(data)).toBe(前)
  })

  test("刷新后未变化的确认卡复用同一 DOM 节点与本地展开态（<For> 对象身份稳定，LEARNINGS #013-13）", async () => {
    const data = 造记忆对话()
    const 长文 = "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处宁可不写。".repeat(4)
    const 甲 = 提议夹具({
      id: "pr_stable_a",
      messageId: "ast_1",
      title: "第一条长提议",
      bodyTruncated: true,
      bodyExcerpt: "第一段摘要",
      body: 长文,
    })
    const 乙 = 提议夹具({ id: "pr_stable_b", messageId: "ast_2", title: "第二条提议" })
    let 触发刷新 = false
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        listPending: async () => ({
          kind: "ok",
          value: { pending: [甲, 乙], pendingCount: 2, tidyHint: false },
        }),
        listConflicts: async () => ({
          kind: "ok",
          value: { conflicts: 触发刷新 ? [冲突夹具({ proposalId: "pr_stable_b" })] : [] },
        }),
        confirmPending: async () => {
          触发刷新 = true
          return { kind: "ok", value: { state: "pending", conflictId: "cf_sess_secret01" } }
        },
      }),
    )

    await 等到(() => 宿主.querySelectorAll('[data-slot="memory-confirm-card"]').length === 2)
    const 卡甲 = [...宿主.querySelectorAll('[data-slot="memory-confirm-card"]')].find(
      (卡) => 取文本(卡.querySelector('[data-slot="memory-confirm-title"]')) === "第一条长提议",
    )!
    expect(卡甲 !== undefined).toBe(true)
    卡甲.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-expand"]')!.click()
    expect(取文本(卡甲.querySelector('[data-slot="memory-confirm-expand"]'))).toBe("收起")

    const 卡乙 = [...宿主.querySelectorAll('[data-slot="memory-confirm-card"]')].find(
      (卡) => 取文本(卡.querySelector('[data-slot="memory-confirm-title"]')) === "第二条提议",
    )!
    卡乙.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-confirm"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-conflict-card"]') !== null)

    const 卡甲刷新后 = 某轮(宿主, "usr_1").querySelector('[data-slot="memory-confirm-card"]')
    expect(卡甲刷新后 === 卡甲).toBe(true)
    expect(取文本(卡甲.querySelector('[data-slot="memory-confirm-expand"]'))).toBe("收起")
  })

  test("读取失败：卡片区域显示「读取失败」，不显示 0 / 没有新提醒，会话照常可输入", async () => {
    for (const 失败接口 of [
      () =>
        造记忆接口({
          listPending: async () => ({ kind: "failed", message: "读取失败" }),
        }),
      () =>
        造记忆接口({
          listConflicts: async () => ({ kind: "rejected", code: "read_failed", error: "读取失败" }),
        }),
      () =>
        造记忆接口({
          listPending: () => Promise.reject(new Error("boom")),
        }),
    ]) {
      const data = 造记忆对话()
      const 前 = 历史快照(data)
      const 宿主 = 摆记忆右栏(data, 失败接口())

      await 等到(() => 宿主.querySelector('[data-slot="memory-session-read-failed"]') !== null)
      expect(取文本(宿主.querySelector('[data-slot="memory-session-read-failed"]'))).toBe("读取失败")
      expect(宿主.querySelector('[data-slot="memory-confirm-card"]') === null).toBe(true)
      expect(宿主.querySelector('[data-slot="memory-conflict-card"]') === null).toBe(true)
      expect((宿主.textContent ?? "").includes("没有新提醒")).toBe(false)
      expect(宿主.querySelectorAll('[data-component="session-turn"]').length).toBe(2)

      打字(宿主, "读取失败也能继续输入")
      expect(输入框里的话(宿主)).toBe("读取失败也能继续输入")
      expect(历史快照(data)).toBe(前)
    }
  })
})

describe("SessionPanel 轻量生效提示挂载（T010 / C-INJ-7 / FR-041）", () => {
  test("从助手消息 metadata 取 shown=true 提示挂到对应 user turn；隐藏项/畸形不渲染，不写历史", async () => {
    const data = 造记忆对话({
      ast_1: { oh_personal_memory: { applyHints: "nope" } },
      ast_2: {
        oh_personal_memory: {
          applyHints: [
            {
              entryId: "pm_apply_secret01",
              kind: "preference",
              title: "结论先行",
              shown: true,
              at: "2026-12-21T09:00:00.000Z",
            },
            {
              entryId: "pm_hidden_secret01",
              kind: "iron_rule",
              title: "隐藏的提示",
              shown: false,
              at: "2026-12-21T09:00:00.000Z",
            },
          ],
        },
      },
    })
    const 前 = 历史快照(data)
    const 宿主 = 摆记忆右栏(data, 造记忆接口())

    await 等到(() => 宿主.querySelector('[data-slot="memory-apply-hint"]') !== null)
    const 二轮 = 某轮(宿主, "usr_2")
    const 一轮 = 某轮(宿主, "usr_1")

    expect(二轮.querySelectorAll('[data-slot="memory-apply-hint"]').length).toBe(1)
    expect(取文本(二轮.querySelector('[data-slot="memory-apply-hint-line"]'))).toBe("已按你的偏好：结论先行")
    const 二轮文本 = 二轮.textContent ?? ""
    expect(二轮文本.includes("隐藏的提示")).toBe(false)
    expect(二轮文本.includes("pm_apply_secret01")).toBe(false)
    expect(二轮文本.includes("2026-12-21T09:00:00.000Z")).toBe(false)
    expect(一轮.querySelector('[data-slot="memory-apply-hint"]') === null).toBe(true)
    expect(历史快照(data)).toBe(前)
  })

  test("查看回调带 entryId；停用走接口；不再提示写偏好后全部隐藏且不写历史", async () => {
    const data = 造记忆对话({
      ast_2: {
        oh_personal_memory: {
          applyHints: [
            {
              entryId: "pm_apply_secret07",
              kind: "iron_rule",
              title: "数字必须标注来源",
              shown: true,
              at: "2026-12-21T09:00:00.000Z",
            },
          ],
        },
      },
    })
    const 前 = 历史快照(data)
    const 查看: string[] = []
    const 停用: string[] = []
    const 偏好写入: Array<readonly [string, string]> = []
    const 宿主 = 摆记忆右栏(
      data,
      造记忆接口({
        disableEntry: async (id) => {
          停用.push(id)
          return { kind: "ok", value: {} as never }
        },
      }),
      {
        onOpenMemoryEntry: (entryId) => 查看.push(entryId),
        记忆偏好接口: {
          read: async () => ({}),
          write: async (key, value) => {
            偏好写入.push([key, value])
            return true
          },
        },
      },
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-apply-hint-view"]') !== null)
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-apply-hint-view"]')!.click()
    expect(查看).toEqual(["pm_apply_secret07"])

    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-apply-hint-disable"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-apply-hint-status"]') !== null)
    expect(停用).toEqual(["pm_apply_secret07"])
    expect(取文本(宿主.querySelector('[data-slot="memory-apply-hint-status"]'))).toBe("已停用")
    expect(偏好写入.length).toBe(0)

    // 重新挂一份做「不再提示」：写入偏好后提示行整体消失。
    const 静音宿主 = 摆记忆右栏(
      data,
      造记忆接口(),
      {
        onOpenMemoryEntry: (entryId) => 查看.push(entryId),
        记忆偏好接口: {
          read: async () => ({}),
          write: async (key, value) => {
            偏好写入.push([key, value])
            return true
          },
        },
      },
    )
    await 等到(() => 静音宿主.querySelector('[data-slot="memory-apply-hint-mute"]') !== null)
    静音宿主.querySelector<HTMLButtonElement>('[data-slot="memory-apply-hint-mute"]')!.click()
    await 等到(() => 静音宿主.querySelector('[data-slot="memory-apply-hint"]') === null)
    expect(偏好写入).toEqual([["personalMemory.applyHint", "off"]])
    expect(历史快照(data)).toBe(前)
  })

  test("挂载读取账号偏好：applyHint=off 时隐藏提示；读取不到则默认显示", async () => {
    const data = 造记忆对话({
      ast_2: {
        oh_personal_memory: {
          applyHints: [
            {
              entryId: "pm_apply_pref01",
              kind: "preference",
              title: "结论先行",
              shown: true,
              at: "2026-12-21T09:00:00.000Z",
            },
          ],
        },
      },
    })
    let 读取次数 = 0
    const 关者 = 摆记忆右栏(data, 造记忆接口(), {
      记忆偏好接口: {
        read: async () => {
          读取次数 += 1
          return { "personalMemory.applyHint": "off" }
        },
        write: async () => true,
      },
    })
    await 等到(() => 读取次数 === 1)
    await Promise.resolve()
    await Promise.resolve()
    expect(关者.querySelector('[data-slot="memory-apply-hint"]') === null).toBe(true)

    const 开者 = 摆记忆右栏(data, 造记忆接口(), {
      记忆偏好接口: {
        read: async () => undefined,
        write: async () => true,
      },
    })
    await 等到(() => 开者.querySelector('[data-slot="memory-apply-hint"]') !== null)
    expect(取文本(开者.querySelector('[data-slot="memory-apply-hint-line"]'))).toBe("已按你的偏好：结论先行")
  })

  test("刷新后未变化的生效提示复用同一 DOM 节点与本会话停用态（<For> 对象身份稳定）", async () => {
    const 提示元 = (entryId: string, title: string) => ({
      entryId,
      kind: "preference",
      title,
      shown: true,
      at: "2026-12-21T09:00:00.000Z",
    })
    const [数据, 改数据] = createStore<SessionPanelData>(
      造记忆对话({
        ast_2: { oh_personal_memory: { applyHints: [提示元("pm_keep_stable", "结论先行")] } },
      }),
    )
    const 宿主 = 挂(() =>
      原语环境(() => (
        <SessionPanel
          data={数据}
          directory="/tmp/openhive-test"
          sessionID="ses_1"
          projection={空投影}
          斜杠内建命令={{ 选项: () => [], 执行: () => {} }}
          模型控件={<button data-probe="模型控件">右栏这一颗</button>}
          showReasoningSummaries={false}
          记忆接口={造记忆接口({
            disableEntry: async () => ({ kind: "ok", value: {} as never }),
          })}
        />
      )),
    )

    await 等到(() => 宿主.querySelector('[data-slot="memory-apply-hint"]') !== null)
    const 原提示 = 宿主.querySelector('[data-slot="memory-apply-hint"]')!
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-apply-hint-disable"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-apply-hint-status"]') !== null)
    expect(取文本(宿主.querySelector('[data-slot="memory-apply-hint-status"]'))).toBe("已停用")

    改数据("message", "ses_1", (旧) =>
      旧.map((消息) =>
        消息.id === "ast_2"
          ? ({
              ...消息,
              metadata: {
                oh_personal_memory: {
                  applyHints: [
                    提示元("pm_keep_stable", "结论先行"),
                    提示元("pm_second_hint", "数字标注来源"),
                  ],
                },
              },
            } as unknown as Message)
          : 消息,
      ),
    )
    await 等到(() => 宿主.querySelectorAll('[data-slot="memory-apply-hint"]').length === 2)

    expect(宿主.querySelector('[data-slot="memory-apply-hint"]') === 原提示).toBe(true)
    expect(取文本(原提示.querySelector('[data-slot="memory-apply-hint-status"]'))).toBe("已停用")
  })

  test("确认/拒绝/处理成功后刷新右栏提醒入口计数（共享刷新触发）", async () => {
    const data = 造记忆对话()
    const 提议 = 提议夹具()
    let 告警次数 = 0
    const api = 造记忆接口({
      listPending: async () => ({ kind: "ok", value: { pending: [提议], pendingCount: 1, tidyHint: false } }),
      confirmPending: async () => ({ kind: "ok", value: { state: "confirmed", entryId: "pm_alert_secret01" } }),
      alerts: async () => {
        告警次数 += 1
        return { kind: "ok", value: { pendingCount: 告警次数 === 1 ? 1 : 0 } }
      },
    })
    const 宿主 = 摆记忆右栏(data, api)
    const 告警宿主 = 挂(() => <MemoryAlertEntryConnected api={api} />)

    await 等到(() => 告警宿主.querySelector('[data-slot="memory-alert-pending"]') !== null)
    await 等到(() => 宿主.querySelector('[data-slot="memory-confirm-confirm"]') !== null)
    const 初次告警 = 告警次数
    宿主.querySelector<HTMLButtonElement>('[data-slot="memory-confirm-confirm"]')!.click()
    await 等到(() => 宿主.querySelector('[data-slot="memory-session-status"]') !== null)
    await 等到(() => 告警次数 > 初次告警)
    await 等到(() => 取文本(告警宿主.querySelector('[data-slot="memory-alert-entry"]')) === "记忆提议：0")
    expect(告警次数).toBe(初次告警 + 1)
  })
})


// ── 031 T018 · 右栏/030 隔离与回归守卫 ────────────────────────────────────────
//
// T011 遗留：此前右栏隔离只在真实 `VoiceButton` 上断言，没有挂真实 `SessionPanel`。
// 这里用本文件既有右栏装置（真 SessionPanel + 真 VoiceButton + 真控制器）补齐：
// FR-002 右栏无模式选择 / 无分离或整理请求 / 无整理界面；FR-004/029/030 右栏 025 单人口述
// 全流程与文档语音跨入口单路采集互斥不回归。DOM「不存在」一律布尔比较（LEARNINGS #013-12）。

const 右栏禁现031槽 = [
  "document-voice-entry",
  "document-voice-panel",
  "document-voice-mode-select",
  "document-voice-mode-hint",
  "document-voice-session-status",
  "document-voice-text",
  "document-voice-readonly-hint",
  "document-voice-actions",
  "document-voice-mic",
  "document-voice-clear",
  "document-voice-insert",
  "document-voice-insert-raw",
  "document-voice-insert-record",
  "document-voice-session-inserts",
  "document-voice-view-switch",
  "document-voice-raw-view",
  "document-voice-record-view",
  "document-voice-role-mapping",
  "document-voice-role-mapping-pending",
  "document-voice-speaker-actions",
  "voice-record-block",
  "voice-turn",
] as const

const 右栏禁现031文案键 = [
  "voice.mode.label",
  "voice.mode.dictation",
  "voice.mode.dialogue",
  "voice.mode.interrogation",
  "voice.document.roleMapping",
  "voice.document.roleMappingHint",
  "voice.document.roleMappingConfirm",
  "voice.document.roleMappingPending",
  "voice.document.rawView",
  "voice.document.recordView",
  "voice.document.dialogueSummary",
  "voice.document.separating",
  "voice.document.structuringInterrogation",
  "voice.document.structuringDialogue",
  "voice.document.organizeDialogue",
  "voice.document.speakerRename",
  "voice.document.speakerMerge",
  "voice.document.speakerSplit",
  "voice.document.insertRaw",
  "voice.document.insertRecord",
  "voice.document.separateUnavailable",
  "voice.document.lowConfidence",
  "voice.document.recordFailed",
  "voice.document.recordUnavailable",
  "voice.document.recordPartial",
  "voice.document.recordFallback",
  "voice.document.recordExpired",
  "voice.document.recordRetry",
] as const satisfies ReadonlyArray<keyof typeof 中文词典>

function 断言右栏无031(宿主: HTMLElement, 阶段: string) {
  for (const 槽名 of 右栏禁现031槽) {
    expect(宿主.querySelector(`[data-slot="${槽名}"]`) === null, `${阶段} 不应出现 ${槽名}`).toBe(true)
  }
  expect(宿主.querySelectorAll("[data-mode]").length, `${阶段} 不应出现 data-mode`).toBe(0)
  expect(
    宿主.querySelectorAll("[data-slot^='document-voice-']").length,
    `${阶段} 不应出现任何 document-voice-* 槽`,
  ).toBe(0)
  const 文案 = 宿主.textContent ?? ""
  for (const 键 of 右栏禁现031文案键) {
    expect(文案.includes(中文词典[键]), `${阶段} 不应出现文案 ${键}`).toBe(false)
  }
}

describe("[FR-002][FR-004][FR-029][FR-030] T018 右栏隔离与 025/030 互斥回归", () => {
  beforeEach(() => {
    原工作节点 = Reflect.get(globalThis, "AudioWorkletNode")
    Reflect.set(globalThis, "AudioWorkletNode", 假工作节点)
  })

  afterEach(() => {
    if (原工作节点 === undefined) Reflect.deleteProperty(globalThis, "AudioWorkletNode")
    else Reflect.set(globalThis, "AudioWorkletNode", 原工作节点)
  })

  test("[FR-002][FR-004][FR-029] 真实 SessionPanel 025 全流程（录音/定稿/校对）无模式选择、无分离或整理请求与界面，WS 无 diarizationSession", async () => {
    await loadLocaleDict("zh")
    const 设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 校对 = 造价校对()
    const 请求们: string[] = []
    const 原fetch = globalThis.fetch
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试网络探针替身。
    globalThis.fetch = (async (输入: unknown) => {
      const 地址 =
        typeof 输入 === "string"
          ? 输入
          : 输入 instanceof URL
            ? 输入.href
            : typeof 输入 === "object" && 输入 !== null && "url" in 输入
              ? String((输入 as { url: unknown }).url)
              : String(输入)
      请求们.push(地址)
      return new Response("{}", { status: 404 })
    }) as unknown as typeof fetch
    try {
      const { 宿主, 卸载 } = 挂可卸(() =>
        语音右栏(
          {
            语言: "zh",
            语音可用: true,
            语音依赖: 设施.deps,
            onVoiceToggleReady: (toggle) => 切换.push(toggle),
            当前模型: () => ({ providerID: "prov", modelID: "mod" }),
            校对接口: 校对.api,
          },
          () => "ses_1",
        ),
      )
      await 排空()

      // idle：右栏只有 025 麦克风，没有任何 031 槽位/文案。
      断言右栏无031(宿主, "idle")
      expect(取右栏麦克风(宿主).disabled).toBe(false)

      // 025 录音：真实 WS URL 与现状逐字一致，不加 diarizationSession。
      await 开始录音(设施, 切换)
      const url = new URL(设施.ws().url)
      expect(url.pathname).toBe("/stt/ws/transcribe")
      expect(url.searchParams.get("model")).toBe("paraformer-zh-streaming")
      expect(url.searchParams.has("diarizationSession")).toBe(false)
      expect(url.search).toBe("?model=paraformer-zh-streaming")
      expect(宿主.querySelector('[data-slot="voice-preview-strip"]') !== null).toBe(true)
      断言右栏无031(宿主, "recording")

      // 定稿 → 自然收尾 → 025 校对条（既有槽位允许）；全程无 031 界面。
      设施.ws().下行({ type: "final", text: "这个帐户进账" })
      expect(输入框里的话(宿主)).toBe("这个帐户进账")
      切换.at(-1)!()
      设施.ws().下行({ type: "session.closed" })
      await 等到(() => 宿主.querySelector('[data-slot="voice-proofread-strip"]') !== null)
      expect(校对.请求).toEqual([{ text: "这个帐户进账", providerID: "prov", modelID: "mod" }])
      expect(校对状态文本(宿主)).toBe(中文词典["voice.proofread.checking"])
      断言右栏无031(宿主, "proofreading")

      校对.落定({ kind: "ok", text: "这个账户进账", corrected: true })
      await 等到(() => 输入框里的话(宿主) === "这个账户进账")
      expect(校对状态文本(宿主)).toBe(中文词典["voice.proofread.corrected"])
      断言右栏无031(宿主, "proofread-done")

      // 无任何分离/整理/段落请求；右栏校对走注入替身，全程无网络请求（探针自检见断言本身）。
      const 违规 = 请求们.filter(
        (地址) =>
          地址.includes("/stt/diarization") ||
          地址.includes("/openhive/voice/record") ||
          地址.includes("/openhive/voice/paragraph"),
      )
      expect(违规).toEqual([])
      expect(请求们).toEqual([])

      卸载()
      await 排空()
    } finally {
      globalThis.fetch = 原fetch
    }
  })

  test("[FR-004][FR-029][FR-030] 文档语音与右栏共享单路采集协调器：文档占用时右栏禁用且不申请采集；释放后右栏可接手且无 diarizationSession", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 右设施 = 造语音设施()
    const 文档设施 = 造语音设施()
    const 切换: Array<() => void> = []
    const 右栏 = 挂可卸(() =>
      语音右栏(
        {
          语言: "zh",
          语音可用: true,
          语音依赖: 右设施.deps,
          语音采集协调器: 协调器,
          onVoiceToggleReady: (toggle) => 切换.push(toggle),
        },
        () => "ses_1",
      ),
    )
    await 排空()
    const 文档 = 挂可卸(() =>
      语音中文环境(() => (
        <DocumentVoice path="/p/T018-互斥文档.md" coordinator={协调器} runtime={文档设施.deps} currentModel={() => undefined} />
      )),
    )
    await 排空()

    expect(取右栏麦克风(右栏.宿主).disabled).toBe(false)

    // 文档单人口述开始录音：取得 document:... owner（真实 DocumentVoice + 真控制器）。
    const 入口 = 文档.宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-entry']")
    expect(入口 !== null).toBe(true)
    入口!.click()
    await 排空()
    expect(协调器.activeOwner() ?? "").toMatch(/^document:\/p\/T018-互斥文档\.md#\d+$/)
    expect(文档设施.捕获次数()).toBe(1)
    expect(文档.宿主.querySelector("[data-slot='document-voice-mode-select']") !== null).toBe(true)
    expect(文档.宿主.querySelectorAll("[data-mode]").length).toBe(3)

    // 右栏仍无 031 槽位；因文档占用而禁用，点击与 voice.toggle 均不申请采集权。
    断言右栏无031(右栏.宿主, "文档占用")
    const 钮 = 取右栏麦克风(右栏.宿主)
    expect(钮.disabled).toBe(true)
    expect(钮.getAttribute("title")).toBe(中文词典["voice.capture.busy"])
    钮.click()
    切换.at(-1)!()
    await 排空()
    expect(右设施.捕获次数()).toBe(0)
    expect(协调器.activeOwner() ?? "").toMatch(/^document:/)

    // 文档卸载释放 owner；右栏恢复并可按 025 流程接手（单人口述 URL 无 diarizationSession）。
    文档.卸载()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
    await 开始录音(右设施, 切换)
    expect(右设施.捕获次数()).toBe(1)
    expect(协调器.activeOwner() ?? "").toMatch(/^prompt#\d+$/)
    expect(new URL(右设施.ws().url).searchParams.has("diarizationSession")).toBe(false)
    断言右栏无031(右栏.宿主, "右栏接手录音")

    // 右栏卸载只释放自己的锁，协调器归空。
    右栏.卸载()
    await 排空()
    expect(协调器.activeOwner()).toBe(undefined)
  })
})
