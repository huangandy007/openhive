# 025 语音转写 · TDD 证据与 FR↔用例矩阵

**Date**: 2026-12-13 | **Worktree**: `D:\project\study\openhive\openhive\.claude\worktrees\025-voice-transcription` | **基线**: 分叉点 `c5bcdec81c`；修复波次基 `99874f3c3e`（本文件落盘时的 HEAD 是 `c5c4366983`，不是代码基线）

## 1. 目的、范围与纪律

- **目的**：补齐 spec `TDD-001`（每条 FR 至少一条自动化用例、用例名含 `FR-XXX`）与 `TDD-002/004`（红/绿/变异可复核）的追溯证据。
- **范围**：025 的 72 条 FR（FR-001–FR-072）；只补测试标题标签与证据文档，不改生产逻辑、不改断言行为。
- **纪律**：
  - 只记录**实际跑过**的命令与实得输出；本机跑不了的（目标机、压测、盲测、证书）按 `TDD-009` 记「未跑」。
  - 不为凑标签写空断言用例；找不到真实对应用例的 FR 进第 4 节例外清单。
  - 评审给出的行号仅作起点，本表按**内容**核对后取实际行号。
  - 本文件不复制红/绿/变异日志全文，只摘录可复核的结论与关键实得；原始记录见 `.superpowers/fix/fix-{1,2,3}-report.md`（该目录不入库）。

## 2. FR↔用例矩阵

> 类型：单测 / 组件 / e2e / 静态（`assert-assets.ts`）/ 运行期。  
> 「本次可复核结果」取自 2026-12-13 本 worktree 的门禁实跑：网关 53 pass、session-ui 33 pass、app 纯逻辑 131 pass（560 expect）、app 组件 162 pass、e2e 11 passed、assert-assets 134 项通过、typecheck EXIT 0。  
> 静态断言的「通过」指 `bun deploy/voice/assert-assets.ts` 的 134 项全过；运行期行为仍按「未跑」记录。

