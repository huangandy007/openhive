# deploy/voice —— 语音同源前门部署与验收

浏览器只看到同源 HTTPS；stt-server 端口不暴露；身份只在 nginx 与内核之间流转。
本目录是 025-voice-transcription（US2）的部署资产与**验收工具**。

- **权威判据**：`docs/superpowers/specs/025-voice-transcription/contracts/nginx-security.md §6`
  （11 项状态码矩阵逐行定义，本文件只说明怎么跑，不另立判据）。
- 部署步骤：`docs/superpowers/specs/025-voice-transcription/quickstart.md §3`。
- 身份/Cookie 规则：`contracts/auth-me.md`；配置键与 env：`contracts/deployment-config.md`。

> **运行期项只能在目标机执行**（Linux + docker + nginx）。本机（Windows，无 docker/nginx）只跑
> 静态检查；11 项矩阵与真实冒烟一律记「未跑」，不得写成已覆盖。

---

## 1. 目录内容

| 文件 | 作用 | 运行位置 |
|---|---|---|
| `docker-compose.yaml` | stt-server（无宿主端口）+ nginx（80/443）；挂载 2pass 启动层 | 目标机 |
| `entrypoint.sh` | stt-server 入口：token 非空 + `models.sha256` 逐文件校验（配置 `spk_model` 时额外校验 cam++）→ exec 2pass 启动层 | 容器内 |
| `nginx/entrypoint.sh` | 包装 entrypoint：先导出 `STT_INTERNAL_TOKEN` 再 exec 官方入口 | 容器内 |
| `nginx/templates/voice.conf.template` | 同源前门：`/stt/` WS 握手 Origin 403 → 限流 → auth_request → WS 升级；`/stt/diarization/` 只读 GET 不设 Origin 403（浏览器同源 GET 不带 Origin），使用独立限流桶（不套 `/stt/` 单连接限流） | 容器内 |
| `stt/openhive.yaml` | 参考配置（025/030 静态断言保留；长会话已同步 10800；运行时以 `stt/2pass/configs/2pass.yaml` 为准） | 容器内 |
| `stt/2pass/` | 自定义两遍 STT 启动层（`stt_2pass.py` / `diarization.py` / `zh_numbers.py` / `configs/2pass.yaml`）与 Python 回归；含 cam++ 说话人分离 | 本机 / 容器内 |
| `models.sha256.example` | 哈希清单格式样例（含 cam++ 相对路径；真实文件目标机生成） | 目标机 |
| `assert-assets.ts` | 全部部署资产的静态断言（本机可跑） | 本机 / CI |
| `check.sh` | 11 项状态码矩阵（契约 §6） | **目标机** |
| `smoke.ts` | 5–10 路合成音频冒烟 | **目标机** |
| `.env.example` | compose 非敏感变量模板（Origin / Upstream / stt 端口） | 部署方填写 |
| `MODELS.md` | 模型来源/许可；只引用 `models.sha256`，不复制哈希 | 文档 |

`nginx/certs/`、`models/`、`models.sha256`、`secrets/`、`logs/` 由部署方在目标机生成，均不入 git。

自定义两遍 STT 启动层的唯一源在仓库 `deploy/voice/stt/2pass/`（原外层 `tools/stt-2pass` 已迁入）；
本机回归命令见 `docs/superpowers/specs/031-voice-speaker-segmentation/quickstart.md §2.3`。

### 1.1 2pass 启动层与说话人分离（031）

- 容器不派生新镜像、不改上游 `stt-server` 源码：compose 把 `./stt/2pass` 只读挂载到 `/app/2pass`，
  并把 `MODELSCOPE_CACHE` 指向 `/app/models`、`STT__LIMITS__MAX_SESSION_SECONDS` 设为 `"10800"`（≥2 小时验收）。
- 入口 `entrypoint.sh` 保持 token 非空与 `models.sha256` 逐文件校验；当 `2pass.yaml` 配置
  `spk_model: cam++` 时，还要求 cam++ 权重 `models/iic/speech_campplus_sv_zh-cn_16k-common/campplus_cn_common.bin`
  已列入 `models.sha256` 且校验通过，随后 exec：
  `python3 /app/2pass/stt_2pass.py --config /app/2pass/configs/2pass.yaml --host 0.0.0.0`。
