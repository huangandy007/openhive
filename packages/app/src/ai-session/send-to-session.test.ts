import { afterEach, describe, expect, test } from "bun:test"
import {
  发送到会话,
  发送失败提示,
  取最近回复,
  数行,
  登记待预填,
  订阅会话输入,
  订阅最近回复,
  行数上界,
} from "./send-to-session"

/**
 * 接线盒是**模块级**的一份状态（同 `center/views/reading-size.ts` 的写法）⇒ 它**跨用例活着**。
 * 谁登记过收件口，谁就得在 `afterEach` 里收回，否则下一条用例一进来就站在别人的收件口上
 * （`LEARNINGS #005-03` 的同型：模块级接缝谁写谁收）。
 */
afterEach(() => {
  订阅会话输入(undefined)
  订阅最近回复(undefined)
})

describe("数行：末尾那个换行不算一行", () => {
  test("空串 0 行", () => expect(数行("")).toBe(0))
  test("没有换行算 1 行", () => expect(数行("张三")).toBe(1))
  test("两行", () => expect(数行("张三\n李四")).toBe(2))
  // 表格拖选出来的载荷**以换行收尾**（探针实测 `"…46299\r\n"`）⇒ 不处理末尾空行的话，
  // 正好选 50 行会被算成 51、白拒一次。
  test("末尾一个 \n 不多算", () => expect(数行("张三\n李四\n")).toBe(2))
  test("末尾一个 \r\n 不多算", () => expect(数行("张三\r\n李四\r\n")).toBe(2))
  test("中间的空行算一行", () => expect(数行("张三\n\n李四")).toBe(3))
})

describe("发送到会话", () => {
  test("没有收件口 ⇒ 说「没有会话」，不抛", () => {
    expect(发送到会话("张三")).toEqual({ ok: false, 原因: "没有会话" })
  })

  test("有收件口 ⇒ 原文送到，且回 ok", () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    expect(发送到会话("张三\t1200")).toEqual({ ok: true })
    expect(收到).toEqual(["张三\t1200"])
  })

  test("整 50 行放行", () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 五十行 = Array.from({ length: 行数上界 }, (_, i) => `第${i}行`).join("\n")
    expect(发送到会话(五十行)).toEqual({ ok: true })
    expect(收到.length).toBe(1)
  })

  test("51 行拒发，且收件口**一次都没被调到**", () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 五十一行 = Array.from({ length: 行数上界 + 1 }, (_, i) => `第${i}行`).join("\n")
    expect(发送到会话(五十一行)).toEqual({ ok: false, 原因: "行数超限" })
    expect(收到.length, "超限的文本一个字都不该送进输入框").toBe(0)
  })

  // 顺序：先查收件口、再查行数（设计 §5.3）。右栏都没开，说什么行数。
  test("没有收件口 且 超限 ⇒ 报的是「没有会话」", () => {
    const 五十一行 = Array.from({ length: 行数上界 + 1 }, (_, i) => `第${i}行`).join("\n")
    expect(发送到会话(五十一行)).toEqual({ ok: false, 原因: "没有会话" })
  })

  test("收回（传 undefined）之后 ⇒ 又是「没有会话」", () => {
    订阅会话输入(() => {})
    订阅会话输入(undefined)
    expect(发送到会话("张三")).toEqual({ ok: false, 原因: "没有会话" })
  })
})

/**
 * 009 T015：详情页「▶ 让 AI 助手执行此 skill」要走**同一条接线盒**，但语义是「替换」
 * （指令卡也是替换：`session-panel.tsx` 的 `onPick` 走 `input.changed`）——追加会把新指令
 * 粘在用户原有半句后面，产出一句谁也读不通的话。
 *
 * 两种方式共用一个收件口而不是各登记一份：跨栏接缝只该有一个（`LEARNINGS #002-06`）。
 */
