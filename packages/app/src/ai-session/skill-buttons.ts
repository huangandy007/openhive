/**
 * 右栏技能快捷按钮的排序（021，2026-12-02）。
 *
 * 规则由用户拍板（spec §2.2）：
 * - 「专案内勤」进**固定组**，永远排在其余技能左边，不参与频次；
 * - 其余技能按当前用户的使用统计排序：次数降序 → 最近使用降序 → 名称码元升序。
 *
 * 纯函数：不改入参、不读信号、不碰存储。统计的持久化在 `auth.skill_quick_use`，
 * 这里是唯一一份排序规则（`#002-06`：同一前提别两处各写）。
 */

/** 固定组里那颗技能的名字（frontmatter name，不是资产 id）。 */
export const 固定快捷技能名 = "专案内勤"

export interface 技能使用 {
  readonly useCount: number
  readonly lastUsedAt: number
}

/** 技能名 → 使用统计。键缺席 = 没用过（按 0 次）。 */
export type 技能统计表 = Readonly<Record<string, 技能使用>>

/** 只要有名字就能排序；`内核技能` 等更宽的形状直接传进来即可。 */
export interface 可排序技能 {
  readonly name: string
}

/** 右栏要的两样（`ProjectEnablement` 结构上满足它）：本项目已启用技能 + 本人使用统计。 */
export interface 技能快捷来源<T extends 可排序技能> {
  readonly skills: () => readonly T[] | undefined
  readonly usage: () => 技能统计表
}

/**
 * 右栏两簇按钮的**唯一**派生入口（`ai-session-slot.tsx` 的 memo 只调它）。
 *
 * `skills() === undefined` = 这次没读到（`#002-02`）⇒ 整份 `undefined`，不画按钮；
 * **不拿空清单冒充「一条都没启用」**。抽成纯函数是为了让这条分支有断言守着。
 */
export function 技能快捷二簇<T extends 可排序技能>(
  状态: 技能快捷来源<T> | undefined,
): { 固定: T[]; 其余: T[] } | undefined {
  const 清单 = 状态?.skills()
  if (状态 === undefined || 清单 === undefined) return undefined
  return 切分快捷技能(清单, 状态.usage())
}

function 取统计(统计: 技能统计表, name: string): 技能使用 | undefined {
  // `Object.hasOwn`：防 `__proto__` / `constructor` 这类名字从原型上「借」到一个值。
  return Object.hasOwn(统计, name) ? 统计[name] : undefined
}

/**
 * 切固定组 + 其余排序。同名只保留第一次出现的那条。
 *
 * 两组都不含对方的项：固定组只有一条（专案内勤），其余组永远不会把它带进来——
 * 频次再高也越不过固定组。
 */
export function 切分快捷技能<T extends 可排序技能>(
  技能: readonly T[],
  统计: 技能统计表,
): { 固定: T[]; 其余: T[] } {
  const 见过 = new Set<string>()
  const 固定: T[] = []
  const 其余: T[] = []

  for (const 条 of 技能) {
    if (见过.has(条.name)) continue
    见过.add(条.name)
    if (条.name === 固定快捷技能名) 固定.push(条)
    else 其余.push(条)
  }

  其余.sort((甲, 乙) => {
    const 甲统计 = 取统计(统计, 甲.name)
    const 乙统计 = 取统计(统计, 乙.name)
    const 甲次数 = 甲统计?.useCount ?? 0
    const 乙次数 = 乙统计?.useCount ?? 0
    if (甲次数 !== 乙次数) return 乙次数 - 甲次数

    const 甲时间 = 甲统计?.lastUsedAt ?? 0
    const 乙时间 = 乙统计?.lastUsedAt ?? 0
    if (甲时间 !== 乙时间) return 乙时间 - 甲时间

    // 码元（UTF-16）比较（不用 localeCompare）：结果与运行环境 / ICU 数据无关，测试与上线一致。
    // 对 BMP 内字符等于码点序；扩展区字符按代理对比较——规则写死在这里，测试也只钉这一种。
    if (甲.name === 乙.name) return 0
    return 甲.name < 乙.name ? -1 : 1
  })

  return { 固定, 其余 }
}

export interface 技能溢出切分<T> {
  /** 留在「更多」左侧横排显示的技能（按传入顺序前缀）。 */
  readonly 可见: T[]
  /** 放不进横排、收进「更多」弹出列表的技能（后缀）。 */
  readonly 收进: T[]
  /** 是否必须显示「更多」按钮（有收进技能，或另有常用卡片要收进）。 */
  readonly 需更多: boolean
}

/**
 * 按可用宽度把技能切成「横排可见前缀 + 收进更多」。
 *
 * 纯算术：组件只喂量到的容器宽与每个技能按钮宽（happy-dom 没有 CSS 引擎，见
 * `center/tab-overflow.ts` 同一理由）。`可用宽` 非正/非有限 = 还没量到 ⇒ 先全显示，
 * 不凭空把技能藏进「更多」；`始终显示更多` 用于「没有技能溢出但还有常用卡片」的场景。
 */
export function 切分溢出技能<T extends { name: string }>(
  技能们: readonly T[],
  可用宽: number,
  取宽: (技能: T) => number,
  更多宽: number,
  间距: number,
  始终显示更多 = false,
): 技能溢出切分<T> {
  if (技能们.length === 0) return { 可见: [], 收进: [], 需更多: 始终显示更多 }
  if (!Number.isFinite(可用宽) || 可用宽 <= 0) {
    return { 可见: [...技能们], 收进: [], 需更多: 始终显示更多 }
  }
  const 总宽 = 技能们.reduce(
    (和, 技能, 索引) => 和 + Math.max(0, 取宽(技能)) + (索引 > 0 ? 间距 : 0),
    0,
  )
  if (!始终显示更多 && 总宽 <= 可用宽) return { 可见: [...技能们], 收进: [], 需更多: false }

  const 预算 = 可用宽 - 更多宽 - 间距
  const 可见: T[] = []
  let 已用 = 0
  for (const 技能 of 技能们) {
    const 宽 = Math.max(0, 取宽(技能))
    const 增量 = (可见.length > 0 ? 间距 : 0) + 宽
    if (已用 + 增量 > 预算) break
    可见.push(技能)
    已用 += 增量
  }
  const 收进 = 技能们.slice(可见.length)
  return { 可见, 收进, 需更多: 始终显示更多 || 收进.length > 0 }
}