| FR | 实现位置 | 代表用例 / 静态断言（标题 + file:line） | 类型 | 本次可复核结果 | 备注 |
|---|---|---|---|---|---|
| FR-001 | `packages/app/src/ai-session/voice/voice-button.tsx`、`session-panel.tsx` | `[FR-001] en：idle 是 voice.button.label…` — `voice-button.test.tsx:204`；e2e `voice.spec.ts:211` | 组件 + e2e | 通过（162 pass / 11 passed） | aria-label / aria-pressed / 原生 button 可聚焦 |
| FR-002 | `voice/controller.ts` | `[FR-002][FR-003] idle → requesting_permission → connecting → recording：每一步副作用恰一次` — `controller.test.ts:306`；重入拒绝 `:392`/`:406` | 单测 | 通过（131 pass） | 先授权后建 WS；单页面单会话 |
| FR-003 | `voice/controller.ts`、`voice/support.ts`、`voice/pcm-worklet.js` | `[FR-003] idle → …每一步副作用恰一次` — `controller.test.ts:306`；`[FR-003] getUserMedia 把约束原样交给…` — `support.test.ts:147`；`[FR-003] 16kHz、40ms 一帧 = 640 samples = 1280 bytes` — `pcm-worklet.test.ts:54` | 单测 | 通过（131 pass） | 单声道 / AEC / NS / AGC；16k PCM16；40ms 1280B |
| FR-004 | `voice/pcm-worklet.js` | `[FR-004] 48k 正弦降到 16k…` — `pcm-worklet.test.ts:62`；44.1k 非整数倍 `:75` | 单测 | 通过（131 pass） | 节点内线性降采样，不以错误采样率上行 |
| FR-005 | `session-panel.tsx`、`voice/voice-preview-strip.tsx` | `FR-005/040：recording 时预览带占住 session-tools 的槽位…` — `session-panel.test.tsx:3372`；`[FR-001][FR-005] 场景 1…` — `voice.spec.ts:211` | 组件 + e2e | 通过（162 pass / 11 passed） | 40px、原地替换、不新增常驻区域 |
| FR-006 | `voice/voice-preview-strip.tsx` | `[FR-006] recording：两段各渲染各的…` — `voice-preview-strip.test.tsx:130`；自动滚动 `:184` | 组件 | 通过（162 pass） | 红点 / 计时 / stable / volatile |
| FR-007 | `voice/voice-preview-strip.tsx` | `[FR-007] 恰有一个 polite 播报区…` — `voice-preview-strip.test.tsx:153` | 组件 | 通过（162 pass） | `aria-live=polite` 只播 stable |
| FR-008 | `voice/controller.ts` | `[FR-008] partial 更新预览；重复/乱序 seq 丢弃` — `controller.test.ts:539`；`[FR-008] 场景 2…` — `voice.spec.ts:239` | 单测 + e2e | 通过（131 pass / 11 passed） | partial 不写输入框、不动撤销栈 |
| FR-009 | `voice/controller.ts`、`session-panel.tsx` | `[FR-009] recording 时 toggle → finalizing…` — `controller.test.ts:420`；`FR-009：finalizing 清空半成品…` — `session-panel.test.tsx:3403`；`[FR-009] 场景 4…` — `voice.spec.ts:324` | 单测 + 组件 + e2e | 通过（131 / 162 / 11） | input_done、正在定稿、不显示旧半成品 |
| FR-010 | `session-ui/.../prompt-input/insert.ts`、`voice/insert-queue.ts`、`session-panel.tsx` | `[FR-010] 语音路径（insertText）成功后在光标处建立撤销边界…` — `insert.test.ts:169`；`[FR-010] T009：final 落到 onEditor 捕获的编辑器…` — `session-panel.test.tsx:3517`；`[FR-010][FR-011] 场景 3a` — `voice.spec.ts:259`；`场景 3b`（标题已含 FR-010）— `:288` | 单测 + 组件 + e2e | 通过（33 / 162 / 11） | 光标处、顺序、逐段可撤销、焦点回输入框、不自动发送 |
| FR-011 | `insert.ts`、`voice/insert-queue.ts` | `[FR-011] final 立即按原文插入一次…` — `controller.test.ts:558`；`[FR-010][FR-011] 场景 3a` — `voice.spec.ts:259` | 单测 + e2e | 通过（131 / 11） | 原文逐字相等，不补标点/空格 |
| FR-012 | `voice/controller.ts`、`session-panel.tsx` | `[FR-012] 取消接缝①：预览带右侧取消…` — `session-panel.test.tsx:3437`；`[FR-012] cancel 不发 input_done…` — `controller.test.ts:705`；`[FR-012] 场景 5…` — `voice.spec.ts:348` | 单测 + 组件 + e2e | 通过（131 / 162 / 11） | 关 WS、不发 input_done、已插入保留、工具条恢复 |
| FR-013 | `voice/controller.ts` | `[FR-013] bufferedAmount > 64KB 时丢帧，计数递增…` — `controller.test.ts:500` | 单测 | 通过（131 pass） | 阈值处仍发送，计数递增 |
| FR-014 | `voice/controller.ts` | `[FR-014] dispose() 与错误路径共用释放…` — `controller.test.ts:1261`；cancel 释放 `:705` | 单测 | 通过（131 pass） | track / AudioContext / WS 全释放 |
| FR-015 | `voice/controller.ts` | `[FR-015] stabilized / speech_start / speech_end：各记 1 条…` — `controller.test.ts:669`；非法 JSON/非对象/未知 type 同组 `:637`/`:653`/`:687` | 单测 | 通过（131 pass） | 忽略并记 debug，不插入、不迁移 |
| FR-016 | `packages/app/src/i18n/{zh,en}.ts`、`voice-button.tsx` | `[FR-016] en / zh 键集合一致…` — `voice.test.ts:34`；13 key `:38` | 单测 | 通过（131 pass） | `voice.*` 不硬编码；快捷键走命令面板（既有 021 契约） |
| FR-017 | `voice/controller.ts`（`buildWsUrl`） | `[FR-017] https 页面 ⇒ wss:// 同源地址` — `controller.test.ts:1136`；http `:1151` | 单测 | 通过（131 pass） | 只走同源 `/stt/ws/transcribe`；e2e 也断言 WS URL |
| FR-018 | `deploy/voice/nginx/templates/voice.conf.template` | `[FR-018] /stt/ auth_request /_auth` — `assert-assets.ts:303` | 静态 | 通过（134 项） | 未登录 401 由 `auth_request` 保证；运行期矩阵未跑 |
| FR-019 | `voice.conf.template` | `[FR-019] /stt/ 在 rewrite 阶段先判 Origin…403` — `assert-assets.ts:295` | 静态 | 通过（134 项） | Origin 403 先于鉴权子请求 |
| FR-020 | `packages/opencode/src/server/openhive/gateway.ts`、`voice.conf.template` | `FR-020 /me 下发 X-User-Id 且值为 policeNo…` — `openhive-gateway.test.ts:605`；`[FR-020] /_auth 转发到 ${OPENHIVE_UPSTREAM}/openhive/auth/me` — `assert-assets.ts:278` | 单测 + 静态 | 通过（网关 53 / 134 项） | 拿不到 uid 则 401 |
| FR-021 | `voice.conf.template`、`docker-compose.yaml`、`entrypoint.sh` | `[FR-021] /stt/ 注入内部 Bearer（覆盖客户端值）` — `assert-assets.ts:317`；secret 挂载 `:146` | 静态 | 通过（134 项） | token 来自 compose secret，浏览器不可见 |
| FR-022 | 固定镜像 stt-server、`entrypoint.sh` | `[FR-022] token 为空则拒绝启动` — `assert-assets.ts:391`；不硬编码 auth `:207` | 静态 | 通过（134 项） | stt-server 源码不修改（FR-043） |
| FR-023 | `voice.conf.template`、`gateway.ts` | `[FR-023] /stt/ limit_conn voice_conn 1` — `assert-assets.ts:297`；`FR-023 openhive_uid 确定性与属性…` — `openhive-gateway.test.ts:682` | 静态 + 单测 | 通过（134 项 / 网关 53） | 同用户第二路 429/4429，不排队 |
| FR-024 | `voice.conf.template` | `[FR-024] limit_req_zone … rate=10r/m` — `assert-assets.ts:256`；burst `:299` | 静态 | 通过（134 项） | 默认 10 次/分钟，按握手计 |
| FR-025 | `voice/controller.ts`、`deploy/voice/stt/openhive.yaml` | `[FR-025] error.session_timeout → idle/voice.error.sessionTimeout…` — `controller.test.ts:883`；4408 `:989`；`[FR-025] limits.max_session_seconds = 300` — `assert-assets.ts:198` | 单测 + 静态 | 通过（131 pass / 134 项） | 超时提示、已插入 final 保留 |
| FR-026 | `deploy/voice/docker-compose.yaml` | `[FR-026][FR-058] stt-server 段内不写 ports:…` — `assert-assets.ts:145` | 静态 | 通过（134 项） | 不发布宿主端口 |
| FR-027 | `voice.conf.template` | `[FR-027] 定义 log_format stt_meta` — `assert-assets.ts:260`；8 列元数据模板见模板文件 | 静态 | 通过（134 项） | 不记录音频/转写/query 业务信息 |
| FR-028 | 部署侧 HTTPS/证书 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：需单位内网 CA 或自签证书；HSTS 由部署方决定 |
| FR-029 | `gateway.ts`、`voice.conf.template` | `[FR-029] 登录成功：下发 httpOnly 会话 Cookie…SameSite=Lax` — `openhive-gateway.test.ts:224` | 单测 | 通过（网关 53） | Cookie `SameSite=Lax` 与 Origin 校验同时生效 |
| FR-030 | stt-server 进程内存 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：目标机容器落盘/日志抽检（quickstart §3.6） |
| FR-031 | `voice/controller.ts` | `麦克风被拒 → idle(voice.error.permission) 恰一次…（FR-031）` — `controller.test.ts:343` | 单测 | 通过（131 pass） | 再次 toggle 重新发起，不重复弹系统框 |
| FR-032 | `voice/controller.ts` | `connecting 3s 握手超时 → idle(voice.error.busy)…（FR-032）` — `controller.test.ts:360`；`[FR-032] 场景 6a…` — `voice.spec.ts:372` | 单测 + e2e | 通过（131 / 11） | 401 提示 auth；429/4429 提示 busy 且允许重试 |
| FR-033 | `voice/controller.ts` | `[FR-033] recording 时 WS 断开（无 session.closed）→ error…` — `controller.test.ts:467` | 单测 | 通过（131 pass） | 丢弃半成品；键盘输入不受影响 |
| FR-034 | `voice/support.ts`、`voice-button.tsx` | `[FR-034] AudioContext 缺 audioWorklet ⇒ false…` — `support.test.ts:60`；控制台原因只提示一次 `:210` | 单测 | 通过（131 pass） | 低于基线不渲染按钮并给原因 |
| FR-035 | 页面主业务隔离 | `[FR-035] 场景 6b：1011 模拟异常断开…页面不崩` — `voice.spec.ts:394`；pageerror 断言为空 | e2e | 通过（11 passed） | 真栈停 stt 容器未跑；e2e 只证明前端不崩 |
| FR-036 | `gateway.ts`、`packages/app/src/auth/gateway.ts`、`voice-button.tsx` | `FR-036 features.voice 随 OPENHIVE_VOICE_ENABLED 开/关…` — `openhive-gateway.test.ts:643`；`[FR-036] features 缺失 ⇒ { voice: false }…` — `auth/gateway.test.ts:360`；`[FR-036] available=false ⇒ 连 button 都没有` — `voice-button.test.tsx:125` | 单测 + 组件 | 通过（网关 53 / 131 / 162） | 运行时开关，关闭后按钮不渲染 |
| FR-037 | `session-panel.tsx` | `[FR-037] 0 轮（新会话）⇒ 照旧渲染常用卡片行…` — `session-panel.test.tsx:1341`；≥1 轮改「常用」菜单 `:1350` | 组件 | 通过（162 pass） | 0 轮展开、有消息收起 |
| FR-038 | 后续增量 | 无 | — | **范围外** | 例外：铃铛+角标属后续增量，MUST NOT 阻塞 MVP |
| FR-039 | 后续增量 | 无 | — | **范围外** | 例外：新建/改名/导出/删除收进 `⋯` 属后续增量 |
| FR-040 | `session-panel.tsx` | `FR-005/040：recording 时预览带占住 session-tools 的槽位…` — `session-panel.test.tsx:3372`；`[FR-040] 用例 B：录音前/中/后输入框上沿相等…` — `voice-geometry.spec.ts:344` | 组件 + e2e | 通过（162 / 11） | 输入框上沿 A1=A2=A3，无残留节点 |
| FR-041 | `session-panel.tsx`、布局 | `[FR-041][FR-042] 用例 A：0 轮 vs ≥1 轮消息区净增 ≥70px…` — `voice-geometry.spec.ts:298` | e2e | 通过（11 passed） | 实测 H0=409 / H1=489，净增 80px |
| FR-042 | `session-panel.tsx` | `[FR-041][FR-042] 用例 A…021 快捷条两态都可点` — `voice-geometry.spec.ts:298` | e2e | 通过（11 passed） | 输入区锚点不移动；021 快捷条保留 |
| FR-043 | `deploy/voice/docker-compose.yaml` | `[FR-043] 镜像为 openhive/stt-server:9bd5e41c` — `assert-assets.ts:150` | 静态 | 通过（134 项） | 固定 commit；第一版不改 stt-server 源码 |
| FR-044 | stt-server / 模型 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：普通话与警用专名识别质量需真实录音 |
| FR-045 | 后端选型盲测 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：50–100 句盲测是上线门禁，无脱敏样本 |
| FR-046 | stt-server 运行配置 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：CPU 推理需目标机运行核验 |
| FR-047 | stt-server | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：无状态/不连 PG·MinIO 需运行期核验 |
| FR-048 | `models.sha256.example`、`MODELS.md`、`entrypoint.sh` | `[FR-048] 引用唯一哈希源 models.sha256` — `assert-assets.ts:586`；真实哈希不入仓 `:339`/`:333` | 静态 | 通过（134 项） | 只读卷挂载、离线准备；生产启动不联网 |
| FR-049 | `deploy/voice/stt/openhive.yaml` | `[FR-049][FR-053] limits.max_sessions = 24` — `assert-assets.ts:197` | 静态 | 通过（134 项，配置） | 达上限立即 429 的行为需压测，未跑 |
| FR-050 | `stt/openhive.yaml` | `[FR-050] limits.audio_queue_chunks = 64` / `limits.audio_overflow_policy = drop_oldest` — `assert-assets.ts:199`/`:200` | 静态 | 通过（134 项，配置） | `stt_audio_dropped_total` 可见性需运行期 |
| FR-051 | `stt/openhive.yaml` | `[FR-051] vad.kind = silero` 等 — `assert-assets.ts:184`–`:189` | 静态 | 通过（134 项，配置） | 断句默认 pre_roll 300 / min_silence 500 / max_utterance 30000 |
| FR-052 | `stt/openhive.yaml` | `[FR-052] backends.funasr.options.pool_workers = 16` — `assert-assets.ts:194` | 静态 | 通过（134 项，配置） | 32 核起步；不让每路流开满线程 |
| FR-053 | `stt/openhive.yaml` | `[FR-049][FR-053] limits.max_sessions = 24` — `assert-assets.ts:197` | 静态 | 通过（134 项，配置） | 24 是起步配置，拐点需压测 |
| FR-054 | compose / nginx upstream | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：扩容需目标机加副本并改 upstream |
| FR-055 | 压测 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：无 32 核/64GB 目标硬件；10/20/30/40 路未跑 |
| FR-056 | 延迟验收 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：p95 需目标机多账号实测 |
| FR-057 | `deploy/voice/check.sh` | 无自动化用例（11 项运行期矩阵未跑） | 运行期 | **未跑（TDD-009）** | 例外：本机无 docker/nginx；目标机执行 |
| FR-058 | `docker-compose.yaml`、`voice.conf.template` | `[FR-026][FR-058] stt-server 段内不写 ports:…` — `assert-assets.ts:145`；nginx 段 `:163` | 静态 | 通过（134 项） | 独立 compose + 共享外部网络；同机部署 |
| FR-059 | `.env.example`、`entrypoint.sh` | `[FR-059] 不含 STT_INTERNAL_TOKEN= 赋值…` — `assert-assets.ts:579`；secret 读取 `:374` | 静态 | 通过（134 项，secret 部分） | 离线镜像导入/模型一致性需目标机 |
| FR-060 | stt-server `healthz`/`readyz` | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：需目标机起容器验证 |
| FR-061 | `voice.conf.template` | `[FR-061] 不配置 location /metrics` — `assert-assets.ts:236` | 静态 | 通过（134 项） | `/metrics` 只经内部网络 |
| FR-062 | 告警建议 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：告警需监控平台接入 |
| FR-063 | 回滚开关 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：运行时关入口/停容器需目标机演练；前端侧由 FR-036 覆盖 |
| FR-064 | openhive 容器化前置 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：容器化是独立前置任务，不是本 feature 交付物 |
| FR-065 | `voice/insert-queue.ts` | `[FR-065] 空串跳过：不入队、不插入、不提示…` — `insert-queue.test.ts:139`；`[FR-011] final 立即按原文插入一次；空串/纯空白/缺字段跳过` — `controller.test.ts:558` | 单测 | 通过（131 pass） | 不改输入框与撤销栈 |
| FR-066 | `voice/controller.ts` | `[FR-066] cancel 后到达的 final 被 epoch 丢弃` — `controller.test.ts:593`；旧 epoch `:605` | 单测 | 通过（131 pass） | 超时前已插入 final 保留 |
| FR-067 | `voice/insert-queue.ts`、`session-panel.tsx` | `[FR-067] 组合态 ⇒ 暂缓…` — `insert-queue.test.ts:77`；`FR-067：组合态期间不插入…` — `session-panel.test.tsx:3542` | 单测 + 组件 | 通过（131 / 162） | `compositionend` 后按到达顺序插入 |
| FR-068 | `voice/controller.ts` | `recording 中 track.ended → error/voice.error.network…（FR-068）` — `controller.test.ts:1168` | 单测 | 通过（131 pass） | 释放资源并提示，不静默继续 |
| FR-069 | `voice/controller.ts` | `recording 中 hidden + AudioContext 挂起 → error…（FR-069）` — `controller.test.ts:1207` | 单测 | 通过（131 pass） | 明确提示；已插入 final 保留 |
| FR-070 | `voice/insert-queue.ts` | `[FR-070] 插入失败 ⇒ 保留该段与后续段…` — `insert-queue.test.ts:95` | 单测 | 通过（131 pass） | 失败段保留并可重试；界面复制出口仍为已知缺口 |
| FR-071 | `voice.conf.template` | `[FR-071] /stt/ proxy_read_timeout 300s（半开兜底）` — `assert-assets.ts:319` | 静态 | 通过（134 项） | WS 断开/服务端超时清理路径需运行期 |
| FR-072 | M1 验收 | 无自动化用例 | 运行期 | **未跑（TDD-009）** | 例外：US1+US2+US3、真实 FunASR、5–10 路冒烟、1–5 名试点 |

