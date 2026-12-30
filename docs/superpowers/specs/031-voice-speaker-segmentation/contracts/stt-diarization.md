# Contract: STT 会话说话人元数据与查询接口

**Feature**: `031-voice-speaker-segmentation` | **来源设计**: `docs/superpowers/specs/2026-12-27-语音转写说话人分离与分段-design.md`

## 1. 范围与复用

- 自定义两遍 STT 启动层从现有外层 `tools/stt-2pass` 纯搬迁入仓库 `deploy/voice/stt/2pass/` 后扩展；
- **不修改** `/d/stt-server` 上游源码、不改现有 `/ws/transcribe` 协议字段（仍由上游 stt-server 发送 partial/final/session.closed）；
- 浏览器既有 WS 路径不变：`/stt/ws/transcribe?model=paraformer-zh-streaming`；多模式录音额外带本地 query `diarizationSession=<id>`；缺省时行为与 025/030 完全一致（不提取 embedding、不写会话表、不加载 cam++）。
- 2026-12-28 起，中间件为每个 WS 连接创建 4 秒滚动 PCM 尾缓冲 `SessionAudioContext`（仅内存、不持久化/不记日志）：短于等 4 秒的 VAD 段离线解码时把上段音频作为上下文一起送入，并按 FunASR 返回的 token timestamp 过滤掉上文 token；长段仍单独解码。
- 2026-12-29 起新增**混合说话人分离**（可选、fail-open）：`speaker_diarization.py` 在每个 VAD 段 PCM 上提取 WeSpeaker ResNet34 滑窗 embedding（默认 1500ms 窗 / 500ms hop；短段整段一窗；低能量窗丢弃），存入会话表内部窗口列表；查询时先对整场窗口 embedding 做会话均值中心化（减去跨窗口共模分量，避免背景音乐/固定信道把不同说话人压成高度共线，导致自动聚类塌成 1 人），再用 PLDA 变换 + VBx 聚类（pyannote 模型文件，纯 numpy/VBx 实现）。人数选择：在 1..人数上限 内逐 k 用确定性 KMeans 初始化跑 VBx EM，按每帧 ELBO 选候选；与最高 ELBO 相差 ≤0.05 的近似并列候选优先取更大的有效簇数（避免稀疏真实说话人被略低的 ELBO 丢掉，同时保持单说话人 k=1 的明显优势）；上限缺省时才沿用 AHC 自动初始化。最后用三角权重/ Viterbi 平滑得到说话人轮次；聚类前用 ASR 词时间戳过滤与语音重叠不足 200ms 的静音/BGM 窗口（无词段保留其窗口；全被过滤时回退原窗口）。结合离线 ASR 的 token timestamp（`words` 内部字段）把每段文本按说话人切分为子段并输出 `speakerDiarization`；切分子段保留原段元数据（`embedding`/`rmsDbfs`/`speakerStability` 等，仅剥离 `words`）。切分时若 turn 边界晚落一个字（落在上一句标点后的首字之后），会把边界回吸到该标点后的词边界（最多 3 个 token / 800ms，只向前不向后），优先句末标点（`。！？；!?;`），没有再退回逗号等普通标点，避免把「陛下」「既然」「朕便」「行，那我…」这类下一说话人的句首词留给上一说话人。对段首/段尾的短碎片再做一次边界折叠：段首不超过 2 字且后接较长组的碎片，在无标点（`大|概`、`如今|混进`）或独立语气词（`哎，你新来的`）时并入后续较长组；多人审讯预设 ≥3 人时，逗号/顿号/冒号等续句标点开头的单字（`好，我听你的`）也并入后续较长组（双人对话默认保留 `好，我们走` 这类短应答切分）；句号/问号/叹号后的单字短应答（`好。我们走`）两种模式都保持切分。背景音乐/短剧音频中句内或段尾的单个/2 字短碎片（`判了无|罪。`、`盘查|的。`、`收拾干|净。`、`无赖。如|今`、`坐山观虎斗。至|于`、`无赖。如今|混进`）若夹在同一说话人两段之间且前后至少一侧无标点，或段尾单字前面无标点，则并回前一说话人组并合并相邻同说话人组；前后都有标点的真实单字短应答（`我们走。好。`）以及有标点的第三说话人短句（`亮出来，或者报官。`）保持切分。模型/权重/聚类任一步失败均 fail-open 回退既有 cam++ 前端聚类。

## 2. WS Query 与上下文传递

```text
WS /stt/ws/transcribe?model=paraformer-zh-streaming[&diarizationSession=<sessionId>]
```

