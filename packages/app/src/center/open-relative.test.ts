/**
 * `resolveOpen` —— 相对引用的**唯一判据**（`center/open-relative.ts`）。
 *
 * 两个消费者（`CaseOverview` 的 index 链接、`RichtextView` 的文件预览）共用这一条，
 * 避免「渲染器信一份、点击处理再信一份」。判据本身由两步构成：
 *
 * 1. `引用路径(当前文件, href)`：拒协议 / 锚点 / 越界，解码百分号编码、把 `\` 归一成 `/`；
 * 2. 结果必须在项目文件清单里：清单只列文件 ⇒ 「目录 / 不存在」天然同时被拒（fail-closed）。
 *
 * 客户端**不**做 realpath（远端沙箱只有服务端能做，research R3 / data-model §5.3）：
 * 符号链接越界由服务端读口兜住，这里按「清单里没有 = 不存在」处理。
 */

import { describe, expect, test } from "bun:test"
import { resolveOpen } from "./open-relative"

const 当前 = "01-展示区/案件索引.md"

/** 项目文件清单：项目相对、`/` 分隔、**只含文件**（目录不出现）。 */
const 清单 = [
  "案件信息.md",
  "01-展示区/案件索引.md",
  "材料/00-材料登记表.md",
  "材料/00-材料 登记表.md",
  "摘录/00-材料摘录台账.md",
] as const

describe("resolveOpen：相对引用的唯一判据", () => {
  test("正常相对路径 ⇒ 解成项目内路径且清单里有 ⇒ 通过", () => {
    expect(resolveOpen(当前, "../材料/00-材料登记表.md", 清单)).toBe("材料/00-材料登记表.md")
  })

  test("../ 越出项目根 ⇒ 不通过", () => {
    expect(resolveOpen(当前, "../../材料/00-材料登记表.md", 清单)).toBeUndefined()
  })

  test("清单外的路径（文件不存在）⇒ 不通过", () => {
    expect(resolveOpen(当前, "../材料/不存在.md", 清单)).toBeUndefined()
  })

  test("目录（不在文件清单里）⇒ 不通过", () => {
    expect(resolveOpen(当前, "../材料", 清单)).toBeUndefined()
  })

  test("#锚点 ⇒ 不通过（交浏览器）", () => {
    expect(resolveOpen(当前, "#小节", 清单)).toBeUndefined()
  })

  test("绝对 URL ⇒ 不通过（外部链接）", () => {
    expect(resolveOpen(当前, "https://example.com/a.md", 清单)).toBeUndefined()
  })

  test("`\\` 分隔符经引用路径归一后能通过", () => {
    expect(resolveOpen(当前, "..\\材料\\00-材料登记表.md", 清单)).toBe("材料/00-材料登记表.md")
  })

  test("%20 编码经引用路径解码后能通过", () => {
    expect(resolveOpen(当前, "../材料/00-材料%20登记表.md", 清单)).toBe("材料/00-材料 登记表.md")
  })
})
