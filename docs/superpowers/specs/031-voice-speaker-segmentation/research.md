# Research: 语音转写说话人分离与分段（031）

**Date**: 2026-12-27 | **Feature**: `031-voice-speaker-segmentation`

## 0. 现状盘点（复用基础）

对本仓库与运行环境的检查结果：

- 共享语音层已存在：`packages/app/src/voice/{controller,support,capture-coordinator,model-source,proofread-api,types,voice-preview-strip,voice-proofread-strip,voice-button}`；`controller.ts` 负责麦克风/WS/状态机，WS URL 为 `/stt/ws/transcribe?model=...`，收到 `partial/final/error/session.closed`。
- 文档语音 030 已存在：`center/views/richtext/voice-{draft-store,draft-controller,proofread-chunks,insert-target,panel,panel-prefs}` 与 `richtext-view.tsx` 接线；完成单人口述、校对、长文本分段并行校对（≤600 全量 / >600 分 500 字并发 3）、插入、按路径草稿、生命周期、单路采集协调。
- 内核校对已存在：`packages/opencode/src/server/openhive/voice-proofread.ts`，`/openhive/voice/proofread`，已有 `建模型调用`/`整理专名词表`/`词表环境变量`/编辑清单护栏/`〔?原词〕` 标注支持。
- STT 两遍启动层位于外层工作区 `D:\project\study\openhive\tools\stt-2pass/`（`stt_2pass.py`、`zh_numbers.py`、`configs/2pass.yaml`）：流式 `paraformer-zh-streaming` + VAD + 离线 `paraformer-zh`/`fsmn-vad`/`ct-punc` + 热词 + 数字规范化；**当前不在 git 仓库内**。
- 本机 spike：i7-11700（8C16T，32GB，无 GPU）；`cam++` 模型加载约 1.2s；55.3s 合成 3 人中文对话（9 轮 + 1s 间隔，15 个 VAD 段）embedding 总计 0.95s（约 63ms/段）、聚类 0.06s、RSS 增量约 164MB；按发言时长说话人归属准确率 100%（干净轮流发言样本）；0.5–4s 短段跨说话人余弦相似度均低。
- 现有部署：`deploy/voice` 使用上游镜像 `openhive/stt-server:9bd5e41c`（不派生 Dockerfile），当前 `stt/openhive.yaml` 为流式单遍、`limits.max_session_seconds=300`；`deploy/voice` 有 `entrypoint.sh`、`docker-compose.yaml`、`assert-assets.ts`、`MODELS.md`。
- 现有 nginx `/stt/` 同源前门已做 Origin、限流、auth_request、WebSocket 升级与 Bearer 注入；Vite 真栈代理 `/stt` → STT 端口。

## 1. 决策清单（Decision / Rationale / Alternatives considered）

### D1. 模式范围与右栏隔离

- **Decision**：三模式（单人口述/双人对话/多人审讯）只加在 `.md/.txt` 文档编辑态 `DocumentVoice`；右栏 `SessionPanel` 保持 025 单人口述，不传会话参数、不加 UI。
- **Rationale**：用户明确边界；右栏是 AI 交互输入，不需要多说话人结构化产物；保持 025 回归风险最小。
- **Alternatives**：把模式选择下放共享语音层/右栏也支持（拒绝：范围扩大、右栏无文档结构产物，违背只做要求的事）；另建一套多说话人语音面板（拒绝：重复造录音/状态机/预览条）。

### D2. STT 自定义启动层纳入仓库

- **Decision**：先把外层 `tools/stt-2pass`（现有两遍启动层）纯搬迁到仓库 `deploy/voice/stt/2pass/`（独立提交，行为不变），再在仓库内扩展。
- **Rationale**：外层工作区不被 git 版本化，项目关键定制不可审计/不可随代码同步；搬入后 Python 测试、部署资产、真栈路径统一，符合 CLAUDE「项目产物放仓库内」。
- **Alternatives**：继续改外层目录（拒绝：不可版本化/两副本漂移）；修改 `/d/stt-server` 上游源码（拒绝：违反 025/宪法，升级冲突）；新写一个独立 STT 服务（拒绝：重复造 2pass/VAD/标点/热词）。