- **cam++ 启动校验（硬闸门）**：默认 `2pass.yaml` 已配置 `spk_model: cam++`；若 cam++ 未列入
  `models.sha256`、模型文件缺失或哈希不符，入口直接拒绝启动（exit 非 0，ASR 整体不可用；
  容器 restart loop 是期望信号）。这是启动前校验失败，**不是**运行时 fail-open。
- **cam++ 运行时降级（校验通过之后）**：cam++（`speech_campplus_sv_zh-cn_16k-common`，约 27MB，
  Apache-2.0，CPU）按需懒加载，仅带 `diarizationSession` 的会话提取 192 维 embedding；只有运行时
  模型加载失败或单段提取失败才 fail-open（段保留、无 embedding），不影响 ASR final。
  `stt_2pass.load_speaker_model` 加载前会优先解析**本地模型目录**：`<MODELSCOPE_CACHE>/models/iic/
  speech_campplus_sv_zh-cn_16k-common`（或 `<MODELSCOPE_CACHE>/iic/...`；可用 `OPENHIVE_SPK_MODEL_DIR`
  显式覆盖），仅在本地目录不存在时回退到型号名 `cam++`（可能触发 ModelScope 解析）；本地目录存在时
  离线只读缓存下不依赖网络/缓存写入。来源/许可/路径见 [`MODELS.md`](./MODELS.md)；目标机容器内启动、
  离线只读缓存下 cam++ 实机加载与 `/stt/diarization/` 经 nginx 查询仍记「未跑（目标机）」。
- **混合说话人分离（2026-12-29，可选 fail-open）**：`2pass.yaml` 默认 `diarization_model: wespeaker`；
  启动层在每个 VAD 段上提取 WeSpeaker 滑窗 embedding（1500ms/500ms），查询时用 PLDA + VBx 聚类并
  结合 ASR token timestamp 按说话人切分文本，响应增加可选 `speakerDiarization`（前端优先消费，缺字段/失败
  回退既有 cam++ 聚类）。模型资产放在 `models/openhive-diarization/{wespeaker,plda}/`（来源/许可/路径见
  [`MODELS.md`](./MODELS.md)）；资产缺失或加载失败只禁用混合分离，不阻断启动/转写。
- 长会话与说话人分离的真实验收（2 小时连续录音 CPU 长时、真实样本归属）只能在目标机执行，
  按 `docs/superpowers/specs/031-voice-speaker-segmentation/quickstart.md §4` 记录；本机记「未跑（目标机）」。
- **nginx 说话人分离查询入口（031）**：`voice.conf.template` 在 `/stt/` 之前新增
  `location /stt/diarization/`，保留 `auth_request /_auth` / 内部 Bearer / `stt_meta` 审计，
  **不设 Origin 403**：浏览器同源 GET（`fetch(GET, { credentials: "same-origin" })`）**不发送 Origin**
  （只带 Referer），若套 Origin 门会导致生产所有查询恒 403；只读且已鉴权的查询不依赖 Origin。
  `/stt/` 的 WS 握手仍保留 Origin 403/auth_request/内部 Bearer/单连接限流。`/stt/diarization/`
  使用独立限流桶（`voice_diarization_conn` / `voice_diarization_req`）且**不套**
  `limit_conn voice_conn 1`：浏览器在 `session.closed` 后 WS 关闭握手可能尚未完成，查询不能因此
  与 WS 连接合并计数触发 429。
  本机仅静态断言；真实 nginx 运行期（`nginx -t` / 同源 GET 查询 / `check.sh` / 连接上限实测）
  记「未跑（目标机）」。目标机验证命令：

  ```bash
  docker compose exec nginx nginx -t          # 模板渲染后配置语法校验
  # 浏览器同源 GET 不带 Origin；合法 Cookie 期望 200/404（不是 403），无 Cookie 期望 401
  curl -sS -o /dev/null -w '%{http_code}\n' -H "Cookie: <会话>"
    https://<域>/stt/diarization/sessions/<sessionId>
  ```

---

## 2. 部署（摘要）

