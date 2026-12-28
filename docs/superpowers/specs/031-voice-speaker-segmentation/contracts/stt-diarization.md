# Contract: STT 会话说话人元数据与查询接口

**Feature**: `031-voice-speaker-segmentation` | **来源设计**: `docs/superpowers/specs/2026-12-27-语音转写说话人分离与分段-design.md`

## 1. 范围与复用

- 自定义两遍 STT 启动层从现有外层 `tools/stt-2pass` 纯搬迁入仓库 `deploy/voice/stt/2pass/` 后扩展；
- **不修改** `/d/stt-server` 上游源码、不改现有 `/ws/transcribe` 协议字段（仍由上游 stt-server 发送 partial/final/session.closed）；
- 浏览器既有 WS 路径不变：`/stt/ws/transcribe?model=paraformer-zh-streaming`；多模式录音额外带本地 query `diarizationSession=<id>`；缺省时行为与 025/030 完全一致（不提取 embedding、不写会话表、不加载 cam++）。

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
   - 生成段记录 `{ id, startMs, endMs, text, embedding? }`，`text` 与即将发出的 final 文本一致；
   - 追加到进程内会话表（追加成功后才 emit final 事件，保证前端在收到 `session.closed` 后查询能看到该段）。
2. 若未配置 `spk_model`/模型加载失败/embedding 抛错：段记录仍可只有 `{id,startMs,endMs,text}`（无 embedding），不影响 ASR final；模型未配置时整个 diarization 通道关闭但转写照常。
3. 不保存 PCM 音频；段记录内不含音频。

### 会话表约束

- 仅内存；key 为 `diarizationSession`；
- 最多 `MAX_DIARIZATION_SESSIONS=64` 会话、单会话最多 `MAX_SEGMENTS_PER_SESSION=20000` 段、TTL `DIARIZATION_TTL_MS=30*60*1000`（常量化，Python 测试固定）；
- 超限/过期淘汰最久未使用会话；不写日志中的转写/embedding 明文（只记数量/耗时元数据）；
- 无自动跨会话复用；查询后可由调用方 DELETE 清理（可选），TTL 仍兜底。

## 4. 查询接口

对外经 nginx `/stt/diarization/` 独立 location 透传（上游内部路径去掉 `/stt`，转发到 `/diarization/`）：

```http
GET /stt/diarization/sessions/{sessionId}
Authorization: Bearer <nginx 注入的内部 token>   # 独立限流桶 + auth_request/Bearer/审计保护；不设 Origin 403
```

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
      "embedding": [0.0123, -0.0456, "…192 个数值"]
    }
  ]
}
```

- 会话不存在/已过期：`404` `{ "error": "session_not_found" }`。
- 缺 `sessionId` 或非法路径：`400`（或路由 404）；前端按失败处理并降级。
- 若某段无 embedding：`embedding` 字段省略（不是 `null` 数组）；前端标记低置信。
- 响应只含段元数据与文本；不返回音频、不返回 speaker 标签（聚类在前端完成）。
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
      # 现有 model / offline_model / vad_model / punc_model / hotwords / max_offline_seconds 保持
      spk_model: cam++            # 不填或 null ⇒ 说话人通道关闭（降级未分离）
limits:
  max_session_seconds: 10800      # ≥2 小时验收（原默认 3600 / deploy 300 需上调）
  max_sessions: 24
```

- `cam++` 模型：`speech_campplus_sv_zh-cn_16k-common`（约 27MB），CPU；`MODELSCOPE_CACHE` 指向本地模型目录；模型文件不进入 git；`deploy/voice/MODELS.md` + `models.sha256.example` 补充来源/许可/路径；`entrypoint.sh` 校验后执行自定义 2pass 启动层；`docker-compose.yaml` 挂载 `2pass` 代码与配置、更新 `STT__LIMITS__MAX_SESSION_SECONDS=10800`。
- 运行时默认：`hotwords: []`（不再携带演示词，按案件显式配置）；`limits.audio_queue_chunks: 256`（约 10.2s 缓冲，避免 finalize 阻塞期间按上游 64 块默认值丢音频）；finalize 中离线二遍与 cam++ embedding 并行提交到执行器，减少阻塞时长。
- 无 GPU 依赖；不在单人口述/右栏会话加载 cam++（懒加载）；加载失败只影响说话人分离并降级单人转写。
- `deploy/voice/assert-assets.ts` 增加静态断言：长会话限制≥7200、spk_model 配置、2pass 挂载/入口、cam++ 模型示例路径、既有安全断言保持全过。

## 6. 失败与降级

| 情况 | 行为 |
|---|---|
| 无 `diarizationSession` / 单人口述 / 右栏 | 不提取 embedding、不写会话表、不加载 cam++；原 025/030 行为不变 |
| cam++ 未配置/懒加载失败/单段提取失败 | 段仍记录文本/时间；embedding 省略；前端低置信或整体未分离降级；不抛错阻塞 ASR |
| 查询 404/超时/形状非法 | 前端保留原始合成文本，提示「说话人分离不可用/未分离」，不伪造说话人 |
| 会话过期/超限 | 同查询失败降级；日志只记元数据，不记文本/embedding |
| 上游离线 ASR 失败 | 沿用现有 `TwoPassStream` fallback（流式 hypothesis）；段记录文本与实际发出 final 一致 |