**计数**：72 条 FR 中，有代表用例或静态断言 **55 条**；例外 **17 条**（FR-028、FR-030、FR-038、FR-039、FR-044、FR-045、FR-046、FR-047、FR-054、FR-055、FR-056、FR-057、FR-060、FR-062、FR-063、FR-064、FR-072）。

## 3. 变异证据

### 3.1 `fix-1` / `fix-2` / `fix-3` 实测记录

| 组 | 拆改哪一处 | 变红的用例 | 实得（据报告摘录） |
|---|---|---|---|
| fix-1 A | `support.ts` 的 `else if (!暴露AudioWorklet(...))` 改为 `else if (false && ...)` | `AudioContext 缺 audioWorklet ⇒ false` | `Expected: false / Received: true`；15 pass / 1 fail |
| fix-1 A | `console.debug(...)` 改为 `void 缺` | `连续两次调用只记 1 次 console.debug…` | `Expected number of calls: 1 / Received number of calls: 0`；15 pass / 1 fail |
| fix-1 B | 非法 JSON 的 `console.debug` 改为 `void 0` | `非法 JSON：记 1 条原因日志…` | 52 pass / 1 fail |
| fix-1 B | 非对象的 `console.debug` 改为 `void 0` | `非对象（数组）：记 1 条原因日志…` | 52 pass / 1 fail |
| fix-1 B | 未知 type 的 `console.debug` 改为 `void 0` | `stabilized / speech_start / speech_end…` + `未知 type…` | 51 pass / 2 fail |
| fix-1 C | `pcm-worklet.js` 的 residual 合并改为 `const merged = pcm` | `3+2 个 128-sample 量子 ⇒ 1 帧 1280B…` | `Expected: 1 / Received: 0`；15 pass / 1 fail |
| fix-1 C | `postMessage(frame.buffer, [frame.buffer])` 去掉 transfer | 同上 | `Expected: true / Received: false`；15 pass / 1 fail |
| fix-2 A | `controller.ts` 的 `noiseSuppression: true` 改为 `false` | `idle → requesting_permission → connecting → recording：每一步副作用恰一次` | 采集参数 diff：`- noiseSuppression: true / + noiseSuppression: false`；1 fail |
| fix-2 B | `gateway.ts` 的 `features?.voice === true` 改为 `!== false` | `features 缺失 ⇒ 明确给 { voice: false }…` | `- "voice": false / + "voice": true`；1 fail |
| fix-2 C-1（对照） | `zh.ts` 的 `voice.error.busy` 值末尾加「啊」 | e2e busy 场景 `voice.spec.ts:372` | `1 passed (15.5s)`；**绿是预期**（期望值随词典走） |
| fix-2 C-2 | `voice-button.tsx` 的 idle 分支 key 改为 `voice.preview.listening` | e2e 场景 1 `voice.spec.ts:211` | `expect(locator).toBeVisible() failed … element(s) not found`；1 failed |
| fix-2 D1 | 删掉 `connect` catch 里的 429 分支，只留 `fail(VOICE_ERROR.network)` | `异常带 status=429 ⇒ idle/voice.error.rateLimited…` | `- "phase": "idle" / + "error": "voice.error.network" + "phase": "error"`；1 fail |
| fix-2 D2 | `url.protocol` 三元改为恒 `"ws:"` | `https 页面 ⇒ wss:// 同源地址` | `Expected: true / Received: false`；1 fail |
| fix-3 A | 删掉 `check.sh` 的 SKIP 闸，恢复无条件 `printf … && exit 0` | assert-assets 3 条：含 SKIP 闸 / 闸内 `exit 2` / 通过文案在闸后 | assert-assets `EXIT=1`，3 条红；还原后 134 项全过 `EXIT=0` |

