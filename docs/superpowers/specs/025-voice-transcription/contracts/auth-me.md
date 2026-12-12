# 契约 · 身份回包扩展（`/openhive/auth/me` 与登录成功）

**文件**：`packages/opencode/src/server/openhive/gateway.ts`（fork 专属，非上游核心）。
**原则**：只加字段 / 响应头 / cookie；字段名与既有形状保持兼容；登录与 `/me` **同形状**。

---

## 1. 响应体

```jsonc
{
  "id": "<uuid>",
  "policeNo": "<警号>",
  "name": "<姓名>",
  "isAdmin": false,
  "mustChangePw": false,
  "governance": ["…"],
  "features": { "voice": true }
}
```

| 字段 | 类型 | 语义 | 兼容性 |
|---|---|---|---|
| `features` | `{ voice?: boolean }` | 服务端能力开关 | 新增；旧前端逐字段挑选，忽略多余字段 |
| `features.voice` | boolean | `OPENHIVE_VOICE_ENABLED === "1"` | 缺省按 `false`（fail-closed） |

**同一形状约束**：`signedIn()`（登录成功）与 `handleMe()`（会话自查）必须返回同一组键；
`features` 两处都要有，否则「登录后能看到按钮、刷新后消失」或反过来。已有测试守这一点，新增用例
必须同时覆盖两条路径。

---

## 2. 响应头（仅 `/me`）

```text
X-User-Id: <policeNo>
```

- 供 nginx `auth_request_set $openhive_user $upstream_http_x_user_id` 读取。
- 值必须是 `identity.policeNo`（**不是** `id` UUID）；理由见 research D5。
- 只在 200 且有身份时下发；401 不带。
- 与内核**请求**头 `X-User-ID`（UUID）**不同值域**：那个是网关→内核的身份载体，
  这个只给 nginx 审计/上游注入。契约两端都要写明，禁止互换。

---

## 3. Cookie（登录成功与 `/me` 都下发）

```text
Set-Cookie: openhive_uid=<policeNo>.<hmac>; Max-Age=2592000; HttpOnly; SameSite=Lax; Path=/
```

| 项 | 规则 |
|---|---|
| 值 | `${encodeURIComponent(policeNo)}.${hex(hmacSha256(jwtSecret, policeNo))}`；解析时**按最后一个 `.` 拆分**（HMAC 十六进制串不含 `.`）；**不做任何解码**，原始值须与规范值逐字节相等（判据见 §3.1） |
| 下发方式 | 与既有会话 cookie 放进**同一个** `set-cookie` 数组交给 `jsonUnsafe(..., { headers })`（`Headers.Input` 支持数组）；**不得**再 `setHeader("set-cookie", …)` 一次——那会覆盖会话 cookie，用户直接被登出 |
| 确定性 | 同一用户每次同值（不因请求变化）⇒ 不抖动、可被 nginx 作稳定限流键 |
| HMAC 密钥 | 复用 `AUTH_JWT_SECRET`（启动期已校验 ≥32 字符） |
| 属性 | `HttpOnly`、`SameSite=Lax`、`Path=/`、`Max-Age=2592000`（30 天，每次登录/`/me` 续期；短于会话绝对上限时以更短者为准）；`Secure` 跟随现有 `sessionCookie` 的默认（当前为关，部署项 D-09） |
| 用途 | **仅** nginx 限流键；不是授权凭证，除 §3.1 的验签外，服务端任何授权决策都不读它 |
| 失效 | 用户退出登录时一起清（`Max-Age=0`），与既有登出路径同处 |

**前置（部署契约）**：`identity.policeNo` MUST 非空且在身份系统中唯一（登录主键）。

- 缺失/空串 ⇒ **不签发** `features.voice`、`X-User-Id`、`openhive_uid`，前端按关闭处理（fail-closed）。
- 若既有身份系统允许重复警号，语音限流键 MUST 改用 `identity.id`（UUID），不得用警号——
  否则两人共用一个限流桶，「每用户 1 路」互相 429。改键属契约变更，须同步
  `nginx-security.md` §4 与 `data-model.md` §5。

> 为什么不用会话 JWT 作限流键：JWT 每次 `/me` 换发、值会变，且不能跨设备对齐同一警号（research D6）。

### 3.1 内部子请求上的验签规则（限流不可轮换的关键）

nginx 的 `/_auth` 子请求会带内部头 `X-Openhive-Voice-Auth: 1`。内核在 `handleMe()` 中：

```text
若请求头 X-Openhive-Voice-Auth === "1":
    取 cookie openhive_uid → 拆成 <policeNo>.<hmac>
    期望值 = hex(hmacSha256(jwtSecret, 当前会话身份.policeNo))
    cookie 缺失 / 拆分失败 / HMAC 不符 / policeNo 与当前会话不符 / 当前会话 policeNo 为空
        ⇒ 401（不返回 identity，不重发 openhive_uid；既有身份中间件对会话 cookie 的续期不受影响）
    相符 ⇒ 继续正常返回（并照常续期 cookie）
否则（普通 /me）:
    忽略 openhive_uid 的取值，正常返回并按当前身份重发 cookie
```

