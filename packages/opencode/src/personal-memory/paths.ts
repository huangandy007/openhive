/**
 * 027 · 个人记忆受控路径构造与路径段校验（C-STORAGE-1）。
 *
 * 所有绝对路径都从 `personalMemoryDirectory(root, userId)`（`@opencode-ai/auth/workspace`）
 * 唯一出处出发；本文件不另拼 `.openhive/personal-memory`，只在其下按白名单拼相对路径。
 * 任何 `..`、分隔符注入、绝对路径或不认识的目录/文件名一律拒绝。
 */

import { isAbsolute, join, relative, resolve } from "node:path"
import { personalMemoryDirectory } from "@opencode-ai/auth/workspace"
import {
  ARCHIVE_DIRECTORIES,
  DIRECTORY_NAMES,
  FILE_NAMES,
  KIND_DIRECTORIES,
  isPersonalMemoryKind,
  type PersonalMemoryKind,
} from "./constants"

/** 条目 id：`pm_` + 12 位小写字母数字（长度固定 15）。 */
export const ENTRY_ID_PATTERN = /^pm_[a-z0-9]{12}$/
/** 提议 id：`pr_` + 12 位小写字母数字。 */
export const PROPOSAL_ID_PATTERN = /^pr_[a-z0-9]{12}$/

/** 安全路径段：非空、非 `.`/`..`、不含分隔符/冒号/NUL/控制字符。 */
export function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes(":") &&
    !/[\u0000-\u001f\u007f]/.test(segment)
  )
}

export function assertSafePathSegment(value: string, label = "路径段"): string {
  if (!isSafePathSegment(value)) throw new Error(`非法${label}：${JSON.stringify(value)}`)
  return value
}

export function isEntryId(value: string): boolean {
  return value.length === 15 && ENTRY_ID_PATTERN.test(value)
}

export function isProposalId(value: string): boolean {
  return value.length === 15 && PROPOSAL_ID_PATTERN.test(value)
}

export function assertEntryId(value: string): string {
  if (!isEntryId(value)) throw new Error(`非法条目 id：${JSON.stringify(value)}`)
  return value
}

export function assertProposalId(value: string): string {
  if (!isProposalId(value)) throw new Error(`非法提议 id：${JSON.stringify(value)}`)
  return value
}

export function assertPersonalMemoryKind(value: string): PersonalMemoryKind {
  if (!isPersonalMemoryKind(value)) throw new Error(`非法个人记忆类别：${JSON.stringify(value)}`)
  return value
}

export interface PersonalMemoryPaths {
  readonly root: string
  readonly rules: string
  readonly memory: string
  readonly inbox: string
  readonly archive: string
  readonly readme: string
  readonly agents: string
  readonly conflicts: string
  readonly promotions: string
  readonly index: string
}

/** 用户个人记忆目录及其固定子目录/文件（根唯一来自 `personalMemoryDirectory`）。 */
export function personalMemoryPaths(root: string, userId: string): PersonalMemoryPaths {
  const base = personalMemoryDirectory(root, userId)
  return {
    root: base,
    rules: join(base, DIRECTORY_NAMES.rules),
    memory: join(base, DIRECTORY_NAMES.memory),
    inbox: join(base, DIRECTORY_NAMES.inbox),
    archive: join(base, DIRECTORY_NAMES.archive),
    readme: join(base, FILE_NAMES.readme),
    agents: join(base, FILE_NAMES.agents),
    conflicts: join(base, FILE_NAMES.conflicts),
    promotions: join(base, FILE_NAMES.promotions),
    index: join(base, FILE_NAMES.index),
  }
}

/** 条目相对路径：`rules/<id>.md` 或 `memory/<类别目录>/<id>.md`。 */
export function entryRelativePath(kind: PersonalMemoryKind, entryId: string): string {
  const safeKind = assertPersonalMemoryKind(kind)
  const safeId = assertEntryId(entryId)
  return `${KIND_DIRECTORIES[safeKind]}/${safeId}.md`
}

export function entryPath(
  root: string,
  userId: string,
  kind: PersonalMemoryKind,
  entryId: string,
): string {
  return join(personalMemoryDirectory(root, userId), entryRelativePath(kind, entryId))
}

