/**
 * 027 fix wave · Important 2：取消/超时不得残留提议或计次。
 *
 * - 判定期取消：AbortSignal 透传到 judge 底层调用，立即 abort，补偿 proposeCalls。
 * - 写入期取消：createProposal 发现取消后清理已落盘提议文件、不写审计，propose-flow 补偿计次。
 * - 保留 T014「工具路径计费先行」：普通校验失败仍计次，不被取消补偿误退。
 */

import { afterEach, describe, expect, test } from "bun:test"
import type { Audit } from "@opencode-ai/auth/audit"
import { Effect } from "effect"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PersonalMemoryAuditOptions } from "../../src/personal-memory/audit-adapter"
import { personalMemoryConfig } from "../../src/personal-memory/constants"
import { createAiJudge } from "../../src/personal-memory/judge-ai"
import { createStubJudge } from "../../src/personal-memory/judge"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import { runProposeFlow } from "../../src/personal-memory/propose-flow"
import {
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { resolveStorageDeps, type StorageDeps } from "../../src/personal-memory/storage"

const USER_ID = "u_fixwave_cancel"
const SESSION_ID = "ses_fixwave_cancel"
const T0 = "2026-12-20T10:00:00Z"
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-cancel-"))
  tempDirs.push(dir)
  return dir
}

function makeSessionStore() {
  const sessions = new Map<string, { id: string; title: string; metadata: Record<string, unknown> | undefined }>()
  const store = {
    get: (id: string) =>
      Effect.succeed(
        sessions.get(id) ?? {
          id,
          title: "普通会话",
          metadata: undefined,
        },
      ),
    setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) =>
      Effect.sync(() => {
        if (input.sessionID === undefined) return
        const previous = sessions.get(input.sessionID)
        sessions.set(input.sessionID, {
          id: input.sessionID,
          title: previous?.title ?? "普通会话",
          metadata: input.metadata,
        })
      }),
  } as unknown as SessionStateStore
  return {
    store,
    stateOf: (sessionID: string) =>
      readPersonalMemorySessionMetadata(sessions.get(sessionID)?.metadata).state,
    metadataOf: (sessionID: string) => sessions.get(sessionID)?.metadata,
  }
}

function captureAudit(): {
  readonly events: Audit.AuditEventInput[]
  readonly audit: PersonalMemoryAuditOptions
} {
  const events: Audit.AuditEventInput[] = []
  return {
    events,
    audit: {
      target: { execute: async () => [] } as unknown as Audit.AuditTarget,
      actor: { actorId: USER_ID, actorName: "测试民警", actorPoliceNo: "" },
      record: async (_target, event) => {
        events.push(event)
      },
      warn: () => {},
    },
  }
}

function validInput(overrides: Record<string, unknown> = {}) {
  return {
    action: "create",
    kind: "method",
    kind_reason: "可复用的分析方法",
    scope: "global",
    title: "先列清单再分析",
    body: "分析前先列出材料清单，再逐项核对。",
    source: { type: "conversation", ref: "ses_fixwave_cancel" },
    confidence: "INFERRED",
    applicable_when: "处理结构化材料时",
    not_applicable_when: "用户只要口头结论时",
    target_entry_id: null,
    ...overrides,
  }
}

async function treeFiles(root: string, userId = USER_ID): Promise<string[]> {
  const files: string[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let children
    try {
      children = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return
      throw error
    }
    for (const child of children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix === "" ? child.name : `${prefix}/${child.name}`
      const abs = join(dir, child.name)
      if (child.isDirectory()) await walk(abs, rel)
      else files.push(rel)
    }
  }
  await walk(join(root, userId), "")
  return files
}

async function inboxFiles(root: string): Promise<string[]> {
  try {
    return (await readdir(personalMemoryPaths(root, USER_ID).inbox)).filter((name) => name.endsWith(".json"))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return []
    throw error
  }
}