- **原始值必须与规范值逐字节相等**（这是「不可分裂」的唯一可靠判据）：
  `rawCookieValue` 取原始 Cookie 头文本后，**不做 trim、不做任何解码**；要求
  `raw === encodeURIComponent(当前警号) + "." + hex(hmacSha256(jwtSecret, 当前警号))`，
  否则 401。在此基础上再做 HMAC 段的 `^[0-9a-f]{64}$` 规范形闸与 `crypto.timingSafeEqual`
  （不做逐字符短路比较，避免把 HMAC 当预言机）。
  理由（均按 nginx 1.27.0 源码核实）：
  - nginx 的 `$cookie_<name>` 对**原始** Cookie 头取值，不做百分号解码，尾随空格原样进值；
    网关若 trim 或解码后再判，`<hmac> `、`%61` 等变体在 nginx 侧是新桶。
  - `Buffer.from(hex, "hex")` 遇非法字符截断且大小写不敏感，`<hmac>zz`、全大写都能解码出相同字节。
  - nginx 的 cookie **名匹配大小写不敏感**且取**第一个**匹配；网关也须按大小写不敏感查找，
    且若存在任何大小写变体同名 cookie（无论值是否合法）⇒ 401（fail-closed），
    否则攻击者可让 nginx 用 `OpenHive_Uid=zzz` 分桶、网关读后面的规范值。
  - nginx 的 `ngx_http_parse_multi_header_lines` 在名字失配后的 skip 循环把 **`;` 与 `,` 都当
    分隔符**；名字匹配后跳过 `' '` 再要求 `=`，值取到 **`;`** 为止（逗号在值内是普通字符）。
    网关**不得**用 `split(";")` 近似：`x=,openhive_uid=zzz` 在 nginx 侧是名为
    `openhive_uid` 的 cookie（值 `zzz`），网关却只看得到名为 `x` 的段 ⇒ 分桶与鉴权脱节。
    必须按同一扫描规则在头起点及每个 `;`/`,` 之后重新认名，取**第一个**匹配值后再比较。
- **不改变既有调用语义**：普通 `/me` 不因 cookie 缺失/过期而 401（否则旧浏览器/首次访问全红）；
  只有带内部头的子请求才 fail-closed。
- **不设第二种身份来源**：仍以会话 Cookie（JWT）判定身份；`openhive_uid` 只回答
  「这个限流桶是不是属于当前这个会话」。
- 公开路径由 nginx 剥掉该内部头（`proxy_set_header X-Openhive-Voice-Auth ""`）；
  即便头被伪造到内核，也只会让**攻击者自己**的 `/me` 得 401，不产生授权提升。

---

## 4. 测试契约

| 用例（名字含 FR） | 断言 |
|---|---|
| `FR-020 /me 下发 X-User-Id 且值为 policeNo` | 200 响应的 header === 身份里的 `policeNo` |
| `FR-020 未登录 /me 不带 X-User-Id` | 401 且 header 不存在 |
| `FR-020 登录与 /me 的键集合一致` | 两边 JSON 的 `Object.keys` 排序后相等（含 `features`） |
| `FR-036 features.voice 随环境变量开/关` | 未设 → `false`；`"1"` → `true`；`"0"`/`"true"` → `false` |
| `FR-023 openhive_uid 确定性与属性` | 两次响应同值；`HttpOnly`、`SameSite=Lax`、`Path=/`、`Max-Age=2592000`；退出登录清空 |
| `FR-023 openhive_uid 伪造值不影响普通 /me` | 带伪造 cookie（无内部头）请求 `/me` 仍 200，以会话 JWT 判定身份，并重发正确 cookie |
| `FR-023 内部头 + 缺失 uid ⇒ 401` | `X-Openhive-Voice-Auth: 1` 且无 cookie → 401，无 identity |
| `FR-023 内部头 + 伪造 uid ⇒ 401` | 合法会话 + `openhive_uid=<别的警号>.<随机>` → 401 |
| `FR-023 内部头 + 正确 uid ⇒ 200` | 与普通 `/me` 同体，且续期 cookie |

前端侧（`packages/app/src/auth/gateway.test.ts`）：

| 用例 | 断言 |
|---|---|
| `FR-036 identity.features.voice=true 被读到` | `probeSession` → `signed-in`，`features.voice === true` |
| `FR-036 缺 features ⇒ voice 关` | `undefined` / `{}` / `{voice:"yes"}` 都是 `false` |
| `FR-036 未知 features 子键被忽略` | 不影响其他字段 |

**既有用例的必改点（加 cookie 后会红）**：

- `packages/opencode/test/server/openhive-gateway.test.ts` 的 `cookieOf` 用
  `response.headers.get("set-cookie")` 截到第一个 `;`，只对**单** Set-Cookie 成立；
  多下发一个 `openhive_uid` 后必须改用 `headers.getSetCookie()`（Bun/undici 已实现）或全量解析。
- `/me` 用例用 `toEqual` 精确对象 ⇒ 加 `features` 必红；改为 `toMatchObject` + 单独的键集合断言，
  保持「登录与 `/me` 同形状」这条约束仍然可测。

**不测**：`features` 的持久化（没有持久层）；开关的「热切换」（env 需重启，见 research D4）。
