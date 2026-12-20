import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { serializeEntry } from "../../src/personal-memory/frontmatter"
import { entryPath, personalMemoryPaths } from "../../src/personal-memory/paths"
import {
  atomicWriteFile,
  probePersonalMemoryRoot,
  readEntry,
  readEntryFile,
  scanEntries,
  writeEntry,
  type AtomicFileHandle,
  type StorageDeps,
} from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t003_test"
const ENTRY_ID = "pm_a1b2c3d4e5f6"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-storage-"))
  tempDirs.push(dir)
  return dir
}

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: ENTRY_ID,
    kind: "preference",
    scope: "global",
    status: "active",
    title: "结论先行",
    body: "先给结论，再给依据。",
    source: { type: "conversation", ref: "ses_xxx" },
    confidence: "CONFIRMED",
    confirmed_by: "u_xxx",
    confirmed_at: "2026-12-20T10:00:00Z",
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

function errno(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe("FR-006 原子写（同目录临时文件 → fsync → rename，失败清理）", () => {
  test("FR-006 原子写成功：父目录自动创建、内容完整、无 .tmp- 残留", async () => {
    const dir = await tempDir()
    const target = join(dir, "rules", `${ENTRY_ID}.md`)
    const result = await atomicWriteFile(target, "内容\n")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.path).toBe(target)
    expect(await readFile(target, "utf8")).toBe("内容\n")
    expect(await readdir(join(dir, "rules"))).toEqual([`${ENTRY_ID}.md`])
  })

  test("FR-006 写路径顺序固定：同目录临时文件 → 写入 → fsync → 关闭 → rename 覆盖目标", async () => {
    const dir = await tempDir()
    const target = join(dir, "entry.md")
    const events: string[] = []
    const deps: StorageDeps = {
      randomToken: () => "fixed123",
      openFile: async (path, flags): Promise<AtomicFileHandle> => {
        events.push(`open:${flags}:${basename(path)}`)
        return {
          writeFile: async (data) => {
            events.push("write")
            await writeFile(path, data)
          },
          sync: async () => {
            events.push("fsync")
          },
          close: async () => {
            events.push("close")
          },
        }
      },
      renameFile: async (from, to) => {
        events.push(`rename:${basename(from)}->${basename(to)}`)
        await rename(from, to)
      },
    }
    const result = await atomicWriteFile(target, "新内容", deps)
    expect(result.ok).toBe(true)
    expect(await readFile(target, "utf8")).toBe("新内容")
    expect(events).toEqual([
      "open:wx:entry.md.tmp-fixed123",
      "write",
      "fsync",
      "close",
      "rename:entry.md.tmp-fixed123->entry.md",
    ])
  })

  test("FR-006 fsync 失败：清理临时文件、原文件保持原样、返回 write_failed", async () => {
    const dir = await tempDir()
    const target = join(dir, "entry.md")
    await writeFile(target, "旧内容", "utf8")
    let closed = false
    const deps: StorageDeps = {
      randomToken: () => "failfsync",
      openFile: async (path): Promise<AtomicFileHandle> => ({
        writeFile: async (data) => {
          await writeFile(path, data)
        },
        sync: async () => {
          throw errno("EIO", "磁盘写入失败")
        },
        close: async () => {
          closed = true
        },
      }),
    }
    const result = await atomicWriteFile(target, "新内容", deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("write_failed")
    expect(closed).toBe(true)
    expect(await readFile(target, "utf8")).toBe("旧内容")
    expect((await readdir(dir)).filter((name) => name.includes(".tmp-")).length).toBe(0)
  })

  test("FR-006 rename 失败：清理临时文件、原文件保持原样", async () => {
    const dir = await tempDir()
    const target = join(dir, "entry.md")
    await writeFile(target, "旧内容", "utf8")
    const deps: StorageDeps = {
      randomToken: () => "failrename",
      renameFile: async () => {
        throw errno("EPERM", "重命名被拒绝")
      },
    }
    const result = await atomicWriteFile(target, "新内容", deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("write_failed")
    expect(await readFile(target, "utf8")).toBe("旧内容")
    expect((await readdir(dir)).filter((name) => name.includes(".tmp-")).length).toBe(0)
  })

  test("FR-006 目标不存在且 rename 失败：不留下半条目标文件", async () => {
    const dir = await tempDir()
    const target = join(dir, "entry.md")
    const deps: StorageDeps = {
      randomToken: () => "failcreate",
      renameFile: async () => {
        throw errno("EIO", "重命名失败")
      },
    }
    const result = await atomicWriteFile(target, "新内容", deps)
    expect(result.ok).toBe(false)
    expect((await readdir(dir)).filter((name) => name.includes(".tmp-")).length).toBe(0)
    expect((await readdir(dir)).includes("entry.md")).toBe(false)
  })

  test("FR-006 临时文件名冲突（open EEXIST）：不删除别人的同名临时文件", async () => {
    const dir = await tempDir()
    const target = join(dir, "entry.md")
    const existingTemp = `${target}.tmp-collide`
    await writeFile(existingTemp, "已有临时", "utf8")
    const deps: StorageDeps = {
      randomToken: () => "collide",
      openFile: async () => {
        throw errno("EEXIST", "文件已存在")
      },
    }
    const result = await atomicWriteFile(target, "新内容", deps)
    expect(result.ok).toBe(false)
    expect(await readFile(existingTemp, "utf8")).toBe("已有临时")
    expect((await readdir(dir)).includes("entry.md")).toBe(false)
  })
})

describe("FR-006 读取分类：empty / ok / read_failed", () => {
  test("FR-006 目录缺失 ⇒ empty；条目文件缺失 ⇒ empty", async () => {
    const root = await tempDir()
    const probe = await probePersonalMemoryRoot(root, USER_ID)
    expect(probe.status).toBe("empty")
    const paths = personalMemoryPaths(root, USER_ID)
    // 不应为了探测而创建目录。
    expect((await stat(paths.root).catch(() => null)) === null).toBe(true)

    const missing = await readEntryFile(join(root, "does-not-exist", `${ENTRY_ID}.md`))
    expect(missing.status).toBe("empty")
  })

  test("FR-006 正常条目 ⇒ ok，且按文件名校验 id", async () => {
    const dir = await tempDir()
    const target = join(dir, `${ENTRY_ID}.md`)
    await writeFile(target, serializeEntry(entry()), "utf8")
    const result = await readEntryFile(target)
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.entry.id).toBe(ENTRY_ID)

    const wrongName = join(dir, "pm_ffffffffffff.md")
    await writeFile(wrongName, serializeEntry(entry()), "utf8")
    const mismatched = await readEntryFile(wrongName)
    expect(mismatched.status).toBe("read_failed")
    if (mismatched.status !== "read_failed") return
    expect(mismatched.reason).toBe("corrupt")
  })

  test("FR-006 内容损坏 ⇒ read_failed(corrupt)；权限不足 ⇒ read_failed(permission)", async () => {
    const dir = await tempDir()
    const corrupt = join(dir, `${ENTRY_ID}.md`)
    await writeFile(corrupt, "---\nid: pm_a1b2c3d4e5f6\nkind: secret\n---\n正文\n", "utf8")
    const corruptResult = await readEntryFile(corrupt)
    expect(corruptResult.status).toBe("read_failed")
    if (corruptResult.status === "read_failed") expect(corruptResult.reason).toBe("corrupt")

    const permissionDeps: StorageDeps = {
      readText: async () => {
        throw errno("EACCES", "权限不足")
      },
    }
    const denied = await readEntryFile(corrupt, { deps: permissionDeps })
    expect(denied.status).toBe("read_failed")
    if (denied.status === "read_failed") expect(denied.reason).toBe("permission")

    const otherErrorDeps: StorageDeps = {
      readText: async () => {
        throw errno("EIO", "读盘失败")
      },
    }
    const ioError = await readEntryFile(corrupt, { deps: otherErrorDeps })
    expect(ioError.status).toBe("read_failed")
    if (ioError.status === "read_failed") expect(ioError.reason).toBe("corrupt")
  })

  test("FR-006 根路径不可读 / 不是目录 ⇒ read_failed", async () => {
    const root = await tempDir()
    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(paths.root, { recursive: true })
    const denied = await probePersonalMemoryRoot(root, USER_ID, {
      readDir: async () => {
        throw errno("EACCES", "权限不足")
      },
    })
    expect(denied.status).toBe("read_failed")
    if (denied.status === "read_failed") expect(denied.reason).toBe("permission")

    const root2 = await tempDir()
    const paths2 = personalMemoryPaths(root2, USER_ID)
    await mkdir(join(root2, USER_ID, ".openhive"), { recursive: true })
    await writeFile(paths2.root, "不是目录", "utf8")
    const notDir = await probePersonalMemoryRoot(root2, USER_ID)
    expect(notDir.status).toBe("read_failed")
    if (notDir.status === "read_failed") expect(notDir.reason).toBe("corrupt")
  })
})

describe("FR-006 乐观并发：写前比较 updated_at，不一致返回 conflict", () => {
  test("FR-006 两个并发写携带同一 expected_updated_at ⇒ 一个成功、一个 conflict，磁盘为赢家内容", async () => {
    const root = await tempDir()
    const initial = entry()
    const created = await writeEntry(root, USER_ID, initial, { expectedUpdatedAt: null })
    expect(created.ok).toBe(true)

    const first = entry({ title: "赢家一", updated_at: "2026-12-20T10:01:00Z" })
    const second = entry({ title: "赢家二", updated_at: "2026-12-20T10:02:00Z" })
    const results = await Promise.all([
      writeEntry(root, USER_ID, first, { expectedUpdatedAt: initial.updated_at }),
      writeEntry(root, USER_ID, second, { expectedUpdatedAt: initial.updated_at }),
    ])
    const okResults = results.filter((result) => result.ok)
    const conflictResults = results.filter((result) => !result.ok && result.code === "conflict")
    expect(okResults.length).toBe(1)
    expect(conflictResults.length).toBe(1)

    const winner = okResults[0]
    if (!winner.ok) return
    const loser = conflictResults[0]
    if (loser.ok || loser.code !== "conflict") return
    expect(loser.currentUpdatedAt).toBe(winner.entry.updated_at)

    const filePath = entryPath(root, USER_ID, initial.kind, initial.id)
    const diskText = await readFile(filePath, "utf8")
    const disk = await readEntryFile(filePath)
    expect(disk.status).toBe("ok")
    if (disk.status === "ok") {
      expect(disk.entry.title).toBe(winner.entry.title)
      expect(disk.entry.updated_at).toBe(winner.entry.updated_at)
    }
    expect(diskText).toContain(`title: ${winner.entry.title}`)
    const dir = join(filePath, "..")
    expect((await readdir(dir)).filter((name) => name.includes(".tmp-")).length).toBe(0)
  })

  test("FR-006 携带过期 updated_at 或创建时文件已存在 ⇒ conflict 并返回磁盘当前值", async () => {
    const root = await tempDir()
    const initial = entry()
    expect((await writeEntry(root, USER_ID, initial, { expectedUpdatedAt: null })).ok).toBe(true)

    const stale = entry({ title: "过期写", updated_at: "2026-12-20T10:05:00Z" })
    const staleResult = await writeEntry(root, USER_ID, stale, {
      expectedUpdatedAt: "2026-12-20T09:00:00Z",
    })
    expect(staleResult.ok).toBe(false)
    if (!staleResult.ok) {
      expect(staleResult.code).toBe("conflict")
      if (staleResult.code === "conflict") expect(staleResult.currentUpdatedAt).toBe(initial.updated_at)
    }

    const duplicateCreate = await writeEntry(root, USER_ID, stale, { expectedUpdatedAt: null })
    expect(duplicateCreate.ok).toBe(false)
    if (!duplicateCreate.ok) {
      expect(duplicateCreate.code).toBe("conflict")
      if (duplicateCreate.code === "conflict") {
        expect(duplicateCreate.currentUpdatedAt).toBe(initial.updated_at)
      }
    }
    const disk = await readEntry(root, USER_ID, initial.kind, initial.id)
    expect(disk.status).toBe("ok")
    if (disk.status === "ok") expect(disk.entry.title).toBe(initial.title)
  })

  test("FR-006 更新不存在条目（expected_updated_at 非 null）⇒ conflict，不新建文件", async () => {
    const root = await tempDir()
    const result = await writeEntry(root, USER_ID, entry(), {
      expectedUpdatedAt: "2026-12-20T10:00:00Z",
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("conflict")
      if (result.code === "conflict") expect(result.currentUpdatedAt).toBeNull()
    }
    const filePath = entryPath(root, USER_ID, "preference", ENTRY_ID)
    expect((await stat(filePath).catch(() => null)) === null).toBe(true)
  })

  test("FR-006 校验失败与底层写失败：不落后半条，原文件不变", async () => {
    const root = await tempDir()
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 故意构造非法 kind 测试校验
    const invalid = { ...entry(), kind: "secret" } as unknown as Entry
    const invalidResult = await writeEntry(root, USER_ID, invalid, { expectedUpdatedAt: null })
    expect(invalidResult.ok).toBe(false)
    if (!invalidResult.ok) expect(invalidResult.code).toBe("invalid_kind")
    const filePath = entryPath(root, USER_ID, "preference", ENTRY_ID)
    expect((await stat(filePath).catch(() => null)) === null).toBe(true)

    expect((await writeEntry(root, USER_ID, entry(), { expectedUpdatedAt: null })).ok).toBe(true)
    const failDeps: StorageDeps = {
      renameFile: async () => {
        throw errno("EIO", "rename failed")
      },
    }
    const failResult = await writeEntry(
      root,
      USER_ID,
      entry({ title: "新标题", updated_at: "2026-12-20T10:10:00Z" }),
      { expectedUpdatedAt: "2026-12-20T10:00:00Z", deps: failDeps },
    )
    expect(failResult.ok).toBe(false)
    if (!failResult.ok) expect(failResult.code).toBe("write_failed")
    const disk = await readEntry(root, USER_ID, "preference", ENTRY_ID)
    expect(disk.status).toBe("ok")
    if (disk.status === "ok") {
      expect(disk.entry.title).toBe("结论先行")
      expect(disk.entry.updated_at).toBe("2026-12-20T10:00:00Z")
    }
    expect((await readdir(join(filePath, ".."))).filter((name) => name.includes(".tmp-")).length).toBe(0)
  })

  test("FR-006 读取现有条目失败 ⇒ 拒绝覆盖，并记录到注入日志", async () => {
    const root = await tempDir()
    const messages: string[] = []
    const readDeps: StorageDeps = {
      readText: async () => {
        throw errno("EACCES", "权限不足")
      },
    }
    const result = await writeEntry(root, USER_ID, entry(), {
      expectedUpdatedAt: null,
      deps: readDeps,
      log: (message) => {
        messages.push(message)
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("read_failed")
    expect(messages.some((message) => message.includes("拒绝覆盖"))).toBe(true)
  })
})

describe("FR-006 扫描：只读、跳过损坏条目并记日志", () => {
  test("FR-006 scanEntries 分类读取目录缺失 ⇒ empty；损坏条目跳过且不改文件", async () => {
    const root = await tempDir()
    expect((await scanEntries(root, USER_ID)).status).toBe("empty")

    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(join(paths.rules), { recursive: true })
    const goodPath = entryPath(root, USER_ID, "preference", ENTRY_ID)
    const goodText = serializeEntry(entry())
    await writeFile(goodPath, goodText, "utf8")
    const badPath = entryPath(root, USER_ID, "iron_rule", "pm_bbbbbbbbbbbb")
    const badText = "---\nid: pm_bbbbbbbbbbbb\nkind: iron_rule\n---\n坏条目\n"
    await writeFile(badPath, badText, "utf8")

    const messages: string[] = []
    const scanned = await scanEntries(root, USER_ID, { log: (message) => messages.push(message) })
    expect(scanned.status).toBe("ok")
    if (scanned.status !== "ok") return
    expect(scanned.entries.map((item) => item.entry.id)).toEqual([ENTRY_ID])
    expect(scanned.entries[0].relativePath).toBe(`rules/${ENTRY_ID}.md`)
    expect(scanned.skipped.length).toBe(1)
    expect(scanned.skipped[0].relativePath).toBe("rules/pm_bbbbbbbbbbbb.md")
    expect(messages.some((message) => message.includes("rules/pm_bbbbbbbbbbbb.md"))).toBe(true)
    expect(await readFile(goodPath, "utf8")).toBe(goodText)
    expect(await readFile(badPath, "utf8")).toBe(badText)
  })

  test("FR-006 scanEntries 跳过隐藏临时文件，只收合法 pm_ id 的 .md", async () => {
    const root = await tempDir()
    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(join(paths.rules), { recursive: true })
    await writeFile(entryPath(root, USER_ID, "preference", ENTRY_ID), serializeEntry(entry()), "utf8")
    await writeFile(join(paths.rules, "notes.md"), "随手记", "utf8")
    await writeFile(join(paths.rules, `${ENTRY_ID}.md.tmp-abc`), "临时", "utf8")
    await writeFile(join(paths.rules, `pm_zzzzzzzzzzzz.md`), "非条目文件", "utf8")
    const scanned = await scanEntries(root, USER_ID)
    expect(scanned.status).toBe("ok")
    if (scanned.status !== "ok") return
    expect(scanned.entries.map((item) => item.relativePath)).toEqual([`rules/${ENTRY_ID}.md`])
  })
})
