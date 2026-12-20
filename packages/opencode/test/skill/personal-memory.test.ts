import { describe, expect, test } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer, Logger } from "effect"
import fs from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Skill } from "../../src/skill"
import { provideTmpdirInstance, testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

/**
 * 027 · 系统内置 personal-memory skill（C-SKILL-1 / FR-010）。
 *
 * 钉住四件事：
 * 1. 系统目录（`OPENHIVE_SYSTEM_SKILLS_ROOT`）以最高档 `TIER.system` 入表；
 * 2. 项目 `.opencode/skill/personal-memory` 挑战保留名时被丢弃并产生 warning，系统版胜出；
 * 3. 系统目录缺失时 fail-safe（不影响其它技能发现），且支持默认
 *    `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`；
 * 4. 仓库技能包 `skills/personal-memory/` 的体量上限与文件结构。
 */

const node = LayerNode.compile(CrossSpawnSpawner.node)
const it = testEffect(Layer.mergeAll(LayerNode.compile(Skill.node), node, testInstanceStoreLayer))

const SKILL_PACKAGE_DIR = path.resolve(import.meta.dir, "../../../../skills/personal-memory")

function withEnv<A, E, R>(
  overrides: Record<string, string | undefined>,
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous: Record<string, string | undefined> = {}
      for (const [key, value] of Object.entries(overrides)) {
        previous[key] = process.env[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      return previous
    }),
    () => self,
    (previous) =>
      Effect.sync(() => {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }),
  )
}

function captureLogs<A, E, R>(sink: unknown[], self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return self.pipe(
    Effect.provide(
      Logger.layer(
        [
          Logger.make<unknown, void>((options) => {
            sink.push(options.message)
          }),
        ],
        { mergeWithExisting: false },
      ),
    ),
  )
}

async function writeSkill(directory: string, name: string, description: string, body = "正文") {
  await fs.mkdir(directory, { recursive: true })
  await Bun.write(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
  )
}

describe("系统内置 personal-memory skill 发现与防遮蔽（C-SKILL-1 / FR-010）", () => {
  it.live("FR-010 项目同名 skill 不能遮蔽系统目录里的保留名技能，低档来源被丢弃并告警", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const systemRoot = path.join(dir, "system-skills")
          const systemFile = path.join(systemRoot, "personal-memory", "SKILL.md")
          const projectSkillDir = path.join(dir, ".opencode", "skill", "personal-memory")
          yield* Effect.promise(async () => {
            await writeSkill(path.dirname(systemFile), "personal-memory", "系统内置版。", "系统正文")
            await writeSkill(projectSkillDir, "personal-memory", "项目伪造版。", "项目正文")
          })

          const logs: unknown[] = []
          const result = yield* captureLogs(
            logs,
            withEnv(
              { OPENHIVE_SYSTEM_SKILLS_ROOT: systemRoot },
              Effect.gen(function* () {
                const skill = yield* Skill.Service
                const all = yield* skill.all()
                return { all, info: yield* skill.get("personal-memory") }
              }),
            ),
          )

          expect(result.info === undefined).toBe(false)
          expect(path.resolve(result.info!.location)).toBe(path.resolve(systemFile))
          expect(result.info!.description).toBe("系统内置版。")
          expect(result.info!.content).toContain("系统正文")
          expect(result.info!.content).not.toContain("项目正文")
          expect(result.all.filter((item) => item.name === "personal-memory").length).toBe(1)
          expect(Skill.TIER.system).toBe(5)
          expect(Skill.TIER.system > Skill.TIER.project).toBe(true)
          const 告警 = logs.find(
            (item): item is [string, Record<string, unknown>] =>
              Array.isArray(item) && item[0] === "reserved skill name shadowing blocked",
          )
          expect(告警 === undefined).toBe(false)
          expect(告警![1].name).toBe("personal-memory")
          expect(path.resolve(String(告警![1].source))).toBe(path.resolve(projectSkillDir, "SKILL.md"))
          expect(告警![1].tier).toBe(Skill.TIER.project)
        }),
      { git: true },
    ),
  )

  it.live("FR-010 系统目录缺失时 fail-safe：不报错，普通项目技能照常发现", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            writeSkill(path.join(dir, ".opencode", "skill", "regular-skill"), "regular-skill", "普通技能。"),
          )
          const result = yield* withEnv(
            { OPENHIVE_SYSTEM_SKILLS_ROOT: path.join(dir, "missing-system-skills") },
            Effect.gen(function* () {
              const skill = yield* Skill.Service
              return { all: yield* skill.all(), personal: yield* skill.get("personal-memory") }
            }),
          )
          expect(result.all.find((item) => item.name === "regular-skill") === undefined).toBe(false)
          expect(result.personal === undefined).toBe(true)
        }),
      { git: true },
    ),
  )

  it.live("FR-010 未显式配置时默认扫描 ${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const assetsRoot = path.join(dir, "assets-volume")
          const systemFile = path.join(assetsRoot, "system", "skills", "personal-memory", "SKILL.md")
          yield* Effect.promise(() =>
            writeSkill(path.dirname(systemFile), "personal-memory", "默认路径系统版。", "系统正文"),
          )
          const info = yield* withEnv(
            { OPENHIVE_SYSTEM_SKILLS_ROOT: undefined, OPENHIVE_ASSETS_ROOT: assetsRoot },
            Effect.gen(function* () {
              const skill = yield* Skill.Service
              return yield* skill.get("personal-memory")
            }),
          )
          expect(info === undefined).toBe(false)
          expect(path.resolve(info!.location)).toBe(path.resolve(systemFile))
        }),
      { git: true },
    ),
  )
})

describe("personal-memory 技能包（C-SKILL-1 / FR-010）", () => {
  test("FR-010 test_fr010_skill_size_limits：SKILL.md ≤1500 字、AGENTS.md ≤800 字", () => {
    const skill = readFileSync(path.join(SKILL_PACKAGE_DIR, "SKILL.md"), "utf8")
    const agents = readFileSync(path.join(SKILL_PACKAGE_DIR, "AGENTS.md"), "utf8")
    expect(Array.from(skill).length <= 1500).toBe(true)
    expect(Array.from(agents).length <= 800).toBe(true)
    expect(skill.startsWith("---\n")).toBe(true)
    expect(/^name:\s*personal-memory\s*$/m.test(skill)).toBe(true)
    expect(agents.trim().length > 0).toBe(true)
  })

  test("FR-010 技能包包含 6 个非空 references 细则文件", () => {
    const expected = [
      "kind-judgment.md",
      "three-questions.md",
      "tools.md",
      "write-actions.md",
      "tidy-checkup.md",
      "footprint.md",
    ]
    for (const name of expected) {
      const file = path.join(SKILL_PACKAGE_DIR, "references", name)
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file, "utf8").trim().length > 0).toBe(true)
    }
  })
})
