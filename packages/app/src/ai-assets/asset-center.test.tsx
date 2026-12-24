/**
 * 中栏（T017 / 需求 6）：只钉两件本层负责的事——
 * **取数失败要看得见**，以及**页码条跟着数据源走**（没有数据源时不出现）。
 *
 * 其余行为（搜索词、详情盖层、焦点归还）由 `asset-grid` / `asset-detail` 各自的用例守着；
 * 查询组装与「条件变了回第 1 页」由 `asset-catalog.test.ts` 钉。
 */

import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import { AssetCenter } from "./asset-center"
import type { AssetCatalog } from "./asset-catalog"
import type { UsageStats } from "./asset-catalog-api"
import type { 内容补丁 } from "./content-api"
import type { ProjectEnablement } from "./enable-state"
import { createAssetFilter, 兜底分类ID } from "./filter"

if (!("ResizeObserver" in globalThis)) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

/** 手造一份数据源：只有本层读到的那几个信号 ＋ 回调记录。 */
function 数据源(over: Partial<{
  assets: readonly AssetMetadata[]
  total: number
  page: number
  pageSize: number
  error: string | undefined
  categoryNames: Readonly<Record<string, string>>
  /** 本页里我收藏过的（2026-10-29）。 */
  favorited: readonly string[]
  /** 正在写收藏的那个 id。 */
  favoriteBusy: string | undefined
  /** 最近 N 天的使用聚合（2026-10-29）；省略 = 服务端没给。 */
  usage: UsageStats | undefined
}> = {}): AssetCatalog & {
  翻页: number[]
  改条数: number[]
  查询: unknown[]
  收藏请求: Array<{ readonly assetId: string; readonly favorited: boolean }>
  改清单: (rows: readonly AssetMetadata[]) => void
  改错误: (reason: string | undefined) => void
} {
  const [清单, set清单] = createSignal(over.assets ?? [])
  const [总数] = createSignal(over.total ?? 0)
  const [页码, set页码] = createSignal(over.page ?? 1)
  const [每页, set每页] = createSignal(over.pageSize ?? 20)
  const [分类名] = createSignal(over.categoryNames ?? {})
  const [错误, set错误] = createSignal(over.error)
  const [收藏] = createSignal<ReadonlySet<string>>(new Set(over.favorited ?? []))
  const [收藏中] = createSignal(over.favoriteBusy)
  const [用量] = createSignal(over.usage)
  const 翻页: number[] = []
  const 改条数: number[] = []
  const 查询: unknown[] = []
  const 收藏请求: Array<{ readonly assetId: string; readonly favorited: boolean }> = []
  return {
    assets: 清单,
    total: 总数,
    page: 页码,
    pageSize: 每页,
    categoryNames: 分类名,
    error: 错误,
    usage: () => 用量(),
    favorited: 收藏,
    favoriteBusy: 收藏中,
    setFavorite: (assetId, favorited) => void 收藏请求.push({ assetId, favorited }),
    // 2026-10-31 内容编辑：本夹具不覆盖保存流程（`asset-catalog.test.ts` 守着）。
    writable: () => new Set<string>(),
    saveContent: async () => undefined,
    applyAsset: () => {},
    // 2026-11-01 版本迭代：本夹具不覆盖迭代流程（`asset-catalog.test.ts` 守着）。
    startIteration: async () => ({ ok: false, message: "本夹具不覆盖迭代" }),
    submitIteration: async () => "本夹具不覆盖迭代",
    abortIteration: async () => "本夹具不覆盖迭代",
    iterationBusy: () => undefined,
    改清单: set清单,
    改错误: set错误,
    收藏请求,
    load: (query) => void 查询.push(query),
    goPage: (page) => {
      翻页.push(page)
      set页码(page)
    },
    setPageSize: (size) => {
      改条数.push(size)
      set每页(size)
    },
    reload: () => {},
    翻页,
    改条数,
    查询,
  }
}

function 挂(catalog: AssetCatalog | undefined, filter = createAssetFilter()) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const dispose = render(() => <AssetCenter filter={filter} catalog={catalog} />, host)
  return {
    host,
    卸: () => {
      dispose()
      host.remove()
    },
  }
}

