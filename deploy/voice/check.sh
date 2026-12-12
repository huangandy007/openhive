#!/usr/bin/env bash
# deploy/voice/check.sh —— nginx 同源前门部署验收矩阵（11 项）
#
# 权威判据：docs/superpowers/specs/025-voice-transcription/contracts/nginx-security.md §6。
#
# 运行期脚本：需要已部署的 nginx + 内核 + stt-server。
# 本机（Windows，无 docker/nginx）只做静态检查，矩阵 11 项一律记「未跑（目标机）」：
#   sh -n deploy/voice/check.sh
#   bun deploy/voice/assert-assets.ts
#
# 用法（目标机，仓库根）：
#   export BASE_URL="https://openhive.example.police"
#   export COOKIE_FILE=/tmp/session-cookie.txt      # 合法会话 Cookie（同时含 openhive_uid）
#   export TOKEN_FILE=/run/secrets/stt_internal_token
#   export STT_HOST=stt-server STT_PORT=8000
#   export KERNEL_URL="http://172.17.0.1:4096"      # 第 11 项直连内核对比用
#   bash deploy/voice/check.sh
#
# 可选环境变量：
#   OPENHIVE_ORIGIN     合法 Origin（默认 = BASE_URL，必须与部署域精确一致）
#   EXTERNAL_HOST       设为 1 表示本脚本在**另一台主机**上运行（第 7/8 项才构成证据）；默认不设 ⇒ 第 7/8 项 SKIP
#   RATE_COOKIE_FILE    第 10 项专用账号 Cookie；**必须显式设置**（且未产生其他流量），未设置 ⇒ 第 10 项 SKIP
#   PROBE_PATH          第 11 项抽查的既有只读 GET 路径（默认 /openhive/categories）
#   STT_ACCESS_LOG      第 9 项审计日志（默认脚本旁 logs/stt-access.log）
#   STT_LOG_FILE        第 1 项可选：stt-server 日志文件（检查无 session.opened）
#   KERNEL_ACCESS_LOG   第 2 项可选：内核访问日志（检查无新增 /openhive/auth/me）
#   CURL_MAX_TIME       普通 curl 上限（默认 10 秒）
#   WS_MAX_TIME         WS 握手 curl 上限（默认 5 秒）
#   WS_MODEL            WS 查询参数 model（默认 paraformer-zh-streaming）
#
# 安全：绝不打印内部 token；关闭运行时命令回显。
# 失败不早停：11 项全部执行后统一汇总，任一 FAIL ⇒ 1；存在 SKIP ⇒ 2（未全过）；全 PASS ⇒ 0。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

OPENHIVE_ORIGIN="${OPENHIVE_ORIGIN:-}"
BASE_URL="${BASE_URL:-${OPENHIVE_HOST:+https://$OPENHIVE_HOST}}"
COOKIE_FILE="${COOKIE_FILE:-}"
COOKIE="${COOKIE:-}"
TOKEN_FILE="${TOKEN_FILE:-/run/secrets/stt_internal_token}"
STT_HOST="${STT_HOST:-stt-server}"
STT_PORT="${STT_PORT:-8000}"
KERNEL_URL="${KERNEL_URL:-${OPENHIVE_UPSTREAM:-}}"
PROBE_PATH="${PROBE_PATH:-/openhive/categories}"
EXTERNAL_HOST="${EXTERNAL_HOST:-}"
# 先记「是否显式设置」：后续默认回落 COOKIE_FILE 只是方便读文件，不能当成独立账号的证据。
RATE_COOKIE_FILE_EXPLICIT="${RATE_COOKIE_FILE:+1}"
RATE_COOKIE_FILE="${RATE_COOKIE_FILE:-$COOKIE_FILE}"
RATE_COOKIE="${RATE_COOKIE:-$COOKIE}"
STT_ACCESS_LOG="${STT_ACCESS_LOG:-$SCRIPT_DIR/logs/stt-access.log}"
STT_LOG_FILE="${STT_LOG_FILE:-}"
KERNEL_ACCESS_LOG="${KERNEL_ACCESS_LOG:-}"
CURL_MAX_TIME="${CURL_MAX_TIME:-10}"
WS_MAX_TIME="${WS_MAX_TIME:-5}"
WS_MODEL="${WS_MODEL:-paraformer-zh-streaming}"

