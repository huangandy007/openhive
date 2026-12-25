/**
 * 模型来源注册表（030 契约 §4）。
 *
 * 共享语音层只认「当前模型解析器」：活动登记期间不缓存返回值、每次读取实时调用 source；
 * 同时保留**最近一次成功解析**的模型引用，作为注销后的回退——右栏折叠/卸载后登记随之
 * 注销，文档语音校对仍需沿用用户刚选过的模型（FR-010）。
 *
 * 语义（与 `model-source.test.ts` 一一对应）：
 * - 活动登记时以 source 的实时结果为准；返回 undefined / 抛错按「未解析」处理（返回
 *   undefined），**不回落旧缓存**，避免把过期模型当成当前选择；
 * - 只有成功解析出对象才更新回退缓存；undefined / 抛错不擦除已有合法缓存；
 * - 注销后不再调用已注销的 source，直接返回最近成功解析的回退；
 * - 新登记的活动来源优先，其成功解析会覆盖旧回退（新登记本身不清空旧回退：右栏短暂
 *   重挂但尚未读取模型时，折叠后的回退不该凭空丢失）。
 *
 * 不复制 `local.model.current()` 规则、不读持久化键。纯模块状态，无响应式依赖。
 */
export interface VoiceModelRef {
  readonly providerID: string
  readonly modelID: string
}

export type VoiceModelSource = () => VoiceModelRef | undefined

let current: { readonly source: VoiceModelSource } | undefined
let lastResolved: VoiceModelRef | undefined

/** 登记当前模型解析器；返回注销函数（仅注销自己登记的那一份）。 */
export function registerVoiceModelSource(source: VoiceModelSource): () => void {
  const entry = { source }
  current = entry
  return () => {
    if (current === entry) current = undefined
  }
}

/**
 * 当前模型：有活动登记时实时求值（失败/未选返回 undefined）；
 * 已注销（或正在注销）时回退到最近一次成功解析值；从未解析成功 ⇒ undefined。
 */
export function currentVoiceModel(): VoiceModelRef | undefined {
  if (!current) return lastResolved
  try {
    const value = current.source()
    if (value !== undefined) lastResolved = value
    return value
  } catch {
    // 解析器异常视同「当前无法解析」：不把异常变成模型值，也不擦除最近合法回退。
    return undefined
  }
}

/** 仅测试：清空登记与回退缓存（生产代码不得调用）。 */
export function 重置语音模型来源仅测试(): void {
  current = undefined
  lastResolved = undefined
}