/** 归档条目相对路径：`_archive/<归档目录>/<id>.md`。 */
export function archiveEntryRelativePath(kind: PersonalMemoryKind, entryId: string): string {
  const safeKind = assertPersonalMemoryKind(kind)
  const safeId = assertEntryId(entryId)
  return `${DIRECTORY_NAMES.archive}/${ARCHIVE_DIRECTORIES[safeKind]}/${safeId}.md`
}

export function archiveEntryPath(
  root: string,
  userId: string,
  kind: PersonalMemoryKind,
  entryId: string,
): string {
  return join(personalMemoryDirectory(root, userId), archiveEntryRelativePath(kind, entryId))
}

/** 待确认提议相对路径：`_inbox/<pr_...>.json`。 */
export function proposalRelativePath(proposalId: string): string {
  return `${DIRECTORY_NAMES.inbox}/${assertProposalId(proposalId)}.json`
}

export function proposalPath(root: string, userId: string, proposalId: string): string {
  return join(personalMemoryDirectory(root, userId), proposalRelativePath(proposalId))
}

const FIXED_FILES = new Set<string>([
  FILE_NAMES.readme,
  FILE_NAMES.agents,
  FILE_NAMES.conflicts,
  FILE_NAMES.promotions,
  FILE_NAMES.index,
])

const MEMORY_SUBDIRECTORIES = new Set<string>([
  DIRECTORY_NAMES.experiences,
  DIRECTORY_NAMES.procedures,
  DIRECTORY_NAMES.knowledge,
  DIRECTORY_NAMES.methods,
])

const ARCHIVE_SUBDIRECTORIES = new Set<string>([
  DIRECTORY_NAMES.rules,
  DIRECTORY_NAMES.experiences,
  DIRECTORY_NAMES.procedures,
  DIRECTORY_NAMES.knowledge,
  DIRECTORY_NAMES.methods,
])

function isEntryFile(name: string): boolean {
  return name.endsWith(".md") && isEntryId(name.slice(0, -3))
}

function isProposalFile(name: string): boolean {
  return name.endsWith(".json") && isProposalId(name.slice(0, -5))
}

/** 相对个人记忆根的白名单路径（C-STORAGE-1）；同时拒绝任何 `..` 与分隔符注入。 */
export function isAllowedPersonalMemoryRelativePath(relativePath: string): boolean {
  if (!relativePath) return false
  if (relativePath.startsWith("/") || relativePath.endsWith("/")) return false
  if (relativePath.includes("\\")) return false
  const segments = relativePath.split("/")
  if (segments.some((segment) => !isSafePathSegment(segment))) return false

  if (segments.length === 1) return FIXED_FILES.has(segments[0]!)

  if (segments.length === 2 && segments[0] === DIRECTORY_NAMES.rules) {
    return isEntryFile(segments[1]!)
  }
  if (segments.length === 2 && segments[0] === DIRECTORY_NAMES.inbox) {
    return isProposalFile(segments[1]!)
  }

  if (segments.length === 3) {
    if (segments[0] === DIRECTORY_NAMES.memory && MEMORY_SUBDIRECTORIES.has(segments[1]!)) {
      return isEntryFile(segments[2]!)
    }
    if (segments[0] === DIRECTORY_NAMES.archive) {
      if (segments[1] === DIRECTORY_NAMES.inbox) return isProposalFile(segments[2]!)
      if (ARCHIVE_SUBDIRECTORIES.has(segments[1]!)) return isEntryFile(segments[2]!)
    }
  }

  return false
}

function isWithin(base: string, target: string): boolean {
  const rel = relative(resolve(base), resolve(target))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel)
}

/**
 * 解析白名单内相对路径到用户个人记忆根下。
 *
 * 先过白名单（包含路径段校验与 `..` 拒绝），再以 `relative` 复核目标确在根内（纵深防御）。
 */
export function resolvePersonalMemoryPath(root: string, userId: string, relativePath: string): string {
  const base = personalMemoryDirectory(root, userId)
  if (!isAllowedPersonalMemoryRelativePath(relativePath)) {
    throw new Error(`非法个人记忆相对路径：${JSON.stringify(relativePath)}`)
  }
  const target = join(base, ...relativePath.split("/"))
  if (!isWithin(base, target)) {
    throw new Error(`个人记忆路径越出用户目录：${JSON.stringify(relativePath)}`)
  }
  return target
}
