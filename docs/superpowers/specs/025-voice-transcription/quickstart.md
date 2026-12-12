# 快速验证（025-voice-transcription）

**Date**: 2026-12-12 | **Plan**: [plan.md](./plan.md)

本文件只写**怎么验证**，不写实现。按三层推进：组件/单元 → 假麦克风 e2e → 真栈试点。
每层都给「跑什么命令」与「什么算过」；跑不了的如实记「未跑」（TDD-009）。

---

## 0. 前置

```bash
cd D:/project/study/openhive/openhive
bun install                 # 跑完必查 git diff --stat bun.lock 应为空
bun --version               # 1.4.4
```

- 本机无 docker / 无 nginx（`deploy-todo.md` D-08）⇒ 第 3 层只能在目标机执行。
- 浏览器基线 Chrome/Edge 100+；麦克风需要 HTTPS 或 `localhost`。

---

## 1. 单元 + 组件（不联网、不调模型）

```bash
# 受影响 package 内跑，禁止在仓库根跑 bun test
cd packages/session-ui && timeout 300 bun test src/v2/components/prompt-input
cd ../../packages/app && timeout 300 bun run test:unit && timeout 300 bun run test:components
cd ../../packages/opencode && timeout 300 bun test test/server/openhive   # 网关用例
```

**通过判据**

| 用例组 | 期望 |
|---|---|
| PCM | 48k 正弦 → 16k 后频率/幅度在容差内；40ms 帧恒为 1280 字节；Int16 小端 |
| 状态机 | 每条迁移恰好一次；重入被拒；过期 epoch 回调被丢 |
| 插入 | 光标处插入、一次撤销移除、空串跳过、组合态排队 |
| 预览带 | stable/volatile 分段；`aria-live` 只播 stable；finalizing 清空半成品 |
| 右栏 | 0 轮展开、≥1 轮收起为「常用」；菜单项与卡片一一对应 |
| 网关 | `X-User-Id=policeNo`；登录与 `/me` 键集合一致；`features.voice` fail-closed；`policeNo` 缺失 ⇒ 不签发语音字段/头/cookie；内部头下 uid 缺失/伪造 ⇒ 401，普通 `/me` 不因伪造 cookie 改判 |
| 安全 | 未登录 401、错误 Origin 403 的**前端映射文案**（真状态码在第 3 层） |

```bash
# 门禁（仓库根）
bun run lint
bun run typecheck
```

---

## 2. 假麦克风 e2e（真 Chromium，假 WS 后端）

```bash
cd packages/app
timeout 600 bunx playwright test --project=chromium-voice
```

`chromium-voice` 的启动参数：

```text
--use-fake-ui-for-media-stream
--use-fake-device-for-media-stream
```

新 project 必须同时在 `playwright.config.ts` 里配 `testMatch: /voice\/.*\.spec\.ts$/`
与 `testIgnore`，否则默认全目录匹配会与现有 `chromium` project 重复跑同一批用例。
判据：`bunx playwright test --project=chromium-voice --list` 只列出 `e2e/voice/*`。

WS 后端由 `page.routeWebSocket("/stt/ws/transcribe*")` 回放（不发真音频、不连 Python）。

**身份必须是「已登录 + 语音开」**：`bun run dev` 默认不启用鉴权网关，`/openhive/auth/me` 不会返回真实身份，
麦克风按钮就不会渲染。故语音 spec 在 `page.goto` 前、在 `mockOpenCodeServer` 之后
（Playwright 后注册的路由优先）补一条：

```ts
await page.route("**/openhive/auth/me", (route) =>
  route.fulfill({
    json: {
      id: "user-1", policeNo: "000001", name: "测试民警",
      isAdmin: false, mustChangePw: false, governance: [],
      features: { voice: true },
    },
  }),
)
```

关闭态用例把 `features.voice` 置 `false`（或整个 `features` 缺省）⇒ 按钮不渲染（FR-036）。
现有 e2e 无 auth 侧 mock 可复用（`e2e/utils/mock-server.ts` 对 `/openhive/*` 走 `route.fallback()`），
**不新建共享夹具**，两条用例文件内各自 mock 即可。

**场景与判据**

