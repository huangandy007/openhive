import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { Effect, Layer, Context, Schema } from "effect"
import { NamedError } from "@opencode-ai/core/util/error"
import type { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { Global } from "@opencode-ai/core/global"
import { SkillPlugin } from "@opencode-ai/core/plugin/skill"
import { Permission } from "@/permission"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Config } from "@/config/config"
import { FrontmatterError } from "@opencode-ai/core/v1/config/error"
import { ConfigMarkdown } from "@/config/markdown"
import { RESERVED_SKILL_NAMES } from "@opencode-ai/core/skill/reserved"
import { systemSkillsRoot } from "@/personal-memory/constants"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Glob } from "@opencode-ai/core/util/glob"
import { Discovery } from "./discovery"
import { isRecord } from "@/util/record"
import { escapeHtml } from "@/util/html"

const CLAUDE_EXTERNAL_DIR = ".claude"
const AGENTS_EXTERNAL_DIR = ".agents"
const EXTERNAL_SKILL_PATTERN = "skills/**/SKILL.md"
const OPENCODE_SKILL_PATTERN = "{skill,skills}/**/SKILL.md"
const SKILL_PATTERN = "**/SKILL.md"

/**
 * 同名 skill 的**优先级档位**（大者赢）。`loadSkills` 是并发解析的，原先的同名处理是
 * 「后到覆盖」⇒ **谁最后解析完谁赢**，同一份目录多扫几次结果会变。
 *
 * 现场（2026-10-28 真栈）：项目 `.opencode/skill/<assetId>` 链到发布目录，而同一个 skill
 * 又经 `~/.claude/skills` / 配置 `skills.paths` 以同名进入扫描 ⇒ 赢家落回项目外，上层
 * `属于项目()` 把它整条滤掉 ⇒ 能力面板打出「已启用，但 AI 没加载到——快捷方式可能丢了」，
 * 在一次假故障上劝用户停用。
 *
 * 规则：**越贴近项目的副本越优先**；同档再按路径字典序（`更强` 里），所以最终赢家是
 * `(tier, path)` 上的全序，与到达顺序无关。内置技能档位最低 ⇒ 磁盘上任何同名技能都能盖掉它。
 */
export const TIER = {
  builtIn: 0,
  /** `~/.claude/skills`、`.agents/skills`（含向上找到的）：别人家的兼容目录。 */
  external: 1,
  /** 配置显式列的 `skills.paths` / `skills.urls`：是配置，但不一定是本项目。 */
  configured: 2,
  /** `.opencode/{skill,skills}` 但不在本项目目录内（如全局配置目录）。 */
  opencode: 3,
  /** 本项目目录里的 `.opencode/{skill,skills}`：项目自己的技能，最优先。 */
  project: 4,
  /** 【保留的定制 · 同步上游时不要丢】027 · 系统内置 skill 目录（`OPENHIVE_SYSTEM_SKILLS_ROOT`）：最高档，保留名不可被遮蔽。 */
  system: 5,
} as const

const 更强 = (a: { tier: number; path: string }, b: { tier: number; path: string }) =>
  a.tier !== b.tier ? a.tier > b.tier : a.path < b.path

// Built-in skill that ships with opencode. The model's intuition for what an
// opencode.json should look like is often wrong, and opencode hard-fails on
// invalid config, so users hit cryptic startup errors. Loading this skill
// when the model is asked to touch opencode's own config files gives it the
// actual schemas instead of guesses.
const CUSTOMIZE_OPENCODE_SKILL_NAME = "customize-opencode"
const CUSTOMIZE_OPENCODE_SKILL_DESCRIPTION =
  "Use ONLY when the user is editing or creating opencode's own configuration: opencode.json, opencode.jsonc, files under .opencode/, or files under ~/.config/opencode/. Also use when creating or fixing opencode agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring opencode itself."
const CUSTOMIZE_OPENCODE_SKILL_BODY = SkillPlugin.CustomizeOpencodeContent

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  location: Schema.String,
  content: Schema.String,
})
export type Info = Schema.Schema.Type<typeof Info>