if [ -z "$BASE_URL" ]; then
  echo "check.sh: 缺少 BASE_URL（或 OPENHIVE_HOST），无法执行运行期矩阵。" >&2
  echo "本机无 nginx/docker 时请只跑 sh -n 与 bun deploy/voice/assert-assets.ts（11 项记「未跑」）。" >&2
  exit 2
fi
BASE_URL="${BASE_URL%/}"
OPENHIVE_ORIGIN="${OPENHIVE_ORIGIN:-$BASE_URL}"

# 从文件读 Cookie；不打印内容。
if [ -z "$COOKIE" ] && [ -n "$COOKIE_FILE" ] && [ -r "$COOKIE_FILE" ]; then
  COOKIE="$(tr -d '\r\n' < "$COOKIE_FILE")"
fi
case "$COOKIE" in
  [Cc]ookie:*) COOKIE="${COOKIE#*: }" ;;
esac
if [ -z "$RATE_COOKIE" ] && [ -n "$RATE_COOKIE_FILE" ] && [ -r "$RATE_COOKIE_FILE" ]; then
  RATE_COOKIE="$(tr -d '\r\n' < "$RATE_COOKIE_FILE")"
fi
case "$RATE_COOKIE" in
  [Cc]ookie:*) RATE_COOKIE="${RATE_COOKIE#*: }" ;;
esac

PASSES=0
FAILS=0
SKIPS=0
FAILED_ITEMS=""
UNRUN_ITEMS=""
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

pass() { PASSES=$((PASSES + 1)); printf '%s %s … PASS\n' "$1" "$2"; }
fail() {
  FAILS=$((FAILS + 1))
  FAILED_ITEMS="${FAILED_ITEMS}${FAILED_ITEMS:+; }$1 $2"
  printf '%s %s … FAIL（%s）\n' "$1" "$2" "$3"
}
skip() {
  SKIPS=$((SKIPS + 1))
  UNRUN_ITEMS="${UNRUN_ITEMS}${UNRUN_ITEMS:+; }$1 $2"
  printf '%s %s … SKIP（%s）\n' "$1" "$2" "$3"
}
note() { printf '       %s\n' "$1"; }

# 从 curl -D 输出的首行取 HTTP 状态码。
status_code() {
  printf '%s\n' "${1:-}" | awk 'NR == 1 { print $2 }' | tr -d '\r'
}

# 发一次 WS 升级握手，只读到状态行就断开（不在 101 上等到 max-time）。
# 这样第 10 项才能真正在「1 秒内连发 7 次」，符合契约 §6 第 10 项的 burst 语义；
# --max-time 仍是硬上限。$1=Cookie，$2=Origin，$3=客户端 Authorization（可空，走 stdin 不回显）。
ws_status() {
  cookie="$1"
  origin="$2"
  authz="${3:-}"
  ws_url="$BASE_URL/stt/ws/transcribe?model=$WS_MODEL"
  if [ -n "$authz" ]; then
    printf 'Authorization: %s\n' "$authz" | curl -s -D - -o /dev/null \
      --max-time "$WS_MAX_TIME" \
      -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
      -H 'Sec-WebSocket-Version: 13' \
      -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
      -H "Origin: $origin" -b "$cookie" -H @- "$ws_url" 2>/dev/null | head -n 1
  else
    curl -s -D - -o /dev/null \
      --max-time "$WS_MAX_TIME" \
      -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
      -H 'Sec-WebSocket-Version: 13' \
      -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
      -H "Origin: $origin" -b "$cookie" "$ws_url" 2>/dev/null | head -n 1
  fi
}