- `sessionId`：前端每次开始多模式（dialogue/interrogation）录音时生成的唯一字符串（建议 UUID）；单人口述与右栏不传。
- 启动层 ASGI 包装中间件：
  - 在 WebSocket scope 解析 query 的 `diarizationSession`；
  - 通过 `contextvars.ContextVar` 将 `sessionId` 传入后续上游 `ws_transcribe`→`Session`→`TwoPassBackend.create_stream`/`TwoPassStream`（实现必须用 Python 单测证明 contextvar 跨上游 session task 可见）；
  - 无 `diarizationSession` 时 contextvar 为空，不触发任何说话人逻辑。
- 上游路由忽略未知 query 参数；不修改上游文件。

## 3. 说话人段记录（进程内）

`TwoPassStream.finalize()` 在既有离线转写与数字规范化后、发出 `BackendEvent(kind="final")` **之前**执行：

1. 若当前 stream 有 `sessionId`：
   - **会话全局时间轴**：上游每个 VAD 段新建一个 `FunasrStream`（其 `audio_time_ms` 从 0 开始、仅按本流 PCM 累加），无法单独给出会话全局位置。启动层在 `DiarizationMiddleware` 中为每个带 `diarizationSession` 的 WebSocket 连接创建内存 `SessionTimeline`，经 `diarization_timeline_var`（contextvar）传给上游 handler 及其子任务，并在 `finally` 中重置；不同连接互不共享、无全局泄漏。
   - `TwoPassStream.push_audio` 记录本 VAD 段每个 chunk 的 `ingest_ts`（首/末）；`finalize` 时若存在该连接的时间轴且有 ingest 时间戳：
     - 以该连接首个 ingest 时间戳为原点；
     - `pcmMs = pcmBytes / (16000*2) * 1000`；`candidateStartMs = max((firstIngest - origin) * 1000, (lastIngest - origin) * 1000 - pcmMs)`（均不小于 0）；
     - `startMs = max(上一段 endMs, candidateStartMs)`，`endMs = startMs + pcmMs`；
     - 段按时间单调不重叠，段间沉默缺口由相邻段的 ingest 时间差近似保留（`SilenceGap = next.startMs - prev.endMs`）。
   - 无时间轴或无 ingest 时间戳时回退到本地公式：`startMs = max(0, audioTimeMs - pcmBytes / (16000*2) * 1000)`、`endMs = audioTimeMs`。
   - **限制**：停顿缺口依赖客户端实时上行音频；非实时/批量客户端（chunk 到达快于/慢于音频时长）的 ingest 时间戳只能近似真实停顿，但段仍保证单调不重叠且 `endMs - startMs == pcmMs`。
   - 以本 VAD 段 PCM 提取 `cam++` 192 维 embedding（CPU，executor 中执行；首次会话才懒加载模型；失败则省略 `embedding`，不丢段/不抛错）；
   - 生成段记录 `{ id, startMs, endMs, text, embedding?, rmsDbfs?, speakerStability? }`，`text` 与即将发出的 final 文本一致；**最终 text 不含任何字母/数字/汉字（空文本）时不写会话表**（避免空噪声段独占说话人簇）：
     - `rmsDbfs`：本段 PCM 的 RMS 电平（dBFS），供前端过滤低能量噪声段；
     - `speakerStability`：段长 ≥4s 且 3 个等分块均含语音能量时，3 块 cam++ embedding 的最小两两余弦；前端低于阈值视为疑似多人/重叠段，不参与聚类核心；任一块失败则省略（fail-open）；
   - 2026-12-29：finalize 同时并行执行离线解码（带 token timestamp）、cam++ embedding 与（已配置且资产可用时）混合滑窗 embedding；最终文本与 token 时间对齐生成内部 `words`（`charStart/charEnd/startMs/endMs`），窗口 embedding 通过 `append_windows` 存入会话内部列表；二者均不持久化/不下发原始音频。
   - 追加到进程内会话表（追加成功后才 emit final 事件，保证前端在收到 `session.closed` 后查询能看到该段）。
2. 若未配置 `spk_model`/模型加载失败/embedding 抛错：段记录仍可只有 `{id,startMs,endMs,text}`（无 embedding），不影响 ASR final；模型未配置时整个 diarization 通道关闭但转写照常。
3. 不保存 PCM 音频；段记录内不含音频。

### 会话表约束