const Issue = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.String,
    path: Schema.Array(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

function isSkillFrontmatter(data: unknown): data is { name: string; description?: string } {
  return (
    isRecord(data) &&
    typeof data.name === "string" &&
    (data.description === undefined || typeof data.description === "string")
  )
}

export class InvalidError extends Schema.TaggedErrorClass<InvalidError>()("SkillInvalidError", {
  path: Schema.String,
  message: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Issue)),
}) {}

export class NameMismatchError extends Schema.TaggedErrorClass<NameMismatchError>()("SkillNameMismatchError", {
  path: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Skill.NotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Skill "${this.name}" not found. Available skills: ${this.available.join(", ") || "none"}`
  }
}

type State = {
  skills: Record<string, Info>
  dirs: Set<string>
  /** 同名去重的当前赢家来源（见 `TIER` / `更强`）：`name → { tier, path }`。 */
  胜出: Record<string, { tier: number; path: string }>
}

type DiscoveryState = {
  /** `[SKILL.md 绝对路径, 档位]` —— 档位跟着 match 走，`add()` 阶段还认得出它从哪个根来。 */
  matches: [string, number][]
  dirs: string[]
}

type ScanState = {
  matches: Map<string, number>
  dirs: Set<string>
}

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly require: (name: string) => Effect.Effect<Info, NotFoundError>
  readonly all: () => Effect.Effect<Info[]>
  readonly dirs: () => Effect.Effect<string[]>
  readonly available: (agent?: Agent.Info) => Effect.Effect<Info[]>
  /**
   * 丢掉本目录的技能快照，让下一次读取重新扫盘（2026-11-01，openhive 定制）。
   *
   * 存在的理由：技能目录可能在实例启动**之后**才出现（用户/AI 往项目里放了一份技能），
   * 而清单是按目录缓存一次的 ⇒ 不重扫就永远看不见，只能重启进程。调用方要自己判断
   * 「目录真的变了没有」，本方法不做节流（见 `server/openhive/project-assets.ts` 的签名比对）。
   */
  readonly reload: () => Effect.Effect<void>
}

const add = Effect.fnUntraced(function* (
  state: State,
  match: string,
  tier: number,
  events: EventV2Bridge.Service["Service"],
) {
  const md = yield* Effect.tryPromise({
    try: () => ConfigMarkdown.parse(match),
    catch: (err) => err,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (err) {
        const message = FrontmatterError.isInstance(err) ? err.data.message : `Failed to parse skill ${match}`
        const { Session } = yield* Effect.promise(() => import("@/session/session"))
        yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        yield* Effect.logError("failed to load skill", { skill: match, error: err })
        return undefined
      }),
    ),
  )

  if (!md) return

  if (!isSkillFrontmatter(md.data)) return

  // 【保留的定制 · 同步上游时不要丢】027 · 保留名防遮蔽（C-SKILL-1 / FR-010）：
  // 系统保留名（`RESERVED_SKILL_NAMES`）只接受 `TIER.system` 来源；低档同名来源直接丢弃
  // 并告警，不论扫描/解析先后，系统内置版本都不会被遮蔽。
  if (tier !== TIER.system && RESERVED_SKILL_NAMES.includes(md.data.name)) {
    yield* Effect.logWarning("reserved skill name shadowing blocked", {
      name: md.data.name,
      source: match,
      tier,
    })
    return
  }

  state.dirs.add(path.dirname(match))

  // 同名去重：按 `(档位, 路径)` 全序判定，**与解析完成顺序无关**（见 `TIER`）。
  const 候选 = { tier, path: match }
  const 现有 = state.胜出[md.data.name]
  if (现有 !== undefined) {
    const 候选赢 = 更强(候选, 现有)
    yield* Effect.logWarning("duplicate skill name", {
      name: md.data.name,
      existing: state.skills[md.data.name].location,
      duplicate: match,
      winner: 候选赢 ? match : state.skills[md.data.name].location,
    })
    if (!候选赢) return
  }

  state.skills[md.data.name] = {
    name: md.data.name,
    description: md.data.description,
    location: match,
    content: md.content,
  }
  state.胜出[md.data.name] = 候选
})

const scan = Effect.fnUntraced(function* (
  state: ScanState,
  root: string,
  pattern: string,
  tier: number,
  opts?: { dot?: boolean; scope?: string },
) {
  const matches = yield* Effect.tryPromise({
    try: () =>
      Glob.scan(pattern, {
        cwd: root,
        absolute: true,
        include: "file",
        symlink: true,
        dot: opts?.dot,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      if (!opts?.scope) return Effect.die(error)
      return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error: error }).pipe(
        Effect.as([] as string[]),
      )
    }),
  )

  for (const match of matches) {
    // 同一个文件被两个根扫到（如项目目录既是 `.opencode` 又在 `skills.paths` 里）时取高档位。
    state.matches.set(match, Math.max(state.matches.get(match) ?? tier, tier))
    state.dirs.add(path.dirname(match))
  }
})

const discoverSkills = Effect.fnUntraced(function* (
  config: Config.Interface,
  discovery: Discovery.Interface,
  fsys: FSUtil.Interface,
  global: Global.Interface,
  disableExternalSkills: boolean,
  disableClaudeCodeSkills: boolean,
  directory: string,
  worktree: string,
) {
  const state: ScanState = { matches: new Map(), dirs: new Set() }

  // 【保留的定制 · 同步上游时不要丢】027 · 系统内置 skill 目录（C-SKILL-1 / FR-010）：
  // 默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`，与 `/assets/global/skills` 平行；
  // 目录缺失时 fail-safe（不阻断其它技能发现），以最高档 `TIER.system` 入表。
  const 系统技能目录 = systemSkillsRoot(process.env)
  if (yield* fsys.isDir(系统技能目录)) {
    yield* scan(state, 系统技能目录, SKILL_PATTERN, TIER.system, { scope: "system" })
  }

  const externalDirs: string[] = []
  if (!disableExternalSkills) {
    if (!disableClaudeCodeSkills) externalDirs.push(CLAUDE_EXTERNAL_DIR)
    externalDirs.push(AGENTS_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(global.home, dir)
      if (!(yield* fsys.isDir(root))) continue
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, TIER.external, { dot: true, scope: "global" })
    }

    const upDirs = yield* fsys
      .up({ targets: externalDirs, start: directory, stop: worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

    for (const root of upDirs) {
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, TIER.external, { dot: true, scope: "project" })
    }
  }

  // 本项目目录里的 `.opencode` 比全局配置目录更贴近用户 ⇒ 高一档（`TIER.project` / `TIER.opencode`）。
  const rank = (dir: string) => (dir === directory || dir.startsWith(directory + path.sep) ? TIER.project : TIER.opencode)
  // 【保留的定制 · 同步上游时不要丢】`<项目>/.opencode` 可能在实例启动**之后**才出现
  // （用户/AI 新建技能目录）。`Config.directories()` 是按实例缓存的清单，不会自己更新 ⇒
  // 不按**扫描时刻**的事实补这一下，`Skill.reload()` 重扫时仍然只看旧清单，
  // 全新项目里的第一份技能永远看不见。
  const configDirs = yield* config.directories()
  const 项目配置目录 = path.join(directory, ".opencode")
  const 扫描根 =
    configDirs.includes(项目配置目录) || !(yield* fsys.isDir(项目配置目录))
      ? configDirs
      : [...configDirs, 项目配置目录]
  for (const dir of 扫描根) {
    yield* scan(state, dir, OPENCODE_SKILL_PATTERN, rank(dir))
  }

  const cfg = yield* config.get()
  for (const item of cfg.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(directory, expanded)
    if (!(yield* fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }

    yield* scan(state, dir, SKILL_PATTERN, TIER.configured)
  }

  for (const url of cfg.skills?.urls ?? []) {
    const pulledDirs = yield* discovery.pull(url)
    for (const dir of pulledDirs) {
      yield* scan(state, dir, SKILL_PATTERN, TIER.configured)
    }
  }

  return {
    matches: Array.from(state.matches),
    dirs: Array.from(state.dirs),
  }
})

const loadSkills = Effect.fnUntraced(function* (
  state: State,
  discovered: DiscoveryState,
  events: EventV2Bridge.Service["Service"],
) {
  yield* Effect.forEach(discovered.matches, ([match, tier]) => add(state, match, tier, events), {
    concurrency: "unbounded",
    discard: true,
  })

  yield* Effect.logInfo("init", { count: Object.keys(state.skills).length })
})

export class Service extends Context.Service<Service, Interface>()("@opencode/Skill") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* Discovery.Service
    const config = yield* Config.Service
    const events = yield* EventV2Bridge.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const discovered = yield* InstanceState.make(
      Effect.fn("Skill.discovery")(function* (ctx) {
        return yield* discoverSkills(
          config,
          discovery,
          fsys,
          global,
          flags.disableExternalSkills,
          flags.disableClaudeCodeSkills,
          ctx.directory,
          ctx.worktree,
        )
      }),
    )
    const state = yield* InstanceState.make(
      Effect.fn("Skill.state")(function* () {
        const s: State = { skills: {}, dirs: new Set(), 胜出: {} }
        // Register the built-in skill BEFORE disk discovery so a user-disk
        // skill with the same name can override it: 内置档位最低（`TIER.builtIn`）。
        s.skills[CUSTOMIZE_OPENCODE_SKILL_NAME] = {
          name: CUSTOMIZE_OPENCODE_SKILL_NAME,
          description: CUSTOMIZE_OPENCODE_SKILL_DESCRIPTION,
          location: "<built-in>",
          content: CUSTOMIZE_OPENCODE_SKILL_BODY,
        }
        s.胜出[CUSTOMIZE_OPENCODE_SKILL_NAME] = { tier: TIER.builtIn, path: "<built-in>" }
        yield* loadSkills(s, yield* InstanceState.get(discovered), events)
        return s
      }),
    )

    const get = Effect.fn("Skill.get")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      return s.skills[name]
    })

    const require = Effect.fn("Skill.require")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      const info = s.skills[name]
      if (info) return info
      return yield* new NotFoundError({ name, available: Object.keys(s.skills).toSorted() })
    })

    const all = Effect.fn("Skill.all")(function* () {
      const s = yield* InstanceState.get(state)
      return Object.values(s.skills)
    })

    const dirs = Effect.fn("Skill.dirs")(function* () {
      return (yield* InstanceState.get(discovered)).dirs
    })

    const available = Effect.fn("Skill.available")(function* (agent?: Agent.Info) {
      const s = yield* InstanceState.get(state)
      const list = Object.values(s.skills).toSorted((a, b) => a.name.localeCompare(b.name))
      if (!agent) return list
      return list.filter((skill) => Permission.evaluate("skill", skill.name, agent.permission).action !== "deny")
    })

    /**
     * 【保留的定制 · 同步上游时不要丢】技能目录变了之后重扫（2026-11-01）。
     *
     * ⚠️ **两个缓存都要清**：`state` 重建时会再 `InstanceState.get(discovered)` 读一次扫描结果，
     * 只清 `state` 拿到的是旧快照 ⇒ 新技能照样看不见（假刷新）。
     */
    const reload = Effect.fn("Skill.reload")(function* () {
      yield* InstanceState.invalidate(discovered)
      yield* InstanceState.invalidate(state)
    })

    return Service.of({ get, require, all, dirs, available, reload })
  }),
)

export function fmt(list: Info[], opts: { verbose: boolean }) {
  const described = list.filter((skill) => skill.description !== undefined)
  if (described.length === 0) return "No skills are currently available."
  if (opts.verbose) {
    return [
      "<available_skills>",
      ...described
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((skill) => [
          "  <skill>",
          `    <name>${skill.name}</name>`,
          `    <description>${skill.description}</description>`,
          `    <location>${escapeHtml(skill.location)}</location>`,
          "  </skill>",
        ]),
      "</available_skills>",
    ].join("\n")
  }

  return [
    "## Available Skills",
    ...described
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((skill) => `- **${skill.name}**: ${skill.description}`),
  ].join("\n")
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Discovery.node, Config.node, EventV2Bridge.node, FSUtil.node, Global.node, RuntimeFlags.node],
})

export * as Skill from "."