# 无 Cookie 的 WS 握手（第 1 项）。
ws_status_nocookie() {
  origin="$1"
  ws_url="$BASE_URL/stt/ws/transcribe?model=$WS_MODEL"
  curl -s -D - -o /dev/null \
    --max-time "$WS_MAX_TIME" \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    -H "Origin: $origin" "$ws_url" 2>/dev/null | head -n 1
}

# 把 Cookie 里的 openhive_uid 换成指定值（其余 cookie 原样保留）。
with_uid() {
  base="$1"
  uid="$2"
  cleaned="$(printf '%s' "$base" | sed -e 's/[[:space:]]*openhive_uid=[^;]*//g' -e 's/^[[:space:]]*;//' -e 's/;[[:space:]]*;/;/g' -e 's/[[:space:]]*$//')"
  if [ -n "$cleaned" ]; then
    printf '%s; openhive_uid=%s' "$cleaned" "$uid"
  else
    printf 'openhive_uid=%s' "$uid"
  fi
}

rand_uid() {
  rand="$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' \n' || true)"
  if [ -z "$rand" ]; then rand="$(date +%s%N 2>/dev/null || true)"; fi
  if [ -z "$rand" ]; then rand="${RANDOM:-0}"; fi
  printf 'u%s.deadbeef' "$rand"
}

tcp_open() {
  timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null
}

require_cookie() {
  if [ -z "$COOKIE" ]; then
    fail "$1" "$2" "缺少 COOKIE 或可读的 COOKIE_FILE"
    return 1
  fi
  return 0
}

# ── 1. 无 Cookie 握手 → 401 ───────────────────────────────────────────────
check_01() {
  before=""
  if [ -n "$STT_LOG_FILE" ] && [ -r "$STT_LOG_FILE" ]; then
    before="$(grep -c 'session.opened' "$STT_LOG_FILE" 2>/dev/null || true)"
  fi
  line="$(ws_status_nocookie "$OPENHIVE_ORIGIN" || true)"
  code="$(status_code "$line")"
  if [ "$code" = "401" ]; then
    pass "[1/11]" "无 Cookie 握手 → 401"
  else
    fail "[1/11]" "无 Cookie 握手 → 401" "实得 ${code:-无状态行}"
  fi
  if [ -n "$before" ] && [ -n "$STT_LOG_FILE" ] && [ -r "$STT_LOG_FILE" ]; then
    after="$(grep -c 'session.opened' "$STT_LOG_FILE" 2>/dev/null || true)"
    if [ "$before" = "$after" ]; then
      pass "[1/11]" "stt-server 日志无新增 session.opened（计数 $before→$after）"
    else
      fail "[1/11]" "stt-server 日志无新增 session.opened" "计数 $before→$after（有并行流量时请复测）"
    fi
  else
    skip "[1/11]" "stt-server 日志无新增 session.opened" "未提供可读 STT_LOG_FILE；需 docker logs/人工复核"
  fi
}