| # | 场景 | 判据 |
|---|---|---|
| 1 | 点麦克风 → 授权 → 预览带出现 | 预览带高 40px；`session-tools` 不在 DOM；按钮 `aria-pressed=true` |
| 2 | 回放 3 个 partial | 预览带文本 = stable+volatile；输入框内容/撤销栈不变 |
| 3 | 回放 2 个 final | 两段按序在光标处；插入后焦点在输入框；`Control+z` 一次只删最后一段；无标点/空格/自动发送 |
| 4 | 结束 → input_done → final + session.closed | 预览带消失、`session-tools` 回来；WS 收到 `input_done` |
| 5 | 点预览带右侧「取消」 | WS 关闭且**未收到** `input_done`；当前半成品丢弃、已插入保留；工具条恢复 |
| 6 | 回放 4429 / 关闭 1006 | 对应文案（i18n key）；无页面崩溃 |
| 7 | 0 轮 vs ≥1 轮 | `[data-slot="session-turns"]` 的 `clientHeight` 差 ≥70px（1280×800） |
| 8 | 录音前/中/后量输入框上沿 | 三者**相等**；录音中预览带 40px 且 `session-tools` 不在 DOM；结束后工具条恢复 |

> 几何必须真浏览器（`#005-32` happy-dom 零矩形）；撤销必须真 `execCommand`，组件测试不替代。

---

## 3. 真栈试点（目标机：Linux + docker + nginx）

### 3.1 外网准备（一次性）

```bash
# 1) 建镜像（上游 Dockerfile，固定 commit；不改源码）
git clone https://github.com/victoryangzhijie/stt-server
git -C stt-server checkout 9bd5e41ca54801695006f89eabba2f054f360516
docker build -f stt-server/deploy/Dockerfile -t openhive/stt-server:9bd5e41c stt-server

# 2) 下载模型（在有外网的机器）
docker run --rm -v "$PWD/models:/app/models" openhive/stt-server:9bd5e41c \
  python -c "from funasr import AutoModel; AutoModel(model='paraformer-zh-streaming', cache_dir='/app/models/funasr')"
# silero_vad.onnx 从官方仓库下载到 models/

# 3) 生成唯一哈希源：models.sha256 供容器入口逐文件校验；MODELS.md 只记来源/许可并引用它
(cd models && find . -type f -exec sha256sum {} \; | sed 's#  \./#  #' | sort) > models.sha256
# 仓库只有 models.sha256.example（格式样例），真实文件在本机模型目录旁生成

# 4) 导出/导入
docker save openhive/stt-server:9bd5e41c | gzip > stt-server-9bd5e41c.tar.gz
```

### 3.2 内网起栈

```bash
cd deploy/voice
cp .env.example .env            # 填 OPENHIVE_ORIGIN / OPENHIVE_UPSTREAM
mkdir -p secrets
install -m 600 /dev/null secrets/stt_internal_token.txt
openssl rand -hex 32 > secrets/stt_internal_token.txt   # 空/缺失会被 entrypoint 拒绝启动
docker compose up -d
docker compose ps               # stt-server 无端口映射；nginx 80/443
docker compose logs stt-server | head    # 应看到 entrypoint 校验通过后 exec stt-server
```

- 不需要派生镜像：stt-server 用上游镜像 + 挂载 `entrypoint.sh`（token 非空 + `models.sha256` 校验；
  真实 `models.sha256` 由 §3.1 第 3 步生成，仓库只有 `.example`）；
  nginx 用官方镜像 + 包装 `nginx/entrypoint.sh`（先 `export STT_INTERNAL_TOKEN` 再 exec 官方 entrypoint）。

### 3.3 状态码矩阵（第 1 层安全）

```bash
bash deploy/voice/check.sh
```

判据见 `contracts/nginx-security.md §6`（11 项：9 项安全矩阵 + 第 10 项握手频率 + 第 11 项既有
`/openhive/*` 路径转发无回归）。**本机无 nginx 时此步记「未跑」。**

### 3.4 真实听写与隔离

