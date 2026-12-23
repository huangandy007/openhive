# @openhive/browser-bridge（028 本机助手）

运行在用户终端的绿色单文件助手：一次性配对码绑定账号 → 主动外连 openhive 服务端 WS → 执行浏览器读/填/写工具。
驱动本机浏览器既有登录态，不保存账号密码或强认证凭据；不提供通用 click / 任意 JS。

## 构建

```bash
cd packages/browser-bridge
bun run build   # bun build ./src/index.ts --compile --windows-hide-console --outfile dist/openhive-browser-bridge(.exe)
# --windows-hide-console：Windows 双击/开机自启不弹出黑色控制台窗口（静默后台运行）
```

## 启动与配对

- 正常启动：优先复用用户目录 `openhive-browser-bridge/bridge.json` 的 bridge token 重连；
- 首次/配对：`--pair <code>` → `OPENHIVE_BRIDGE_PAIR_CODE` → 可执行文件名中的
  `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`；
- 服务端基地址：显式 `--server <url>` → `OPENHIVE_BRIDGE_SERVER_URL` → 文件名内嵌 origin →
  已有 `bridge.json` 的 origin → 缺省 `http://127.0.0.1:4096`；
- 重装/换服务端：文件名 `-s-` origin 与旧 `bridge.json` 不同时优先用新配对码；旧绑定 4401
  自动清理陈旧 `bridge.json`，若文件名仍带配对码则即时重配一次；
- 浏览器驱动/调试端口（M0 可切换，避免占用/非调试浏览器冲突）：
  - `OPENHIVE_BRIDGE_DRIVER=auto|attach|owned`（缺省 `auto`：优先接管本机已开启 CDP 调试端口（默认 9222）的浏览器，端口不可用/被普通浏览器占用时回退 `owned` 专用 user-data-dir 独立浏览器（默认 9333）；`attach` 仅复用已有调试端口浏览器，连不上时尝试拉起；`owned` 仅用专用 profile 拉起）；
  - `OPENHIVE_BRIDGE_CDP_PORT=<1-65535>`（缺省 `9222`；最终探测地址 `http://127.0.0.1:<port>`）；
  - `OPENHIVE_BRIDGE_BROWSER_EXEC=<可执行文件路径>`（可选，显式指定 Edge/Chrome）。
- 开机自启：Windows 普通用户 best-effort 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
  （值名 `OpenHiveBrowserBridge`）；**仅编译后的单文件 exe 启用**——源码/开发运行（`bun src/index.ts`）
  跳过且不碰注册表（不会注册 bun.exe）；`--no-autostart` / `OPENHIVE_BRIDGE_NO_AUTOSTART=1` /
  `OPENHIVE_BRIDGE_AUTOSTART=0` 关闭并清理启动项；非 Windows 记录不支持。
- 升级/重装行为：新 exe 首次启动（包括复用已有 `bridge.json`）会 best-effort 覆盖 HKCU Run 值指向
  新 exe 路径（替换旧的 bun.exe/旧路径条目）；若旧绑定已失效（4401）则清理旧配置并按文件名配对码重配。

## 服务端部署要点

- 把编译产物路径写入 `OPENHIVE_BROWSER_BRIDGE_BIN`（下载端点据此流式下发）；
- 把仓库 `skills/browser-automation/` 拷贝到 `${OPENHIVE_SYSTEM_SKILLS_ROOT:-<assets>/system/skills}/browser-automation/`；
- `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 为总开关与 FR-024 模型合规部署门控（默认关闭）；
- 其余 env（快照/截图上限、配对 TTL、队列超时、PG broker、指标周期日志）与测试命令见
  `docs/superpowers/specs/028-browser-automation/quickstart.md`。

## 测试

```bash
cd packages/browser-bridge && timeout 180 bun test
```

测试使用既有 workspace 版本 `happy-dom` 真执行 `PAGE_SNAPSHOT_SCRIPT`（不新增第三方依赖），
其余均用可注入桩驱动/假传输，不启动真实浏览器或网络。
