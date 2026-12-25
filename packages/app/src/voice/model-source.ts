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
 * - **登记即预热**一次；活动模型变化时由调用方（`ai-session-slot` 的 effect）调用
 *   `prewarmVoiceModelSource()` 刷新回退——右栏选完模型就折叠，不依赖文档先校对；
 * - 注销后不再调用已注销的 source，直接返回最近成功解析的回退；
 * - 新登记的活动来源优先，其成功解析会覆盖旧回退（新登记本身不清空旧回退：右栏短暂
 *   重挂但尚未读取模型时，折叠后的回退不该凭空丢失）；
 * - `清空语音模型来源()` 是生产安全重置（换用户/换项目），清掉登记与回退。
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

function 求值(source: VoiceModelSource): VoiceModelRef | undefined {
  try {
    return source()
  } catch {
    // 解析器异常视同「当前无法解析」：不把异常变成模型值，也不擦除最近合法回退。
    return undefined
  }
}

/** 登记当前模型解析器；登记即预热一次（不依赖文档校对先读），并返回注销函数。 */
export function registerVoiceModelSource(source: VoiceModelSource): () => void {
  const entry = { source }
  current = entry
  // 预热：右栏选中模型后即使从未打开文档校对，注销（折叠右栏）后也应有最近模型可回退。
  const value = 求值(source)
  if (value !== undefined) lastResolved = value
  return () => {
    if (current === entry) current = undefined
  }
}

/**
 * 活动来源变化时重新预热回退缓存（如右栏模型切换）。
 * 不改变「无活动登记时回退 lastResolved」的读取语义。
 */
export function prewarmVoiceModelSource(): void {
  if (!current) return
  const value = 求值(current.source)
  if (value !== undefined) lastResolved = value
}

/**
 * 当前模型：有活动登记时实时求值（失败/未选返回 undefined）；
 * 已注销（或正在注销）时回退到最近一次成功解析值；从未解析成功 ⇒ undefined。
 */
export function currentVoiceModel(): VoiceModelRef | undefined {
  if (!current) return lastResolved
  const value = 求值(current.source)
  if (value !== undefined) lastResolved = value
  return value
}

/**
 * 生产安全的重置：清空活动登记与回退缓存。工作区卸载/换项目时与清空语音草稿同拍调用，
 * 避免把上一个用户 / 上一个项目选中的模型带进新上下文。
 */
export function 清空语音模型来源(): void {
  current = undefined
  lastResolved = undefined
}

/** 仅测试（兼容旧命名）：清空登记与回退缓存。 */
export function 重置语音模型来源仅测试(): void {
  清空语音模型来源()
}
