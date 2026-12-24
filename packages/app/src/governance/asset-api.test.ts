/**
 * AI 资产治理客户端（010 T007）：把内核的两条出口翻成三种结论。
 *
 * 这一层不连网：`send` 是替身，返回手工造的 `Response`。要钉的与账号 / 组织同一条纪律——
 * 哪些状态码算「被拒」、哪些算「没说成」、返回体形状不对会不会被当成空列表。
 *
 * 路径用**字面量**断言（`#003-05`）：不引 `PATH` 常量，否则实现和自己比对。
 */

import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  ASSET_TYPES,
  TYPE_LABELS,
  createAssetApi,
  GOVERNANCE_ACTIONS,
  type AssetRow,
  type GovernanceFetch,
} from "./asset-api"

function 替身(应答: (call: { input: string; init?: RequestInit }) => Response | Promise<Response>): {
  send: GovernanceFetch
  calls: Array<{ readonly input: string; readonly init?: RequestInit }>
} {
  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = []
  const send: GovernanceFetch = async (input, init) => {
    calls.push({ input, init })
    return 应答({ input, init })
  }
  return { send, calls }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

const 资产 = (id: string, overrides: Partial<AssetRow> = {}): AssetRow => ({
  id,
  name: "资金流水分析",
  type: "skill",
  status: "in_review",
  visibility: "global",
  department: "经侦支队",
  ownerName: "甲民警",
  ownerId: "u_owner",
  version: 1,
  updatedAt: 1_700_000_000,
  publishedAt: null,
  category: "intelligence",
  iterationNote: "",
  iterationWorkspace: null,
  iterationSubmitted: false,
  siteId: null,
  ...overrides,
})

describe("资产客户端 · 列表", () => {
  test("GET 同源路径；无查询串时不带 ?；回包逐字段（含 null publishedAt）", async () => {
    const 清单: { assets: AssetRow[] } = {
      assets: [资产("a1"), 资产("a2", { status: "published", publishedAt: 1_700_000_100 })],
    }
    const { send, calls } = 替身(() => json(清单))

    const out = await createAssetApi(send).list()

    expect(calls[0]?.input).toBe("/openhive/governance/assets")
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") expect(out.value).toEqual(清单.assets)
  })

  test("status / type / q 都进查询串；q 两端空白裁掉、空 q 不进 URL", async () => {
    const { send, calls } = 替身(() => json({ assets: [] }))
    const api = createAssetApi(send)

    await api.list({ status: "in_review", type: "skill", q: "  话单  " })
    expect(calls[0]?.input).toBe("/openhive/governance/assets?status=in_review&type=skill&q=%E8%AF%9D%E5%8D%95")

    await api.list({ q: "   " })
    expect(calls[1]?.input).toBe("/openhive/governance/assets")
  })

  test("空列表是 ok ＋ 空数组，不是 failed", async () => {
    const out = await createAssetApi(替身(() => json({ assets: [] })).send).list()
    expect(out).toEqual({ kind: "ok", value: [] })
  })

  test("FR-019：siteId 解析——字符串 / null 原样收下，旧内核缺省按 null，类型漂移 ⇒ failed", async () => {
    const 站点 = { ...资产("ss1"), type: "site_skill", siteId: "pilot-system" }
    const 旧形状 = { ...资产("a1"), siteId: undefined }
    const out = await createAssetApi(替身(() => json({ assets: [站点, 旧形状] })).send).list()

    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value[0]?.siteId).toBe("pilot-system")
      expect(out.value[1]?.siteId).toBeNull()
    }

    for (const 坏 of [
      { ...资产("a1"), siteId: 1 },
      { ...资产("a1"), siteId: {} },
    ]) {
      const 结果 = await createAssetApi(替身(() => json({ assets: [坏] })).send).list()
      expect(结果.kind).toBe("failed")
    }
  })

  test("返回体缺一列 / 枚举越界 ⇒ failed（不猜默认状态）", async () => {
    for (const 坏 of [
      { assets: [{ ...资产("a1"), status: "unknown" }] },
      { assets: [{ ...资产("a1"), type: "plugin" }] },
      { assets: [{ ...资产("a1"), publishedAt: "1700000000" }] },
      { assets: [{ ...资产("a1"), visibility: "world" }] },
      // 需求 2 起分类列也是这一行的必填项（批量改分类要按它显示「原分类」）。
      { assets: [{ ...资产("a1"), category: undefined }] },
      { assets: [{ ...资产("a1"), category: 1 }] },
      { items: [] },
    ]) {
      const out = await createAssetApi(替身(() => json(坏)).send).list()
      expect(out.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 站点技能类型（029 T014 / FR-001 / FR-019）", () => {
  test("FR-001：ASSET_TYPES 含 site_skill，TYPE_LABELS 给「站点技能」", () => {
    expect([...ASSET_TYPES]).toContain("site_skill")
    expect(TYPE_LABELS.site_skill).toBe("站点技能")
  })

  test("FR-019：列表按 type=site_skill 筛选进查询串；回包里的 site_skill 行不被判坏", async () => {
    const 站点 = 资产("ss1", { name: "警综系统", type: "site_skill" })
    const { send, calls } = 替身(() => json({ assets: [站点] }))

    const out = await createAssetApi(send).list({ status: "in_review", type: "site_skill" })

    expect(calls[0]?.input).toBe("/openhive/governance/assets?status=in_review&type=site_skill")
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value).toHaveLength(1)
      expect(out.value[0]?.type).toBe("site_skill")
    }
  })
})

describe("资产客户端 · 流转", () => {
  test("POST 路径带转义 id；不带 reason 时体只有 action", async () => {
    const { send, calls } = 替身(() => json({ asset: 资产("a/b", { status: "pending_tech" }) }))

    const out = await createAssetApi(send).transition("a/b", "approve_business")

    expect(calls[0]?.input).toBe("/openhive/governance/assets/a%2Fb/transition")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ action: "approve_business" }))
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") expect(out.value.asset.status).toBe("pending_tech")
  })

  test("带 reason 的体是 { action, reason }；回包里的 notice 原样保留", async () => {
    const { send, calls } = 替身(() =>
      json({ asset: 资产("a1", { status: "draft" }), notice: "流转已生效，但站内信通知写入失败" }),
    )

    const out = await createAssetApi(send).transition("a1", "reject_business", "规则只适用于本专案")

    expect(calls[0]?.init?.body).toBe(JSON.stringify({ action: "reject_business", reason: "规则只适用于本专案" }))
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") expect(out.value.notice).toBe("流转已生效，但站内信通知写入失败")
  })

  test("带可见范围时体是 { action, visibility }；不带时体里没有这个键", async () => {
    const { send, calls } = 替身(() => json({ asset: 资产("a1", { status: "published" }) }))

    await createAssetApi(send).transition("a1", "publish_tech", undefined, "department")
    await createAssetApi(send).transition("a1", "publish_tech", undefined, "global")
    await createAssetApi(send).transition("a1", "publish_tech")

    expect(calls[0]?.init?.body).toBe(JSON.stringify({ action: "publish_tech", visibility: "department" }))
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ action: "publish_tech", visibility: "global" }))
    expect(calls[2]?.init?.body).toBe(JSON.stringify({ action: "publish_tech" }))
  })

  test("回包缺 asset / asset 形状不对 ⇒ failed", async () => {
    for (const 坏 of [{}, { asset: null }, { asset: { ...资产("a1"), version: "1" } }, { assets: [] }]) {
      const out = await createAssetApi(替身(() => json(坏)).send).transition("a1", "publish_tech")
      expect(out.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 批量改分类（需求 2）", () => {
  test("POST 子路径；体是 { ids, category }；回包只认 updated", async () => {
    const { send, calls } = 替身(() => json({ updated: 2 }))

    const out = await createAssetApi(send).batchCategory(["a1", "a2"], "case-handling")

    expect(calls[0]?.input).toBe("/openhive/governance/assets/batch-category")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ ids: ["a1", "a2"], category: "case-handling" }))
    expect(out).toEqual({ kind: "ok", value: { updated: 2 } })
  })

  test("404（有一个 id 不存在，整批没写）⇒ rejected 原样带服务端消息", async () => {
    const out = await createAssetApi(
      替身(() => json({ error: "资产不存在：asset-nope", field: "ids" }, 404)).send,
    ).batchCategory(["a1", "asset-nope"], "case-handling")

    expect(out).toEqual({ kind: "rejected", message: "资产不存在：asset-nope", field: "ids" })
  })

  test("回包缺 updated / 不是数字 ⇒ failed（不把没改成的当成改成了）", async () => {
    for (const 坏 of [{}, { updated: "2" }, { updated: null }]) {
      const out = await createAssetApi(替身(() => json(坏)).send).batchCategory(["a1"], "case-handling")
      expect(out.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 新建 MCP 草稿（2026-11-02 设计 §5.3）", () => {
  const 输入 = {
    name: "资金查询 MCP",
    description: "按账户查流水",
    category: "intelligence",
    visibility: "targeted" as const,
    connection: { transport: "remote" as const, url: "https://mcp.example/path" },
  }

  test("POST 字面路径；体带 type:mcp 与连接字段原样；回包只取 assetId", async () => {
    const { send, calls } = 替身(() => json({ assetId: "asset_new_mcp", name: "资金查询 MCP", status: "draft" }))

    const out = await createAssetApi(send).createMcpDraft(输入)

    expect(calls[0]?.input).toBe("/openhive/assets/draft")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ type: "mcp", ...输入 }))
    expect(out).toEqual({ kind: "ok", value: { assetId: "asset_new_mcp" } })
  })

  test("「指定人员」的组与人随创建一起交出（刷新后发布弹窗据此预填）", async () => {
    const { send, calls } = 替身(() => json({ assetId: "asset_new_mcp" }))
    const 带读者 = { ...输入, groupIds: ["g_case"], userIds: ["u2"] }

    const out = await createAssetApi(send).createMcpDraft(带读者)

    expect(calls[0]?.init?.body).toBe(JSON.stringify({ type: "mcp", ...带读者 }))
    expect(out.kind).toBe("ok")
  })

  test("403 ⇒ rejected 原样带服务端消息；缺 assetId / 空串 / 类型漂移 ⇒ failed", async () => {
    const 越权 = await createAssetApi(
      替身(() => json({ error: "只有资产治理管理员可以新建 MCP 资产" }, 403)).send,
    ).createMcpDraft(输入)
    expect(越权).toEqual({ kind: "rejected", message: "只有资产治理管理员可以新建 MCP 资产" })

    for (const 坏 of [{}, { assetId: "" }, { assetId: 1 }, { id: "asset_x" }]) {
      const out = await createAssetApi(替身(() => json(坏)).send).createMcpDraft(输入)
      expect(out.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 作者提交审核（2026-11-03）", () => {
  test("POST 字面路径（id 转义）；回包解出 status 与 version，形状不对 ⇒ failed", async () => {
    const { send, calls } = 替身(() => json({ assetId: "a 1", status: "in_review", version: 2 }))

    const out = await createAssetApi(send).submit("a 1")

    expect(calls[0]?.input).toBe("/openhive/assets/a%201/submit")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(out).toEqual({ kind: "ok", value: { assetId: "a 1", status: "in_review", version: 2 } })

    for (const 坏 of [{}, { assetId: "", status: "in_review", version: 1 }, { assetId: "a1", status: "weird", version: 1 }]) {
      const 结果 = await createAssetApi(替身(() => json(坏)).send).submit("a1")
      expect(结果.kind).toBe("failed")
    }
  })

  test("403 ⇒ rejected 原样带服务端消息（非作者 / 非草稿由服务端判）", async () => {
    const out = await createAssetApi(替身(() => json({ error: "只有作者本人可以提交审核" }, 403)).send).submit("a1")
    expect(out).toEqual({ kind: "rejected", message: "只有作者本人可以提交审核" })
  })
})

describe("资产客户端 · 当前授权对象（发布弹窗预填）", () => {
  test("GET 子路径（id 转义）；回包解出 groups / users，任一形状不对 ⇒ failed", async () => {
    const { send, calls } = 替身(() =>
      json({
        groups: [{ id: "g_case", name: "电诈专案组", memberCount: 2 }],
        users: [{ id: "u2", name: "李四", dept: "经侦支队" }],
      }),
    )

    const out = await createAssetApi(send).readers("a 1")

    expect(calls[0]?.input).toBe("/openhive/assets/a%201/readers")
    expect(out).toEqual({
      kind: "ok",
      value: {
        groups: [{ id: "g_case", name: "电诈专案组", memberCount: 2 }],
        users: [{ id: "u2", name: "李四", dept: "经侦支队" }],
      },
    })

    for (const 坏 of [{}, { groups: [] }, { groups: [], users: [{ id: "u2", name: "李四" }] }]) {
      const 结果 = await createAssetApi(替身(() => json(坏)).send).readers("a1")
      expect(结果.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 指定人员（需求 3b）", () => {
  test("visibility=targeted ⇒ 体里带 groupIds；不传组时不带这个键", async () => {
    const { send, calls } = 替身(() =>
      json({ asset: 资产("a1", { status: "published", visibility: "targeted" }) }),
    )
    const api = createAssetApi(send)

    const out = await api.transition("a1", "publish_tech", undefined, "targeted", ["g_case", "g_taskforce"])
    expect(calls[0]?.init?.body).toBe(
      JSON.stringify({ action: "publish_tech", visibility: "targeted", groupIds: ["g_case", "g_taskforce"] }),
    )
    // 行解析必须收下 `targeted`：不收的话这一行会被当成「形状不对」整个丢掉，
    // 治理列表里那份资产直接消失（比显示错更糟）。
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") expect(out.value.asset.visibility).toBe("targeted")

    await api.transition("a1", "publish_tech", undefined, "global")
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ action: "publish_tech", visibility: "global" }))
  })

  test("带 userIds 时体里有 userIds；空数组不带这个键", async () => {
    const { send, calls } = 替身(() =>
      json({ asset: 资产("a1", { status: "published", visibility: "targeted" }) }),
    )
    const api = createAssetApi(send)

    await api.transition("a1", "publish_tech", undefined, "targeted", undefined, ["u2", "u3"])
    expect(calls[0]?.init?.body).toBe(
      JSON.stringify({ action: "publish_tech", visibility: "targeted", userIds: ["u2", "u3"] }),
    )

    // 组与人是同一档的两条来源：同一次提交可以都带。
    await api.transition("a1", "publish_tech", undefined, "targeted", ["g_case"], ["u2"])
    expect(calls[1]?.init?.body).toBe(
      JSON.stringify({ action: "publish_tech", visibility: "targeted", groupIds: ["g_case"], userIds: ["u2"] }),
    )

    // 空数组不带：服务端把「给了 userIds 却不是 targeted」当 400，别自己造一个。
    await api.transition("a1", "publish_tech", undefined, "targeted", ["g_case"], [])
    expect(calls[2]?.init?.body).toBe(
      JSON.stringify({ action: "publish_tech", visibility: "targeted", groupIds: ["g_case"] }),
    )
  })

  test("searchReaders：GET 字面路径、q 转义、limit=20；回包解包 users，形状不对 ⇒ failed", async () => {
    const { send, calls } = 替身(() => json({ users: [{ id: "u2", name: "李四", dept: "经侦支队" }] }))

    const out = await createAssetApi(send).searchReaders("李四")

    expect(calls[0]?.input).toBe("/openhive/governance/asset-readers?q=%E6%9D%8E%E5%9B%9B&limit=20")
    expect(out).toEqual({ kind: "ok", value: [{ id: "u2", name: "李四", dept: "经侦支队" }] })

    for (const 坏 of [{}, { users: [{ id: "u2", name: "李四" }] }, { users: [{ id: 1, name: "李四", dept: "x" }] }]) {
      const 结果 = await createAssetApi(替身(() => json(坏)).send).searchReaders("李四")
      expect(结果.kind).toBe("failed")
    }
  })

  test("授权组列表：GET 同源路径；逐字段严判，形状不对 ⇒ failed", async () => {
    const { send, calls } = 替身(() =>
      json({ groups: [{ id: "g_case", name: "电诈专案组", memberCount: 2 }] }),
    )
    const out = await createAssetApi(send).listGroups()

    expect(calls[0]?.input).toBe("/openhive/governance/asset-groups")
    expect(out).toEqual({ kind: "ok", value: [{ id: "g_case", name: "电诈专案组", memberCount: 2 }] })

    for (const 坏 of [{}, { groups: [{ id: "g", name: "组" }] }, { groups: [{ id: "g", name: "组", memberCount: "2" }] }]) {
      const 结果 = await createAssetApi(替身(() => json(坏)).send).listGroups()
      expect(结果.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 迭代字段（2026-11-01）", () => {
  test("缺 iterationSubmitted（流转出口不带这个派生列）⇒ 按 false 收下，不是坏行", async () => {
    const 旧形状 = { ...资产("a1"), iterationSubmitted: undefined, iterationNote: undefined, iterationWorkspace: undefined }
    const out = await createAssetApi(替身(() => json({ assets: [旧形状] })).send).list()

    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value[0]?.iterationSubmitted).toBe(false)
      expect(out.value[0]?.iterationNote).toBe("")
      expect(out.value[0]?.iterationWorkspace).toBeNull()
    }
  })

  test("iterationSubmitted 类型漂移 ⇒ 整行判坏（不放宽成「不是 true 就当 false」）", async () => {
    for (const 坏 of [
      { ...资产("a1"), iterationSubmitted: "true" },
      { ...资产("a1"), iterationSubmitted: 1 },
      { ...资产("a1"), iterationSubmitted: null },
    ]) {
      const out = await createAssetApi(替身(() => json({ assets: [坏] })).send).list()
      expect(out.kind).toBe("failed")
    }
  })

  test("治理动作白名单 ⇔ 内核 governance-assets.ts 逐字相同（读源文件，不靠人眼）", async () => {
    // 前端不 import 内核源码（`#003-05`），两份镜像只能靠读文件对账；漂了必须会红，
    // 否则「与内核白名单逐字相同」只是一句注释。范式同 `packages/auth/src/governance.test.ts`
    // 里「八个板块 id ⇔ sections.ts」那一条。
    const file = join(import.meta.dir, "../../../opencode/src/server/openhive/governance-assets.ts")
    const source = await readFile(file, "utf8")
    const 块 = source.match(/export const GOVERNANCE_ACTIONS = \[([\s\S]*?)\] as const/)
    expect(块).not.toBeNull()
    if (块 === null) throw new Error("内核 governance-assets.ts 里找不到 GOVERNANCE_ACTIONS")
    const 内核动作 = [...(块[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((match) => match[1])

    expect(内核动作).toEqual([...GOVERNANCE_ACTIONS])
  })
})

describe("资产客户端 · 站点技能详情（029 T015 / FR-019）", () => {
  const 详情 = {
    siteId: "pilot-system",
    id: "pilot-system",
    name: "警综系统",
    entry_urls: ["https://pilot.example/login"],
    page_fingerprint: ["text=警综"],
    auth_signals: ["url:/login"],
    forbidden: ["删除"],
    writes: ["审批"],
    body: "# 操作说明\n",
  }

  test("GET 字面路径（id 转义）；解析出 siteId、7 字段与正文", async () => {
    const { send, calls } = 替身(() => json(详情))

    const out = await createAssetApi(send).siteSkillDetail("ss 1")

    expect(calls[0]?.input).toBe("/openhive/governance/assets/ss%201/site-skill")
    expect(calls[0]?.init?.method).toBeUndefined()
    expect(out).toEqual({ kind: "ok", value: 详情 })
  })

  test("缺字段 / 列表字段类型漂移 / body 非字符串 ⇒ failed（不猜默认值，也不在前端解析 frontmatter）", async () => {
    for (const 坏 of [
      {},
      { ...详情, siteId: undefined },
      { ...详情, entry_urls: "https://pilot.example/login" },
      { ...详情, page_fingerprint: [1] },
      { ...详情, auth_signals: [null] },
      { ...详情, forbidden: undefined },
      { ...详情, writes: "审批" },
      { ...详情, body: null },
    ]) {
      const out = await createAssetApi(替身(() => json(坏)).send).siteSkillDetail("ss1")
      expect(out.kind).toBe("failed")
    }
  })
})

describe("资产客户端 · 结论三态", () => {
  test("401 ⇒ rejected「登录状态已失效」；403 ⇒ rejected 原样带服务端消息", async () => {
    const 未登录 = await createAssetApi(替身(() => new Response(null, { status: 401 })).send).list()
    expect(未登录).toEqual({ kind: "rejected", message: "登录状态已失效，请重新登录" })

    const 越权 = await createAssetApi(
      替身(() => json({ error: "系统管理员不能执行 approve_business：需要 review" }, 403)).send,
    ).transition("a1", "approve_business")
    expect(越权).toEqual({ kind: "rejected", message: "系统管理员不能执行 approve_business：需要 review" })
  })

  test("400 带 field ⇒ 结论里保留 field（驳回理由挂到输入框）", async () => {
    const out = await createAssetApi(
      替身(() => json({ error: "驳回必须填写理由", field: "reason" }, 400)).send,
    ).transition("a1", "reject_business", "  ")

    expect(out).toEqual({ kind: "rejected", message: "驳回必须填写理由", field: "reason" })
  })

  test("409 带 code（site_id_conflict）⇒ rejected 保留业务码，界面据此给冲突提示", async () => {
    const out = await createAssetApi(
      替身(() =>
        json({ error: "站点系统标识 pilot-system 已被其他活跃站点技能占用：asset-other", code: "site_id_conflict" }, 409),
      ).send,
    ).transition("a1", "publish_tech")

    expect(out).toEqual({
      kind: "rejected",
      message: "站点系统标识 pilot-system 已被其他活跃站点技能占用：asset-other",
      code: "site_id_conflict",
    })
  })

  test("409 ⇒ rejected（状态已变，不是「没说成」）；5xx 与网络错 ⇒ failed", async () => {
    const 冲突 = await createAssetApi(
      替身(() => json({ error: "资产 a1 的状态已被并发修改，未执行 publish_tech" }, 409)).send,
    ).transition("a1", "publish_tech")
    expect(冲突.kind).toBe("rejected")

    const 服务错 = await createAssetApi(替身(() => json({ error: "Unexpected server error" }, 500)).send).list()
    expect(服务错.kind).toBe("failed")

    const 断网 = await createAssetApi(() => Promise.reject(new Error("ECONNREFUSED"))).list()
    expect(断网.kind).toBe("failed")
  })
})
