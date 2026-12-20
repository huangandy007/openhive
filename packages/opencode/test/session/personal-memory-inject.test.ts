import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Layer } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MCP } from "../../src/mcp"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { rebuildIndex } from "../../src/personal-memory/index-store"
import { INJECTION_READ_FAILED_MESSAGE, RESIDENT_SECTION_TITLE } from "../../src/personal-memory/inject"
import { writeEntry, type LogFn } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"
import { testEffect } from "../lib/effect"

const USER_ID = "u_t012_inject"
const T0 = "2026-12-20T10:00:00Z"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t012-inject-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: "pm_aaaaaaaaaaaa",
    kind: "iron_rule",
    scope: "global",
    status: "active",
    title: "先查后改",
    body: "改文件前先查清依赖。",
    source: { type: "conversation", ref: "ses_secret_ref_001" },
    confidence: "CONFIRMED",
    confirmed_by: USER_ID,
    confirmed_at: T0,
    created_at: T0,
    updated_at: T0,
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

function captureLog(): { calls: Array<{ message: string; details?: Record<string, unknown> }>; log: LogFn } {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  const log: LogFn = (message, details) => {
    calls.push(details === undefined ? { message } : { message, details })
  }
  return { calls, log }
}

async function writeFixtures(root: string, entries: readonly Entry[]): Promise<void> {
  for (const item of entries) {
    const written = await writeEntry(root, USER_ID, item, { expectedUpdatedAt: null })
    expect(written.ok).toBe(true)
  }
  const rebuilt = await rebuildIndex(root, USER_ID, { now: () => new Date(T0) })
  expect(rebuilt.ok).toBe(true)
}

const it = testEffect(
  LayerNode.compile(SystemPrompt.node, [
    [Skill.node, Layer.mock(Skill.Service, { available: () => Effect.succeed([]) })],
    [MCP.node, Layer.mock(MCP.Service, { instructions: () => Effect.succeed([]) })],
  ]),
)

