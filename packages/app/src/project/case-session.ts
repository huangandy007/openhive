import type { ServerConnection } from "@/context/server"

/**
 * 左栏动作条的「开案件会话」（019 T009 / FR-011）——**唯一**接线逻辑。
 *
 * 为什么单独成模块而不是留在 `layout-new.tsx` 的闭包里：那一层要 Router / Server / Tabs
 * 三个 provider，测试里裸挂不起；这段逻辑本身只依赖四个读数与两个出口。抽成纯函数后，
 * 「绑定当前案件目录 / 缺目录只提示不退化 / 话术原样预填」第一次有了可执行用例。
 *
 * 本模块不 import Solid、不读全局：依赖全部由调用方注入（`ServerConnection` 仅类型）。
 */
export type 开案件会话依赖 = {
  /** 当前服务器的连接键（`ServerConnection.key`）。 */
  server: () => ServerConnection.Key
  /** 项目清单；`undefined` ＝ 还没有来源（不是「一个项目都没有」）。 */
  projectList: () => readonly { id: string; directory?: string }[] | undefined
  /** 当前项目 id；`undefined` ＝ 没选项目。 */
  currentProjectId: () => string | undefined
  /** 新草稿出口（`tabs.newDraft`）：**只预填，不发送**。 */
  newDraft: (草案: { server: ServerConnection.Key; directory: string }, 话术: string) => void
  /** 可读提示出口。 */
  showToast: (文本: string) => void
}

export function 造开案件会话(依赖: 开案件会话依赖) {
  return (话术: string) => {
    // `projectList()` 为 `undefined` ＝ 清单还没回来（不是「一个项目都没有」），按目录缺失处理。
    const 目录 = 依赖.projectList()?.find((项目) => 项目.id === 依赖.currentProjectId())?.directory
    if (!目录) {
      依赖.showToast("找不到这个项目的目录，请重新选择项目")
      return
    }
    依赖.newDraft({ server: 依赖.server(), directory: 目录 }, 话术)
  }
}
