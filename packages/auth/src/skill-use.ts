export * as SkillUse from "./skill-use"

import { sql } from "drizzle-orm"
import { rowsOf } from "./migrate"

/**
 * 右栏技能快捷按钮的使用频次（021，2026-12-02）。表的真相来源是
 * `migrations/0051_skill_quick_use.sql`。
 *
 * ## 为什么不复用 `asset_usage`
 *
 * `asset_usage.asset_id` 外键指向 `auth.asset`；项目自带 / 手写的技能没有资产行。
 * 按钮要覆盖**所有已启用技能**，所以按 frontmatter name 记，独立成表。
 *
 * ## 只做存取
 *
 * 与 `preference.ts` 同一条分层：授权（这个人能不能在这个项目里用这个技能）在出口判，
 * 本文件不重复判。写路径也不碰 `auth.asset.usage_count`——那是「AI 真的执行了」的统计，
 * 按按钮只是插入一句提示词，不是执行。
 */

/** 能跑 SQL 的句柄（形状同 `PreferenceTarget`）。 */
export interface SkillUseTarget {
  execute(query: ReturnType<typeof sql>): PromiseLike<unknown>
}

export interface SkillUse {
  readonly useCount: number
  readonly lastUsedAt: number
}

export interface RecordSkillUseInput {
  readonly userId: string
  readonly skillName: string
  /** Unix 秒；缺省取当前时间。测试传固定值，避免时钟依赖。 */
  readonly now?: number
}

function nowSeconds(now: number | undefined): number {
  return now ?? Math.floor(Date.now() / 1000)
}

/**
 * 记一次使用：次数 +1、最近使用时间刷新。同一用户同一技能名只有一行。
 *
 * 不做「先查再写」：一条 upsert 完成，没有 TOCTOU 窗口。
 */
export async function recordSkillUse(db: SkillUseTarget, input: RecordSkillUseInput): Promise<void> {
  await db.execute(sql`
    insert into auth.skill_quick_use (user_id, skill_name, use_count, last_used_at)
    values (${input.userId}, ${input.skillName}, 1, ${nowSeconds(input.now)})
    on conflict (user_id, skill_name) do update
       set use_count = auth.skill_quick_use.use_count + 1,
           last_used_at = excluded.last_used_at
  `)
}

/**
 * 某用户的全部技能使用记录（技能名 → 次数 / 最近使用时间）。
 *
 * 技能名即身份：换项目、换设备都认同一行。停用技能不清零，再次启用沿用旧频次。
 */
export async function readSkillUse(db: SkillUseTarget, userId: string): Promise<Record<string, SkillUse>> {
  const result = await db.execute(sql`
    select skill_name, use_count, last_used_at
      from auth.skill_quick_use
     where user_id = ${userId}
  `)
  const 结果: Record<string, SkillUse> = {}
  for (const row of rowsOf(result)) {
    // 技能名是 frontmatter 里的自由文本，`__proto__` / `constructor` 也合法：
    // 普通赋值 `结果["__proto__"] = …` 会触发原型 setter，键从回包里消失。
    // 与前端解析同一写法（`enable-api.ts`）：落成**自有**属性。
    Object.defineProperty(结果, String(row["skill_name"]), {
      value: { useCount: Number(row["use_count"]), lastUsedAt: Number(row["last_used_at"]) },
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return 结果
}