describe("写入方式：追加（默认）/ 替换（T015）", () => {
  test("不传方式 ⇒ 收件口收到「追加」（既有调用点行为逐字不变）", () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    expect(发送到会话("张三\t1200")).toEqual({ ok: true })
    expect(收到).toEqual([{ 文本: "张三\t1200", 方式: "追加" }])
  })

  test("传「替换」⇒ 收件口收到的就是「替换」", () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    expect(发送到会话("请使用「资金流向研判」这个 skill：按账户汇总资金往来", "替换")).toEqual({ ok: true })
    expect(收到).toEqual([
      { 文本: "请使用「资金流向研判」这个 skill：按账户汇总资金往来", 方式: "替换" },
    ])
  })

  // 行数上限对两种方式**同一条判据**：它管的是「一次塞进输入框多少行」，与追加/替换无关。
  test("「替换」也受 50 行上限约束，且超限时一次都不调收件口", () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 五十一行 = Array.from({ length: 行数上界 + 1 }, (_, i) => `第${i}行`).join("\n")
    expect(发送到会话(五十一行, "替换")).toEqual({ ok: false, 原因: "行数超限" })
    expect(收到.length).toBe(0)
  })
})

/**
 * 收件口的**归属**（2026-10-31 真栈复现）。
 *
 * 真栈（Vite dev）里 `SessionPanel` 会被实例化多次：DOM 只留下其中一份，而模块级槽位是
 * 「后到覆盖」。两者不是同一个实例时，文字写进了**看不见的那份 store**，`发送到会话` 还回
 * `ok:true` ⇒ 界面上一个字不插、也不报错，正是用户报的「点了没反应」。
 *
 * 判据（实测日志）：`收件口被调用 {我是挂载: 2, 可见挂载: 1}`。
 * 所以登记要带一条「我还活着吗」，发送时取**最后一个还活着的**；收回只撤自己那一条。
 */
describe("收件口的归属：只认还活着的那个", () => {
  test("后登记的不可见收件口，抢不走可见的那个", () => {
    const 可见的: string[] = []
    const 孤儿: string[] = []
    订阅会话输入((文本) => 可见的.push(文本), () => true)
    订阅会话输入((文本) => 孤儿.push(文本), () => false)
    expect(发送到会话("请为资产起草")).toEqual({ ok: true })
    expect(可见的, "字要进看得见的那份 store").toEqual(["请为资产起草"])
    expect(孤儿, "孤儿 store 一个字都不该收到").toEqual([])
  })

  test("两个都可见 ⇒ 仍是后到的那个（与今天逐字相同）", () => {
    const 先: string[] = []
    const 后: string[] = []
    订阅会话输入((文本) => 先.push(文本), () => true)
    订阅会话输入((文本) => 后.push(文本), () => true)
    expect(发送到会话("张三")).toEqual({ ok: true })
    expect(先).toEqual([])
    expect(后).toEqual(["张三"])
  })

  test("收回只撤自己那一条 —— 先登记的那个还能用", () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本), () => true)
    const 收回后到 = 订阅会话输入(() => {}, () => true)
    收回后到()
    expect(发送到会话("张三")).toEqual({ ok: true })
    expect(收到).toEqual(["张三"])
  })

  test("登记的全都不可见 ⇒ 说「没有会话」，不许瞎写", () => {
    订阅会话输入(() => {}, () => false)
    expect(发送到会话("张三")).toEqual({ ok: false, 原因: "没有会话" })
  })

  test("活着之后再死掉（面板卸载）⇒ 又回到「没有会话」", () => {
    let 活着 = true
    订阅会话输入(() => {}, () => 活着)
    活着 = false
    expect(发送到会话("张三")).toEqual({ ok: false, 原因: "没有会话" })
  })

  test("最近回复口同一条纪律：不可见的抢不走可见的", () => {
    订阅最近回复(() => "看得见的那份", () => true)
    订阅最近回复(() => "孤儿那份", () => false)
    expect(取最近回复()).toBe("看得见的那份")
  })
})

/**
 * 026 T016：跨会话「去会话处理」的一次性待预填槽（`contracts/conflict-ui.md` §4.3）。
 *
 * 导航到目标会话后右栏会**重新登记收件口**；预填文本不能塞进当前（旧）会话。槽只被
 * 下一次可见的 `订阅会话输入` 消费一次并清空（不串会话），以「替换」写入、绝不自动发送。
 * 没有登记槽时，既有订阅 / 发送默认行为逐字不变。
 */
