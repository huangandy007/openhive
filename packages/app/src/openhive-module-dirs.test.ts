import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"

// openhive 模块目录的「家」。下游 feature（002–010）按这些路径 import，
// 目录被误删/改名属静默破坏，故固定为不变量。
// `auth` 是 003 T015 加的（登录页 / 强制改密遮罩 / 网关客户端），与上面四个同性质：
// 被 `app.tsx` 直接 import，删掉就是白屏。
// `project` 是 005 T005 加的（项目锚点行，`workspace-entry.tsx` 直接 import）。
// `ai-session` 是 006 T002 加的（skill 能力清单旁路清单 `capabilities.ts`；随后 T003–T008 在此落指令卡与右栏会话）。
// `ai-assets` 是 009 T005 加的（AI 资产左栏导航与筛选状态，`workspace-entry.tsx` 直接 import）。
// `governance` 是 010 T001 加的（治理后台全屏视图，`layout-new.tsx` 直接 import）。
// `personal-memory` 是 027 T009 加的（个人记忆左栏/中栏，`workspace-entry.tsx` 直接 import）。
// 测试名刻意不带数目——数目是「会随编辑而变的值」，加一个目录就得回头改名字。
const moduleDirs = ["rail", "center", "topbar", "workspace", "project", "auth", "ai-session", "ai-assets", "governance", "personal-memory"]

describe("openhive 模块目录骨架", () => {
  test("模块目录均已就位", () => {
    for (const dir of moduleDirs) {
      expect(existsSync(join(import.meta.dir, dir)), `${dir}/ 缺失`).toBe(true)
    }
  })
})
