/**
 * 生产总装配层 `NewLayout` 的行为接线测试（026 T016 修复轮 2）。
 *
 * 为什么单独一个文件：`mock.module` 是文件级模块替身，这里要把重壳依赖（Router、各 Provider、
 * 子组件）换成最小替身，只渲染真实的 `NewLayout`，捕获它交给 `WorkspaceEntry` 的 props，
 * 再实际调用 `去会话` 验证「同会话替换 / 跨会话导航＋预填」走的是生产工厂。
 * 这比读源码正则更能钉住「`去会话={去会话}` 被删掉」或「监听没挂」这类装配事故。
 * 注意：`mock.module` 是进程级全局注册（不能用 `mock.restore()` 撤销），多文件同进程跑时
 * 必须给 `bun test` 加 `--isolate`，否则本文件的模块替身会污染后续文件的真实模块导入。
 */
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import type { Component, ParentProps } from "solid-js"
import { render } from "solid-js/web"
import type { WorkspaceEntryProps } from "@/workspace/workspace-entry"
import { 订阅会话输入 } from "@/ai-session/send-to-session"
import { 冲突文件版本, 记冲突文件变化 } from "@/project/conflict-file"
import { setCurrentProject } from "@/project/current-project"

let 当前路径 = "/server/s1/session/sess-a"
const 导航记录: string[] = []
let 导航实现: (路径: string) => void = (路径) => {
  导航记录.push(路径)
  当前路径 = 路径
}
const 监听调用: Array<Record<string, unknown>> = []
let 捕获: ParentProps<WorkspaceEntryProps> | undefined
/** 027 T009：顶栏「我的记忆」入口的接线捕获（mock 不渲染真实顶栏）。 */
let 顶栏捕获: { onOpenMemory?: () => void } | undefined
/** 027 T010：右栏 `AiSessionSlot` 的接线捕获（mock 不渲染真实右栏）。 */
let 右栏捕获:
  | {
      onOpenMemoryPending?: () => void
      onOpenMemoryEntry?: (entryId: string) => void
      memoryApi?: unknown
      memoryScopeOptions?: () => readonly { value: string; label: string }[]
      memoryPreferences?: {
        read?: () => Promise<Record<string, string> | undefined>
        write?: (key: string, value: string) => unknown
      }
    }
  | undefined
let NewLayout: Component<ParentProps>

beforeAll(async () => {
  mock.module("@solidjs/router", () => ({
    useLocation: () => ({
      get pathname() {
        return 当前路径
      },
    }),
    useNavigate: () => (路径: string) => 导航实现(路径),
  }))
  mock.module("@/ai-assets/asset-catalog", () => ({
    createAssetCatalog: () => ({ reload: () => {}, setPageSize: () => {} }),
  }))
  mock.module("@/ai-assets/categories", () => ({
    createAssetCategories: () => ({ reload: () => {} }),
  }))
  mock.module("@/ai-assets/enable-state", () => ({
    createProjectEnablement: () => ({ bind: () => {}, reload: () => {} }),
  }))
  mock.module("@/ai-assets/mcp-capability", () => ({
    createMcpCapability: () => ({}),
  }))
  mock.module("@/ai-assets/preferences-api", () => ({
    PAGE_SIZE_KEY: "pageSize",
    createPreferencesApi: () => ({ read: async () => ({}), write: () => {} }),
  }))
  mock.module("@/ai-session/ai-session-slot", () => ({
    AiSessionSlot: (props: {
      onOpenMemoryPending?: () => void
      onOpenMemoryEntry?: (entryId: string) => void
      memoryApi?: unknown
      memoryScopeOptions?: () => readonly { value: string; label: string }[]
      memoryPreferences?: {
        read?: () => Promise<Record<string, string> | undefined>
        write?: (key: string, value: string) => unknown
      }
    }) => {
      右栏捕获 = props
      return null
    },
  }))
  mock.module("@/ai-session/sidebar-sessions", () => ({ SidebarSessions: () => null }))
  mock.module("@/components/debug-bar", () => ({ DebugBar: () => null }))
  mock.module("@/components/help-button", () => ({ TabsInfoPopup: () => null }))
  mock.module("@/components/titlebar", () => ({ Titlebar: () => null }))
  mock.module("@/context/command", () => ({ useCommand: () => ({ trigger: () => {} }) }))
  mock.module("@/context/layout", () => ({ useLayout: () => ({ route: () => ({ type: "home" }) }) }))
  mock.module("@/context/platform", () => ({ usePlatform: () => ({}) }))
  mock.module("@/governance/console-connected", () => ({
    GovernanceConsoleConnected: (props: ParentProps) => props.children,
  }))
  mock.module("@/center/session-edits-wiring", () => ({
    监听会话改过: (选项: Record<string, unknown>) => {
      监听调用.push(选项)
    },
  }))
  mock.module("@/components/settings-dialog", () => ({ useSettingsDialog: () => () => {} }))
  mock.module("@/project/openhive-file-loader", () => ({ LOAD_PROJECT_FILE: async () => undefined }))
  mock.module("@/project/openhive-file-saver", () => ({ SAVE_PROJECT_FILE: async () => ({ ok: true }) }))
  mock.module("@/project/case-artifact-save", () => ({
    createCaseArtifactSave: () => async () => ({ ok: true }),
  }))
  mock.module("@/project/case-materials-state", () => ({
    createCaseMaterials: () => ({ bind: () => {} }),
  }))
  mock.module("@/center/case-detail-api", () => ({ createCaseDetailApi: () => ({}) }))
  mock.module("@/project/project-data", () => ({ PROJECT_DATA: { list: () => [] } }))
  mock.module("@/topbar/topbar-connected", () => ({
    TopbarConnected: (props: { onOpenMemory?: () => void }) => {
      顶栏捕获 = props
      return null
    },
  }))
  mock.module("@/topbar/titlebar-host", () => ({ useTitlebarHostMount: () => () => null }))
  mock.module("@/utils/toast", () => ({
    setV2Toast: () => {},
    ToastRegion: () => null,
    showToast: () => {},
  }))
  mock.module("@/workspace/workspace-entry", () => ({
    WorkspaceEntry: (props: ParentProps<WorkspaceEntryProps>) => {
      捕获 = props
      return null
    },
  }))
  const mod = (await import("./layout-new")) as { readonly default: Component<ParentProps> }
  NewLayout = mod.default
})

