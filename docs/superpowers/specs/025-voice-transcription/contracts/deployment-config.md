# 契约 · 部署配置（内核 / nginx / stt-server）

**目录**：`deploy/voice/`（新增；仓库此前无服务 compose，见 `docs/workspace/deploy-todo.md` D-08）。
**原则**：配置与密钥只经 env / secret / 只读卷；镜像与配置**都不进 git 模型权重**；生产启动不联网。

---

## 1. 内核（openhive）

| 变量 | 默认 | 必填 | 说明 |
|---|---|---|---|
| `OPENHIVE_VOICE_ENABLED` | 未设=关 | 否 | `"1"` 开；其余值关（fail-closed） |

- 改后**重启内核**才生效；前端刷新页面读取。
- 关闭后：`/me` 的 `features.voice=false`，麦克风按钮不渲染；其他功能零变化（FR-036）。

---

## 2. compose（`deploy/voice/docker-compose.yaml`）

```yaml
services:
  stt-server:
    image: openhive/stt-server:9bd5e41c        # 上游镜像原样；不派生新镜像
    restart: unless-stopped
    networks: [voice]
    entrypoint: ["/bin/sh", "/app/entrypoint.sh"]
    volumes:
      - ./entrypoint.sh:/app/entrypoint.sh:ro
      - ./stt/openhive.yaml:/app/configs/openhive.yaml:ro
      - ./models:/app/models:ro
      - ./models.sha256:/app/models.sha256:ro
    secrets: [stt_internal_token]
    environment:
      OMP_NUM_THREADS: "1"
      MKL_NUM_THREADS: "1"
      STT__SERVER__PORT: "8000"
      STT__LIMITS__MAX_SESSIONS: "24"
      STT__LIMITS__MAX_SESSION_SECONDS: "300"
    healthcheck:
      test: ["CMD", "python3", "-c",
             "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/readyz', timeout=3).getcode()==200 else 1)"]
      interval: 10s
      timeout: 5s
      retries: 3
      start_period: 120s                      # 模型加载慢，首轮别判死
    # 注意：不写 ports:

  nginx:
    image: nginx:1.27-alpine
    restart: unless-stopped
    depends_on: [stt-server]
    networks: [voice, edge]
    ports: ["80:80", "443:443"]
    entrypoint: ["/bin/sh", "/entrypoint.sh"]
    volumes:
      - ./nginx/entrypoint.sh:/entrypoint.sh:ro
      - ./nginx/templates:/etc/nginx/templates:ro
      - ./nginx/certs:/etc/nginx/certs:ro
      - ./logs:/var/log/nginx
    environment:
      OPENHIVE_ORIGIN: "${OPENHIVE_ORIGIN}"
      OPENHIVE_UPSTREAM: "${OPENHIVE_UPSTREAM}"
      STT_UPSTREAM: "http://stt-server:8000"
    secrets: [stt_internal_token]

networks:
  voice: { internal: true }
  edge: {}

secrets:
  stt_internal_token:
    file: ./secrets/stt_internal_token.txt
```

**硬约束**：

| 规则 | 判据 |
|---|---|
| stt-server **不发布宿主端口** | compose 里无 `ports:`；`ss -lntp` 无 8000 |
| token 不进 `.env`、不进 git | 只在 `secrets/`（`chmod 600`）与运行时 env |
| `/metrics` 不转发 | nginx 无 `location /metrics` |
| 生产不联网 | 镜像 `docker save/load` 或私有 registry；模型只读挂载 |
| **不派生 Dockerfile** | 上游 `deploy/Dockerfile` 已是非 root `stt` 用户 + `ENTRYPOINT stt-server` + `CMD --config /app/configs/mock.yaml`；本 feature 只需要换 entrypoint 与配置，镜像层零改动 |

---

## 3. 两个 entrypoint（都不需要新镜像）

### 3.1 stt-server：`deploy/voice/entrypoint.sh`

```sh
#!/bin/sh
set -eu
TOKEN_FILE=/run/secrets/stt_internal_token
[ -r "$TOKEN_FILE" ] || { echo "entrypoint: missing $TOKEN_FILE" >&2; exit 1; }
TOKEN=$(cat "$TOKEN_FILE")
[ -n "$TOKEN" ] || { echo "entrypoint: empty token; empty STT__AUTH__TOKENS allows ALL (refusing)" >&2; exit 1; }
export STT__AUTH__TOKENS="[\"$TOKEN\"]"

# 模型校验：/app/models.sha256 为 sha256sum 格式，由目标机模型目录生成（唯一哈希源）
# 仓库只含 models.sha256.example（格式样例）；真实文件按 quickstart §3.1 生成后再起栈
python3 - <<'PY'
import hashlib, pathlib, sys
base = pathlib.Path("/app/models")
bad = []
for line in pathlib.Path("/app/models.sha256").read_text(encoding="utf-8").splitlines():
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    want, rel = line.split(None, 1)
    p = base / rel.lstrip("*")
    got = hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else ""
    if got != want:
        bad.append(f"{rel}: want {want} got {got or 'MISSING'}")
if bad:
    print("\n".join(bad), file=sys.stderr)
    sys.exit(1)
PY

exec stt-server --config /app/configs/openhive.yaml --host 0.0.0.0
```

- 与上游 `CMD` 的差别只有：`--config` 换成 `openhive.yaml`，且**启动前**判 token 非空、模型校验和。
- 用 `python3` 做校验，不依赖镜像里是否有 coreutils 的 `sha256sum`。
- 失败一律退出非 0（容器进 restart loop 是**期望信号**：配置/模型不对就不该接流）。