describe("一次性待预填槽（FR-027：去会话处理跨会话预填）", () => {
  test("FR-027：登记槽后下一次订阅才消费，以「替换」送达；登记本身不写进已有会话", () => {
    const 已有: string[] = []
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本) => 已有.push(文本))
    登记待预填("冲突 cf-0000000000000001：我选 ① 以新为准")
    expect(已有, "登记槽不该当场写进当前（旧）会话").toEqual([])
    expect(收到).toEqual([])

    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    expect(收到).toEqual([{ 文本: "冲突 cf-0000000000000001：我选 ① 以新为准", 方式: "替换" }])
    expect(已有).toEqual([])
  })

  test("FR-027：槽只消费一次，之后登记的下一个收件口收不到", () => {
    const 一: Array<{ 文本: string; 方式: string }> = []
    const 二: Array<{ 文本: string; 方式: string }> = []
    登记待预填("冲突 cf-0000000000000001：请回复选择（① 以新为准）")
    订阅会话输入((文本, 方式) => 一.push({ 文本, 方式 }))
    订阅会话输入((文本, 方式) => 二.push({ 文本, 方式 }))
    expect(一).toEqual([{ 文本: "冲突 cf-0000000000000001：请回复选择（① 以新为准）", 方式: "替换" }])
    expect(二).toEqual([])
  })

  test("FR-027：未登记槽时订阅不主动写入任何文本（既有默认行为不变）", () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    expect(收到).toEqual([])
  })

  test("FR-027：不可见的收件口不消费槽，留给下一个可见收件口", () => {
    const 孤儿: string[] = []
    const 收到: Array<{ 文本: string; 方式: string }> = []
    登记待预填("冲突 cf-0000000000000001：我选 ② 以旧为准")
    订阅会话输入((文本) => 孤儿.push(文本), () => false)
    expect(孤儿).toEqual([])

    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }), () => true)
    expect(收到).toEqual([{ 文本: "冲突 cf-0000000000000001：我选 ② 以旧为准", 方式: "替换" }])
  })

  test("FR-027：清空登记（undefined）一并清掉未消费的槽，不泄漏到后续订阅", () => {
    登记待预填("冲突 cf-0000000000000001：我选 ① 以新为准")
    订阅会话输入(undefined)
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    expect(收到).toEqual([])
  })

  test("FR-027：未消费的槽不改变「发送到会话」默认「追加」行为", () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填("冲突 cf-0000000000000001：我选 ① 以新为准")
    expect(发送到会话("张三\t1200")).toEqual({ ok: true })
    expect(收到).toEqual([{ 文本: "张三\t1200", 方式: "追加" }])
  })
})

describe("发送失败提示", () => {
  test("两条原因各有各的说法，且都提到 50", () => {
    expect(发送失败提示("没有会话")).toContain("会话")
    expect(发送失败提示("行数超限")).toContain(String(行数上界))
  })
})

/**
 * 反向读取口（2026-10-31）：详情页「从 AI 回复填入」要从右栏取**最后一条 AI 回复**。
 * 与收件口一样是模块级状态 ⇒ 跨用例活着，本文件 `afterEach` 一并收回。
 */
describe("最近回复口（反向读取）", () => {
  test("登记后能取到", () => {
    订阅最近回复(() => "AI 的回答")
    expect(取最近回复()).toBe("AI 的回答")
  })

  test("右栏还没有回复 ⇒ 取到 undefined", () => {
    订阅最近回复(() => undefined)
    expect(取最近回复()).toBeUndefined()
  })

  test("传 undefined 收回 ⇒ 取不到", () => {
    订阅最近回复(() => "AI 的回答")
    订阅最近回复(undefined)
    expect(取最近回复()).toBeUndefined()
  })

  test("从没登记过 ⇒ undefined（不是抛错）", () => {
    expect(取最近回复()).toBeUndefined()
  })
})
