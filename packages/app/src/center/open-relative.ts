/**
 * 相对链接能否打开 —— **唯一判据**（`CaseOverview` 的索引链接与文件预览共用）。
 *
 * 只做两件事：
 *
 * 1. 交给既有的 `引用路径(当前文件, href)` 解成项目相对路径；它负责拒协议 / 锚点 /
 *    越出项目根的 `..`，并把 `\` 归一成 `/`、解码百分号编码；
 * 2. 解出的路径必须在项目文件清单里。清单项的**分隔符不可假设**：Windows 上内核用
 *    `path.sep` 上交 `\`（`core/src/filesystem.ts:101`），所以两侧都归一后比较
 *    （`清单含`）；空目录项带尾部 `\`，因此「目录」与「不存在」在这里同时被拒——
 *    这是有意的 fail-closed（打不开好过打开一个坏 tab）。
 *
 * 客户端**不做** realpath：远端沙箱的链接解析只有服务端能做（research R3）；符号链接
 * 越界由服务端读口闸兜住，读失败 ⇒ 视图降级。win32 盘上大小写差异导致的「清单里没有」
 * 同样按「不存在」处理，不在这里放宽。
 */
import { 引用路径 } from "./views/richtext/richtext-path"

/**
 * 项目文件清单的**唯一**判据：两侧都按 `/` 归一后比较。
 *
 * 为什么必须有这一层：清单来自服务端，Windows 上内核用 `path.sep` 生成项
 * （`packages/core/src/filesystem.ts:101`，`openhive-project-tree.test.ts:305` 的
 * `dist\\` / `sub\\话单.txt` 钉住该契约）；而前端其余路径（`索引路径`、`引用路径` 的结果）
 * 都按 `/` 写。只归一分隔符，不放宽大小写，也不做 realpath（realpath 只有服务端能做）。
 */
export function 清单含(清单: readonly string[], 路径: string): boolean {
  const 目标 = 路径.replaceAll("\\", "/")
  return 清单.some((条) => 条.replaceAll("\\", "/") === 目标)
}

export function resolveOpen(
  当前文件: string,
  href: string,
  清单: readonly string[],
): string | undefined {
  const 路径 = 引用路径(当前文件, href)
  if (路径 === undefined) return undefined
  if (!清单含(清单, 路径)) return undefined
  return 路径
}
