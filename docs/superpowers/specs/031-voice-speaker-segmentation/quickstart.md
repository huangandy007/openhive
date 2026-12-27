# Quickstart: 验证与验收指南（031 语音转写说话人分离与分段）

**Feature**: `031-voice-speaker-segmentation` | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

> 根目录 `bun test` 禁止；所有测试在受影响 package 内运行并带 `timeout`。未实际执行的项按 TDD-009 记为「未跑」，不得写成已覆盖。不提交/推送除非用户明确要求。

## 1. 前置条件

- Bun 1.4.4；仓库依赖已安装（不运行 `bun install` 以免污染 `bun.lock`，除非确需且随后核对）。
- 本机 Playwright 真 Chromium 路径：`C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe`（`E2E_BROWSER`）。
- Python 3.12 + 现有 STT 环境（FunASR 1.3.1、stt-server 源码路径、cam++ 模型已下载/离线导入）；具体路径按目标环境。
- 若跑真实 2pass/真栈：需要 `stt_server` Python 包（`PYTHONPATH=D:/stt-server/src;<仓库>/deploy/voice/stt/2pass`）、模型目录 `MODELSCOPE_CACHE=D:/stt-server/models`（或部署挂载路径）。

## 2. 运行自动化测试

### 2.1 前端（`packages/app`）

```bash
cd packages/app

# 单人口述/共享语音回归 + 新纯逻辑/控制器（按实际改动的测试文件）
timeout 180 bun test --conditions=solid --preload ./happydom.ts ./src/voice/proofread-api.test.ts ./src/center/views/richtext/voice031-turns.test.ts ./src/center/views/richtext/voice031-speaker-cluster.test.ts

timeout 240 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/center/views/richtext/voice-draft-store.test.tsx ./src/center/views/richtext/voice-draft-controller.test.tsx ./src/center/views/richtext/voice031-panel.test.tsx ./src/center/views/richtext/voice031-session-controller.test.tsx ./src/center/views/richtext/voice031-session-view.test.tsx ./src/center/views/richtext/voice031-richtext.test.tsx

# FR 覆盖守卫（30/30）
timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/center/views/richtext/voice031-fr-coverage.test.ts

# 既有 025/030 回归（右栏与文档单人口述）
timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/ai-session/session-panel.test.tsx ./src/center/views/richtext/voice-panel.test.tsx ./src/center/views/richtext/voice-richtext.test.tsx ./src/center/views/richtext/voice-fr-coverage.test.ts

timeout 300 bun run typecheck
```

> 文件名以实际实现为准；新 031 测试统一 `voice031-` 前缀，避免旧 030 覆盖守卫误收集；`voice031-fr-coverage.test.ts` 必须检查 FR-001..FR-030 全部有直接测试。

### 2.2 内核（`packages/opencode`）

```bash
cd packages/opencode
timeout 240 bun test ./test/server/openhive-voice-structure.test.ts ./test/server/openhive-voice-structure-prompt.test.ts ./test/server/openhive-voice-structure-route.test.ts
timeout 240 bun test ./test/server/openhive-voice-proofread.test.ts ./test/server/openhive-voice-proofread-prompt.test.ts ./test/server/openhive-voice-proofread-route.test.ts ./test/server/openhive-voice-proofread-context.test.ts ./test/server/openhive-voice-proofread-thinking.test.ts
timeout 300 bun run typecheck
```

覆盖：段落只插换行校验、record 三模式提示词/结构、确认归并/沉默/事实校验/fallback、鉴权/400/模型不可用 fail-open、既有 proofread 回归。

### 2.3 STT 自定义启动层（Python，迁移后 `deploy/voice/stt/2pass`）

```bash
cd deploy/voice/stt/2pass
PYTHONUTF8=1 PYTHONPATH="<仓库>/deploy/voice/stt/2pass;D:/stt-server/src" \
  timeout 180 python -m pytest tests -q
```

测试使用假 ASR/假 embedding 模型，不下载/不加载真实 cam++（除非单独 spike）：覆盖 WS query 会话 ID → contextvar → stream、段 `{startMs,endMs,text,embedding?}`、段先于 final 写入、无会话参数不提取/不加载、embedding 失败 fail-open、会话 TTL/上限/清理、GET 查询形状/404、2pass 配置 `max_session_seconds`/`spk_model`。

### 2.4 部署静态断言

```bash
cd <仓库根>
timeout 120 bun deploy/voice/assert-assets.ts
sh -n deploy/voice/entrypoint.sh
sh -n deploy/voice/nginx/entrypoint.sh
```

必须保持既有安全断言（stt-server 无宿主端口、`/stt/` WS 的 nginx Origin/auth_request/限流/`/metrics` 不暴露）并新增：2pass 代码/配置挂载、cam++ 模型清单/示例路径、长会话限制 ≥10800、入口执行 2pass 启动层；`/stt/diarization/` 只读 GET 不得设 Origin 403（浏览器同源 GET 不发送 Origin），保留 auth_request/内部 Bearer/独立限流/审计与置于 `/stt/` 之前的顺序。

