#!/bin/sh
set -eu
TOKEN=$(cat /run/secrets/stt_internal_token)     # 读不到由 set -e 直接失败
[ -n "$TOKEN" ] || { echo "nginx entrypoint: empty stt token" >&2; exit 1; }
export STT_INTERNAL_TOKEN="$TOKEN"
exec /docker-entrypoint.sh nginx -g 'daemon off;'