| 步骤 | 操作 | 通过判据 |
|---|---|---|
| 1 | 浏览器登录 → 点麦克风 → 说 10 秒普通话 | 预览带出字；结束后文字落进输入框 |
| 2 | 撤销一次 | 只删最后一段 |
| 3 | 第二标签页点麦克风 | 提示繁忙；第一路不中断 |
| 4 | `docker compose stop stt-server` | 聊天/文本输入/案件分析正常；麦克风提示不可用 |
| 5 | 内核 `OPENHIVE_VOICE_ENABLED=0` + 重启 + 刷新 | 按钮消失，其他零影响 |
| 6 | 再把 env 置 1 + 重启 + 刷新 | 按钮恢复 |
| 7 | `curl :8000/healthz`、`/readyz`（仅容器网络） | 200 / ready |
| 8 | 从别的主机直连 8000 | 失败 |
| 9 | 抽查 `/stt/` 审计 | 只有元数据，无 query/Cookie/文字；stt-server 容器无新增落盘文件、日志无转写文字 |

### 3.5 冒烟（5–10 路）

```bash
bun deploy/voice/smoke.ts --url wss://<域>/stt/ws/transcribe?model=paraformer-zh-streaming \
  --cookie "<登录 Cookie>" --connections 5 --seconds 30
```

判据：5 路均收到 `final`；`stt_audio_dropped_total` 增量 0；p95 定稿延迟记录在案。
20 路与 40 路属 M2（目标硬件），本机**不造假数据**。

### 3.6 M1 验收记录（2026-12-13 追加记录，本机）

> 本机是 Windows，**无 docker / 无 nginx**，也没有目标机与 5–10 名试点账号。因此 M1 的**运行期项全部记「未跑」**，
> 未跑原因与目标机命令写在「实际」列。本机只真跑了静态门禁与假麦克风 e2e；按 `LEARNINGS #003-03` 三类结论
> 据实记录，不写「预期通过」「应通过」。

**本机真跑结果（2026-12-13）**

| 命令 | 实得 |
|---|---|
| `bun deploy/voice/assert-assets.ts` | `全部通过：134 项静态断言`，退出码 0 |
| `sh -n deploy/voice/check.sh` | 无输出，退出码 0 |
| `bun deploy/voice/smoke.ts --dry` | 打印 dry-run 计划（5 路 / 10s / 1280 bytes，未读文件），退出码 0 |
| `bunx playwright test --project=chromium-voice --list` | `Total: 11 tests in 2 files`，退出码 0 |
| `E2E_BROWSER=<chromium-1234/chrome.exe> bunx playwright test --project=chromium-voice` | `11 passed (22.2s)`，退出码 0。**注意**：本机不设 `E2E_BROWSER` 时缺 `chromium_headless_shell-1217`，11 条全部在 `browserType.launch` 处失败——是浏览器版本对不上，不是用例缺陷（见 `deploy/voice/README.md §7`） |

**M1 验收项**

