import { LayerNode } from "@opencode-ai/core/effect/layer-node"
// 【保留的定制 · 同步上游时不要丢】027 个人记忆：Option 用于可选读取 User.Service。
import { Cause, Context, Effect, Exit, Layer, Option } from "effect"

import { InstanceState } from "@/effect/instance-state"

import PROMPT_ANTHROPIC from "./prompt/anthropic.txt"
import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_BEAST from "./prompt/beast.txt"
import PROMPT_GEMINI from "./prompt/gemini.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import PROMPT_ASTRA from "./prompt/gpt-astra.txt"
import PROMPT_KIMI from "./prompt/kimi.txt"
import PROMPT_META from "./prompt/meta.txt"

import PROMPT_CODEX from "./prompt/codex.txt"
import PROMPT_TRINITY from "./prompt/trinity.txt"
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Reference } from "@opencode-ai/core/reference"
import { MCP } from "@/mcp"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
// 【保留的定制 · 同步上游时不要丢】027 个人记忆常驻注入 contributor 依赖。
import { User } from "@opencode-ai/core/user"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { archiveStatesOf } from "@opencode-ai/auth/project-member"
import { InstanceRef } from "@/effect/instance-ref"
import type { InjectionCache } from "@/personal-memory/inject-cache"
import { getPersonalMemoryInjection } from "@/personal-memory/inject-cache"
import type { PersonalMemoryConfig, ScenarioTag } from "@/personal-memory/constants"
import { resolveIdentity } from "@/personal-memory/identity"
import { scenarioPg, scenarioTagsOf } from "@/personal-memory/scenario"
import { errorCodeOf, type LogFn, type StorageDeps } from "@/personal-memory/storage"

export function provider(model: Provider.Model) {
  if (model.api.id.includes("muse")) {
    const name = model.api.id.includes("muse-glimmer") ? "Muse Glimmer" : "Muse Spark"
    return [PROMPT_META.replaceAll("{{MODEL_NAME}}", name)]
  }
  if (model.api.id.includes("gpt-4") || model.api.id.includes("o1") || model.api.id.includes("o3"))
    return [PROMPT_BEAST]
  if (model.api.id.includes("gpt")) {
    if (model.api.id.includes("gpt-6")) return [PROMPT_ASTRA]
    if (model.api.id.includes("codex")) {
      return [PROMPT_CODEX]
    }
    return [PROMPT_GPT]
  }
  if (model.api.id.includes("gemini-")) return [PROMPT_GEMINI]
  if (model.api.id.includes("claude")) return [PROMPT_ANTHROPIC]
  if (model.api.id.toLowerCase().includes("trinity")) return [PROMPT_TRINITY]
  if (
    model.api.id.toLowerCase().includes("kimi") ||
    ["kimi-for-coding", "moonshotai", "moonshotai-cn"].includes(model.providerID)
  )
    return [PROMPT_KIMI]
  return [PROMPT_DEFAULT]
}

// 【保留的定制 · 同步上游时不要丢】027 个人记忆常驻注入 contributor 的显式入参（测试可注入）。
export interface PersonalMemorySystemOptions {
  readonly sessionID: string
  /** 显式当前用户；省略时从 `User.Service` 取；`null` 表示匿名。 */
  readonly user?: { readonly id: string } | null
  /** 显式实例目录；省略时取 `InstanceRef`。 */
  readonly directory?: string | null
  /** 沙箱根；省略时按 `env` 的 `OPENHIVE_WORKSPACE_ROOT`（默认 `/workspaces`）。 */
  readonly root?: string
  readonly env?: Record<string, string | undefined>
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly log?: LogFn
  readonly now?: () => Date
  readonly cache?: InjectionCache
  /** 临时 system 追加行（触发提示），追加在规则段落之后，不计 1500 字预算。 */
  readonly hintLines?: readonly string[]
  readonly projectArchived?: boolean
  readonly scenarioTags?: readonly ScenarioTag[]
  /** 测试/调用方可注入归档状态读取（缺省从 PG 读）；reject 时按未归档处理（fail-open）。 */
  readonly readProjectArchived?: (projectId: string) => Promise<boolean>
  /** 测试/调用方可注入场景标签读取（缺省从 PG 读）；reject 时按空集处理（fail-open）。 */
  readonly readScenarioTags?: (projectId: string) => Promise<readonly ScenarioTag[]>
}

