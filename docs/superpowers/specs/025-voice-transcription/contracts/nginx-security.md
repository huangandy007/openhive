# 契约 · nginx 同源前门（鉴权 / 来源 / 限流 / 审计）

**目标**：浏览器只看到同源 HTTPS；语音端口不暴露；身份只在 nginx 与内核之间流转。

---

## 1. 位置表

| 位置 | 作用 | 关键指令 |
|---|---|---|
| `location = /_auth` | 内部鉴权子请求 | `internal;` `proxy_pass ${OPENHIVE_UPSTREAM}/openhive/auth/me;` `proxy_pass_request_body off;` 透传 `Cookie`，并注入内部头 `X-Openhive-Voice-Auth: 1` |
| `location /stt/` | 语音入口 | Origin 校验 → 限流 → `auth_request /_auth` → WS 升级 → 内部 Bearer |
| `location /openhive/` | 内核 API/身份 | 普通反向代理（**不得**再套 `auth_request`，否则递归）；**剥掉**客户端自带的 `X-Openhive-Voice-Auth` |
| `location /` | SPA | 普通反向代理 |

`/metrics` **不配置任何 location**（只在 Docker 网络内、由 stt-server 自己监听；不接受来自 nginx 的转发）。

---

## 2. 请求处理顺序（有源码依据）

```text
rewrite 阶段    if ($voice_origin_ok = 0) return 403        # 唯一允许的 if：只做 return
preaccess 阶段  limit_conn / limit_req（键 $voice_user，来自签名 cookie）
access 阶段     auth_request /_auth                          # 内核在这条子请求上验签 uid
                auth_request_set $openhive_user $upstream_http_x_user_id
content 阶段    proxy_pass → stt-server（注入 Authorization / X-User-Id）
log 阶段        写 /stt/ 审计日志
```

**为什么限流键不是 `$openhive_user`**：`limit_conn` 注册在 **`NGX_HTTP_PREACCESS_PHASE`**
（nginx 1.27 源码 `ngx_http_limit_conn_module.c:750`），`auth_request` 在 **`NGX_HTTP_ACCESS_PHASE`**
（`ngx_http_auth_request_module.c:351`），`auth_request_set` 在子请求返回后（access 之后）才赋值。
若按设计草图用 `$openhive_user` 作键，限流那一刻是空串，而 nginx 对空 key **不计入**
⇒ **一整条限流静默失效**。`limit_req` 同属 preaccess 组（`ngx_http_limit_req_module.c:1094`，
nginx 1.27.0 源码实测），故两者统一用网关下发的签名 cookie
`$cookie_openhive_uid`（`<policeNo>.<hmac>`）作键；`$openhive_user` 只用于上游注入与审计。

**为什么不再写 `if ($openhive_user = "") { return 401; }`**：`if` 在 **rewrite** 阶段执行，
那时 `auth_request_set` 还没跑，变量恒为空 ⇒ 加了它**每个请求都 401**。鉴权失败必须由
`auth_request` 自己判：`/me` 返回 401 时 nginx 直接拒绝，不需要额外判断。
「`/me` 200 但缺 `X-User-Id`」这种状态在契约里就不存在（见 §4），由网关单测钉住，不在 nginx 补刀。

**uid 为什么必须验签**：限流键是 cookie，若内核不校验，脚本可以每次握手换一个随机
`openhive_uid` ⇒ 每换一次就换一个限流桶 ⇒ 每用户 1 路 / 10 次每分钟**全部绕过**。
故 `/_auth` 子请求带内部头 `X-Openhive-Voice-Auth: 1`，内核在该子请求上把 cookie 的
`<policeNo>.<hmac>` 与**当前会话身份**做恒定时间比较，缺失/不符直接 401
（规则见 [auth-me.md](./auth-me.md) §3）。普通 `/me`（无内部头）不验签、照常刷新 cookie，
不影响任何既有调用方。`/openhive/` 公开路径显式清空该内部头，防止客户端伪造。

**Origin 在鉴权之前**：不合法来源直接 403，**不产生** `/auth/me` 子请求（FR-019 / US2-2）。

---

## 3. 必需指令（验收逐条核对）

