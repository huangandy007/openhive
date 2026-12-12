# Feature Specification: 语音转写集成（STT → AI 会话）

**Feature Branch**: `025-voice-transcription`

**Created**: 2026-12-12

**Status**: Draft

**Input**: 基于 `docs/superpowers/specs/2026-12-12-语音转写集成-design.md` 编写「语音转写集成」的 spec。只做设计文档已确认的范围，不增加未被要求的功能；严格遵守 TDD：每条需求必须可测，验收场景用 Given/When/Then，并明确测试先行（先写会红的用例，再实现）。

## Clarifications

### Session 2026-12-12

以下决策已在设计文档中确认，本 spec 不再保留待澄清项：

- **交互形态**：点一下开始、边说边出字、再点一下结束；不采用按住说话、不自动发送。
- **部署形态**：语音是 openhive 的功能，但作为**独立服务**部署；第一版与 openhive 同机，浏览器经 nginx **同源**接入；stt-server 原样复用、固定 commit、不改源码。
- **硬件**：**CPU 推理**，不使用 GPU。
- **容量口径**：800 注册用户、峰值约 200 在线、20–40 路同时说话；单实例按目标硬件实测拐点定 `max_sessions`。
- **内容口径**：普通话 + 大量警用专名；第一版接受专名可能出错、接受无标点，原文插入。
- **预览带**：40px，录音期**原地替换** `session-tools`，不新增常驻区域。
- **右栏整合**：P0 + P2 进 MVP；P1（提醒铃铛）与 P3（`⋯` 菜单）作为本 feature 的后续增量，不阻塞 MVP。与语音功能同批改动、分开提交。
- **范围边界**：仅覆盖设计文档 §1.2 的目标与 §11 的阶段 A–F；设计文档 §1.3 列出的非目标一律不做。

### Session 2026-12-12（clarify 答案）

- **Q1 MVP 交付层级 → B（M1 单机试点）**：MVP = US1 + US2 + US3，真实 FunASR + stt-server + nginx + HTTPS + 登录/Origin，P0 + P2，5–10 路冒烟，1–5 名试点用户。M0（mock 组件验证）是 M1 的开发子集；M2（US1–US6 全量、20–40 路、完整告警）后置。
- **Q2 多个 `final` 的处理 → A（每段 final 立即插入）**：一次录音可能有多个 `final`（stt-server 按断句逐段发）。每段收到即插入当前光标处，每段一次可撤销操作；取消只丢弃当前未定稿段，已插入的 final 保留。
- **Q3 右栏整合范围 → B（仅 P0 + P2 进 MVP）**：P0（`CommonCards` 空会话才展开）给结果区空间；P2（预览带原地替换 `session-tools`）是语音必需。P1（提醒铃铛）与 P3（`⋯` 菜单）后置。
- **Q4 盲测/CER 的定位 → B（上线门禁，不阻塞 MVP 开发）**：MVP 可用默认 FunASR 开发和试点；进入正式推广前必须完成 50–100 句真实录音盲测，CER >20% 不得推广。
- **Q5 部署底线 → A（单机容器化试点）**：MVP 必须 nginx + stt-server + openhive 容器 + HTTPS + 登录/Origin；openhive 容器化是前置依赖。功能开关必须**运行时生效**（不重建前端即可关闭），否则「一键回滚」不成立。

以下为**上线前置的不确定项**，不阻塞 spec 编写，但阻塞上线；实现与部署时必须按设计文档 §12 处理：

- **R1**：「并发用户 100」的口径未确认。语音容量独立于 AI 会话并发；若 100 指网关总连接上限，则峰值 200 在线会先撞它，部署前必须核实并调整到 ≥250。
- **R2**：内网证书与 DNS 未定。无 HTTPS 安全上下文则麦克风不可用；须在语音栈部署前完成。
- **R3**：真实民警录音样本未提供。没有 50–100 句脱敏录音，模型盲测与准确率判据无法完成；须在阶段 A 前收集。

### Session 2026-12-13（评审裁定）

- **录音中再次点击麦克风（US1-7）**：与 US1-3 / FR-009 对齐——录音态再次点击发送 `input_done` 收尾（按场景 3）；非录音态（请求权限/连接中/定稿中）再次点击不建立第二条连接、不改变当前状态。避免两处场景互相矛盾。

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 点一下，说话，文字落进输入框 (Priority: P1)

民警在右栏 AI 会话输入框点麦克风按钮，允许麦克风后开始说话；输入框上方出现一条 40px 的听写预览带，当前句的已定文字用正常色、还会变的文字用灰色，边说边更新。stt-server 每断一次句就发一个 `final`，**每段 final 收到后立即插入输入框当前光标处**；说完再点一下，预览带短暂显示「正在定稿…」，把最后一段插入后收尾，由民警确认后自己按发送。

**Why this priority**: 这是整个 feature 的唯一用户价值出口；没有这条闭环，其余安全、容量、部署都没有意义。它也是最小可用版本：只做这一条，民警就已经能把「想说的话」变成提示词。

**Independent Test**: 在组件测试中注入假 WS：发 3 个 `partial`（stable/volatile 变化）断言预览带文本与颜色分段正确、输入框内容不变；发 2 个 `final` 断言两段都按到达顺序插入光标处、各自是一次可撤销操作、未自动发送、无额外标点/空格；在第一段 final 后点取消，断言第二段的半成品被丢弃而第一段保留。再用真实 Chromium 假麦克风跑一次端到端。

**Acceptance Scenarios**:

1. **Given** 功能开关开启、浏览器为 Chrome/Edge 100+、页面处于 HTTPS 安全上下文，**When** 用户点击麦克风按钮，**Then** 浏览器请求麦克风权限；允许后建立同源 WS，按钮进入录音态且 `aria-pressed=true`。
2. **Given** 正在录音，**When** 收到 `partial` 事件，**Then** 预览带右侧一行显示当前句的 `stable_text`（正常色）与 `volatile_text`（灰色），超长时自动滚到最新内容；输入框内容、光标、撤销栈、输入法状态均不变。
3. **Given** 正在录音，**When** 用户再次点击麦克风按钮，**Then** 前端发送 `{"type":"input_done"}`，预览带显示「正在定稿…」且不再显示旧半成品，等待最后一段 `final`。
4. **Given** 收到任一 `final`，**When** 定稿插入完成，**Then** 该段文字立即出现在输入框**当前光标处**，该段是一次可撤销操作，焦点回到输入框，**不自动发送**，不添加标点、空格或换行。
5. **Given** 一次录音中先后收到两个 `final`，**When** 两段都插入完成，**Then** 输入框按到达顺序包含两段文字，撤销一次只移除最后一段，两段之间不额外插入空格或换行。
6. **Given** 正在录音或等待定稿，**When** 用户切换会话、关闭页面、点击发送、退出登录或点击取消，**Then** WS 直接关闭（不发送 `input_done`），**只丢弃当前未定稿段**，已插入的 `final` 段保留，`session-tools` 原样恢复。
7. **Given** 同一页面已有语音会话，**When** 用户在非录音态（请求权限/连接中/定稿中）再次点击麦克风，**Then** 不建立第二条连接、不改变当前状态；录音态再次点击按场景 3 收尾。
8. **Given** WS 下行出现 `stabilized`、`speech_start`、`speech_end` 或未知事件，**When** 前端收到，**Then** 忽略并记 debug 日志，不报错、不改变状态机、不触发插入。

---

### User Story 2 - 只有登录民警能接入，且语音端口不暴露 (Priority: P1)

民警在浏览器里使用语音时，连接走 openhive 同源地址；未登录的人打不开语音通道，恶意页面不能借用户 Cookie 偷开麦克风，语音服务的端口在网络上不可直达，内部令牌浏览器永远看不到。

**Why this priority**: 语音链路直接采集麦克风音频，鉴权与来源校验缺失就是隐私与越权事故；这是能否在内网上线的前置条件，不是可选项。

**Independent Test**: 安全用例矩阵：无 Cookie 访问语音路径断言 401 且未创建语音会话；伪造跨站 `Origin` 断言 403 且未触发鉴权子请求；宿主直连语音端口断言连接失败；删除内部 Bearer 断言 stt-server 拒绝；同一用户标识开第二路断言 429。

**Acceptance Scenarios**:

1. **Given** 浏览器未登录，**When** 访问 `/stt/ws/transcribe`，**Then** 返回 401，stt-server 不创建会话。
2. **Given** 请求 `Origin` 不是 `https://<openhive域>`（含非 443 端口），**When** 访问 `/stt/`，**Then** 返回 403，且不进入 `/openhive/auth/me` 鉴权子请求。
3. **Given** 已登录且 Origin 合法，**When** nginx 转发语音连接，**Then** `auth_request` 调 `/openhive/auth/me` 成功并从响应头 `X-User-Id` 取得稳定用户标识（部署侧称警号）；nginx 注入内部 Bearer token 后转发到 stt-server。
4. **Given** 浏览器抓包，**When** 检查 WS 请求头，**Then** 看不到内部 Bearer token，也看不到 `X-User-Id` 的注入过程；浏览器只持有登录 Cookie。
5. **Given** 内部 Bearer token 缺失或错误，**When** 直接请求 stt-server，**Then** 返回 401 并关闭连接。
6. **Given** 同一用户标识已有一路语音会话，**When** 第二个标签页按下麦克风，**Then** 在建立音频流前收到 429/4429，提示「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」。
7. **Given** 从内网其他主机，**When** 直连语音服务器 8000 端口，**Then** 连接失败；stt-server 未发布宿主端口。
8. **Given** 单次听写已持续 5 分钟，**When** 用户继续说话，**Then** 服务端以 4408 结束会话，前端提示「本次语音输入已超时结束，已识别内容已保留」，已产生的 `final` 保留。

---

### User Story 3 - 语音出问题时，主业务照常 (Priority: P2)

麦克风被拒、登录失效、容量满、连接断开、浏览器不支持时，民警看到明确的原因和下一步；语音服务整体停掉时，聊天、文本输入、案件分析完全不受影响，键盘输入照常可用。

**Why this priority**: 语音是增强入口，不是主业务依赖。把故障限制在语音内，才能放心上线；错误文案决定民警能否自救。

**Independent Test**: 组件测试逐一注入权限拒绝、401、429、连接失败、中途断开、4408、未知事件，断言提示文案与状态机回到 idle；真栈测试停止 stt-server 容器后，聊天与文本输入仍成功。

**Acceptance Scenarios**:

1. **Given** 麦克风权限被拒，**When** 用户点击麦克风，**Then** 浮层给出「地址栏站点设置 → 麦克风 → 允许」的恢复路径，按钮回到 idle，不反复弹权限框。
2. **Given** 登录已失效，**When** 建立语音连接收到 401，**Then** 提示「登录状态已失效，请重新登录」，不自动重试，不进入录音态。
3. **Given** 容量已满，**When** 收到 429/4429，**Then** 提示「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」，允许用户重试。
4. **Given** WS 连接失败或录音中途断开，**When** 前端检测到，**Then** 提示「语音服务连接中断，请重试」，丢弃半成品，键盘输入与已输入文字不受影响。
5. **Given** 浏览器不支持 `getUserMedia` 或 `AudioWorklet`（低于 Chrome/Edge 100），**When** 打开会话面板，**Then** 麦克风按钮不渲染，控制台给出明确原因。
6. **Given** stt-server 容器已停止，**When** 民警发送文本消息、切换会话、打开案件分析，**Then** 全部正常；点击麦克风只提示语音不可用。
7. **Given** 功能开关关闭，**When** 打开会话面板，**Then** 麦克风按钮不渲染，其他功能零变化。

---

### User Story 4 - 右栏把空间还给 AI 结果 (Priority: P2)

民警发现右栏从上到下堆了会话选择、功能按钮、提醒、常用操作、结果显示、skills 工具条、输入区。整合后：常用操作只在空会话时展开，有消息后收成一颗「常用」按钮；提醒降级为会话行上的铃铛；新建/改名/导出/删除收进 `⋯`；录音时 40px 预览带原地替换 skills 工具条。AI 结果展示区净增约 70–96px，输入区位置不动。