# ── 2. 非法 Origin → 403，且不产生 /auth/me 子请求 ────────────────────────
check_02() {
  require_cookie "[2/11]" "非法 Origin 握手 → 403" || return 0
  before=""
  if [ -n "$KERNEL_ACCESS_LOG" ] && [ -r "$KERNEL_ACCESS_LOG" ]; then
    before="$(grep -c '/openhive/auth/me' "$KERNEL_ACCESS_LOG" 2>/dev/null || true)"
  fi
  line="$(ws_status "$COOKIE" "https://evil.example" "" || true)"
  code="$(status_code "$line")"
  if [ "$code" = "403" ]; then
    pass "[2/11]" "非法 Origin + 合法 Cookie → 403"
  else
    fail "[2/11]" "非法 Origin + 合法 Cookie → 403" "实得 ${code:-无状态行}"
  fi
  if [ -n "$before" ] && [ -n "$KERNEL_ACCESS_LOG" ] && [ -r "$KERNEL_ACCESS_LOG" ]; then
    after="$(grep -c '/openhive/auth/me' "$KERNEL_ACCESS_LOG" 2>/dev/null || true)"
    if [ "$before" = "$after" ]; then
      pass "[2/11]" "非法 Origin 未产生 /openhive/auth/me 子请求（计数 $before→$after）"
    else
      fail "[2/11]" "非法 Origin 未产生 /openhive/auth/me 子请求" "计数 $before→$after（有并行流量时请复测）"
    fi
  else
    skip "[2/11]" "非法 Origin 未产生 /openhive/auth/me 子请求" "未提供可读 KERNEL_ACCESS_LOG；需人工核对"
  fi
}

# ── 3. 合法 Origin + 合法 Cookie → 101 ────────────────────────────────────
check_03() {
  require_cookie "[3/11]" "合法握手 → 101" || return 0
  line="$(ws_status "$COOKIE" "$OPENHIVE_ORIGIN" "" || true)"
  code="$(status_code "$line")"
  if [ "$code" = "101" ]; then
    pass "[3/11]" "合法 Origin + 合法 Cookie → 101"
  else
    fail "[3/11]" "合法 Origin + 合法 Cookie → 101" "实得 ${code:-无状态行}"
  fi
}

# ── 4. 客户端 Bearer 被 nginx 覆盖；内部 4401 需 wscat ────────────────────
check_04() {
  require_cookie "[4/11]" "客户端 Authorization 被 nginx 覆盖" || return 0
  line="$(ws_status "$COOKIE" "$OPENHIVE_ORIGIN" "Bearer wrong" "" || true)"
  code="$(status_code "$line")"
  if [ "$code" = "101" ]; then
    pass "[4/11]" "客户端 Authorization: Bearer wrong 仍握手 101（由 nginx 注入内部 Bearer）"
  else
    fail "[4/11]" "客户端 Authorization: Bearer wrong 仍握手 101" "实得 ${code:-无状态行}"
  fi
  if [ -r "$TOKEN_FILE" ]; then
    token="$(tr -d '\r\n' < "$TOKEN_FILE")"
    if [ -n "$token" ]; then
      line2="$(ws_status "$COOKIE" "$OPENHIVE_ORIGIN" "Bearer $token" "" || true)"
      code2="$(status_code "$line2")"
      if [ "$code2" = "101" ]; then
        note "以内部 token 充当客户端 Bearer 亦为 101（被 nginx 覆盖；token 未回显）"
      else
        fail "[4/11]" "内部 token 充当客户端 Bearer 亦应为 101" "实得 ${code2:-无状态行}"
      fi
    fi
    unset token
  fi
  skip "[4/11]" "101 后内部 4401 观测" "需 wscat/人工（握手看不到关闭码）；已计入未跑清单"
}

# ── 5. 同一 Cookie 并发两路，第二路 429 ──────────────────────────────────
check_05() {
  require_cookie "[5/11]" "同一 Cookie 并发第二路 → 429" || return 0
  ws_url="$BASE_URL/stt/ws/transcribe?model=$WS_MODEL"
  first_headers="$TMP_DIR/first-ws-headers"
  curl -s -o /dev/null -D "$first_headers" --max-time 3 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    -H "Origin: $OPENHIVE_ORIGIN" -b "$COOKIE" "$ws_url" >/dev/null 2>&1 &
  first_pid=$!
  sleep 1
  first_line="$(head -n 1 "$first_headers" 2>/dev/null || true)"
  first_code="$(status_code "$first_line")"
  line="$(ws_status "$COOKIE" "$OPENHIVE_ORIGIN" "" || true)"
  code="$(status_code "$line")"
  kill "$first_pid" 2>/dev/null || true
  wait "$first_pid" 2>/dev/null || true
  if [ "$first_code" != "101" ]; then
    fail "[5/11]" "同一 Cookie 并发第二路 → 429" "第一路实得 ${first_code:-无状态行}，无法构成并发证据（可能前序项已占用配额）"
  elif [ "$code" = "429" ]; then
    pass "[5/11]" "同一 Cookie 并发第二路 → 429"
  else
    fail "[5/11]" "同一 Cookie 并发第二路 → 429" "第二路实得 ${code:-无状态行}"
  fi
}

