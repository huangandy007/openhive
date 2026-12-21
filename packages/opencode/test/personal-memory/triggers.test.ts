import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BackgroundJob } from "../../src/background/job"
import {
  CHECKPOINT_FAILED_MESSAGE,
  CHECKPOINT_HINT_LINE,
  CHECKPOINT_START_FAILED_MESSAGE,
  CHECKPOINT_TIMEOUT_MESSAGE,
  IDLE_CHECKPOINT_JOB_TITLE,
  IDLE_CHECKPOINT_JOB_TYPE,
  IDLE_LISTENER_FAILED_MESSAGE,
  REMEMBER_HINT_LINE,
  evaluateTurnTriggers,
  listenIdleCheckpoints,
  matchesRememberPhrase,
  noopCheckpointWorker,
  prepareTurnTriggers,
  runArchiveCheckpoint,
  runBoundedCheckpoint,
  startIdleCheckpointJob,
  type CheckpointWorkerInput,
} from "../../src/personal-memory/triggers"
import {
  clearPersonalMemorySessionMirror,
  defaultPersonalMemorySessionState,
  getPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import type { LogFn } from "../../src/personal-memory/storage"

const tempDirs: string[] = []

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function captureLog(): { calls: Array<{ message: string; details?: Record<string, unknown> }>; log: LogFn } {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  const log: LogFn = (message, details) => {
    calls.push(details === undefined ? { message } : { message, details })
  }
  return { calls, log }
}

async function captureConsoleWarn<T>(
  run: () => Promise<T>,
): Promise<{ result: T; calls: Array<{ message: unknown; details?: unknown }> }> {
  const calls: Array<{ message: unknown; details?: unknown }> = []
  const original = console.warn
  console.warn = (message: unknown, ...rest: unknown[]) => {
    calls.push(rest.length > 0 ? { message, details: rest[0] } : { message })
  }
  try {
    const result = await run()
    return { result, calls }
  } finally {
    console.warn = original
  }
}

describe("FR-015 T012 记住短语表（固定短语逐条覆盖）", () => {
  test("固定短语逐条命中：记住 / 记住： / 记住: / 沉淀一下 / 记一下", () => {
    const positives = [
      "记住",
      "记住：以后先给结论",
      "记住: 先查后改",
      "请帮我记住这个偏好",
      "沉淀一下这段方法",
      "记一下这个习惯",
    ]
    for (const text of positives) {
      expect(matchesRememberPhrase(text)).toBe(true)
    }
  })

  test("非短语文本不命中", () => {
    const negatives = ["", "帮我看看这个表", "记得昨天说过", "查一下资金流水", "分析一下话单"]
    for (const text of negatives) {
      expect(matchesRememberPhrase(text)).toBe(false)
    }
  })
})

describe("FR-015 T012 回合触发纯函数", () => {
  test("命中记住短语：置 rememberActive=true 并追加记住提示行", () => {
    const decision = evaluateTurnTriggers(defaultPersonalMemorySessionState(), "记住：以后先给结论", 10)
    expect(decision.rememberMatched).toBe(true)
    expect(decision.checkpointDue).toBe(false)
    expect(decision.hintLines).toEqual([REMEMBER_HINT_LINE])
    expect(decision.state.rememberActive).toBe(true)
    expect(decision.state.turnCount).toBe(1)
    expect(decision.state.lastCheckpointTurn).toBe(0)
  })

  test("下一条普通消息：rememberActive 置假，且无提示行", () => {
    const first = evaluateTurnTriggers(defaultPersonalMemorySessionState(), "记住：以后先给结论", 10)
    const second = evaluateTurnTriggers(first.state, "普通问题", 10)
    expect(second.rememberMatched).toBe(false)
    expect(second.hintLines).toEqual([])
    expect(second.state.rememberActive).toBe(false)
    expect(second.state.turnCount).toBe(2)
  })

  test("每 N 回合检查点：turnCount - lastCheckpointTurn >= N 才触发并推进 lastCheckpointTurn", () => {
    const state = { ...defaultPersonalMemorySessionState(), turnCount: 9, lastCheckpointTurn: 0 }
    const due = evaluateTurnTriggers(state, "第十回合", 10)
    expect(due.checkpointDue).toBe(true)
    expect(due.hintLines).toEqual([CHECKPOINT_HINT_LINE])
    expect(due.state.turnCount).toBe(10)
    expect(due.state.lastCheckpointTurn).toBe(10)

    const after = evaluateTurnTriggers(due.state, "第十一回合", 10)
    expect(after.checkpointDue).toBe(false)
    expect(after.hintLines).toEqual([])
    expect(after.state.turnCount).toBe(11)
    expect(after.state.lastCheckpointTurn).toBe(10)
  })

  test("同时命中记住与检查点：两行固定提示按记住→检查点顺序追加", () => {
    const state = { ...defaultPersonalMemorySessionState(), turnCount: 9, lastCheckpointTurn: 0 }
    const decision = evaluateTurnTriggers(state, "记住：这个也要沉淀", 10)
    expect(decision.hintLines).toEqual([REMEMBER_HINT_LINE, CHECKPOINT_HINT_LINE])
    expect(decision.state.turnCount).toBe(10)
    expect(decision.state.lastCheckpointTurn).toBe(10)
  })
})

describe("FR-015 T012 prepareTurnTriggers 会话状态与去重", () => {
  test("写回会话元数据；同一 userMessageID 只评估一次", async () => {
    let metadata: Record<string, unknown> | undefined
    const store = {
      get: (id: string) => Effect.succeed({ id, metadata }),
      setMetadata: (input: { metadata?: Record<string, unknown> }) =>
        Effect.sync(() => {
          metadata = input.metadata
        }),
    } as unknown as SessionStateStore
    const capture = captureLog()

    const first = await Effect.runPromise(
      prepareTurnTriggers({
        sessionID: "ses_t012_trig_1",
        userMessageID: "msg_1",
        userText: "记住：以后先给结论",
        sessions: store,
        log: capture.log,
      }),
    )
    expect(first.hintLines).toEqual([REMEMBER_HINT_LINE])
    const state1 = readPersonalMemorySessionMetadata(metadata).state
    expect(state1.turnCount).toBe(1)
    expect(state1.rememberActive).toBe(true)

    const duplicate = await Effect.runPromise(
      prepareTurnTriggers({
        sessionID: "ses_t012_trig_1",
        userMessageID: "msg_1",
        userText: "记住：以后先给结论",
        sessions: store,
        log: capture.log,
      }),
    )
    expect(duplicate.hintLines).toEqual([])
    expect(readPersonalMemorySessionMetadata(metadata).state.turnCount).toBe(1)

    const second = await Effect.runPromise(
      prepareTurnTriggers({
        sessionID: "ses_t012_trig_1",
        userMessageID: "msg_2",
        userText: "普通问题",
        sessions: store,
        log: capture.log,
      }),
    )
    expect(second.hintLines).toEqual([])
    const state2 = readPersonalMemorySessionMetadata(metadata).state
    expect(state2.turnCount).toBe(2)
    expect(state2.rememberActive).toBe(false)
  })
})

describe("FR-015 T012 有界检查点（单次、超时、失败不重试、无变化零文件）", () => {
  test("worker 成功只调用一次；无变化 noop 零消息零文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oh-pm-t012-trig-"))
    tempDirs.push(dir)
    let calls = 0
    const result = await Effect.runPromise(
      runBoundedCheckpoint({
        worker: () =>
          Effect.sync(() => {
            calls += 1
            return "noop"
          }),
        input: { sessionID: "ses_noop", reason: "idle", root: dir },
      }),
    )
    expect(result).toBe("completed")
    expect(calls).toBe(1)

    const mirrorBefore = getPersonalMemorySessionMirror("ses_noop_2")
    expect(mirrorBefore === undefined).toBe(true)
    let noopCalls = 0
    const observedInputs: CheckpointWorkerInput[] = []
    const noopResult = await Effect.runPromise(
      runBoundedCheckpoint({
        worker: (input) => {
          noopCalls += 1
          observedInputs.push(input)
          return noopCheckpointWorker(input)
        },
        input: { sessionID: "ses_noop_2", reason: "idle", root: dir },
      }),
    )
    expect(noopResult).toBe("completed")
    expect(noopCalls).toBe(1)
    expect(observedInputs).toEqual([{ sessionID: "ses_noop_2", reason: "idle", root: dir }])
    expect(await readdir(dir)).toEqual([])
    expect(getPersonalMemorySessionMirror("ses_noop_2") === mirrorBefore).toBe(true)
    expect(getPersonalMemorySessionMirror("ses_noop_2") === undefined).toBe(true)
  })

  test("worker 超时：返回 timeout、只调用一次、不重试，日志只含固定字段", async () => {
    const capture = captureLog()
    let calls = 0
    const result = await Effect.runPromise(
      runBoundedCheckpoint({
        worker: () => {
          calls += 1
          return Effect.sleep("500 millis").pipe(Effect.as("secret-title-body"))
        },
        input: { sessionID: "ses_timeout", reason: "idle" },
        timeout: "20 millis",
        log: capture.log,
      }),
    )
    expect(result).toBe("timeout")
    expect(calls).toBe(1)
    const timeoutLog = capture.calls.find((call) => call.message === CHECKPOINT_TIMEOUT_MESSAGE)
    expect(timeoutLog !== undefined).toBe(true)
    expect(timeoutLog?.details?.["error_code"]).toBe("timeout")
    expect(timeoutLog?.details?.["session_id"]).toBe("ses_timeout")
    const serialized = JSON.stringify(capture.calls)
    expect(serialized.includes("secret-title-body")).toBe(false)
  })

  test("worker 失败：返回 failed、只调用一次、不重试，日志不泄露错误正文", async () => {
    const capture = captureLog()
    let calls = 0
    const result = await Effect.runPromise(
      runBoundedCheckpoint({
        worker: () => {
          calls += 1
          return Effect.fail(new Error("secret-error-text"))
        },
        input: { projectId: "proj_1", reason: "archive" },
        log: capture.log,
      }),
    )
    expect(result).toBe("failed")
    expect(calls).toBe(1)
    const failedLog = capture.calls.find((call) => call.message === CHECKPOINT_FAILED_MESSAGE)
    expect(failedLog !== undefined).toBe(true)
    expect(failedLog?.details?.["error_code"]).toBe("failed")
    expect(failedLog?.details?.["project_id"]).toBe("proj_1")
    const serialized = JSON.stringify(capture.calls)
    expect(serialized.includes("secret-error-text")).toBe(false)
  })

  test("未传 log 时默认 logger 仍记录失败/超时固定字段", async () => {
    const failed = await captureConsoleWarn(() =>
      Effect.runPromise(
        runBoundedCheckpoint({
          worker: () => Effect.fail(new Error("secret-default-fail")),
          input: { sessionID: "ses_default_fail", reason: "idle" },
        }),
      ),
    )
    expect(failed.result).toBe("failed")
    const failedLog = failed.calls.find((call) => call.message === CHECKPOINT_FAILED_MESSAGE)
    expect(failedLog !== undefined).toBe(true)
    expect((failedLog?.details as Record<string, unknown> | undefined)?.["error_code"]).toBe("failed")
    expect((failedLog?.details as Record<string, unknown> | undefined)?.["session_id"]).toBe("ses_default_fail")
    expect(JSON.stringify(failed.calls).includes("secret-default-fail")).toBe(false)

    const timedOut = await captureConsoleWarn(() =>
      Effect.runPromise(
        runBoundedCheckpoint({
          worker: () => Effect.sleep("500 millis").pipe(Effect.as("secret-default-timeout")),
          input: { sessionID: "ses_default_timeout", reason: "idle" },
          timeout: "20 millis",
        }),
      ),
    )
    expect(timedOut.result).toBe("timeout")
    const timeoutLog = timedOut.calls.find((call) => call.message === CHECKPOINT_TIMEOUT_MESSAGE)
    expect(timeoutLog !== undefined).toBe(true)
    expect((timeoutLog?.details as Record<string, unknown> | undefined)?.["error_code"]).toBe("timeout")
    expect((timeoutLog?.details as Record<string, unknown> | undefined)?.["session_id"]).toBe("ses_default_timeout")
    expect(JSON.stringify(timedOut.calls).includes("secret-default-timeout")).toBe(false)
  })

  test("归档检查点未传 log 时默认 logger 记固定字段", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oh-pm-t012-archive-log-"))
    tempDirs.push(dir)
    const archived = await captureConsoleWarn(() =>
      Effect.runPromise(
        runArchiveCheckpoint({
          projectId: "proj_archive_default",
          members: [{ userId: "u_archive" }],
          root: dir,
          worker: () => Effect.fail(new Error("secret-archive-default-fail")),
        }),
      ),
    )
    expect(archived.result).toBe("failed")
    const log = archived.calls.find((call) => call.message === CHECKPOINT_FAILED_MESSAGE)
    expect(log !== undefined).toBe(true)
    expect((log?.details as Record<string, unknown> | undefined)?.["project_id"]).toBe("proj_archive_default")
    expect((log?.details as Record<string, unknown> | undefined)?.["error_code"]).toBe("failed")
    expect(JSON.stringify(archived.calls).includes("secret-archive-default-fail")).toBe(false)
  })
})

