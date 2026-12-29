# 语音模型清单（来源 / 许可 / 校验）

本文件只记录**模型从哪来、许可见哪、如何校验**。**唯一哈希源**是目标机生成的
`models.sha256`（格式见 `models.sha256.example`），本文件不复制任何哈希值。

---

## 1. 模型与来源

| 模型 | 用途 | 来源 | 许可 |
|---|---|---|---|
| `paraformer-zh-streaming`（FunASR） | 中文流式 ASR | FunASR 仓库 <https://github.com/modelscope/FunASR>，模型页见 ModelScope 的 `paraformer-zh-streaming` 条目 | 以 FunASR 仓库 `LICENSE` 与 ModelScope 模型页声明为准；部署前由资产管理员留档确认 |
| `silero_vad.onnx`（Silero VAD） | 语音活动检测（断句） | <https://github.com/snakers4/silero-vad> | MIT（以仓库 `LICENSE` 为准） |
| `speech_campplus_sv_zh-cn_16k-common`（cam++） | 说话人 embedding（192 维，CPU 懒加载；仅带 `diarizationSession` 的会话；混合分离不可用时的遗留聚类回退） | ModelScope <https://www.modelscope.cn/models/iic/speech_campplus_sv_zh-cn_16k-common>（CAM++ / 3D-Speaker，约 27MB） | Apache License 2.0（模型页声明，部署前由资产管理员留档确认） |
| `wespeaker-voxceleb-resnet34-LM`（WeSpeaker ResNet34） | 混合说话人分离的滑窗 embedding（256 维，CPU 懒加载；约 26.6MB） | HuggingFace <https://huggingface.co/pyannote/wespeaker-voxceleb-resnet34-LM>（上游 WeSpeaker / VoxCeleb） | CC-BY-4.0（模型页与 WeSpeaker 声明；部署前由资产管理员留档确认） |
| `xvec_transform.npz` + `plda.npz` | 混合分离的 x-vector 变换 / PLDA（VBx 聚类，约 0.3MB） | HuggingFace `pyannote/speaker-diarization-community-1` 的 `plda/` 子目录（CC-BY-4.0；离线导入） | CC-BY-4.0 |
| stt-server 运行时（非模型） | WebSocket / 推理服务 | <https://github.com/victoryangzhijie/stt-server>，固定 commit `9bd5e41c` | 以上游仓库 `LICENSE` 为准；本 feature 不派生镜像 |

目录约定（容器内 `/app/models`，对应仓库旁 `deploy/voice/models/`，不入 git）：

```text
models/
├── silero_vad.onnx                       # 025/030 参考配置（openhive.yaml）
├── funasr/
│   └── paraformer-zh-streaming/          # 025/030 参考配置
│       ├── model.pt
│       ├── config.yaml
│       └── tokens.json
└── models/iic/                           # ModelScope 缓存布局（MODELSCOPE_CACHE=/app/models）
    ├── speech_campplus_sv_zh-cn_16k-common/
    │   ├── campplus_cn_common.bin        # cam++ 权重（约 27MB）
    │   └── config.yaml
    └── ...                               # paraformer-zh-streaming / paraformer-zh / fsmn-vad / ct-punc
└── openhive-diarization/                 # 031 混合说话人分离（可选；缺失时 fail-open 回退 cam++ 聚类）
    ├── wespeaker/
    │   ├── pytorch_model.bin             # WeSpeaker ResNet34 权重（约 26.6MB）
    │   └── config.yaml
    └── plda/
        ├── xvec_transform.npz            # 256→128 x-vector 变换
        └── plda.npz                      # PLDA 模型
```

2pass 启动层（`deploy/voice/stt/2pass/configs/2pass.yaml`）按模型名从
`MODELSCOPE_CACHE/models/iic/<模型名>/` 解析：`paraformer-zh-streaming`、`paraformer-zh`、
`fsmn-vad`、`ct-punc` 与 `cam++`（`speech_campplus_sv_zh-cn_16k-common`，路径示例见
`models.sha256.example`）。cam++ 为 CPU 模型，无 GPU 依赖；模型文件不进 git。
混合分离（`diarization_model: wespeaker`）在 CPU 上懒加载 `openhive-diarization/wespeaker/`
与 `openhive-diarization/plda/`；任一目录/权重缺失时自动禁用混合分离并回退 cam++ 聚类（fail-open），
不会阻断启动。也可用环境变量 `OPENHIVE_DIARIZATION_MODEL_DIR` / `OPENHIVE_DIARIZATION_PLDA_DIR`
显式覆盖目录。

## 2. 校验（唯一哈希源）

```bash
# 目标机：下载模型后生成（见 quickstart §3.1 第 3 步）
(cd deploy/voice/models && find . -type f -exec sha256sum {} \; | sed 's#  \./#  #' | sort) \
  > deploy/voice/models.sha256
```

- `models.sha256` 是 `sha256sum` 文本格式：每行 `<哈希><两个空格><相对 /app/models 的路径>`。
- 容器入口 `entrypoint.sh` 启动前逐文件校验；不一致或缺失 ⇒ 退出非 0（容器 restart loop 是期望信号）。
- 当 `2pass.yaml` 配置了 `spk_model: cam++` 时，入口额外要求 cam++ 权重
  （`models/iic/speech_campplus_sv_zh-cn_16k-common/campplus_cn_common.bin`）已列入
  `models.sha256` 且校验通过；未配置/置空则不要求（说话人通道关闭，转写照常）。
  校验通过后入口 exec 仓库 `deploy/voice/stt/2pass/stt_2pass.py`。
- 仓库只提交 `models.sha256.example`（格式样例，占位值不是真实哈希）。
- 模型升级 ⇒ 重新生成 `models.sha256`；`MODELS.md` 仍只引用文件名，不写哈希。

## 3. 许可与分发注意

- 模型权重**不进 git**、不随镜像分发；生产环境离线导入（私有 registry 或 `docker save/load`）。
- 对外交付/二次分发前，按上表许可条款确认署名、再分发与商用范围。
- 本文件不替代法务意见；许可条款以各上游仓库/模型页原文为准。