describe("AssetCenter · 取数失败", () => {
  test("没有失败 ⇒ 不挂提示条", () => {
    const { host, 卸 } = 挂(数据源())
    try {
      expect(host.querySelector('[data-slot="asset-load-error"]')).toBeNull()
    } finally {
      卸()
    }
  })

  test("有失败原因 ⇒ 提示条可见，且文案是原因本身", () => {
    const { host, 卸 } = 挂(数据源({ error: "连接服务失败，请检查网络后重试" }))
    try {
      const 条 = host.querySelector('[data-slot="asset-load-error"]')
      expect(条).not.toBeNull()
      expect(条?.getAttribute("role")).toBe("alert")
      expect(条?.textContent).toContain("连接服务失败")
    } finally {
      卸()
    }
  })

  test("没有数据源（组件测试 / storybook）⇒ 不挂提示条、不挂页码条", () => {
    const { host, 卸 } = 挂(undefined)
    try {
      expect(host.querySelector('[data-slot="asset-load-error"]')).toBeNull()
      expect(host.querySelector('[data-slot="asset-pager"]')).toBeNull()
    } finally {
      卸()
    }
  })
})

describe("AssetCenter · 页码条", () => {
  test("总数 0 ⇒ 不挂页码条（空态只留一句「没有符合条件的资产」）", () => {
    const { host, 卸 } = 挂(数据源({ total: 0 }))
    try {
      expect(host.querySelector('[data-slot="asset-pager"]')).toBeNull()
    } finally {
      卸()
    }
  })

  test("有数据 ⇒ 页码条显示总数；点下一页走数据源", () => {
    const 源 = 数据源({ total: 25, page: 1, pageSize: 20 })
    const { host, 卸 } = 挂(源)
    try {
      expect(host.querySelector('[data-slot="asset-pager-total"]')?.textContent).toContain("25")
      host.querySelector<HTMLButtonElement>('[data-slot="asset-pager-next"]')?.click()
      expect(源.翻页).toEqual([2])
    } finally {
      卸()
    }
  })

  test("挂载时把左栏三组 ＋ 搜索词交给数据源（查询组装只在这一层）", () => {
    const 源 = 数据源({ total: 1 })
    const { 卸 } = 挂(源)
    try {
      expect(源.查询.at(0)).toEqual({
        type: "skill",
        spaces: ["global", "department", "targeted", "personal"],
        category: undefined,
        q: "",
      })
    } finally {
      卸()
    }
  })
})

describe("AssetCenter · 「其他」桶标原分类（需求 2）", () => {
  const 资产 = (id: string, category: string): AssetMetadata => ({
    id,
    name: `资产${id}`,
    type: "skill",
    description: "",
    summary: "",
    precautions: "",
    icon: "skill",
    category,
    tags: [],
    ownerId: "u-1",
    ownerName: "甲民警",
    department: "经侦支队",
    visibility: "global",
    version: 1,
    status: "published",
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1,
    updatedAt: 1,
    publishedAt: 1,
    archivedAt: null,
    iterationNote: "",
    iterationWorkspace: null,
    siteId: null,
  })

  const 选择 = (category: string) => {
    const filter = createAssetFilter()
    filter.selectCategory(category)
    return filter
  }

  test("「其他」模式：名字取服务端的 categoryNames（含停用分类）；查不到退回 id", () => {
    const 源 = 数据源({
      assets: [资产("a", "supervision"), 资产("b", "ghost-category")],
      total: 2,
      categoryNames: { supervision: "督导考核（已停用）" },
    })
    const { host, 卸 } = 挂(源, 选择(兜底分类ID))
    try {
      const 徽章 = [...host.querySelectorAll<HTMLElement>('[data-slot="asset-card-category"]')]
      expect(徽章.map((el) => el.textContent)).toEqual(["原分类：督导考核（已停用）", "原分类：ghost-category"])
      // 查询进的是保留值：服务端据此翻成「分类不在启用清单里」。
      expect(源.查询.at(0)).toMatchObject({ category: "__other__" })
    } finally {
      卸()
    }
  })

  test("不按分类收窄 / 选了真实分类 ⇒ 一枚都不画（它只在兜底桶里出现）", () => {
    const 源 = 数据源({ assets: [资产("a", "intelligence")], total: 1, categoryNames: { intelligence: "情报研判" } })
    for (const filter of [createAssetFilter(), 选择("intelligence")]) {
      const { host, 卸 } = 挂(源, filter)
      try {
        // 断言写布尔值而不是 `toBeNull()`：真红了的时候，bun 会去序列化 happy-dom 的 DOM 节点，
        // 节点带环形引用（parentNode / ownerDocument），打印 diff 直接把堆爆掉（实测 16GiB 分配失败），
        // 用例看起来是「挂死」而不是「红」。布尔值失败只打印 false。
        expect(host.querySelector('[data-slot="asset-card-category"]') === null).toBe(true)
      } finally {
        卸()
      }
    }
  })
})