# ── 6. 伪造/轮换 openhive_uid → 401 ──────────────────────────────────────
check_06() {
  require_cookie "[6/11]" "伪造 openhive_uid → 401" || return 0
  line="$(ws_status "$(with_uid "$COOKIE" 'deadbeef.0')" "$OPENHIVE_ORIGIN" "" || true)"
  code="$(status_code "$line")"
  if [ "$code" != "401" ]; then
    fail "[6/11]" "伪造 openhive_uid → 401" "实得 ${code:-无状态行}"
    return 0
  fi
  ok=1
  i=1
  while [ "$i" -le 10 ]; do
    line="$(ws_status "$(with_uid "$COOKIE" "$(rand_uid)")" "$OPENHIVE_ORIGIN" "" || true)"
    code="$(status_code "$line")"
    if [ "$code" != "401" ]; then
      ok=0
      note "第 $i 个随机 uid 实得 ${code:-无状态行}（期望 401）"
    fi
    i=$((i + 1))
  done
  if [ "$ok" = "1" ]; then
    pass "[6/11]" "连续轮换 10 个随机 openhive_uid 仍 401"
  else
    fail "[6/11]" "连续轮换 10 个随机 openhive_uid 仍 401" "存在非 401（见上）"
  fi
}

# ── 7. 从另一台主机直连 stt-server:8000 → 连接失败 ───────────────────────
check_07() {
  if [ "$EXTERNAL_HOST" != "1" ]; then
    skip "[7/11]" "从另一台主机直连 ${STT_HOST}:${STT_PORT} 应失败" \
      "同机执行不构成证据；请在另一台主机设 EXTERNAL_HOST=1 运行"
    return 0
  fi
  if tcp_open "$STT_HOST" "$STT_PORT"; then
    fail "[7/11]" "从另一台主机直连 ${STT_HOST}:${STT_PORT} 应失败" "TCP 连接成功（宿主端口已暴露）"
  else
    pass "[7/11]" "从另一台主机直连 ${STT_HOST}:${STT_PORT} 失败"
  fi
}

# ── 8. /metrics 从另一台主机不可达 ───────────────────────────────────────
check_08() {
  if [ "$EXTERNAL_HOST" != "1" ]; then
    skip "[8/11]" "从另一台主机访问 /metrics 应失败" \
      "同机执行不构成证据；请在另一台主机设 EXTERNAL_HOST=1 运行"
    return 0
  fi
  if curl -s -o /dev/null --max-time "$CURL_MAX_TIME" "http://$STT_HOST:$STT_PORT/metrics" 2>/dev/null; then
    fail "[8/11]" "从另一台主机访问 /metrics 应失败" "得到 HTTP 响应（/metrics 被转发或端口已暴露）"
  else
    pass "[8/11]" "从另一台主机访问 /metrics 失败"
  fi
}

