import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { projectIdOfDirectory, resolveIdentity } from "../../src/personal-memory/identity"

const ROOT = "/workspaces"
const USER_ID = "0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f"
const PROJECT_ID = "6b0d3f4e-2c5a-4d7b-9e8f-3a1c5d7e9f20"
const USER = { id: USER_ID }

describe("身份解析：userId 来自 User.Service，projectId 来自实例目录", () => {
  test("目录恰好在沙箱根下两层且路径段安全 ⇒ 解析出 userId 与 projectId", () => {
    expect(
      resolveIdentity({
        user: USER,
        directory: join(ROOT, USER_ID, PROJECT_ID),
        root: ROOT,
      }),
    ).toEqual({ userId: USER_ID, projectId: PROJECT_ID })
  })

  test("目录末尾斜杠不影响解析", () => {
    expect(
      resolveIdentity({
        user: USER,
        directory: join(ROOT, USER_ID, PROJECT_ID) + "/",
        root: ROOT,
      }),
    ).toEqual({ userId: USER_ID, projectId: PROJECT_ID })
  })

  test("没有 User.Service 身份 ⇒ null（不编造用户）", () => {
    const directory = join(ROOT, USER_ID, PROJECT_ID)
    expect(resolveIdentity({ user: undefined, directory, root: ROOT })).toBeNull()
    expect(resolveIdentity({ user: null, directory, root: ROOT })).toBeNull()
    expect(resolveIdentity({ user: { id: "" }, directory, root: ROOT })).toBeNull()
    expect(resolveIdentity({ user: { id: "../bob" }, directory, root: ROOT })).toBeNull()
  })

  test("无实例目录 / 只有沙箱根 / 只有用户一层 ⇒ 无项目（仍保留 userId）", () => {
    expect(resolveIdentity({ user: USER, directory: undefined, root: ROOT })).toEqual({
      userId: USER_ID,
      projectId: null,
    })
    expect(resolveIdentity({ user: USER, directory: null, root: ROOT })).toEqual({
      userId: USER_ID,
      projectId: null,
    })
    expect(resolveIdentity({ user: USER, directory: ROOT, root: ROOT })).toEqual({
      userId: USER_ID,
      projectId: null,
    })
    expect(resolveIdentity({ user: USER, directory: join(ROOT, USER_ID), root: ROOT })).toEqual({
      userId: USER_ID,
      projectId: null,
    })
  })

  test("目录在沙箱根下三层（过深）⇒ 无项目", () => {
    expect(
      resolveIdentity({
        user: USER,
        directory: join(ROOT, USER_ID, PROJECT_ID, "sub"),
        root: ROOT,
      }),
    ).toEqual({ userId: USER_ID, projectId: null })
  })

  test("目录越出沙箱根（父目录 / 同前缀兄弟目录 / 穿越）⇒ 无项目", () => {
    for (const directory of [
      `${ROOT}-evil/${USER_ID}/${PROJECT_ID}`,
      join(ROOT, "..", "escape", USER_ID, PROJECT_ID),
      join(ROOT, USER_ID, "..", "other-user", PROJECT_ID),
    ]) {
      expect(resolveIdentity({ user: USER, directory, root: ROOT })).toEqual({
        userId: USER_ID,
        projectId: null,
      })
    }
  })

  test("目录首段不是当前用户（跨用户目录）⇒ 无项目", () => {
    expect(
      resolveIdentity({
        user: USER,
        directory: join(ROOT, "another-user", PROJECT_ID),
        root: ROOT,
      }),
    ).toEqual({ userId: USER_ID, projectId: null })
  })

  test("projectId 路径段非法（含冒号 / 控制字符）⇒ 无项目", () => {
    for (const bad of ["bad:id", "bad\u0000id", "line\nbreak"]) {
      expect(
        resolveIdentity({
          user: USER,
          directory: join(ROOT, USER_ID, bad),
          root: ROOT,
        }),
      ).toEqual({ userId: USER_ID, projectId: null })
    }
  })

  test("未显式给 root 时从 OPENHIVE_WORKSPACE_ROOT 读取沙箱根", () => {
    expect(
      resolveIdentity({
        user: USER,
        directory: join("/srv/hive", USER_ID, PROJECT_ID),
        env: { OPENHIVE_WORKSPACE_ROOT: "/srv/hive" },
      }),
    ).toEqual({ userId: USER_ID, projectId: PROJECT_ID })
  })

  test("projectIdOfDirectory 是纯函数，可单独校验目录", () => {
    expect(projectIdOfDirectory(join(ROOT, USER_ID, PROJECT_ID), ROOT, USER_ID)).toBe(PROJECT_ID)
    expect(projectIdOfDirectory(join(ROOT, USER_ID), ROOT, USER_ID)).toBeNull()
    expect(projectIdOfDirectory(join(ROOT, USER_ID, "bad:id"), ROOT, USER_ID)).toBeNull()
  })
})