let 卸载: (() => void) | undefined

afterEach(() => {
  卸载?.()
  卸载 = undefined
  document.body.innerHTML = ""
  订阅会话输入(undefined)
  当前路径 = "/server/s1/session/sess-a"
  导航记录.length = 0
  导航实现 = (路径) => {
    导航记录.push(路径)
    当前路径 = 路径
  }
  捕获 = undefined
  顶栏捕获 = undefined
  右栏捕获 = undefined
  监听调用.length = 0
  setCurrentProject(undefined)
})

function 挂布局() {
  const host = document.createElement("div")
  document.body.appendChild(host)
  卸载 = render(() => <NewLayout />, host)
  return host
}

describe("NewLayout 生产装配 · 冲突接线（FR-034、FR-045、FR-047）", () => {
  test("FR-045：挂载即登记唯一的冲突事件消费，并只把根 .conflicts.json 回调交给监听", () => {
    挂布局()
    expect(监听调用.length).toBe(1)
    expect(监听调用[0]?.冲突文件变化).toBe(记冲突文件变化)
    const 起始 = 冲突文件版本()
    ;(监听调用[0]?.冲突文件变化 as (路径: string) => void)(".conflicts.json")
    expect(冲突文件版本()).toBe(起始 + 1)
  })

  test("FR-034：生产 NewLayout 注入的去会话在会话内替换、跨会话导航并预填目标会话", async () => {
    const 写入: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 写入.push({ 文本, 方式 }))

    挂布局()
    expect(捕获 !== undefined).toBe(true)
    const 去会话 = 捕获!.去会话
    expect(typeof 去会话).toBe("function")

    // 同会话：走「替换」写当前输入框，不导航。
    去会话!("冲突 cf-1：我选 ① 以新为准", "sess-a")
    expect(写入).toEqual([{ 文本: "冲突 cf-1：我选 ① 以新为准", 方式: "替换" }])
    expect(导航记录).toEqual([])

    // 跨会话：导航到目标会话地址，导航后右栏排空预填槽。
    去会话!("冲突 cf-2：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）", "sess-b")
    expect(导航记录).toEqual(["/server/s1/session/sess-b"])
    await Promise.resolve()
    expect(写入.length).toBe(2)
    expect(写入[1]).toEqual({
      文本: "冲突 cf-2：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）",
      方式: "替换",
    })
  })

  test("「我的记忆」装配（027 T009）：顶栏 onOpenMemory 把信号置真传进 WorkspaceEntry，onMemoryOpened 清回 false", () => {
    挂布局()
    expect(捕获?.openMemory).toBe(false)

    const 打开记忆 = 顶栏捕获?.onOpenMemory
    expect(typeof 打开记忆).toBe("function")
    打开记忆!()
    // 经 props getter 读到的是入口层信号的最新值（不是一次性的快照）。
    expect(捕获?.openMemory).toBe(true)

    捕获?.onMemoryOpened?.()
    expect(捕获?.openMemory).toBe(false)
  })

  test("「记忆提醒」装配（027 T010）：右栏点击提醒 → 同时置「我的记忆」与待确认信号；清信号复位", () => {
    挂布局()
    expect(捕获?.openMemoryPending).toBe(false)
    // 右栏访问器在生产由 ThreePane 惰性调用；这里手动调一次以捕获 AiSessionSlot 收到的 props。
    捕获?.right?.()
    expect(typeof 右栏捕获?.onOpenMemoryPending).toBe("function")
    expect(右栏捕获?.memoryApi !== undefined).toBe(true)

    右栏捕获!.onOpenMemoryPending!()
    expect(捕获?.openMemory).toBe(true)
    expect(捕获?.openMemoryPending).toBe(true)

    捕获?.onMemoryPendingOpened?.()
    expect(捕获?.openMemoryPending).toBe(false)
    捕获?.onMemoryOpened?.()
    expect(捕获?.openMemory).toBe(false)
  })

  test("「我的记忆」装配（027 T009b）：生产注入 memoryApi（createMemoryApi 实例，读写方法齐全）", () => {
    挂布局()
    expect(捕获?.memoryApi !== undefined).toBe(true)
    expect(typeof 捕获?.memoryApi?.overview).toBe("function")
    expect(typeof 捕获?.memoryApi?.listEntries).toBe("function")
    expect(typeof 捕获?.memoryApi?.createEntry).toBe("function")
    expect(typeof 捕获?.memoryApi?.updateEntry).toBe("function")
    // 【保留的定制 · 同步上游时不要丢】（027 T017）辅助视图与导出入口走同一份注入实例；
    // 工作足迹关闭开关的偏好客户端也由生产装配层注入（C-UI-7）。
    expect(typeof 捕获?.memoryApi?.footprint).toBe("function")
    expect(typeof 捕获?.memoryApi?.tidySuggest).toBe("function")
    expect(typeof 捕获?.memoryApi?.checkup).toBe("function")
    expect(typeof 捕获?.memoryApi?.validateImport).toBe("function")
    expect(typeof 捕获?.memoryApi?.commitImport).toBe("function")
    expect(typeof 捕获?.memoryApi?.exportArchive).toBe("function")
    expect(捕获?.memoryPreferences !== undefined).toBe(true)
    expect(typeof 捕获?.memoryPreferences?.read).toBe("function")
    expect(typeof 捕获?.memoryPreferences?.write).toBe("function")
  })

  test("「我的记忆」装配（027 T010 修复轮 1）：作用域选项随当前项目变化，偏好接口真实注入", () => {
    挂布局()
    捕获?.right?.()
    expect(typeof 右栏捕获?.memoryScopeOptions).toBe("function")
    expect(右栏捕获!.memoryScopeOptions!()).toEqual([{ value: "global", label: "全局（所有项目）" }])

    setCurrentProject({ id: "p-77", name: "甲项目" })
    expect(右栏捕获!.memoryScopeOptions!()).toEqual([
      { value: "global", label: "全局（所有项目）" },
      { value: "project:p-77", label: "具体项目" },
    ])
    expect(typeof 右栏捕获?.memoryPreferences?.read).toBe("function")
    expect(typeof 右栏捕获?.memoryPreferences?.write).toBe("function")
  })

  test("「我的记忆」装配（027 T010 修复轮 1）：查看条目带 entryId 跳转，消费后清信号；再次入口清旧焦点", () => {
    挂布局()
    捕获?.right?.()
    expect(typeof 右栏捕获?.onOpenMemoryEntry).toBe("function")

    右栏捕获!.onOpenMemoryEntry!("pm_focus_1")
    expect(捕获?.openMemory).toBe(true)
    expect(捕获?.openMemoryEntry).toBe("pm_focus_1")

    捕获?.onMemoryEntryOpened?.()
    expect(捕获?.openMemoryEntry === null).toBe(true)

    // 下一次从顶栏打开「我的记忆」必须清掉遗留焦点（不能再次高亮旧条目）。
    右栏捕获!.onOpenMemoryEntry!("pm_focus_2")
    顶栏捕获!.onOpenMemory!()
    expect(捕获?.openMemoryEntry === null).toBe(true)

    // 从提醒进入待确认区同样不带旧焦点。
    右栏捕获!.onOpenMemoryEntry!("pm_focus_3")
    右栏捕获!.onOpenMemoryPending!()
    expect(捕获?.openMemoryEntry === null).toBe(true)
    expect(捕获?.openMemoryPending).toBe(true)
  })
})
