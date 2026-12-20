import { afterAll, beforeAll, describe, expect } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { migrate } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { UserIdentity } from "../../src/server/user-identity"
import { IMPORT_UPLOAD_HARD_CAP_BYTES } from "../../src/personal-memory/constants"
import {
  ARCHIVED_ID,
  MEMORY_ID,
  PROPOSAL_ID,
  RULE_ID,
  makeZip,
  readZipIndependently,
  seedMemory,
  sha256Hex,
} from "../personal-memory/export-import-fixture"
import { testEffect } from "../lib/effect"

/**
 * 027 · 导出 / 导入 HTTP 出口（T015）：`/openhive/personal-memory/export`、
 * `/import/validate`、`/import/commit`。
 *
 * 夹具沿用 `openhive-personal-memory-routes.test.ts`：真应用层 ＋ Cookie 身份 ＋ 临时沙箱根。
 * 导出件作为 validate 输入走真实导出→导入链路（不手工拼 manifest）。
 */

const test = testEffect(Layer.empty)
const it = test.live
const SECRET = "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9"

const 导出户: TokenSubject = { id: "u-pm-io-src", policeNo: "971001", name: "源民警", isAdmin: false }
const 别人: TokenSubject = { id: "u-pm-io-other", policeNo: "971002", name: "乙民警", isAdmin: false }
const 导入户: TokenSubject = { id: "u-pm-io-dst", policeNo: "971003", name: "目标民警", isAdmin: false }
const 损坏户: TokenSubject = { id: "u-pm-io-corrupt", policeNo: "971004", name: "坏档民警", isAdmin: false }
const 非法户: TokenSubject = { id: "u-pm-io-bad", policeNo: "971005", name: "试错民警", isAdmin: false }

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-pm-io-routes-"))
const restoreWs = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })

