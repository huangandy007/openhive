import type { Component } from "solid-js"
import type { LoadFileContent, SaveFileContent } from "./file-content"

/**
 * 视图组件的入参：要渲染的是哪个文件、内容从哪取、改完往哪存。
 *
 * 内容**由中栏注入**（`load`）而不是视图自行去 `useFile()`：视图要能被单独挂起来测，
 * 不该被拖进整个应用 provider 组装。T004 预留的「内容自行读取」到此收口。
 */
export interface ViewProps {
  /** 要渲染的内容标识。**不可解释**——001 是文件路径，数据轴（F6/F7）是数据视图键。 */
  path: string
  /** 取内容；省略 = 没有内容来源（数据轴视图自带内容时不需要它）。 */
  load?: LoadFileContent
  /**
   * 把正文存回盘上；省略 = **这个视图不可存**。
   *
   * 与 `load` 同一个注入点、同一条理由（视图不认得 SDK、不发请求）。
   * ⚠️ 「给不给 `save`」是**两个视图的差别**，不是两种模式：Office / PDF 那族只读视图
   * 压根不接它，也就不会有「点了编辑什么都没发生」这种半接上的状态（`richtext-view.tsx`
   * 的工具栏渲染与否就只看它在不在）。
   */
  save?: SaveFileContent
  /**
   * 文件视图里的相对链接：通过判据后由中栏打开。省略 = 保持只拦下并 `console.warn`。
   *
   * 渲染器把 href 解成**项目内路径**再交过来（越界 / 解不出时给原文），这个入口不负责再解一次。
   */
  onOpenRelative?: (路径: string) => void
}

/** 中栏内容视图组件。 */
export type ViewComponent = Component<ViewProps>

/**
 * 「怎么拿到视图组件」——**懒加载**，不是组件本身。
 *
 * 为什么不直接存组件：视图各自的预览库（docx-preview / pdfjs / xlsx …）都跟着组件静态 import，
 * 于是**点开第一个文件之前**它们就已经在首屏包里了。存 loader 才谈得上按需加载——
 * 实测（`bun run build`，2026-09-27）：改 loader 后三者各自成 chunk，分别为 174 / 366 / 436 kB
 * （gzip 51 / 124 / 131），入口包对三个库的标志串**零命中**。
 * 具体形态交给注册方决定（生产里是 `() => import("./xxx-view").then((m) => m.XxxView)`）。
 */
export type ViewLoader = () => Promise<ViewComponent>

/** 一次视图注册：认领若干扩展名，交给同一个视图组件渲染。 */
export interface ViewRegistration {
  /** 认领的扩展名，带点，如 [".doc", ".docx"]。 */
  extensions: readonly string[]
  load: ViewLoader
}

export interface ViewRegistry {
  register(registration: ViewRegistration): void
  /** 查扩展名对应的 loader；**调用它**才真正加载组件。 */
  resolve(extension: string): ViewLoader | undefined
}

/**
 * 中栏「内容类型（扩展名）→ 视图」注册表（FR-007 / FR-008）。
 *
 * 注册式扩展：新增一种格式支持只需 `register()`，框架零改动（SC-003）。
 */
export function createViewRegistry(): ViewRegistry {
  const views = new Map<string, ViewLoader>()

  return {
    register(registration) {
      const keys = registration.extensions.map((extension) => extension.toLowerCase())
      // 先全量校验再落库：中途冲突时整批不生效，避免留下半注册状态。
      for (const key of keys) {
        if (views.has(key)) throw new Error(`视图注册冲突：扩展名 ${key} 已有归属视图`)
      }
      for (const key of keys) views.set(key, registration.load)
    },
    resolve(extension) {
      return views.get(extension.toLowerCase())
    },
  }
}

/**
 * 从文件路径 / 文件名取扩展名（带点、小写），取不到则 undefined。
 *
 * 语义对齐 `path.extname`：取 basename 最后一个点之后的部分，故纯 dotfile
 * （`.gitignore`，含嵌在目录里的 `a/b/.gitignore`）无扩展名。`/` 与 `\` 都当分隔符，
 * Windows 与 Unix 路径通吃。
 * 取不到的情形交给调用方降级呈现（T015）。
 */
export function extensionOf(path: string): string | undefined {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
  const index = name.lastIndexOf(".")
  if (index <= 0 || index === name.length - 1) return undefined
  return name.slice(index).toLowerCase()
}