**Why this priority**: 预览带不能白占一条常驻横带；不整合，语音上线反而压缩结果区。它不改变业务能力，但直接决定民警看结果时的可用空间。

**Independent Test**: 组件测试在 1280×800 视口量取结果区高度：无提醒时整合前 vs 整合后净增 ≥70px；有提醒时净增 ≥96px；录音时 `session-tools` 被 40px 预览带替换，结束还原后输入框位置与整合前基线一致，且无残留节点。

**Acceptance Scenarios**:

1. **Given** 当前会话没有任何轮次，**When** 打开右栏，**Then** `CommonCards` 正常展开。
2. **Given** 当前会话已有至少一条消息，**When** 打开右栏，**Then** `CommonCards` 收起，`session-tools` 右侧显示「常用」按钮；点击后浮层展示原常用操作。
3. **Given** 存在未读提醒，**When** 打开右栏，**Then** 会话行显示铃铛 + 角标，不再独占一条横带；点击铃铛弹浮层。
4. **Given** 用户需要新建/改名/导出/删除会话，**When** 打开 `⋯` 菜单，**Then** 四项操作均在菜单内可执行。
5. **Given** 正在录音，**When** 预览带渲染，**Then** 它占据原 `session-tools` 的同一位置、沿用同一条上下边框，高度 40px；录音结束后 `session-tools` 原样回来，输入框位置不变。
6. **Given** 右栏整合完成，**When** 检查输入区与技能快捷条，**Then** 输入区视觉锚点未移动，021 的技能快捷条仍存在且可用。

---

### User Story 5 - 20 路同时说话不塌，满了就明确拒绝 (Priority: P2)

高峰时段约 200 人在线，20–40 人可能同时口述。语音服务在目标硬件上稳定承载 20 路并发，定稿延迟不超过 1.2 秒、零丢帧；超过单实例容量立即返回 429，而不是排队把延迟拖垮；需要扩容时加副本、改 upstream，不需要改前端。

**Why this priority**: 容量不达标，语音在真实高峰就会变成「点了没反应」；明确 429 比无限排队更可诊断、更可扩。

**Independent Test**: 在目标硬件上用 stt-server 自带或自写 WS 客户端灌 5–10 秒语音，分别跑 10/20/30/40 路、每档 30 秒窗口，断言 20 路 p95 ≤1.2s、零丢帧；超过 `max_sessions` 时 429 立即返回；加第二副本后 40 路由 upstream 分摊。

**Acceptance Scenarios**:

1. **Given** 目标硬件（首版 32 核 / 64GB）与 `max_sessions=24`，**When** 灌入 20 路并发 5–10 秒语音，**Then** 定稿延迟 p95 ≤1.2s，丢帧数为 0。
2. **Given** 同时请求超过 `max_sessions`，**When** 新连接到达，**Then** 立即收到 429，不进入排队，不出现「已连接但长期无响应」。
3. **Given** 音频队列达到上限，**When** 解码跟不上，**Then** 按 `drop_oldest` 丢弃最旧音频，丢帧在指标中可见，不无限积压。
4. **Given** 单实例达到扩容条件（同时说话 >20 路、429 比例持续 >1%、CPU 长期 >70%），**When** 增加 stt-server 副本并更新 nginx upstream，**Then** 新连接被轮询分摊，前端零改动。
5. **Given** stt-server 进程重启，**When** 新连接到达，**Then** 不依赖任何共享状态即可继续服务；实例之间不共享会话。

---

### User Story 6 - 能部署、能观测、能回滚 (Priority: P3)

运维人员在离线内网导入固定 commit 的 stt-server 镜像与模型，起 nginx + stt-server，按清单验证健康检查、端口隔离、鉴权、Origin 与真实听写；上线后能从指标和日志看出会话数、拒绝数、丢帧与延迟；出问题时一键关掉语音入口，主业务不受影响。

**Why this priority**: 没有可复现的部署与回滚，功能只能停在开发机；但它依赖前五条，故排 P3。

**Independent Test**: 按设计文档 §8.4 的 9 步验收逐条执行并记录；停掉语音容器验证主业务；关闭功能开关验证入口消失；断网启动验证模型离线可用。

**Acceptance Scenarios**:

1. **Given** 离线内网环境，**When** 导入镜像、放置模型与证书、启动 compose，**Then** nginx 与 stt-server 均 running，模型校验和一致，生产启动不联网。
2. **Given** 服务已启动，**When** 请求 `healthz` 与 `readyz`，**Then** 分别返回 200 与 ready。
3. **Given** nginx 作为新前门，**When** 访问原有 openhive 路径，**Then** 转发无回归；上线前保留一条直连 openhive 的应急路径。
4. **Given** 已登录民警，**When** 按第 1 条用户故事完成一次听写，**Then** 文字落进输入框。
5. **Given** 停止 stt-server 容器，**When** 使用聊天与文本输入，**Then** 正常；麦克风提示不可用。
6. **Given** 关闭语音功能开关，**When** 刷新页面，**Then** 麦克风按钮不渲染，其他功能零影响。
7. **Given** 运行中的实例，**When** 查看指标，**Then** 可见 `stt_sessions_active`、`stt_rejections_total`、`stt_audio_dropped_total`、首字/定稿延迟分位数、CPU、RSS；`/metrics` 仅内部网络可达。
8. **Given** `/stt/` 审计日志，**When** 抽查记录，**Then** 只含时间、用户标识、来源 IP、状态、耗时、发送字节、UA；不含音频、转写文字或业务内容。

---

### Edge Cases

