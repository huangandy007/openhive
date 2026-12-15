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
afterEach(async () => {
  订阅会话输入(undefined)
  订阅最近回复(undefined)
  // 让本用例排下的排空微任务先跑完（此时槽已清空 ⇒ 空转），不把微任务带进下一条用例。
  await Promise.resolve()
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
 * 026 T016 修复轮 1：跨会话「去会话处理」的一次性待预填槽（`contracts/conflict-ui.md` §4.3）。
 *
 * 槽绑定**目标会话**与**路径解析器**，在排队的微任务里排空：
 * - 当前路由会话 ≠ 目标会话 ⇒ 清槽并放弃（fail-closed，不串会话、不泄漏）；
 * - 没有还活着的收件口（`没有会话`）⇒ 留槽，等下一次订阅 / 排空；
 * - `ok:true` / `行数超限` ⇒ 清槽（超限不重试、不部分写入）；
 * - 只走「替换」，绝不自动发送；没有登记槽时既有行为逐字不变。
 *
 * ⚠️ 微任务排空是为了不修改 `session-panel.tsx`：它在 setup 里先 `订阅会话输入(..., 活着)`、
 * 根节点 `ref` 后赋值（那一刻 `活着()` 还是 false），同步消费会把槽误判成「没有会话」。
 */
describe("一次性待预填槽（FR-027：去会话处理跨会话预填）", () => {
  const 会话页 = (id: string) => `/server/c2VydmVy/session/${id}`
  const 歇 = () => new Promise((resolve) => setTimeout(resolve, 0))
  const 文本 = "冲突 cf-0000000000000001：我选 ① 以新为准"

  test("FR-027：绑定目标会话后由微任务以「替换」送达，同步订阅不抢跑", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填(文本, "ses-目标", () => 会话页("ses-目标"))
    expect(收到, "登记后应在微任务里消费，不该同步写进已有会话").toEqual([])
    await 歇()
    expect(收到).toEqual([{ 文本, 方式: "替换" }])
  })

  test("FR-027：当前路由不是目标会话 ⇒ 不消费并清槽（之后回到目标也不补发）", async () => {
    let 当前 = 会话页("ses-其他")
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填(文本, "ses-目标", () => 当前)
    await 歇()
    expect(收到, "路由不匹配时一个字都不该写").toEqual([])

    当前 = 会话页("ses-目标")
    const 后来: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 后来.push({ 文本, 方式 }))
    await 歇()
    expect(后来, "槽已按 fail-closed 清掉，之后回到目标会话也不该补发").toEqual([])
    expect(收到).toEqual([])
  })

  test("FR-027：订阅时活着还是 false（setup 先于 ref）⇒ 同步置真后微任务消费", async () => {
    let 活 = false
    const 收到: Array<{ 文本: string; 方式: string }> = []
    登记待预填(文本, "ses-目标", () => 会话页("ses-目标"))
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }), () => 活)
    expect(收到).toEqual([])
    活 = true
    await 歇()
    expect(收到).toEqual([{ 文本, 方式: "替换" }])
  })

  test("FR-027：登记时没有收件口（首轮排空留槽）⇒ 之后新订阅自己排一次并消费", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    登记待预填(文本, "ses-目标", () => 会话页("ses-目标"))
    await 歇()
    expect(收到).toEqual([])

    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    expect(收到, "订阅后仍走微任务，不抢在 setup/ref 之间同步写").toEqual([])
    await 歇()
    expect(收到).toEqual([{ 文本, 方式: "替换" }])
  })

  test("FR-027：发送结果「行数超限」⇒ 槽清掉，不重试也不部分写入", async () => {
    const 五十一行 = Array.from({ length: 行数上界 + 1 }, (_, i) => `第${i}行`).join("\n")
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填(五十一行, "ses-目标", () => 会话页("ses-目标"))
    await 歇()
    expect(收到).toEqual([])

    let 活着次数 = 0
    订阅会话输入(
      () => {
        收到.push({ 文本: "不该被调用", 方式: "不该被调用" })
      },
      () => {
        活着次数 += 1
        return true
      },
    )
    await 歇()
    expect(收到).toEqual([])
    expect(活着次数, "后续订阅不应再排空这条已清掉的槽").toBe(0)
  })

  test("FR-027：后登记的槽覆盖前一条，排空只送最新一条", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填("冲突 cf-1：旧值", "ses-目标", () => 会话页("ses-目标"))
    登记待预填("冲突 cf-2：新值", "ses-目标", () => 会话页("ses-目标"))
    await 歇()
    expect(收到).toEqual([{ 文本: "冲突 cf-2：新值", 方式: "替换" }])
  })

  test("FR-027：清空登记（undefined）一并清掉未消费的槽，不泄漏到后续订阅", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入(() => {})
    登记待预填(文本, "ses-目标", () => 会话页("ses-目标"))
    订阅会话输入(undefined)
    await 歇()

    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    await 歇()
    expect(收到).toEqual([])
  })

  test("FR-027：异步路由切换（等待到达）⇒ 路径稍后到目标再以「替换」消费", async () => {
    let 当前 = 会话页("ses-其他")
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填(文本, "ses-目标", () => 当前, true)
    await 歇()
    expect(收到, "目标路由尚未到达 ⇒ 一个字都不写").toEqual([])
    当前 = 会话页("ses-目标")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(收到).toEqual([{ 文本, 方式: "替换" }])
  })

  test("FR-027：等待到达有界 ⇒ 超时后清槽，不再向后续会话补发", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    登记待预填(文本, "ses-目标", () => 会话页("ses-其他"), true)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(收到).toEqual([])

    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    await 歇()
    expect(收到, "超时清槽后新订阅也不该补发").toEqual([])
  })

  test("FR-027：没有登记槽时，订阅不主动写入且默认发送仍是「追加」", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    await 歇()
    expect(收到).toEqual([])

    expect(发送到会话("张三	1200")).toEqual({ ok: true })
    expect(收到).toEqual([{ 文本: "张三	1200", 方式: "追加" }])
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