// 【保留的定制 · 同步上游时不要丢】027 个人记忆：归档态/场景标签读取失败时的默认固定字段日志。
const ARCHIVE_STATE_READ_FAILED_MESSAGE = "[personal-memory] 项目归档状态读取失败，按未归档处理"
const SCENARIO_TAGS_READ_FAILED_MESSAGE = "[personal-memory] 场景标签读取失败，按空集处理"
const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

export interface Interface {
  readonly environment: (model: Provider.Model) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info, permission?: PermissionV1.Ruleset) => Effect.Effect<string | undefined>
  readonly mcp: (agent: Agent.Info, permission?: PermissionV1.Ruleset) => Effect.Effect<string | undefined>
  // 【保留的定制 · 同步上游时不要丢】027 个人记忆常驻注入 contributor。
  readonly personalMemory: (input: PersonalMemorySystemOptions) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SystemPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service
    const locations = yield* LocationServiceMap.Service

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model) {
        const ctx = yield* InstanceState.context
        const references = yield* Effect.gen(function* () {
          return (yield* (yield* Reference.Service).list()).filter((reference) => reference.description !== undefined)
        }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))))
        return [
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${ctx.directory}`,
            `  Workspace root folder: ${ctx.worktree}`,
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            `  Today's date: ${new Date().toDateString()}`,
            `</env>`,
          ].join("\n"),
          references.length === 0
            ? undefined
            : [
                "Project references provide additional directories that can be accessed when relevant.",
                "<available_references>",
                ...references
                  .toSorted((a, b) => a.name.localeCompare(b.name))
                  .flatMap((reference) => [
                    "  <reference>",
                    `    <name>${reference.name}</name>`,
                    `    <path>${reference.path}</path>`,
                    ...(reference.description === undefined
                      ? []
                      : [`    <description>${reference.description}</description>`]),
                    "  </reference>",
                  ]),
                "</available_references>",
              ].join("\n"),
        ].filter((part): part is string => part !== undefined)
      }),

      // 【保留的定制 · 同步上游时不要丢】—— openhive 权限控制（004 T005）。
      // 上游这里只读 `agent.permission`，于是 capability 把 `skill` 工具从 tools 里拿掉之后，
      // **系统提示词照样把全部技能列出来**，还写着「用 skill 工具加载技能」——提示词与工具清单
      // 互相打架（模型会去调一个不存在的工具）。
      // 改为与工具过滤**逐字同款**：同一个 `Permission.disabled`、同一个合并顺序
      // （`merge(agent.permission, permission ?? [])`，capability 在后 ⇒ 后者胜）——
      // 与 `resolveTools`（`session/llm/request.ts`）和本文件下面的 `mcp()` 完全同形。
      // ⚠️ 上游改了 `skills` / `disabled` 的判据，这三处要一起改（否则就是假的镜像，
      // `LEARNINGS #003-05`）。不变式：**目录可见 ⟺ skill 工具可见**，
      // 由 `test/session/openhive-tool-visibility.test.ts` 的矩阵断言钉住。
      //
      // 【保留的定制 · 2026-10-30】再收一层：**目录里只列调得动的名字**。
      // 上面那道门只回答「工具整体被关了吗」。capability 的形状是「整体 deny ＋ 逐条 allow」，
      // 于是「工具在、但只有一部分名字被允许」是**生产上的常态**（同部门可见 A、看不见 B）。
      // 只按整体判 ⇒ 目录里列着 B、模型一调就是 `DeniedError`：「说了能用、一用就拒」。
      // 🔴 判据必须复用执行期 `ask` 用的**同一个** `Permission.evaluate`（`tool/skill.ts` 传的
      // pattern 就是 `skill.name`），否则就是 `#003-05` 的假镜像。`ask` 的判决**不隐藏**
      // （只有 deny 才藏）：上游兜底是 `ask`，往上收紧会把「询问」误伤成「不存在」。
      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info, permission?: PermissionV1.Ruleset) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        if (Permission.disabled(["skill"], ruleset).has("skill")) return

        const list = (yield* skill.available(agent)).filter(
          (item) => Permission.evaluate("skill", item.name, ruleset).action !== "deny",
        )

        return [
          "Skills provide specialized instructions and workflows for specific tasks.",
          "Use the skill tool to load a skill when a task matches its description.",
          // the agents seem to ingest the information about skills a bit better if we present a more verbose
          // version of them here and a less verbose version in tool description, rather than vice versa.
          Skill.fmt(list, { verbose: true }),
        ].join("\n")
      }),

      mcp: Effect.fn("SystemPrompt.mcp")(function* (agent: Agent.Info, permission?: PermissionV1.Ruleset) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        const instructions = (yield* mcp.instructions()).filter(
          (item) => item.tools.length === 0 || Permission.disabled(item.tools, ruleset).size < item.tools.length,
        )
        if (instructions.length === 0) return

        return [
          "<mcp_instructions>",
          ...instructions.flatMap((item) => [
            `  <server name="${item.name}">`,
            ...item.instructions.split("\n").map((line) => `    ${line}`),
            "  </server>",
          ]),
          "</mcp_instructions>",
        ].join("\n")
      }),

      // 【保留的定制 · 同步上游时不要丢】—— 027 个人记忆常驻注入 contributor（T012）。
      // 委托 `personal-memory/inject-cache`（渲染 + 缓存 + 会话 entryIds 旁路）；本文件只做身份/
      // 场景/归档态解析与临时提示行拼接。读取失败不阻塞会话（C-INJ-4），无条目/目录缺失返回 undefined。
      // 不新增 LayerNode 依赖：`User` / `InstanceRef` 均为可选读取，测试可显式注入 `user/directory/root`。
      personalMemory: Effect.fn("SystemPrompt.personalMemory")(function* (input: PersonalMemorySystemOptions) {
        const env = input.env ?? process.env
        const user =
          input.user !== undefined
            ? input.user
            : yield* Effect.serviceOption(User.Service).pipe(
                Effect.map((option) => (Option.isSome(option) ? { id: option.value.id } : null)),
              )
        const directory = input.directory !== undefined ? input.directory : ((yield* InstanceRef)?.directory ?? null)
        const root = input.root ?? workspaceRoot(env)
        const identity = resolveIdentity({ user, directory, root, env })
        if (identity === null) return undefined

        const projectId = identity.projectId
        const log = input.log ?? defaultLog
        let projectArchived: boolean | undefined = input.projectArchived
        if (projectArchived === undefined) {
          projectArchived = false
          if (projectId !== null) {
            const readArchive =
              input.readProjectArchived ??
              (async (pid: string) => {
                const pg = scenarioPg(env)
                if (pg === undefined) return false
                const states = await archiveStatesOf(pg, [pid])
                return states.get(pid)?.archived === true
              })
            const archiveExit = yield* Effect.promise(async () => readArchive(projectId)).pipe(Effect.exit)
            if (Exit.isSuccess(archiveExit)) {
              projectArchived = archiveExit.value
            } else {
              log(ARCHIVE_STATE_READ_FAILED_MESSAGE, {
                user_id: identity.userId,
                session_id: input.sessionID,
                project_id: projectId,
                error_code: errorCodeOf(Cause.squash(archiveExit.cause)) ?? "unexpected",
              })
              projectArchived = false
            }
          }
        }
        let scenarioTags: readonly ScenarioTag[]
        if (input.scenarioTags !== undefined) {
          scenarioTags = input.scenarioTags
        } else if (projectId === null) {
          scenarioTags = []
        } else {
          const readTags = input.readScenarioTags ?? ((pid: string) => scenarioTagsOf(pid, { env }))
          const tagsExit = yield* Effect.promise(async () => readTags(projectId)).pipe(Effect.exit)
          if (Exit.isSuccess(tagsExit)) {
            scenarioTags = tagsExit.value
          } else {
            log(SCENARIO_TAGS_READ_FAILED_MESSAGE, {
              user_id: identity.userId,
              session_id: input.sessionID,
              project_id: projectId,
              error_code: errorCodeOf(Cause.squash(tagsExit.cause)) ?? "unexpected",
            })
            scenarioTags = []
          }
        }

        const result = yield* Effect.promise(() =>
          getPersonalMemoryInjection(root, identity.userId, {
            sessionID: input.sessionID,
            ...(input.config !== undefined ? { config: input.config } : {}),
            env,
            ...(input.deps !== undefined ? { deps: input.deps } : {}),
            ...(input.log !== undefined ? { log: input.log } : {}),
            ...(input.now !== undefined ? { now: input.now } : {}),
            ...(input.cache !== undefined ? { cache: input.cache } : {}),
            projectId,
            scenarioTags,
            projectArchived,
          }),
        )

        const hints = (input.hintLines ?? []).filter((line) => typeof line === "string" && line.length > 0)
        const hintBlock = hints.length > 0 ? hints.join("\n\n") : undefined
        const rules = result.rendered
        if (rules === undefined) return hintBlock
        if (hintBlock === undefined) return rules
        return `${rules}\n\n${hintBlock}`
      }),
    })
  }),
)

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Skill.node, MCP.node, locationServiceMapNode],
})

export * as SystemPrompt from "./system"