- **麦克风权限被浏览器记住为拒绝**：不能只提示「请允许」，必须给出站点设置的具体路径；再次点击不重复弹系统权限框。
- **多标签页**：同一用户标识第二路被 429；前端提示「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」，不自动抢断第一路。
- **录音中切换会话/关闭页面/退出登录**：直接关闭 WS、只丢弃当前未定稿段；不发送 `input_done`，已插入的 final 保留，不把上一会话的文字插到新会话。
- **结束瞬间又点开始**：状态机必须拒绝重入；同一页面同一时刻只有一个录音会话。
- **等待 final 期间用户继续编辑输入框**：定稿仍插入**当前**光标处，不覆盖用户刚输入的内容；插入失败走 Range 回退，仍失败则保留文字并给出可复制提示（不得静默丢失）。
- **输入法组合态**：拼音未上屏时收到 final，必须等 `compositionend` 再插入；不得打断组合态。
- **空 final**：静音或纯噪声可能收到 `text=""`，不插入、不提示、不改变撤销栈。
- **final 与取消/超时竞态**：取消后到达的 final 丢弃；超时前已插入的 final 保留。
- **超长连续语句**：VAD 未断句时单段可能较长；单次会话 5 分钟上限必须生效，已插入的 final 保留。
- **输入框长度上限**：达到上限必须明确提示并保留已插入内容，不得静默截断。
- **网络抖动/WS 半开**：`bufferedAmount > 64KB` 时丢帧并计数；连接断开进入错误态，不无限重连；半开连接占用的槽必须有清理路径，用户不得永久卡在 429。
- **设备拔出 / track ended**：进入错误态、释放资源并提示，不得静默继续。
- **后台标签页节流导致录音中断**：明确提示，已插入的 final 保留；不得静默丢音。
- **stt-server 返回 `error` 且 `recoverable=true`**：按可恢复处理并允许重试；`recoverable=false` 直接结束并提示。
- **模型文件缺失/校验和不一致**：`readyz` 不得 ready；启动失败必须显式报错，不得带病接流。
- **内部 token 轮换**：nginx 与 stt-server 同时重启；轮换期间新连接失败，主业务不受影响。
- **未登录/跨站/直连**：必须分别在鉴权、Origin、网络层被拒；不得只靠前端隐藏按钮。
- **功能开关与浏览器基线**：开关关闭或浏览器不支持时按钮不渲染；不得渲染后点击才报错；开关必须运行时可切换。
- **右栏整合后的空会话**：`CommonCards` 展开；P1 落地后提醒入口收起为铃铛，布局不得出现双重占位或高度跳变。

## Requirements *(mandatory)*

### Functional Requirements

#### 语音听写主流程

- **FR-001**: 右栏 AI 会话输入区 MUST 在功能开关开启且浏览器满足基线时渲染麦克风按钮；按钮 MUST 有 `aria-label`（取 i18n key `voice.button.label`，中文值「语音输入」）、用 `aria-pressed` 表示录音态、可键盘聚焦。
- **FR-002**: 点击开始 MUST 先请求麦克风权限；授权后建立同源 WS；同一页面同一时刻 MUST 只允许一个语音会话，重入 MUST 被拒绝。
- **FR-003**: 录音期间 MUST 采集单声道音频（回声消除、噪声抑制、自动增益开启），MUST 转为 16kHz PCM16，并按 40ms 一帧（1280 字节）上行。
- **FR-004**: 浏览器不支持指定 16kHz 采样率时，MUST 在音频处理节点内线性降采样到 16kHz；MUST NOT 以错误采样率上行。
- **FR-005**: 录音期间 MUST 在 `recording`/`finalizing` 状态渲染 40px 预览带，并**原地替换** `session-tools`；预览带 MUST 沿用同一条上下边框，MUST NOT 新增常驻布局区域。
- **FR-006**: 预览带左侧 MUST 显示红色呼吸点、「正在听写」与等宽数字计时；右侧 MUST 单行显示 `stable_text`（正常色）与 `volatile_text`（灰色），超长时自动滚到最新内容。
- **FR-007**: 预览带 MUST 设置 `aria-live="polite"`，且只在 stable 文字变化时更新播报；MUST NOT 逐字播报 volatile 文字。
- **FR-008**: `partial` 事件 MUST 只更新预览带；MUST NOT 写入输入框，MUST NOT 改变光标、撤销栈或输入法状态。
- **FR-009**: 点击结束 MUST 发送 `{"type":"input_done"}` 并进入 `finalizing`；等待期间 MUST 显示「正在定稿…」，MUST NOT 显示旧半成品。
- **FR-010**: 每收到一个 `final` MUST 立即把该段文字插入输入框**当前光标处**；一次录音的多个 `final` MUST 按到达顺序插入；每段 MUST 是一次可撤销操作（优先 `insertText`，失败回退 Range API）；插入后 MUST 恢复输入框焦点；MUST NOT 自动发送。
- **FR-011**: 定稿插入 MUST NOT 自动加标点、做数字规范化、加空格或加换行；原文插入，由民警确认/编辑。
- **FR-012**: 取消（切换会话、关闭页面、点击发送、退出登录、显式取消）MUST 直接关闭 WS、不发送 `input_done`、**只丢弃当前未定稿段**；已插入的 `final` 段 MUST 保留；`session-tools` MUST 原样恢复。
- **FR-013**: 上行 MUST 在 `bufferedAmount > 64KB` 时丢帧并计数；MUST NOT 无限积压音频。
- **FR-014**: 结束/取消/异常路径 MUST 统一释放所有 `MediaStreamTrack`、关闭音频上下文、关闭 WS；MUST NOT 残留麦克风占用。
- **FR-015**: 前端 MUST 只依赖 `partial`、`final`、`error`、`session.closed` 四类下行事件；`stabilized`、`speech_start`、`speech_end` 与未知事件 MUST 忽略并记 debug 日志，MUST NOT 触发插入或状态迁移。
- **FR-016**: 语音文案 MUST 走 i18n key（`voice.*`），MUST NOT 硬编码在组件里；键盘快捷键 MUST 通过命令面板提供，MUST NOT 抢占已有绑定。

#### 同源接入与安全

