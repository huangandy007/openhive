/**
 * 027 · 个人记忆模型出口单一出处（#002-06）。
 *
 * 复用既有 `resolveModel("task")` + `Provider.Service` 解析链；Config/Provider 任一不可用 ⇒
 * 返回 `undefined`，调用方按「模型不可用」安全 noop / fail-closed，不抛错、不重试。
 * 所有解析在每次调用时重新进行（凭证/配置变化无需重启进程）；失败只返回 undefined，
 * 不把底层错误正文带进日志或结果。
 */

import { Effect, Exit, Option } from "effect"
import type { LanguageModel } from "ai"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { resolveModel } from "@/server/openhive/model-resolve"

export type PersonalMemoryModelFactory = () =>
  | LanguageModel
  | undefined
  | Promise<LanguageModel | undefined>

/**
 * 从当前 Effect 上下文解析 `task` 模型工厂（请求/监听 fiber 的服务上下文里调用）。
 * 未提供 Config 或 Provider 服务 ⇒ `undefined`（安全 noop）。
 */
export function resolveTaskModelFactory(): Effect.Effect<PersonalMemoryModelFactory | undefined> {
  return Effect.gen(function* () {
    const configOption = yield* Effect.serviceOption(Config.Service)
    const providerOption = yield* Effect.serviceOption(Provider.Service)
    if (Option.isNone(configOption) || Option.isNone(providerOption)) return undefined
    const configService = configOption.value
    const providerService = providerOption.value
    return async () => {
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const resolved = yield* resolveModel("task")
          const provider = yield* Provider.Service
          const model = yield* provider.getModel(resolved.providerID, resolved.modelID)
          return yield* provider.getLanguage(model)
        }).pipe(
          Effect.provideService(Config.Service, configService),
          Effect.provideService(Provider.Service, providerService),
        ),
      )
      if (Exit.isFailure(exit)) return undefined
      return exit.value as unknown as LanguageModel
    }
  })
}