| 项 | 期望 | 实际 | 结论 |
|---|---|---|---|
| M1 前置：目标机 + 试点账号 | Linux + docker + nginx；5–10 名已登录试点账号与合法 Cookie | 本机 Windows，无 docker/nginx；无目标机、无试点账号 | 未跑 |
| `check.sh` 11 项矩阵（契约 §6） | 11 项逐项 PASS；第 4 项内部 4401 需人工/wscat 观测，第 11 项必须设 `KERNEL_URL` 实跑 PASS——两项的 SKIP 只代表未跑，**不计入全过**；退出码：全 PASS=0，存在 SKIP=2（未全过），任一 FAIL=1 | 本机只跑 `sh -n`（退出码 0）与静态断言（134 项全过）；11 项运行判据**未执行**。目标机命令：`bash deploy/voice/check.sh`（env 见 `deploy/voice/README.md §3`）。**第 7/8 项须在另一台主机设 `EXTERNAL_HOST=1`，第 10 项须显式设 `RATE_COOKIE_FILE`，否则记 SKIP；SKIP ⇒ 退出码 2，不计全过** | 未跑 |
| §3.4 真实听写与隔离 9 步 | 9 步全过（听写落字、撤销只删末段、第二路繁忙、停容器主业务正常、env=0/1 按钮消失/恢复、healthz/readyz、外机直连失败、审计仅元数据且无落盘/无文字） | 需已部署前门 + 浏览器麦克风 + 试点账号；本机无栈、无账号。目标机按 §3.4 表逐项执行 | 未跑 |
| 5 路冒烟（§3.5） | 5 路均收到 `final`；`stt_audio_dropped_total` 增量 0；p95 定稿延迟记录在案；退出码 0 | 本机只跑 `smoke.ts --dry`（退出码 0，仅打印计划）；真实 5 路未执行。目标机见 `deploy/voice/README.md §4` | 未跑 |
| 一级回滚：`OPENHIVE_VOICE_ENABLED=0` + 重启内核 + 刷新 | 麦克风按钮消失；文本输入/会话/案件分析零影响 | 需目标机内核重启。本机仅有假麦克风 e2e 覆盖「`features.voice=false` ⇒ 按钮不渲染」（属第 2 层，不是实栈回滚演练） | 未跑 |
| 二级回滚：`docker compose stop stt-server nginx` | 语音不可用；openhive 主业务（不经 nginx 时）正常 | 本机无 docker，无法停容器 | 未跑 |
| 三级回滚：切回应急直连 openhive 端口 | 语音消失、主业务恢复原路径 | 属上线前应急路径（FR-057）；本机无部署 | 未跑 |
| FR-030 抽检：容器无新增落盘文件、日志无转写文字 | 录音前后容器内无可疑新增文件；容器日志无本次转写文字；审计日志 8 列且无 query/Cookie | 本机无容器与日志。抽检命令见 §3.6.1，目标机执行 | 未跑 |
| CER 盲测 | 真实民警录音盲测 CER 达标 | 无真实民警录音 | 未跑 |
| 20 / 40 路压测 | 目标硬件（32 核 / 64GB）下 20/40 路稳定 | 本机无目标硬件；属 M2 | 未跑 |
| **M1 总结论** | 9 步 + 回滚全过；红：任一项失败即非 0 | 运行期项均未执行，不能判定 M1 通过 | 未跑 |

#### 3.6.1 FR-030 抽检命令（目标机，占位文本，不填真实转写）

```bash
cd deploy/voice

# ① 录音前在容器内打时间基线（以容器内时钟为准）
docker compose exec stt-server sh -c 'date +%s > /tmp/voice-accept-baseline'

# ② 浏览器完成 §3.4 第 1 步（说 10 秒普通话）并结束录音后，查“无新增落盘文件”
#    只查可写与临时目录；/app/models 是只读挂载，正常不应出现新文件。期望：无输出
docker compose exec stt-server sh -c \
  'find /app /tmp /dev/shm -type f -newer /tmp/voice-accept-baseline ! -path /tmp/voice-accept-baseline'

# ③ 日志无转写文字：用本次录音中的一句<转写片段占位>搜索。期望：无输出，grep 退出码 1
docker compose logs --no-color stt-server | grep -F '<本次录音的转写片段占位>'

# ④ 人工通读容器日志，确认只出现协议/会话元数据（如 session.opened、final 计数），无文字内容
docker compose logs --no-color stt-server | tail -n 200

# ⑤ 审计日志（§3.4 第 9 步 / check.sh 第 9 项）：8 列，且无 query、无 Cookie
awk -F'\t' 'NF != 8 { print NR": "NF" 列" }' logs/stt-access.log   # 期望：无输出
grep -F '?' logs/stt-access.log                                    # 期望：无输出（无 query）
grep -i 'cookie' logs/stt-access.log                               # 期望：无输出（无 Cookie）
```

---

## 4. 回滚演练

| 级别 | 操作 | 期望 |
|---|---|---|
| 一级 | env=0 + 重启内核 + 刷新 | 入口消失 |
| 二级 | `docker compose stop stt-server nginx` | 主业务正常（若已走 nginx，先切应急直连） |
| 三级 | 切回应急直连端口 | 语音消失、主业务恢复 |

---

## 5. 已知「跑不了」清单（交付时必须如实写）

| 项 | 原因 | 归属 |
|---|---|---|
| nginx 状态码矩阵 | 本机无 nginx/docker | 目标环境执行 |
| 20/40 路压测 | 无 32 核/64GB | M2 |
| CER 盲测 | 无真实民警录音 | 上线门禁 |
| HTTPS/Origin 实值 | 内网证书/DNS 未定 | 部署方 |
| openhive 容器化 | 前置任务未完成（D-08） | FR-064 |
