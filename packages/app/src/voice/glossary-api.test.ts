/**
 * 前端词表 API 客户端（032 T008）：`/openhive/voice/glossary*` 四条接口。
 *
 * 路径 / 方法 / 请求体 / 同源凭据用字面量断言（`#003-05`：不拿实现常量比自己）。
 * 形状校验是严格的：字段缺失、类型不符、未约定字段（如 MVP 不应出现的 `sttHotwords`）
 * 都算形状不符。失败语义：非 2xx / JSON 坏 / 形状不符 / 超时 / 网络错误一律
 * `{kind:"failed", ...}`，不抛异常、不自动重试、不写 localStorage / IndexedDB。
 */

import { describe, expect, spyOn, test } from "bun:test"
import {
  createGlossaryApi,
  TIMEOUT_MS,
  type GlossaryApi,
  type GlossarySnapshot,
  type GlobalGlossarySnapshot,
} from "./glossary-api"
import type { ProofreadFetch } from "./proofread-api"
import { 去重词条, 生成导入预览, 导出词条文本, 解析词条, 词表相等, 需覆盖确认 } from "./glossary-terms"

function 替身(应答: (call: { input: string; init?: RequestInit }) => Response | Promise<Response>): {
  send: ProofreadFetch
  calls: Array<{ readonly input: string; readonly init?: RequestInit }>
} {
  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = []
  const send: ProofreadFetch = async (input, init) => {
    calls.push({ input, init })
    return 应答({ input, init })
  }
  return { send, calls }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

const 项目ID = "550e8400-e29b-41d4-a716-446655440002"

const 项目快照: GlossarySnapshot = {
  projectId: 项目ID,
  project: ["循证行动", "无淡季"],
  global: ["证据行动组织", "帕克兰"],
  effective: ["循证行动", "无淡季", "证据行动组织", "帕克兰"],
  limits: { global: 100, project: 200, effective: 200, termMin: 2, termMax: 30 },
  counts: { project: 2, global: 2, effective: 4 },
  canManageProject: true,
  canManageGlobal: false,
}

const 全局快照: GlobalGlossarySnapshot = {
  global: ["证据行动组织", "帕克兰"],
  limits: { global: 100, termMin: 2, termMax: 30 },
  counts: { global: 2 },
  canManageGlobal: true,
}

const 四个调用: Array<{
  readonly 名: string
  readonly 调用: (api: GlossaryApi) => Promise<unknown>
}> = [
  { 名: "project", 调用: (api) => api.project(项目ID) },
  { 名: "saveProject", 调用: (api) => api.saveProject(项目ID, ["循证行动"]) },
  { 名: "global", 调用: (api) => api.global() },
  { 名: "saveGlobal", 调用: (api) => api.saveGlobal(["循证行动"]) },
]

describe("前端词表 API 客户端", () => {
  describe("请求形状（路径 / 方法 / JSON 体 / 同源凭据）", () => {
    test("[FR-015] project：GET 项目路径＋编码后的 projectId，同源凭据，解析快照", async () => {
      const { send, calls } = 替身(() => json(项目快照))
      const id = "proj id/1 中文"

      const 结果 = await createGlossaryApi(send).project(id)

      expect(calls.length).toBe(1)
      expect(calls[0]?.input).toBe(`/openhive/voice/glossary?projectId=${encodeURIComponent(id)}`)
      expect(calls[0]?.init?.method).toBe("GET")
      expect(calls[0]?.init?.credentials).toBe("same-origin")
      expect(calls[0]?.init?.body).toBeUndefined()
      expect(结果).toEqual({ kind: "ok", value: 项目快照 })
    })

    test("[FR-015][FR-016] saveProject：PUT 项目写路径，JSON 体 {projectId, terms}，同源凭据", async () => {
      const { send, calls } = 替身(() => json(项目快照))
      const terms = ["无淡季", "循证行动"]

      const 结果 = await createGlossaryApi(send).saveProject(项目ID, terms)

      expect(calls.length).toBe(1)
      expect(calls[0]?.input).toBe("/openhive/voice/glossary/project")
      expect(calls[0]?.init?.method).toBe("PUT")
      expect(calls[0]?.init?.credentials).toBe("same-origin")
      expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json")
      expect(calls[0]?.init?.body).toBe(JSON.stringify({ projectId: 项目ID, terms }))
      expect(结果).toEqual({ kind: "ok", value: 项目快照 })
    })

    test("[FR-015] global：GET 全局路径（无查询参数），同源凭据，解析全局快照", async () => {
      const { send, calls } = 替身(() => json(全局快照))

      const 结果 = await createGlossaryApi(send).global()

      expect(calls.length).toBe(1)
      expect(calls[0]?.input).toBe("/openhive/voice/glossary/global")
      expect(calls[0]?.init?.method).toBe("GET")
      expect(calls[0]?.init?.credentials).toBe("same-origin")
      expect(calls[0]?.init?.body).toBeUndefined()
      expect(结果).toEqual({ kind: "ok", value: 全局快照 })
    })

    test("[FR-015][FR-016] saveGlobal：PUT 全局路径，JSON 体 {terms}，同源凭据", async () => {
      const { send, calls } = 替身(() => json(全局快照))
      const terms = ["格洛丽亚", "证据行动组织"]

      const 结果 = await createGlossaryApi(send).saveGlobal(terms)

      expect(calls.length).toBe(1)
      expect(calls[0]?.input).toBe("/openhive/voice/glossary/global")
      expect(calls[0]?.init?.method).toBe("PUT")
      expect(calls[0]?.init?.credentials).toBe("same-origin")
      expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json")
      expect(calls[0]?.init?.body).toBe(JSON.stringify({ terms }))
      expect(结果).toEqual({ kind: "ok", value: 全局快照 })
    })
  })

  describe("响应解析（严格形状 / 错误结构）", () => {
    test("[FR-015] 200 含未约定/伪造字段（如 sttHotwords）⇒ failed(status)，内容不带出", async () => {
      const 项目多余 = 替身(() =>
        json({
          ...项目快照,
          sttHotwords: ["MVP 不应下发"],
          伪造字段: { nested: true },
        }),
      )
      const 项目结果 = await createGlossaryApi(项目多余.send).project(项目ID)
      expect(项目结果).toEqual({ kind: "failed", status: 200 })
      expect(JSON.stringify(项目结果)).not.toContain("sttHotwords")

      const 全局多余 = 替身(() => json({ ...全局快照, sttHotwords: ["MVP 不应下发"] }))
      expect(await createGlossaryApi(全局多余.send).global()).toEqual({ kind: "failed", status: 200 })

      const 嵌套多余 = 替身(() =>
        json({
          ...项目快照,
          limits: { ...项目快照.limits, stt: 1 },
          counts: { ...项目快照.counts, stt: 1 },
        }),
      )
      expect(await createGlossaryApi(嵌套多余.send).project(项目ID)).toEqual({ kind: "failed", status: 200 })
    })

    test("[FR-015] 项目快照形状不符（缺字段 / 类型错 / 错用全局形状）⇒ failed(status)", async () => {
      const 坏形状: unknown[] = [
        {},
        null,
        [],
        "not-json-object",
        { ...项目快照, projectId: 123 },
        { ...项目快照, project: "循证行动" },
        { ...项目快照, project: ["循证行动", 1] },
        { ...项目快照, global: {} },
        { ...项目快照, effective: ["ok", null] },
        { ...项目快照, limits: undefined },
        { ...项目快照, limits: { global: 100, project: 200, effective: 200, termMin: 2 } },
        { ...项目快照, limits: { ...项目快照.limits, termMax: "30" } },
        { ...项目快照, limits: { ...项目快照.limits, global: null } },
        { ...项目快照, counts: { project: 2, global: 2 } },
        { ...项目快照, counts: { ...项目快照.counts, effective: "4" } },
        { ...项目快照, canManageProject: "true" },
        { ...项目快照, canManageGlobal: 0 },
        { ...全局快照 },
      ]

      for (const 坏 of 坏形状) {
        const { send } = 替身(() => json(坏))
        expect(await createGlossaryApi(send).project(项目ID)).toEqual({ kind: "failed", status: 200 })
      }
    })

    test("[FR-015] 全局快照形状不符（缺字段 / 类型错 / 错用项目形状）⇒ failed(status)", async () => {
      const 坏形状: unknown[] = [
        {},
        null,
        [],
        { ...全局快照, global: "证据行动组织" },
        { ...全局快照, global: ["证据行动组织", 2] },
        { ...全局快照, limits: undefined },
        { ...全局快照, limits: { global: 100, termMin: 2 } },
        { ...全局快照, limits: { ...全局快照.limits, termMin: "2" } },
        { ...全局快照, counts: {} },
        { ...全局快照, counts: { global: "2" } },
        { ...全局快照, canManageGlobal: "true" },
        { ...项目快照 },
      ]

      for (const 坏 of 坏形状) {
        const { send } = 替身(() => json(坏))
        expect(await createGlossaryApi(send).global()).toEqual({ kind: "failed", status: 200 })
      }
    })

    test("[FR-016] 写接口返回的 200 形状不符 ⇒ failed(status)", async () => {
      const 坏项目 = 替身(() => json({ ...项目快照, project: [1] }))
      expect(await createGlossaryApi(坏项目.send).saveProject(项目ID, ["循证行动"])).toEqual({
        kind: "failed",
        status: 200,
      })

      const 坏全局 = 替身(() => json({ ...全局快照, counts: { global: "2" } }))
      expect(await createGlossaryApi(坏全局.send).saveGlobal(["循证行动"])).toEqual({
        kind: "failed",
        status: 200,
      })
    })

    test("[FR-016] 非 2xx 带 {error, code} ⇒ failed 带出 status/error/code，不泄漏原始正文", async () => {
      for (const status of [400, 401, 403, 409, 500]) {
        const { send, calls } = 替身(() =>
          json({ error: `错误-${status}`, code: `code_${status}`, index: 2, terms: ["敏感原词"] }, status),
        )

        const 结果 = await createGlossaryApi(send).project(项目ID)

        expect(结果).toEqual({ kind: "failed", status, error: `错误-${status}`, code: `code_${status}` })
        expect(JSON.stringify(结果)).not.toContain("敏感原词")
        expect(calls.length).toBe(1)
      }
    })

    test("[FR-016] 四条接口的非 2xx 统一映射（401/403/409）", async () => {
      const 错误 = { error: "只有项目属主能维护专有名词表", code: "forbidden" }
      const { send: 写项目send } = 替身(() => json(错误, 403))
      expect(await createGlossaryApi(写项目send).saveProject(项目ID, ["循证行动"])).toEqual({
        kind: "failed",
        status: 403,
        error: 错误.error,
        code: 错误.code,
      })

      const { send: 写全局send } = 替身(() =>
        json({ error: "只有系统管理员能维护全局专有名词表", code: "forbidden" }, 403),
      )
      expect(await createGlossaryApi(写全局send).saveGlobal(["循证行动"])).toEqual({
        kind: "failed",
        status: 403,
        error: "只有系统管理员能维护全局专有名词表",
        code: "forbidden",
      })

      const { send: 读全局send } = 替身(() => json({ error: "unauthorized", code: "unauthorized" }, 401))
      expect(await createGlossaryApi(读全局send).global()).toEqual({
        kind: "failed",
        status: 401,
        error: "unauthorized",
        code: "unauthorized",
      })

      const { send: 超上限send } = 替身(() =>
        json({ error: "项目专有名词表最多 200 条", code: "too_many_terms" }, 409),
      )
      expect(await createGlossaryApi(超上限send).saveProject(项目ID, ["循证行动"])).toEqual({
        kind: "failed",
        status: 409,
        error: "项目专有名词表最多 200 条",
        code: "too_many_terms",
      })
    })

    test("[FR-016] 非 2xx 但正文非 JSON / 字段类型不对 ⇒ failed 只保留 status", async () => {
      const 非json = 替身(() => new Response("<html>bad gateway</html>", { status: 500 }))
      expect(await createGlossaryApi(非json.send).project(项目ID)).toEqual({ kind: "failed", status: 500 })

      const 坏字段 = 替身(() => json({ error: 123, code: ["forbidden"] }, 403))
      expect(await createGlossaryApi(坏字段.send).project(项目ID)).toEqual({ kind: "failed", status: 403 })

      const 空体 = 替身(() => new Response("", { status: 401 }))
      expect(await createGlossaryApi(空体.send).project(项目ID)).toEqual({ kind: "failed", status: 401 })
    })

    test("[FR-015] 200 但 JSON 坏 ⇒ failed 带出 status", async () => {
      const { send } = 替身(() => new Response("not json", { status: 200 }))
      expect(await createGlossaryApi(send).global()).toEqual({ kind: "failed", status: 200 })
    })
  })

  describe("失败语义（不抛异常 / 不重试 / 不写本地存储）", () => {
    test("网络拒绝 ⇒ failed（无 status）；四条接口都不抛异常、不重试", async () => {
      for (const { 名, 调用 } of 四个调用) {
        const { send, calls } = 替身(() => {
          throw new TypeError(`Failed to fetch (${名})`)
        })

        const 结果 = await 调用(createGlossaryApi(send))

        expect(结果).toEqual({ kind: "failed" })
        expect(calls.length).toBe(1)
      }
    })

    test("超时（注入短超时）⇒ failed，请求被 abort，不无限等", async () => {
      for (const { 调用 } of 四个调用) {
        let aborted = false
        const send: ProofreadFetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true
              reject(new DOMException("The operation was aborted.", "AbortError"))
            })
          })

        const 开始 = Date.now()
        const 结果 = await 调用(createGlossaryApi(send, 5))
        expect(结果).toEqual({ kind: "failed" })
        expect(aborted).toBe(true)
        expect(Date.now() - 开始).toBeLessThan(1000)
      }
    })

    test("超时兜底不认 signal 的注入替身（Promise.race）⇒ failed", async () => {
      const send: ProofreadFetch = () => new Promise(() => {})

      const 开始 = Date.now()
      const 结果 = await createGlossaryApi(send, 10).project(项目ID)

      expect(结果).toEqual({ kind: "failed" })
      expect(Date.now() - 开始).toBeLessThan(1000)
    })

    test("默认超时 15 秒", () => {
      expect(TIMEOUT_MS).toBe(15_000)
    })

    test("[FR-015] 成功与失败路径都不写 localStorage / IndexedDB", async () => {
      const storage = globalThis.localStorage
      const setItem = spyOn(storage, "setItem")
      const removeItem = spyOn(storage, "removeItem")
      const clear = spyOn(storage, "clear")

      const 原indexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")
      const idb访问: string[] = []
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        value: new Proxy(
          {},
          {
            get(_目标, 键) {
              idb访问.push(String(键))
              return () => {
                throw new Error("不应访问 IndexedDB")
              }
            },
          },
        ),
      })

      try {
        const { send } = 替身(({ input }) => {
          if (input.startsWith("/openhive/voice/glossary?projectId=")) return json(项目快照)
          if (input === "/openhive/voice/glossary/project") return json(项目快照)
          return json(全局快照)
        })
        const api = createGlossaryApi(send)
        await api.project(项目ID)
        await api.saveProject(项目ID, ["循证行动"])
        await api.global()
        await api.saveGlobal(["循证行动"])

        const 失败 = 替身(() => json({ error: "forbidden", code: "forbidden" }, 403))
        await createGlossaryApi(失败.send).project(项目ID)
      } finally {
        if (原indexedDB) Object.defineProperty(globalThis, "indexedDB", 原indexedDB)
        else Reflect.deleteProperty(globalThis, "indexedDB")
        setItem.mockRestore()
        removeItem.mockRestore()
        clear.mockRestore()
      }

      expect(setItem.mock.calls.length).toBe(0)
      expect(removeItem.mock.calls.length).toBe(0)
      expect(clear.mock.calls.length).toBe(0)
      expect(idb访问).toEqual([])
    })
  })
})

