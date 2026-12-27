#!/bin/sh
set -eu
TOKEN_FILE=/run/secrets/stt_internal_token
[ -r "$TOKEN_FILE" ] || { echo "entrypoint: missing $TOKEN_FILE" >&2; exit 1; }
TOKEN=$(cat "$TOKEN_FILE")
[ -n "$TOKEN" ] || { echo "entrypoint: empty token; empty STT__AUTH__TOKENS allows ALL (refusing)" >&2; exit 1; }
export STT__AUTH__TOKENS="[\"$TOKEN\"]"

# 模型校验：/app/models.sha256 为 sha256sum 格式，由目标机模型目录生成（唯一哈希源）
# 仓库只含 models.sha256.example（格式样例）；真实文件按 quickstart §3.1 生成后再起栈
# 若 2pass.yaml 配置了 spk_model（说话人分离），还要求 cam++ 模型已列入 models.sha256
# 且校验通过（缺项/失配 ⇒ 拒绝启动）。
python3 - <<'PY'
import hashlib, pathlib, re, sys

base = pathlib.Path("/app/models")
bad = []
checked = []
for line in pathlib.Path("/app/models.sha256").read_text(encoding="utf-8").splitlines():
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    want, rel = line.split(None, 1)
    rel = rel.lstrip("*")
    p = base / rel
    got = hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else ""
    checked.append(rel)
    if got != want:
        bad.append(f"{rel}: want {want} got {got or 'MISSING'}")

spk_model = ""
cfg = pathlib.Path("/app/2pass/configs/2pass.yaml")
if cfg.is_file():
    for line in cfg.read_text(encoding="utf-8").splitlines():
        match = re.match(r"^\s*spk_model\s*:\s*(.*)$", line)
        if match:
            spk_model = match.group(1).split("#", 1)[0].strip().strip("\"'")
            break
if spk_model and spk_model.lower() not in ("null", "~", "none", "false"):
    campp = "speech_campplus_sv_zh-cn_16k-common/campplus_cn_common.bin"
    if not any(rel == campp or rel.endswith("/" + campp) for rel in checked):
        bad.append(
            f"spk_model: {spk_model} 已配置，但 /app/models.sha256 缺少 cam++ 校验项（{campp}）"
        )
if bad:
    print("\n".join(bad), file=sys.stderr)
    sys.exit(1)
PY

# 自定义两遍 STT 启动层：仓库 deploy/voice/stt/2pass 只读挂载到 /app/2pass。
# 不派生新镜像、不改上游 stt-server 源码；启动层作为外部后端类型导入 stt_server。
export PYTHONUTF8=1
export PYTHONPATH="/app/2pass${PYTHONPATH:+:$PYTHONPATH}"
export MODELSCOPE_CACHE="${MODELSCOPE_CACHE:-/app/models}"
exec python3 /app/2pass/stt_2pass.py --config /app/2pass/configs/2pass.yaml --host 0.0.0.0