### 3.2 评审期已验证的 6 条

> 下列 6 条由评审期确认「拆掉即红」。现有报告中只有「删撤销边界」留有逐字输出；其余 5 条**未留存逐字输出**，本表不补写，按 `TDD-009` 只记结论。

| 拆改哪一处 | 应变红的用例 | 实得 / 证据状态 |
|---|---|---|
| 删 `insert.ts` 的 `建立撤销边界` | e2e `场景 3b`（标题已含 FR-010） | `Expected "前缀第一段" / Received "前缀"`（`run-report.md §3`） |
| 删 `controller.ts` 停止采集（stop track） | FR-014 `dispose() 与错误路径共用释放…` / FR-012 cancel 用例 | 评审期确认红；逐字输出未留存 |
| 删 `controller.ts` 对 `session.closed` 的收尾处理 | FR-009 `recording 时 toggle → finalizing…` / `finalizing 收到 1000 → idle` | 评审期确认红；逐字输出未留存 |
| 让 `insert-queue.ts` 在插入失败时丢弃该段 | FR-070 `插入失败 ⇒ 保留该段与后续段…` | 评审期确认红；逐字输出未留存 |
| 改坏 nginx 限流键（不再用 `$cookie_openhive_uid`） | FR-023 `[FR-023] /stt/ limit_conn voice_conn 1` / 网关计数闸用例 | 评审期确认红；`run-report.md §4` 另记「把计数闸改成取第一个 ⇒ 2 条用例红（Expected 401 / Received 200）」 |
| 把 `features.voice` 的布尔判定改成字符串/truthy | FR-036 `features 缺失 ⇒ { voice: false }…` / `{voice:"yes"}（字符串）⇒ false…` | 评审期确认红；逐字输出未留存（fix-2 B 另留 `=== true → !== false` 的逐字输出） |