describe("T012 session system personalMemory contributor", () => {
  it.live("contributor 返回渲染段落：固定标题、条目与 id 都在，且不含来源", () =>
    Effect.promise(async () => {
      const root = await tempDir()
      const workspace = await tempDir()
      await writeFixtures(root, [entry()])
      return { root, workspace }
    }).pipe(
      Effect.flatMap(({ root, workspace }) =>
        Effect.gen(function* () {
          const capture = captureLog()
          const prompt = yield* SystemPrompt.Service
          const output = yield* prompt.personalMemory({
            sessionID: "ses_t012_inject_1",
            user: { id: USER_ID },
            directory: workspace,
            root,
            env: {},
            log: capture.log,
            now: () => new Date("2026-12-20T11:00:00Z"),
          })

          expect(typeof output === "string").toBe(true)
          expect(output ?? "").toContain(RESIDENT_SECTION_TITLE)
          expect(output ?? "").toContain("[铁律] 先查后改")
          expect(output ?? "").toContain("（id: pm_aaaaaaaaaaaa）")
          expect(output ?? "").not.toContain("ses_secret_ref_001")
        }),
      ),
    ),
  )

  it.live("无条目 / 目录缺失：不输出且不报错", () =>
    Effect.promise(() => tempDir()).pipe(
      Effect.flatMap((root) =>
        Effect.promise(() => tempDir()).pipe(
          Effect.flatMap((workspace) =>
            Effect.gen(function* () {
              const capture = captureLog()
              const prompt = yield* SystemPrompt.Service
              const output = yield* prompt.personalMemory({
                sessionID: "ses_t012_inject_empty",
                user: { id: USER_ID },
                directory: workspace,
                root,
                env: {},
                log: capture.log,
              })
              expect(output === undefined).toBe(true)
            }),
          ),
        ),
      ),
    ),
  )

  it.live("读取失败不阻塞：返回 undefined、不抛错、记固定字段日志且不含标题/正文/来源", () =>
    Effect.promise(async () => {
      const root = await tempDir()
      const workspace = await tempDir()
      await writeFixtures(root, [entry()])
      return { root, workspace }
    }).pipe(
      Effect.flatMap(({ root, workspace }) =>
        Effect.gen(function* () {
          const capture = captureLog()
          const deps = {
            readDir: async () => {
              const error = new Error("permission denied") as NodeJS.ErrnoException
              error.code = "EACCES"
              throw error
            },
          }
          const prompt = yield* SystemPrompt.Service
          const output = yield* prompt.personalMemory({
            sessionID: "ses_t012_inject_fail",
            user: { id: USER_ID },
            directory: workspace,
            root,
            env: {},
            deps,
            log: capture.log,
          })
          expect(output === undefined).toBe(true)

          const failure = capture.calls.find((call) => call.message === INJECTION_READ_FAILED_MESSAGE)
          expect(failure !== undefined).toBe(true)
          const serialized = JSON.stringify(capture.calls)
          expect(serialized).not.toContain("先查后改")
          expect(serialized).not.toContain("改文件前先查清依赖")
          expect(serialized).not.toContain("ses_secret_ref_001")
        }),
      ),
    ),
  )

  it.live("触发提示行追加在规则段落之后；无规则段落时单独输出", () =>
    Effect.promise(async () => {
      const root = await tempDir()
      const workspace = await tempDir()
      await writeFixtures(root, [entry()])
      const emptyRoot = await tempDir()
      return { root, workspace, emptyRoot }
    }).pipe(
      Effect.flatMap(({ root, workspace, emptyRoot }) =>
        Effect.gen(function* () {
          const hint = "【平台提示】测试用固定提示行"
          const capture = captureLog()
          const prompt = yield* SystemPrompt.Service
          const withRules = yield* prompt.personalMemory({
            sessionID: "ses_t012_inject_hint",
            user: { id: USER_ID },
            directory: workspace,
            root,
            env: {},
            hintLines: [hint],
            log: capture.log,
          })
          expect(withRules ?? "").toContain(RESIDENT_SECTION_TITLE)
          expect(withRules ?? "").toContain(hint)
          expect((withRules ?? "").indexOf(RESIDENT_SECTION_TITLE)).toBeLessThan((withRules ?? "").indexOf(hint))

          const onlyHint = yield* prompt.personalMemory({
            sessionID: "ses_t012_inject_hint_only",
            user: { id: USER_ID },
            directory: workspace,
            root: emptyRoot,
            env: {},
            hintLines: [hint],
            log: capture.log,
          })
          expect(onlyHint).toBe(hint)
        }),
      ),
    ),
  )

  it.live("无身份（user 缺失）时不注入、不报错", () =>
    Effect.promise(() => tempDir()).pipe(
      Effect.flatMap((root) =>
        Effect.gen(function* () {
          const prompt = yield* SystemPrompt.Service
          const output = yield* prompt.personalMemory({
            sessionID: "ses_t012_inject_anon",
            user: null,
            directory: null,
            root,
            env: {},
          })
          expect(output === undefined).toBe(true)
        }),
      ),
    ),
  )

  it.live("归档状态读取抛错（非法 PG_POOL_MAX）仍返回注入：projectArchived=false、固定字段日志", () =>
    Effect.promise(async () => {
      const root = await tempDir()
      await writeFixtures(root, [
        entry(),
        entry({
          id: "pm_bbbbbbbbbbbb",
          scope: "project:proj_t012",
          title: "项目铁律",
          body: "项目正文",
        }),
      ])
      return root
    }).pipe(
      Effect.flatMap((root) =>
        Effect.gen(function* () {
          const capture = captureLog()
          const prompt = yield* SystemPrompt.Service
          const output = yield* prompt.personalMemory({
            sessionID: "ses_t012_archive_pg_throw",
            user: { id: USER_ID },
            directory: join(root, USER_ID, "proj_t012"),
            root,
            env: {
              PG_HOST: "127.0.0.1",
              PG_PORT: "5432",
              PG_USER: "u_t012",
              PG_PASSWORD: "secret-pg-password",
              PG_DATABASE: "db_t012",
              PG_POOL_MAX: "abc",
            },
            log: capture.log,
            now: () => new Date("2026-12-20T11:00:00Z"),
          })

          expect(typeof output === "string").toBe(true)
          expect(output ?? "").toContain(RESIDENT_SECTION_TITLE)
          expect(output ?? "").toContain("[铁律] 先查后改")
          expect(output ?? "").toContain("项目铁律")
          expect(output ?? "").not.toContain("ses_secret_ref_001")

          const failure = capture.calls.find(
            (call) =>
              call.details?.["error_code"] !== undefined &&
              call.details?.["user_id"] === USER_ID &&
              call.details?.["project_id"] === "proj_t012",
          )
          expect(failure !== undefined).toBe(true)
          expect(failure?.details?.["session_id"]).toBe("ses_t012_archive_pg_throw")
          expect(failure?.details?.["error_code"]).toBe("unexpected")
          const serialized = JSON.stringify(capture.calls)
          expect(serialized.includes("secret-pg-password")).toBe(false)
          expect(serialized.includes("先查后改")).toBe(false)
          expect(serialized.includes("项目铁律")).toBe(false)
          expect(serialized.includes("项目正文")).toBe(false)
          expect(serialized.includes("ses_secret_ref_001")).toBe(false)
        }),
      ),
    ),
  )

  it.live("归档状态 reader reject 走 fail-open 并记固定字段；已归档时隐藏项目条目", () =>
    Effect.promise(async () => {
      const root = await tempDir()
      await writeFixtures(root, [
        entry(),
        entry({
          id: "pm_bbbbbbbbbbbb",
          scope: "project:proj_t012",
          title: "项目铁律",
          body: "项目正文",
        }),
      ])
      return root
    }).pipe(
      Effect.flatMap((root) =>
        Effect.gen(function* () {
          const capture = captureLog()
          const prompt = yield* SystemPrompt.Service
          const directory = join(root, USER_ID, "proj_t012")
          const output = yield* prompt.personalMemory({
            sessionID: "ses_t012_archive_reject",
            user: { id: USER_ID },
            directory,
            root,
            env: {},
            log: capture.log,
            now: () => new Date("2026-12-20T11:00:00Z"),
            readProjectArchived: async () => {
              const error = new Error("secret-archive-read-failure") as NodeJS.ErrnoException
              error.code = "ECONNREFUSED"
              throw error
            },
          })

          expect(output ?? "").toContain(RESIDENT_SECTION_TITLE)
          expect(output ?? "").toContain("[铁律] 先查后改")
          expect(output ?? "").toContain("项目铁律")

          const failure = capture.calls.find(
            (call) =>
              call.details?.["user_id"] === USER_ID &&
              call.details?.["project_id"] === "proj_t012",
          )
          expect(failure !== undefined).toBe(true)
          expect(failure?.details?.["session_id"]).toBe("ses_t012_archive_reject")
          expect(failure?.details?.["error_code"]).toBe("ECONNREFUSED")
          const serialized = JSON.stringify(capture.calls)
          expect(serialized.includes("secret-archive-read-failure")).toBe(false)
          expect(serialized.includes("先查后改")).toBe(false)
          expect(serialized.includes("项目铁律")).toBe(false)
          expect(serialized.includes("项目正文")).toBe(false)
          expect(serialized.includes("ses_secret_ref_001")).toBe(false)

          const archived = yield* prompt.personalMemory({
            sessionID: "ses_t012_archive_true",
            user: { id: USER_ID },
            directory,
            root,
            env: {},
            log: captureLog().log,
            now: () => new Date("2026-12-20T11:00:00Z"),
            readProjectArchived: async () => true,
          })
          expect(archived ?? "").toContain("[铁律] 先查后改")
          expect(archived ?? "").not.toContain("项目铁律")
        }),
      ),
    ),
  )

  it.live("场景标签 reader reject 走 fail-open：返回 global 注入并记固定字段日志", () =>
    Effect.promise(async () => {
      const root = await tempDir()
      await writeFixtures(root, [
        entry(),
        entry({
          id: "pm_cccccccccccc",
          scope: "scenario:private",
          title: "场景人设",
          body: "场景正文",
        }),
      ])
      return root
    }).pipe(
      Effect.flatMap((root) =>
        Effect.gen(function* () {
          const capture = captureLog()
          const prompt = yield* SystemPrompt.Service
          const output = yield* prompt.personalMemory({
            sessionID: "ses_t012_tags_reject",
            user: { id: USER_ID },
            directory: join(root, USER_ID, "proj_t012"),
            root,
            env: {},
            log: capture.log,
            now: () => new Date("2026-12-20T11:00:00Z"),
            readScenarioTags: async () => {
              const error = new Error("secret-tags-read-failure") as NodeJS.ErrnoException
              error.code = "ETIMEDOUT"
              throw error
            },
          })

          expect(output ?? "").toContain(RESIDENT_SECTION_TITLE)
          expect(output ?? "").toContain("[铁律] 先查后改")
          expect(output ?? "").not.toContain("场景人设")

          const failure = capture.calls.find(
            (call) =>
              call.details?.["user_id"] === USER_ID &&
              call.details?.["project_id"] === "proj_t012",
          )
          expect(failure !== undefined).toBe(true)
          expect(failure?.details?.["session_id"]).toBe("ses_t012_tags_reject")
          expect(failure?.details?.["error_code"]).toBe("ETIMEDOUT")
          const serialized = JSON.stringify(capture.calls)
          expect(serialized.includes("secret-tags-read-failure")).toBe(false)
          expect(serialized.includes("先查后改")).toBe(false)
          expect(serialized.includes("场景人设")).toBe(false)
          expect(serialized.includes("场景正文")).toBe(false)
          expect(serialized.includes("ses_secret_ref_001")).toBe(false)
        }),
      ),
    ),
  )
})