- **FR-017**: 浏览器 MUST 只通过同源路径 `/stt/ws/transcribe` 接入语音服务；MUST NOT 直连 stt-server 端口。
- **FR-018**: 未登录访问语音路径 MUST 返回 401，且 MUST NOT 创建 stt-server 会话。
- **FR-019**: `/stt/` MUST 校验 `Origin` 仅允许 `https://<openhive域>`（含非 443 端口）；不匹配 MUST 返回 403，且 MUST 在鉴权子请求之前拒绝。
- **FR-020**: nginx MUST 通过 `auth_request` 调 `/openhive/auth/me`；成功响应 MUST 带 `X-User-Id`（值为现有身份系统中稳定且唯一的用户标识，部署侧称警号）；拿不到该标识 MUST 拒绝（401），MUST NOT 放行匿名连接。
- **FR-021**: nginx MUST 向 stt-server 注入内部静态 Bearer token；该 token MUST 由 compose secret 提供，浏览器 MUST 不可见；token 轮换 MUST 同时重启 nginx 与 stt-server。
- **FR-022**: stt-server MUST 拒绝缺失或错误的内部 Bearer token；MUST NOT 接受浏览器直接提供的任何身份声明。
- **FR-023**: 同一用户标识 MUST 同时只允许 1 路语音连接；第二路 MUST 返回 429/4429，MUST NOT 排队或抢占第一路。
- **FR-024**: 每用户 MUST 有可配置的会话创建频率上限（默认 10 次/分钟，按 WS 握手次数计）；超限 MUST 拒绝。
- **FR-025**: 单次语音会话 MUST 最长 5 分钟；超时 MUST 以 4408 结束并提示，已插入的 `final` MUST 保留。
- **FR-026**: 语音服务 MUST NOT 发布宿主端口；MUST 只经 Docker 内部网络由 nginx 访问。
- **FR-027**: `/stt/` 审计日志 MUST 只记录元数据：时间、用户标识、来源 IP、状态、耗时、发送字节、UA；MUST NOT 记录音频、转写文字或 query 中的业务信息（模型名除外）。
- **FR-028**: 页面 MUST 运行在 HTTPS 安全上下文（`localhost` 除外）；证书 MUST 由单位内网 CA 签发或自签并下发信任；HSTS 是否开启 MUST 由部署方策略决定。
- **FR-029**: 登录 Cookie MUST 维持 `SameSite=Lax/Strict`（以现有配置为准）；Origin 校验与 Cookie 策略 MUST 同时生效。
- **FR-030**: 音频 MUST 只存在于 stt-server 进程内存；MUST NOT 写磁盘、入库、进日志或发送到内网之外。

#### 异常与降级

- **FR-031**: 麦克风权限被拒 MUST 给出站点设置恢复路径，按钮回到 idle；MUST NOT 反复弹系统权限框。
- **FR-032**: 401 MUST 提示「登录状态已失效，请重新登录」且不自动重试；429/4429 MUST 提示「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」且允许重试。
- **FR-033**: WS 连接失败或中途断开 MUST 提示「语音服务连接中断，请重试」、丢弃半成品；键盘输入与已输入文字 MUST 不受影响。
- **FR-034**: 浏览器低于基线（不支持 `getUserMedia`/`AudioWorklet`）时 MUST 不渲染麦克风按钮，并在控制台给出原因；MUST NOT 渲染后点击才报错。
- **FR-035**: 语音服务停止 MUST NOT 影响聊天、文本输入、会话切换、案件分析等主业务。
- **FR-036**: 前端 MUST 有**运行时**功能开关（不重建前端即可切换）；关闭后麦克风按钮 MUST 不渲染，其他功能 MUST 零影响。

#### 右栏空间整合

- **FR-037**: **MVP** 中 `CommonCards` MUST 只在当前会话轮次数为 0 时显示；有消息后 MUST 收起为 `session-tools` 右侧的「常用」按钮，点击开浮层。
- **FR-038**: 提醒入口降级为会话行上的铃铛 + 角标（点击弹浮层）属于**后续增量**，MUST NOT 阻塞 MVP；MVP 期间允许保留现状。
- **FR-039**: 新建、改名、导出、删除收进 `⋯` 菜单属于**后续增量**，MUST NOT 阻塞 MVP；MVP 期间允许保留现状。
- **FR-040**: 录音期间预览带 MUST 按 FR-005 原地替换 `session-tools`；输入框上沿在录音前/中/后 MUST 相等，结束 MUST 无残留节点或高度跳变。
- **FR-041**: MVP（仅 P0 + P2）完成后，AI 结果展示区可用高度 MUST 净增 ≥70px（在 1280×800 视口测量）；P1 落地后 MUST 达到 ≥96px。
- **FR-042**: 右栏整合 MUST NOT 移动输入区视觉锚点，MUST NOT 删除 021 的技能快捷条。

#### ASR 服务与容量

