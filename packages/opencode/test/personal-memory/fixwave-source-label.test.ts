/**
 * 027 fix wave · Important 1：source_label 动态解析。
 *
 * - conversation：经 Session.Service 按 source.ref 取标题与创建时间，固定模板「来自会话『标题』· 日期」。
 * - 无标题 / 默认标题 / 无会话 / 查询失败 / 非法 ref 一律回退「来自会话」，绝不把 ref 拼进标签。
 * - project 固定「来自项目」（无内部 ID）；manual 固定「手动添加」。
 */

import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import type { Session } from "../../src/session/session"
import {
  resolveSourceLabel,
  type SourceLabelDeps,
} from "../../src/server/openhive/personal-memory"

const REF = "ses_fixwave_source_label"

function sessionStub(
  impl: (id: string) => Effect.Effect<{ title: string; time: { created: number } }, unknown>,
): { readonly deps: SourceLabelDeps; readonly calls: string[] } {
  const calls: string[] = []
  const service = {
    get: (id: string) => {
      calls.push(id)
      return impl(id)
    },
  } as unknown as Session.Interface
  return { deps: { session: Option.some(service) }, calls }
}

const CREATED = Date.UTC(2026, 11, 20, 10, 30, 0)

describe("Important 1 · source_label 动态解析", () => {
  test("已命名会话：固定模板标题 + UTC 日期，不包含 ref", async () => {
    const { deps, calls } = sessionStub(() =>
      Effect.succeed({ title: "周例会研判记录", time: { created: CREATED } }),
    )
    const label = await Effect.runPromise(
      resolveSourceLabel({ type: "conversation", ref: REF }, deps),
    )
    expect(label).toBe("来自会话『周例会研判记录』· 2026-12-20")
    expect(calls).toEqual([REF])
    expect(label.includes(REF)).toBe(false)
  })

  test("标题首尾空白被去除", async () => {
    const { deps } = sessionStub(() =>
      Effect.succeed({ title: "  案件研判  ", time: { created: CREATED } }),
    )
    const label = await Effect.runPromise(
      resolveSourceLabel({ type: "conversation", ref: REF }, deps),
    )
    expect(label).toBe("来自会话『案件研判』· 2026-12-20")
  })

  test("默认标题 / 空标题 / 全空白标题均回退「来自会话」且不泄露 ref", async () => {
    const titles = ["", "   ", "New session - 2026-12-20T10:30:00.000Z", "Child session - 2026-12-20T10:30:00.000Z"]
    for (const title of titles) {
      const { deps } = sessionStub(() => Effect.succeed({ title, time: { created: CREATED } }))
      const label = await Effect.runPromise(
        resolveSourceLabel({ type: "conversation", ref: REF }, deps),
      )
      expect(label).toBe("来自会话")
      expect(label.includes(REF)).toBe(false)
    }
  })

  test("无会话服务时回退「来自会话」", async () => {
    const label = await Effect.runPromise(
      resolveSourceLabel({ type: "conversation", ref: REF }, { session: Option.none() }),
    )
    expect(label).toBe("来自会话")
  })

  test("会话查询失败（Effect.fail）时 fail-closed 回退「来自会话」", async () => {
    const { deps } = sessionStub(() => Effect.fail(new Error("session store down")))
    const label = await Effect.runPromise(
      resolveSourceLabel({ type: "conversation", ref: REF }, deps),
    )
    expect(label).toBe("来自会话")
  })

  test("非法 ref 不回查会话，直接回退「来自会话」", async () => {
    const { deps, calls } = sessionStub(() =>
      Effect.succeed({ title: "不应被读取", time: { created: CREATED } }),
    )
    for (const ref of ["", "../etc/passwd", "abc123", "msg_123456789012"]) {
      const label = await Effect.runPromise(
        resolveSourceLabel({ type: "conversation", ref }, deps),
      )
      expect(label).toBe("来自会话")
      expect(label.includes(ref) && ref !== "").toBe(false)
    }
    expect(calls.length).toBe(0)
  })

  test("非法时间戳回退「来自会话」", async () => {
    const { deps } = sessionStub(() =>
      Effect.succeed({ title: "标题", time: { created: Number.NaN } }),
    )
    const label = await Effect.runPromise(
      resolveSourceLabel({ type: "conversation", ref: REF }, deps),
    )
    expect(label).toBe("来自会话")
  })

  test("project 固定「来自项目」、manual 固定「手动添加」，均无内部 ref", async () => {
    const { deps, calls } = sessionStub(() =>
      Effect.succeed({ title: "标题", time: { created: CREATED } }),
    )
    const project = await Effect.runPromise(
      resolveSourceLabel({ type: "project", ref: "p-internal-123" }, deps),
    )
    const manual = await Effect.runPromise(
      resolveSourceLabel({ type: "manual", ref: "manual-456" }, deps),
    )
    expect(project).toBe("来自项目")
    expect(project.includes("p-internal-123")).toBe(false)
    expect(manual).toBe("手动添加")
    expect(manual.includes("manual-456")).toBe(false)
    expect(calls.length).toBe(0)
  })
})