### D3. 说话人模型：FunASR `cam++`，CPU 懒加载

- **Decision**：使用 FunASR 生态的 `cam++`（`speech_campplus_sv_zh-cn_16k_common`，192 维 embedding，约 27MB），CPU 运行；`TwoPassBackend` 在首个带 `diarizationSession` 的会话才懒加载，单人口述/右栏永不加载也不提取。
- **Rationale**：spike 已在本机 CPU 验证可加载、快（约 63ms/段）、对干净 3 人轮流发言聚类准确；复用当前 FunASR 依赖，无新 npm/服务；懒加载避免单人口述额外开销。
- **Alternatives**：sherpa-onnx/3D-Speaker（未安装/未下载模型，需要额外部署包；可作后续替代）；pyannote（CPU 重、离线许可/打包复杂）；云端声纹（违反离线/合规）；多麦硬件（作为未来可选，不阻断 MVP）。

### D4. 说话人元数据通道（不改上游 stt-server）

- **Decision**：
  - 前端多模式录音在既有 WS URL 追加 query `diarizationSession=<uuid>`（单人口述/右栏不传，现有 URL 与单测不变）。
  - 自定义启动层用 ASGI 包装中间件读取 WS query 中的会话 ID，经 contextvar 传入现有 `TwoPassBackend.create_stream`/`TwoPassStream`。
  - `TwoPassStream.finalize()` 在生成离线文本后、发出 final 事件**之前**，把本 VAD 段的 `{id,startMs,endMs,text,embedding?}` 追加到进程内会话表（仅当有会话 ID；embedding 在 executor 中算，失败则省略 embedding 并保留段）。
  - 启动层挂载本地查询路由 `GET /diarization/sessions/{sessionId}`（对外经 nginx `/stt/` 前缀即 `/stt/diarization/sessions/{id}`），返回该会话段列表；前端停止后拉取并本地聚类；读取后可显式 DELETE 或 TTL 清理。
  - 会话表仅内存、有上限/TTL；不保存 PCM。
- **Rationale**：不改 `stt-server` 上游源码；复用同一条浏览器音频流，不复制第二路音频采集/上传；contextvar + ASGI 包装侵入最小；段记录先于 final 发出，避免「收到 session.closed 后查询尚未写入」竞态。
- **Alternatives**：另开一条 diarization WebSocket（重复音频上行/双 VAD 边界对齐问题）；在浏览器端缓存整场 PCM 后上传（2 小时音频内存/隐私不可接受）；修改 stt-server 原生 WS 协议（违背不修改上游源码）。

### D5. 聚类算法与说话人修正

- **Decision**：前端纯 TypeScript 实现确定性余弦平均连接层次聚类（`voice-speaker-cluster.ts`）：
  - 双人=固定 2；审讯默认 3、可配置 2–4（MVP 先按模式固定默认 2/3，保留 `presetSpeakers` 参数和 2–4 校验）；
  - 无 embedding 的段标记低置信并归到最近簇（若无有效簇则整体降级未分离）；簇置信度低于阈值（如段到质心平均余弦低于阈值或缺失 embedding）标 `low`；
  - 提供 `合并说话人`、`拆分/移动某轮次` 命令，轮次与两层展示重算；算法结果按确定性排序保证测试稳定。
- **Rationale**：spike 用 cosine+agglomerative 验证干净样本 100%；前端实现便于单测/无 Python ML 依赖；聚类无需服务端往返；阈值/算法独立纯函数可替换。
- **Alternatives**：Python 端聚类（需要新 HTTP 调用/状态与前端拆分；增加耦合）；k-means（需初始化随机性/人数，不如层次聚类对短序列稳定）；服务端声纹库（不授权/不合规）。