## 4. 例外清单（无自动化用例）

| FR | 原因 | TDD-009 口径 |
|---|---|---|
| FR-028 | 需要 HTTPS 安全上下文、单位内网 CA 或自签证书；本机与 e2e 都是 `localhost`/HTTP | 未跑；由目标机部署验收记录证书与 HSTS 策略 |
| FR-030 | 「音频只存在于 stt-server 进程内存」只能在目标机容器内做落盘/日志抽检 | 未跑；按 `quickstart.md §3.6`/`deploy/voice/README.md §3` 在目标机执行 |
| FR-038 | 提醒入口降级为铃铛+角标是明确的**后续增量**，MUST NOT 阻塞 MVP | 范围外；MVP 保留现状 |
| FR-039 | 新建/改名/导出/删除收进 `⋯` 菜单是明确的**后续增量**，MUST NOT 阻塞 MVP | 范围外；MVP 保留现状 |
| FR-044 | 识别效果依赖真实普通话/警用专名录音与模型，单测只能用合成文本 | 未跑；由试点与盲测记录 |
| FR-045 | 50–100 句脱敏真实民警录音盲测是**上线门禁**，仓库无样本 | 未跑；CER >20% 时暂缓正式推广 |
| FR-046 | CPU 推理需在目标机核验运行配置与实际占用 | 未跑；目标机验收 |
| FR-047 | stt-server 无状态/不连 PG·MinIO/AI 算力服务器需运行期核验 | 未跑；目标机网络与进程检查 |
| FR-054 | 扩容（加副本 + 更新 nginx upstream）需目标机多实例 | 未跑；M2 验收 |
| FR-055 | 10/20/30/40 路压测需 32 核/64GB 目标硬件 | 未跑；M2 验收 |
| FR-056 | p95 延迟以客户端可观察点为准，需目标机多账号 | 未跑；M2 验收 |
| FR-057 | `check.sh` 11 项运行期矩阵需 docker/nginx 与真实前门；本机无 | 未跑；目标机执行并回填 `quickstart.md §3.6` |
| FR-060 | `healthz`/`readyz` 需起容器并制造模型缺失/校验失败 | 未跑；目标机验收 |
| FR-062 | 告警需监控平台接入与持续时间窗口 | 未跑；运维验收 |
| FR-063 | 运行时一键关闭入口/停 nginx·stt-server 的回滚演练需目标机 | 未跑；§4 回滚演练 |
| FR-064 | openhive 容器化是独立前置任务，本 feature 明确不把它当交付物 | 范围外；容器化完成前不进入语音栈上线 |
| FR-072 | M1 单机试点需真实 FunASR、nginx+HTTPS、5–10 路冒烟与 1–5 名试点用户 | 未跑；M1 试点验收 |

