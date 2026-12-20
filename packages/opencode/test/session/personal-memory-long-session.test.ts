/**
 * 027 · T018 100 回合确定性长会话仿真（FR-018 / FR-024..029 / FR-032..035）。
 *
 * 全部使用隔离临时目录、确定性时钟、桩 judge / 桩工作足迹、脱敏夹具（正文含唯一令牌），
 * 不联网、不调真实模型、不碰真实 PG；循环固定 100 回合、有界。
 *
 * 覆盖：
 * - 每回合常驻注入 ≤1500 字 / ≤30 条，固定标题与 3 行声明逐字，未变化时字节稳定且命中缓存；
 * - 100 条待确认提议（_inbox/）绝不进入系统提示注入；
 * - 会话消息历史（发给模型的 user/assistant 文本）不含卡片/提示行/待确认内容/注入正文/
 *   生效标记/`oh_personal_memory` 回流；提示行只放当回合临时系统区，不累加；
 * - 单会话三读取工具累计返回 ≤6000 字，耗尽后固定 budget_exhausted 且不回显语料；
 * - memory_propose 调用上限 3 次、卡片公式 [true, true, false]、第 4 次 session_limit_reached、
 *   输出只含 proposal_id/state/card 不回显标题正文，_inbox 只新增 3 条；
 * - 生效提示 ≤2 次/会话、同条目当天一次，只落 UI 元数据数组，不写历史；
 * - 所有捕获日志与审计事件不含任何条目正文 / 标题 / 待确认正文令牌。
 *
 * 覆盖边界：本文件的 100 回合消息历史 / 系统提示数组由测试按真实契约组装（非真实
 * SessionPrompt/SessionProcessor 装配管线）；真实管线的无回流、标记剥离与 applyHints
 * 元数据隔离由 T012 `personal-memory-processor.test.ts`（约 L255 起）与
 * `personal-memory-prompt.test.ts` 守护。
 */

import { afterEach, describe, expect } from "bun:test"
import { User } from "@opencode-ai/core/user"
import { Audit } from "@opencode-ai/auth/audit"
import { Effect, Layer } from "effect"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent } from "../../src/agent/agent"
import { InstanceRef } from "../../src/effect/instance-ref"
import { BUDGET_EXHAUSTED_OUTPUT } from "../../src/personal-memory/budget"
import { KIND_IDS, MEMORY_KINDS, RULE_KINDS, type PersonalMemoryKind } from "../../src/personal-memory/constants"
import { charLength } from "../../src/personal-memory/frontmatter"
import { readIndex, rebuildIndex } from "../../src/personal-memory/index-store"
import {
  RESIDENT_DECLARATIONS,
  RESIDENT_SECTION_TITLE,
} from "../../src/personal-memory/inject"
import {
  createInjectionCache,
  getPersonalMemoryInjection,
  getSessionInjectedEntryIds,
} from "../../src/personal-memory/inject-cache"
import { createStubJudge } from "../../src/personal-memory/judge"
import { filterApplyHints, stripApplyHintMarker } from "../../src/personal-memory/marker"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import { createProposal } from "../../src/personal-memory/proposals"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionState,
  updatePersonalMemorySessionState,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { writeEntry, type LogFn } from "../../src/personal-memory/storage"
import type { Entry, PersonalMemoryScope } from "../../src/personal-memory/types"
import {
  CHECKPOINT_HINT_LINE,
  REMEMBER_HINT_LINE,
  clearTriggerState,
  prepareTurnTriggers,
} from "../../src/personal-memory/triggers"
import { createPersonalMemoryTools, type PersonalMemoryToolOptions } from "../../src/tool/personal-memory"
import * as Tool from "../../src/tool/tool"
import { Truncate } from "../../src/tool/truncate"
import { testEffect } from "../lib/effect"

const USER_ID = "u_t018_long"
const SESSION_ID = "ses_t018_long"
const PROJECT_ID = "proj_a"
const ALICE: User.Info = { id: USER_ID, policeNo: "0451", name: "测试民警", isAdmin: false }
const T0 = "2026-12-20T10:00:00Z"
const NOW = new Date("2026-12-21T09:00:00.000Z")
const SOURCE_SECRET = "SOURCE_SECRET_REF_018"
const SEEDED_PENDING_COUNT = 100
const BUDGET_LIMIT = 6000
const RULE_HEADER_LINES = [RESIDENT_SECTION_TITLE, ...RESIDENT_DECLARATIONS]

const tempDirs: string[] = []

const toolLayer = Layer.mergeAll(
  Layer.mock(Truncate.Service, {
    output: (text: string) => Effect.succeed({ content: text, truncated: false as const }),
  }),
  Layer.mock(Agent.Service, {
    get: () => Effect.succeed({ name: "build", permission: [] } as any),
  }),
)
const it = testEffect(toolLayer)

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  clearTriggerState()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t018-long-"))
  tempDirs.push(dir)
  return dir
}