# ── 9. 审计日志 8 列、无 query、无 Cookie ─────────────────────────────────
check_09() {
  if [ ! -r "$STT_ACCESS_LOG" ]; then
    skip "[9/11]" "审计日志抽查（8 列 / 无 query / 无 Cookie）" "无法读取 $STT_ACCESS_LOG；需在目标机指到挂载日志"
    return 0
  fi
  line="$(grep -v '^[[:space:]]*$' "$STT_ACCESS_LOG" 2>/dev/null | tail -n 1 || true)"
  if [ -z "$line" ]; then
    fail "[9/11]" "审计日志抽查（8 列 / 无 query / 无 Cookie）" "日志为空（前序 101 应产生记录）"
    return 0
  fi
  nf="$(printf '%s\n' "$line" | awk -F '\t' '{ print NF }')"
  req="$(printf '%s\n' "$line" | awk -F '\t' '{ print $4 }')"
  problems=""
  if [ "$nf" != "8" ]; then problems="${problems}列数 ${nf}≠8; "; fi
  case "$req" in
    *\?*) problems="${problems}请求行含 query; " ;;
  esac
  # R2：按审计日志 8 列的字段内容判定（大小写不敏感，匹配 cookie: 头），
  # 不按整行裸词匹配 Cookie——否则 User-Agent 等字段里含「Cookie」会误报。
  if printf '%s\n' "$line" | tr '[:upper:]' '[:lower:]' \
    | awk -F '\t' '{ for (i = 1; i <= NF; i++) if ($i ~ /cookie:/) { found = 1 } } END { exit(found ? 0 : 1) }'; then
    problems="${problems}字段含 Cookie 头; "
  fi
  if [ -z "$problems" ]; then
    pass "[9/11]" "审计日志 8 列、无 query、无 Cookie（末行）"
  else
    fail "[9/11]" "审计日志 8 列、无 query、无 Cookie" "$problems"
  fi
}

# ── 10. 握手频率：前 6 次 101、第 7 次 429、6 秒后恢复 1 次 ───────────────
check_10() {
  # 第 3/5 项已消耗同账号令牌桶：回落 COOKIE_FILE 会让第 7 次（甚至更早）就 429，必须独立账号。
  if [ -z "$RATE_COOKIE_FILE_EXPLICIT" ]; then
    skip "[10/11]" "握手频率 limit_req" "第 10 项需独立测试账号；请显式设置 RATE_COOKIE_FILE（未产生其他流量）"
    return 0
  fi
  if [ -z "$RATE_COOKIE" ]; then
    fail "[10/11]" "握手频率 limit_req" "已设置 RATE_COOKIE_FILE 但无法读取 Cookie"
    return 0
  fi
  unexpected=""
  i=1
  while [ "$i" -le 7 ]; do
    line="$(ws_status "$RATE_COOKIE" "$OPENHIVE_ORIGIN" "" || true)"
    code="$(status_code "$line")"
    if [ "$i" -le 6 ]; then
      want="101"
    else
      want="429"
    fi
    if [ "$code" != "$want" ]; then
      unexpected="${unexpected}第${i}次=${code:-无状态行}(期望${want}); "
    fi
    i=$((i + 1))
  done
  sleep 6
  line="$(ws_status "$RATE_COOKIE" "$OPENHIVE_ORIGIN" "" || true)"
  code="$(status_code "$line")"
  if [ "$code" != "101" ]; then
    unexpected="${unexpected}6秒后恢复=${code:-无状态行}(期望101); "
  fi
  if [ -z "$unexpected" ]; then
    pass "[10/11]" "1 秒级连发 7 次：前 6 次 101、第 7 次 429；6 秒后恢复 1 次"
  else
    fail "[10/11]" "1 秒级连发 7 次：前 6 次 101、第 7 次 429；6 秒后恢复 1 次" "$unexpected"
  fi
}

# ── 11. 既有 /openhive/* 路径经 nginx 与直连内核等价 ──────────────────────
content_type_of() {
  # R3：文件缺 content-type 行时 grep 返回 1（pipefail 下即函数非 0），赋值调用会触发 set -e，
  # 使整个矩阵提前终止、无汇总。函数内吞掉该失败：恒返回 0，缺头部时输出空串，
  # 由调用方 [ "$via_ct" != "$direct_ct" ] 如实判「不等」。
  grep -i '^content-type:' "$1" 2>/dev/null | head -n 1 | tr -d '\r' \
    | tr '[:upper:]' '[:lower:]' | sed -e 's/[[:space:]]*$//' || true
}