function flowBase(root: string, fake: ReturnType<typeof makeSessionStore>) {
  return {
    root,
    userId: USER_ID,
    sessionID: SESSION_ID,
    messageID: "msg_fixwave_cancel",
    projectId: null,
    env: {},
    config: personalMemoryConfig({}),
    sessions: fake.store,
    now: () => new Date(T0),
  }
}

describe("Important 2 · propose-flow 取消/超时", () => {
  test("判定期取消：AbortSignal 透传到 judge 底层并立即 abort，无提议、无计次、无审计", async () => {
    const root = await tempDir()
    const fake = makeSessionStore()
    const audit = captureAudit()
    let received: AbortSignal | undefined
    let startedResolve: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const judge = createAiJudge(() => async (input) => {
      received = input.signal
      startedResolve?.()
      return await new Promise((_, reject) => {
        input.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      })
    })
    const controller = new AbortController()
    const pending = runProposeFlow({
      ...flowBase(root, fake),
      input: validInput(),
      signal: controller.signal,
      loadAudit: async () => audit.audit,
      loadGateContext: async () => ({ knownNames: [], judge }),
    })
    await started
    expect(received?.aborted).toBe(false)
    controller.abort()
    const result = await pending
    expect(result).toEqual({ kind: "rejected", code: "cancelled", message: "已取消" })
    expect(received?.aborted).toBe(true)
    expect(await inboxFiles(root)).toEqual([])
    expect(await treeFiles(root)).toEqual([])
    expect(fake.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(audit.events.length).toBe(0)
  })

  test("写入期取消：已落盘提议被清理，无计次残留、无审计、无后续副作用", async () => {
    const root = await tempDir()
    const fake = makeSessionStore()
    const audit = captureAudit()
    const base = resolveStorageDeps()
    const controller = new AbortController()
    let abortedWhileWriting = false
    const deps: StorageDeps = {
      ...base,
      renameFile: async (from, to) => {
        await base.renameFile(from, to)
        if (to.includes("_inbox") && to.endsWith(".json")) {
          abortedWhileWriting = true
          controller.abort()
        }
      },
    }
    const result = await runProposeFlow({
      ...flowBase(root, fake),
      deps,
      input: validInput(),
      signal: controller.signal,
      loadAudit: async () => audit.audit,
      loadGateContext: async () => ({ knownNames: [], judge: createStubJudge() }),
    })
    expect(abortedWhileWriting).toBe(true)
    expect(result).toEqual({ kind: "rejected", code: "cancelled", message: "已取消" })
    expect(await inboxFiles(root)).toEqual([])
    expect(await treeFiles(root)).toEqual([])
    expect(fake.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(audit.events.length).toBe(0)
  })

  test("开始前已取消：不启动 judge，零提议、零计次、零审计", async () => {
    const root = await tempDir()
    const fake = makeSessionStore()
    const audit = captureAudit()
    let judgeCalls = 0
    const judge = createStubJudge({
      classify: async () => {
        judgeCalls += 1
        return { nonFact: "pass" }
      },
    })
    const controller = new AbortController()
    controller.abort()
    const result = await runProposeFlow({
      ...flowBase(root, fake),
      input: validInput(),
      signal: controller.signal,
      loadAudit: async () => audit.audit,
      loadGateContext: async () => ({ knownNames: [], judge }),
    })
    expect(result).toEqual({ kind: "rejected", code: "cancelled", message: "已取消" })
    expect(judgeCalls).toBe(0)
    expect(await treeFiles(root)).toEqual([])
    expect(fake.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(audit.events.length).toBe(0)
  })

  test("保留 T014 计费先行裁定：未取消的普通校验失败仍计 proposeCalls", async () => {
    const root = await tempDir()
    const fake = makeSessionStore()
    const result = await runProposeFlow({
      ...flowBase(root, fake),
      input: { action: "create" },
      loadGateContext: async () => ({ knownNames: [], judge: createStubJudge() }),
    })
    expect(result.kind).toBe("rejected")
    expect(fake.stateOf(SESSION_ID).proposeCalls).toBe(1)
  })
})