- **FR-043**: 语音服务 MUST 原样复用固定 commit 的 stt-server；第一版 MUST NOT 修改其源码；升级只换镜像，不改前端协议。
- **FR-044**: 识别 MUST 支持普通话与警用专名场景；第一版 MUST 接受专名可能出错、无标点、数字未规范化，并原文插入。
- **FR-045**: 后端选型 MUST 用 50–100 句脱敏真实民警录音做盲测；默认选 FunASR `paraformer-zh-streaming`；仅当 sherpa-onnx 中文流式 zipformer 的 CER 低 3 个百分点以上时改选 sherpa；两者 CER 均 >20% 时 MUST 暂缓**正式推广**并先做专名手段。盲测是**上线门禁**，不阻塞 MVP 开发与 1–5 人试点。
- **FR-046**: 推理 MUST 使用 CPU；MUST NOT 把 GPU 作为第一版依赖。
- **FR-047**: stt-server MUST 无状态：音频只在内存、解完即弃；MUST NOT 连接 PostgreSQL、MinIO 或 AI 算力服务器。
- **FR-048**: 模型 MUST 离线准备：外网下载、拷入内网、只读卷挂载；生产启动 MUST NOT 联网；校验和 MUST 以目标机生成的 `models.sha256` 为**唯一机器校验源**，`MODELS.md` MUST 记录来源/许可并引用该文件（MUST NOT 复制一份哈希）；模型权重 MUST NOT 进 git。
- **FR-049**: 单实例 `max_sessions` MUST ≤ 目标硬件实测拐点；达到上限 MUST 立即 429，MUST NOT 排队。
- **FR-050**: 音频队列 MUST 有界，溢出 MUST 按 `drop_oldest` 处理；丢帧 MUST 在指标中可见。
- **FR-051**: VAD MUST 使用 silero（`energy` 仅用于无依赖试跑）；断句参数 MUST 可按部署调优，默认 `pre_roll_ms=300`、`min_silence_ms=500`、`max_utterance_ms=30000`。
- **FR-052**: 线程配置 MUST 按后端区分：sherpa-onnx 识别器 `num_threads=1`，FunASR 用 `pool_workers=16`（32 核起步，按实测调）；MUST NOT 让每路流各自开满线程。
- **FR-053**: 首版 MUST 以 1 台 32 核 / 64GB、`max_sessions=24` 作为**起步配置**；24 不是结论，必须按目标硬件实测拐点调整。同时说话 >20 路、429 比例持续 >1% 或实例 CPU 长期 >70% 时 MUST 支持加副本扩容。
- **FR-054**: 扩容 MUST 只加 stt-server 副本并更新 nginx upstream（轮询）；每连接独立、无共享状态；前端零改动。
- **FR-055**: 压测 MUST 在目标硬件上进行，档位 10/20/30/40 路、每档 30 秒窗口；判据为**服务端 `stt_audio_dropped_total` 增量为 0**、局域网客户端丢帧计数为 0、20 路 p95 ≤1.2s、429 只在超过 `max_sessions` 时出现。
- **FR-056**: 延迟验收 MUST 以**客户端可观察点**为准：首个可见 `partial` 的 p95 ≤1.5s（从用户开始说话算起）；用户点击结束后到最后一个 `final` 渲染完成的 p95 ≤0.8s（单路）；20 路并发下后者 p95 ≤1.2s。服务端 `stt_first_partial_latency_ms` / `stt_final_latency_ms` 作为参考指标，不作为唯一判据。

#### 部署、可观测与回滚

- **FR-057**: nginx 上线前 MUST 验证对原有 openhive 路径的转发无回归，并保留一条应急直连路径；MUST NOT 在未验证前把 nginx 作为唯一入口。
- **FR-058**: nginx 与 stt-server MUST 使用 `deploy/voice/` 下的独立 compose 与共享外部网络；stt-server MUST NOT 发布宿主端口；第一版同机部署。
- **FR-059**: 部署 MUST 支持离线：镜像可 `docker save`/私有 registry 导入，模型校验和一致，证书与 token 以 secret/只读卷提供（权限 600）。
- **FR-060**: 服务 MUST 提供 `healthz`（200）与 `readyz`（ready）；模型缺失或校验失败时 `readyz` MUST NOT ready。
- **FR-061**: 指标 MUST 至少包含 stt-server 已暴露的 `stt_sessions_active`、`stt_rejections_total`、`stt_audio_dropped_total`、`stt_first_partial_latency_ms`、`stt_final_latency_ms`，以及实例 CPU、RSS；`/metrics` MUST 只经内部网络可达，MUST NOT 发布到宿主或客户端。
- **FR-062**: 告警建议 MUST 至少覆盖：`readyz` 非 ready 持续 1 分钟、429 比例 >1% 持续 5 分钟、CPU >80% 持续 10 分钟、首字 p95 >1.5s 持续 10 分钟。
- **FR-063**: 回滚 MUST 支持**运行时**一键关闭语音入口（不重建前端）；停止 nginx/stt-server MUST 只影响语音（主业务不受影响见 FR-035），openhive 主业务 MUST 不依赖它们。
- **FR-064**: openhive 容器化 MUST 作为语音部署的独立前置任务；本 feature MUST NOT 把容器化本身当作交付物，但 MUST 在容器化完成前不进入语音栈上线。

#### 澄清后的边界与竞态

- **FR-065**: 空 `final`（`text=""`）MUST NOT 插入、不提示、不改变输入框或撤销栈。
- **FR-066**: 取消/超时/断线之后到达的 `final` MUST 丢弃，MUST NOT 插入；超时前已插入的 `final` MUST 保留。
- **FR-067**: 定稿到达时若输入法处于组合态（`compositionstart` 未结束），MUST 暂缓插入，待 `compositionend` 后在当前光标处插入；MUST NOT 打断组合态。
- **FR-068**: 录音设备被拔出或 `MediaStreamTrack.ended` 时 MUST 进入错误态、释放资源并提示；MUST NOT 静默继续。
- **FR-069**: 页面进入后台被浏览器节流导致录音中断时 MUST 明确提示；MUST NOT 静默丢失已说内容（已插入的 `final` 保留）。
- **FR-070**: `final` 插入失败时（编辑器拒绝插入，或未来出现长度限制）MUST 保留该段文字并明确提示可复制；MUST NOT 静默截断、丢弃或只写入一半。
- **FR-071**: 半开连接占用的语音槽 MUST 有清理路径（WebSocket 断开、`proxy_read_timeout`、服务端会话超时）；用户 MUST NOT 被永久卡在 429。
- **FR-072**: MVP 验收 MUST 以 M1 单机试点为准：US1 + US2 + US3、真实 FunASR、nginx + HTTPS、P0 + P2、5–10 路冒烟、1–5 名试点用户；M2 全量指标不作为 MVP 完成判据。

### Key Entities *(include if data involved)*

- **语音会话（Voice Session）**：一次从点击开始到结束/取消的听写；关键属性：所属用户（稳定用户标识，部署侧称警号）、标签页、开始/结束时间、状态（`idle`/`requesting_permission`/`connecting`/`recording`/`finalizing`/`error`）、ASR 后端、音频时长、结果状态。
- **转写事件（Transcript Event）**：服务端下行的四类事件——`partial`（`stable_text`/`volatile_text`/`seq`）、`final`（`text`/`latency`）、`error`（`code`/`recoverable`/`message`）、`session.closed`。
- **预览带（Preview Strip）**：录音期 40px 的临时展示条；关键属性：稳定文字、易变文字、计时、录音状态；只在 `recording`/`finalizing` 存在。
- **内部令牌（Internal Token）**：nginx 与 stt-server 之间的静态 Bearer；关键属性：来源（compose secret）、轮换方式（同时重启两端）、可见范围（仅内部）。
- **审计记录（Audit Record）**：`/stt/` 的单次连接元数据；关键属性：时间、用户标识、来源 IP、状态、耗时、发送字节、UA；不含音频与转写内容。
- **ASR 后端配置（ASR Backend Config）**：后端类型、模型、线程/池参数、VAD、断句、稳定化、容量上限；关键属性：目标硬件、实测拐点、许可证与校验和。
- **功能开关（Feature Switch）**：控制麦克风入口是否渲染；关键属性：环境变量、默认值、关闭后的零影响。
- **模型包（Model Bundle）**：Silero VAD 与 ASR 权重；关键属性：来源、校验和、许可证、只读挂载、不进 git。