/**
 * 项目级启用（2026-10-27 / Task 7）：中栏只做三件事——**把集合标到卡上、把上限/错误说出来、
 * 把开关交给 `ProjectEnablement`**。服务端权威与竞态丢弃在 `enable-state.test.ts` 守，这里钉接线。
 *
 * `enablement` 省略时整块形态与加它之前逐字相同（不画计数条、卡片不带启用按钮）——那是老用例
 * 仍然要绿的前提。
 */
describe("AssetCenter · 项目级启用（2026-10-27）", () => {
  const 启用资产 = (id: string): AssetMetadata => ({
    id,
    name: `资产${id}`,
    type: "skill",
    description: "",
    summary: "",
    precautions: "",
    icon: "skill",
    category: "intelligence",
    tags: [],
    ownerId: "u-1",
    ownerName: "甲民警",
    department: "经侦支队",
    visibility: "global",
    version: 1,
    status: "published",
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1,
    updatedAt: 1,
    publishedAt: 1,
    archivedAt: null,
    iterationNote: "",
    iterationWorkspace: null,
    siteId: null,
  })

  /**
   * 启用状态替身：**未提供的成员给空实现**（brief 的口径）。`{ projectId: undefined }` 按「没给」
   * 处理 ⇒ 落到空实现 `() => undefined`，正是「还没选项目」。
   */
  function 假启用(over: Partial<ProjectEnablement> = {}): ProjectEnablement {
    const 空 = () => undefined
    return {
      projectId: over.projectId ?? 空,
      enabled: over.enabled ?? (() => new Set<string>()),
      enabledCount: over.enabledCount ?? (() => 0),
      limit: over.limit ?? (() => 20),
      auto: over.auto ?? (() => new Set<string>()),
      // 需求 5a：默认「开」与服务端同口径（无行 = 开）。用例要测关闭态就显式传 false。
      autoDelivery: over.autoDelivery ?? (() => true),
      // 2026-11-15 裁定：默认「可管理」（属主视角），只读用例显式传 `() => false`。
      canManage: over.canManage ?? (() => true),
      autoDeliveryBusy: over.autoDeliveryBusy ?? (() => false),
      setAutoDelivery: over.setAutoDelivery ?? (() => {}),
      error: over.error ?? 空,
      busy: over.busy ?? 空,
      skills: over.skills ?? 空,
      shadowed: over.shadowed ?? 空,
      // 中栏不看这个字段，但接口上是必填：「这次读到底了没有」是面板三态判据（终审 I2）。
      readDone: over.readDone ?? (() => true),
      // 021：本组不看这两项，补默认值只为满足形状。
      usage: over.usage ?? (() => ({})),
      recordSkillUse: over.recordSkillUse ?? (() => {}),
      bind: over.bind ?? (() => {}),
      toggle: over.toggle ?? (() => {}),
      reload: over.reload ?? (() => {}),
    }
  }

  /** 中栏夹具：默认两张卡（a1 / a2），数据源走本文件既有的 `数据源` 替身。 */
  function 挂中栏(over: { enablement?: ProjectEnablement; catalog?: AssetCatalog } = {}) {
    const 源 = over.catalog ?? 数据源({ assets: [启用资产("a1"), 启用资产("a2")], total: 2 })
    const host = document.createElement("div")
    document.body.appendChild(host)
    const dispose = render(
      () => <AssetCenter filter={createAssetFilter()} catalog={源} enablement={over.enablement} />,
      host,
    )
    return {
      host,
      卸: () => {
        dispose()
        host.remove()
      },
    }
  }

  test("没有项目：卡片上的启用按钮禁用，提示先选项目", async () => {
    const 假 = 假启用({ projectId: undefined })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 按钮 = host.querySelector<HTMLButtonElement>('[data-slot="asset-card-enable"]')!
      expect(按钮.disabled).toBe(true)
      expect(按钮.title).toContain("选择项目")
      // 没项目时整条计数都不该出现（布尔断言，避开 `#009-01`）
      expect(host.querySelector('[data-slot="asset-enable-count"]') === null).toBe(true)
    } finally {
      卸()
    }
  })

  test("有项目：顶部显示「已启用 3/20」，卡片按集合标已启用", async () => {
    // ⚠️ `enabledCount` 故意与 `enabled().size` 不等（3 vs 1）：相等的话把计数行换成 `enabled().size`
    // 也全绿，「一律用 enabledCount」就没被钉住（`#005-18` 默认值满足断言）。
    const 假 = 假启用({ projectId: () => "p1", enabled: () => new Set(["a1"]), enabledCount: () => 3, limit: () => 20 })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      expect(host.querySelector('[data-slot="asset-enable-count"]')!.textContent).toContain("已启用 3/20")
      expect(host.querySelector('[data-asset-id="a1"] [data-slot="asset-card-enable"]')!.getAttribute("aria-pressed")).toBe(
        "true",
      )
    } finally {
      卸()
    }
  })

  test("达到上限：未启用的卡片按钮禁用并提示先停用", async () => {
    const 假 = 假启用({
      projectId: () => "p1",
      enabled: () => new Set(["a1"]),
      enabledCount: () => 20,
      limit: () => 20,
    })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 按钮 = host.querySelector<HTMLButtonElement>('[data-asset-id="a2"] [data-slot="asset-card-enable"]')!
      expect(按钮.disabled).toBe(true)
      expect(按钮.title).toContain("停用")
      // ⚠️ 达上限时**已启用**的那张必须仍可点「停用」，否则 20/20 时用户一个也停不掉（2026-10-27 实现者提出的坑）
      const 已启用的 = host.querySelector<HTMLButtonElement>('[data-asset-id="a1"] [data-slot="asset-card-enable"]')!
      expect(已启用的.disabled).toBe(false)
    } finally {
      卸()
    }
  })

  // 2026-11-15 裁定：共享项目里只有属主能启用/停用、改自动送达。成员拿到 `canManage=false` 时，
  // 两处入口都必须**置灰并说明原因**——置灰只是省一次必然 403 的往返，不是权限本身
  // （服务端 `handleToggle` / `handleAutoDelivery` 各自还有一道属主闸）。
  test("成员视角（canManage=false）：启用按钮与自动送达开关都禁用，并说明只有属主能改", async () => {
    const 假 = 假启用({ projectId: () => "p1", canManage: () => false })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 启用 = host.querySelector<HTMLButtonElement>('[data-asset-id="a1"] [data-slot="asset-card-enable"]')!
      expect(启用.disabled).toBe(true)
      expect(启用.title).toContain("属主")
      // 只读不是「看不见」：计数条仍要在，成员要能知道本项目启用了几个。
      expect(host.querySelector('[data-slot="asset-enable-count"]')!.textContent).toContain("已启用 0/20")
      const 开关 = host.querySelector<HTMLButtonElement>('[data-slot="asset-auto-delivery"]')!
      expect(开关.disabled).toBe(true)
      expect(开关.title).toContain("属主")
    } finally {
      卸()
    }
  })

  test("busy 只禁那一张：busyId 对得上才转忙", async () => {
    const 假 = 假启用({ projectId: () => "p1", busy: () => "a2" })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 别的 = host.querySelector<HTMLButtonElement>('[data-asset-id="a1"] [data-slot="asset-card-enable"]')!
      const 忙的 = host.querySelector<HTMLButtonElement>('[data-asset-id="a2"] [data-slot="asset-card-enable"]')!
      expect(别的.disabled).toBe(false)
      expect(忙的.disabled).toBe(true)
      expect(忙的.title).toContain("正在切换")
    } finally {
      卸()
    }
  })

  test("错误如实显示，不当成「没有错误」", async () => {
    const 假 = 假启用({ projectId: () => "p1", error: () => "每个项目最多启用 20 个 skill，请先停用一个" })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      expect(host.querySelector('[data-slot="asset-enable-error"]')!.textContent).toContain("最多启用 20")
    } finally {
      卸()
    }
  })

  /**
   * 自动送达（需求 5a）：中栏只做两件接线——**把自动名单标到卡上**、**把一键开关交回去**。
   * 开关的竞态与失败处理在 `enable-state.test.tsx` 守着；这里钉「点了真的会发」。
   *
   * 嵌套在本 describe 里只是为了让 `假启用 / 挂中栏` 这两个夹具够得着；用例名已写明是哪一块。
   */
  describe("自动送达（需求 5a）", () => {
  test("有项目：开关显示「自动送达：开」，点一下请求关闭", () => {
    const 请求: boolean[] = []
    const 假 = 假启用({ projectId: () => "p1", setAutoDelivery: (enabled) => 请求.push(enabled) })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 开关 = host.querySelector<HTMLButtonElement>('[data-slot="asset-auto-delivery"]')!
      expect(开关.textContent?.trim()).toBe("自动送达：开")
      expect(开关.getAttribute("aria-pressed")).toBe("true")
      开关.click()
      expect(请求).toEqual([false])
    } finally {
      卸()
    }
  })

  test("已关闭：显示「关」，点一下请求打开", () => {
    const 请求: boolean[] = []
    const 假 = 假启用({
      projectId: () => "p1",
      autoDelivery: () => false,
      setAutoDelivery: (enabled) => 请求.push(enabled),
    })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 开关 = host.querySelector<HTMLButtonElement>('[data-slot="asset-auto-delivery"]')!
      expect(开关.textContent?.trim()).toBe("自动送达：关")
      expect(开关.getAttribute("aria-pressed")).toBe("false")
      开关.click()
      expect(请求).toEqual([true])
    } finally {
      卸()
    }
  })

  test("开关忙时禁用（避免连点发出互相打架的两趟）", () => {
    const 假 = 假启用({ projectId: () => "p1", autoDeliveryBusy: () => true })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      const 开关 = host.querySelector<HTMLButtonElement>('[data-slot="asset-auto-delivery"]')!
      expect(开关.disabled).toBe(true)
      expect(开关.getAttribute("aria-busy")).toBe("true")
    } finally {
      卸()
    }
  })

  test("自动送达的卡片带「自动」标记，别的不带", () => {
    const 假 = 假启用({ projectId: () => "p1", auto: () => new Set(["a1"]) })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      expect(host.querySelector('[data-asset-id="a1"] [data-slot="asset-card-auto"]')?.textContent).toBe("自动")
      // 布尔断言避开 `#009-01`
      expect(host.querySelector('[data-asset-id="a2"] [data-slot="asset-card-auto"]') === null).toBe(true)
    } finally {
      卸()
    }
  })

  test("没有项目：开关整块不出现（与计数条同一条规矩）", () => {
    const 假 = 假启用({ projectId: undefined })
    const { host, 卸 } = 挂中栏({ enablement: 假 })
    try {
      expect(host.querySelector('[data-slot="asset-auto-delivery"]') === null).toBe(true)
    } finally {
      卸()
    }
  })
})
})