```bash
cd deploy/voice
cp .env.example .env                       # 填 OPENHIVE_ORIGIN / OPENHIVE_UPSTREAM
mkdir -p secrets nginx/certs
openssl rand -hex 32 > secrets/stt_internal_token.txt && chmod 600 secrets/stt_internal_token.txt
# nginx/certs/{server.crt,server.key} 由部署方放入
# models/ 与 models.sha256 按 quickstart §3.1 准备
docker compose up -d
docker compose ps                           # stt-server 无端口映射；nginx 80/443
curl -fsS https://<域>/openhive/auth/me -H "Cookie: <会话>"   # 200 且带 X-User-Id
```

内部 token **只**放 `secrets/stt_internal_token.txt`；不写 `.env`、不进 git、不打印。
模型来源与许可见 [`MODELS.md`](./MODELS.md)；哈希只以目标机 `models.sha256` 为准。

---

## 3. `check.sh` —— 11 项状态码矩阵（目标机执行）

```bash
export BASE_URL="https://openhive.example.police"
export COOKIE_FILE=/tmp/session-cookie.txt       # 合法会话 Cookie（含 openhive_uid）
export TOKEN_FILE=/run/secrets/stt_internal_token
export STT_HOST=stt-server STT_PORT=8000
export KERNEL_URL="http://172.17.0.1:4096"       # 第 11 项直连内核对比
bash deploy/voice/check.sh                        # 失败退出码非 0
```

| 输入（环境变量） | 默认 | 说明 |
|---|---|---|
| `BASE_URL` | `https://$OPENHIVE_HOST` | 同源前门地址；也可直接给完整 URL |
| `OPENHIVE_ORIGIN` | `BASE_URL` | 合法 Origin，必须与部署域精确一致 |
| `COOKIE_FILE` / `COOKIE` | 无 | 合法会话 Cookie（会话 + `openhive_uid`） |
| `RATE_COOKIE_FILE` | 无（**不回落** `COOKIE_FILE`） | **第 10 项专用账号**，必须显式设置且未产生其他流量；未设置 ⇒ 第 10 项 SKIP |
| `TOKEN_FILE` | `/run/secrets/stt_internal_token` | 仅第 4 项构造客户端 `Authorization` 用；不打印 |
| `EXTERNAL_HOST` | 无 | 设为 `1` 表示脚本在**另一台主机**运行；未设置 ⇒ 第 7/8 项 SKIP |
| `STT_HOST` / `STT_PORT` | `stt-server` / `8000` | 第 7/8 项的直连探测目标 |
| `KERNEL_URL` | `OPENHIVE_UPSTREAM` | 第 11 项直连内核；未设置则该项 SKIP |
| `PROBE_PATH` | `/openhive/categories` | 第 11 项抽查的既有只读 GET 路径 |
| `STT_ACCESS_LOG` | `./logs/stt-access.log` | 第 9 项审计日志 |
| `STT_LOG_FILE` | 无 | 第 1 项可选：检查无 `session.opened` |
| `KERNEL_ACCESS_LOG` | 无 | 第 2 项可选：检查无新增 `/openhive/auth/me` |

判据（与 `contracts/nginx-security.md §6` 一致，命令细节以该表为准）：

| # | 操作 | 期望 |
|---|---|---|
| 1 | 无 Cookie 的 WS 握手 | `401`；stt-server 日志无 `session.opened`（需 `STT_LOG_FILE`） |
| 2 | 非法 Origin + 合法 Cookie | `403`；内核无新增 `/openhive/auth/me`（需 `KERNEL_ACCESS_LOG`） |
| 3 | 合法 Origin + 合法 Cookie | `101` |
| 4 | 同上 + 客户端 `Authorization: Bearer wrong` | `101`（客户端 Bearer 被 nginx 覆盖）；**内部 4401 需 wscat/人工，脚本记 SKIP** |
| 5 | 同一 Cookie 并发两路 | 第二路握手 `429` |
| 6 | 伪造 `openhive_uid=deadbeef.0`，再连换 10 个随机 uid | 全部 `401`（内核验签失败） |
| 7 | 从另一台主机直连 `stt-server:8000` | 连接失败（未发布宿主端口） |
| 8 | 从另一台主机访问 `/metrics` | 连接失败（nginx 不转发） |
| 9 | 审计日志抽查 | 8 列，无 query、无 Cookie |
| 10 | 同一合法 Cookie 1 秒级连发 7 次握手 | 前 6 次 `101`、第 7 次 `429`；等 6 秒恢复 1 次 |
| 11 | 既有 `/openhive/*` 经 nginx vs 直连内核 | 状态码 / `content-type` / 响应体等价（FR-057/SC-016） |

