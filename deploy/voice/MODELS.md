# 语音模型清单（来源 / 许可 / 校验）

本文件只记录**模型从哪来、许可见哪、如何校验**。**唯一哈希源**是目标机生成的
`models.sha256`（格式见 `models.sha256.example`），本文件不复制任何哈希值。

---

## 1. 模型与来源

| 模型 | 用途 | 来源 | 许可 |
|---|---|---|---|
| `paraformer-zh-streaming`（FunASR） | 中文流式 ASR | FunASR 仓库 <https://github.com/modelscope/FunASR>，模型页见 ModelScope 的 `paraformer-zh-streaming` 条目 | 以 FunASR 仓库 `LICENSE` 与 ModelScope 模型页声明为准；部署前由资产管理员留档确认 |
| `silero_vad.onnx`（Silero VAD） | 语音活动检测（断句） | <https://github.com/snakers4/silero-vad> | MIT（以仓库 `LICENSE` 为准） |
| stt-server 运行时（非模型） | WebSocket / 推理服务 | <https://github.com/victoryangzhijie/stt-server>，固定 commit `9bd5e41c` | 以上游仓库 `LICENSE` 为准；本 feature 不派生镜像 |

目录约定（容器内 `/app/models`，对应仓库旁 `deploy/voice/models/`，不入 git）：

```text
models/
├── silero_vad.onnx
└── funasr/
    └── paraformer-zh-streaming/
        ├── model.pt
        ├── config.yaml
        └── tokens.json
```

## 2. 校验（唯一哈希源）

```bash
# 目标机：下载模型后生成（见 quickstart §3.1 第 3 步）
(cd deploy/voice/models && find . -type f -exec sha256sum {} \; | sed 's#  \./#  #' | sort) \
  > deploy/voice/models.sha256
```

- `models.sha256` 是 `sha256sum` 文本格式：每行 `<哈希><两个空格><相对 /app/models 的路径>`。
- 容器入口 `entrypoint.sh` 启动前逐文件校验；不一致或缺失 ⇒ 退出非 0（容器 restart loop 是期望信号）。
- 仓库只提交 `models.sha256.example`（格式样例，占位值不是真实哈希）。
- 模型升级 ⇒ 重新生成 `models.sha256`；`MODELS.md` 仍只引用文件名，不写哈希。

## 3. 许可与分发注意

- 模型权重**不进 git**、不随镜像分发；生产环境离线导入（私有 registry 或 `docker save/load`）。
- 对外交付/二次分发前，按上表许可条款确认署名、再分发与商用范围。
- 本文件不替代法务意见；许可条款以各上游仓库/模型页原文为准。