afterAll(restoreWs)
afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(restoreWorker)
afterAll(() => rmSync(沙箱根, { recursive: true, force: true }))

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const subject of [导出户, 别人, 导入户, 损坏户, 非法户]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
    `)
  }
  await seedMemory(沙箱根, 导出户.id)
  const corruptDir = join(沙箱根, 损坏户.id, ".openhive", "personal-memory")
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, "_conflicts.json"), "{not-json")
})

afterAll(async () => {
  await pg?.stop()
})

const OPEN: Record<string, string | undefined> = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
  OPENHIVE_WORKSPACE_ROOT: 沙箱根,
}

function realApp(env: Record<string, string | undefined>) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
    { disableLogger: true },
  ).handler
  return (url: string, init?: RequestInit) =>
    Effect.promise(() =>
      Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)),
    )
}

const openApp = realApp(OPEN)
/** 关掉全局身份门：未登录请求才进得到 handler，钉 handler 自己的「身份最先」。 */
const 无门App = realApp({ AUTH_JWT_SECRET: SECRET, OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

const 发 = (subject: TokenSubject | null, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    return yield* openApp(url, { ...init, headers })
  })

const 发无门 = (url: string, init: RequestInit = {}) => 无门App(url, init)

const 读回 = <T>(响应: Response) => Effect.promise(() => 响应.json() as Promise<T>)

const 发JSON = (subject: TokenSubject | null, url: string, method: string, body?: unknown) =>
  发(subject, url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

const 导出路径 = (format?: string) =>
  `/openhive/personal-memory/export${format === undefined ? "" : `?format=${encodeURIComponent(format)}`}`
const 校验路径 = "/openhive/personal-memory/import/validate"
const 提交路径 = "/openhive/personal-memory/import/commit"

function 取字节(响应: Response) {
  return Effect.promise(async () => new Uint8Array(await 响应.arrayBuffer()))
}

function 字节体(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function 取文本(响应: Response) {
  return Effect.promise(() => 响应.text())
}

async function 取导出zip(subject: TokenSubject): Promise<Uint8Array> {
  const res = await Effect.runPromise(发(subject, 导出路径()))
  if (res.status !== 200) throw new Error(`导出失败：${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

function 暂存目录(userId: string) {
  return join(沙箱根, userId, ".openhive", "personal-memory-import")
}

function 个人记忆目录(userId: string) {
  return join(沙箱根, userId, ".openhive", "personal-memory")
}

function 回滚根(userId: string) {
  return join(沙箱根, userId, ".openhive", "personal-memory-rollback")
}

describe("027 · 个人记忆导出/导入 HTTP 出口", () => {
  it("未登录访问导出/校验/提交均返回 401 unauthenticated 且文案为「未登录」", () =>
    Effect.gen(function* () {
      const 请求组: [string, string, RequestInit?][] = [
        ["GET", 导出路径()],
        ["POST", 校验路径, { headers: { "content-type": "application/octet-stream" }, body: new Uint8Array([1, 2, 3]) }],
        ["POST", 提交路径, { headers: { "content-type": "application/json" }, body: JSON.stringify({ importId: "im_aaaaaaaaaaaa", confirm: true }) }],
      ]
      for (const [method, url, init] of 请求组) {
        const res = yield* 发无门(url, { method, ...init })
        expect(res.status).toBe(401)
        const body = yield* 读回<{ ok: boolean; code: string; error: string }>(res)
        expect(body).toEqual({ ok: false, code: "unauthenticated", error: "未登录" })
      }
    }),
  )

  it("导出 zip：默认 format=zip，返回附件与可独立校验的 manifest/逐文件 sha256，且不写审计", () =>
    Effect.gen(function* () {
      const res = yield* 发(导出户, 导出路径())
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")?.startsWith("application/zip")).toBe(true)
      const disposition = res.headers.get("content-disposition") ?? ""
      expect(disposition.includes("attachment")).toBe(true)
      expect(/filename="personal-memory-u-pm-io-src-\d{8}-\d{6}\.zip"/.test(disposition)).toBe(true)

      const bytes = yield* 取字节(res)
      const entries = readZipIndependently(bytes)
      const manifestEntry = entries.get("manifest.json")
      expect(manifestEntry === undefined).toBe(false)
      if (manifestEntry === undefined) return
      const manifest = JSON.parse(Buffer.from(manifestEntry.data).toString("utf8")) as {
        format: string
        version: number
        counts: Record<string, number>
        files: { path: string; sha256: string; bytes: number }[]
      }
      expect(manifest.format).toBe("openhive-personal-memory")
      expect(manifest.version).toBe(1)
      expect(manifest.counts).toEqual({
        entries: 2,
        rules: 1,
        memories: 1,
        pending: 1,
        archived: 1,
        conflicts: 1,
        promotions: 1,
      })
      const paths = manifest.files.map((file) => file.path)
      expect(paths.includes(`personal-memory/rules/${RULE_ID}.md`)).toBe(true)
      expect(paths.includes(`personal-memory/memory/experiences/${MEMORY_ID}.md`)).toBe(true)
      expect(paths.includes(`personal-memory/_archive/methods/${ARCHIVED_ID}.md`)).toBe(true)
      expect(paths.includes(`personal-memory/_inbox/${PROPOSAL_ID}.json`)).toBe(true)
      expect(paths.includes("personal-memory/notes.txt")).toBe(false)
      expect(entries.has("personal-memory/notes.txt")).toBe(false)
      for (const file of manifest.files) {
        const entry = entries.get(file.path)
        expect(entry === undefined).toBe(false)
        if (entry === undefined) continue
        expect(entry.data.length).toBe(file.bytes)
        expect(sha256Hex(entry.data)).toBe(file.sha256)
      }
      const auditRows = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(sql`
          select count(*)::int as total from auth.audit_event where actor_id = ${导出户.id}
        `)
        return rows as unknown as { total: number }[]
      })
      expect(auditRows[0]?.total).toBe(0)
    }),
  )

  it("导出 markdown：合并阅读文档、标记不可导入并排除内部文件；非法 format 返回 400 bad_request", () =>
    Effect.gen(function* () {
      const res = yield* 发(导出户, 导出路径("markdown"))
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")?.startsWith("text/markdown")).toBe(true)
      expect(res.headers.get("content-disposition")?.includes("attachment")).toBe(true)
      expect(
        /filename="personal-memory-u-pm-io-src-\d{8}-\d{6}\.md"/.test(res.headers.get("content-disposition") ?? ""),
      ).toBe(true)
      const text = yield* 取文本(res)
      expect(text.includes("不能用于导入")).toBe(true)
      expect(text.includes("先核实再下结论")).toBe(true)
      expect(text.includes("铁律")).toBe(true)
      expect(text.includes("条目 id：pm_a1b2c3d4e5f6")).toBe(true)
      expect(text.includes("2026-12-20T10:00:00Z")).toBe(true)
      expect(text.includes("查账先看流水")).toBe(true)
      expect(text.includes("归档方法")).toBe(false)
      expect(text.includes("回答使用中文")).toBe(false)
      expect(text.includes("新标题")).toBe(false)

      const bad = yield* 发(导出户, 导出路径("pdf"))
      expect(bad.status).toBe(400)
      expect(yield* 读回<Record<string, unknown>>(bad)).toEqual({
        ok: false,
        code: "bad_request",
        error: "导出格式不合法",
      })
    }),
  )

  it("导出读取失败返回 500 read_failed 中文文案", () =>
    Effect.gen(function* () {
      const res = yield* 发(损坏户, 导出路径())
      expect(res.status).toBe(500)
      expect(yield* 读回<Record<string, unknown>>(res)).toEqual({
        ok: false,
        code: "read_failed",
        error: "读取失败",
      })
    }),
  )

  it("validate→commit 两步导入：octet-stream/multipart 均可校验、跨用户不可提交、提交替换目录并写白名单审计", () =>
    Effect.gen(function* () {
      const zipBytes = yield* Effect.promise(() => 取导出zip(导出户))

      // ① application/octet-stream 校验
      const validateRes = yield* 发(导入户, 校验路径, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: 字节体(zipBytes),
      })
      expect(validateRes.status).toBe(200)
      const validated = yield* 读回<{
        ok: boolean
        importId: string
        summary: Record<string, number>
        warnings: string[]
        expiresAt: string
      }>(validateRes)
      expect(validated.ok).toBe(true)
      expect(/^im_[a-z0-9]{12}$/.test(validated.importId)).toBe(true)
      expect(validated.summary).toEqual({
        entries: 2,
        rules: 1,
        memories: 1,
        pending: 1,
        archived: 1,
        conflicts: 1,
      })
      expect(Array.isArray(validated.warnings)).toBe(true)
      expect(validated.warnings.every((line) => typeof line === "string" && line.length > 0)).toBe(true)
      expect(Date.parse(validated.expiresAt) > Date.now()).toBe(true)

      // ② 跨用户：别人拿导入户的 importId 提交 ⇒ 409 import_expired，零改动
      const cross = yield* 发JSON(别人, 提交路径, "POST", {
        importId: validated.importId,
        confirm: true,
      })
      expect(cross.status).toBe(409)
      const crossBody = yield* 读回<{ ok: boolean; code: string; error: string }>(cross)
      expect(crossBody.ok).toBe(false)
      expect(crossBody.code).toBe("import_expired")
      expect(crossBody.error.length > 0).toBe(true)
      expect(existsSync(个人记忆目录(别人.id))).toBe(false)
      expect(existsSync(个人记忆目录(导入户.id))).toBe(false)

      // ③ 未确认：缺 confirm / confirm=false ⇒ 400 confirm_required，零改动
      for (const payload of [{ importId: validated.importId }, { importId: validated.importId, confirm: false }]) {
        const unconfirmed = yield* 发JSON(导入户, 提交路径, "POST", payload)
        expect(unconfirmed.status).toBe(400)
        const body = yield* 读回<{ ok: boolean; code: string; error: string }>(unconfirmed)
        expect(body.ok).toBe(false)
        expect(body.code).toBe("confirm_required")
        expect(body.error.length > 0).toBe(true)
      }
      expect(existsSync(个人记忆目录(导入户.id))).toBe(false)

      // ④ multipart/form-data 校验（文件字段名 file）⇒ 第二个 importId，用于过期用例
      const form = new FormData()
      form.set("file", new File([字节体(zipBytes)], "personal-memory.zip", { type: "application/zip" }))
      const multipartRes = yield* 发(导入户, 校验路径, { method: "POST", body: form })
      expect(multipartRes.status).toBe(200)
      const multipartBody = yield* 读回<{ ok: boolean; importId: string }>(multipartRes)
      expect(multipartBody.ok).toBe(true)
      expect(/^im_[a-z0-9]{12}$/.test(multipartBody.importId)).toBe(true)
      expect(multipartBody.importId === validated.importId).toBe(false)

      // ⑤ 提交成功
      const commitRes = yield* 发JSON(导入户, 提交路径, "POST", {
        importId: validated.importId,
        confirm: true,
      })
      expect(commitRes.status).toBe(200)
      const committed = yield* 读回<{
        ok: boolean
        importId: string
        rollbackId: string
        summary: Record<string, number>
      }>(commitRes)
      expect(committed.ok).toBe(true)
      expect(committed.importId).toBe(validated.importId)
      expect(/^\d{8}-\d{6}$/.test(committed.rollbackId)).toBe(true)
      expect(committed.summary).toEqual(validated.summary)

      const liveDir = 个人记忆目录(导入户.id)
      expect(existsSync(join(liveDir, "rules", `${RULE_ID}.md`))).toBe(true)
      expect(existsSync(join(liveDir, "memory", "experiences", `${MEMORY_ID}.md`))).toBe(true)
      expect(existsSync(join(liveDir, "_inbox", `${PROPOSAL_ID}.json`))).toBe(true)
      const index = JSON.parse(readFileSync(join(liveDir, "_index.json"), "utf8")) as {
        entries: Record<string, unknown>
      }
      expect(Object.keys(index.entries).sort()).toEqual([MEMORY_ID, RULE_ID, ARCHIVED_ID].sort())
      expect(existsSync(join(回滚根(导入户.id), committed.rollbackId))).toBe(true)
      const storeDir = 暂存目录(导入户.id)
      expect(existsSync(join(storeDir, `${validated.importId}.zip`))).toBe(false)
      expect(existsSync(join(storeDir, `${validated.importId}.meta.json`))).toBe(false)

      // ⑥ 审计：personal_memory.update / personal_memory_import / detail 白名单
      const auditRows = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(sql`
          select action, target_type, target_id, result, detail from auth.audit_event
          where actor_id = ${导入户.id} and target_id = ${validated.importId}
          order by id asc
        `)
        return rows as unknown as {
          action: string
          target_type: string
          target_id: string
          result: string
          detail: string
        }[]
      })
      expect(auditRows.length).toBe(1)
      const audit = auditRows[0]
      expect(audit.action).toBe("personal_memory.update")
      expect(audit.target_type).toBe("personal_memory_import")
      expect(audit.target_id).toBe(validated.importId)
      expect(audit.result).toBe("ok")
      const detail = JSON.parse(audit.detail) as Record<string, unknown>
      expect(Object.keys(detail).sort()).toEqual(["change_type", "counts", "rollback_id"])
      expect(detail.change_type).toBe("import")
      expect(detail.rollback_id).toBe(committed.rollbackId)
      expect(detail.counts).toEqual({
        entries: 2,
        rules: 1,
        memories: 1,
        pending: 1,
        archived: 1,
        conflicts: 1,
        promotions: 1,
      })
      expect(audit.detail.includes("先核实再下结论")).toBe(false)
      expect(audit.detail.includes("涉及具体事实")).toBe(false)

      // ⑦ 过期：篡改暂存元数据 expiresAt 为过去 ⇒ 409 import_expired，零改动
      const metaPath = join(storeDir, `${multipartBody.importId}.meta.json`)
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>
      meta.expiresAt = "2000-01-01T00:00:00Z"
      writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
      const expired = yield* 发JSON(导入户, 提交路径, "POST", {
        importId: multipartBody.importId,
        confirm: true,
      })
      expect(expired.status).toBe(409)
      const expiredBody = yield* 读回<{ ok: boolean; code: string; error: string }>(expired)
      expect(expiredBody.ok).toBe(false)
      expect(expiredBody.code).toBe("import_expired")
      expect(expiredBody.error.length > 0).toBe(true)

      // ⑧ 导入后另一用户导出仍为空（跨用户隔离）
      const otherZip = yield* Effect.promise(() => 取导出zip(别人))
      const otherEntries = readZipIndependently(otherZip)
      const otherManifestEntry = otherEntries.get("manifest.json")
      expect(otherManifestEntry === undefined).toBe(false)
      if (otherManifestEntry !== undefined) {
        const otherManifest = JSON.parse(Buffer.from(otherManifestEntry.data).toString("utf8")) as {
          counts: Record<string, number>
          files: unknown[]
        }
        expect(otherManifest.counts).toEqual({
          entries: 0,
          rules: 0,
          memories: 0,
          pending: 0,
          archived: 0,
          conflicts: 0,
          promotions: 0,
        })
        expect(otherManifest.files.length).toBe(0)
      }
      for (const key of otherEntries.keys()) {
        expect(key.includes(RULE_ID)).toBe(false)
      }
    }),
  )

  it("validate 非法包：损坏字节与 zip slip 均 400 invalid_export，含 errors[] 与中文文案且不落盘", () =>
    Effect.gen(function* () {
      const corruptRes = yield* 发(非法户, 校验路径, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array([1, 2, 3]),
      })
      expect(corruptRes.status).toBe(400)
      const corruptBody = yield* 读回<{
        ok: boolean
        code: string
        error: string
        errors: { path: string; code: string; message: string }[]
      }>(corruptRes)
      expect(corruptBody.ok).toBe(false)
      expect(corruptBody.code).toBe("invalid_export")
      expect(corruptBody.error.length > 0).toBe(true)
      expect(corruptBody.errors.length > 0).toBe(true)
      expect(corruptBody.errors.every((item) => item.message.length > 0)).toBe(true)

      const slipZip = makeZip([{ name: "../越界.txt", data: "不该落盘" }])
      const slipRes = yield* 发(非法户, 校验路径, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: 字节体(slipZip),
      })
      expect(slipRes.status).toBe(400)
      const slipBody = yield* 读回<{
        ok: boolean
        code: string
        errors: { path: string; code: string; message: string }[]
      }>(slipRes)
      expect(slipBody.ok).toBe(false)
      expect(slipBody.code).toBe("invalid_export")
      expect(slipBody.errors.some((item) => item.code === "bad_path")).toBe(true)
      expect(slipBody.errors.some((item) => item.message === "导出包包含非法路径")).toBe(true)
      expect(existsSync(join(沙箱根, 非法户.id, ".openhive", "越界.txt"))).toBe(false)
      expect(existsSync(join(沙箱根, 非法户.id, ".openhive", "personal-memory"))).toBe(false)
    }),
  )

  it("上传体超过 50MB 硬上限 ⇒ 413 too_large「导出包过大」", () =>
    Effect.gen(function* () {
      const res = yield* 发(导入户, 校验路径, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(IMPORT_UPLOAD_HARD_CAP_BYTES + 1),
        },
        body: new Uint8Array([1, 2, 3]),
      })
      expect(res.status).toBe(413)
      expect(yield* 读回<Record<string, unknown>>(res)).toEqual({
        ok: false,
        code: "too_large",
        error: "导出包过大",
      })
    }),
  )

  it("分块且无 content-length 的超大上传：流式计数超过硬上限立即 413，不读完整个请求体", () =>
    Effect.gen(function* () {
      const chunk = new Uint8Array(4 * 1024 * 1024)
      let pulls = 0
      const totalChunks = 15
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          if (pulls > totalChunks) {
            controller.close()
            return
          }
          controller.enqueue(chunk)
        },
      })
      const res = yield* 发(导入户, 校验路径, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: stream,
        duplex: "half",
      } as RequestInit)
      expect(res.status).toBe(413)
      expect(yield* 读回<Record<string, unknown>>(res)).toEqual({
        ok: false,
        code: "too_large",
        error: "导出包过大",
      })
      expect(pulls > 0).toBe(true)
      expect(pulls < totalChunks).toBe(true)
    }),
  )

  it("multipart 上传声明 content-length 超上限：未读取请求体即 413", () =>
    Effect.gen(function* () {
      let pulls = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1
            if (pulls > 1) {
              controller.close()
              return
            }
            controller.enqueue(new Uint8Array([1, 2, 3]))
          },
        },
        { highWaterMark: 0 },
      )
      const res = yield* 发(导入户, 校验路径, {
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=----testboundary",
          "content-length": String(IMPORT_UPLOAD_HARD_CAP_BYTES + 1),
        },
        body: stream,
        duplex: "half",
      } as RequestInit)
      expect(res.status).toBe(413)
      expect(yield* 读回<Record<string, unknown>>(res)).toEqual({
        ok: false,
        code: "too_large",
        error: "导出包过大",
      })
      expect(pulls).toBe(0)
    }),
  )

  it("分块且无 content-length 的超大 multipart 上传：流式计数超过硬上限立即 413", () =>
    Effect.gen(function* () {
      const chunk = new Uint8Array(4 * 1024 * 1024)
      let pulls = 0
      const totalChunks = 15
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          if (pulls > totalChunks) {
            controller.close()
            return
          }
          controller.enqueue(chunk)
        },
      })
      const res = yield* 发(导入户, 校验路径, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=----testboundary" },
        body: stream,
        duplex: "half",
      } as RequestInit)
      expect(res.status).toBe(413)
      expect(yield* 读回<Record<string, unknown>>(res)).toEqual({
        ok: false,
        code: "too_large",
        error: "导出包过大",
      })
      expect(pulls > 0).toBe(true)
      expect(pulls < totalChunks).toBe(true)
    }),
  )

  it("commit 参数/批次错误：非法 JSON 与缺 importId ⇒ 400 bad_request；未知批次 ⇒ 409 import_expired", () =>
    Effect.gen(function* () {
      const badJson = yield* 发(导入户, 提交路径, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not-json",
      })
      expect(badJson.status).toBe(400)
      const badJsonBody = yield* 读回<{ ok: boolean; code: string; error: string }>(badJson)
      expect(badJsonBody.ok).toBe(false)
      expect(badJsonBody.code).toBe("bad_request")
      expect(badJsonBody.error.length > 0).toBe(true)

      const missingId = yield* 发JSON(导入户, 提交路径, "POST", { confirm: true })
      expect(missingId.status).toBe(400)
      const missingBody = yield* 读回<{ ok: boolean; code: string; error: string }>(missingId)
      expect(missingBody.ok).toBe(false)
      expect(missingBody.code).toBe("bad_request")
      expect(missingBody.error.length > 0).toBe(true)

      const unknown = yield* 发JSON(导入户, 提交路径, "POST", {
        importId: "im_aaaaaaaaaaaa",
        confirm: true,
      })
      expect(unknown.status).toBe(409)
      const unknownBody = yield* 读回<{ ok: boolean; code: string; error: string }>(unknown)
      expect(unknownBody.ok).toBe(false)
      expect(unknownBody.code).toBe("import_expired")
      expect(unknownBody.error.length > 0).toBe(true)
    }),
  )
})