- 仅内存；key 为 `diarizationSession`；
- 最多 `MAX_DIARIZATION_SESSIONS=64` 会话、单会话最多 `MAX_SEGMENTS_PER_SESSION=20000` 段、单会话最多 `MAX_WINDOWS_PER_SESSION=20000` 个滑窗 embedding、TTL `DIARIZATION_TTL_MS=30*60*1000`（常量化，Python 测试固定）；
- 超限/过期淘汰最久未使用会话；不写日志中的转写/embedding 明文（只记数量/耗时元数据）；
- 无自动跨会话复用；查询后可由调用方 DELETE 清理（可选），TTL 仍兜底。

## 4. 查询接口

对外经 nginx `/stt/diarization/` 独立 location 透传（上游内部路径去掉 `/stt`，转发到 `/diarization/`）：

```http
GET /stt/diarization/sessions/{sessionId}[?speakers=N]
Authorization: Bearer <nginx 注入的内部 token>   # 独立限流桶 + auth_request/Bearer/审计保护；不设 Origin 403
```

- `speakers`：可选人数上限（1–8 的整数；非法/缺失忽略）；前端从模式预设（对话=2；审讯=2–4）传入。混合分离以 VBx 自动人数为主：自动人数 ≤ 上限时保留自动结果（单人录音在 3 人预设下仍为 1 人、双人录音仍为 2 人），仅自动人数超过上限时才压到上限（2026-12-30 修复单人被强制拆成多人）。

- 浏览器以同源 `fetch(GET, { credentials: "same-origin" })` 调用时**不发送 `Origin` 头**（仅 `Referer`），
  因此该只读查询入口不得套用 `/stt/` WS 握手的 Origin 403 门；身份由 `auth_request /_auth` +
  内部 Bearer 保护。`/stt/` 的 WebSocket 握手仍要求 Origin 精确匹配 `${OPENHIVE_ORIGIN}`。

响应 200（合法会话）：

```json
{
  "sessionId": "…",
  "segments": [
    {
      "id": "seg-1",
      "startMs": 0,
      "endMs": 3950,
      "text": "……",
      "embedding": [0.0123, -0.0456, "…192 个数值"],
      "rmsDbfs": -24.6,
      "speakerStability": 0.64
    }
  ]
}
```

- 会话不存在/已过期：`404` `{ "error": "session_not_found" }`。
- 缺 `sessionId` 或非法路径：`400`（或路由 404）；前端按失败处理并降级。
- 若某段无 embedding：`embedding` 字段省略（不是 `null` 数组）；前端标记低置信。
- `rmsDbfs` / `speakerStability` 可选：仅有限数字时输出，非法/缺省省略；前端解析到非有限值按形状非法失败。
- 前端聚类与低置信规则（2026-12-29，借鉴 pyannote）：聚类与质心归属前对全体有效主维度 embedding（低能量噪声除外）做**会话均值中心化 + 单位化**，平均连接层次聚类在该中心化空间计算；所有有有效主维度 embedding 的非核心段（短段/空白/纯语气词/疑似混合）按中心化余弦归属最近簇（不再按时间最近），仅缺 embedding/非法向量/低能量噪声（`rmsDbfs <= -45`）回退时间最近簇，非核心段一律低置信；短于 `400ms`、`rmsDbfs <= -45` 或 `speakerStability < 0.5` 的段不参与聚类核心；400–800ms 短句可进入聚类核心但置信一律 `low`（不再一刀切 800ms）；空白/纯语气词段在有其它有文本候选时不参与聚类核心；疑似混合段可在 UI 用段内文本拆分点（`textOffset`）手工拆给两个说话人。
- 2026-12-29 混合分离可用且成功时，响应在既有 `segments` 基础上增加可选 `speakerDiarization`（`segments` 可能已按词级时间戳切分为子段，`id` 形如 `seg-1` / `seg-1-p2`）：

```json
{
  "sessionId": "…",
  "segments": [
    { "id": "seg-1", "startMs": 0, "endMs": 500, "text": "你好" },
    { "id": "seg-1-p2", "startMs": 500, "endMs": 1200, "text": "世界" }
  ],
  "speakerDiarization": {
    "speakers": [{ "id": "s1" }, { "id": "s2" }],
    "assignments": [
      { "segmentId": "seg-1", "speakerId": "s1", "confidence": "high" },
      { "segmentId": "seg-1-p2", "speakerId": "s2", "confidence": "low" }
    ]
  }
}
```

