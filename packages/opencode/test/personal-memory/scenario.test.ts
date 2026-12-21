import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { migrate } from "@opencode-ai/auth/migrate"
import { recordProject } from "@opencode-ai/auth/project-member"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import { clearScenarioTagCache, scenarioTagsOf } from "../../src/personal-memory/scenario"

const databases: ProductionDb[] = []

beforeEach(() => clearScenarioTagCache())
afterEach(async () => {
  clearScenarioTagCache()
  await Promise.all(databases.splice(0).map((database) => database.stop()))
})

describe("scenarioTagsOf：场景标签只来自 auth.project_meta.type", () => {
  test("private 项目返回 ['private']", async () => {
    expect(await scenarioTagsOf("project-private", { readProjectType: async () => "private" })).toEqual(["private"])
  })

  test("shared 项目返回 ['shared']", async () => {
    expect(await scenarioTagsOf("project-shared", { readProjectType: async () => "shared" })).toEqual(["shared"])
  })

  test("查不到 / 未知类型 / 空 projectId ⇒ 空集", async () => {
    expect(await scenarioTagsOf("project-missing", { readProjectType: async () => null })).toEqual([])
    expect(await scenarioTagsOf("project-weird", { readProjectType: async () => "secret" })).toEqual([])
    expect(await scenarioTagsOf(null, { readProjectType: async () => "private" })).toEqual([])
    expect(await scenarioTagsOf("", { readProjectType: async () => "private" })).toEqual([])
    expect(await scenarioTagsOf("../escape", { readProjectType: async () => "private" })).toEqual([])
  })

  test("进程内按 projectId 缓存：第二次命中不重复查库", async () => {
    let calls = 0
    const options = {
      readProjectType: async () => {
        calls += 1
        return "shared"
      },
    }
    expect(await scenarioTagsOf("project-cache-hit", options)).toEqual(["shared"])
    expect(await scenarioTagsOf("project-cache-hit", options)).toEqual(["shared"])
    expect(calls).toBe(1)
  })

  test("读取抛错 fail-safe 返回空集，且不缓存错误结果（下次可恢复）", async () => {
    let calls = 0
    const broken = {
      readProjectType: async () => {
        calls += 1
        throw new Error("db down")
      },
    }
    await expect(scenarioTagsOf("project-error", broken)).resolves.toEqual([])
    expect(calls).toBe(1)

    const healthy = {
      readProjectType: async () => {
        calls += 1
        return "private"
      },
    }
    expect(await scenarioTagsOf("project-error", healthy)).toEqual(["private"])
    expect(calls).toBe(2)
  })

  test("默认数据源读取真库 auth.project_meta.type（private / shared / 无行）", async () => {
    const pg = await startProductionDb()
    databases.push(pg)
    await migrate(pg.db)
    await recordProject(pg.db, { projectId: "p-private", name: "甲项目", type: "private" })
    await recordProject(pg.db, { projectId: "p-shared", name: "乙项目", type: "shared" })

    expect(await scenarioTagsOf("p-private", { env: process.env })).toEqual(["private"])
    expect(await scenarioTagsOf("p-shared", { env: process.env })).toEqual(["shared"])
    expect(await scenarioTagsOf("p-missing", { env: process.env })).toEqual([])
    // 缓存命中：同一 projectId 再问一次不触碰库（直接用已缓存结果）
    expect(await scenarioTagsOf("p-shared", { env: process.env })).toEqual(["shared"])
  })
})