```nginx
# —— 限流键（cookie 在请求解析早期可用）——
map $cookie_openhive_uid $voice_user { default $cookie_openhive_uid; "" ""; }
map $http_origin $voice_origin_ok {
    default 0;
    "${OPENHIVE_ORIGIN}" 1;   # 由模板变量渲染；精确匹配，含端口
}

limit_conn_zone $voice_user zone=voice_conn:10m;
limit_req_zone  $voice_user zone=voice_req:10m rate=10r/m;
limit_conn_status 429;        # 默认是 503
limit_req_status  429;        # 默认是 503

location = /_auth {
    internal;
    proxy_pass ${OPENHIVE_UPSTREAM}/openhive/auth/me;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Cookie $http_cookie;
    proxy_set_header X-Openhive-Voice-Auth "1";   # 让内核验签 openhive_uid
    proxy_set_header Upgrade "";                  # 子请求不是 WS，别把 Upgrade 带过去
    proxy_set_header Connection "";
}

location /openhive/ {
    proxy_set_header X-Openhive-Voice-Auth "";    # 剥掉客户端伪造的内部头
    # …既有反代指令…
}

location /stt/ {
    if ($voice_origin_ok = 0) { return 403; }

    limit_conn voice_conn 1;
    limit_req zone=voice_req burst=5 nodelay;

    auth_request /_auth;
    auth_request_set $openhive_user $upstream_http_x_user_id;

    proxy_pass ${STT_UPSTREAM}/;          # /stt/ws/transcribe → /ws/transcribe
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Authorization "Bearer ${STT_INTERNAL_TOKEN}";
    # 仅排障用：stt-server 源码不消费该头，服务端任何判定都不得依赖它
    proxy_set_header X-User-Id $openhive_user;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_buffering off;
    proxy_read_timeout 300s;              # 半开连接的唯一兜底（见 §4 注）
    proxy_send_timeout 300s;
    access_log /var/log/nginx/stt-access.log stt_meta;
}
```

> `if` 只用于 `return`（安全用法）。`${...}` 是部署模板变量，由 nginx 官方镜像的
> `/docker-entrypoint.d/20-envsubst-on-templates.sh` 渲染；nginx 自带的 `$variable` 不受影响。
> `STT_INTERNAL_TOKEN` 必须先成为环境变量——由**包装 entrypoint** 导出，不用 drop-in 脚本
> （drop-in 是独立进程，`export` 传不进 envsubst；见 [deployment-config.md](./deployment-config.md) §3）。

**`burst=5` 的语义**：令牌桶长期均值仍是 10 次/分，但允许短时突发 5 次（用户连点重试不会立刻
429）。若现场要求「严格 10 次/分、第 11 次立即拒绝」，把 `burst` 调成 1（或部署前与安评确认口径）；
这条在 `check.sh` 之外由部署参数决定，不改代码。

---

## 4. 状态码契约

| 场景 | 状态 | 是否创建 stt-server 会话 | 浏览器可见性 |
|---|---|---|---|
| 未登录（无/坏会话 Cookie） | 401（来自 `/me`） | 否 | WS 连接失败（无状态码） |
| Origin 不匹配 | 403 | 否（且不产生 `/auth/me` 子请求） | WS 连接失败 |
| `openhive_uid` 缺失/与当前会话不符（内部头下） | 401（来自 `/me`） | 否 | WS 连接失败 |
| 同一 `$voice_user` 第二路 | 429 | 否 | WS 连接失败 |
| 握手频率超限 | 429 | 否 | WS 连接失败 |
| 内部 Bearer 缺失/错误 | 101 后 `error` + 4401 | 是（随即关闭） | 可精确提示 |
| 全局容量满 | 101 后 `error` + 4429 | 是（随即关闭） | 可精确提示 |
| 模型未映射 | 101 后 `error` + 4404 | 是（随即关闭） | 可精确提示 |

**已知不可精确化**：浏览器 WebSocket API 不暴露握手 HTTP 状态码 ⇒ 前三类网关级拒绝只能给
「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」的组合文案（与 zh 词典 `voice.error.busy` / `voice.error.rateLimited` 一致），不谎称具体原因。