### D6. 复用既有语音栈与最小适配点

- **Decision**：
  - `voice/controller.ts` 只加可选 `diarizationSessionId?: () => string | undefined`（`VoiceControllerDeps`），`buildWsUrl` 仅在有值时追加 query；默认/右栏/既有测试 URL 不变。
  - `voice-draft-store.ts` 在既有 `VoiceDraft` 上增加**可选**字段（`mode`, `session`, `paragraph` 等），保持旧 `{text, proofread}` 形状与深相等测试；`清空全部语音草稿` 一并清会话/模式/段落状态。
  - `voice-draft-controller.ts` 增加模式分支和会话流程：继续用 `toggleRecording`/`onFinal`/`onError`/`cancelForLifecycle`/`insert` 现有状态机；单人口述走原 `startProofread` + 段落 pass；双人/审讯在自然收尾后走会话流水线；复用 `voice-proofread-chunks` 与 `proofread-api` 做轮次校对；复用 `capture-coordinator` 与现有 owner ID。
  - `voice-panel.tsx` 保留现有入口/面板/文本框/操作栏 `data-slot`；新增模式选择与结构化视图组件（`voice-session-view.tsx`），不新建第二个面板；继续复用 `voice-panel-prefs`、`VoicePreviewStrip`、`VoiceProofreadStrip`（text prop）。
  - `richtext-view.tsx` 的插入继续走既有 `插入语音文本`/`改草稿` 自动保存/冲突/撤销链路。
- **Rationale**：防重复造轮子；现有 025/030 测试是回归基线；可选字段/分支避免破坏默认路径。
- **Alternatives**：新建多说话人专用 controller/store/panel（拒绝：重复录音/状态/保存机制，回归风险大）；改造 025 右栏复用流程（拒绝：右栏必须保持单人口述）。

### D7. 单人口述段落排版 pass

- **Decision**：校对完成后调用新内核 `POST /openhive/voice/paragraph`；输入校对后全文 + provider/model；提示词只允许插入段落分隔符；要求模型回 JSON `{"text":"..."}`；后端严格校验「结果只在原文基础上插入 `\n`」——按双指针验证源文本是结果删除额外 `\n` 后的序列（原非换行字符与已有换行不被删除/改写），不满足则返回 `status:"failed"`；前端失败保留校对文本并提示，不覆盖。
- **Rationale**：把排版从校对提示词分离，避免「保留原空格与换行」与「改段」冲突；程序校验杜绝模型借分段改写内容；复用现有 path token/用户编辑作废。
- **Alternatives**：让校对提示词顺手分段（冲突，已证实效果不稳定）；前端规则按长度强制断段（不理解语义，段落生硬）；直接生成全文不校验（可能改写事实）。

### D8. 结构化整理层与事实校验

- **Decision**：
  - 新内核模块 `packages/opencode/src/server/openhive/voice-structure.ts`，注册 `POST /openhive/voice/paragraph` 与 `POST /openhive/voice/record`；复用 `voice-proofread.ts` 导出的 `建模型调用`/`整理专名词表`/`词表环境变量` 与相同 provider/model 解析、超时 fail-open 模式；不重写模型调用/thinking 配置。
  - `/record` 请求携带 mode（`dialogue`/`interrogation`）、speakers（id/label/role）、turns（id/speakerId/start/end/text）和 provider/model/glossary；模型输出 JSON blocks；后端解析并校验：
    - 块 schema、`sourceTurnIds` 必须来自请求 turns、问答块角色合法性（仅审讯）、非空；
    - 受保护事实：从来源 turns 提取数字/日期/金额/账号/电话/证件号/编号/数量、`〔?原词〕`、专名词表词项、否定/确定性短语；要求整理块保留（当前块所有来源 turn 的受保护 token 均在块文本中存在且未被改写）；输出中出现来源中不存在的新数字/词表词项 → 拒绝；
    - 校验失败的块转为 `fallback` 块（保来源 turn 引用与原因）；整批模型失败返回 failed；前端按块展示原始 turn 文本并提示。
  - 提示词分三套：段落、对话整理、审讯整理；审讯明确合并复述确认但保留确认关系、沉默不编造、不增事实/不下结论、存疑 `〔?原词〕`；对话不强制问答。
  - 整理层调用在角色映射完成后才触发；原始层校对按轮次调用既有 `/proofread`（复用客户端/分段逻辑）；角色映射/改名/合并拆分更新显示，编辑原始文本使整理稿标为过期并可重新生成；不在 MVP 自动跨会话学习。
