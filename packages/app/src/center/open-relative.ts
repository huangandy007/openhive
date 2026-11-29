/**
 * 相对链接能否打开 —— **唯一判据**（`CaseOverview` 的索引链接与文件预览共用）。
 *
 * 只做两件事：
 *
 * 1. 交给既有的 `引用路径(当前文件, href)` 解成项目相对路径；它负责拒协议 / 锚点 /
 *    越出项目根的 `..`，并把 `\` 归一成 `/`、解码百分号编码；
 * 2. 解出的路径必须在项目文件清单里。清单**只列文件**，所以「目录」与「不存在」在这里
 *    同时被拒——这是有意的 fail-closed（打不开好过打开一个坏 tab）。
 *
 * 客户端**不做** realpath：远端沙箱的链接解析只有服务端能做（research R3）；符号链接
 * 越界由服务端读口闸兜住，读失败 ⇒ 视图降级。win32 盘上大小写差异导致的「清单里没有」
 * 同样按「不存在」处理，不在这里放宽。
 */
import { 引用路径 } from "./views/richtext/richtext-path"

export function resolveOpen(
  当前文件: string,
  href: string,
  清单: readonly string[],
): string | undefined {
  const 路径 = 引用路径(当前文件, href)
  if (路径 === undefined) return undefined
  if (!清单.includes(路径)) return undefined
  return 路径
}