normalize_body() {
  if command -v jq >/dev/null 2>&1; then
    jq -S . "$1" 2>/dev/null || cat "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m json.tool "$1" 2>/dev/null || cat "$1"
  else
    cat "$1"
  fi
}

compare_path() {
  path="$1"
  tag="$(printf '%s' "$path" | tr '/' '_')"
  via_body="$TMP_DIR/via$tag.body"
  via_head="$TMP_DIR/via$tag.head"
  direct_body="$TMP_DIR/direct$tag.body"
  direct_head="$TMP_DIR/direct$tag.head"
  via_code="$(curl -s -o "$via_body" -D "$via_head" -w '%{http_code}' --max-time "$CURL_MAX_TIME" -b "$COOKIE" "$BASE_URL$path" 2>/dev/null || true)"
  direct_code="$(curl -s -o "$direct_body" -D "$direct_head" -w '%{http_code}' --max-time "$CURL_MAX_TIME" -b "$COOKIE" "${KERNEL_URL%/}$path" 2>/dev/null || true)"
  normalize_body "$via_body" > "$TMP_DIR/via$tag.norm" 2>/dev/null || true
  normalize_body "$direct_body" > "$TMP_DIR/direct$tag.norm" 2>/dev/null || true
  via_ct="$(content_type_of "$via_head")"
  direct_ct="$(content_type_of "$direct_head")"
  problems=""
  if [ "$via_code" != "$direct_code" ]; then
    problems="${problems}状态 ${via_code:-无}≠${direct_code:-无}; "
  fi
  if [ "$via_ct" != "$direct_ct" ]; then
    problems="${problems}content-type 不等; "
  fi
  if ! cmp -s "$TMP_DIR/via$tag.norm" "$TMP_DIR/direct$tag.norm"; then
    problems="${problems}响应体不等; "
  fi
  if [ -z "$problems" ]; then
    note "$path 经 nginx 与直连内核等价（状态 ${via_code:-无}）"
    return 0
  fi
  note "$path 不等价：$problems"
  return 1
}

check_11() {
  if [ -z "$KERNEL_URL" ]; then
    skip "[11/11]" "既有 /openhive/* 路径转发无回归" "未提供 KERNEL_URL/OPENHIVE_UPSTREAM，无法直连内核对比"
    return 0
  fi
  require_cookie "[11/11]" "既有 /openhive/* 路径转发无回归" || return 0
  bad=0
  compare_path "$PROBE_PATH" || bad=1
  compare_path "/openhive/auth/me" || bad=1
  if [ "$bad" = "0" ]; then
    pass "[11/11]" "既有 /openhive/* 路径经 nginx 与直连内核等价（$PROBE_PATH、/openhive/auth/me）"
  else
    fail "[11/11]" "既有 /openhive/* 路径经 nginx 与直连内核等价" "见上；原路径转发有回归（FR-057/SC-016）"
  fi
}

check_01
check_02
check_03
check_04
check_05
check_06
check_07
check_08
check_09
check_10
check_11

printf '\n汇总：PASS %d，FAIL %d，SKIP %d\n' "$PASSES" "$FAILS" "$SKIPS"
if [ -n "$UNRUN_ITEMS" ]; then
  printf '未跑/需人工：%s\n' "$UNRUN_ITEMS"
fi
if [ "$FAILS" -gt 0 ]; then
  printf '失败项：%s\n' "$FAILED_ITEMS" >&2
  exit 1
fi
if [ "$SKIPS" -gt 0 ]; then
  printf '矩阵未全过：SKIP %d 项未跑（不计入全过）\n' "$SKIPS" >&2
  exit 2
fi
printf '11 项矩阵通过（无 SKIP、无 FAIL）\n'
exit 0