describe("032 共享词条工具（弹窗/设置页同源）", () => {
  test("[032] 解析词条：按换行/中英文逗号/顿号切分、trim 去空项、保持原顺序", () => {
    expect(解析词条("甲词、乙词，丙词,丁词\n戊词\r\n\n 己词 ")).toEqual([
      "甲词",
      "乙词",
      "丙词",
      "丁词",
      "戊词",
      "己词",
    ])
    expect(解析词条("  ,, 、\n ")).toEqual([])
  })

  test("[032] 词表相等：顺序敏感、内容敏感；需覆盖确认只在「他处已改且提交词也不等于最新」时为真", () => {
    expect(词表相等(["甲", "乙"], ["甲", "乙"])).toBe(true)
    expect(词表相等(["甲", "乙"], ["乙", "甲"])).toBe(false)
    expect(词表相等(["甲"], ["甲", "乙"])).toBe(false)

    expect(需覆盖确认(["甲"], ["乙"], ["甲"])).toBe(false) // 他处没改 ⇒ 不需要确认
    expect(需覆盖确认(["甲"], ["乙"], ["乙"])).toBe(false) // 提交词已等于最新 ⇒ 幂等，不需要确认
    expect(需覆盖确认(["甲"], ["乙"], ["丙"])).toBe(true) // 他处改了且提交词不同 ⇒ 必须确认
  })
})