注意事项：

- **第 10 项必须用未产流量的账号**（`RATE_COOKIE_FILE`），且必须**显式设置**：脚本不再回落 `COOKIE_FILE`——前序第 3/5 项会消耗同一账号的令牌桶，回落跑出的 429 不是限流证据。未设置时该项记 SKIP。
- 第 7/8 项只有**在另一台主机执行**才构成证据；须设 `EXTERNAL_HOST=1`，否则两项记 SKIP（同机探测不构成证据）。
- 第 4 项的 4401 观测需要 `wscat`（握手 HTTP 码看不到关闭码），脚本如实记 SKIP/未跑。
- 脚本不打印任何 token；所有 curl 带 `--max-time`；11 项逐项执行，失败不早停，最后汇总非 0。
- 第 11 项未提供 `KERNEL_URL` 时记 SKIP（未跑清单），不伪造成 PASS。

---

## 4. `smoke.ts` —— 5–10 路合成音频（目标机执行）

```bash
bun deploy/voice/smoke.ts --dry                  # 本机可跑：只打印计划，不连网
BASE_URL=https://openhive.example.police \
COOKIE_FILE=/tmp/cookies.txt N=5 SECONDS=10 \
bun deploy/voice/smoke.ts
```

- 输入：`BASE_URL`（或 `--url`）、`COOKIE_FILE`、`TOKEN_FILE`、`N`（默认 5，上限 10）、`SECONDS`（默认 10）。
- 音频：16 kHz / 单声道 / PCM16，40 ms 分片（1280 bytes），结束后发 `{"type":"input_done"}`。
- 输出：每路握手状态、首包延迟、断连码、发送帧数、final 数；汇总成功/限流/失败。
- **多路需要多账号**：网关按 `openhive_uid` 限「每用户 1 路」，同一账号并发第 2 路必然 429。
  `COOKIE_FILE` 每行一个账号；账号数少于连接数时，429 记为「限流（预期）」而非失败。
- 直连 stt-server 时由 `TOKEN_FILE` 构造 `Authorization`；经 nginx 时 Bearer 被网关覆盖，带 Cookie 即可。
- 审计口径：不打印音频、Cookie、token 与转写文字。合成音频可能不触发 VAD（`final=0` 只提示）；
  真实听写质量按 `quickstart.md §3.4` 人工验收。

---

## 5. 静态门禁与本机未跑清单

```bash
sh -n deploy/voice/check.sh
bun deploy/voice/assert-assets.ts
bun deploy/voice/smoke.ts --dry
```

本机（无 docker/nginx）实际执行且通过的只有上述静态项。以下运行期项记 **「未跑（目标机）」**：

| 项 | 原因 |
|---|---|
| `check.sh` 第 1–11 项的运行期结果 | 本机无 nginx/docker |
| `check.sh` 第 4 项内部 4401 观测 | 需 wscat/人工 |
| `smoke.ts` 真实 5–10 路 | 需目标机与多账号 |
| 真机听写 / 20/40 路压测 / CER | 见 `quickstart.md §5` |
| 2pass 容器内启动 / cam++ 模型校验 / 2 小时长会话（10800s） | 本机无 docker；需目标机模型与音频 |
| `/stt/diarization/sessions/{id}` 经 nginx 前门查询（同源 GET 无 Origin 不 403；`nginx -t`） | 本机无 nginx/docker；见 031 quickstart §4；静态断言与模板已改，运行期待目标机 |

---

## 6. 回滚

- 一级：内核 `OPENHIVE_VOICE_ENABLED=0` + 重启 → 按钮消失，其他零影响。
- 二级：`docker compose stop stt-server nginx` → 语音不可用。
- 三级：把流量切回应急直连 openhive 端口（上线前保留，FR-057）。

详见 `contracts/deployment-config.md §7`。

---

## 7. 验收与回滚（M1 清单）