describe("FR-015 T012 Idle 事件 → 单次有界 BackgroundJob", () => {
  test("每条 Idle 事件投递一次任务，任务类型/标题/metadata 固定且 run 只执行一次", async () => {
    const starts: BackgroundJob.StartInput[] = []
    const background: Pick<BackgroundJob.Interface, "start"> = {
      start: (input) =>
        Effect.sync(() => {
          starts.push(input)
          return {
            id: input.id ?? "job",
            type: input.type,
            status: "running" as const,
            started_at: 1,
          }
        }),
    }

    let workerCalls = 0
    const events = {
      subscribe: (_definition: typeof import("../../src/session/status").SessionStatus.Event.Idle) =>
        Stream.make(
          { data: { sessionID: "ses_idle_1" } },
          { data: { sessionID: "ses_idle_2" } },
        ),
    }

    await Effect.runPromise(
      listenIdleCheckpoints(events, {
        background,
        worker: () => {
          workerCalls += 1
          return Effect.succeed("noop")
        },
      }),
    )

    expect(starts.length).toBe(2)
    expect(starts[0]?.type).toBe(IDLE_CHECKPOINT_JOB_TYPE)
    expect(starts[0]?.title).toBe(IDLE_CHECKPOINT_JOB_TITLE)
    expect(starts[0]?.metadata?.["session_id"]).toBe("ses_idle_1")
    expect(starts[1]?.metadata?.["session_id"]).toBe("ses_idle_2")
    expect(workerCalls).toBe(0)

    const runResult = await Effect.runPromise(starts[0]!.run)
    expect(runResult).toBe("completed")
    expect(workerCalls).toBe(1)
  })

  test("投递失败只记固定字段日志并返回 undefined（不抛错）", async () => {
    const capture = captureLog()
    const background: Pick<BackgroundJob.Interface, "start"> = {
      start: () => Effect.die(new Error("secret-start-failure")),
    }
    const info = await Effect.runPromise(
      startIdleCheckpointJob("ses_start_fail", { background, log: capture.log }),
    )
    expect(info === undefined).toBe(true)
    const serialized = JSON.stringify(capture.calls)
    expect(serialized.includes("secret-start-failure")).toBe(false)
    expect(serialized.includes("ses_start_fail")).toBe(true)
  })

  test("投递失败未传 log 时默认 logger 仍记固定字段", async () => {
    const background: Pick<BackgroundJob.Interface, "start"> = {
      start: () => Effect.die(new Error("secret-default-start-failure")),
    }
    const captured = await captureConsoleWarn(() =>
      Effect.runPromise(startIdleCheckpointJob("ses_default_start_fail", { background })),
    )
    expect(captured.result === undefined).toBe(true)
    const log = captured.calls.find((call) => call.message === CHECKPOINT_START_FAILED_MESSAGE)
    expect(log !== undefined).toBe(true)
    expect((log?.details as Record<string, unknown> | undefined)?.["error_code"]).toBe("start_failed")
    expect((log?.details as Record<string, unknown> | undefined)?.["session_id"]).toBe("ses_default_start_fail")
    expect(JSON.stringify(captured.calls).includes("secret-default-start-failure")).toBe(false)
  })

  test("Idle 监听流错误：默认 logger 记固定字段并仍调用 onError", async () => {
    const events = {
      subscribe: () =>
        Stream.concat(
          Stream.make({ data: { sessionID: "ses_stream_1" } }),
          Stream.fromEffect(Effect.die(new Error("secret-stream-error"))),
        ),
    }
    const background: Pick<BackgroundJob.Interface, "start"> = {
      start: (input) =>
        Effect.succeed({
          id: input.id ?? "job",
          type: input.type,
          status: "running" as const,
          started_at: 1,
        }),
    }
    const errors: unknown[] = []
    const captured = await captureConsoleWarn(() =>
      Effect.runPromise(
        listenIdleCheckpoints(events, {
          background,
          onError: (error) => errors.push(error),
        }),
      ),
    )
    expect(errors.length).toBe(1)
    const log = captured.calls.find(
      (call) => call.message === IDLE_LISTENER_FAILED_MESSAGE,
    )
    expect(log !== undefined).toBe(true)
    expect(typeof (log?.details as Record<string, unknown> | undefined)?.["error_code"] === "string").toBe(true)
    expect(JSON.stringify(captured.calls).includes("secret-stream-error")).toBe(false)
  })
})