## Test-First Contract (TDD) *(mandatory)*

> 本节是硬约束：没有测试证据的实现不算完成。所有条目均可被审计。

- **TDD-001 用例先行**：每条 FR 至少一条自动化用例，用例名 MUST 含 `FR-XXX`；用例 MUST 先于实现编写。
- **TDD-002 先红后绿**：实现前 MUST 运行用例并观察到失败；失败原因 MUST 是「功能缺失」而非环境错误；MUST 记录命令与失败输出。
- **TDD-003 最小实现**：绿灯只写让当前用例通过的最小实现；MUST NOT 顺手添加未被需求覆盖的功能。
- **TDD-004 变异验证**：绿灯后 MUST 故意拆掉/改错实现，确认对应用例变红；MUST 记录「拆了哪一处 → 红了哪几条」。至少覆盖：拆掉定稿插入 ⇒ 插入用例红；拆掉 Origin 校验 ⇒ 安全用例红；拆掉 `input_done` ⇒ 定稿用例红；拆掉功能开关 ⇒ 开关用例红。
- **TDD-005 独立测试**：每个用户故事 MUST 有可单独运行的测试入口与夹具；只实现一个故事时，其测试 MUST 能独立通过。
- **TDD-006 测试分层**：
  - **单元**：PCM 降采样/Int16 编码（合成正弦波校验采样率与帧长）、40ms 帧切分、WS 消息解析、状态机迁移、错误码映射、功能开关、布局净增计算。
  - **组件**：假 WS 注入——`partial` 更新预览带、`final` 插入光标处、取消丢稿、401/429/断线/4408 提示、多标签页 429、未知事件忽略；右栏 P0–P3 与预览带替换/还原。
  - **真栈**：Playwright + Chromium 假麦克风（`--use-fake-device-for-media-stream`），走真实登录 Cookie 与 nginx；停止 stt-server 验证主业务隔离；项目真实容器完成 9 步部署验收。
  - **安全**：未登录 401、跨站 Origin 403、宿主直连端口失败、内部 token 缺失拒绝、第二路 429。
  - **压测**：10/20/30/40 路，p95、丢帧、429 行为。
  - **无障碍**：axe 审计麦克风按钮与预览带；键盘可操作。
- **TDD-007 断言口径**：UI 文案断言 MUST 断言 i18n key 或可验证的行为结果，MUST NOT 断言固定中文措辞；服务端事件断言 MUST 断言事件类型、字段与状态迁移，MUST NOT 依赖日志文案。
- **TDD-008 无外部依赖**：单元与组件测试 MUST NOT 联网、MUST NOT 调用真实模型或真实 stt-server；音频夹具 MUST 为合成信号或脱敏样本。
- **TDD-009 未跑即未覆盖**：没有实际运行的测试 MUST 在交付说明中写「未跑」，MUST NOT 写成「已覆盖」；真栈/压测/盲测在无目标硬件或无样本时 MUST 如实记缺口。
- **TDD-010 缺陷回归**：每修一个缺陷，MUST 先补一条会红的回归用例，再修到绿。

### 用户故事 → 独立测试映射

| 用户故事 | 独立测试入口 | 级别 | 关键 FR |
|---|---|---|---|
| US1 点一下，说话，文字落进输入框 | 假 WS 注入 partial/final/取消；假麦克风 e2e | 单元 + 组件 + 真栈 | FR-001～016、030 |
| US2 只有登录民警能接入 | 401/403/直连/token/第二路 429 安全矩阵 | 组件 + 真栈 | FR-017～030 |
| US3 语音出问题时主业务照常 | 权限拒绝/401/429/断线/4408/不支持；停 stt 容器 | 组件 + 真栈 | FR-031～036 |
| US4 右栏把空间还给 AI 结果 | 1280×800 高度量取；预览带替换/还原 | 组件 + 真栈几何 | FR-037～042 |
| US5 20 路同时说话不塌 | 目标硬件 10/20/30/40 路压测；扩容后 40 路 | 压测 + 真栈 | FR-043～056 |
| US6 能部署、能观测、能回滚 | 离线部署 9 步；healthz/readyz；指标/审计；开关回滚 | 真栈 + 运维验收 | FR-057～064 |
| TDD 审计 | 检查每条 FR 的用例命名、红/绿/变异记录与「未跑」声明 | 流程审计 | TDD-001～010 |