- **Rationale**：事实保真与法律记录要求必须程序校验而非仅靠提示词；模型调用/词表复用现有 proofread 模块；结构化 blocks 支持来源引用和分块回退；后端校验防止不可信模型输出直接落地。
- **Alternatives**：复用 `/proofread` 输出纯文本整理（无结构/事实校验，不能满足双层/来源/回退）；前端校验事实（客户端可绕过且逻辑分散）；让 LLM 直接输出整篇任意文本（违背事实保护/误改风险）。

### D9. 长时会话与部署配置

- **Decision**：
  - `deploy/voice/stt/2pass/configs/2pass.yaml` 增加 `spk_model` 配置、`limits.max_session_seconds: 10800`（3 小时上限，覆盖 2 小时验收）；`deploy/voice/docker-compose.yaml` 的 `STT__LIMITS__MAX_SESSION_SECONDS` 调至 `10800`，`deploy/voice/stt/openhive.yaml`（如保留作为配置）同步长会话限制与 2pass 启动配置；`deploy/voice/entrypoint.sh` 改为执行自定义 2pass 启动层（挂载代码/配置），仍不派生镜像/不改上游源码；`MODELS.md`/`models.sha256.example`/`assert-assets.ts` 增加 cam++ 模型与配置断言。
  - 2pass 配置的 VAD `min_silence_ms: 800`、`max_utterance_ms: 30000` 保持（现有识别质量基线）；长沉默只由 VAD 无语音段自然跳过，段间 timestamps 计算 `SilenceGap`。
  - 会话存储内存上限：例如最多 64 个会话、单会话最多 20,000 段、TTL 30 分钟（数值在实现中常量可测；不含音频）——满足 2 小时数千段且避免无限增长。
- **Rationale**：当前 deploy 配置 `max_session_seconds=300` 会把 2 小时录音在第 5 分钟截断；必须显式调整。nginx `proxy_read_timeout 300s` 在持续音频帧下每帧重置，不需要改变（长静默仍持续发送音频帧）。自定义 2pass 是 025 扩展路线，不修改上游镜像。
- **Alternatives**：不调 limit（2 小时需求直接失败）；改上游 stt-server（违背约束）；新建独立 STT 服务（重复造轮子）；保存整场音频再离线处理（内存/隐私不符）。

### D10. 录音中编辑、模式切换与生命周期

- **Decision**：
  - 单人口述：现有 textarea 可编辑；模式切换遇未插入草稿时保持当前草稿模式并提示先插入/清空，不允许静默切换覆盖。
  - 双人/审讯：录音中 textarea `readOnly`，只展示实时转写；停止后原始层/整理层可编辑；`DocumentVoice` 卸载/切文档/分屏/隐藏时沿用 `cancelForLifecycle`（取消录音与在途会话/整理结果，保留已落草稿/结果，释放采集权）；会话 ID/segment/record 状态按路径保存、换项目/卸载按现有清空机制清理。
  - `voice-draft-store` 的路径 token 继续作废过期回包；多阶段任务（diarization 拉取→轮次校对→整理）持有本地任务身份 + 路径代次，清空/重录/取消/切换/插入使旧结果丢弃。