- 该字段缺省（未配置混合模型/资产缺失/模型失败/无窗口/未产生分配）时保持旧形状 `{sessionId, segments}`，由前端做既有聚类；前端默认解析两种形状，`speakerDiarization` 存在且覆盖完整时**直接使用后端分配**（`s1→说话人1` 等），覆盖不完整/形状非法按契约失败或回退前端聚类。
- 响应只含段元数据、文本与（可选）匿名 speaker 分配；不返回音频、不返回内部 `words` 明文。
- 运行期边界：生产经 nginx `location /stt/`（WS：Origin/auth_request/限流/Bearer）与
  `location /stt/diarization/`（查询：auth_request/Bearer/审计；只读同源 GET 不设 Origin 403，
  独立限流桶，不套 `limit_conn voice_conn 1`，避免 WS 关闭握手期间查询撞 429），不能额外暴露公网端口；
  开发真栈经既有 Vite `/stt` 代理；测试用假响应/本地进程。

## 5. 配置与部署

`deploy/voice/stt/2pass/configs/2pass.yaml`（迁入仓库后的配置）新增/调整：

```yaml
backends:
  funasr:
    type: funasr-2pass
    options:
      # 现有 model / offline_model / punc_model / hotwords / max_offline_seconds 保持
      # vad_model: null：离线输入已是 VAD 边界段，内层 fsmn-vad 会二次切分丢上下文；
      # 标点改由启动层在离线解码后显式调用 ct-punc（FunASR 只在 vad 路径自动挂 punc）。
      vad_model: null
      spk_model: cam++            # 不填或 null ⇒ 说话人通道关闭（降级未分离）
      # 2026-12-29 混合分离（可选；缺资产 fail-open 回退 cam++ 聚类）
      diarization_model: wespeaker
      diarization_window_ms: 1500
      diarization_hop_ms: 500
      diarization_min_turn_ms: 600
limits:
  max_session_seconds: 10800      # ≥2 小时验收（原默认 3600 / deploy 300 需上调）
  max_sessions: 24
```

- `cam++` 模型：`speech_campplus_sv_zh-cn_16k-common`（约 27MB），CPU；`MODELSCOPE_CACHE` 指向本地模型目录；模型文件不进入 git；`deploy/voice/MODELS.md` + `models.sha256.example` 补充来源/许可/路径；`entrypoint.sh` 校验后执行自定义 2pass 启动层；`docker-compose.yaml` 挂载 `2pass` 代码与配置、更新 `STT__LIMITS__MAX_SESSION_SECONDS=10800`。
- 运行时默认：`hotwords: []`（不再携带演示词，按案件显式配置）；`limits.audio_queue_chunks: 1024`（约 41s 缓冲；2026-12-28 实测 CPU 竞争下 finalize 可到 5-8s，256 块仍会 `audio.dropped`）；finalize 中离线二遍与 cam++ embedding 并行提交到执行器，减少阻塞时长。
- 混合模型资产（CPU，可选、懒加载）：`models/openhive-diarization/wespeaker/pytorch_model.bin`（WeSpeaker ResNet34，约 26.6MB，CC-BY-4.0）+ `models/openhive-diarization/plda/{xvec_transform.npz,plda.npz}`（约 0.3MB，CC-BY-4.0）；可通过 `OPENHIVE_DIARIZATION_MODEL_DIR` / `OPENHIVE_DIARIZATION_PLDA_DIR` 覆盖目录。任一资产缺失或加载失败 ⇒ 不启用混合分离（回退既有前端聚类），不阻断启动。
- 无 GPU 依赖；不在单人口述/右栏会话加载 cam++/WeSpeaker（懒加载）；加载失败只影响说话人分离并降级单人转写。
- `deploy/voice/assert-assets.ts` 增加静态断言：长会话限制≥7200、spk_model 配置、2pass 挂载/入口、cam++ 模型示例路径、既有安全断言保持全过。

## 6. 失败与降级

| 情况 | 行为 |
|---|---|
| 无 `diarizationSession` / 单人口述 / 右栏 | 不提取 embedding、不写会话表、不加载 cam++；原 025/030 行为不变 |
| cam++ 未配置/懒加载失败/单段提取失败 | 段仍记录文本/时间；embedding 省略；前端低置信或整体未分离降级；不抛错阻塞 ASR |
| 查询 404/超时/形状非法 | 前端保留原始合成文本，提示「说话人分离不可用/未分离」，不伪造说话人 |
| 会话过期/超限 | 同查询失败降级；日志只记元数据，不记文本/embedding |
| 上游离线 ASR 失败 | 沿用现有 `TwoPassStream` fallback（流式 hypothesis）；段记录文本与实际发出 final 一致 |
| 混合模型资产缺失/加载失败/窗口提取失败/聚类失败 | 不写窗口或 snapshot 跳过混合分离，响应退回旧形状；前端继续使用既有 cam++ 聚类/降级；不影响 ASR final |