**半开连接（FR-071）**：stt-server 的 `max_session_seconds` **只在收到入站消息时检查**（源码注释：
无后台定时器）⇒ 浏览器崩溃后不再发音频时，服务端不会自行超时。清理路径靠 nginx
`proxy_read_timeout 300s`：300 秒无上行即断开上游 WS，连接槽随之释放。前端 429 提示必须允许重试，
且最坏等待上限就是这个 300 秒（与 `max_session_seconds=300` 同值，用户感知一致）。

**已知不设防**：「`/me` 200 但不带 `X-User-Id`」在 nginx 无法于 access 之后条件拒绝（`if` 在 rewrite）。
该状态由网关代码保证不存在，测试断言「200 + 有身份 ⇒ 必带该头」，不在 nginx 加伪判据。

---

## 5. 审计格式

```nginx
log_format stt_meta '$time_iso8601\t$openhive_user\t$remote_addr\t$request_method $uri\t'
                    '$status\t$request_time\t$bytes_sent\t$http_user_agent';
```

- **不含** `$args`（模型名也不进）、`$http_cookie`、请求体。
- 鉴权失败时 `$openhive_user` 为空，落 `-`（`log_format` 的空变量会写 `-`）。
- 允许额外字段：部署方的 `$connection`、`$upstream_addr`；**禁止**任何内容类字段。
- **声明顺序（会致启动失败）**：nginx 在解析 `log_format` 时就编译并解析其中的变量，变量必须
  先由 `auth_request_set` 注册。`auth_request_set $openhive_user $upstream_http_x_user_id;`
  必须出现在 **http 层、`log_format` 之前**（location 内可再写一条，二者不冲突）；
  否则 `nginx -t` 报 `unknown "openhive_user" variable`，整份配置起不来。
  `assert-assets.ts` 以文本顺序断言这一点（无 nginx 环境时的静态兜底）。

---

## 6. 部署验收脚本判据（`deploy/voice/check.sh`）

| # | 命令 | 期望 |
|---|---|---|
| 1 | `curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" .../stt/ws/transcribe`（无 Cookie） | `401`；stt-server 日志无 `session.opened` |
| 2 | 同上 + `-H "Origin: https://evil.example"` + 合法 Cookie | `403`；内核访问日志**无** `/openhive/auth/me` 新增 |
| 3 | 同上 + 合法 Origin + 合法 Cookie | `101` |
| 4 | 同上，带 `Authorization: Bearer wrong` | 仍 `101` 但内部 4401（浏览器侧看不到，用 `wscat` 验）；**客户端自带的 Bearer 被 nginx 覆盖** |
| 5 | 同一 Cookie 并发两路 | 第二路握手 `429` |
| 6 | 合法会话 Cookie + **伪造** `openhive_uid=deadbeef.0` | `401`（内核验签失败）；连续换 10 个随机 uid 仍然 `401` |
| 7 | 从另一台主机直连 `stt-server:8000/healthz` | 连接失败（未发布宿主端口） |
| 8 | `curl .../metrics` 从另一台主机 | 连接失败 |
| 9 | 审计日志抽查 | 8 列，无 query、无 Cookie |
| 10 | 同一合法 Cookie 在 1 秒内连发 7 次 WS 握手 | 前 6 次可 `101`（`rate=10r/m` 的 1 次 + `burst=5`）；第 7 次起 `429`；等待 6 秒后恢复 1 次 |
| 11 | 经 nginx 访问一个既有 `/openhive/*` 路径（如 `/openhive/auth/me`），与直连内核对比 | 状态码、关键响应头、响应体等价；原路径转发**无回归**（FR-057/SC-016） |

> 第 10 项须用**未产生其他流量**的测试账号（或等待桶耗尽），否则前序 101 会占掉配额；第 11 项是
> 把 nginx 作为唯一入口前的回归门禁，未过不得上线（FR-057）。
>
> 脚本**不打印**内部 token；`set -euo pipefail`；失败退出码非 0。本机无 nginx/docker 时脚本不执行，
> 在交付说明中记「未跑」（TDD-009）。
>
> 退出码口径：全 PASS ⇒ 0；任一 FAIL ⇒ 1；存在 SKIP ⇒ 2（未全过，不计入全过）。