describe("032 扩展 · 90 天未命中、清理/恢复 API 与导入导出纯函数", () => {
  const 未用项 = [
    { term: "旧词甲", matchCount: 0, lastMatchedAt: null, timeCreated: 100 },
    { term: "旧词乙", matchCount: 3, lastMatchedAt: 200, timeCreated: 50 },
  ]

  test("[FR-015] unusedProject / unusedGlobal：GET 路径、projectId 与 days 查询参数、严格解析", async () => {
    const 项目应答 = { projectId: 项目ID, days: 90, terms: 未用项 }
    const { send, calls } = 替身(({ input }) =>
      input.startsWith("/openhive/voice/glossary/unused") || input.startsWith("/openhive/voice/glossary/global/unused")
        ? json(input.startsWith("/openhive/voice/glossary/global/unused") ? { days: 90, terms: 未用项 } : 项目应答)
        : json({}, 404),
    )
    const api = createGlossaryApi(send)

    const 项目结果 = await api.unusedProject(项目ID)
    expect(项目结果).toEqual({ kind: "ok", value: 项目应答 })
    expect(calls[0]?.input).toBe(`/openhive/voice/glossary/unused?projectId=${encodeURIComponent(项目ID)}`)
    expect(calls[0]?.init?.method).toBe("GET")

    const 带天数 = await api.unusedProject(项目ID, 7)
    expect(calls[1]?.input).toBe(
      `/openhive/voice/glossary/unused?projectId=${encodeURIComponent(项目ID)}&days=7`,
    )
    expect(带天数.kind).toBe("ok")

    const 全局结果 = await api.unusedGlobal()
    expect(全局结果).toEqual({ kind: "ok", value: { days: 90, terms: 未用项 } })
    expect(calls[2]?.input).toBe("/openhive/voice/glossary/global/unused")

    const 全局带天数 = await api.unusedGlobal(30)
    expect(calls[3]?.input).toBe("/openhive/voice/glossary/global/unused?days=30")
    expect(全局带天数.kind).toBe("ok")
  })

  test("[FR-016] unused 形状严格：多余键/类型错 ⇒ failed", async () => {
    const badShapes = [
      { projectId: 项目ID, days: 90, terms: 未用项, extra: 1 },
      { projectId: 项目ID, days: "90", terms: 未用项 },
      { projectId: 项目ID, days: 90, terms: [{ term: "旧词", matchCount: 0, lastMatchedAt: null }] },
      { projectId: 项目ID, days: 90, terms: [{ term: "旧词", matchCount: 0, lastMatchedAt: "x", timeCreated: 1 }] },
    ]
    for (const shape of badShapes) {
      const { send } = 替身(() => json(shape))
      const 结果 = await createGlossaryApi(send).unusedProject(项目ID)
      expect(结果.kind).toBe("failed")
    }
  })

  test("[FR-016] cleanup / restore：POST JSON 体、scope 与 projectId 按需携带、严格解析", async () => {
    const { send, calls } = 替身(({ input }) => {
      if (input === "/openhive/voice/glossary/cleanup") return json({ scope: "project", cleaned: ["旧词甲"] })
      if (input === "/openhive/voice/glossary/restore") return json({ scope: "global", restored: ["全局词"] })
      return json({}, 404)
    })
    const api = createGlossaryApi(send)

    const 清理 = await api.cleanup({ scope: "project", projectId: 项目ID, terms: ["旧词甲"] })
    expect(清理).toEqual({ kind: "ok", value: { scope: "project", cleaned: ["旧词甲"] } })
    expect(calls[0]?.input).toBe("/openhive/voice/glossary/cleanup")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.credentials).toBe("same-origin")
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json")
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ scope: "project", projectId: 项目ID, terms: ["旧词甲"] }))

    const 恢复 = await api.restore({ scope: "global", terms: ["全局词"] })
    expect(恢复).toEqual({ kind: "ok", value: { scope: "global", restored: ["全局词"] } })
    expect(calls[1]?.input).toBe("/openhive/voice/glossary/restore")
    expect(calls[1]?.init?.method).toBe("POST")
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ scope: "global", terms: ["全局词"] }))

    // 形状不符（scope 非法/缺 cleaned/多余字段）⇒ failed。
    for (const bad of [
      { kind: "cleanup", value: { scope: "personal", cleaned: [] } },
      { kind: "cleanup", value: { scope: "project", cleaned: ["甲"], extra: 1 } },
      { kind: "restore", value: { scope: "global", restored: "不是数组" } },
    ] as const) {
      const { send: badSend } = 替身(() => json(bad.value, 200))
      const apiBad = createGlossaryApi(badSend)
      const 结果 =
        bad.kind === "cleanup"
          ? await apiBad.cleanup({ scope: "project", projectId: 项目ID, terms: ["甲"] })
          : await apiBad.restore({ scope: "global", terms: ["甲"] })
      expect(结果.kind).toBe("failed")
    }
  })

  test("导入预览：去重、非法词条定位、超限判定；导出为 UTF-8 文本每行一词；解析剥离 BOM", () => {
    const 限 = { termMin: 2, termMax: 5, limit: 3 }
    const 预览 = 生成导入预览("\uFEFF旧词甲\n旧词甲\n 合法词 \n一\n有 空格\n太长词条甲乙\n", 限)
    expect(预览.rawCount).toBe(6)
    expect(预览.valid).toEqual(["旧词甲", "合法词"])
    expect(预览.invalid).toEqual([3, 4, 5])
    expect(预览.duplicates).toBe(1)
    expect(预览.overLimit).toBe(false)

    const 超限 = 生成导入预览("词甲\n词乙\n词丙\n词丁", { ...限, limit: 3 })
    expect(超限.valid).toEqual(["词甲", "词乙", "词丙", "词丁"])
    expect(超限.overLimit).toBe(true)

    const 空 = 生成导入预览(" \n 、", 限)
    expect(空.rawCount).toBe(0)
    expect(空.valid).toEqual([])

    expect(导出词条文本(["词甲", "词乙"])).toBe("词甲\n词乙\n")
    expect(导出词条文本([])).toBe("")
    expect(解析词条("\uFEFF词甲\n词乙")).toEqual(["词甲", "词乙"])
    expect(去重词条(["甲", "乙", "甲"])).toEqual(["甲", "乙"])
  })
})
