import { DataProvider } from "@opencode-ai/session-ui/context"
import { SessionTurn } from "@opencode-ai/session-ui/session-turn"
import {
  PromptInputV2,
  type PromptInputV2PersistedState,
  type PromptInputV2Suggestion,
} from "@opencode-ai/session-ui/v2/prompt-input"
import { createPromptInputV2Controller } from "@opencode-ai/session-ui/v2/prompt-input/interaction"
import { insertPromptInputText } from "@opencode-ai/session-ui/v2/prompt-input/insert"
import { createPromptInputV2Store } from "@opencode-ai/session-ui/v2/prompt-input/store"
import { createAutoScroll } from "@opencode-ai/ui/hooks"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import "./common-menu.css"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { 右栏选中命令, 右栏斜杠命令, 右栏斜杠源, type 内建命令条, type 服务端命令条 } from "./command-palette"
import { CommonCards } from "./common-cards"
import { 拖入正文, 拖入路径 } from "./drop-reference"
import { 技能句子, 技能载荷型, 松手偏移, 拖入技能 } from "./skill-drop"
import { 切分溢出技能 } from "./skill-buttons"
import { VoiceButton } from "@/voice/voice-button"
import { VoicePreviewStrip } from "@/voice/voice-preview-strip"
import { VoiceProofreadStrip } from "@/voice/voice-proofread-strip"
import { createVoiceController } from "@/voice/controller"
import { voiceCaptureCoordinator, type VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import { createVoiceInsertQueue } from "./voice/insert-queue"
import { ensureCaretInEditor } from "./voice/caret"
import { createProofreadApi, type ProofreadApi } from "@/voice/proofread-api"
import { createProofreadRun, type ProofreadPhase } from "./voice/proofread-run"
import { 替换校对片段 } from "./voice/proofread-replace"
import { 浏览器语音依赖, type VoiceRuntimeDeps } from "@/voice/support"
import type { VoicePhase, VoiceState } from "@/voice/types"
import { projectCapabilities, type ProjectedCard } from "./projection"
import { 可列出的会话 } from "./session-actions"
import { SessionNav, type 可索引的一轮 } from "./session-nav"
import { 会话重命名输入 } from "./session-rename"
import { 最后回复文本 } from "./last-reply"
import { 发送到会话, 发送失败提示, 订阅会话输入, 订阅最近回复 } from "./send-to-session"
import { useLanguage } from "@/context/language"
import type { 案件动作定义 } from "@/project/case-actions"
import { showToast } from "@/utils/toast"
// 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4 / C-INJ-7）会话内记忆卡片、冲突卡、生效提示与表单。
import {
  APPLY_HINT_PREFERENCE_KEY,
  MemoryApplyHint,
  parseMemoryApplyHints,
  type MemoryApplyHintItem,
} from "@/personal-memory/memory-apply-hint"
import { refreshMemoryAlerts } from "@/personal-memory/memory-alert-entry-connected"
import { ALERT_COPY, CONFIRM_COPY, CONFLICT_COPY } from "@/personal-memory/memory-copy"
import { MemoryConfirmCard, type MemoryConfirmOutcome } from "@/personal-memory/memory-confirm-card"
import { MemoryConflictCard, type MemoryConflictOutcome } from "@/personal-memory/memory-conflict-card"
import { MemoryForm, type MemoryFormScopeOption, type MemoryFormValues } from "@/personal-memory/memory-form"
import type {
  ConfirmResult,
  ConflictChoice,
  MemoryApi,
  MemoryConflict,
  MemoryProposal,
} from "@/personal-memory/memory-api"
import type { PreferencesApi } from "@/ai-assets/preferences-api"

/** 【保留的定制 · 同步上游时不要丢】（027 T010）安全读运行时字段（SDK `Message` 未声明 `metadata` / `parentID`）。 */
function 读记忆消息字段(值: unknown, 键: string): unknown {
  if (typeof 值 !== "object" || 值 === null) return undefined
  return Reflect.get(值, 键)
}

/**
 * 右栏会话槽收到的**会话数据**（计划 §「② 右栏会话的真实接入面」）。
 *
 * 形状**从被调方推**（`LEARNINGS #004-07`：按被调方的签名打勾，不按调用方的直觉）：
 * `DataProvider` 的入参 `data` 就是 `@opencode-ai/session-ui` 会话原语全体的取数口，
 * 而它的类型 `Data` **没有导出** ⇒ 用 `Parameters<typeof DataProvider>[0]` 反取，
 * 不自己复写一份（复写就是同一件事的两处写法，`LEARNINGS #002-06`）。
 */
export type SessionPanelData = Parameters<typeof DataProvider>[0]["data"] & {
  /**
   * 服务端命令表（`DirectorySync.data.command` 的元素）——`/` 面板的**第一源**。
   *
   * ⚠️ 为什么**加**这一项：会话原语的 `Data` 类型**没有** `command`（那是目录同步层另加的一笔，
   * 见 `server-sync.tsx` 的 `setStore("command", commands)`），而本组件要读它。收窄到本文件
   * 真读的两项（`name` / `description`），不从 `@opencode-ai/client` import 全型——`CommandInfo`
   * 结构上满足这个形状 ⇒ 生产那边 `DirectorySync.data` 原样传进来即可（`LEARNINGS #004-07`）。
   */
  command: readonly 服务端命令条[]
}

export interface SessionPanelProps {
  /** 会话数据。生产由 `ai-session-slot.tsx` 从 `useServerSync()` 取、经 `dataFor` 注入，测试喂夹具。 */
  data: SessionPanelData
  /** 工作目录。`DataProvider` 要它（会话里的文件引用按它解析）。 */
  directory: string
  /** 当前会话 id。 */
  sessionID: string
  /**
   * 四层内容的**投影结果**（`ai-session/projection.ts` 的纯函数）。生产由 `ai-session-slot.tsx`
   * 传 `projectCapabilities(清单, 当前模块)`。
   *
   * **一份，不是三份**。四层同出一次投影：分开传 `commands` / `commonCards` / `skillGroups`
   * 就给「模块 A 的卡 ＋ 模块 B 的命令」这种不一致组合留了缝，而那种缝**不报错、不变红**
   * （`LEARNINGS #002-06`：同一个判断不要两处各写一份——这里是它的反面：一处算、一处用）。
   *
   * **必填**。可选就等于「忘了传也没人红」，而忘传的表现是「右栏空着」，与「这个模块还没有
   * skill」在界面上分不开（`LEARNINGS #005-11`：横切机制在新出口上没人验）。
   *
   * ⚠️ `/` 的**唤起走 `onInput`、不是 `onKeyDown`**（T007 实测：`machine.ts` 里 `/` 那一支只有
   * `input.changed`）——本组件把 `PromptInputV2` 原样挂上，这条约束由原生件承担，不在这里重写。
   */
  projection: ReturnType<typeof projectCapabilities>
  /**
   * 消息流里**要不要铺开思考过程**（下面转给 `SessionTurn` 的 `showReasoningSummaries`）。
   *
   * **必填**。理由同 `projection`：可选就等于「忘了传也没人红」，而忘传的后果正是本栏
   * 2026-10-11 用户报的那个缺陷——右栏把每轮思考全文按 markdown 铺满屏，往上翻找之前的
   * 结论要先趟过一大片内心戏（根因：`SessionTurn` 的入参缺省是 `true`，`session-turn.tsx:332`）。
   *
   * ⚠️ **本组件不自己读设置**（同 `斜杠内建命令` 那条的理）：本文件是全仓唯一一处能这么干的
   * 地方——测试里只裹 `DialogProvider` / `FileComponentProvider`，在这里 `useSettings()` 会让
   * 那整个测试文件的**每一处**挂载当场抛（`useSettings` ⇒ `SettingsProvider` ⇒ `usePlatform`，
   * 要一整套 provider 链）。**判断由调用方解好喂进来**：`ai-session-slot.tsx` 读
   * `settings.general.showReasoningSummaries()`，与主会话区（`message-timeline.tsx:1188`）同一个值。
   */
  showReasoningSummaries: boolean
  /**
   * `/` 面板里属于**上游内建命令**的那一半（`useCommand()` 的 `slash` 命令）。
   *
   * 另一半（服务端命令表）本组件自己就有——就在 `props.data.command` 里。
   *
   * **必填**。理由同 `projection`：可选就等于「忘了传也没人红」，而忘传的表现是
   * 「`/` 面板里一条内建都没有」——那正是本栏 2026-10-11 之前的缺陷形状（池子里只有
   * 本机 2 条开发工具 skill，而原生那条池子实测 118 条）。
   *
   * ⚠️ **`选项` 是 accessor 不是数组**：`useCommand().options` 是 memo（命令注册表随时可能变），
   * 传值就会把「命令表后到」那一刻的现场冻住。
   *
   * ⚠️ **不在本组件里 `useCommand()`**：测试里只裹 `DialogProvider` / `FileComponentProvider`
   * （见 `session-panel.test.tsx` 的 `原语环境`），在这里取 context 会让那一整个文件的**每一处**
   * 挂载当场抛（`LEARNINGS #005-27`：给组件新加挂载前提时，要找的是「谁把它挂起来」）。
   */
  斜杠内建命令: { 选项: () => readonly 内建命令条[]; 执行: (id: string) => void }
  /**
   * 底部那一颗模型选择器（用户裁定 2026-10-11：「管这场会话，且记住」，且**复用原生那颗**）。
   *
   * **收的是现成的元素**：本组件把它原样塞进原生 `PromptInputV2` 的 `modelControl` 口
   * （`session-ui/v2/components/prompt-input/index.tsx:43`）——原生件**优先**渲染这个口，
   * 没喂时才退回它自己那颗平铺的 `PromptInputV2ConfiguredSelect`（同文件 `:228-244`）。
   * 生产喂进来的是 `model-control.tsx` 的 `右栏模型控件`（原生 `ModelSelectorPopoverV2`：
   * 搜索 / 按 provider 分组 / 滚动 / 管理模型）。
   *
   * ⚠️ **为什么不是「传一个 `view.model` 让原生件自己画」**（那是 2026-10-11 之前的写法，
   * 也是用户报的那个缺陷）：`view.model` 那条路走的是**平铺的单选列表**——没有搜索框、没有
   * 滚动容器、没有「管理模型」。那颗富弹层要一整套 `ModelState`
   * （`dialog-select-model.tsx:280` 的 `input.model ?? useLocal().model`），而 `useLocal()`
   * 右栏原本挂不到（设计文档 §3.2 记的「实测否决」）⇒ 本轮改成**右栏自挂 `LocalProvider`**
   * （用户裁定「A. 右栏自挂 LocalProvider」，接线在 `ai-session-slot.tsx`）。
   *
   * **必填**。理由同 `projection`：可选就等于「忘了传也没人红」，而忘传的表现是「底栏空着」。
   *
   * ⚠️ 本组件**不解**「该显示哪个模型」——那是上游 `local.model.current()` 的判断，由调用方
   * 解好、喂进来（`#002-06`：同一个判断不要两处各写一份）。本组件只把它转给原生件。
   */
  模型控件: JSX.Element
  /**
   * 提交一句话。**真正发出去的是调用方**（T010 的 `submit-prompt.ts` 交给会话执行链）；
   * 本组件只负责交出去、并按回话决定**要不要清空输入框**。
   *
   * ⚠️ 回话（`Promise<boolean>`）不是装饰：`false` ＝「没发出去」⇒ 正文**留**在输入框里。
   * 不接（`undefined`）＝ 一个字都不动——**清空的含义是「已经交出去了」**，没交出去就不能清
   * （见 `onSubmit` 里那三条用例钉的三个分支）。
   */
  onSubmitPrompt?: (text: string) => Promise<boolean> | void
  /**
   * 切到另一场会话。**本组件不自己改 `sessionID`**——它是受控的，生产里由
   * `ai-session-slot.tsx` 改（它改的是**路由**，右栏的会话 id 只有一个产地、
   * 就是 URL；同 `skill-drawer.tsx` 的 `open` / `onClose` 那对受控接缝）。
   */
  onSelectSession?: (sessionID: string) => void
  /** 新建一场会话。真正调 SDK `session.create` 的是生产侧，不是这里。 */
  onNewSession?: () => void
  /**
   * 删除**当前**那场会话（T015 / US4 场景 2）。生产由 `ai-session-slot.tsx` 接上
   * （调 `session-actions.ts` 的 `删会话`，成功后再按 `删除后去哪` 跳走）。
   *
   * ⚠️ **失败归调用方**（与 `onSelectSession` / `onNewSession` 同一个 `void` 签名）：本组件不接
   * 回话，也就不可能在「删没删掉」这件事上撒谎。生产那边 `.catch` 里弹 toast——与它接
   * `onSubmitPrompt` 同款，只是那边需要回话（决定要不要清空输入框），这边不需要。
   *
   * ⚠️ **不可逆动作**（上游：删会话会连带消息与历史一起永久删掉），而执行层的
   * `permission.bash` 闸门筛的是 shell 命令 pattern，**管不到**这条 HTTP 出口 ⇒ 要拦只能在前端拦。
   * 形态由 2026-10-07 用户裁定：**就地二次确认**（见 `确认中`）。
   */
  onDeleteSession?: (sessionID: string) => void
  /**
   * 导出**当前**那场会话（T016 / FR-010）。生产由 `ai-session-slot.tsx` 接上：调
   * `session-actions.ts` 的 `导出会话`，回来了再把文件名与内容交给上游 `downloadSessionExport` 落盘。
   *
   * ⚠️ **失败归调用方**（与另外三颗钮同一个 `void` 签名）：本组件不接回话，也就不可能在
   * 「导没导出去」这件事上撒谎。生产那边 `.catch(报错)`——全右栏只有那一处报错
   * （`LEARNINGS #002-06`）。
   *
   * ⚠️ **不配在途守卫**（与删除**不同**）：导出是可重复的**读**动作，连点两下最多下载两个文件；
   * `在途守卫` 守的是「不可重入的**写**」（`session-actions.ts` 里点名是新建 / 删除两根线）。
   */
  onExportSession?: (sessionID: string) => void
  /**
   * 重命名**当前**那一场（2026-10-09 用户下达：`＋ 新会话` 右侧、`导出` 左侧）。
   *
   * ⚠️ **与左栏右键菜单里的「重命名」是同一件事**（用户原话：「与 1 中的功能一致，直接复用，
   * 不要重复造轮子」）：交互都由 `session-rename.tsx` 的 `会话重命名输入` 承担，请求都由
   * `session-actions.ts` 的 `重命名会话` 发。本组件这一处没有一行 trim / 比较 / 请求的判据
   * ——那些全仓各只有一份（`LEARNINGS #002-06`）。生产由 `ai-session-slot.tsx` 接上。
   *
   * ⚠️ **失败归调用方**（与另外四颗钮同一个 `void` 签名）：本组件不接回话，也就不可能在
   * 「改没改成」这件事上撒谎。生产那边 `.catch(报错)`。
   */
  onRenameSession?: (sessionID: string, title: string) => void
  /**
   * 坐在**消息流与工具栏之间**的那一块（今天只有一样东西：待答的权限 / 提问闸门）。
   *
   * **为什么是注入而不是本组件自己渲染**：闸门那两件要 `usePermission()`（问「这条请求是不是
   * 已经被自动放行规则吃掉了」）与目录作用域的 `api.permission.reply`，两者都长在
   * `ai-session-slot.tsx` 才够得着的 context 上（`PermissionProvider` 在 `app.tsx` 里、
   * 在所有栏之上）。本组件是**受控**的：它只决定「坐在哪」，不决定「由谁答」
   * ——同 `onSelectSession` 那条（右栏的会话 id 只有一个产地，就是 URL）。
   *
   * ⚠️ **位置是有讲究的**：`session-turns` 与 `session-tools` 之间，即「消息流之下、输入框之上」
   * ——与中栏那页上游会话页里 dock 的位置一致（`session-composer-region.tsx` 把它排在
   * `promptInput` 之上），也是「闸门挡着你，先答再输入」这个意思该有的次序。
   */
  dock?: JSX.Element
  /**
   * 右栏会话行下方的提醒入口（计划 7）。**注入而不 import**：本文件被组件测试裸挂
   * （无 `CenterTabsProvider`），自己去读 context 会当场抛；「开中栏 tab」那一半只有
   * `CenterTabsProvider` 之内才够得着（`case-alert-entry-connected.tsx`）。
   *
   * 省略 = 不渲染（既有用例因此不受影响）。
   */
  提醒入口?: JSX.Element
  /**
   * 案件快捷动作（收口 / 归档 / 刷新索引）。**由调用方判定是否案件项目**——本组件只画、
   * 只把话术**填进输入框**（`setText`，与指令卡 `onPick` 同义：只预填、不发送）。
   *
   * ⚠️ 位置：坐在 `session-tools` 那一行（输入框正上方）。2026-12-30 起「▸ 更多 skill」
   * 按钮与抽屉不再渲染；这里只在案件项目给快捷动作，普通项目留空。
   *
   * ⚠️ 每个钮套 `TooltipV2`（悬停一句说明）：用户实报初次使用看不懂这三个词。说明的
   * 唯一出处是 `case-actions.ts` 的 `说明`，这里不另写字面量（`#002-06`）。
   */
  快捷动作?: readonly 案件动作定义[]
  /**
   * 021：固定组里的技能（当前只有「专案内勤」）。
   *
   * 2026-12-30 起不再横排，统一收进右端「更多」弹出列表；固定组始终排在其余技能之前。
   * 省略 / 空数组 = 没有技能（技能没启用或服务端还没读到）。
   */
  固定技能?: readonly 技能快捷项[]
  /**
   * 021：其余已启用技能，**由调用方按使用频次排好序**（`切分快捷技能` 是唯一排序处）。
   * 2026-12-30 起与固定组一起先横排在「更多」左侧，放不下的收进「更多」弹出列表。
   */
  其他技能?: readonly 技能快捷项[]
  /** 测试/集成接缝：技能横排可用宽度（px）；省略时由 ResizeObserver 量容器宽。 */
  技能栏可用宽?: number
  /** 021：点一次技能钮 / 成功拖入一张技能卡后调用（使用计数）。省略 = 不计数。 */
  on技能使用?: (name: string) => void
  /**
   * 025 T007：这台浏览器＋这个身份能不能用语音输入（`identity.features.voice` ＋ 三能力探测）。
   *
   * **只接线、不判定**：判断由 `ai-session-slot.tsx` 解好喂进来（本组件在测试里裸挂，
   * 自己读 `useAuthSession()` 会多一条挂载前提——`LEARNINGS #005-27`）。
   * 省略 / `false` ⇒ 工具栏与现在逐字相同，不出现麦克风钮。
   */
  语音可用?: boolean
  /**
   * 025 T007：把「切换语音」的稳定入口交给调用方（`ai-session-slot.tsx` 用它接 `voice.toggle`）。
   *
   * 交上来的是 `() => 语音切换()`，不是当时的函数值——T008 创建 controller 后替换本地那个
   * 可变函数即可，调用方不必重新登记命令（`LEARNINGS #005-48`：别把整份状态冻进闭包）。
   */
  onVoiceToggleReady?: (toggle: () => void) => void
  /**
   * 025 T008：三件浏览器能力的**注入点**（`getUserMedia` / `createWebSocket` / `createAudioContext`）。
   *
   * 省略 ⇒ `浏览器语音依赖()`（真实浏览器）。组件测试喂假件，把状态机（T004 的真 controller）
   * 驱动到 recording / finalizing——**组件里不直接读 `navigator` / `WebSocket` / `AudioContext`**，
   * 否则测试无法替换，真实路径也就没有观测面（`LEARNINGS #005-18`：假绿四问之一）。
   */
  语音依赖?: VoiceRuntimeDeps
  /**
   * 025 扩展（2026-12-13）：校对用**右栏当前选定的模型**（`ai-session-slot.tsx` 的
   * `现在认的模型` 原样喂进来）。
   *
   * **只接线、不判定**：省略 / 认不出（`undefined`）⇒ 本轮收尾不发起校对（一次模型都不调），
   * 原文照旧。与 `语音可用` 同一条口径——本组件在测试里裸挂，不自己去读模型上下文。
   */
  当前模型?: () => { readonly providerID: string; readonly modelID: string } | undefined
  /**
   * 025 扩展：校对请求的注入点。省略 ⇒ 真实 `fetch`（`createProofreadApi()`）；
   * 组件测试注入假件，把 `checking` 停在屏幕上再手动落定结果。
   */
  校对接口?: ProofreadApi
  /**
   * 030 T015（FR-017 / FR-018）：单路语音采集协调器（与文档编辑语音共享）。
   *
   * 省略 ⇒ 页面级单例 `voiceCaptureCoordinator`；每个右栏实例持有唯一 owner（`prompt#<n>`），
   * 避免 dev 双挂载/多实例互相误释放（FR-017 复审修复）。
   * 组件测试注入独立实例，避免用例间共享单例串扰。
   */
  语音采集协调器?: VoiceCaptureCoordinator
  /**
   * 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4）个人记忆接口注入缝。
   *
   * 省略 = 不发清单请求（既有裸挂用例零网络），消息 UI 元数据里的生效提示仍照常渲染；
   * 生产由 `ai-session-slot.tsx` 注入。读取失败一律显式显示「读取失败」，不阻塞会话。
   */
  记忆接口?: MemoryApi
  /** 【保留的定制 · 同步上游时不要丢】（027 T010 / C-INJ-7）生效提示「查看」跳「我的记忆」条目。 */
  onOpenMemoryEntry?: (entryId: string) => void
  /** 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4）「改一改」表单的作用域可选项。 */
  记忆作用域选项?: readonly MemoryFormScopeOption[]
  /** 【保留的定制 · 同步上游时不要丢】（027 T010 / FR-041）「不再提示」写偏好的客户端注入缝。 */
  记忆偏好接口?: Pick<PreferencesApi, "read" | "write">
}

/** 021：右栏技能更多菜单的一条（名字必填；简要说明缺省时显示占位）。 */
export interface 技能快捷项 {
  readonly name: string
  readonly description?: string
}

/** 无 CSS 引擎环境（happy-dom）用对称估算：CJK 12px、其余 7px + 左右 6px 内边距。 */
function 估算技能按钮宽(名: string): number {
  let 宽 = 0
  for (const 字符 of 名) 宽 += /[\u2e80-\u9fff]/.test(字符) ? 12 : 7
  return 宽 + 12
}

/** 每实例唯一的右栏采集 owner 序号（FR-017：同页多实例不能共用固定 owner）。 */
let 右栏语音实例序号 = 0
const 取右栏语音owner = () => `prompt#${++右栏语音实例序号}`

/**
 * 右栏「最小可用会话」（T008 / FR-010 / DESIGN §4.7.5）。
 *
 * 消息流用 `SessionTurn` 逐条渲染——**不是** `MessageTimeline`：后者有 20 个 props 且内部
 * 直接用页面级 context（`useSessionKey()` / `useSync()` / `useSDK()`），搬进右栏等于把会话页
 * 整个搬过来（T001 出参已实测）。在仓的唯一先例是 `enterprise/routes/share/[shareID].tsx`。
 *
 * ⚠️ **`DataProvider` 由本组件自己挂**（计划 §② 的裁定 U1(c)）。理由是一条**实测**而非推断：
 * 路由那份 `DataProvider` 挂在 `pages/directory-layout.tsx` 里、渲染进**中栏**，而本组件落在
 * `ThreePane` 的 `right` 槽——与它**平级**，不在其子树内 ⇒ 不自己挂，`SessionTurn` 当场抛
 * `Data context must be used within a context provider`。这条对照写在 `session-panel.test.tsx` 里。
 */
export function SessionPanel(props: SessionPanelProps): JSX.Element {
  /** 会话列表是否展开。**局部的开合状态**——它不跨栏、不跨路由，所以不上升成 prop。 */
  const [展开, set展开] = createSignal(false)
  /**
   * 语音这一根线的本地槽（025 T008 起接真状态机）。
   *
   * - `语音切换` 先用空函数占位，controller 建好后替换成本地转调；`onVoiceToggleReady` 交给
   *   调用方的是 `() => 语音切换()`——**转调，不是当时的值**，所以替换对已登记的 `voice.toggle`
   *   立即生效（`LEARNINGS #005-48`）。
   * - 编辑器由原生件的新接缝 `onEditor` 交回（T009）：它只喂给插入队列；本任务**不自动提交**。
   */
  let 语音切换 = () => {}
  onMount(() => {
    // 无条件交：按钮出现与否由 `语音可用` 决定，而可用性可能在挂载之后才到
    // （身份 / 能力探测都不在挂载这一刻定稿）；命令那端自己按可用性出空表。
    props.onVoiceToggleReady?.(() => 语音切换())
  })

  const language = useLanguage()

  /**
   * final 的插入队列（T009）。纯逻辑在 `voice/insert-queue.ts`，这里只注入两件真依赖：
   * T001 的插入 helper（**唯一**的插入配方出处，`LEARNINGS #002-06`）与翻译后的 toast。
   * 空 final 已由 controller 过滤，队列仍容错一次（契约要求）。
   */
  const 插入队列 = createVoiceInsertQueue({
    // 2026-12-13 实测：没先点输入框就点麦克风时，选区锚点在 BODY，插入两条路径都会失败。
    // 插入前兜底把光标放进编辑器（有光标则原样保留）；配方见 `voice/caret.ts`。
    insert: (element, text, inputType) => {
      ensureCaretInEditor(element)
      return insertPromptInputText(element, text, inputType)
    },
    toast: (key) => showToast(language.t(key as Parameters<typeof language.t>[0])),
  })

  /**
   * 输入法组合态监听（T009 / FR-067）：挂在 `onEditor` 交回的那个元素上。
   * 组合期间队列只暂存、不动 DOM；`compositionend` 才逐段插入。
   *
   * ⚠️ 谁挂谁摘：卸载走 `onCleanup`（`LEARNINGS #005-03`）；重复交回元素时先摘旧的，
   * 免得同一段被两个监听各触发一次 flush。
   */
  let 解绑组合监听: (() => void) | undefined
  function 监听组合态(element: HTMLElement) {
    解绑组合监听?.()
    const 组合开始 = () => 插入队列.setComposing(true)
    const 组合结束 = () => 插入队列.setComposing(false)
    element.addEventListener("compositionstart", 组合开始)
    element.addEventListener("compositionend", 组合结束)
    解绑组合监听 = () => {
      element.removeEventListener("compositionstart", 组合开始)
      element.removeEventListener("compositionend", 组合结束)
    }
  }

  /** 本地镜像的三个槽：阶段（含错误 key）、两段预览文本、录音计时。 */
  const [语音状态, set语音状态] = createSignal<VoiceState>({ phase: "idle" })
  const [语音预览, set语音预览] = createSignal({ stable: "", volatile: "" })
  const [语音计时, set语音计时] = createSignal(0)

  /** 030 T015 / 复审修复：右栏每个实例唯一的采集 owner（dev 双挂载时不得共用 `"prompt"`）。 */
  const 语音采集者 = 取右栏语音owner()
  const 协调器 = () => props.语音采集协调器 ?? voiceCaptureCoordinator
  const 语音被占用 = () => 协调器().isBlocked(语音采集者)

  /**
   * 025 扩展（2026-12-13）：定稿后的 LLM 校对。
   *
   * 触发只有一条：一轮语音从 `finalizing` **自然收尾**到 `idle`（服务端 `session.closed`
   * 经 100ms 轮询到达）。用户取消 / 切会话 / 提交 / 卸载都不算——它们走 `语音取消()` 的
   * `跳过校对` 那条口，虽然也会立刻落回 idle，但不是「说完了」。
   *
   * 原文 = 本轮 final 按到达顺序拼接；编辑器来自 `onEditor`。五道前置（没编辑器 / 还在插
   * 入队列 / 没有原文 / 认不出模型 / 原文不唯一）不调模型，代次作废在 `voice/proofread-run.ts`。
   * `checking` 一直留到结果落地；终态只停 2 秒，然后把 40px 槽位还给工具条。
   */
  let 编辑器: HTMLElement | undefined
  let 本轮定稿: string[] = []
  let 上一阶段: VoicePhase = "idle"
  const [校对相位, set校对相位] = createSignal<ProofreadPhase | undefined>(undefined)
  let 校对清除: ReturnType<typeof setTimeout> | undefined
  function 设校对相位(相位: ProofreadPhase | undefined) {
    if (校对清除 !== undefined) {
      clearTimeout(校对清除)
      校对清除 = undefined
    }
    set校对相位(相位)
    if (相位 !== undefined && 相位 !== "checking") {
      校对清除 = setTimeout(() => {
        set校对相位(undefined)
        校对清除 = undefined
      }, 2000)
    }
  }
  const 校对 = createProofreadRun({
    editor: () => 编辑器,
    raw: () => 本轮定稿.join(""),
    pending: () => 插入队列.pending(),
    model: () => props.当前模型?.(),
    api: props.校对接口 ?? createProofreadApi(),
    // 与语音 final 走同一条插入配方（`#002-06`：替换不另造第二条写 DOM 的路）。
    replace: (输入) => 替换校对片段({ ...输入, insert: insertPromptInputText }),
    setPhase: 设校对相位,
  })

  /**
   * 状态 / 计时的拉取式同步。
   *
   * ⚠️ **为什么需要轮询**：T004 的 controller 公开面只有 `toggle` / `cancel` / `state` /
   * `elapsedMs` / `droppedFrames`，**没有订阅口**；而 `finalizing` →（服务端 `session.closed`）
   * → `idle` 这条收尾**没有任何回调**会落到组件。只靠 onPreview / onError 的回调同步，
   * 预览带会永远停在「正在完成…」。100ms 只在**有语音会话在途**时挂着，结束即停
   * （`onCleanup` 再兜一次，`LEARNINGS #005-03`：谁建的定时器谁收）。
   */
  let 语音轮询: ReturnType<typeof setInterval> | undefined
  function 停止语音轮询() {
    if (语音轮询 === undefined) return
    clearInterval(语音轮询)
    语音轮询 = undefined
  }
  function 开始语音轮询() {
    if (语音轮询 !== undefined) return
    语音轮询 = setInterval(() => 同步语音状态(), 100)
  }
  function 同步语音状态(跳过校对 = false) {
    const 之前 = 上一阶段
    const 态 = 语音控制器.state()
    set语音状态(态)
    set语音计时(语音控制器.elapsedMs())
    上一阶段 = 态.phase
    if (态.phase === "idle" || 态.phase === "error") {
      // 030 T015：自然收尾 / 失败落点释放单路采集权；非持有者时 release 无操作。
      协调器().release(语音采集者)
      停止语音轮询()
    }
    // 025 扩展：只有**自然收尾**（finalizing → idle）才校对；取消 / 切会话 / 提交 / 卸载
    // 会带着 `跳过校对` 调进来（它们同样立刻落回 idle，但不是「说完了」）。
    if (!跳过校对 && 之前 === "finalizing" && 态.phase === "idle") void 校对.start()
  }

  /**
   * controller 由**本组件**创建（派发者裁定）：生产走 `浏览器语音依赖()`，测试经 `语音依赖`
   * 注入假件。两个回调都只做「搬进本地 signal」，不在这里加业务判断。
   */
  const 语音控制器 = createVoiceController({
    ...(props.语音依赖 ?? 浏览器语音依赖()),
    // final 落到 `onEditor` 捕获的编辑器：进队列，不在回调里直接动 DOM（组合态要暂缓）。
    // 同一段文本同时记进本轮定稿（校对原文的唯一出处，避免事后从 DOM 反推）。
    onFinal: (text) => {
      本轮定稿.push(text)
      插入队列.enqueue(text)
    },
    onPreview: (stable, volatile) => {
      set语音预览({ stable, volatile })
      同步语音状态()
    },
    onError: (key) => {
      // `key` 是 `voice.error.*`（T002 冻结）；`t` 的入参是字典键的联合类型，这里按仓里既有写法收窄。
      showToast(language.t(key as Parameters<typeof language.t>[0]))
      同步语音状态()
    },
  })

  语音切换 = () => {
    const 之前 = 语音控制器.state().phase
    // 030 T015 / 契约 §7：只有「之前阶段为 idle」才是真正开始新一轮录音 ⇒ 先查占用并抢占采集权。
    // 被其他入口占用或抢占失败（竞态）一律直接返回：不 toggle、不申请麦克风。
    // error 仍按 025 语义只 dismiss（不 acquire）；recording/finalizing/握手阶段沿用既有 toggle。
    if (之前 === "idle") {
      if (协调器().isBlocked(语音采集者)) return
      if (!协调器().tryAcquire(语音采集者)) return
    }
    语音控制器.toggle()
    // 从 idle / error 起一轮新录音 ⇒ 清掉上一轮残句，免得预览带先闪一下旧文本
    // （`finalizing` / `recording` 上的 toggle 是「收尾」，不能清）。
    // 上一轮的校对相位与定稿也当场作废：旧一轮的字不该再被改。
    if (之前 === "idle" || 之前 === "error") {
      set语音预览({ stable: "", volatile: "" })
      本轮定稿 = []
      校对.cancel()
    }
    同步语音状态()
    const 阶段 = 语音控制器.state().phase
    if (阶段 !== "idle" && 阶段 !== "error") 开始语音轮询()
  }

  /** 四条取消接缝的**唯一出口**（预览带、提交、切会话、卸载都走它；`#002-06`）。 */
  function 语音取消() {
    语音控制器.cancel()
    // 030 T015：取消释放采集权（非持有者无操作，不误放别人的锁）。
    协调器().release(语音采集者)
    // `跳过校对`：取消也会立刻落回 idle，但那不是「说完了」，不许触发校对。
    同步语音状态(true)
    set语音预览({ stable: "", volatile: "" })
    校对.cancel()
    本轮定稿 = []
  }

  // 切换会话 ⇒ 旧会话的录音必须就地取消（本组件不重挂，controller 会跨会话活着）。
  // 组合态里暂存的 final 同理属于旧会话：不清掉的话，`compositionend` 会把它插进新会话。
  createEffect(
    on(
      () => props.sessionID,
      () => {
        语音取消()
        插入队列.clear()
      },
      { defer: true },
    ),
  )

  // 卸载 ⇒ 停麦克风 / 关 WS / 停轮询 / 撤校对相位 / 释放采集权（`LEARNINGS #005-03`：mount 侧建的资源必须收）。
  onCleanup(() => {
    语音控制器.cancel()
    协调器().release(语音采集者)
    停止语音轮询()
    解绑组合监听?.()
    校对.cancel()
    if (校对清除 !== undefined) {
      clearTimeout(校对清除)
      校对清除 = undefined
    }
    编辑器 = undefined
  })

  /** 预览带只在 recording / finalizing 占槽；其余阶段（含 requesting_permission / connecting）仍是工具条。 */
  const 录音阶段 = (): "recording" | "finalizing" | undefined => {
    const 阶段 = 语音状态().phase
    return 阶段 === "recording" || 阶段 === "finalizing" ? 阶段 : undefined
  }

  /**
   * 「待删的是**哪一场**」——存 id，不存 `boolean`（T015）。
   *
   * 用户点过「删除」（钮已变成「确认删除？」）之后，完全可能去点列表里**另一场**会话。
   * 若确认态是一个 `boolean`，钮上那句「确认删除？」**还亮着**，而下一次点击删掉的是**新那场**
   * ——用户从没想过要删的那场，且不可逆。判据写成 `待删() === props.sessionID`，「钮上的文案」
   * 与「它真会删的那一场」就**按构造**一致（`LEARNINGS #004-02`：两个投影要靠会红的相等断言
   * 同步，别靠注释约定）。用例见 `session-panel.test.tsx` 的 ④。
   *
   * ⚠️ **一条已知的残留（不修，只记）**：`待删` 是**粘**的——点过「删除」之后切到别场、再切回来，
   * 钮上那句「确认删除？」**还在**（那确实是「这场会话有一条待确认」），于是一下点击就删了。
   * 不修的理由：要消掉它得再加一条过期/复位规则，而钮上的字**始终如实**写着它要干什么，
   * 用户不必猜。⚠️ 这条**没有断言守着**（用例 ④ 钉的是「切走之后归位」，不是「切回来」）。
   */
  const [待删, set待删] = createSignal<string | undefined>(undefined)
  /** 此刻这个钮是「问」还是「做」:问的是**当前**这场会话。 */
  const 确认中 = () => 待删() === props.sessionID

  /**
   * 「正在改名的是哪一场」——与 `待删` **同一个形状、同一个理由**：存 id 不存 `boolean`。
   *
   * 一个 `boolean` 在这里的坏法比删除那处温和（改名可逆），但同型：路由切到别场时输入框
   * **还开着**，而它挂在别场的名字上——用户按下的那一下 Enter 改的是**另一场**。
   * 判据写成 `改名中() === props.sessionID`，「输入框画在哪一场」与「它真会改哪一场」就
   * **按构造**一致（`LEARNINGS #004-02`）。
   */
  const [改名中, set改名中] = createSignal<string | undefined>(undefined)
  /** 这一刻名字那一格是「展示」还是「就地编辑」。 */
  const 在改名 = () => 改名中() === props.sessionID

  /**
   * 用户从**索引轨**（右缘那列短横）上点过的那一轮（2026-10-14，用户点名照 DeepSeek 的做法做
   * 「在大段会话里快速翻回自己问过的那句话」）。
   *
   * 存 **id 不存对象**：轮次数组每次同步都可能重造，存对象要靠引用相等，而引用相等一旦失效
   * **不报错、不变红**——症状是「点过的那枚短横在下一帧又变回最后一条」。与 `待删` / `改名中`
   * 同一个形状、同一个理由。
   *
   * ⚠️ 它只记「用户点过谁」，**不跟滚动位置**：把当前轮绑在滚动位置上，用户手动往上翻两屏，
   * 轨上的强调色就会乱跳——而这条信息（「我点的是这一条」）只在点击那一刻确定。
   */
  const [点过的那一轮, set点过的那一轮] = createSignal<string | undefined>(undefined)

  /** 当前那条会话。找不到（如 data 还没同步到）时退回显示 id，别渲染成空白。 */
  const 当前会话 = () => props.data.session.find((会话) => 会话.id === props.sessionID)

  /**
   * 要渲染成「一轮」的消息。
   *
   * ⚠️ **这不是过滤噪音，是 `SessionTurn` 的入参契约**：它只接受 **user** 消息的 id
   * （`session-turn.tsx` 的 `messageIndex` / `message` 两处都写着 `msg.role !== "user"` ⇒ 返回
   * `-1` / `undefined`），而它的根 `<div data-component="session-turn">` 是**无条件渲染**的
   * ⇒ 喂一条 assistant 消息进去，屏幕上是**一个空壳**（无 `session-turn-message-container`）。
   * 一场 4 轮对话的 `message[]` 是 8 条（4 user ＋ 4 assistant）⇒ 在此之前右栏是 8 格、4 格是空的。
   *
   * 判据与仓里既有两处**逐字相同**：`enterprise/routes/share/[shareID].tsx`、
   * `session-ui/.../timeline-playground.stories.tsx` 都是「先筛 user、再交给 `SessionTurn`」。
   * （`pages/session/timeline/model.ts` 的 `selectUserMessages` 是同一条判据的另一处写法；这里
   * **不 import 它**——那是一页页面级的模块，右栏引它等于把会话页那条取数链拽进右栏的依赖图，
   * 而这条判据只有一行。`LEARNINGS #002-06` 说的是「同一个判断别两处各写一份**同一个对象的
   * 状态**」，不是「一行谓词也得共享」。）
   *
   * ⚠️ 与「同一场会话里消息增长」无关的那份注意：本 memo 只依赖 `props.data` 与 `props.sessionID`，
   * 两者引用都稳（`data` 按目录缓存）⇒ 它不是每一帧都重算。
   */
  const 轮次 = createMemo(() => (props.data.message[props.sessionID] ?? []).filter((消息) => 消息.role === "user"))

  /**
   * 此刻算「当前」的那一轮：**用户点过的那一轮**；没点过（或那个 id 已经不在这一场里了）就退回
   * **最后一条**。
   *
   * 那条 `?? 轮次().at(-1)` 的兜底就是用户原话里「最下面的（那枚）表示是最近的一次」——会话刚落
   * 进来、用户还没点过任何一条时，「最近的一轮」就是当前。它也是「切了会话 / 发了新消息」之后
   * 自动回到最新那条的机制（那两处只要把 `点过的那一轮` 清掉即可，见下面两处调用点）。
   */
  const 当前轮 = createMemo(() => 轮次().find((消息) => 消息.id === 点过的那一轮()) ?? 轮次().at(-1))

  // ── 自动跟随底部（缺陷修复 · 2026-10-08）────────────────────────────────────
  //
  // 现场：**发完问题之后，AI 的回答不在视野里**，要用鼠标往上滚才看得见。根因是这个滚动容器
  // 当年就没接过任何自动滚动——`[data-slot="session-turns"]` 是个裸 `overflow-y-auto`，
  // 全仓在它上面没有一条 `scrollTop` / `scrollIntoView`（上游会话页则一直有）。
  //
  // 修法是**复用上游那件现成的东西**，不自己写第二份：`@opencode-ai/ui/hooks` 的
  // `createAutoScroll`（`packages/ui/src/hooks/create-auto-scroll.tsx`，全仓唯一一处），
  // 参数与上游会话页**逐字同源**（`pages/session.tsx:1499`）。
  //
  // ⚠️ `working: () => true` 是**照抄上游**的，不是偷懒：上游那边这个位置本来是「AI 正在答」，
  // 它传的却是**常量真**——因为 `userScrolled` 那条粘性标志已经管住了「用户滚上去就别再拽他」
  // 这一半，剩下的「内容长高就跟随」不需要业务信号。自己另立一个「在不在生成中」的判据
  // 就是把同一件事在第二处再写一份，且那一份**不会随上游一起改**（`LEARNINGS #002-06` / `#003-05`）。
  //
  // ⚠️ `overflowAnchor: "none"` 同样照抄：浏览器自己的 scroll anchoring 会和这套跟随打架。
  const 自动跟随 = createAutoScroll({ working: () => true, overflowAnchor: "none" })

  /**
   * 换会话 ⇒ 恢复跟随。**本文件有两个恢复点**（另一个是「提交」，见下面 `onSubmit` 里那句
   * `自动跟随.resume()`）——两处都得在：切换会话是换了一批内容，提交是用户点名要看新的。
   *
   * ⚠️ **这一步不能省**，而它之所以容易漏，是因为「切会话会重建组件」是个**看着很对、其实不对**
   * 的推断：本面板外面是 `ai-session-slot.tsx` 的 `<Show when={提交态()}>`，**非 keyed** ⇒ 换会话时
   * 那个 `<Show>` 一直为真，`SessionPanel` **不重挂**，滚动容器元素被跨会话复用
   * （`LEARNINGS #004-13`：能一次解释掉全部现象的说法才是根因——这里是它的反面，一个解释不掉的推断）。
   *
   * 不恢复的后果：在 A 会话往上滚过（`userScrolled` 变真）之后切到 B，B 从第一屏起就**不跟随**，
   * 且界面上没有任何东西说明为什么。上游同一位置也是这么做的（`pages/session.tsx:1501-1509`）。
   *
   * `defer: true` ＝ 首次挂载不跑：挂载那一刻 `scrollRef` 还没接上（`createAutoScroll` 内部
   * `if (!el) return`），跟随由内容包裹层的 `ResizeObserver` 首次触发兜住，这里只管**切换**。
   */
  createEffect(
    on(
      () => props.sessionID,
      () => {
        自动跟随.resume()
        // 「点过的那一轮」是**这一场里**的一次选择 ⇒ 换会话时要清掉（不清也不会错太多：那个 id
        // 在新一场里查不到，`当前轮` 会自己退回最后一条——但那是**靠 id 恰好不撞**兜住的，
        // 而「切回来还能回到上次点的那条」并不是本功能要的东西）。
        set点过的那一轮(undefined)
      },
      { defer: true },
    ),
  )

  // ── 索引轨 / 快速跳转（2026-10-14，用户点名照 DeepSeek 的做法做）────────────────────
  //
  // 轨本身在 `./session-nav.tsx`（一份自建件，理由见那个文件头）。本组件负责的是**接线**：
  // 喂数据、量它离右缘多远、以及点下去之后把视野挪过去。

  /**
   * 这一栏的**滚动条宽度**（px）。喂给 `SessionNav` 的 `右偏移`，让那列短横落在滚动条**内侧**
   * 的那条留白里。
   *
   * ⚠️ **必须量，不能拍一个数**：这个偏移的用途就是「别压在滚动条上」，而滚动条多宽是浏览器 /
   * 系统的属性（实测本机 Chrome/win32 **15px**，换个缩放或换了 overlay 式滚动条就是 0）。
   * 拍了数的坏法是「短横叠在滚动条上」——不报错、不变红，只能量（`LEARNINGS #006-23` 那一族）。
   *
   * ⚠️ **`offsetWidth - clientWidth` 就是滚动条**：`clientWidth` 扣掉了滚动条与边框，本元素没有
   * 边框 ⇒ 这个差正好是滚动条的宽。而**横向**滚动条不会混进来：滚动盒的 `overflow-y-auto` 在
   * `overflow-x: visible` 时会被算成 `auto`（两轴不能一 auto 一 visible），但内容都是块级定宽，
   * 横向永远不出溢出条。
   */
  /**
   * 会话滚动盒**自己的元素**。
   *
   * ⚠️ **必须自己留一份，不能去 `自动跟随.scrollRef` 上拿**：那个名字是 `createAutoScroll` 的
   * **回调 ref 函数**（`packages/ui/src/hooks/create-auto-scroll.tsx:224`：
   * `scrollRef: (el) => setStore("scrollRef", el)`），不是元素——元素被存在那个 hook 自己的
   * `createStore` 里、**没有对外暴露**。读它去量尺寸，`offsetWidth` / `clientWidth` 都是
   * `undefined`（⇒ 差是 `NaN`），读它去找锚点则是 `盒.querySelector is not a function`。
   * 仓里已有一处**同样的手法**可抄：`pages/session.tsx:1570` 的 `setScrollRef` 也是「自己留一份
   * （`scroller = el`）＋ 把元素喂给 `autoScroll.scrollRef(el)`」，两件事各归各。
   *
   * ⚠️ 而 `NaN` 那个错法**不报错**：`right: "NaNpx"` 是条非法 CSS，样式表**静默丢掉**它、属性
   * 保持原值 ⇒ 界面上就是那列短横**永远停在初始偏移上**（实得：本用例读出 `"2px"`，
   * 而装了 15px 假滚动条之后仍读 `"2px"`）。同族 `LEARNINGS #006-23`。
   */
  const [滚动盒, set滚动盒] = createSignal<HTMLDivElement | undefined>()

  const [滚动条宽, set滚动条宽] = createSignal(0)

  createEffect(() => {
    // 读一下轮次：内容变长了就重量一次。真浏览器里滚动条**出现**那一刻会改 `clientWidth`、
    // 从而惊动下面的 `ResizeObserver`；但那条路在无布局环境里走不到（`LEARNINGS #006-19`：
    // happy-dom 的 `ResizeObserver` 回调不触发）⇒ 这一句是**另一条同等正当的触发**。
    void 轮次()
    const 盒 = 滚动盒()
    if (!盒) return
    const 量 = () => set滚动条宽(盒.offsetWidth - 盒.clientWidth)
    量()
    // ⚠️ 滚动条是**出现 / 消失**式的：内容长到装不下时它才占掉那 15px。而内容长高的时刻**不只有
    // 「多了一轮」**——流式回答的过程中它一直在长（那一刻轮次没变）⇒ 只靠上面那句 `void 轮次()`
    // 会量晚一步。观「盒子自己的尺寸」正好，因为滚动条一出现，`clientWidth` 当场就变。
    const 观测 = new ResizeObserver(量)
    观测.observe(盒)
    onCleanup(() => 观测.disconnect())
  })

  /**
   * 把视野挪到某一轮的用户气泡上（点索引那一枚/那一行时发生）。
   *
   * ⚠️ **不用 `scrollIntoView`**（这是本轮唯一一处「看起来更省事、其实会惹祸」的地方）：它会把
   * **所有**可滚祖先一起滚——右栏外面还有中栏、还有整页，用户点一下右栏里的索引，中栏那份正在
   * 看的文档会跟着跳（`LEARNINGS` 里反复记过「几何动作的作用对象是整条祖先链」）。
   * ⇒ 本处只算**这一个盒子**要滚到哪：锚点与盒子顶边的**屏幕坐标差**就是「锚点现在在盒子里的
   * 纵向位置」，把它加到当前 `scrollTop` 上，锚点就到盒子顶边了。
   *
   * ⚠️ 找锚点用 `[data-message]`（`session-turn.tsx` 挂在
   * `[data-slot="session-turn-message-container"]` 上的那个记号），**不按轮次序号去数 DOM 子节点**：
   * 子节点与轮次之间隔着内容包裹层、`<Show>`、以及上游随时可能加的东西，按序号数是一种
   * 「假设 DOM 形状」的判据（`LEARNINGS #006-24`）。
   */
  function 滚到那一轮(id: string) {
    const 盒 = 滚动盒()
    if (!盒) return
    const 锚 = 盒.querySelector<HTMLElement>(`[data-message="${CSS.escape(id)}"]`)
    if (!锚) return
    盒.scrollTo({
      top: 盒.scrollTop + (锚.getBoundingClientRect().top - 盒.getBoundingClientRect().top),
      behavior: "smooth",
    })
  }

  /** 用户在索引轨上点了某一轮：那一轮成为「当前」，并把视野挪过去。 */
  const 选一轮 = (消息: 可索引的一轮) => {
    set点过的那一轮(消息.id)
    滚到那一轮(消息.id)
  }

  // ── Hero 输入（§4.7.5）─────────────────────────────────────────────────────
  //
  // 外壳用**原生** `PromptInputV2`（§4.7.5：`rounded-xl` ＋ `min-h-[96px]` ＋ 白底 ＋ 柔和阴影
  // 全在原生件里，**不新增 app 级 CSS 覆盖**——少一处将来会漂的联姻）。
  //
  // controller 由**本组件自己造**，不是从外面收一个现成的：外面那份是
  // `components/prompt-input-v2.tsx` 的 `usePromptInputV2Controller`，它要 SDK / sync / file /
  // layout / comments / dialog / command / permission / language **九个**页面级 context，
  // 还要 `onSuggestionSelect → command.trigger` 那套会话页语义——搬进右栏等于把会话页搬过来
  // （与 `SessionTurn` 同一回事，见上面那段）。所以这里用**最小 controller**：只填
  // `createPromptInputV2Controller` 的**必填项**，`context` / `searchContextFiles` 给空集
  // （右栏本轮不做 `@` 提及；它是另一条产源，与 T005 的上下文指令不是一回事）。
  // ⚠️ **不要解构**：`PromptInputV2StoreInput` 收的是 `createStore` 返回的**整个 tuple**
  // （`store.ts` 的 `createPromptInputV2Store` 取 `tuple()[0]` 当 store、`tuple()[1]` 当 setter）。
  // 解构出 `[store]` 传进去 ⇒ 控制器拿到的是裸 store、取不到 setter，报
  // `undefined is not an object (evaluating 'draft.state.prompt')`。
  const 草稿 = createStore<PromptInputV2PersistedState>({
    prompt: [{ type: "text", content: "", start: 0, end: 0 }],
    cursor: 0,
    context: { items: [] },
  })

  /**
   * 草稿的门面（`store.ts` 的 `createPromptInputV2Store`），本组件只用它的 `reset()` 与
   * `setText()` —— 提交的**收官动作**（见下面 `onSubmit`）。
   *
   * 不手写 `草稿[1]("prompt", …)`：清空这一步上游已经有一份实现，手写第二份就是同一件事的
   * 两处写法（`LEARNINGS #002-06`）。
   *
   * ⚠️ **别把 `reset()` 说成「顺手归零 cursor，所以更好」**：那是**推断**，且**已实测证伪到
   * 「无断言守着」**——把上游 `store.ts` 的 `reset()` 里那行 `setStore()("cursor", 0)` 拆掉，
   * 本组 **27 条全绿、一条都不红**（2026-10-07 变异 M8）。原先那句「漏了它，下次打字的光标
   * 位置会落在旧位置」已删（`LEARNINGS #005-15`：别让注释比断言强）。真正成立的事实只有两条：
   * ① 用 `reset()` 省得写第二份清空逻辑；② `reset()` 的实现里确实带 `cursor: 0`。
   * 「不归零会怎样」**没有断言守着 ⇒ 已挂账**（缺口表），别读成已验证的收益。
   * ⚠️ 传**整个 tuple**，别解构（同下面 `controller` 那条注释）。
   */
  const 草稿操作 = createPromptInputV2Store(草稿)

  /**
   * 本实例的根节点。只用来回答一个问题：**我还看得见吗**（`isConnected`）。
   *
   * 真栈里本组件会被实例化多次、DOM 只留下其中一份，跨栏接缝的选择就靠它
   * （`send-to-session.ts` 的 `收件口们`）。卸载后 `isConnected` 变 false，不必手动清。
   */
  let 根节点: HTMLDivElement | undefined

  /**
   * `/` 面板的两个源（T007 📤 的那根线，2026-10-11 由「投影的 `all`」换成「服务端命令表 ＋ 上游内建」）：
   *
   * | 源 | 从哪来 | 为什么 |
   * |---|---|---|
   * | 服务端命令 | `props.data.command` | 真 skill 全集就在这里（`GET /command` 全量装进 `sync.data.command`） |
   * | 上游内建 | `props.斜杠内建命令` | `command.options` 只有 `useCommand()` 拿得到，而那是本组件的**外面** |
   *
   * 用 `createMemo` 而不是裸箭头：两个函数每次会**新造一个数组**，而 controller 底下是
   * `useFilteredList`（`createResource`）——每次读都换新引用会把它的依赖搅乱。
   */
  const 斜杠源 = createMemo(() =>
    右栏斜杠源({
      服务端: props.data.command,
      内建: props.斜杠内建命令.选项(),
      // 本机 skill 的中文显示名（只覆盖 `title`，见 `command-palette.ts` 文件头）。
      // `projection` 这个 prop 因此**继续有活干**——不再只是「有没有传」的证据。
      已知中文名: props.projection.all,
    }),
  )
  const 命令集 = createMemo<PromptInputV2Suggestion[]>(() => 右栏斜杠命令(斜杠源()))

  const controller = createPromptInputV2Controller({
    store: 草稿,
    commands: 命令集,
    // ⚠️ 这里**必须再包一层箭头**（不能写成 `右栏选中命令(斜杠源(), 执行)`）：那样 `斜杠源()`
    // 在建 controller 那一刻就被读成了一份**值**，而命令表是异步填的 ⇒ 冻住的候选会让
    // 「先建会话、命令表后到」的现场永远选不动内建命令。包一层之后，每次选中都现读。
    onSuggestionSelect: (item) => 右栏选中命令(斜杠源(), props.斜杠内建命令.执行)(item),
    context: () => [],
    searchContextFiles: () => [],
    view: {
      submit: {
        stopping: () => false,
        // `view.submit.onSubmit` 的签名是 `() => void`（**不收正文**）⇒ 正文得自己取。
        // 取法只有一种是对的：`controller.value()`——别在这里重写一遍「哪些 part 算正文」
        // （那就是同一件事的第二处写法，`LEARNINGS #002-06`）。
        //
        // ⚠️ **清空是收尾、不是开场**（原生件自己不清草稿：`interaction.ts` 的 `submit()` 只调
        // `onSubmit`，**外加关一下弹层**，草稿一个字都不动——清空是调用方的责任；上游
        // `prompt-input.stories.tsx` 正是在 `onSubmit` 里调 `store.reset()`）。三个分支各有一条
        // 用例钉着（`session-panel.test.tsx`）：
        // 没接回调 ⇒ 一个字都不动；回话 `false` ⇒ 正文留着；回话 `true` ⇒ 清空。
        onSubmit: () => {
          // 025 T008：提交前先收掉在途录音（四条取消接缝之一，与预览带取消同一个出口）。
          // 放在最前：后面的 `onSubmitPrompt` 是真正的发送动作，录音不该跨过它继续活着。
          // 语音没在用时 `cancel()` 是空操作（controller 自己在 idle 上早退）。
          语音取消()
          const 正文 = 取正文()
          const 回话 = props.onSubmitPrompt?.(正文)
          // 没接回调（`undefined`）就到此为止：**清空的含义是「已经交出去了」**，
          // 没有接收方就不存在「交出去」。（`Promise<boolean> | void` 里非 `void` 的那一支
          // 恒是真值，所以这个判据实际只筛掉「回调没回话」。）
          if (!回话) return
          草稿操作.reset()
          // ⚠️ 这一句必须在（2026-10-08 真栈第二处肉眼报的）——它就是那条缺陷的正解：
          // `createAutoScroll` 的 `userScrolled` 是**粘性**的（用户一往上滚，之后内容怎么长都不再
          // 跟随；这是「别把正在读历史的人拽走」该有的样子），而**提交是一次明确的「我要看新的」**
          // ⇒ 必须先把那条粘性清掉、再回到底部。少了它，用户滚上去看过历史之后发的每一条问题，
          // 回答都落在视野外面（现场原话：「滚动条停止在其他位置的时候，这个时候我输入一个问题，
          // AI 助手此时回答我依然看不到」）。
          //
          // 位置有两层理由：① 放在 `if (!回话) return` **之后**——触发条件是「**确实交出去了**」，
          // 与上面清空**同一条判据**；没接回调时一个字都没发出去，此时把视野拽到底只是莫名其妙。
          // ② 放在 `reset()` **之旁**——两者都是「交出去了」的收官动作，读起来是一件事。
          // 上游 `pages/session.tsx` 的 `onSubmit` 同样调 `resumeScroll()`（那边回调恒在，没有①那道门）。
          自动跟随.resume()
          // 提交 ＝「我要看新的」⇒ 索引轨上那枚强调色也得跟着回到最新那条。少了这一句，用户点过
          // 第 2 轮之后再发一条，视野在底部、而轨上高亮的还是第 2 轮（两处在说不同的话）。
          set点过的那一轮(undefined)
          void 回话.then((发了) => {
            if (发了) return
            // 没发出去 ⇒ 把正文还回输入框。⚠️ 只在**用户还没打新字**时还：否则一次网络抖动
            // 会连带吃掉用户刚敲的半句（上游 `submit.ts` 的 `restoreInput` 是同一条判据——
            // 回填前先比一次当前正文）。
            if (草稿操作.state.prompt.some((part) => part.type === "text" && part.content !== "")) return
            草稿操作.setText(正文)
          })
        },
        onStop: () => {},
      },
      // 拖进来的「文件 / 文件夹行」⇒ 在光标处补一条 `@路径` 引用（005 · 2026-10-13 用户提出）。
      //
      // ⚠️ 落点为什么是 `view.onDrop` 而**不是** session-ui 的 `attachments`：本组件造 controller
      // 时**没传 `attachments`**（那份是 `components/prompt-input-v2.tsx` 给会话页用的富控制器），
      // 而 `interaction.ts` 的 `onDrop` 在 `attachments` 为空时才落到这里（`input.view.onDrop?.(event)`）
      // ⇒ 上游那一支 `handleDrop` 在右栏**从来没被构造过**（2026-10-13：拖了没反应、一个字都不插）。
      // 认载荷的判据在 `./drop-reference`，这里只管接线。
      //
      // ⚠️ 用 `草稿操作.addMention(...)` 而**不是** `controller.addPart(...)`：controller 的类型由
      // 这个对象字面量推出来，在里面引用它就成**循环推断**（同下面 `取正文` 那条注释的顾虑）。而
      // `addPart` 对 `type:"file"` 干的正是 `draft.addMention(part)`（`interaction.ts:84`）——
      // 两个门面写的是同一个 store，等价、且不绕圈。
      //
      // 走表单自带的 `onDrop`（`index.tsx` 的 `<form>`）⇒ **只有落在会话框里的拖拽**才走到这儿，
      // 拖到文件树上不会误插。
      onDrop: (event) => {
        // ── 技能卡片（2026-10-29 用户提出）：在**松手那一点**插「请使用“X”技能帮我：」。
        //
        // 只认卡片自己写的自定义 MIME，不靠句子形状去猜——`text/plain` 上那条兜底文案
        // 是给「拖到别的应用」看的，混进来当正文处理正好（它本身就是一句人话）。
        // 落点：像素→位置问浏览器（`松手偏移`），量不到（happy-dom / 没落在输入框里）
        // 就退回插入前的光标，**不**因此放弃插入——插在哪儿是次要的，插没插是主要的。
        const 技能名 = 拖入技能(event.dataTransfer?.getData(技能载荷型))
        if (技能名 !== undefined) {
          const 偏移 = 松手偏移(event)
          if (偏移 !== undefined) 草稿操作.setCursor(偏移)
          const 结果 = 发送到会话(技能句子(技能名))
          if (!结果.ok) showToast(发送失败提示(结果.原因))
          // 021：拖拽与点击都算一次使用（插成功才计）。
          else props.on技能使用?.(技能名)
          return
        }
        // 只读 `text/plain`：真拖选还带一份 `text/html`，那份不看（会塞进 HTML 结构）。
        const 载荷 = event.dataTransfer?.getData("text/plain")
        const 路径 = 拖入路径(载荷)
        if (路径 !== undefined) {
          // ── 老路：文件 / 文件夹引用（005 · 2026-10-13）。一字不动。
          // ⚠️ 下面那个 `addText("@")` 是**引用专有**的锚点（`addMention` 用 `lastIndexOf("@")`
          // 反推范围）—— 正文路**不要**照抄它（正文走 `addText`，没有那套反推）。
          草稿操作.addText("@")
          草稿操作.addMention({ type: "file", path: 路径, content: `@${路径}`, start: 0, end: 0 })
          return
        }
        // ── 新路：不是引用、但有内容 ⇒ 当正文插（2026-10-14）。走的是**同一个**接线盒动作，
        // 于是 50 行上限也在这一处生效、不与右键路各判一份。
        const 正文 = 拖入正文(载荷)
        if (正文 === undefined) return
        const 结果 = 发送到会话(正文)
        if (!结果.ok) showToast(发送失败提示(结果.原因))
      },
    },
  })

  /**
   * 把「写进输入框」这个动作登记到跨栏接线盒（2026-10-14）。
   *
   * ⚠️ **登记与收回成对**：模块级状态跨用例活着，卸载不收回就会让**下一条用例**站在别人的
   * 收件口上（同 `center/views/reading-size.ts` 那条口径）。
   *
   * 两种方式按语义分派（009 T015）：内容（拖选 / 右键）走 `addText` 插在光标处；指令
   * （「▶ 让 AI 助手执行此 skill」）走 `setText` 整句替换——与指令卡 `onPick` 的
   * `input.changed` 同义。`setText` 是上游 store 自己的门面（`store.ts`），不手写第二份
   * 「清空再写」（`#002-06`）。
   *
   * ⚠️ 聚焦走 `controller.restoreFocus()`（`interaction.ts:340`），不自己找 DOM 去 focus。
   * `focus.editor` 同名两物：**事件**在 `machine.ts:77` 只记 `state.focus`，**命令**在
   * `interaction.ts:159` 才真聚焦——`dispatch({ type: "focus.editor" })` 只走前者、不聚焦；详见 task-3-report.md。
   *
   * ⚠️ **带归属登记**（2026-10-31）：真栈（Vite dev）里本组件会被实例化多次，DOM 只留下其中
   * 一份。登记时附上「我还看得见吗」＝根节点还在 document 里，发送时只挑**最后一个还活着的**
   * ——否则文字会写进看不见的那份 store，`发送到会话` 还回 `ok:true`，界面一个字不插
   * （实测日志 `收件口被调用 {我是挂载: 2, 可见挂载: 1}`）。收回也**只撤自己这一条**。
   */
  const 活着 = () => 根节点?.isConnected === true
  const 收回收件口 = 订阅会话输入((文本, 方式) => {
    if (方式 === "替换") 草稿操作.setText(文本)
    else 草稿操作.addText(文本)
    controller.restoreFocus()
  }, 活着)
  onCleanup(收回收件口)

  /**
   * 反向登记（2026-10-31）：详情页「从 AI 回复填入」要取**最后一条 AI 回复**。
   *
   * ⚠️ `data.message[id]` 的元素（SDK 的 `Message`）**没有 `parts`**——正文在
   * `data.part[消息.id]`。这里按消息顺序把两者拼成 `{ role, parts }` 再交给纯函数
   * （`last-reply.ts` 的注释写了为什么收窄成这个形状）。
   *
   * 与收件口同一条纪律：登记 / 收回成对，否则模块级状态跨用例活着；归属判据也用同一个
   * `活着`（看不见的那份读的是同一份 `data`，抢在最后一个就会把可见的那份挡掉）。
   */
  const 收回回复口 = 订阅最近回复(
    () =>
      最后回复文本(
        (props.data.message[props.sessionID] ?? []).map((消息) => ({
          role: 消息.role,
          parts: props.data.part[消息.id] ?? [],
        })),
      ),
    活着,
  )
  onCleanup(收回回复口)

  /** 草稿正文。定义在 `controller` **之后**只为避开 TS 的循环推断；只在 `onSubmit` 被调时才求值。 */
  const 取正文 = () => controller.value()

  /**
   * 选中一张常用卡（025 T016 / US4）——**卡片行与「更多」菜单共用这一条出口**。
   *
   * 落点仍是状态机自己那条程序化改文的道：`input.changed` ⇒ `draft.setText`（卡片行一直这么写）。
   * 菜单项**不另写**「直接写草稿」：`dispatch` 除了改文还会把 interaction state 一并归位
   * （例如已开着的 `/` 弹层），直写会漏掉这一半——两条入口就此分家（`LEARNINGS #002-06`：
   * 同一个动作不要两处各写一份）。
   */
  const 选中常用卡 = (卡: ProjectedCard) =>
    controller.dispatch({ type: "input.changed", value: 卡.prompt })

  /**
   * 技能更多菜单（021 / 2026-12-30）：技能先横排在「更多」左侧；只有放不下的才收进
   * 「更多」→ 向上弹出的纵向列表；悬停时左侧显示简要说明。
   */
  interface 更多菜单项 {
    readonly key: string
    readonly name: string
    readonly description: string
    readonly 技能?: 技能快捷项
    readonly 卡?: ProjectedCard
  }
  interface 技能菜单项 extends 更多菜单项 {
    readonly 技能: 技能快捷项
  }
  interface 卡菜单项 extends 更多菜单项 {
    readonly 卡: ProjectedCard
  }
  const 更多技能 = createMemo(() => {
    const 见过 = new Set<string>()
    const 列表: 技能快捷项[] = []
    for (const 技能 of [...(props.固定技能 ?? []), ...(props.其他技能 ?? [])]) {
      if (见过.has(技能.name)) continue
      见过.add(技能.name)
      列表.push(技能)
    }
    return 列表
  })
  const 卡菜单项们 = createMemo<卡菜单项[]>(() =>
    轮次().length > 0
      ? props.projection.common.map((卡, 索引) => ({
          key: `card:${索引}:${卡.label}`,
          name: 卡.label,
          description: 卡.prompt,
          卡,
        }))
      : [],
  )
  const 技能间距 = 4
  const 更多钮估算宽 = 40
  const [技能栏宽, 设技能栏宽] = createSignal(0)
  const [技能宽表, 设技能宽表] = createSignal<Readonly<Record<string, number>>>({})
  let 技能栏元素: HTMLDivElement | undefined
  let 技能测量行: HTMLDivElement | undefined
  const 量技能 = () => {
    if (技能栏元素) {
      const 宽 = 技能栏元素.clientWidth
      if (宽 > 0) 设技能栏宽(宽)
    }
    if (技能测量行) {
      const 下: Record<string, number> = {}
      for (const 节点 of 技能测量行.querySelectorAll<HTMLElement>("[data-skill-measure]")) {
        const 名 = 节点.dataset.skillMeasure ?? ""
        const 宽 = 节点.offsetWidth
        if (名 !== "" && 宽 > 0) 下[名] = 宽
      }
      if (Object.keys(下).length > 0) 设技能宽表(下)
    }
  }
  createEffect(() => {
    更多技能()
    量技能()
    if (typeof ResizeObserver === "undefined" || !技能栏元素) return
    const 观察器 = new ResizeObserver(() => 量技能())
    观察器.observe(技能栏元素)
    onCleanup(() => 观察器.disconnect())
  })
  const 取技能宽 = (技能: 技能快捷项) => 技能宽表()[技能.name] ?? 估算技能按钮宽(技能.name)
  const 技能可用宽 = () =>
    props.技能栏可用宽 ?? (技能栏宽() > 0 ? 技能栏宽() : Number.POSITIVE_INFINITY)
  const 技能切分 = createMemo(() =>
    切分溢出技能(
      更多技能(),
      技能可用宽(),
      取技能宽,
      更多钮估算宽,
      技能间距,
      卡菜单项们().length > 0,
    ),
  )
  const 可见技能 = () => 技能切分().可见
  const 需更多 = () => 技能切分().需更多
  const 技能菜单项们 = createMemo<技能菜单项[]>(() =>
    技能切分().收进.map((技能) => ({
      key: `skill:${技能.name}`,
      name: 技能.name,
      description: 技能.description?.trim() || language.t("session.skills.noDescription"),
      技能,
    })),
  )
  const 全部更多项 = createMemo<更多菜单项[]>(() => [...技能菜单项们(), ...卡菜单项们()])
  const [更多开, 设更多开] = createSignal(false)
  const [更多悬停, 设更多悬停] = createSignal<string>()
  const 更多预览 = createMemo(() => {
    const 项们 = 全部更多项()
    return 项们.find((项) => 项.key === 更多悬停()) ?? 项们[0]
  })
  const 选技能 = (技能: 技能快捷项) => {
    const 结果 = 发送到会话(技能句子(技能.name))
    if (!结果.ok) {
      showToast(发送失败提示(结果.原因))
      return
    }
    props.on技能使用?.(技能.name)
  }
  const 画内联技能 = (技能: 技能快捷项) => (
    <TooltipV2 value={技能句子(技能.name)} placement="top" gutter={4}>
      <button
        type="button"
        data-slot="skill-quick-button"
        data-skill={技能.name}
        aria-label={技能句子(技能.name)}
        class="inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap rounded px-1.5 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
        onClick={() => 选技能(技能)}
      >
        {技能.name}
      </button>
    </TooltipV2>
  )
  const 画更多菜单 = () => (
    <MenuV2
      open={更多开()}
      onOpenChange={(开) => {
        设更多开(开)
        if (开) 设更多悬停(undefined)
      }}
      placement="top-end"
      gutter={6}
    >
      <MenuV2.Trigger
        data-slot="skills-more"
        aria-label={language.t("session.skills.more")}
        class="ml-auto shrink-0 cursor-pointer rounded px-1.5 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
      >
        {language.t("session.skills.more")}
      </MenuV2.Trigger>
      <MenuV2.Portal>
        <MenuV2.Content
          data-slot="skills-more-content"
          class="w-[min(440px,calc(100vw-32px))] overflow-hidden rounded-md border-0 !p-0 shadow-[var(--v2-elevation-floating)] focus:outline-none"
        >
          <div class="flex min-h-0 w-full items-stretch">
            <div
              data-slot="skill-more-description"
              data-skill={更多预览()?.技能?.name ?? ""}
              class="flex max-h-[280px] w-[44%] min-w-0 shrink-0 flex-col gap-1 overflow-y-auto rounded-md bg-v2-background-bg-contrast p-3 text-v2-text-text-contrast"
            >
              <Show when={更多预览()}>
                {(项) => (
                  <>
                    <span
                      data-slot="skill-more-description-name"
                      class="truncate text-[13px] font-medium"
                    >
                      {项().name}
                    </span>
                    <span
                      data-slot="skill-more-description-text"
                      class="whitespace-pre-wrap break-words text-[12px] leading-5"
                    >
                      {项().description}
                    </span>
                  </>
                )}
              </Show>
            </div>
            <div
              data-slot="skill-more-list"
              class="flex max-h-[280px] min-w-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1"
            >
              <For each={技能菜单项们()}>
                {(项) => (
                  <MenuV2.Item
                    data-slot="skill-more-item"
                    data-skill={项.name}
                    data-active={更多预览()?.key === 项.key ? "true" : "false"}
                    onMouseEnter={() => 设更多悬停(项.key)}
                    onFocus={() => 设更多悬停(项.key)}
                    onSelect={() => 选技能(项.技能)}
                    class="min-h-8"
                  >
                    <span class="min-w-0 flex-1 truncate">{项.name}</span>
                  </MenuV2.Item>
                )}
              </For>
              <Show when={卡菜单项们().length > 0}>
                <div
                  data-slot="skill-more-common-title"
                  class="px-2 pt-1 text-[11px] text-v2-text-text-muted"
                >
                  {language.t("session.common.menu")}
                </div>
                <For each={卡菜单项们()}>
                  {(项) => (
                    <MenuV2.Item
                      data-slot="common-menu-item"
                      data-active={更多预览()?.key === 项.key ? "true" : "false"}
                      onMouseEnter={() => 设更多悬停(项.key)}
                      onFocus={() => 设更多悬停(项.key)}
                      onSelect={() => 选中常用卡(项.卡)}
                      class="min-h-8"
                    >
                      {项.name}
                    </MenuV2.Item>
                  )}
                </For>
              </Show>
            </div>
          </div>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )

  // ---------------------------------------------------------------------------
  // 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4 / C-INJ-7）
  // 会话内记忆挂载：读待确认/冲突记录，按助手消息 parentID 归属到 user turn；卡片/提示只读
  // 消息 UI 元数据与平台接口，绝不改写 `props.data.message` / `part`（不写会话历史）。
  // ---------------------------------------------------------------------------
  const [记忆待确认, set记忆待确认] = createSignal<readonly MemoryProposal[]>([])
  const [记忆冲突项, set记忆冲突项] = createSignal<readonly MemoryConflict[]>([])
  const [记忆读取失败, set记忆读取失败] = createSignal(false)
  const [记忆刷新代, set记忆刷新代] = createSignal(0)
  const [记忆回合状态, set记忆回合状态] = createSignal<Readonly<Record<string, string>>>({})
  const [记忆编辑中, set记忆编辑中] = createSignal<string | null>(null)
  const [记忆编辑错误, set记忆编辑错误] = createSignal<string | null>(null)
  const [记忆保存中, set记忆保存中] = createSignal(false)
  const [记忆提示已关闭, set记忆提示已关闭] = createSignal(false)

  // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）挂载读取账号偏好 applyHint；读不到默认显示。
  createEffect(() => {
    const 偏好 = props.记忆偏好接口
    let 作废 = false
    onCleanup(() => {
      作废 = true
    })
    if (偏好 === undefined) {
      set记忆提示已关闭(false)
      return
    }
    void Promise.resolve()
      .then(() => 偏好.read())
      .then(
        (映射) => {
          if (作废) return
          set记忆提示已关闭(映射?.[APPLY_HINT_PREFERENCE_KEY] === "off")
        },
        () => {
          if (作废) return
          set记忆提示已关闭(false)
        },
      )
  })

  createEffect(() => {
    const 客户端 = props.记忆接口
    const 当前会话 = props.sessionID
    void 记忆刷新代()
    void 当前会话
    if (客户端 === undefined) {
      set记忆待确认([])
      set记忆冲突项([])
      set记忆读取失败(false)
      return
    }
    let 作废 = false
    onCleanup(() => {
      作废 = true
    })
    void Promise.all([客户端.listPending(), 客户端.listConflicts()])
      .then(([待回, 冲回]) => {
        if (作废) return
        if (待回.kind !== "ok" || 冲回.kind !== "ok") {
          set记忆待确认([])
          set记忆冲突项([])
          set记忆读取失败(true)
          return
        }
        set记忆待确认(待回.value.pending)
        set记忆冲突项(冲回.value.conflicts)
        set记忆读取失败(false)
      })
      .catch(() => {
        if (作废) return
        set记忆待确认([])
        set记忆冲突项([])
        set记忆读取失败(true)
      })
  })

  const 记忆消息列表 = createMemo(() => props.data.message[props.sessionID] ?? [])

  // 【保留的定制 · 同步上游时不要丢】（027 T010 修复轮 1）<For> 按对象身份复用 DOM：
  // 刷新后内容未变的卡片/提示必须复用同一对象，否则整卡重建会丢本地展开态/停用态（#013-13）。
  type 记忆卡片项 = { readonly proposal: MemoryProposal; readonly conflict?: MemoryConflict }
  const 卡片缓存 = new Map<string, { readonly 签名: string; readonly 项: 记忆卡片项 }>()
  const 提示缓存 = new Map<string, { readonly 签名: string; readonly 项: MemoryApplyHintItem }>()

  const 记忆卡片归属 = createMemo(() => {
    const 消息列表 = 记忆消息列表()
    const 助手父 = new Map<string, string>()
    const 用户ids = new Set<string>()
    for (const 消息 of 消息列表) {
      if (消息.role === "user") {
        用户ids.add(消息.id)
        continue
      }
      if (消息.role !== "assistant") continue
      const 父 = 读记忆消息字段(消息, "parentID")
      if (typeof 父 === "string" && 父.length > 0) 助手父.set(消息.id, 父)
    }
    const 归属 = new Map<string, 记忆卡片项[]>()
    const 已用键 = new Set<string>()
    for (const 提议 of 记忆待确认()) {
      if (提议.state !== "pending" || !提议.cardAvailable) continue
      if (提议.sessionId !== null && 提议.sessionId !== props.sessionID) continue
      if (提议.messageId === null) continue
      const 轮id = 助手父.get(提议.messageId)
      if (轮id === undefined || !用户ids.has(轮id)) continue
      const 冲突 = 记忆冲突项().find((项) => 项.proposalId === 提议.id)
      const 键 = `${轮id}|${提议.id}`
      已用键.add(键)
      const 签名 = JSON.stringify([提议, 冲突 ?? null])
      const 旧 = 卡片缓存.get(键)
      const 项: 记忆卡片项 =
        旧 !== undefined && 旧.签名 === 签名
          ? 旧.项
          : 冲突 === undefined
            ? { proposal: 提议 }
            : { proposal: 提议, conflict: 冲突 }
      if (旧 === undefined || 旧.签名 !== 签名) 卡片缓存.set(键, { 签名, 项 })
      const 列表 = 归属.get(轮id) ?? []
      列表.push(项)
      归属.set(轮id, 列表)
    }
    for (const 键 of [...卡片缓存.keys()]) {
      if (!已用键.has(键)) 卡片缓存.delete(键)
    }
    return 归属
  })

  const 记忆提示归属 = createMemo(() => {
    const 归属 = new Map<string, MemoryApplyHintItem[]>()
    const 已用键 = new Set<string>()
    for (const 消息 of 记忆消息列表()) {
      if (消息.role !== "assistant") continue
      const 父 = 读记忆消息字段(消息, "parentID")
      if (typeof 父 !== "string" || 父.length === 0) continue
      const 提示们 = parseMemoryApplyHints(消息)
      if (提示们.length === 0) continue
      const 列表 = 归属.get(父) ?? []
      提示们.forEach((提示, 序) => {
        const 键 = `${父}|${消息.id}|${序}|${提示.entryId}`
        已用键.add(键)
        const 签名 = JSON.stringify(提示)
        const 旧 = 提示缓存.get(键)
        const 项 = 旧 !== undefined && 旧.签名 === 签名 ? 旧.项 : 提示
        if (旧 === undefined || 旧.签名 !== 签名) 提示缓存.set(键, { 签名, 项 })
        列表.push(项)
      })
      归属.set(父, 列表)
    }
    for (const 键 of [...提示缓存.keys()]) {
      if (!已用键.has(键)) 提示缓存.delete(键)
    }
    return 归属
  })

  const 记忆提示停用接口 = () => {
    const 客户端 = props.记忆接口
    return 客户端 === undefined
      ? undefined
      : { disableEntry: (id: string) => 客户端.disableEntry(id) }
  }

  const 记记忆回话 = (轮id: string, 文字: string) => {
    set记忆回合状态((当前) => ({ ...当前, [轮id]: 文字 }))
  }

  const 记忆错误文字 = (
    结果:
      | { readonly kind: "rejected"; readonly error: string }
      | { readonly kind: "failed"; readonly message: string },
    兜底: string,
  ) => {
    const 文字 = 结果.kind === "rejected" ? 结果.error : 结果.message
    return 文字.trim().length > 0 ? 文字 : 兜底
  }

  const 记忆确认完成 = (
    提议: MemoryProposal,
    轮id: string,
    结果: ConfirmResult,
  ): MemoryConfirmOutcome => {
    if (结果.state === "confirmed") {
      记记忆回话(轮id, CONFIRM_COPY.savedStatus)
      set记忆待确认((当前) => 当前.filter((项) => 项.id !== 提议.id))
      set记忆冲突项((当前) => 当前.filter((项) => 项.proposalId !== 提议.id))
      refreshMemoryAlerts()
      return { ok: true }
    }
    // 冲突已生成：保留提议并重拉清单，让确认卡换成冲突卡；不冒充「已保存」。
    set记忆刷新代((代) => 代 + 1)
    refreshMemoryAlerts()
    return { ok: true, pending: true, conflictId: 结果.conflictId }
  }

  const 确认记忆提议 = async (提议: MemoryProposal, 轮id: string): Promise<MemoryConfirmOutcome> => {
    const 客户端 = props.记忆接口
    if (客户端 === undefined) return { ok: false, error: CONFIRM_COPY.actionFailed }
    try {
      const 回 = await 客户端.confirmPending(提议.id)
      if (回.kind !== "ok") return { ok: false, error: 记忆错误文字(回, CONFIRM_COPY.actionFailed) }
      return 记忆确认完成(提议, 轮id, 回.value)
    } catch {
      return { ok: false, error: CONFIRM_COPY.actionFailed }
    }
  }

  const 留本项目记忆提议 = async (
    提议: MemoryProposal,
    轮id: string,
  ): Promise<MemoryConfirmOutcome> => {
    const 客户端 = props.记忆接口
    if (客户端 === undefined) return { ok: false, error: CONFIRM_COPY.actionFailed }
    try {
      const 回 = await 客户端.keepInProject(提议.id)
      if (回.kind !== "ok") return { ok: false, error: 记忆错误文字(回, CONFIRM_COPY.actionFailed) }
      return 记忆确认完成(提议, 轮id, 回.value)
    } catch {
      return { ok: false, error: CONFIRM_COPY.actionFailed }
    }
  }

  const 拒绝记忆提议 = async (提议: MemoryProposal, 轮id: string): Promise<MemoryConfirmOutcome> => {
    const 客户端 = props.记忆接口
    if (客户端 === undefined) return { ok: false, error: CONFIRM_COPY.actionFailed }
    try {
      const 回 = await 客户端.rejectPending(提议.id)
      if (回.kind !== "ok") return { ok: false, error: 记忆错误文字(回, CONFIRM_COPY.actionFailed) }
      记记忆回话(轮id, CONFIRM_COPY.rejectedStatus)
      set记忆待确认((当前) => 当前.filter((项) => 项.id !== 提议.id))
      set记忆冲突项((当前) => 当前.filter((项) => 项.proposalId !== 提议.id))
      refreshMemoryAlerts()
      return { ok: true }
    } catch {
      return { ok: false, error: CONFIRM_COPY.actionFailed }
    }
  }

  const 打开记忆编辑 = (提议: MemoryProposal) => {
    set记忆编辑错误(null)
    set记忆保存中(false)
    set记忆编辑中(提议.id)
  }

  const 取消记忆编辑 = () => {
    if (记忆保存中()) return
    set记忆编辑中(null)
    set记忆编辑错误(null)
  }

  const 保存记忆编辑 = async (
    提议: MemoryProposal,
    轮id: string,
    取值: MemoryFormValues,
  ): Promise<void> => {
    if (记忆保存中()) return
    const 客户端 = props.记忆接口
    if (客户端 === undefined) {
      set记忆编辑错误(CONFIRM_COPY.actionFailed)
      return
    }
    set记忆保存中(true)
    set记忆编辑错误(null)
    try {
      const 回 = await 客户端.confirmPending(提议.id, {
        title: 取值.title,
        body: 取值.body,
        kind: 取值.kind,
        scope: 取值.scope,
      })
      if (回.kind !== "ok") {
        set记忆编辑错误(记忆错误文字(回, CONFIRM_COPY.actionFailed))
        return
      }
      记忆确认完成(提议, 轮id, 回.value)
      set记忆编辑中(null)
    } catch {
      set记忆编辑错误(CONFIRM_COPY.actionFailed)
    } finally {
      set记忆保存中(false)
    }
  }

  const 解决记忆冲突 = async (
    冲突: MemoryConflict,
    提议: MemoryProposal,
    轮id: string,
    选择: ConflictChoice,
  ): Promise<MemoryConflictOutcome> => {
    const 客户端 = props.记忆接口
    if (客户端 === undefined) return { ok: false, error: CONFLICT_COPY.actionFailed }
    try {
      const 回 = await 客户端.resolveConflict(
        冲突.id,
        选择 === "keep_both" ? { choice: 选择, scope: 提议.scope } : { choice: 选择 },
      )
      if (回.kind !== "ok") return { ok: false, error: 记忆错误文字(回, CONFLICT_COPY.actionFailed) }
      记记忆回话(轮id, CONFLICT_COPY.resolvedStatus)
      set记忆冲突项((当前) => 当前.filter((项) => 项.id !== 冲突.id))
      set记忆待确认((当前) => 当前.filter((项) => 项.id !== 提议.id))
      refreshMemoryAlerts()
      return { ok: true, warning: 回.value.warning ?? undefined }
    } catch {
      return { ok: false, error: CONFLICT_COPY.actionFailed }
    }
  }

  return (
    <DataProvider data={props.data} directory={props.directory} sessionID={props.sessionID}>
      {/* ⚠️ `relative` 不是装饰：右栏内的绝对定位层（索引轨/浮层）以它为定位上下文；
          少了它就会去盖离它最近的中栏定位祖先。 */}
      <div
        ref={(el) => (根节点 = el)}
        data-component="session-panel"
        class="relative flex h-full w-full flex-col"
      >
        {/* 会话行（2026-10-07 裁定：做在右栏内，不新增全局浮层）。视觉照 §4.7.0 的 token 纪律，
            底色取 `layer-01` 与指令卡行（§4.7.1）同一档，避免同白相叠。

            2026-10-08 用户裁定：顶栏下沿画一条横线把它与内容区分开。
            - `h-10` = 2.5rem = **40px**，用户给的是一个**数** ⇒ 钉死，而不是「自然高是多少算多少」
              （自然高 ≈36px，横线就会落在不是他要的那条线上）。
            - 线的颜色**复用** `border-border-base`：仓里没有等于 #DFDFDF 的 token（`grey-400`
              #dbdbdb 差 4、`grey-300` #eeeeee 差 15），为一个肉眼分不出的差去新增 token = 白给
              `theme.css` 两处镜像 ＋ 重跑两个生成物。
              真浏览器实测（2026-10-08，1920×953）：线是 `rgba(0, 0, 0, 0.1)` 铺在顶栏自身的
              `layer-01`（`rgb(250, 250, 250)`）上 ⇒ 合成 **≈ #E1E1E1**，与 #DFDFDF 差 2/255。
            - ⚠️ 这里**不许**加内容区那 16px：顶栏这条灰底要**铺满卡片全宽**（用户选的是
              「只垫内容区」）。`session-panel.test.tsx` 有一条对照钉着这件事。 */}
        <div
          data-slot="session-row"
          class="flex h-10 w-full shrink-0 items-center gap-2 border-b border-v2-border-border-base bg-v2-background-bg-layer-01 px-3 py-2"
        >
          {/* 名字与 ▾ 是**同一颗钮**：点名字就是展开（「当前会话名 ▾」是一个动作，不是一个标签）
              ⇒ `session-toggle` 是钮、`session-current` 是钮里的名字。

              改名时**整颗钮被换掉**（2026-10-09）——不是往钮里塞一条 `<Show>`：`<input>` 放进
              `<button>` 是**非法嵌套**（浏览器会把 DOM 拆开，Solid 的 `ref` 与事件随后全落在错位的
              节点上）。左栏会话列表换掉那一行的 `<button>`是同一个理由。
              ⚠️ 换掉之后 `session-toggle` **不在**了（那颗钮此刻不存在），编辑态那一格叫
              `session-rename-host`——不复用 `session-toggle` 这个名字，它在这时**不是**一个 toggle。 */}
          <Show
            when={在改名()}
            fallback={
              <button
                data-slot="session-toggle"
                class="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-start hover:bg-v2-overlay-simple-overlay-hover"
                onClick={() => set展开((上一态) => !上一态)}
              >
                <span data-slot="session-current" class="min-w-0 truncate text-[13px] text-v2-text-text-base">
                  {当前会话()?.title ?? props.sessionID}
                </span>
                <span class="shrink-0 text-[11px] text-v2-icon-icon-muted">▾</span>
              </button>
            }
          >
            {/* 几何照那颗钮（`flex-1` / `px-1 py-0.5`）：名字那一格的位置与宽度都别动，
                否则进编辑态时整行会跳一下。 */}
            <div
              data-slot="session-rename-host"
              data-state="renaming"
              class="flex min-w-0 flex-1 items-center gap-1 px-1 py-0.5"
            >
              <会话重命名输入
                原名={当前会话()?.title}
                on提交={(新名) => {
                  // 先收编辑态再交出去（同删除那处：不留一个「还开着」的输入框给下一场会话）。
                  set改名中(undefined)
                  props.onRenameSession?.(props.sessionID, 新名)
                }}
                on取消={() => set改名中(undefined)}
              />
            </div>
          </Show>
          <button
            data-slot="session-new"
            class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
            onClick={() => props.onNewSession?.()}
          >
            ＋ 新会话
          </button>
          {/* 重命名**当前**这场（2026-10-09 用户下达：坐 `＋ 新会话` 与 `导出` 之间）。
              与另外几颗钮同一个判据：它是**对当前会话**的动作，不是「切到哪一场」。

              ⚠️ **本处一点就进编辑态**（就地改名字），不弹框——与左栏右键菜单里那一项是**同一件事**
              （用户原话「与 1 中的功能一致，直接复用，不要重复造轮子」）：交互走 `session-rename.tsx`
              的 `会话重命名输入`，请求走 `session-actions.ts` 的 `重命名会话`。这里只翻一个信号。

              ⚠️ **视觉同「导出」/「删除」那笔账**：`DESIGN.md` §4.7.5 的会话管理只写了「新建 / 切换」，
              重命名与导出、删除一样**没有样子** ⇒ 取同栏「＋ 新会话」那一档 token（不新增 app 级 CSS）。 */}
          <button
            data-slot="session-rename"
            class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
            onClick={() => set改名中(props.sessionID)}
          >
            重命名
          </button>
          {/* 删除**当前**这场（T015）。坐在行上、不坐在列表的每一行里：详情列表是「切到哪一场」，
              而删除是一个**对当前**的动作（上游 `message-timeline` 把删除放在会话列表行里，那边一行
              就是一场；右栏这一行说的是「当前会话」，动作自然也挂在这儿）。

              ⚠️ **视觉是本处自定的**：`DESIGN.md` §4.7.5 的会话管理那一格只写了「新建 / 切换走
              SDK `session.create` / `session.list`」，**没有**删除、更没有它的样子。本处按同栏的
              「＋ 新会话」取同一档 token（`text-v2-text-text-muted` ＋ hover 同底色），确认态改用
              仓里现成的语义色 `text-v2-state-fg-danger`（`auth/change-password.tsx` 的报错行、
              `dialog-connect-provider.tsx` 同款，**不是**随手挑的颜色）。已记进 `state.md` 的缺口表。 */}
          {/* 导出**当前**这场（T016）。与「删除」同居会话行的判据**同**：它是**对当前会话**的动作
              （不是「切到哪一场」）⇒ 坐在这一行上，不坐进列表的每一行里。

              ⚠️ **视觉同「删除」那笔账**：`DESIGN.md` §4.7.5 的会话管理只写了「新建 / 切换」，
              导出与删除都**没有**样子 ⇒ 取同栏「＋ 新会话」那一档 token（不新增 app 级 CSS）。
              已记进 `state.md` 的缺口表。 */}
          <button
            data-slot="session-export"
            class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
            onClick={() => props.onExportSession?.(props.sessionID)}
          >
            导出
          </button>
          <button
            data-slot="session-delete"
            class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11px] hover:bg-v2-overlay-simple-overlay-hover"
            classList={{
              "text-v2-state-fg-danger": 确认中(),
              "text-v2-text-text-muted": !确认中(),
            }}
            onClick={() => {
              // 第一下只问、不删（不可逆动作 ⇒ 2026-10-07 裁定的就地二次确认）。
              if (!确认中()) {
                set待删(props.sessionID)
                return
              }
              // 第二下：先收起确认态再交出去——不留一个「已确认」的钮给下一场会话。
              set待删(undefined)
              props.onDeleteSession?.(props.sessionID)
            }}
          >
            {确认中() ? "确认删除？" : "删除"}
          </button>
        </div>

        {/* 计划 7：提醒入口。它只在**项目变化**时重取；中栏标记已读后徽标不会立刻更新，
            要等下次重取（已知缺口，计划 8 处理）。 */}
        <Show when={props.提醒入口}>{props.提醒入口}</Show>

        {/* 列表用 `Show`（展开才在 DOM 里），不是 `hidden`——收起时它整段不存在，占位也为零。 */}
        <Show when={展开()}>
          <div data-slot="session-list" class="flex w-full shrink-0 flex-col bg-v2-background-bg-base p-2">
            <For each={可列出的会话(props.data.session)}>
              {(会话) => (
                <button
                  data-slot="session-option"
                  class="flex w-full min-w-0 cursor-pointer items-center rounded-md px-2 py-1 text-start text-[13px] text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover"
                  onClick={() => {
                    // 选中即收起（2026-12-12 用户实报：不收起会让用户误以为还在跳转）。
                    // 先收再交出去：`onSelectSession` 只负责改路由，本组件不重挂
                    // ⇒ 不收这一下，列表会一直停在展开态。
                    set展开(false)
                    props.onSelectSession?.(会话.id)
                  }}
                >
                  <span class="min-w-0 truncate">{会话.title}</span>
                </button>
              )}
            </For>
          </div>
        </Show>

        {/* ① 顶部常驻「常用操作」（FR-002 / T004 📥 ①）。
            ⚠️ 宽度**不用传**：`InstructionCardRow` 自己挂 `ResizeObserver` 量自己
            （`instruction-cards.tsx` 的 `onMount`）——一挂进右栏它就在量了，生产里会真的溢出。
            本组件只负责把它放进 DOM，**不**再转一手宽度（转一手就多一个会漂的来源）。

            `activePrompt` / `onPick` 是 **T004 📥 交来的那一笔**（T009 / FR-007 / §4.7.1）：

            - `onPick`：点一张卡 ⇒ 把**那张卡**的句子填进输入框。走的是**状态机自己那条程序化
              改文的道**——`input.changed` ⇒ `draft.setText`（`machine.ts` 的 `inputChanged`；
              `/` 与 `@` 两个入口用的就是它）。**不**自己拼 `PromptInputV2Prompt` 的 part 形状：
              那是把「一段文字长什么样」在第二处再写一份（`LEARNINGS #002-06`），而 store 的
              `setText` 连游标都替我们摆好了。
            - `activePrompt`：选中态的产源**就是输入框当下的那句话**，不另立一个「点过哪张」的信号
              ——立了就有两处写法在说同一件事，且用户改一个字之后卡还亮着、而输入框里已经不是那张
              卡的句子了。§4.7.1 给的判据本就是**相等**（「输入框里那句话来自这张卡」）。
              ⇒ 它是 `controller.value()`（读 store 的响应式表达式），不是 `createSignal`。
              代价是「一改就掉」——§4.7.1 那句 ⚠️ 点名的就是它，本处按设计原文落地。 */}
        {/* 025 T016（US4）：卡片行与下面的「更多」菜单**互斥**，判据只有一个——有没有轮次。
            新会话（0 轮）还没有「常用」可言，卡片平铺在最顺手的位置；一旦有了轮次，
            那一行常驻卡片就挤占消息流，收进 `session-tools` 右端的「更多」菜单。

            ⚠️ `onPick` 与菜单项共用 `选中常用卡`（`#002-06`：同一个动作只有一处实现）。 */}
        <Show when={轮次().length === 0}>
          <CommonCards cards={props.projection.common} activePrompt={controller.value()} onPick={选中常用卡} />
        </Show>

        {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- 这两条只对 **DOM 元素上的 JSX 事件属性**生效，而 `onClick` 在这里不是「点击动作」、是**观察**（`handleInteraction` 内部只在 `window.getSelection()` 非空时才 `stop()`，即「用户正在选文本 ⇒ 别再抢他的视野」），**没有**可键盘触发的动作，补一个空 `onKeyDown` 只是哄门。上游把同一个回调挂在 `<ScrollView onClick>`（组件）上、经 `{...rest}` 落到 div —— DOM 形状与这里逐字相同，只是 jsx-a11y **看不见跨组件的那一跳**，所以上游不报。我们用的是裸 div，报得对，故按本仓 `oxlint-disable-next-line -- 理由` 的惯例据实标注（`LEARNINGS #001-05` 同族：门的判据要据实，别为了让门闭嘴去改行为）。 */}
        {/* 2026-10-08 用户裁定：内容区左右各留 **16px**（`px-4`）。
            要求原话先给的是 10px（「右栏容器左侧、右侧留出 10px 的空白区域，目前，输出的文字
            紧贴着边缘，十分丑陋」），**同日改口**为 16px（「这里的 10px 还是要调整为 16px」）
            ——10px 那句留着只作来历，别照它改回去。
            贴边的落点就在这一层：`session-turn.css` 的 `[data-component="session-turn"]` 与
            `[data-slot="session-turn-message-content"]` **都没有水平 padding**（整个文件只有
            `padding-top` / `padding-bottom`），滚动区自己此前也是 0 ⇒ 文字一路贴到卡片边。
            同栏的 `session-tools`（`px-3`）与 `session-hero`（`p-3`）是 12px，**不动**
            ——只改坏了的那一层（外科手术）；它们比内容区窄 4px，那是「内容留白」与「工具条
            自身内边距」两件事，不强行拉齐。
            取 `px-4` 而非 `px-[16px]`：16px 正好落在 Tailwind 标度上（根字号 16px ⇒ 1rem），
            与同栏 `px-3` 同一写法；先前那版取字面值是因为 10px **不在**标度上。

            **2026-10-14 用户再加一条**：右侧 16 → **28px**（`pr-7`），左侧不动。右边那条留白
            同时是索引轨站的走廊，而用户实报「短横压住了输入输出的内容」——真栈实测那一刻
            正文右缘与短横左缘**正好相等（间隙 0）**，短横的可点格（16px 宽）还往正文里探 2px。
            加 12px 之后：留白 28px ＋ 短横左缘因缩短（14→9，靠右对齐）右移 5px ⇒ 正文与短横
            之间**恒空 17px**，且与滚动条宽度无关（短横右偏移 = 滚动条宽＋2、正文右缘 =
            盒右 − 滚动条宽 − 28 ⇒ 差恒为 17）。判据在 `e2e/real-stack/session-nav-real.spec.ts`
            的 ①b（量的是「盒右 − 滚动条宽 − 正文右缘 = 28」）。
            ⚠️ 左右**故意不对称**（左 16 / 右 28）：右边多出来的 12px 是给轨让的走廊，不是排版
            偏好，别为了「看着对称」把左边也加上去。 */}
        {/* 这一层包壳是**索引轨的定位上下文**（2026-10-14）：轨 `absolute` 悬在右侧那条留白里
            ——它**不许占会话的宽度**（用户 2026-10-14 定的形态），所以只能浮着，而浮着就得有个
            `relative` 的爹。`min-h-0` / `flex-1` 两件都**必须**从下面的滚动盒上**抄一份过来**：
            滚动盒自己还留着它们（它的类一个都没动），而中间多一层定高 flex 容器之后，高度要
            经它传递；少了 `min-h-0`，内容一长就把整栏顶出去。

            ⚠️ 轨是滚动盒的**兄弟、不是子元素**：放进滚动盒的话，`overflow-y: auto` 会连它一起裁
            （两轴不能一 auto 一 visible ⇒ `overflow-x` 也被算成 auto），那颗往左弹出的面板一出
            盒边就没了。 */}
        <div class="relative flex min-h-0 w-full flex-1 flex-col">
          {/* 两个 ref 都要接：`自动跟随.scrollRef` 是那套自动跟随**自己**的接入口（回调 ref，见
              `滚动盒` 的注释），本组件另外留一份元素给自己量尺寸、找锚点。 */}
          <div
            ref={(元素: HTMLDivElement | undefined) => {
              自动跟随.scrollRef(元素)
              set滚动盒(元素)
            }}
            data-slot="session-turns"
            class="flex min-h-0 w-full flex-1 flex-col overflow-y-auto pl-4 pr-7"
            onScroll={自动跟随.handleScroll}
            onClick={自动跟随.handleInteraction}
          >
            {/* 这一层是**自动跟随的观测面**，与下面那层（修「没有垂直滚动」的）是两件事，别合并。

              `createAutoScroll` 靠 `createResizeObserver(contentRef)` 在**内容长高时**跟到底部，
              而 `ResizeObserver` 观测的是**元素自己的盒子**：本容器是 `flex-1`（高度确定）
              ⇒ 内容长高时**它自己不变**（变的是 `scrollHeight`）⇒ 把 `contentRef` 挂在容器上，
              观测器一次都不会因为内容增长而触发，自动跟随**静默失效**（不报错、不变红）。

              所以中间必须有一个**高度随内容长高**的元素，`contentRef` 挂它。上游同一个原语的挂法
              就是分两处的：`scrollRef` 在滚动根、`contentRef` 在 `[data-timeline-virtual-content]`
              （`message-timeline.tsx` :572 / :1826）。

              `shrink-0` 在这里也不是装饰：它是容器的 flex 项，默认 `flex-shrink: 1` ⇒ 内容超高时
              它会被压到**容器高**，那一瞬间 `contentRef` 的高度不再等于内容高，观测面就失真了
              （同族：`#006-15` 的「格子高 = 容器高 ÷ 条数」正是这么来的）。

              ⚠️ 它**不加** `flex flex-col`：里面那层是有意让 `<For>` 生成的块级 div 自然堆叠的；
              多引入一个 flex 格式化上下文，等于给下面那段注释里已经量过的几何再加一个变量。
              本层对版面无影响（`w-full` 的块级 div 在 `w-full` 的块级父层里，宽度与之前逐字相同）。 */}
            <div ref={自动跟随.contentRef} data-slot="session-turns-content" class="w-full shrink-0">
              {/* 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-9）会话内记忆读取失败：
                  显式提示「读取失败」，绝不显示 0 / 空清单；只是本地提示，不阻塞消息流与输入。 */}
              <Show when={记忆读取失败()}>
                <p
                  data-slot="memory-session-read-failed"
                  role="alert"
                  class="mb-2 text-[12px] text-v2-state-fg-danger"
                >
                  {ALERT_COPY.readFailed}
                </p>
              </Show>
              <For each={轮次()}>
                {(消息) => (
                  /* 这一层 `<div>` **不是装饰**，是修「没有垂直滚动」的那一半（2026-10-08 真栈肉眼报的）。

                   `SessionTurn` 自带两条 CSS（在 `session-ui` 的样式表里，按属性选择器写，不是
                   Tailwind 类，所以从源码里看不见）：

                       [data-component="session-turn"]          { height: 100%; display: flex; … }
                       [data-slot="session-turn-content"]       { height: 100%; overflow-y: auto; … }

                   它的设计前提是**父层高度 auto**：内容把那一层撑开，滚动交给外层。上游两处权威用法
                   都在这个前提下用它——`timeline-playground.stories.tsx` 包一层
                   `<div style={{ width: "100%" }}>`，`enterprise/routes/share/[shareID].tsx` 靠外层
                   `flex flex-col` 的高度 auto。

                   本容器（`flex-1`，高度确定）违背了这个前提：`height:100%` 会解析成**容器全高**
                   ⇒ n 条 turn 的 `flex-basis` 全等 ⇒ 被 flex-shrink 按比例压成 `容器高 / n`。
                   2026-10-08 实测两次，精确吻合：6 条各 **106.17px**（637÷6）、3 条各 **212.33px**
                   （637÷3），而它们的内容真实需要 139 / 340 / 269px。后果有两个，**都不报错**：
                   ① 长回答被压进那一条里、由 `content` 那条 `overflow-y:auto` **在格内滚**；
                   ② 外层 `scrollHeight` 恒等于 `clientHeight` ⇒ **永远不出现滚动条**，且内容叠在一起。
                   用户报的「没有垂直滚动」就是这个——不是滚不动，是**滚动被藏在每一格内部**。

                   包这一层的两个作用，**缺一不可**（实测：只改 `content` 那侧不够，turn 仍被压成
                   `容器高/n`）：① 它的高度是 auto ⇒ 内层 `height:100%` 相对它解析为 auto；
                   ② `shrink-0` 让它自己不被 flex 收缩。撑高一条到 1500px 的对照实测：容器
                   `scrollHeight` 637 → **1876**、`maxScroll` **1239**（精确 = 1876-637）⇒ 真能滚。

                   ⚠️ **要传 `classes`**（2026-10-11 反转，用户报「提交后自己的消息被上一轮的回复挡住
                   一部分」）。先前这里写「实测不需要」——前提是「内容不溢出」；前提已被实测推翻：
                   思考行里那个 `TextReveal`（`travel={25}`）的 `leaving` span **静止态就带**
                   `transform: translateY(25px)`（`ui/components/text-reveal.css`）⇒ 它挂在 track 下方
                   25px，把自己的 `scrollHeight` 从 20 撑到 45（实测 `rev sh=45 ch=20`）；这 25px 在
                   `overflow:visible` 的祖先链上一路落到**本轮自己的**滚动盒（实测
                   `内 sh=143 ch=118 st=25`）⇒ 滚动盒被拉到底，把盒顶那 25px（用户气泡顶边）裁掉
                   （实测气泡 `108..166`、本轮盒顶 `133`，那块屏幕被上一轮占着）。
                   修法取**上游同款中和**——`enterprise/routes/share/[shareID].tsx` 与
                   `session-ui/.../timeline-playground.stories.tsx` 都传 `content: "… !overflow-visible"`：
                   本栏的滚动只由外层 `[data-slot="session-turns"]` 承担。
                   ⚠️ 那个 `!` **不能省**：`session-turn.css` 那条是无层级的，utility 在
                   `@layer utilities` 里，不带 `!important` 压不过它。（同处旧笔记说「带 `!` 的变体
                   查不到」也已过期：实测本仓产物里 `.\!overflow-visible{overflow:visible !important}`
                   **在**——上游那两处把它扫进来了。）

                   ⚠️ 几何判据**单测断不了**（happy-dom 不跑布局，`LEARNINGS #005-07`）——真判据在
                   真栈 E2E：「turn 高度 ≠ 容器高 / 条数」。本处只能断结构。 */
                  <div class="w-full shrink-0">
                    <SessionTurn
                      sessionID={props.sessionID}
                      messageID={消息.id}
                      showReasoningSummaries={props.showReasoningSummaries}
                      classes={{ content: "!overflow-visible" }}
                    >
                      {/* 【保留的定制 · 同步上游时不要丢】（027 T010 / C-UI-4 / C-INJ-7）
                          SessionTurn 的 children 槽：只挂本地 UI（卡片 / 表单 / 提示 / ≤20 字状态），
                          不写入消息历史、不进入 system。 */}
                      <Show
                        when={
                          记忆回合状态()[消息.id] !== undefined ||
                          (记忆卡片归属().get(消息.id)?.length ?? 0) > 0 ||
                          (记忆提示归属().get(消息.id)?.length ?? 0) > 0
                        }
                      >
                        <div data-slot="memory-turn-attachments" class="flex flex-col gap-2 pt-2">
                          <Show when={记忆回合状态()[消息.id]}>
                            {(状态文字) => (
                              <p
                                data-slot="memory-session-status"
                                class="text-[11px] text-v2-text-text-muted"
                              >
                                {状态文字()}
                              </p>
                            )}
                          </Show>
                          <For each={记忆卡片归属().get(消息.id) ?? []}>
                            {(项) => (
                              <Show
                                when={项.conflict}
                                fallback={
                                  <Show
                                    when={记忆编辑中() === 项.proposal.id}
                                    fallback={
                                      <MemoryConfirmCard
                                        proposal={项.proposal}
                                        onConfirm={() => 确认记忆提议(项.proposal, 消息.id)}
                                        onEdit={() => 打开记忆编辑(项.proposal)}
                                        onKeepInProject={() => 留本项目记忆提议(项.proposal, 消息.id)}
                                        onReject={() => 拒绝记忆提议(项.proposal, 消息.id)}
                                      />
                                    }
                                  >
                                    <MemoryForm
                                      mode="edit"
                                      initial={{
                                        kind: 项.proposal.kind,
                                        scope: 项.proposal.scope,
                                        title: 项.proposal.title,
                                        body: 项.proposal.body,
                                      }}
                                      scopeOptions={props.记忆作用域选项}
                                      busy={记忆保存中()}
                                      error={记忆编辑错误()}
                                      onSubmit={(取值) => void 保存记忆编辑(项.proposal, 消息.id, 取值)}
                                      onCancel={取消记忆编辑}
                                    />
                                  </Show>
                                }
                              >
                                {(冲突) => (
                                  <MemoryConflictCard
                                    conflict={冲突()}
                                    onResolve={(选择) =>
                                      解决记忆冲突(冲突(), 项.proposal, 消息.id, 选择)
                                    }
                                  />
                                )}
                              </Show>
                            )}
                          </For>
                          <For each={记忆提示归属().get(消息.id) ?? []}>
                            {(提示) => (
                              <MemoryApplyHint
                                hint={提示}
                                preferenceOff={记忆提示已关闭()}
                                onView={(entryId) => props.onOpenMemoryEntry?.(entryId)}
                                onMute={() => set记忆提示已关闭(true)}
                                api={记忆提示停用接口()}
                                preferences={props.记忆偏好接口}
                              />
                            )}
                          </For>
                        </div>
                      </Show>
                    </SessionTurn>
                  </div>
                )}
              </For>
            </div>
          </div>

          {/* 索引轨（2026-10-14）。`右偏移` ＝ 实量的滚动条宽 ＋ 2px 缝：于是那一列短横整条落在
              内容区右侧那条 **16px** 留白里（`px-4`），既不压滚动条、也不压正文（短横 14/12px <
              16px）。那个 2 是**观感值**（让短横与滚动条之间留一线），量出来的那一半才是硬判据。 */}
          <SessionNav
            轮次={轮次()}
            当前轮id={当前轮()?.id}
            片段={(消息) => props.data.part[消息.id]}
            右偏移={滚动条宽() + 2}
            on选择={选一轮}
          />
        </div>

        {/* 待答的闸门（权限 / 提问）。位置与理由见 prop 上那段注释。 */}
        <Show when={props.dock}>{props.dock}</Show>

        {/* 025 T008：录音期**原地替换**工具条（FR-005）。
            预览带与下面的 `session-tools` 共享同一槽位（输入框正上方、40px 高），二者互斥：
            `recording` / `finalizing` 时工具条**不在 DOM**，其余阶段恢复。几何（输入框上沿不动，
            FR-040）归 T017 真浏览器；组件测试只钉 DOM 结构与 `h-10`。 */}
        <Show when={录音阶段()}>
          {(阶段) => (
            <VoicePreviewStrip
              phase={阶段()}
              stable={语音预览().stable}
              volatile={语音预览().volatile}
              elapsedMs={语音计时()}
              onCancel={语音取消}
            />
          )}
        </Show>

        {/* 025 扩展：收尾后**同一格**换成校对状态（仍在录音阶段时归预览带）。相位由容器
            在终态停两秒后清掉，随后工具条恢复——`checking` 期间工具条不在 DOM，与预览带
            同一条互斥规则（`#002-06`：一个槽位只有一条判据）。 */}
        <Show when={录音阶段() === undefined ? 校对相位() : undefined}>
          {(相位) => <VoiceProofreadStrip phase={相位()} />}
        </Show>

        {/* ③ 输入框正上方那一行：案件项目给**快捷动作**（收口 / 归档 / 刷新索引），
            右端是技能与常用卡片的「更多」入口（2026-12-30：不再横排技能按钮，避免横向滚动条）。

            **2026-11-30 二次裁定（带的样子）**：这一行要与上面「提醒条」
            （`case-alert-entry`：`px-3 py-1 text-[12px] muted`）同一种横带——**上沿、下沿各一条
            `border-border-muted` 线**，自成一带（用户要的是识别度，不是再一条裸行）。
            高度对齐靠**让按钮不带纵向 padding**：带上 `py-1` ＋ 子项行高 18px ⇒ 26px，
            与提醒条的 `py-1 + text-[12px]` 同高；按钮再加 `py-0.5` 会把带顶到 34px。
            按钮多了**换行**（`flex-wrap`）而不是横向滚动，随右栏宽度调整显示；
            「更多」始终贴右，打开向上弹出的纵向技能列表。 */}

        {/* 录音期这一格让给预览带、收尾后让给校对状态带（见上）；`idle` / `error` / 握手前恢复工具条。 */}
        <Show when={!录音阶段() && 校对相位() === undefined}>
          <div
            data-slot="session-tools"
            class="flex w-full shrink-0 flex-wrap items-center gap-1 whitespace-nowrap border-y border-v2-border-border-muted px-3 py-1 text-[12px] text-v2-text-text-muted"
          >
          {/* 固定簇：案件动作（如有）。 */}
          <div data-slot="session-tools-fixed" class="flex min-w-0 flex-wrap items-center gap-1">
            <Show when={props.快捷动作 && props.快捷动作.length > 0 ? props.快捷动作 : undefined}>
              {(动作表) => (
                <div data-component="case-actions" class="flex flex-wrap items-center gap-1">
                  <For each={动作表()}>
                    {(动作) => (
                      <TooltipV2 value={动作.说明} placement="top" gutter={4}>
                        <button
                          data-action={动作.dataAction}
                          aria-label={`${动作.文字}：${动作.说明}`}
                          class="shrink-0 cursor-pointer rounded px-1.5 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
                          onClick={() => {
                            // 只**替换**输入框内容、把焦点交回输入框；不发送（发送仍由民警确认）。
                            草稿操作.setText(动作.话术)
                            controller.restoreFocus()
                          }}
                        >
                          {动作.文字}
                        </button>
                      </TooltipV2>
                    )}
                  </For>
                </div>
              )}
            </Show>
          </div>
          {/* 技能横排在「更多」左侧，按容器宽自适应；放不下的收进右侧「更多」菜单。 */}
          <Show when={更多技能().length > 0 || 卡菜单项们().length > 0}>
            <div
              ref={(元素) => {
                技能栏元素 = 元素
              }}
              data-slot="session-tools-skills"
              class="relative flex min-w-0 flex-1 items-center gap-1"
            >
              <div
                data-slot="session-tools-skill-inline"
                class="flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
              >
                <For each={可见技能()}>{(技能) => 画内联技能(技能)}</For>
              </div>
              <Show when={需更多()}>{画更多菜单()}</Show>
              <div
                ref={(元素) => {
                  技能测量行 = 元素
                }}
                aria-hidden="true"
                class="pointer-events-none invisible absolute top-0 left-0 flex h-0 items-center gap-1 overflow-hidden"
              >
                <For each={更多技能()}>
                  {(技能) => (
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-hidden="true"
                      data-skill-measure={技能.name}
                      class="pointer-events-none inline-flex shrink-0 cursor-default items-center whitespace-nowrap rounded px-1.5 text-[12px]"
                    >
                      {技能.name}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>
          </div>
        </Show>

        {/* Hero 输入：钉在底部（`shrink-0`）——「对话优先」的视觉中心，§4.7.5 的表就这一条。 */}
        <div data-slot="session-hero" class="w-full shrink-0 p-3">
          {/* 底栏那一颗模型钮：**原生口优先**——喂了 `modelControl` 就渲染它，没喂时才退回
              原生件自己那颗平铺的 `PromptInputV2ConfiguredSelect`（`index.tsx:228-244`）。 */}
          <PromptInputV2
            controller={controller}
            modelControl={props.模型控件}
            // 025 T007 起语音钮是工具栏的一根线；2026-12-14 用户要求从动作区**首位**挪到
            // **发送钮左侧**（`trailingActions`，尾部槽自带 18px 间距防误触）。
            // 不通语音时传 `undefined`，原生件不插任何节点（DOM 与加这根线之前逐字相同）。
            // 025 T008：状态换成真状态机的本地镜像（录音中 `aria-pressed` / 停止文案才有牙）。
            trailingActions={
              props.语音可用 ? (
                <VoiceButton
                  state={语音状态()}
                  available
                  disabled={语音被占用()}
                  hint={language.t("voice.capture.busy")}
                  onToggle={() => 语音切换()}
                />
              ) : undefined
            }
            // 编辑器挂上时交给插入队列（T009 的 final 落点）；组合态监听也挂在这个元素上。
            onEditor={(element) => {
              // 校对替换的落点与插入共用同一个元素（`onEditor` 是唯一的编辑器交出点）。
              编辑器 = element
              插入队列.setEditor(element)
              监听组合态(element)
            }}
          />
        </div>
      </div>
    </DataProvider>
  )
}