const 资产 = (id: string): AssetMetadata => ({
  id,
  name: `资产${id}`,
  type: "skill",
  description: "",
  summary: "",
  precautions: "",
  icon: "skill",
  category: "intelligence",
  tags: [],
  ownerId: "u-1",
  ownerName: "甲民警",
  department: "经侦支队",
  visibility: "global",
  version: 1,
  status: "published",
  favoriteCount: 0,
  usageCount: 0,
  rating: 0,
  ratingCount: 0,
  feedbackCount: 0,
  createdAt: 1,
  updatedAt: 1,
  publishedAt: 1,
  archivedAt: null,
  iterationNote: "",
  iterationWorkspace: null,
  siteId: null,
})

const 开卡 = (host: HTMLElement, id: string) => {
  const 卡 = host.querySelector<HTMLElement>(`[data-asset-id="${id}"] [data-slot="asset-card-open"]`)
  if (!卡) throw new Error(`没有 ${id} 这张卡`)
  卡.click()
}

describe("中栏 · 收藏（2026-10-29）", () => {
  const 收藏按钮 = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="asset-detail-favorite"]')

  // ⚠️ 「没有数据源 ⇒ 不渲染收藏按钮」在这里**测不到**：没有数据源就没有卡片，详情根本打不开。
  // 那条接线是纵深防御，不拿一个永远成立的空断言假装覆盖（`#005-18`）。
  test("打开详情 ⇒ 收藏按钮在", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1 })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      expect(收藏按钮(host) !== null).toBe(true)
    } finally {
      卸()
    }
  })

  test("没收藏 ⇒ 点它请求「收藏」（目标态 true）", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1 })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      const 按钮 = 收藏按钮(host)
      if (!按钮) throw new Error("详情里没有收藏按钮")
      expect(按钮.textContent?.trim()).toBe("收藏")
      按钮.click()
      expect(源.收藏请求).toEqual([{ assetId: "a1", favorited: true }])
    } finally {
      卸()
    }
  })

  test("已收藏 ⇒ 显示「已收藏」，点它请求取消（目标态 false）", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1, favorited: ["a1"] })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      const 按钮 = 收藏按钮(host)
      if (!按钮) throw new Error("详情里没有收藏按钮")
      expect(按钮.textContent?.trim()).toBe("已收藏")
      按钮.click()
      expect(源.收藏请求).toEqual([{ assetId: "a1", favorited: false }])
    } finally {
      卸()
    }
  })

  test("在写收藏时按钮禁用（连点会发出互相打架的两趟）", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1, favoriteBusy: "a1" })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      const 按钮 = 收藏按钮(host)
      if (!按钮) throw new Error("详情里没有收藏按钮")
      expect(按钮.disabled).toBe(true)
    } finally {
      卸()
    }
  })

  test("「N 人收藏」读数据源里的现行行：写完回包换了计数，详情就地跟着变", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1 })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      const 计数 = () => host.querySelector('[data-slot="asset-detail-favorites"]')?.textContent
      expect(计数()).toBe("0 人收藏")

      // 服务端回来的新行（`setFavorite` 成功之后数据源就是这么改的）。
      源.改清单([{ ...资产("a1"), favoriteCount: 7 }])
      expect(计数()).toBe("7 人收藏")
    } finally {
      卸()
    }
  })

  /**
   * 失败必须在**详情里**看得见（2026-10-29，用户实报「点收藏没反应」）。
   *
   * 根因是浏览区那两条横幅在详情打开时是 `hidden` 的：数据源把原因写进 `error()`，用户却在
   * 详情里什么也看不到。这条钉的是 `AssetCenter` **把 `error()` 传进详情**这件事本身——
   * 只把 `AssetDetail` 自己的告警画对（`asset-detail.test.tsx` 那条）不覆盖这一层。
   */
  test("收藏失败 ⇒ 详情头部出现那条原因，不是只在隐藏的浏览区里", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1 })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      expect(host.querySelector('[data-slot="asset-detail-error"]') === null).toBe(true)

      源.改错误("收藏失败，请检查网络后重试")

      const 条 = host.querySelector<HTMLElement>('[data-slot="asset-detail-error"]')
      if (!条) throw new Error("收藏失败了，详情里却没有提示")
      expect(条.getAttribute("role")).toBe("alert")
      expect(条.textContent?.trim()).toBe("收藏失败，请检查网络后重试")
      // 在详情头部里，而不是在被 `hidden` 掉的浏览区里。
      expect(host.querySelector('[data-slot="asset-detail-header"]')?.contains(条) === true).toBe(true)
    } finally {
      卸()
    }
  })
})

