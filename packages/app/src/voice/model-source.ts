/**
 * 模型来源注册表（030 契约 §4）。
 *
 * 共享语音层只认「当前模型解析器」：不缓存结果、每次读取实时调用 source；
 * 不复制 `local.model.current()` 规则、不读持久化键。纯模块状态，无响应式依赖。
 */
export interface VoiceModelRef {
  readonly providerID: string
  readonly modelID: string
}

export type VoiceModelSource = () => VoiceModelRef | undefined

let current: { readonly source: VoiceModelSource } | undefined

/** 登记当前模型解析器；返回注销函数（仅注销自己登记的那一份）。 */
export function registerVoiceModelSource(source: VoiceModelSource): () => void {
  const entry = { source }
  current = entry
  return () => {
    if (current === entry) current = undefined
  }
}

/** 当前解析器；无登记或解析返回 undefined ⇒ undefined。 */
export function currentVoiceModel(): VoiceModelRef | undefined {
  return current?.source()
}
