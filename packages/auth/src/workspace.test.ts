import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SHARED_ROOT_ENV,
  WORKSPACE_ROOT_ENV,
  createWorkspace,
  personalMemoryDirectory,
  sharedRoot,
  workspaceRoot,
} from "./workspace"

const USER_ID = "0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f"

async function failureOf(action: Promise<unknown>): Promise<unknown> {
  try {
    await action
    return undefined
  } catch (cause) {
    return cause
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

describe("workspaceRoot", () => {
  test("从环境变量取沙箱根", () => {
    expect(workspaceRoot({ [WORKSPACE_ROOT_ENV]: "/srv/hive" })).toBe("/srv/hive")
  })

  test("未配置时落到 design-v2 规定的默认路径", () => {
    expect(workspaceRoot({})).toBe("/workspaces")
  })
})

/**
 * T018 · 共享 bare 仓库的根（Q2 裁定：`/shared/{projectId}.git`）。
 *
 * ⚠️ **这个根此前全仓零定义**（2026-10-06 `grep`：只有设计文档的散文里提过 `/shared`，
 * 没有任何常量、env 或默认值）。本条与 `workspaceRoot` **同款同形**，理由也同款：
 * 常量名与默认值只许有一处定义，两处各写一份会在改默认值时漏掉一边
 * （`disk-quota-drift.test.ts` 就是为「沙箱根被写了两份」而存在的）。
 */
describe("sharedRoot", () => {
  test("从环境变量取共享仓库根", () => {
    expect(sharedRoot({ [SHARED_ROOT_ENV]: "/srv/shared" })).toBe("/srv/shared")
  })

  test("未配置时落到 Q2 裁定的默认路径", () => {
    expect(sharedRoot({})).toBe("/shared")
  })

  /** 空串按「未配置」处理——与 `workspaceRoot` 同一个 `||` 语义，不是 `??`（空串不是合法根）。 */
  test("空串按未配置处理（与 workspaceRoot 同款）", () => {
    expect(sharedRoot({ [SHARED_ROOT_ENV]: "" })).toBe("/shared")
  })
})

/**
 * 【保留的定制 · 同步上游时不要丢】027 · 个人记忆目录单一出处（C-STORAGE-1 / data-model §1）。
 *
 * 根必须是 `{root}/{userId}/.openhive/personal-memory`，且 userId 校验走既有 `assertSafeUserId`
 * ——所有入口（工具、注入、HTTP、导入导出）只经这一个函数取目录，`../` 不能逃出沙箱。
 */
describe("personalMemoryDirectory", () => {
  test("拼出 {root}/{userId}/.openhive/personal-memory", () => {
    expect(personalMemoryDirectory("/workspaces", USER_ID)).toBe(
      join("/workspaces", USER_ID, ".openhive", "personal-memory"),
    )
  })

  test("userId 含路径穿越 / 分隔符 / 空串时拒绝", () => {
    for (const bad of ["../escape", "..\\escape", "a/b", "a\\b", "", ".", ".."]) {
      expect(() => personalMemoryDirectory("/workspaces", bad)).toThrow()
    }
  })
})

describe("createWorkspace", () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "openhive-ws-test-"))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  test("建出 {root}/{userId} 目录并返回该路径", async () => {
    const path = await createWorkspace(root, USER_ID)

    expect(path).toBe(join(root, USER_ID))
    expect(await isDirectory(path)).toBe(true)
  })

  test("父目录尚不存在时一并建出", async () => {
    const path = await createWorkspace(join(root, "a", "b"), USER_ID)

    expect(await isDirectory(path)).toBe(true)
  })

  test("目录已存在时不报错（重复录入/重试不炸）", async () => {
    await mkdir(join(root, USER_ID), { recursive: true })

    expect(await isDirectory(await createWorkspace(root, USER_ID))).toBe(true)
  })

  test("userId 含路径分隔符时拒绝——它是用户隔离边界，不能被穿越", async () => {
    // design-v2 §5.3：`{userId}` 就是隔离边界，越权必须在这里挡住。
    expect(await failureOf(createWorkspace(root, "../escape"))).toBeInstanceOf(Error)
    expect(await failureOf(createWorkspace(root, "a/b"))).toBeInstanceOf(Error)
    expect(await failureOf(createWorkspace(root, ""))).toBeInstanceOf(Error)
  })

  /**
   * T007 出参之一：「`/workspaces/{userId}/` 以 `0700` 建出」（`isolation-scheme.md` §4）。
   *
   * ⚠️ **本机（win32）跑不到**：`mkdir` 的 `mode` 在 Windows 上被**完全忽略**，
   * 实测 `mkdir({mode:0o700})` / 不传 mode / 建后 `chmod(0o700)` 三者都得到 `666`。
   * 所以这里**显式 skip**，而不是写一条在 Windows 上永远绿的假断言。
   *
   * ⚠️ **本包的测试是进 CI 的**（2026-10-05 更正，R2：原文写「根本没进 CI」，**与事实相反**）。
   * `turbo.json` 第 20 行就是 `@opencode-ai/auth#test`（2026-09-30 由 `c013619ddc` 加入，
   * 早于本 feature 的 merge-base），CI 跑的是 `GITHUB_ACTIONS=false bun turbo test`
   * （`.github/workflows/test.yml`），实测 `bun turbo run test --dry-run` 里该任务在图上。
   * ⇒ 这条在 **Linux 矩阵上真跑**，只在 win32（本机 ＋ CI 的 windows 那路）被 skip。
   * 按 `LEARNINGS #002-02`，**本机**没跑到就仍是**缺口不是覆盖**——但理由不是「CI 到不了」，
   * 是「本机环境验不了 mode」。留在文件里的理由：契约写下来，Linux 上立刻生效。
   *
   * 📌 「0700 挡的是谁」：按 §5 裁定**乙**，单进程下它**不挡**容器内的用户 A vs 用户 B
   * （一个进程 = 一个 OS 主体），挡的是**容器外**（同主机其他容器 / 系统用户）。
   * 用户间隔离由每用户独立 db + 应用层锚定承担，**不得**拿这条当「已隔离」的证据。
   */
  test.skipIf(process.platform === "win32")("以 0700 建出（T007）", async () => {
    const path = await createWorkspace(root, USER_ID)

    expect((await stat(path)).mode & 0o777).toBe(0o700)
  })
})