/**
 * 内容编辑接线的最后一环（2026-10-31）：`asset-detail` 的编辑态由自己的用例守着、
 * `asset-catalog` 的 `saveContent` 由数据层用例守着；把两者连起来的 `asset-center.tsx`
 * 那两行（`canWrite=` / `onSaveContent=`）没有用例就会静默漏掉——删掉它们，本层其他用例照绿，
 * 而用户看到的编辑按钮整块消失（与 2026-10-29 的 `usage` 接线同一个坑）。
 */
describe("中栏 · 内容编辑接线（2026-10-31）", () => {
  const 编辑按钮 = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="asset-detail-edit"]')

  test("数据源没说我有 write ⇒ 详情里没有编辑按钮", () => {
    const 源 = 数据源({ assets: [资产("a1")], total: 1 })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      expect(编辑按钮(host) === null).toBe(true)
    } finally {
      卸()
    }
  })

  test("数据源说我有 write ⇒ 详情里有编辑按钮", () => {
    const 源 = { ...数据源({ assets: [资产("a1")], total: 1 }), writable: () => new Set(["a1"]) }
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      expect(编辑按钮(host) !== null).toBe(true)
    } finally {
      卸()
    }
  })

  test("保存成功 ⇒ patch 送 saveContent，回包经 applyAsset 落回清单，详情就地显示新正文", async () => {
    const 基础 = 数据源({ assets: [资产("a1")], total: 1 })
    const 送出: Array<{ readonly assetId: string; readonly patch: 内容补丁 }> = []
    const 源 = {
      ...基础,
      writable: () => new Set(["a1"]),
      saveContent: async (assetId: string, patch: 内容补丁) => {
        送出.push({ assetId, patch })
        return { ...资产("a1"), description: "改好的正文" }
      },
      applyAsset: (asset: AssetMetadata) => 基础.改清单([asset]),
    }
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      const 按钮 = 编辑按钮(host)
      if (!按钮) throw new Error("有 write 权限却没有编辑按钮")
      按钮.click()
      const 框 = host.querySelector<HTMLTextAreaElement>('[data-slot="asset-detail-editor"]')
      if (!框) throw new Error("点开编辑却没有输入框")
      框.value = "改好的正文"
      框.dispatchEvent(new Event("input", { bubbles: true }))
      host.querySelector<HTMLButtonElement>('[data-slot="asset-detail-save"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(送出).toEqual([{ assetId: "a1", patch: { description: "改好的正文" } }])
      // 保存成功后退出编辑态，正文取自 `applyAsset` 落回清单的那一行。
      expect(host.querySelector('[data-slot="asset-detail-editor"]') === null).toBe(true)
      expect(host.querySelector('[data-slot="asset-detail-description"]')?.textContent).toBe("改好的正文")
    } finally {
      卸()
    }
  })
})

