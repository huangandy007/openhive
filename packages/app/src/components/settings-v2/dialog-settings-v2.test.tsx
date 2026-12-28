/**
 * 032 T012 真实 `DialogSettings` 页签接线：在完整设置对话框里挂载
 * `SettingsGlossaryTabTrigger` / `SettingsGlossaryTabContent`，验证管理员可见并加载全局词表、
 * 非管理员页签与内容都不出现（不是只单测触发/内容组件本身）。
 *
 * 真实 Provider：LanguageProvider / PlatformProvider / AuthSessionProvider / DialogProvider；
 * 只把与设置页签无关的重型上下文（layout / tabs / server-sync）替换成最小桩，避免拉入路由与
 * 服务端同步整棵树。默认 `createGlossaryApi()` 走全局 fetch 探针，不触网。
 */

import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { DialogProvider, useDialog } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { AuthSessionProvider, type AuthSession } from "@/auth/session-context"
import type { Identity } from "@/auth/gateway"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { setV2Toast, ToastRegion } from "@/utils/toast"
import * as LayoutActual from "@/context/layout"
import * as TabsActual from "@/context/tabs"
import * as ServerSyncActual from "@/context/server-sync"

mock.module("@/context/layout", () => ({
  ...LayoutActual,
  useLayout: () => ({ route: () => ({ type: "home" }) }),
}))
mock.module("@/context/tabs", () => ({
  ...TabsActual,
  useTabs: () => ({ store: [] }),
}))
mock.module("@/context/server-sync", () => ({
  ...ServerSyncActual,
  useServerSync: () => () => ({ session: new Map() }),
}))
mock.module("./general", () => ({ SettingsGeneralV2: () => <div data-slot="stub-general" /> }))
mock.module("../settings-keybinds", () => ({ SettingsKeybinds: () => <div data-slot="stub-shortcuts" /> }))
mock.module("./providers", () => ({ SettingsProvidersV2: () => <div data-slot="stub-providers" /> }))
mock.module("./models", () => ({ SettingsModelsV2: () => <div data-slot="stub-models" /> }))
mock.module("./servers", () => ({ SettingsServersV2: () => <div data-slot="stub-servers" /> }))

const { DialogSettings } = await import("./dialog-settings-v2")

afterAll(() => {
  mock.restore()
})

const 挂过的: Array<() => void> = []

beforeAll(async () => {
  setV2Toast(false)
  await loadLocaleDict("zh")
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  toaster.clear()
})

const 民警: Identity = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  policeNo: "020601",
  name: "张三",
  isAdmin: false,
  mustChangePw: false,
  governance: [],
}
const 管理员: Identity = { ...民警, id: "550e8400-e29b-41d4-a716-446655440001", name: "李四", isAdmin: true }

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

function 触发器() {
  const dialog = useDialog()
  return (
    <button
      type="button"
      data-slot="打开设置"
      onClick={() => void dialog.show(() => <DialogSettings defaultValue="glossary" />)}
    >
      open
    </button>
  )
}

function 挂设置对话框(身份: Identity): HTMLElement {
  const 会话: AuthSession = { identity: 身份, signOut: async () => {} }
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale="zh">
          <AuthSessionProvider value={会话}>
            <DialogProvider>
              <>
                <ToastRegion v2={false} />
                <触发器 />
              </>
            </DialogProvider>
          </AuthSessionProvider>
        </LanguageProvider>
      </PlatformProvider>
    ),
    宿主,
  )
  挂过的.push(() => {
    停()
    宿主.remove()
  })
  return 宿主
}

const 歇一拍 = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

async function 等到(条件: () => boolean, 上限毫秒 = 2000) {
  const 起 = Date.now()
  while (!条件()) {
    if (Date.now() - 起 > 上限毫秒) throw new Error("等到超时")
    await 歇一拍()
  }
}

const 槽 = (名: string) => document.querySelector<HTMLElement>(`[data-slot='${名}']`)

describe("032 DialogSettings 页签接线", () => {
  test("[FR-006][FR-008] 管理员打开真实设置对话框：可见专有名词表页签，默认内容用默认 createGlossaryApi() 加载全局词表", async () => {
    const 原fetch = globalThis.fetch
    const 调用: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      调用.push({ url: String(input), init })
      return new Response(
        JSON.stringify({
          global: ["对话框全局词"],
          limits: { global: 100, termMin: 2, termMax: 30 },
          counts: { global: 1 },
          canManageGlobal: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch
    try {
      const 宿主 = 挂设置对话框(管理员)
      宿主.querySelector<HTMLButtonElement>("[data-slot='打开设置']")?.click()
      await 等到(() => 槽("settings-glossary") !== null)

      const 触发器元素 = document.querySelector<HTMLElement>(
        "[data-slot='tabs-v2-trigger-wrapper'][data-value='glossary']",
      )
      expect(触发器元素 !== null).toBe(true)
      expect(触发器元素?.textContent?.includes(中文词典["settings.glossary.title"])).toBe(true)

      await 等到(() => {
        const 框 = 槽("settings-glossary-terms")
        return 框 instanceof HTMLTextAreaElement && 框.value === "对话框全局词"
      })
      expect(调用.length).toBe(1)
      expect(调用[0]?.url).toBe("/openhive/voice/glossary/global")
      expect(调用[0]?.init?.credentials).toBe("same-origin")
    } finally {
      globalThis.fetch = 原fetch
    }
  })

  test("[FR-006][FR-008] 非管理员打开真实设置对话框：专有名词表页签与内容都不出现", async () => {
    const 宿主 = 挂设置对话框(民警)
    宿主.querySelector<HTMLButtonElement>("[data-slot='打开设置']")?.click()
    await 等到(() => document.querySelector("[data-component='dialog-v2']") !== null)

    expect(document.querySelector("[data-slot='tabs-v2-trigger-wrapper'][data-value='glossary']") === null).toBe(true)
    expect(槽("settings-glossary") === null).toBe(true)
  })
})
