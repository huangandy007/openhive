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