- **Rationale**：满足 FR-003/021/023，避免停止后重排覆盖用户输入；复用现有生命周期机制减少新状态机。
- **Alternatives**：多模式也允许录音中编辑并合并（复杂合并逻辑、MVP 边界外）；每次重挂新建状态（会丢草稿，违背 030 按路径保留）。

### D11. 测试策略与 TDD 文件前缀

- **Decision**：
  - 新增 031 测试文件全部使用 `voice031-*.test.ts(x)`（或 `e2e/voice/voice031-*.spec.ts`），与 030 现有 `voice-*.test.*` 覆盖守卫隔离，互不弱化；新增 `voice031-fr-coverage.test.ts` 检查 FR-001..FR-030；旧 `voice-fr-coverage.test.ts` 继续守 030 FR-001..022。
  - 后端新增 `openhive-voice-structure*.test.ts`（与 proofread 测试同构，复用假 Provider/实例库/路由测试模式）；Python 新增 `deploy/voice/stt/2pass/tests/*.py`（pytest + 假模型/ASGI 客户端/contextvar 测试；不下载真实模型于单测）；部署 `assert-assets.ts` 断言新配置/挂载/模型；真实 2 小时/真实录音/真 cam++ 人工验收单列，不冒充单测。
  - TDD：每条 FR 先红后绿；对关键行为（模式隔离、不分离/不落盘、段落改字符、聚类/轮次/合并拆分、未映射出原文、确认归并、事实校验放行、沉默编造、录音只读、降级、长时会话 store）做变异验证并记录。
- **Rationale**：项目要求严格 TDD 与 FR 覆盖守卫；前缀隔离防止新测试误满足旧守卫，测试分层适配 Bun/TS/Python/e2e。
- **Alternatives**：沿用 `voice-` 前缀（污染 030 守卫）；只写 e2e（慢/不稳定且无法覆盖纯逻辑/后端事实校验）；用真实 cam++ 模型做单测（慢、依赖网络/大文件，不符合 TDD-008）。

### D12. 失败降级与隐私

- **Decision**：沿用 030 fail-open 思路：
  - 说话人会话查询失败/无 segments/embedding 全缺失 → 回退现有单人原始转写，提示「说话人分离不可用」，不生成说话人标签；部分段缺 embedding → 低置信并允许手动修正；
  - LLM 段落/整理失败、超时、非法 JSON、事实校验失败 → 保留原始/已校对文本，失败块回退 fallback，不自动无限重试；
  - 不保存整场音频；embedding/段/轮次/块仅在内存；不写 localStorage/IndexedDB/项目文件；不建声纹库/跨会话身份；角色手动映射。
- **Rationale**：符合 Spec FR-024/025/026 及宪法数据隔离；用户可继续使用单人口述/原始转写。
- **Alternatives**：失败时阻塞或抛出（影响录音主链路）；把音频/embedding 持久化供失败重试（违反隐私/内存目标）；自动重试狂刷（资源/成本不可控）。

### D13. 风险与未决（不是 NEEDS CLARIFICATION）

- 真实单麦远场/同性别/交叉抢话的聚类准确率只能由真实样本人工验收；MVP 不承诺重叠分离（Spec 已明确）。
- 2 小时 CPU 耗时/内存需实测；spike 仅 55s 合成样本（已给出基线数值与设计目标），不把 spike 结果冒充 2h 验收。
- 2pass 自定义启动层迁入后需在真栈与目标机容器验证（Python 依赖/入口/模型挂载）；本机 Windows 能跑 Python 测试但 Docker/nginx 运行期仍按 025 口径记未跑（目标机）。
- 事实校验的受保护片段抽取初始规则（数字/日期/金额/账号/电话/证件号/数量、词表、否定/存疑）需在实现/测试中固定，真实样本误杀率人工抽查；宁可回退原文，不静默放行。