function entryId(index: number): string {
  return `pm_${String(index).padStart(12, "0")}`
}

function proposalId(index: number): string {
  return `pr_${String(index).padStart(12, "0")}`
}

function timestampOf(index: number): string {
  const minute = Math.floor(index / 60)
  const second = index % 60
  return `2026-12-20T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}Z`
}

function bodyToken(prefix: string, index: number): string {
  return `${prefix}${String(index).padStart(3, "0")}`
}

function makeEntry(
  index: number,
  kind: PersonalMemoryKind,
  scope: PersonalMemoryScope,
  overrides: Partial<Entry> = {},
): Entry {
  return {
    id: entryId(index),
    kind,
    scope,
    status: "active",
    title: `规矩标题令牌T${String(index).padStart(3, "0")}`,
    body: `${bodyToken("RULEBODYTOKEN", index)}整理材料时先列出清单再逐项核对并记录摘要，保持口径一致，避免遗漏关键步骤。`,
    source: { type: "conversation", ref: SOURCE_SECRET },
    confidence: "CONFIRMED",
    confirmed_by: USER_ID,
    confirmed_at: T0,
    created_at: T0,
    updated_at: timestampOf(index),
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

function makeLibraryEntry(
  index: number,
  kind: PersonalMemoryKind,
  scope: PersonalMemoryScope,
  keyword: string,
): Entry {
  const filler = "整理材料时先列出清单再逐项核对并记录摘要，保持口径一致。".repeat(24)
  return {
    id: entryId(index),
    kind,
    scope,
    status: "active",
    title: `资料标题令牌T${String(index).padStart(3, "0")}`,
    body: `${bodyToken("LIBBODYTOKEN", index)} 检索关键词${keyword} 清单 核对 摘要 模板 口径 流程 台账 备注：${filler}`,
    source: { type: "project", ref: SOURCE_SECRET },
    confidence: "CONFIRMED",
    confirmed_by: USER_ID,
    confirmed_at: T0,
    created_at: T0,
    updated_at: timestampOf(index),
    supersedes: null,
    superseded_by: null,
    review_at: null,
  }
}

function captureLog(): { calls: Array<{ message: string; details?: Record<string, unknown> }>; log: LogFn } {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  const log: LogFn = (message, details) => {
    calls.push(details === undefined ? { message } : { message, details })
  }
  return { calls, log }
}

function makeSessionStore() {
  const sessions = new Map<
    string,
    { id: string; title: string; metadata: Record<string, unknown> | undefined }
  >()
  sessions.set(SESSION_ID, {
    id: SESSION_ID,
    title: "长会话仿真",
    metadata: { unrelated_key: "keep-me" },
  })
  const writes: string[] = []
  const store = {
    get: (id: string) =>
      Effect.succeed(
        sessions.get(id) ?? { id, title: "长会话仿真", metadata: undefined },
      ),
    setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) => {
      writes.push(input.sessionID ?? "?")
      return Effect.sync(() => {
        if (input.sessionID === undefined) return
        const previous = sessions.get(input.sessionID)
        sessions.set(input.sessionID, {
          id: input.sessionID,
          title: previous?.title ?? "长会话仿真",
          metadata: input.metadata,
        })
      })
    },
  } as unknown as SessionStateStore
  return {
    store,
    writes,
    metadataOf: (sessionID: string) => sessions.get(sessionID)?.metadata,
  }
}

function captureAudit() {
  const events: Audit.AuditEventInput[] = []
  const warnings: string[] = []
  return {
    events,
    warnings,
    audit: {
      target: { execute: async () => [] } as Audit.AuditTarget,
      record: async (_target: Audit.AuditTarget, event: Audit.AuditEventInput) => {
        events.push(event)
      },
      warn: (message: string) => {
        warnings.push(message)
      },
    },
  }
}

function parseJson(output: string): Record<string, unknown> {
  return JSON.parse(output) as Record<string, unknown>
}

function toolContext(sessionID: string, messageID: string): Tool.Context {
  return {
    sessionID: sessionID as any,
    messageID: messageID as any,
    agent: "build",
    abort: new AbortController().signal,
    messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.void,
  }
}

const RULE_KIND_CYCLE: readonly PersonalMemoryKind[] = RULE_KINDS
const LIBRARY_KIND_CYCLE: readonly PersonalMemoryKind[] = MEMORY_KINDS
const SCOPES: readonly PersonalMemoryScope[] = [
  "global",
  "scenario:private",
  `project:${PROJECT_ID}`,
]
const SEARCH_KEYWORDS = ["清单", "核对", "摘要", "模板", "口径", "流程", "台账", "备注"] as const

describe("T018 100 回合确定性长会话仿真", () => {
  it.effect(
    "FR-018/FR-024/FR-025/FR-026/FR-027/FR-028/FR-029/FR-032/FR-033/FR-034/FR-035 100 回合：注入≤1500字/30条且字节稳定、历史零回灌、会话预算≤6000、提议上限3次、100条待确认不进提示词、日志无正文",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(tempDir)
        clearPersonalMemorySessionMirror()
        clearTriggerState(SESSION_ID)

        // ------------------------------------------------------------------
        // 1. 夹具：常驻规矩（超 1500 字 / 30 条上限）+ 不可注入项 + 资料条目 + 100 条待确认
        // ------------------------------------------------------------------
        const visibleRuleEntries: Entry[] = []
        for (let index = 1; index <= 36; index += 1) {
          visibleRuleEntries.push(
            makeEntry(index, RULE_KIND_CYCLE[(index - 1) % RULE_KIND_CYCLE.length]!, SCOPES[(index - 1) % SCOPES.length]!),
          )
        }
        const excludedRuleEntries: Entry[] = [
          makeEntry(101, "iron_rule", "scenario:shared"),
          makeEntry(102, "conduct", "scenario:shared"),
          makeEntry(103, "persona", `project:proj_other`),
          makeEntry(104, "preference", `project:proj_other`),
          makeEntry(105, "habit", "global", { status: "disabled" }),
          makeEntry(106, "iron_rule", "global", { status: "archived" }),
          makeEntry(107, "conduct", "global", { status: "superseded" }),
        ]
        const activeLibraryEntries: Entry[] = []
        for (let index = 0; index < 8; index += 1) {
          activeLibraryEntries.push(
            makeLibraryEntry(
              201 + index,
              LIBRARY_KIND_CYCLE[index % LIBRARY_KIND_CYCLE.length]!,
              SCOPES[index % SCOPES.length]!,
              SEARCH_KEYWORDS[index % SEARCH_KEYWORDS.length]!,
            ),
          )
        }
        const disabledLibraryEntry = {
          ...makeLibraryEntry(301, "method", "global", SEARCH_KEYWORDS[0]!),
          status: "disabled" as const,
        }

        for (const item of [...visibleRuleEntries, ...excludedRuleEntries, ...activeLibraryEntries, disabledLibraryEntry]) {
          const archived = item.status === "archived" || item.status === "superseded"
          const written = yield* Effect.promise(() =>
            writeEntry(root, USER_ID, item, {
              expectedUpdatedAt: null,
              ...(archived ? { archived: true } : {}),
            }),
          )
          expect(written.ok).toBe(true)
        }
        const rebuilt = yield* Effect.promise(() => rebuildIndex(root, USER_ID, { now: () => new Date(T0) }))
        expect(rebuilt.ok).toBe(true)

        for (let index = 1; index <= SEEDED_PENDING_COUNT; index += 1) {
          const created = yield* Effect.promise(() =>
            createProposal(
              root,
              USER_ID,
              {
                id: proposalId(index),
                action: "create",
                kind: "method",
                kind_reason: "可复用的整理方法",
                scope: "global",
                title: `待确认提议第${index}条`,
                body: `${bodyToken("PENDINGTOKEN", index)}整理材料先列清单再核对。`,
                source: { type: "conversation", ref: "ses_fixture" },
                confidence: "INFERRED",
                applicable_when: "整理结构化材料时",
                not_applicable_when: "用户只要口头结论时",
                target_entry_id: null,
                check_result: { nonFact: "pass", deterministicHits: [] },
                session_id: "ses_fixture",
              },
              { env: {}, now: () => new Date(T0) },
            ),
          )
          expect(created.ok).toBe(true)
          if (created.ok) {
            expect(created.deduped).toBe(false)
          }
        }
        const inboxDir = personalMemoryPaths(root, USER_ID).inbox
        const inboxBefore = (yield* Effect.promise(() => readdir(inboxDir))).filter((name) =>
          name.endsWith(".json"),
        )
        expect(inboxBefore).toHaveLength(SEEDED_PENDING_COUNT)

        // ------------------------------------------------------------------
        // 2. 工具与桩装配
        // ------------------------------------------------------------------
        const fake = makeSessionStore()
        const log = captureLog()
        const audit = captureAudit()
        const injectionCache = createInjectionCache()
        const judge = createStubJudge()

        const toolOptions: PersonalMemoryToolOptions = {
          root,
          env: {},
          now: () => new Date(NOW),
          sessions: fake.store,
          log: log.log,
          judge,
          audit: audit.audit,
          knownNames: [],
          scenarioTags: ["private"],
          projectArchived: false,
          readWorkFootprintPreference: async () => "on",
          footprint: async () => ({ ok: true, summary: "近十二个月工作足迹聚合摘要。" }),
        }
        const tools = createPersonalMemoryTools(toolOptions)
        const searchDef = yield* Tool.init(yield* tools.memory_search)
        const getDef = yield* Tool.init(yield* tools.memory_get)
        const proposeDef = yield* Tool.init(yield* tools.memory_propose)
        const footprintDef = yield* Tool.init(yield* tools.work_footprint_summary)

        const directory = join(root, USER_ID, PROJECT_ID)
        type AnyToolDef = {
          execute: (args: any, ctx: Tool.Context) => Effect.Effect<{ output: string }>
        }
        const runTool = (def: AnyToolDef, args: unknown, messageID: string) =>
          def
            .execute(args as never, toolContext(SESSION_ID, messageID))
            .pipe(
              Effect.provideService(InstanceRef, { directory } as any),
              Effect.provideService(User.Service, ALICE),
            )

        // ------------------------------------------------------------------
        // 3. 100 回合仿真
        // ------------------------------------------------------------------
        type HistoryMessage = { readonly role: "user" | "assistant"; readonly content: string }
        const history: HistoryMessage[] = []
        const uiApplyHints: Array<{ entryId: string; kind: string; title: string; shown: true; at: number }> = []
        const systemPrompts: string[] = []
        const budgetedOutputs: Array<{ tool: string; output: string; exhausted: boolean }> = []
        const proposeOutputs: Array<{ turn: number; output: string }> = []
        let firstRendered: string | undefined
        let firstEntryIds: readonly string[] = []
        let sawNonExhaustedSearch = false
        let sawNonExhaustedGet = false
        let sawNonExhaustedFootprint = false
        let exhaustedAtTurn: number | null = null
        let applyHintAcceptedTotal = 0
        let applyHintSessionLimited = 0
        let rememberHintsSeen = 0
        let checkpointHintsSeen = 0
        let markerTurns = 0

        const FIXED_RULE_KEYS = [
          "user_id",
          "session_id",
          "injected_chars",
          "injected_count",
          "truncated_count",
          "cache",
          "project_id",
          "scenario_tags",
        ].sort()

        for (let turn = 1; turn <= 100; turn += 1) {
          // 用户消息（脱敏；第 5 的倍数轮含「记住」/「沉淀一下」固定短语）
          let userText: string
          if (turn % 10 === 0) userText = "请沉淀一下：整理材料时先列清单再核对。"
          else if (turn % 5 === 0) userText = "记住：整理材料时先列清单。"
          else userText = `请继续整理材料并给出要点。`
          history.push({ role: "user", content: userText })

          // 触发点：提示行只放当回合临时系统区，绝不写入消息历史
          const triggers = yield* prepareTurnTriggers({
            sessionID: SESSION_ID,
            userMessageID: `msg_t018_u_${turn}`,
            userText,
            env: {},
            sessions: fake.store,
            log: log.log,
          })
          if (triggers.rememberMatched) {
            expect(triggers.hintLines).toContain(REMEMBER_HINT_LINE)
            rememberHintsSeen += 1
          }
          if (triggers.checkpointDue) {
            expect(triggers.hintLines).toContain(CHECKPOINT_HINT_LINE)
            checkpointHintsSeen += 1
          }
          if (turn === 1) {
            expect(triggers.hintLines).toEqual([])
          }
          if (turn === 10) {
            expect(triggers.rememberMatched).toBe(true)
            expect(triggers.checkpointDue).toBe(true)
            expect(triggers.hintLines).toEqual([REMEMBER_HINT_LINE, CHECKPOINT_HINT_LINE])
          }

          // 每回合常驻注入（同一缓存实例、同一上下文）
          const injection = yield* Effect.promise(() =>
            getPersonalMemoryInjection(root, USER_ID, {
              sessionID: SESSION_ID,
              projectId: PROJECT_ID,
              scenarioTags: ["private"],
              projectArchived: false,
              env: {},
              now: () => new Date(NOW),
              log: log.log,
              cache: injectionCache,
            }),
          )
          expect(injection.rendered).toBeDefined()
          const rendered = injection.rendered ?? ""
          expect(charLength(rendered)).toBeLessThanOrEqual(1500)
          expect(injection.injectedChars).toBe(charLength(rendered))
          expect(injection.injectedCount).toBeLessThanOrEqual(30)
          expect(injection.injectedCount).toBeGreaterThan(0)
          expect(injection.truncatedCount).toBeGreaterThan(0)
          expect(injection.errorCode).toBeUndefined()
          for (const headerLine of RULE_HEADER_LINES) {
            expect(rendered).toContain(headerLine)
          }
          if (firstRendered === undefined) {
            firstRendered = rendered
            firstEntryIds = [...injection.entryIds]
          } else {
            // 字节稳定：未变化时每回合逐字节一致
            expect(rendered).toBe(firstRendered)
            expect(injection.entryIds).toEqual(firstEntryIds)
          }
          // 首次后命中缓存（未变化）
          if (turn > 1) expect(injection.cache).toBe("hit")

          // 分组渲染顺序 [本项目] → [场景] → [全局]（只校验实际出现的分组）
          const groupLabels = ["[本项目]", "[场景]", "[全局]"]
          const present = groupLabels
            .map((label) => ({ label, index: rendered.indexOf(label) }))
            .filter((item) => item.index >= 0)
            .sort((left, right) => left.index - right.index)
            .map((item) => item.label)
          const expectedOrder = groupLabels.filter((label) => present.includes(label))
          expect(present).toEqual(expectedOrder)

          // 只有常驻 5 类进注入；来源/时间/统计/被排除项/资料/待确认均不得出现
          expect(rendered.includes(SOURCE_SECRET)).toBe(false)
          expect(rendered.includes("2026-12-20T10:")).toBe(false)
          expect(rendered.includes("updated_at")).toBe(false)
          expect(rendered.includes("LIBBODYTOKEN")).toBe(false)
          expect(rendered.includes("PENDINGTOKEN")).toBe(false)
          expect(rendered.includes("资料标题令牌")).toBe(false)
          expect(rendered.includes("待确认提议")).toBe(false)
          expect(rendered.includes("scenario:shared")).toBe(false)
          expect(rendered.includes("proj_other")).toBe(false)
          const injectedSet = new Set(injection.entryIds)
          for (const item of excludedRuleEntries) {
            expect(injectedSet.has(item.id)).toBe(false)
          }
          for (const item of activeLibraryEntries) {
            expect(injectedSet.has(item.id)).toBe(false)
          }
          for (const id of injection.entryIds) {
            expect(KIND_IDS).toContain(
              visibleRuleEntries.find((item) => item.id === id)?.kind as PersonalMemoryKind,
            )
          }
          expect(getSessionInjectedEntryIds(SESSION_ID, injectionCache)).toEqual(injection.entryIds)

          // 系统提示 = 当回合重新生成的注入 + 临时提示行（不进历史、不累加）
          const systemPrompt = [rendered, ...triggers.hintLines].join("\n\n")
          systemPrompts.push(systemPrompt)
          if (turn > 1) {
            expect(systemPrompt.length).toBeLessThanOrEqual(1500 + 512)
          }

          // ---- 工具调用（按固定日程）----
          if (turn <= 4) {
            const aiTitle = `AI提议第${turn}条`
            const aiBodyToken = bodyToken("AIBODYTOKEN", turn)
            const executed = yield* runTool(
              proposeDef,
              {
                action: "create",
                kind: "method",
                kind_reason: "可复用的整理方法",
                scope: "global",
                title: aiTitle,
                body: `${aiBodyToken}整理材料先列清单再核对。`,
                source: { type: "conversation", ref: `ses_long_${turn}` },
                confidence: "INFERRED",
                applicable_when: "整理结构化材料时",
                not_applicable_when: "用户只要口头结论时",
                target_entry_id: null,
              },
              `msg_t018_tool_propose_${turn}`,
            )
            const output = executed.output
            proposeOutputs.push({ turn, output })
            // 不回显标题、正文、来源 ref
            expect(output.includes(aiTitle)).toBe(false)
            expect(output.includes(aiBodyToken)).toBe(false)
            expect(output.includes(`ses_long_${turn}`)).toBe(false)
            const parsed = parseJson(output)
            if (turn <= 3) {
              expect(Object.keys(parsed).sort()).toEqual(["card", "ok", "proposal_id", "state"])
              expect(parsed.ok).toBe(true)
              expect(parsed.state).toBe("pending")
              expect(parsed.card).toBe(turn <= 2)
              expect(String(parsed.proposal_id)).toMatch(/^pr_[a-z0-9]{12}$/)
            } else {
              expect(parsed.ok).toBe(false)
              expect(parsed.code).toBe("session_limit_reached")
            }
          }
          if (turn === 50) {
            // 后续回合再次调用仍被上限拒绝，不新增文件
            const executed = yield* runTool(
              proposeDef,
              {
                action: "create",
                kind: "method",
                kind_reason: "可复用的整理方法",
                scope: "global",
                title: "超限后提议",
                body: "AIBODYTOKEN999超限正文。",
                source: { type: "conversation", ref: "ses_long_50" },
                confidence: "INFERRED",
                applicable_when: "整理结构化材料时",
                not_applicable_when: "用户只要口头结论时",
                target_entry_id: null,
              },
              "msg_t018_tool_propose_50",
            )
            proposeOutputs.push({ turn: 50, output: executed.output })
            expect(parseJson(executed.output).code).toBe("session_limit_reached")
            expect(executed.output.includes("超限后提议")).toBe(false)
          }

          if (turn % 4 === 0) {
            const target = activeLibraryEntries[(turn / 4 - 1) % activeLibraryEntries.length]!
            const executed = yield* runTool(
              getDef,
              { id: target.id },
              `msg_t018_tool_get_${turn}`,
            )
            const output = executed.output
            const exhausted = output === BUDGET_EXHAUSTED_OUTPUT
            if (exhausted) {
              if (exhaustedAtTurn === null) exhaustedAtTurn = turn
            } else {
              sawNonExhaustedGet = true
              expect(output).toContain(bodyToken("LIBBODYTOKEN", Number(target.id.slice(3))))
              expect(output.includes("PENDINGTOKEN")).toBe(false)
              expect(output.includes("RULEBODYTOKEN")).toBe(false)
              expect(output.includes(bodyToken("LIBBODYTOKEN", 301))).toBe(false)
              expect(output.includes("待确认提议")).toBe(false)
            }
            budgetedOutputs.push({ tool: "memory_get", output, exhausted })
          }

          if (turn % 3 === 1) {
            const query = SEARCH_KEYWORDS[(turn - 1) % SEARCH_KEYWORDS.length]!
            const executed = yield* runTool(
              searchDef,
              { query },
              `msg_t018_tool_search_${turn}`,
            )
            const output = executed.output
            const exhausted = output === BUDGET_EXHAUSTED_OUTPUT
            if (exhausted) {
              if (exhaustedAtTurn === null) exhaustedAtTurn = turn
            } else {
              sawNonExhaustedSearch = true
              expect(output.includes("PENDINGTOKEN")).toBe(false)
              expect(output.includes("RULEBODYTOKEN")).toBe(false)
              expect(output.includes(bodyToken("LIBBODYTOKEN", 301))).toBe(false)
              expect(output.includes("待确认提议")).toBe(false)
            }
            budgetedOutputs.push({ tool: "memory_search", output, exhausted })
          }

          if (turn % 10 === 0) {
            const executed = yield* runTool(footprintDef, {}, `msg_t018_tool_footprint_${turn}`)
            const output = executed.output
            const exhausted = output === BUDGET_EXHAUSTED_OUTPUT
            if (exhausted) {
              if (exhaustedAtTurn === null) exhaustedAtTurn = turn
            } else {
              sawNonExhaustedFootprint = true
              const parsed = parseJson(output)
              expect(parsed).toEqual({ ok: true, summary: "近十二个月工作足迹聚合摘要。" })
              expect(output.includes("PENDINGTOKEN")).toBe(false)
              expect(output.includes("RULEBODYTOKEN")).toBe(false)
              expect(output.includes(root)).toBe(false)
              expect(output.includes(PROJECT_ID)).toBe(false)
            }
            budgetedOutputs.push({ tool: "work_footprint_summary", output, exhausted })
          }

          // ---- 助手回复：模拟模型在文末附带生效标记，落历史前必须剥离 ----
          let rawReply = "已整理完毕，请查看要点。"
          if (turn === 6) {
            rawReply = `已按您的方式整理完毕。\n<!--oh-pm:used=${firstEntryIds[0]}-->`
          } else if (turn === 8) {
            rawReply = `已按您的方式整理完毕。\n<!--oh-pm:used=${firstEntryIds[1]},${firstEntryIds[2]}-->`
          } else if (turn === 10) {
            rawReply = `已按您的方式整理完毕。\n<!--oh-pm:used=${firstEntryIds[3]}-->`
          }
          const stripped = stripApplyHintMarker(rawReply)
          if (turn === 6 || turn === 8 || turn === 10) {
            markerTurns += 1
            expect(stripped.matched).toBe(true)
            expect(stripped.ids.length).toBeGreaterThan(0)
            const base = stripped.text
            expect(base.includes("<!--oh-pm:used=")).toBe(false)
            const stateNow = yield* readPersonalMemorySessionState(SESSION_ID, { sessions: fake.store })
            const filtered = filterApplyHints({
              ids: stripped.ids,
              injectedEntryIds: injection.entryIds,
              applyHint: "on",
              applyHintsShown: stateNow.applyHintsShown,
              applyHintByEntry: stateNow.applyHintByEntry,
              now: new Date(NOW),
              env: {},
            })
            for (const decision of filtered.decisions) {
              if (decision.accepted) {
                applyHintAcceptedTotal += 1
                const sourceEntry = visibleRuleEntries.find((item) => item.id === decision.entryId)
                uiApplyHints.push({
                  entryId: decision.entryId,
                  kind: sourceEntry?.kind ?? "iron_rule",
                  title: sourceEntry?.title ?? "",
                  shown: true,
                  at: NOW.getTime(),
                })
              } else if (decision.reason === "session_limit") {
                applyHintSessionLimited += 1
              }
            }
            yield* updatePersonalMemorySessionState(
              SESSION_ID,
              (state) => ({
                ...state,
                applyHintsShown: filtered.applyHintsShown,
                applyHintByEntry: filtered.applyHintByEntry,
              }),
              { sessions: fake.store },
            )
          } else {
            expect(stripped.matched).toBe(false)
            expect(stripped.text).toBe(rawReply)
          }
          history.push({ role: "assistant", content: stripped.text })
        }

        // ------------------------------------------------------------------
        // 4. 长会话收尾断言
        // ------------------------------------------------------------------
        const historyText = JSON.stringify(history)
        expect(history).toHaveLength(200)
        expect(historyText.includes(REMEMBER_HINT_LINE)).toBe(false)
        expect(historyText.includes(CHECKPOINT_HINT_LINE)).toBe(false)
        expect(historyText.includes("平台提示")).toBe(false)
        expect(historyText.includes("平台检查点")).toBe(false)
        expect(historyText.includes("<!--oh-pm:used=")).toBe(false)
        expect(historyText.includes("oh_personal_memory")).toBe(false)
        expect(historyText.includes("applyHints")).toBe(false)
        expect(historyText.includes("记忆提议")).toBe(false)
        expect(historyText.includes("AI 想记住")).toBe(false)
        expect(historyText.includes("待确认提议")).toBe(false)
        expect(historyText.includes("PENDINGTOKEN")).toBe(false)
        expect(historyText.includes("RULEBODYTOKEN")).toBe(false)
        expect(historyText.includes("规矩标题令牌")).toBe(false)
        expect(historyText.includes("资料标题令牌")).toBe(false)
        expect(historyText.includes(SOURCE_SECRET)).toBe(false)

        // 提示行只来自当回合临时系统区，且每次系统区重新生成、不累加历史/提示
        expect(systemPrompts).toHaveLength(100)
        expect(rememberHintsSeen).toBe(20)
        expect(checkpointHintsSeen).toBe(10)
        for (const prompt of systemPrompts) {
          expect(prompt.includes(RESIDENT_SECTION_TITLE)).toBe(true)
          expect((prompt.match(/## 个人规矩（来自『我的记忆』）/g) ?? []).length).toBe(1)
        }
        expect(systemPrompts[99]?.includes(REMEMBER_HINT_LINE)).toBe(true)
        expect(systemPrompts[99]?.includes(CHECKPOINT_HINT_LINE)).toBe(true)
        expect(systemPrompts[0]?.includes(REMEMBER_HINT_LINE)).toBe(false)

        // 100 条待确认 + 3 条新提议：一条都没进常驻注入或消息历史
        const inboxAfter = (yield* Effect.promise(() => readdir(inboxDir))).filter((name) =>
          name.endsWith(".json"),
        )
        expect(inboxAfter).toHaveLength(SEEDED_PENDING_COUNT + 3)
        expect(inboxAfter).toContain(`${proposalId(1)}.json`)
        expect(inboxAfter).toContain(`${proposalId(100)}.json`)
        for (const prompt of systemPrompts) {
          expect(prompt.includes("PENDINGTOKEN")).toBe(false)
          expect(prompt.includes("待确认提议")).toBe(false)
          expect(prompt.includes("AIBODYTOKEN")).toBe(false)
          expect(prompt.includes("AI提议第")).toBe(false)
        }

        // memory_propose：前 3 次成功（卡片 true/true/false），第 4 次与第 50 次被上限拒绝且不计次
        expect(proposeOutputs).toHaveLength(5)
        expect(proposeOutputs[0]?.turn).toBe(1)
        expect(parseJson(proposeOutputs[0]!.output).card).toBe(true)
        expect(parseJson(proposeOutputs[1]!.output).card).toBe(true)
        expect(parseJson(proposeOutputs[2]!.output).card).toBe(false)
        expect(parseJson(proposeOutputs[3]!.output)).toEqual({
          ok: false,
          code: "session_limit_reached",
          message: "本次会话的提议次数已达上限，不再记录这条提议。",
        })
        expect(parseJson(proposeOutputs[4]!.output).code).toBe("session_limit_reached")
        for (const item of proposeOutputs) {
          expect(item.output.includes("AIBODYTOKEN")).toBe(false)
          expect(item.output.includes("待确认")).toBe(false)
        }

        // 会话预算：三读取工具累计实际返回 ≤6000，耗尽后只有固定 JSON
        expect(exhaustedAtTurn).not.toBeNull()
        expect(sawNonExhaustedSearch).toBe(true)
        expect(sawNonExhaustedGet).toBe(true)
        expect(sawNonExhaustedFootprint).toBe(true)
        let chargedChars = 0
        for (const item of budgetedOutputs) {
          if (item.exhausted) {
            expect(item.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
            continue
          }
          chargedChars += charLength(item.output)
        }
        const state = yield* readPersonalMemorySessionState(SESSION_ID, { sessions: fake.store })
        expect(chargedChars).toBeLessThanOrEqual(BUDGET_LIMIT)
        expect(state.searchBudgetChars).toBeLessThanOrEqual(BUDGET_LIMIT)
        expect(state.searchBudgetChars).toBe(chargedChars)
        // 耗尽后不再回显任何语料
        for (let index = 0; index < budgetedOutputs.length; index += 1) {
          const item = budgetedOutputs[index]!
          if (item.exhausted) {
            expect(item.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
            expect(item.output.includes("LIBBODYTOKEN")).toBe(false)
            expect(item.output.includes("PENDINGTOKEN")).toBe(false)
            expect(item.output.includes("近十二个月")).toBe(false)
          }
        }
        // 至少存在耗尽后的调用
        expect(budgetedOutputs.some((item) => item.exhausted)).toBe(true)
        expect(fake.writes.length).toBeGreaterThan(0)

        // 生效提示：最多 2 次/会话且只落 UI 元数据，不进历史
        expect(markerTurns).toBe(3)
        expect(applyHintAcceptedTotal).toBe(2)
        expect(applyHintSessionLimited).toBeGreaterThanOrEqual(1)
        expect(uiApplyHints).toHaveLength(2)
        expect(new Set(uiApplyHints.map((item) => item.entryId)).size).toBe(2)
        for (const hint of uiApplyHints) {
          expect(firstEntryIds).toContain(hint.entryId)
        }
        expect(state.applyHintsShown).toBe(2)
        expect(Object.keys(state.applyHintByEntry)).toHaveLength(2)

        // 会话元数据：计数正确、其它键保留；历史中无任何元数据回流
        expect(state.turnCount).toBe(100)
        expect(state.lastCheckpointTurn).toBe(100)
        expect(state.proposeCalls).toBe(3)
        expect(state.cardsShown).toBe(2)
        expect(fake.metadataOf(SESSION_ID)?.["unrelated_key"]).toBe("keep-me")
        expect(fake.metadataOf(SESSION_ID)?.["oh_personal_memory"]).toBeDefined()
        const indexRead = yield* Effect.promise(() => readIndex(root, USER_ID))
        expect(indexRead.ok).toBe(true)

        // 日志：只固定字段，绝不含正文/标题/来源/待确认内容
        const logText = JSON.stringify(log.calls)
        expect(logText.includes("RULEBODYTOKEN")).toBe(false)
        expect(logText.includes("LIBBODYTOKEN")).toBe(false)
        expect(logText.includes("PENDINGTOKEN")).toBe(false)
        expect(logText.includes("AIBODYTOKEN")).toBe(false)
        expect(logText.includes("规矩标题令牌")).toBe(false)
        expect(logText.includes("资料标题令牌")).toBe(false)
        expect(logText.includes("待确认提议")).toBe(false)
        expect(logText.includes(SOURCE_SECRET)).toBe(false)
        expect(logText.includes("整理材料时先列出清单")).toBe(false)
        for (const call of log.calls) {
          if (call.message === "[personal-memory] 注入渲染") {
            expect(Object.keys(call.details ?? {}).sort()).toEqual(FIXED_RULE_KEYS)
          }
        }
        // 注入日志每回合一条（100 次），且 cache 首回合 miss、其后 hit
        const injectionLogs = log.calls.filter((call) => call.message === "[personal-memory] 注入渲染")
        expect(injectionLogs).toHaveLength(100)
        expect(injectionLogs[0]?.details?.["cache"]).toBe("miss")
        expect(injectionLogs[1]?.details?.["cache"]).toBe("hit")

        // 审计：3 次提议事件，动作在闭集内、detail 白名单无正文
        expect(audit.events).toHaveLength(3)
        const auditText = JSON.stringify(audit.events)
        expect(auditText.includes("AIBODYTOKEN")).toBe(false)
        expect(auditText.includes("AI提议第")).toBe(false)
        expect(auditText.includes("整理材料先列清单")).toBe(false)
        for (const event of audit.events) {
          expect(event.action).toBe("personal_memory.propose")
          expect(Object.keys(event.detail ?? {}).sort()).toEqual(
            ["action", "fingerprint", "kind", "kind_reason", "scope", "session_id"].sort(),
          )
        }
        expect(audit.warnings).toEqual([])
      }),
  )
})
