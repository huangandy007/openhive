/**
 * 028 · 浏览器自动化前端：全部用户可见固定文案的**唯一出处**（T008 / US1 / FR-001/002/003）。
 *
 * 纪律：
 * - 文案只在这里写，组件与客户端一律从这里取（`#002-06` 同一前提单一出处）；
 * - 不出现内部术语（端口、调试、扩展、配置等），用户只看到「连接本机浏览器」卡片与几次点击；
 * - 固定短语逐字：连接本机浏览器 / 未接入 / 下载本机助手 / 运行 / 配对 / 自检 / 就绪 / 检查 / 重试。
 */

/** 接入引导卡片的固定中文短语。 */
export const BROWSER_COPY = {
  title: "连接本机浏览器",
  /** FR-001：完整状态路径（顺序即界面展示顺序）。 */
  steps: ["未接入", "下载本机助手", "运行", "配对", "自检", "就绪"] as const,
  stateBadge: {
    unpaired: "未接入",
    pairing: "配对中",
    offline: "离线",
    ready: "就绪",
    failed: "需处理",
  },
  actions: {
    download: "下载本机助手",
    check: "检查",
    retry: "重试",
  },
  hints: {
    unpaired: "本机浏览器尚未接入：点「下载本机助手」，下载后双击运行即可开始配对",
    pairing: "下载后双击运行本机助手，会自动完成配对（无需输入配对码）",
    pairingNoCode: "请在本机运行已下载的本机助手，会自动完成配对（无需输入配对码）",
    offline: (terminalName?: string) =>
      terminalName !== undefined && terminalName.trim().length > 0
        ? `上次连接的电脑「${terminalName.trim()}」当前离线，请在本机重新运行本机助手`
        : "本机助手当前离线，请在本机重新运行本机助手",
    downloading: "正在准备下载…",
    checking: "正在检查…",
  },
  pairingCodeLabel: (code: string) => `配对码：${code}`,
  /** FR-002：失败诊断与重试提示。 */
  diagnostics: {
    statusFailed: "暂时无法确认本机浏览器的连接状态，请重试",
    checkFailed: "检查连接状态失败，请重试",
    downloadRequestFailed: "获取本机助手失败，请重试",
    downloadVerifyFailed: "下载校验失败，请重新下载本机助手",
    browserUnavailable: "本机未找到可用的浏览器，请先安装浏览器后重试",
    browserBusy: "本机浏览器正被占用，请关闭后重试",
    pairingTimeout: "配对超时，请重新下载本机助手并配对",
  },
} as const

/**
 * 写前确认卡片的固定中文短语（T012 / FR-010 / FR-011 / contracts §4）。
 *
 * 卡片数据全部来自 `request.metadata.openhive_browser`；此处只放界面固定短语，
 * 不放 payload 里的值。
 */
export const BROWSER_WRITE_CONFIRM_COPY = {
  title: "确认提交写操作",
  labels: {
    system: "目标系统",
    object: "对象",
    operation: "操作类型",
    basis: "变更依据",
  },
  diffHeaders: ["字段", "改前", "改后"] as const,
  operations: {
    create: "新增",
    update: "修改",
    delete: "删除",
    submit: "提交",
    confirm: "确认",
  } as const,
  actions: {
    reject: "拒绝",
    confirm: "确认提交",
  } as const,
  /** diff 中 `before` / `after` 为空串或 `null` 时的占位（新增、清空字段）。 */
  emptyValue: "（空）",
  /** `click_write_button` 等无字段变更时的固定提示。 */
  emptyChanges: "无字段变更",
} as const

/** 客户端三态错误的兜底中文文案（不向用户暴露服务端原始错误或内部术语）。 */
export const BROWSER_API_COPY = {
  networkFailed: "连接服务失败，请检查网络后重试",
  badResponse: "服务返回的数据格式不对",
  unauthorized: "登录状态已失效，请重新登录",
  requestFailed: "请求失败，请稍后重试",
} as const

/** 紧凑连接状态入口（绿/黄点 + 小浮层）的固定中文短语。 */
export const BROWSER_CONNECTION_COPY = {
  trigger: {
    connect: "连接",
    connected: "已连接",
  },
  readyTitle: "本机浏览器已连接",
  readyHint: "本机助手在后台运行，无需保持窗口。",
  terminalLabel: (name: string) => `终端：${name}`,
  defaultTerminalName: "本机助手",
  checkAgain: "重新检查",
  retry: "重试",
  toastConnected: "本机浏览器已连接",
  statusFailed: "暂时无法确认本机浏览器的连接状态，请重试",
} as const