## 5. 复跑命令（本机实测）

```bash
# 1) 网关（packages/opencode）
cd packages/opencode && timeout 400 bun test test/server/openhive-gateway.test.ts
# 实得：53 pass / 0 fail / 153 expect / 71.83s

# 2) session-ui 插入单点
cd packages/session-ui && timeout 300 bun test src/v2/components/prompt-input
# 实得：33 pass / 0 fail / 105 expect

# 3) app 纯逻辑（voice + i18n + auth）
cd packages/app && timeout 300 bun test --conditions=solid \
  --path-ignore-patterns="**/*.test.tsx" --preload ./happydom.ts \
  src/ai-session/voice src/i18n/voice.test.ts src/auth/gateway.test.ts
# 实得（收口后复跑）：131 pass / 0 fail / 560 expect / 6 files

# 4) app 组件（session-panel + 麦克风按钮 + 预览带）
cd packages/app && timeout 300 bun test --conditions=browser \
  --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/ai-session/session-panel.test.tsx \
  src/ai-session/voice/voice-button.test.tsx \
  src/ai-session/voice/voice-preview-strip.test.tsx
# 实得：162 pass / 0 fail / 427 expect / 3 files

# 5) 假麦克风 e2e
cd packages/app && E2E_BROWSER="C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe" \
  PLAYWRIGHT_PORT=3011 timeout 600 bunx playwright test --project=chromium-voice
# 实得（收口后复跑）：11 passed (33.0s)；日志中的 ECONNREFUSED 127.0.0.1:4096 是各 spec 自己 mock 后端的既有噪声

# 6) 部署静态断言
timeout 120 bun deploy/voice/assert-assets.ts
# 实得：全部通过：134 项静态断言，EXIT=0
# 运行期 11 项矩阵本机无 docker/nginx，未跑

# 附加：app typecheck
cd packages/app && timeout 300 bun run typecheck
# 实得：$ tsgo -b，EXIT=0
```