> **MVP 映射**：MVP（M1）只要求 US1、US2、US3 全绿；US4 只要求 P0 + P2；US5、US6 属于 M2 门禁，可在 MVP 后继续。新增 FR-065～072 分别归入 US1/US3 的测试入口。

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 说出 10 秒普通话句子，最后一段结束后 1 秒内文字落进输入框；每段 final 的插入均可用一次撤销移除，多段按顺序拼接。
- **SC-002**: 目标硬件单路首个可见 partial 的 p95 ≤1.5s（从用户开始说话算起），点击结束到最后一个 final 渲染完成的 p95 ≤0.8s。
- **SC-003**: 目标硬件 20 路并发下点击结束到全部 final 渲染完成的 p95 ≤1.2s，服务端 `stt_audio_dropped_total` 增量为 0；超过 `max_sessions` 时 100% 在建立音频流前收到 429，0 次无限排队。
- **SC-004**: 未登录访问 100% 401；跨站 Origin 100% 403；宿主直连语音端口 100% 失败；内部 token 缺失 100% 拒绝。
- **SC-005**: 同一用户标识第二路语音 100% 收到 429；第一路不中断、不降级。
- **SC-006**: 停止 stt-server 后，聊天、文本输入、会话切换、案件分析 100% 正常；语音入口 100% 提示不可用。
- **SC-007**: 权限拒绝、401、429、断线、4408、浏览器不支持六类异常 100% 有明确提示，0 次页面崩溃或状态卡死。
- **SC-008**: 录音期输入框内容、光标、撤销栈 0 次被 `partial` 改动；每个 final 0 次自动发送，0 次额外标点/空格/换行；取消只丢弃当前未定稿段。
- **SC-009**: MVP（P0 + P2）右栏结果区净增 ≥70px；P1 落地后 ≥96px；预览带常驻新增高度为 0；录音结束布局还原到基线，0 残留节点。
- **SC-010**: 模型盲测完成并出具 CER/首字/吞吐报告；后端按规则选定；最优 CER >20% 时不得**正式推广**（可作为 MVP 开发/试点门禁，不阻塞 MVP 收尾）。
- **SC-011**: 目标硬件压测 10/20/30/40 路完成；429 只在超过 `max_sessions` 时出现；加副本后 40 路可分摊。
- **SC-012**: 每条 FR 均有「红 → 绿 → 变异」记录；0 条未跑却声称覆盖的用例；缺口（无目标硬件/无样本/无证书）如实列出。
- **SC-013**: `/stt/` 审计日志 100% 只含元数据；音频与转写内容在日志中出现 0 次。
- **SC-014**: 离线内网断网启动成功；模型校验和 100% 一致；生产运行期 0 次外部网络请求。
- **SC-015**: **运行时**功能开关关闭后麦克风按钮 100% 不渲染，其他功能 0 变化；不重建前端重新开启后 100% 恢复。
- **SC-016**: 部署验收 9 步（设计文档 §8.4）连跑 3 次全部通过；nginx 对原有路径转发 0 回归。
- **SC-017**: MVP 按 M1 单机试点验收：US1 + US2 + US3、真实 FunASR、nginx + HTTPS、P0 + P2、5–10 路冒烟、1–5 名试点用户全部通过；US5/US6 的 20–40 路与完整告警不作为 MVP 完成判据。

## Assumptions

- 上游 `victoryangzhijie/stt-server` 固定 commit `9bd5e41ca54801695006f89eabba2f054f360516`（2026-09-14，Apache-2.0），第一版原样复用、不改源码。
- 第一版 nginx、openhive、stt-server **同机部署**（32 核 / 64GB 起）；达到扩容条件后再拆机或加副本，只改 nginx upstream。
- 浏览器基线为 **Chrome/Edge 100+**，页面运行在 HTTPS 安全上下文（`localhost` 除外）；IE/旧版国产内核不在支持范围。
- openhive 容器化是语音部署的**独立前置任务**（当前仓库尚无服务镜像/compose，见 `deploy-todo.md` D-08）；本 feature 只消费容器化结果，不交付容器化本身。
- 容量口径：800 注册用户、峰值约 200 在线、20–40 路同时说话；语音并发独立于 AI 会话并发。
- MVP 容量只做 5–10 路冒烟；32 核 / 64GB 与 `max_sessions=24` 是设计估算与起步配置，20 路/40 路结论必须由目标硬件压测得出。
- 延迟验收以客户端可观察点为准；服务端 `stt_first_partial_latency_ms` / `stt_final_latency_ms` 是参考，不单独作为判据。
- 真实民警录音（50–100 句、脱敏）由业务方在阶段 A 前提供；未提供则盲测无法完成，不得正式推广；MVP 开发与 1–5 人试点可先用默认 FunASR。
- 内网证书与 DNS 由部署方在阶段 C 前提供；无 HTTPS 则麦克风不可用。
- 第一版接受：专名可能出错、无标点、数字/金额/身份证号未规范化、方言与重口音准确率未知；这些列为明示限制，不在第一版修正。
- 热词、标点、数字规范化、大模型纠错均在第二期，按真实错误率决定路线；第一版不改 stt-server 源码。
- stt-server 自带的 `/metrics` 不鉴权，因此只走 Docker 内部网络，绝不发布到宿主或客户端。
- 转写文字进入会话历史后属于**业务数据**，按现有会话数据治理规则留存；语音服务自身只记元数据审计，不保存音频或转写内容。
- 审计日志保留期由部署方策略决定（建议 180 天），本 spec 不锁定具体天数。
- 功能开关必须**运行时生效**（例如由服务端下发或运行时配置），不重建前端即可关闭；关闭后只影响语音入口渲染，不影响其他功能。
- `X-User-Id` 使用现有身份系统中稳定且唯一的用户标识；部署侧可称警号。具体取哪个字段在 plan 阶段按现有身份模型确定。
- 中文输入法组合态是常态；定稿插入必须避让 `compositionstart`/`compositionend`，不得打断拼音上屏。
- 多标签页、设备拔出、后台标签页节流、半开连接是已知边界；MVP 必须有明确提示或清理路径，不得静默丢音或永久 429。
- 单元与组件测试不依赖真实模型、真实 stt-server 或网络；真栈/压测在目标硬件上执行，缺硬件或样本时如实记缺口。

## Out of Scope (v1)

- 语音合成（TTS）、语音对话全双工（自动断句后自动发送）。
- 方言识别、说话人分离、声纹。
- 录音文件上传、入库与留存。
- 移动端 App、桌面端原生麦克风。
- 热词/专名的自动化纠正、自动标点、数字/金额/身份证号规范化（第二期）。
- 修改 stt-server 源码或维护其分叉。
- 把语音能力内嵌进 opencode 内核，或写一个 Bun 语音网关（备选方案，未采纳）。
- openhive 服务容器化本身（独立前置任务，仅作为部署依赖）。
- 按人按月语音时长配额、把语音审计并入 openhive 治理后台（Bun 网关的触发条件，未采纳）。
- 公网部署、跨内网访问、云端 ASR。
