/**
 * 027 · 个人记忆多文件事务辅助（T005）。
 *
 * 文件真相模型下，一次确认 / 冲突处理会同时改提议、条目（活跃/归档）、索引与冲突记录。
 * 本模块提供最小可用的「操作前字节快照 + 失败逆序还原」：
 * - `FileJournal.capture` 在动手前读入全部相关文件的原字节（缺席记 `null`）；
 * - `FileJournal.rollback` 按逆序把存在过的文件原子写回原字节、把新建的文件删除；
 * - 还原失败只记日志，不抛出（业务流程仍返回原始失败结果）。
 *
 * 只做本进程内串行化（`withProposalMutationLock`）；跨进程并发不在 MVP 范围。
 */

import { randomUUID } from "node:crypto"
import { KIND_IDS } from "./constants"
import { formatUtcTimestamp } from "./frontmatter"
import {
  archiveEntryPath,
  entryPath,
  personalMemoryPaths,
} from "./paths"
import {
  atomicWriteFile,
  errorCodeOf,
  resolveStorageDeps,
  withPathLock,
  type LogFn,
  type StorageDeps,
} from "./storage"

export interface TransactionOptions {
  readonly deps?: StorageDeps
  readonly log?: LogFn
}

export interface JournalCaptureResult {
  readonly ok: boolean
  readonly code?: "read_failed"
  readonly message?: string
}

export function timestampOfNow(now?: () => Date): string {
  return formatUtcTimestamp((now ?? (() => new Date()))())
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 生成 `pm_` / `pr_` / `cf_` + 12 位小写字母数字编号（测试可经 `deps.randomToken` 注入）。 */
export function generateId(prefix: "pm" | "pr" | "cf", deps?: StorageDeps): string {
  const tokenSource = deps?.randomToken ?? (() => randomUUID())
  const raw = tokenSource().toLowerCase().replace(/[^a-z0-9]/g, "")
  const token = raw.padEnd(12, "0").slice(0, 12)
  return `${prefix}_${token}`
}

/** 某条目 id 在全部类别下可能落盘的活跃/归档路径（用于事务快照）。 */
export function entryPathsForId(root: string, userId: string, entryId: string): string[] {
  const paths: string[] = []
  for (const kind of KIND_IDS) {
    paths.push(entryPath(root, userId, kind, entryId))
    paths.push(archiveEntryPath(root, userId, kind, entryId))
  }
  return paths
}

export function proposalMutationLockKey(root: string, userId: string): string {
  return `${personalMemoryPaths(root, userId).root}::proposal-mutations`
}

export function withProposalMutationLock<T>(
  root: string,
  userId: string,
  task: () => Promise<T>,
): Promise<T> {
  return withPathLock(proposalMutationLockKey(root, userId), task)
}

interface JournalEntry {
  readonly path: string
  readonly bytes: string | null
}

export class FileJournal {
  private readonly entries: JournalEntry[] = []
  private readonly seen = new Set<string>()

  constructor(
    private readonly root: string,
    private readonly userId: string,
    private readonly options: TransactionOptions = {},
  ) {
    void this.root
    void this.userId
  }

  async capture(paths: readonly string[]): Promise<JournalCaptureResult> {
    const d = resolveStorageDeps(this.options.deps)
    const log = this.options.log ?? d.log
    for (const path of paths) {
      if (this.seen.has(path)) continue
      this.seen.add(path)
      let bytes: string | null
      try {
        bytes = await d.readText(path)
      } catch (error) {
        const code = errorCodeOf(error)
        if (code === "ENOENT") {
          bytes = null
        } else {
          log(`[personal-memory] 事务快照读取失败，已中止操作：${path}`)
          return { ok: false, code: "read_failed", message: "读取文件失败，请稍后再试" }
        }
      }
      this.entries.push({ path, bytes })
    }
    return { ok: true }
  }

  async rollback(): Promise<void> {
    const d = resolveStorageDeps(this.options.deps)
    const log = this.options.log ?? d.log
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index]!
      if (entry.bytes === null) {
        try {
          await d.removeFile(entry.path)
        } catch (error) {
          log(`[personal-memory] 事务回滚删除文件失败 (rollback_cleanup)：${errorMessageOf(error)}`)
        }
        continue
      }
      const written = await atomicWriteFile(entry.path, entry.bytes, this.options.deps)
      if (!written.ok) {
        log(`[personal-memory] 事务回滚还原文件失败 (rollback_cleanup)：${written.message}`)
      }
    }
  }
}