## 6. 已知缺口与说明

- e2e 使用 Playwright `routeWebSocket` 假后端 + mock `/openhive/auth/me`，只验证前端契约；真网关 cookie/`openhive_uid` → nginx `_auth` → WS 升级 → 真 STT 协议无自动化证据（目标机人工/冒烟）。收口后 e2e 已额外断言**二进制音频帧真的上行**（首帧 `byteLength === 1280`），但帧内容是假麦克风信号，不证明 STT 识别质量。
- FR-070 的「保留文字并可复制」已有队列保留与提示文案，但界面暂无复制出口；按终审裁定 park 为后续增强。
- FR-049/050/051/052/053/058/059/061 的「通过」是**静态配置/资产断言**，不等于运行期行为已覆盖；行为项仍见例外清单或备注。

## 7. 收口修复（2026-12-13，评审 I-1 / I-2 与 Minor）

### 7.1 e2e 二进制帧断言挖出真实缺陷（Critical）

- **现象**：给 e2e 假后端加「记录二进制帧」后，场景 1 在真 Chromium 里等 15s 收不到任何帧：
  `expect(received).toBe(expected) // Expected: 1280 / Received: undefined / Timeout 15000ms exceeded`。
- **根因（实测）**：`controller.ts` 的 `startCapture` 建了 `createMediaStreamSource(media)`，但只做了
  `node.connect(audio.destination)`，**从未 `source.connect(node)`**。录音图不闭环，AudioWorklet
  的 `process()` 永远拿不到输入——UI 能进 recording，但一个音频字节都不上行。此前单测只断言
  worklet 节点连了 destination，没断言源节点连了 worklet，故全绿。
