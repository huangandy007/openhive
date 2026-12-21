import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { archiveProject, type ArchiveProjectDeps } from "../../src/server/openhive/archive"
import type { ArchiveCheckpointInput } from "../../src/personal-memory/triggers"

const MEMBER_ID = "u_t012_archive"
const PROJECT_ID = "proj_t012_archive"
const MINIO = {
  endpoint: "127.0.0.1:9000",
  bucket: "openhive",
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
  useSSL: false,
} as const

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t012-archive-"))
  tempDirs.push(dir)
  return dir
}

function fakePg(order: string[], memberRows: readonly Record<string, unknown>[]) {
  let calls = 0
  return {
    get calls() {
      return calls
    },
    execute: async () => {
      calls += 1
      if (calls === 1) {
        order.push("members")
        return memberRows
      }
      order.push("markArchived")
      return []
    },
  }
}

describe("T012 归档前有界检查点", () => {
  test("归档前检查点被调用一次，且发生在备份/归档标记之前", async () => {
    const root = await tempDir()
    const order: string[] = []
    const pg = fakePg(order, [{ user_id: MEMBER_ID, role: "owner" }])
    const seen: ArchiveCheckpointInput[] = []

    await archiveProject(
      {
        root,
        minio: MINIO,
        pg: pg as unknown as ArchiveProjectDeps["pg"],
        preArchiveCheckpoint: async (input) => {
          order.push("checkpoint")
          seen.push(input)
        },
      },
      PROJECT_ID,
    )

    expect(seen.length).toBe(1)
    expect(seen[0]?.projectId).toBe(PROJECT_ID)
    expect(seen[0]?.root).toBe(root)
    expect(seen[0]?.members.map((member) => member.userId)).toEqual([MEMBER_ID])
    expect(order).toEqual(["members", "checkpoint", "markArchived"])
    expect(pg.calls).toBe(2)
  })

  test("检查点抛错不阻断归档：继续标记已归档，日志只记固定字段", async () => {
    const root = await tempDir()
    const order: string[] = []
    const pg = fakePg(order, [{ user_id: MEMBER_ID, role: "owner" }])
    const 记录: unknown[][] = []
    const 原warn = console.warn
    console.warn = (...args: unknown[]) => {
      记录.push(args)
    }
    let checkpointCalls = 0
    try {
      await archiveProject(
        {
          root,
          minio: MINIO,
          pg: pg as unknown as ArchiveProjectDeps["pg"],
          preArchiveCheckpoint: async () => {
            checkpointCalls += 1
            throw new Error("secret-checkpoint-failure")
          },
        },
        PROJECT_ID,
      )
    } finally {
      console.warn = 原warn
    }

    expect(checkpointCalls).toBe(1)
    expect(order).toEqual(["members", "markArchived"])
    expect(pg.calls).toBe(2)
    const serialized = JSON.stringify(记录)
    expect(serialized.includes("secret-checkpoint-failure")).toBe(false)
    expect(serialized.includes(PROJECT_ID)).toBe(true)
  })

  test("检查点挂起不阻塞归档：归档在检查点未完成时即完成", async () => {
    const root = await tempDir()
    const order: string[] = []
    const pg = fakePg(order, [{ user_id: MEMBER_ID, role: "owner" }])
    let release: (() => void) | undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      const archived = archiveProject(
        {
          root,
          minio: MINIO,
          pg: pg as unknown as ArchiveProjectDeps["pg"],
          preArchiveCheckpoint: async () => {
            order.push("checkpoint")
            await pending
          },
        },
        PROJECT_ID,
      ).then(() => "archived" as const)
      const outcome = await Promise.race([
        archived,
        new Promise<"timeout">((resolve) => {
          setTimeout(() => resolve("timeout"), 150)
        }),
      ])
      expect(outcome).toBe("archived")
      expect(order).toEqual(["members", "checkpoint", "markArchived"])
      expect(pg.calls).toBe(2)
    } finally {
      release?.()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  })

  test("检查点异步拒绝不阻断归档，日志只记固定字段", async () => {
    const root = await tempDir()
    const order: string[] = []
    const pg = fakePg(order, [{ user_id: MEMBER_ID, role: "owner" }])
    const 记录: unknown[][] = []
    const 原warn = console.warn
    console.warn = (...args: unknown[]) => {
      记录.push(args)
    }
    try {
      await archiveProject(
        {
          root,
          minio: MINIO,
          pg: pg as unknown as ArchiveProjectDeps["pg"],
          preArchiveCheckpoint: async () => {
            throw new Error("secret-async-checkpoint-failure")
          },
        },
        PROJECT_ID,
      )
      await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      console.warn = 原warn
    }

    expect(order).toEqual(["members", "markArchived"])
    expect(pg.calls).toBe(2)
    const serialized = JSON.stringify(记录)
    expect(serialized.includes("secret-async-checkpoint-failure")).toBe(false)
    expect(serialized.includes(PROJECT_ID)).toBe(true)
    expect(serialized.includes("error_code")).toBe(true)
  })
})