> 本节是 [`quickstart.md §3.6`](../../docs/superpowers/specs/025-voice-transcription/quickstart.md)（2026-12-13 验收记录）的
> 入口清单；权威判据仍是 `contracts/nginx-security.md §6` 与 `contracts/deployment-config.md §7`，这里不另立判据。
> **运行期项只能在目标机执行**（Linux + docker + nginx，5–10 名试点账号）；本机（Windows，无 docker/nginx）
> 只跑静态项，下表运行期项一律记「未跑（目标机）」。不复制模型哈希，不写真实域名 / token。

**前置**：目标机 Linux + docker + nginx；5–10 名已登录试点账号（合法会话 Cookie，含 `openhive_uid`）；
真实麦克风，页面经 HTTPS 或 `localhost`。

### 7.1 9 步验收（同 `quickstart.md §3.4`）

| 步骤 | 操作 | 通过判据 |
|---|---|---|
| 1 | 浏览器登录 → 点麦克风 → 说 10 秒普通话 | 预览带出字；结束后文字落进输入框 |
| 2 | 撤销一次 | 只删最后一段 |
| 3 | 第二标签页点麦克风 | 提示繁忙；第一路不中断 |
| 4 | `docker compose stop stt-server` | 聊天 / 文本输入 / 案件分析正常；麦克风提示不可用 |
| 5 | 内核 `OPENHIVE_VOICE_ENABLED=0` + 重启 + 刷新 | 按钮消失，其他零影响 |
| 6 | 再把 env 置 1 + 重启 + 刷新 | 按钮恢复 |
| 7 | `curl :8000/healthz`、`/readyz`（仅容器网络） | 200 / ready |
| 8 | 从别的主机直连 8000 | 失败 |
| 9 | 抽查 `/stt/` 审计 | 只有元数据，无 query/Cookie/文字；stt-server 容器无新增落盘文件、日志无转写文字（FR-030，抽检命令见 `quickstart.md §3.6.1`） |

### 7.2 三级回滚

| 级别 | 操作 | 期望 |
|---|---|---|
| 一级（入口） | 内核 `OPENHIVE_VOICE_ENABLED=0` + 重启内核 + 刷新 | 麦克风按钮消失；其他功能零影响 |
| 二级（服务） | `docker compose stop stt-server nginx` | 语音不可用；主业务（不经 nginx 时）正常 |
| 三级（应急） | 把流量切回应急直连 openhive 端口 | 语音消失；主业务恢复原路径（上线前保留，FR-057） |

### 7.3 判据

- **红**：`check.sh` / `smoke.ts` 任一失败退出码非 0；9 步或回滚演练任一失败即 M1 不通过。
- **绿**：`check.sh` 11 项全 PASS（无 SKIP）、退出码 0——**第 11 项必须设 `KERNEL_URL` 实跑 PASS 才计绿；任一 SKIP ⇒ 退出码 2（不计入全过）**
  （契约 §6：第 11 项是回归门禁，未过不得上线，FR-057）；第 4 项内部 4401 需人工/wscat 观测，**不计入脚本自动全过**。
  退出码：全 PASS=0，存在 SKIP=2（未全过），任一 FAIL=1。
  另需 5 路冒烟成功（均收到 `final`、`stt_audio_dropped_total` 增量 0）＋ 9 步全过 ＋ 一级/二级回滚演练通过。
- **合成音频口径**：`smoke.ts` 用合成音频可能不触发 VAD（`final=0`）时仍 exit 0；这**不等同**绿判据满足，
  听写是否可用须以 §3.4 第 1 步的人工听写结果为准。

**本机实跑（2026-12-13，运行期项未跑）**：`bun deploy/voice/assert-assets.ts` 134 项全过；
`sh -n deploy/voice/check.sh`、`bun deploy/voice/smoke.ts --dry` 退出码 0；假麦克风 e2e
`E2E_BROWSER=<chromium-1234/chrome.exe> bunx playwright test --project=chromium-voice` = `11 passed`。
不设 `E2E_BROWSER` 时本机缺 `chromium_headless_shell-1217`，11 条都会在启动浏览器处失败——那是本机浏览器版本
对不上，不是用例缺陷；CI 不涉及此项。11 项矩阵、5 路冒烟、9 步与回滚演练均需在目标机执行。
