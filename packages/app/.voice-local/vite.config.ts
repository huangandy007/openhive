// 本机语音联调专用：继承正式 Vite 配置，仅额外把 /stt 同源转发到本地 stt-server。
// 不修改仓库里的 vite.config.ts（避免给上游同步增加冲突面）；用完即删。
import { defineConfig } from "vite"
import base from "../vite.config"

const KERNEL = "http://127.0.0.1:4711"

export default defineConfig(async (env) => {
  const config: any = await (typeof base === "function" ? base(env) : base)
  config.server = {
    ...config.server,
    proxy: {
      // 语音后端：浏览器同源 /stt/ws/transcribe → stt-server /ws/transcribe
      "/stt": {
        // 8002 = 二遍识别（流式预览 + 离线定稿带标点）；8001 = 纯流式
        target: "http://127.0.0.1:8002",
        ws: true,
        rewrite: (path: string) => path.replace(/^\/stt/, ""),
      },
      // 登录/改密：同源到内核（base 配置会指向 VITE_OPENCODE_SERVER_PORT，这里要掰回来）
      "/openhive": { target: KERNEL, changeOrigin: false },
      // 数据面 catch-all：与 real-stack/stack.ts 同款，页面/模块/HMR 仍交回 Vite。
      "/": {
        target: KERNEL,
        changeOrigin: false,
        bypass(req: any) {
          const dest = req.headers["sec-fetch-dest"]
          const upgrade = req.headers["upgrade"]
          return dest === "empty" && !upgrade ? null : req.url
        },
      },
    },
  }
  return config
})