- **修复**：补 `source.connect(node)`（`controller.ts:464`）。
- **红 → 绿**：
  - 红：修复前 e2e 场景 1 失败（上引 15s 超时，`Received: undefined`）。
  - 绿：修复后 `11 passed (33.0s)`。
- **变异**：删掉 `source.connect(node)` ⇒ `controller.test.ts` **56 pass / 1 fail**（新增断言
  「媒体源连接数 = 1 且连到 worklet 节点」红），恢复后 57 pass / 0 fail。
- **单测守卫**：`controller.test.ts` 的 FakeContext 记录源节点 `connect`，用例断言
  `媒体源[0].连接数 === 1` 且 `连到[0] === FakeWorkletNode.instances[0]`。

### 7.2 其他收口项

| 项 | 处理 | 验证 |
|---|---|---|
| AudioWorklet 探测兜底误判 insecure 环境 | 删除 `globalThis.AudioWorkletNode` 兜底，只认 `AudioContext.prototype.audioWorklet`；控制台原因从 `debug` 改 `info`（DevTools 默认可见） | 用例改成「全局 AudioWorkletNode 存在但原型无 audioWorklet ⇒ false」；变异「强制 return true」⇒ 14 pass / **1 fail** |
| worklet 48k 跨 `process()` 余量 | 新增 15×128 量子用例：14 个不发（1792→597），第 15 个恰 640→1 帧 1280B | 变异「每次 process 重置重采样状态」⇒ 16 pass / **1 fail** |
| tasks.md T018 勾选语义 | 改为「记录 M1 验收缺口（运行期未跑，不代表 M1 通过）」 | 文档核对 |
| TDD 证据基线 SHA | 改为分叉点 `c5bcdec81c` + 修复波次基 `99874f3c3e`，并注明落盘 HEAD 不是基线 | 文档核对 |
| spec 三处近似引文 | 统一为 zh 词典原文「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」 | 文档核对 |