/**
 * 用量接线的最后一环（2026-10-29 终审 I-1）：`asset-catalog-api` 管解析、
 * `asset-catalog` 管信号、`asset-detail` 管渲染，三者各自都有用例；把它们连起来的
 * `asset-center.tsx` 那一行 `usage={props.catalog?.usage()}` 曾经没有任何用例守着——
 * 抹掉它，本层全部用例照绿，而用户看到的「使用记录」整条静默消失。
 */
describe("中栏 · 使用记录接线（2026-10-29）", () => {
  test("卡片上直接显示使用次数（不进详情页也看得见）", () => {
    const 源 = 数据源({
      assets: [{ ...资产("a1"), favoriteCount: 3 }],
      total: 1,
      usage: { days: 30, stats: { a1: { users: 3, calls: 12 } } },
    })
    const { host, 卸 } = 挂(源)
    try {
      // ⚠️ 点开详情**之前**断言：要的就是「不进详情页也看得见」；详情还开着的话，
      // 卡片统计消失也会被下面的断言漏掉（`#005-18`）。
      expect(host.querySelector('[data-slot="asset-detail-usage"]') === null).toBe(true)
      const 统计块 = host.querySelector<HTMLElement>('[data-asset-id="a1"] [data-slot="asset-card-meta"]')
      if (!统计块) throw new Error("卡片上没有统计块")
      expect(host.querySelector('[data-asset-id="a1"] [data-slot="asset-card-meta-usage"]')?.textContent?.trim()).toBe(
        "12次",
      )
      // 卡片写短文案「12次」，不是详情页那串长文案。
      expect(统计块.getAttribute("title")).toBe("收藏：3 人；使用：最近 30 天 · 3 人用过 · 共 12 次")
    } finally {
      卸()
    }
  })

  test("数据源给了用量 ⇒ 详情里就是那串文案（天数也取数据源的值）", () => {
    const 源 = 数据源({
      assets: [资产("a1")],
      total: 1,
      usage: { days: 7, stats: { a1: { users: 2, calls: 5 } } },
    })
    const { host, 卸 } = 挂(源)
    try {
      开卡(host, "a1")
      // 先钉「详情真的开了」与「画的是这份资产」：否则下面「找不到 usage 元素」也会绿（#005-18）。
      expect(host.querySelector('[data-slot="asset-detail-name"]')?.textContent?.trim()).toBe("资产a1")
      const 用量 = host.querySelector<HTMLElement>('[data-slot="asset-detail-usage"]')
      if (!用量) throw new Error("详情里没有使用记录这一项")
      expect(用量.textContent?.trim()).toBe("最近 7 天 · 2 人用过 · 共 5 次")
    } finally {
      卸()
    }
  })
})