## 3. 真浏览器 e2e（假 STT / 假 diarization / 假 structure）

```bash
cd packages/app
E2E_BROWSER="C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe" \
  timeout 300 bunx playwright test e2e/voice/voice031-three-modes.spec.ts --project=chromium-voice --reporter=line

# 030 单人口述与右栏回归
E2E_BROWSER="…/chrome.exe" timeout 600 bunx playwright test e2e/voice/document-voice.spec.ts --project=chromium-voice --reporter=line
```

e2e 夹具通过 `page.routeWebSocket` 假 STT（含保留 `diarizationSession` query）、`page.route` 假 `/stt/diarization/sessions/**` 与假 `/openhive/voice/{paragraph,record}`；断言：

1. `.md` / `.txt` 文档编辑态：模式选择出现、默认单人口述；右栏无模式选择；预览态无。
2. 单人口述：录音/停止→校对→只插换行→校验失败保留→插入；无说话人分离请求。
3. 双人对话：2 人聚类/轮次/时间/改名；默认原始层；点击整理对话→纪要；原始层仍需可切换；整理失败保留原文。
4. 多人审讯：3 人匿名聚类→未映射时无整理层/不调用 record→手动映射→整理稿问答/确认/fallback/来源定位→双层切换→插入两个出口。
5. 录音中只读（双人/审讯）与单人口述可编辑；模式切换遇草稿提示；失败降级提示；无 localStorage/IndexedDB 写入/无音频上传（路由/探针断言）。

## 4. 真实 2pass / 真栈手动验收（按环境执行）

1. 启动自定义 2pass STT（仓库 `deploy/voice/stt/2pass`；配置 `spk_model: cam++`、`limits.max_session_seconds: 10800`；模型目录含 paraformer/fsmn-vad/ct-punc/cam++），确认 `/healthz` 及 WS 连接；先跑单人口述回归确认不传 `diarizationSession` 时行为不变且 cam++ 未懒加载（日志元数据）。
2. 在多模式录音中确认 WS query 带 `diarizationSession`；停止后调用 `GET /stt/diarization/sessions/{id}` 能返回段与 embedding；`404`/失败时 UI 降级提示。经 nginx 前门验证时用**不带 Origin 的同源 GET**（浏览器同源 GET 不发送 Origin）：合法 Cookie 应为 `200`/`404`（不能是 `403`），无 Cookie 应为 `401`；并执行 `docker compose exec nginx nginx -t` 确认模板渲染后语法有效。
3. 用 2–3 人轮流发言的中文样本核对说话人归属（记录真实样本准确率/混淆；不承诺重叠分离）。
4. 审讯手动映射→整理稿核对：确认说明保留、口癖精简、关键数字/专名/否定/存疑 `〔?原词〕` 保留；故意注入校验失败样本确认 fallback/提示；来源跳转可定位。
5. 2 小时连续录音 CPU 长时验收（合成音频或真实/回放样本，按环境选）：记录 embedding/ASR/校对/整理耗时、内存峰值、停止后等待；不得整场重跑 ASR、不得音频落盘/内存无界增长。本机无法完成的目标机容器/nginx 运行期项按 025 口径记「未跑（目标机）」。
6. 目标机部署：`bun deploy/voice/assert-assets.ts`、`sh -n`、`deploy/voice/check.sh` 既有 11 项矩阵、回滚演练；新增 2pass/cam++ 模型哈希校验通过。

## 5. 真实模型/离线 spike 复核（可选）

```bash
# 只在本机离线执行，不上传音频；模型缓存指向本机目录
cd deploy/voice/stt/2pass  # 仓库路径（唯一源）
MODELSCOPE_CACHE='D:/stt-server/models' PYTHONUTF8=1 \
  timeout 300 python - <<'PY'
# 可复用 spike 脚本：VAD 段 → cam++ embedding → 聚类；打印段耗时/RSS/归属
PY
```

基线参考（2026-12-27 本机 i7-11700/8C16T/32GB）：cam++ 加载约 1.2s、15 段 embedding 0.95s（约 63ms/段）、聚类 0.06s、RSS 增量约 164MB、55s 3 人合成样本按发言时长归属 100%。真实 2 小时/真实审讯录音必须单独记录，不能以 spike 代替。

## 6. 未跑/缺口登记要求

- 真实验收（真实单麦审讯样本的说话人准确率、重叠发言失败矩阵、真实 2 小时 CPU 耗时、目标机 Docker/nginx/cam++ 模型部署）若未执行，必须在交付报告/`tdd-evidence`/运行报告中逐项写明「未跑」及原因与命令；
- 单测/假夹具结果不能写成真实模型/真实音频已验证；
- 每个 FR 的红→绿→变异记录与测试文件落点进入 `tdd-evidence.md`（实现阶段生成）；覆盖守卫缺失任一 FR 即失败。