### 3.2 nginx：`deploy/voice/nginx/entrypoint.sh`（包装 entrypoint）

```sh
#!/bin/sh
set -eu
TOKEN=$(cat /run/secrets/stt_internal_token)     # 读不到由 set -e 直接失败
[ -n "$TOKEN" ] || { echo "nginx entrypoint: empty stt token" >&2; exit 1; }
export STT_INTERNAL_TOKEN="$TOKEN"
exec /docker-entrypoint.sh nginx -g 'daemon off;'
```

**为什么不用 `/docker-entrypoint.d/40-stt-secret.sh`**：drop-in 脚本由
`docker-entrypoint.sh` 以**独立进程**（子 shell/直接执行）运行，脚本里的 `export` 只影响它自己，
随后的 `20-envsubst-on-templates.sh` 看不到。包装 entrypoint 在同一进程里先 `export` 再
`exec /docker-entrypoint.sh`，子进程继承环境 ⇒ envsubst 能渲染 `${STT_INTERNAL_TOKEN}`。
（文件名仍保留在 `deploy/voice/nginx/entrypoint.sh`，内容如上。）

---

## 4. nginx 模板变量

| 变量 | 来源 | 示例 |
|---|---|---|
| `OPENHIVE_ORIGIN` | compose `.env`（部署方填） | `https://openhive.example.police` |
| `OPENHIVE_UPSTREAM` | compose `.env` | `http://172.17.0.1:4096`（未容器化）或 `http://openhive:4096`（已容器化） |
| `STT_UPSTREAM` | compose | `http://stt-server:8000` |
| `STT_INTERNAL_TOKEN` | 包装 entrypoint 读 `/run/secrets/stt_internal_token` 后 export | 64 hex |

渲染：nginx 官方镜像的 `/docker-entrypoint.d/20-envsubst-on-templates.sh` 处理
`/etc/nginx/templates/*.template` → `/etc/nginx/conf.d/*.conf`。**不另写模板脚本。**

---

## 5. stt-server 配置（`deploy/voice/stt/openhive.yaml`）

来源：上游 `configs/funasr.yaml` 的副本 + 本 feature 的取值（**不修改上游仓库**）。

```yaml
vad:
  kind: silero
  model_path: /app/models/silero_vad.onnx
  threshold: 0.5

endpointing:
  pre_roll_ms: 300
  min_silence_ms: 500
  max_utterance_ms: 30000

stabilizer:
  min_partials: 2
  min_stable_ms: 400

backends:
  funasr:
    type: funasr
    options:
      model: /app/models/funasr/paraformer-zh-streaming
      pool_workers: 16
      chunk_size: [0, 10, 5]

models:
  paraformer-zh-streaming: funasr

limits:
  max_sessions: 24
  max_session_seconds: 300
  audio_queue_chunks: 64
  audio_overflow_policy: drop_oldest
```

环境覆盖（compose）：`STT__AUTH__TOKENS`、`STT__SERVER__PORT`、
`STT__LIMITS__MAX_SESSIONS`、`STT__LIMITS__MAX_SESSION_SECONDS`。

**鉴权红线**：`STT__AUTH__TOKENS` 为**空列表时放行一切**（源码事实）⇒ entrypoint 必须先判非空
（§3.1），否则「忘了挂 secret」会得到一台裸奔的 ASR 服务。

---

## 6. 健康与就绪

| 探针 | 语义 | 部署判据 |
|---|---|---|
| `GET /healthz` | 进程活着 | liveness（容器内 python 探针） |
| `GET /readyz` | 所有后端初始化完成 | `{"status":"ready"}` |
| 容器状态 | 进程在跑 | `running` 且非 restart loop（healthcheck 至少一次 healthy） |

**已知源码行为**：后端初始化失败 ⇒ lifespan **re-raise** ⇒ 进程退出（不是 `readyz: not_ready`）。
故部署门禁 =「容器 running **且** readyz=ready」；模型缺失在入口就被拦下（research D9）。

---

## 7. 回滚

| 级别 | 操作 | 影响 |
|---|---|---|
| 一级（入口） | 内核 env `OPENHIVE_VOICE_ENABLED=0` + 重启内核 | 按钮消失；其他零影响 |
| 二级（服务） | `docker compose stop stt-server nginx` | 语音不可用；openhive 主业务不经 nginx 时零影响 |
| 三级（nginx 摘除） | 把流量切回应急直连 openhive 端口 | 语音消失；主业务恢复原路径 |

一级与二级都必须实际演练（FR-063）；三级的应急路径在上线前保留（FR-057）。

---

## 8. 配置测试契约

| 用例 | 断言 |
|---|---|
| `FR-048 模型清单与入口校验` | 篡改任一模型文件 → 容器退出非 0；日志含文件名 |
| `FR-022 token 为空拒绝` | 不注入 secret / secret 为空 → 入口退出非 0（不得以空 tokens 启动） |
| `FR-026 端口不暴露` | compose 解析后 stt-server 无 `ports` |
| `FR-061 metrics 不可达` | 从 edge 网络 `curl /metrics` 失败 |
| `FR-060 healthz/readyz` | 200 / `ready` |
| `FR-053 max_sessions 生效` | 第 25 路收到 `error.capacity` + 4429 |

以上「配置解析类」可用脚本静态断言（`grep` 或 Bun 读 YAML 文本，**不依赖 `yq`**）；**运行时类**只能在目标环境跑。