describe("AssetCenter · MCP 连接（2026-11-02 设计 §3.1.2）", () => {
  const mcp资产: AssetMetadata = {
    id: "m1",
    name: "资金查询 MCP",
    type: "mcp",
    description: "按账户查流水",
    summary: "",
    precautions: "",
    icon: "mcp",
    category: "intelligence",
    tags: [],
    ownerId: "u-1",
    ownerName: "甲民警",
    department: "经侦支队",
    visibility: "targeted",
    version: 1,
    status: "published",
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1,
    updatedAt: 1,
    publishedAt: 1,
    archivedAt: null,
    iterationNote: "",
    iterationWorkspace: null,
    siteId: null,
  }

  /** 每次 `setTimeout(0)` 一拍，直到条件成立（上限 1s，避免挂死时无限等）。 */
  const 等到 = async (条件: () => boolean) => {
    const 起 = Date.now()
    while (!条件()) {
      if (Date.now() - 起 > 1000) throw new Error("等待超时")
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }

  test("打开 mcp 资产详情会调用注入的连接读取器，先加载再出数据", async () => {
    const 调用: string[] = []
    const host = document.createElement("div")
    document.body.appendChild(host)
    const dispose = render(
      () => (
        <AssetCenter
          filter={createAssetFilter()}
          catalog={数据源({ assets: [mcp资产], total: 1 })}
          loadMcpConnection={async (id) => {
            调用.push(id)
            return {
              assetId: id,
              transport: "remote",
              url: "https://mcp.example/path",
              command: null,
              cwd: null,
              headers: {},
              environment: {},
              enabled: true,
              timeoutMs: null,
              checkedAt: null,
              checkOk: null,
              checkError: "",
              toolCount: null,
              createdAt: 1,
              updatedAt: 1,
            }
          }}
        />
      ),
      host,
    )
    try {
      // 点卡必须**同步**做：happy-dom 里视口高度量出来是 0，虚拟器在第一批微任务后会把行卸掉
      // （`#009-02` 同类现象）。既有 `开卡` 助手正是这个节奏。
      开卡(host, "m1")
      await 等到(() => 调用.length === 1)
      await 等到(() => host.querySelector("[data-slot='asset-detail-mcp-url']") !== null)

      expect(调用).toEqual(["m1"])
      expect(host.querySelector("[data-slot='asset-detail-mcp-url']")?.textContent).toBe(
        "https://mcp.example/path",
      )
    } finally {
      dispose()
      host.remove()
    }
  })

  /**
   * 默认折算（`out.kind === "ok" ? out.value : out.message`）是生产唯一走法。
   * 不建新基建：临时替换 `globalThis.fetch`，让默认客户端真的走一遍收发。
   */
  const 默认视图 = {
    assetId: "m1",
    transport: "remote",
    url: "https://mcp.example/default",
    command: null,
    cwd: null,
    headers: {},
    environment: {},
    enabled: true,
    timeoutMs: null,
    checkedAt: null,
    checkOk: null,
    checkError: "",
    toolCount: null,
    createdAt: 1,
    updatedAt: 1,
  }

  test("省略注入 ⇒ 默认客户端 ok 折算成视图并渲染", async () => {
    const 原fetch = globalThis.fetch
    const 请求: string[] = []
    // 与 `project-data.test.ts` 同一个写法：真 `fetch` 收字符串 / `URL` / `Request` 三种，
    // 三种都摊开再记——`String(input)` 会把 `Request` 变成 `[object Object]`（`#009-02` 同类）。
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      请求.push(url)
      return new Response(JSON.stringify(默认视图), { status: 200 })
    }) as typeof fetch
    const host = document.createElement("div")
    document.body.appendChild(host)
    const dispose = render(
      () => <AssetCenter filter={createAssetFilter()} catalog={数据源({ assets: [mcp资产], total: 1 })} />,
      host,
    )
    try {
      开卡(host, "m1")
      await 等到(
        () => host.querySelector("[data-slot='asset-detail-mcp-url']")?.textContent === 默认视图.url,
      )
      expect(请求).toEqual(["/openhive/assets/m1/connection"])
    } finally {
      dispose()
      host.remove()
      globalThis.fetch = 原fetch
    }
  })

  test("省略注入 ⇒ 默认客户端失败折算成错误文案", async () => {
    const 原fetch = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL) =>
      new Response(JSON.stringify({ error: "无权查看这台 MCP 的连接" }), {
        status: 403,
      })) as typeof fetch
    const host = document.createElement("div")
    document.body.appendChild(host)
    const dispose = render(
      () => <AssetCenter filter={createAssetFilter()} catalog={数据源({ assets: [mcp资产], total: 1 })} />,
      host,
    )
    try {
      开卡(host, "m1")
      await 等到(() => host.querySelector("[data-slot='asset-detail-mcp-error']") !== null)
      expect(host.querySelector("[data-slot='asset-detail-mcp-error']")?.textContent).toBe(
        "无权查看这台 MCP 的连接",
      )
    } finally {
      dispose()
      host.remove()
      globalThis.fetch = 原fetch
    }
  })
})
