export * as AuthGateway from "./gateway"

/**
 * openhive 网关（003 T014）：**身份从哪来**这条链的头一段。
 *
 * 它做四件事，都不许绕过：
 *
 * ⓪ **引导首个管理员**（T019）：只在设了 `OPENHIVE_BOOTSTRAP_ADMIN_POLICE_NO` 时，在**层构造期**
 *    把迁移跑到最新、再判一次「表里一个管理员都没有」。**这是进程里唯一会写 `auth.user` 的
 *    启动动作**，也是唯一不做鉴权的——判据是表的状态，不是调用者的身份。详见 `bootstrap()`。
 *
 * ① **登录面**（`/openhive/auth/login`、`/logout`、`/me`、`/change-password`）：核密码这件事
 *    由 `packages/auth` 的 `login()` 做（002 落地，此前**没有任何生产代码调用它**），
 *    这里只负责 HTTP 形状——收 `{policeNo, password}`、下发 httpOnly Cookie、把身份与
 *    `mustChangePw` 回给前端。T015 补上的两条（会话自查、自助改密）都由前端在**启动时**
 *    与**进工作台之后**调用，见各自的函数注释。
 * ② **身份注入**：把客户端自带的 `X-User-ID` **剥掉**，按 Cookie 里**验签通过**的凭证
 *    重新注入 `X-User-ID: <真实 id>`。于是明文头从「输入」变成「输出」——
 *    FR-002 ① 的原话是「剥离客户端头后按会话凭证覆盖注入」，这是它唯一落地的地方。
 * ③ **记录活跃**（T017）：认得出身份就顺手刷一下 `auth.user.last_active_at`——
 *    design-v2 §4.1 说的「请求时更新」就是这一处，全仓库唯一写那一列的地方。
 *    **带节流**（默认 60 秒）且**失败被吞掉**，两条都见 `recordActivity()`。
 *
 * ⚠️ **为什么多一道验签**：内核身份门自己也验一次（`middleware/user-identity.ts`）。
 * 两次不是冗余，是**深度防御**：网关这层被绕过（或有人直连内核端口）时，门仍然拦得住；
 * 而门那时候看到的 `X-User-ID` 与凭证不一致，正说明「网关与内核之间被改写」。
 *
 * 🗓️ **登录面的开关跟着 `OPENHIVE_REQUIRE_USER_ID`，默认关**。关着时：`layer` 是恒等中间件、
 * `routes` 一个端点都不注册（`bun run dev` 的行为逐字不变，也**不会**去要 PG 配置和密钥）。
 * 开着时：缺密钥 / 密钥短于 002 的 32 字符地板 ⇒ **层构造期就抛**，进程起不来
 * （D-03 要求「启动时调一次」，这是那个「一次」）。
 *
 * 🔑 **`OPENHIVE_DEFAULT_PASSWORD` 是第三个必配项**（T020）：网关开着时、以及设了引导变量时，
 * **缺失即抛 ⇒ 进程起不来**。它有两个消费点——建管理员时当初始口令（`bootstrap()`），
 * 改密时用来判「新密码是不是又填回了派发口令」（`handleChangePassword`）；两处必须是
 * **同一个值**，所以都在层构造期解析一次。⚠️ 旧的 `DEFAULT_PASSWORD = "admin@123456"` 常量
 * 已**退场**：兜底会让「生产忘了配」变成静默使用一个公开示例口令，而全系统没有一处会红。
 * 与 `AUTH_JWT_SECRET` 的分工是：那个守「凭证能不能伪造」，这个守「账号会不会停在人所共知的口令上」。
 *
 * ⓪ 那个引导走**另一个**开关（`OPENHIVE_BOOTSTRAP_ADMIN_POLICE_NO`），且**独立于上面这条**：
 * 它排在 `OPENHIVE_REQUIRE_USER_ID` 的早退**之前**，理由是「只设引导变量 ⇒ 静默空操作」这种
 * 失败模式比「多要一次 `PG_*` 配置」严重得多。所以上面那句「不去要 PG 配置」的准确读法是
 * **两个变量都没设时**成立。
 *
 * **不在这里做的事**：签发凭证（`packages/auth` 的 `signToken`，被 `login()` 调用）、
 * 内核端口的网络可达性（部署项 D-02）。本层挡不住「绕过网关直连内核端口」——
 * 那是网络策略的事，代码侧只有门那道验签兜底。
 */

import { createHmac, timingSafeEqual } from "node:crypto"
import { UserIdentity } from "@/server/user-identity"
import { touchActivity } from "@opencode-ai/auth/activity"
import { bootstrapAdmin } from "@opencode-ai/auth/bootstrap"
import { connect } from "@opencode-ai/auth/db"
import { InvalidCredentialsError, login, type LoginResult } from "@opencode-ai/auth/login"
import { migrate } from "@opencode-ai/auth/migrate"
import {
  changePassword,
  EmptyNewPasswordError,
  InvalidCurrentPasswordError,
  WeakNewPasswordError,
} from "@opencode-ai/auth/password"
import {
  activityThrottleSeconds,
  BOOTSTRAP_ADMIN_POLICE_NO_ENV,
  defaultPassword,
  JWT_SECRET_ENV,
} from "@opencode-ai/auth/policy"
import { governanceBoards, governanceGrants } from "@opencode-ai/auth/governance"
import { reissuedCookie } from "@opencode-ai/auth/renewal"
import { sessionIdentity } from "@opencode-ai/auth/session"
import { nowSeconds } from "@opencode-ai/auth/time"
import {
  jwtSecret,
  sessionCookie,
  verifySession,
  type SessionCookie,
  type VerifiedSession,
} from "@opencode-ai/auth/token"
import { Context, Effect, Option, Schema } from "effect"
import { Cookies, Headers, HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"

export const PREFIX = "/openhive/auth"

export const PATH = {
  login: `${PREFIX}/login`,
  logout: `${PREFIX}/logout`,
  me: `${PREFIX}/me`,
  changePassword: `${PREFIX}/change-password`,
} as const

/**
 * 是不是网关自己的路径。
 *
 * 身份门（`middleware/user-identity.ts`）用它豁免登录/登出——那两个端点**本来就是给
 * 没身份的人用的**。只认这两个精确路径、不做前缀通配：将来在本前缀下加端点，
 * 默认落在**受保护**那一侧，要开口子得回来明写一个常量。
 *
 * T015 加进来的 `/me` 与 `/change-password` 正是照这条约定办的：**两个都留在这里**，
 * 因为它俩问的分别是「我是谁」与「改我自己的密码」，**先有身份才谈得上**——
 * 放行等于让没凭证的人来问「我是谁」。
 */
export function isAuthGatewayPath(pathname: string) {
  return pathname === PATH.login || pathname === PATH.logout
}

/**
 * **解析后**的配置形状（`{ required, secret }`）。理由与身份门里那份同名类型相同：
 * 类型位置的 `UserIdentity.Config` 是「键」，取值形状得走 `Context.Service.Shape`。
 */
type ResolvedConfig = Context.Service.Shape<typeof UserIdentity.Config>

/**
 * 在**启动路径**上解析密钥：缺 / 短于 32 字符一律抛，调用方不吞。
 *
 * 判据复用 `packages/auth` 的 `jwtSecret()`，不在这里重写「≥32 字符」——
 * 那个数只有一处定义，两边各写一份就会在改地板时漏掉一边。
 *
 * 与身份门里那份 `resolveSecret` 的**取向刻意相反**：门是**请求期**用的，
 * 密钥用不了时降级成「每个请求都 401」（fail-closed，但服务还在跑）；
 * 网关是**启动期**用的，用不了就**起不来**——带着弱密钥跑起来的每一天，
 * 全系统的凭证都处于可伪造状态（D-03）。
 */
function startupSecret(config: ResolvedConfig) {
  return jwtSecret({ [JWT_SECRET_ENV]: Option.getOrUndefined(config.secret) })
}

/**
 * 引导首个管理员（003 T019）：**层构造期跑一次**——「起不来好过带着没有管理员的状态跑起来」。
 *
 * 做两件事，次序是要求不是巧合：**先把迁移跑到最新**（`auth.user` 不存在时 `bootstrapAdmin`
 * 会当场报 42P01），**再调 `bootstrapAdmin`**（判据与三种处置见 `packages/auth/src/bootstrap.ts`）。
 * 「先迁移、后引导」由 `openhive-bootstrap.test.ts` 那条**不预先建表**的用例钉着。
 *
 * ⚠️ **开关只看 `OPENHIVE_BOOTSTRAP_ADMIN_POLICE_NO`，不看 `OPENHIVE_REQUIRE_USER_ID`**——
 * 于是它落在下面那个「网关没开就早退」之前。理由是一条失败模式：**若两个开关都要，部署方
 * 只设了引导变量时会得到一个静默的空操作**，系统照样在「一个管理员都没有」的状态下起来，
 * 而这正是 T019 存在的理由。宁可让「设了引导变量却没配 `PG_*`」当场炸——那是能被看见的失败。
 *
 * ⚠️ **不设变量时零影响**：不连库、不要 `PG_*`、不发查询。`bun run dev` 的行为逐字不变。
 *
 * ⚠️ **为什么用的是 `Effect.promise` 而不是 `tryPromise` + `catch`**：这里没有「预期内的失败」。
 * 引导失败、连不上库、迁移报错，一律是**缺陷**——层构造随之死掉，进程起不来。给它们编一个
 * 能被 catch 的类型，等于给「失败也继续启动」留了一道门，而那道门通向的就是锁死的系统。
 */
function bootstrap(database: () => ReturnType<typeof connect>) {
  const policeNo = process.env[BOOTSTRAP_ADMIN_POLICE_NO_ENV]
  if (!policeNo) return Effect.void

  // 建管理员要一个初始口令（003 T020）。**只在这个变量设了时才解析它**——同 `policeNo`
  // 的处理，不设引导变量的部署（含 `bun run dev`）因此一个字节都不用多配。
  // 解析失败会当场抛（`Effect.gen` 把它记成缺陷）：设了引导变量却没配默认密码，
  // 要的是「起不来」，不是「建出一个口令不明、只能靠猜的管理员」。
  const dispatchedPassword = defaultPassword(process.env)

  return Effect.promise(async () => {
    // 与 `routes` 里那份同名函数不同，这里是**共用的**：本层的 `database()` 眼下已经要为
    // 每个请求刷活跃而长期持有一个连接池，引导再另开一个只是白多一份。
    const db = database()
    await migrate(db)
    return bootstrapAdmin(db, policeNo, dispatchedPassword)
  })
}

/**
 * 剥离 + 覆盖注入。**必须排在身份门之前**（`server.ts` 里那条 provide 数组的次序），
 * 排在后面等于门先看到客户端自己填的头。
 */
export const layer = HttpRouter.middleware<{ requires: UserIdentity.Config; handles: unknown }>()(
  Effect.gen(function* () {
    // 连接**惰性建、建一次就留着**：`connect()` 每次调用都会新建一个连接池，
    // 按请求建 = 按请求泄漏（plan.md 风险点 R2）。
    //
    // 与 `routes` 里那份**同名同形但不能合并**：两处是各自层构造期的闭包。合并要么放到
    // 模块级——那样同一进程里多个 `app()` 会共用一条已经关掉的连接（测试直接失真，
    // 见 `@opencode-ai/auth/test-support` 的文件头），要么给连接加一个 Effect 服务——
    // 改动面更大（宪法 §I）。代价说清楚：一个进程里有**两个池**（这个刷活跃、那个跑
    // 登录/自查/改密），各按需增长，不是泄漏。
    let db: ReturnType<typeof connect> | undefined
    const database = () => (db ??= connect(process.env))

    yield* bootstrap(database)

    const config = yield* UserIdentity.Config
    if (!config.required) return (effect) => effect

    const secret = startupSecret(config)
    // 在**层构造期**解析（与 `startupSecret` 同一个理由）：配了个读不出来的值时，
    // 要的是「进程起不来」，不是「每个请求都静默不刷活跃」。
    const throttleSeconds = activityThrottleSeconds(process.env)

    return (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest

        // 先剥离、再按验签结果决定要不要注入。**「剥离」与「验签」是两件事**：
        // 客户端自带什么头都得先扔掉（那是输入），能不能放进一个真的 id 另说——
        // 验不过就让它**保持没有**，门那边自然会 401，而不是拿客户端的头当身份。
        const stripped = Headers.remove(UserIdentity.HEADER)(request.headers)
        const session = yield* sessionOf(
          UserIdentity.cookieValue(stripped.cookie, UserIdentity.COOKIE_NAME),
          secret,
        )
        const headers = session ? Headers.set(UserIdentity.HEADER, session.subject.id)(stripped) : stripped

        // 只有**认得出来的人**才算活跃。认不出就不刷——否则伪造的 Cookie 也能写别人的活跃时间，
        // 而那是把「谁在线」这条运维信号交给外人来写。
        if (session) {
          yield* recordActivity(database, session.subject.id, throttleSeconds)
          // 活跃续期（2026-10-13）：同一层顺手把快到点的凭证换掉。同样只在**认得出来**时做——
          // 伪造的 Cookie 不配换到一张是真的凭证。
          yield* reissue(session, secret)
        }

        return yield* Effect.provideService(
          effect,
          HttpServerRequest.HttpServerRequest,
          request.modify({ headers }),
        )
      })
  }),
).layer

/**
 * 记一次活跃（003 T017）。**跑在每个已认证请求上**，所以两件事必须成立：
 *
 * ① **带节流**——客户端是轮询的，不节流这条 UPDATE 就是全系统最高频的写。窗口值在
 *    层构造期从配置读一次（`activityThrottleSeconds`），不是每请求读环境变量。
 * ② **失败被吞掉**（2026-10-01 裁定）——记活动是**非关键路径**，不该把业务请求带下水：
 *    PG 抖一下就让全平台用不了，代价明显大于收益。
 *
 * ⚠️ **代价如实记**：PG 长时间不可用时这一列会**静默停更**，僵尸识别偏保守（把还活跃的人
 * 算成不活跃）——方向是安全的（宁可漏停，不可误停）。
 * ⚠️ **吞掉不等于装作没发生**：留一行 warning，那是这件事唯一能被运维看见的地方。
 * ⚠️ **它排在请求处理之前、且是 `yield*`（不是 fork）**：一个已认证请求因此多一次往返。
 *    分叉出去能让它不占请求的延迟，但那样调用方与测试都抓不到它什么时候跑完——
 *    现在这条链是「请求返回时，活跃已经记上了」，这是测试能断言的形状。
 */
function recordActivity(
  database: () => ReturnType<typeof connect>,
  userId: string,
  throttleSeconds: number,
) {
  return Effect.tryPromise({
    try: () => touchActivity(database(), userId, { now: nowSeconds(), throttleSeconds }),
    catch: (cause) => cause,
  }).pipe(Effect.catch((cause) => Effect.logWarning("记录最后活跃时间失败", { userId, cause })))
}

/**
 * 验签取回**会话**（身份 + 续期要用的 `exp` / `auth_time`）。`undefined` = 认不出（没带凭证 /
 * 签名不符 / 过期 / 载荷缺字段），调用方据此**不注入**——它不区分原因，分辨「过期还是伪造」
 * 只对攻击者有用。
 */
function sessionOf(token: string | undefined, secret: string): Effect.Effect<VerifiedSession | undefined> {
  if (!token) return Effect.succeed(undefined)
  return Effect.tryPromise({
    try: () => verifySession(token, secret),
    catch: () => undefined,
  }).pipe(Effect.match({ onFailure: () => undefined, onSuccess: (value) => value }))
}

/**
 * 服务端能力开关（auth-me 契约 §1）。**登录与 `/me` 都从这里取**，`#002-06`：
 * 两处各写一份 `process.env` 判断，迟早只有一处跟着改，症状是「登录后能看到按钮、刷新后消失」。
 *
 * 只认字面量 `"1"`：`"0"` / `"true"` / 未设都算关（fail-closed）。每次请求现读环境变量；
 * 开关变化需要重启进程，这是研究 D4 已接受的部署事实，不在这里做热更新。
 *
 * ⚠️ **警号为空时强制关**：警号是语音限流键（契约 §3 的前置是「非空且唯一」）。拿不到它
 * 就签不出可用的 `openhive_uid`，此时若仍回 `voice: true`，前端会亮出一个注定 401 的按钮。
 */
function featuresFor(policeNo: string) {
  return { voice: policeNo.length > 0 && process.env.OPENHIVE_VOICE_ENABLED === "1" }
}

/**
 * `openhive_uid` 的签名：`hex(hmacSha256(secret, policeNo))`。
 *
 * 签发（`uidCookie`）与验签（`uidMatches`）**共用**这一个函数（`LEARNINGS #002-06`）：
 * 两处各写一遍 `createHmac`，将来改算法/编码时只会有一处跟着改，症状是
 * 「登录好好的，语音子请求恒 401」。密钥复用登录用的 `AUTH_JWT_SECRET`，不引第二个秘密。
 */
function uidHmac(secret: string, policeNo: string) {
  return createHmac("sha256", secret).update(policeNo).digest("hex")
}

/**
 * `openhive_uid` 的 Cookie 描述：`${encodeURIComponent(policeNo)}.${hex(hmacSha256(secret, policeNo))}`。
 *
 * 值在这里拼成**未编码**的 `policeNo.hmac`，由 `setCookieHeader` 统一做一次 `encodeURIComponent`——
 * `.` 与十六进制串都是 unreserved，所以结果恰好等于契约要求的「前段编码、后段不变」，
 * 而属性串（`HttpOnly` / `SameSite` / `Path` / `Max-Age`）因此只有 `setCookieHeader` 一处定义。
 */
function uidCookie(policeNo: string, secret: string): SessionCookie {
  return {
    name: UID_COOKIE_NAME,
    value: `${policeNo}.${uidHmac(secret, policeNo)}`,
    // `secure` 跟随会话 cookie 的默认（当前关，部署项 D-09）。
    options: { httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: UID_COOKIE_MAX_AGE },
  }
}

/**
 * 活跃续期（2026-10-13 用户裁定：滑动 ＋ 绝对上限 24h）。**该续就在这一次的响应上加一条
 * `Set-Cookie`**，把凭证有效期往后推。
 *
 * 判定与 cookie 构造都在 `reissuedCookie`（`packages/auth/src/renewal.ts`，单测钉着）；这层只
 * 负责把它挂到响应上——`appendPreResponseHandler` 拿得到本请求要发出去的那个响应对象
 * （与 `authorization.ts:48` 挂 `www-authenticate` 同一个接法）。
 * ⚠️ **必须在 `effect` 跑之前注册**：它改的是那次响应，响应出去之后再注册就没东西可改。
 */
function reissue(session: VerifiedSession, secret: string): Effect.Effect<void, never, HttpServerRequest.HttpServerRequest> {
  return Effect.gen(function* () {
    const now = nowSeconds()
    const cookie = yield* Effect.promise(() => reissuedCookie(session, secret, now))
    if (!cookie) return
    // 续期是**追加**：`/me` 自己已经挂了 `openhive_uid`，用 `setHeader` 写 `set-cookie`
    // 会把那一整组覆盖掉（用户看着像「登录后立刻掉线」）——这正是 `appendSetCookie` 存在的理由。
    yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(appendSetCookie(response, [setCookieHeader(cookie)])),
    )
  })
}

/**
 * 登录/登出端点。**开关关时一个都不注册**——不是「注册了但拒绝」：今天所有客户端都还
 * 没有凭证，挂出来只会回一串 401，还会逼本机 dev 去配 PG 与密钥。
 *
 * 「不注册」在真应用里的表现**不是 404**：没有路由接管的路径会落到 UI 的 `/*` 兜底
 * （上游行为，回页面）。测试因此断言的是「没被登录端点处理」（不下发 Cookie、响应不是
 * JSON），不是状态码。
 */
export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const config = yield* UserIdentity.Config
    if (!config.required) return

    const secret = startupSecret(config)
    // 改密要拿它判断「新密码是不是又填回了派发口令」（FR-006 那条地板）。判据**只有一份**：
    // 必须与派发侧（`registerUser` / `resetPassword` / `bootstrapAdmin`）解析出的是同一个值，
    // 否则配了自定义默认密码的部署，会拦一个根本没人用的旧口令、放行真正那个。
    //
    // 位置与理由都同 `startupSecret`：**层构造期解析、缺失即抛** ⇒ 配了网关却没配默认密码的
    // 部署**起不来**，而不是跑起来之后悄悄少拦一条规则。网关没开时早退在下面，零影响。
    const dispatchedPassword = defaultPassword(process.env)

    // 连接**惰性建、建一次就留着**：`connect()` 每次调用都会新建一个连接池，
    // 按请求建 = 按请求泄漏；而放在层构造期又会让「只登出、不登录」的场景无谓地
    // 要求 `PG_*` 配置（登出根本不碰库）。
    let db: ReturnType<typeof connect> | undefined
    const database = () => (db ??= connect(process.env))

    yield* router.add("POST", PATH.login, (request) => handleLogin(request, database, secret))
    yield* router.add("POST", PATH.logout, () => Effect.succeed(handleLogout(secret)))
    yield* router.add("GET", PATH.me, (request) => handleMe(request, database, secret))
    yield* router.add("POST", PATH.changePassword, (request) =>
      handleChangePassword(request, database, secret, dispatchedPassword),
    )
  }),
)

const BAD_REQUEST = 400
const UNAUTHORIZED = 401
/** 改密没有内容可回：成功与否已经由状态码说完，再回一段 JSON 只会多一个要跟着改的契约。 */
const NO_CONTENT = 204

/**
 * 语音限流饼干（auth-me 契约 §3）：**仅供 nginx 当限流键**，不是授权凭证。
 *
 * 值与属性都不能随手改：值 `policeNo.hmac` 是 nginx 拿来做稳定桶的，属性差一个就会让
 * 「退出登录」清不掉它（清理只认「名 + Path + Domain」）。
 */
const UID_COOKIE_NAME = "openhive_uid"
/** 30 天；登录与 `/me` 都续期（会话本身有 24h 绝对上限，以更短者为准不影响它的用途）。 */
const UID_COOKIE_MAX_AGE = 2592000

const LoginBody = Schema.Struct({ policeNo: Schema.String, password: Schema.String })

function handleLogin(
  request: HttpServerRequest.HttpServerRequest,
  database: () => ReturnType<typeof connect>,
  secret: string,
) {
  return Effect.gen(function* () {
    // 请求体解不开 ⇒ 当成「没填对」走 400，不走 500：畸形 JSON 是客户端的事，不是服务端故障。
    const body = yield* request.json.pipe(
      Effect.match({ onFailure: () => undefined as unknown, onSuccess: (value) => value as unknown }),
    )
    const credentials = Schema.decodeUnknownOption(LoginBody)(body)
    if (Option.isNone(credentials)) {
      return HttpServerResponse.jsonUnsafe({ error: "请求体不是合法的警号与密码" }, { status: BAD_REQUEST })
    }

    return yield* Effect.tryPromise({
      try: () => login(database(), credentials.value, secret),
      catch: (cause) => cause,
    }).pipe(
      // `signedIn` 要查一次治理授权（见它自己的注释），所以是 effectful 的一步。
      Effect.flatMap((result) =>
        Effect.tryPromise({
          try: () => signedIn(result, database, secret),
          catch: (cause) => cause,
        }),
      ),
      // 只有一种错误能预期到（`login()` 的文档契约：账号不存在与密码错误抛同一个类型、
      // 同一句消息）。别的错误一律是**缺陷**——交给应用的错误层呈现，不要在这里
      // 编一句好听的话把它盖住。
      Effect.catch((cause) =>
        cause instanceof InvalidCredentialsError
          ? Effect.succeed(
              HttpServerResponse.jsonUnsafe({ error: cause.message }, { status: UNAUTHORIZED }),
            )
          : Effect.die(cause),
      ),
    )
  })
}

/**
 * 登录成功的响应体。**逐字段列出**，不把 `LoginResult` 直接透传——它身上还有 `token`。
 *
 * 010 T003 起多一个 `governance`：前端登录后的身份**只来自这里**（`AuthGate` 的 `signIn`），
 * 不在拿不到 `/me` 的时候靠刷新补。少这一个字段，管理员刚登进来会看见一个空后台
 * （导航按空集过滤，一块都不显示）——而那不是权限算错，是签发的身份少了一维。
 *
 * 与 `sessionIdentity()` **同一个投影函数**（`governanceBoards`），不是照抄一份过滤逻辑：
 * 两处各写一份的话，`is_admin` 这道总开关迟早只有一处生效（`LEARNINGS #002-06`）。
 */
async function signedIn(result: LoginResult, database: () => ReturnType<typeof connect>, secret: string) {
  const isAdmin = result.subject.isAdmin
  const grants = isAdmin ? await governanceGrants(database(), result.subject.id) : []
  const governance = governanceBoards(grants, isAdmin)
  const policeNo = result.subject.policeNo

  const response = HttpServerResponse.jsonUnsafe({
    id: result.subject.id,
    policeNo,
    name: result.subject.name,
    isAdmin: result.subject.isAdmin,
    mustChangePw: result.mustChangePw,
    governance,
    features: featuresFor(policeNo),
  })

  // 会话 cookie 永远下发；`openhive_uid` 只在**拿得到非空警号**时签发（契约 §3 前置，fail-closed）。
  // 两条走同一个追加 helper，谁也不会覆盖谁（`#010-06`：同一份响应上的两个写者必须合并，不能先后 set）。
  const cookies = [setCookieHeader(result.cookie)]
  if (policeNo.length > 0) cookies.push(setCookieHeader(uidCookie(policeNo, secret)))
  return appendSetCookie(response, cookies)
}

/**
 * 取**这次请求的调用者**：验 Cookie、验不了返回 `undefined`。
 *
 * 存在的理由只有一条：**userId 只能从这里来**。凡是「改某个账号」的端点，都从这个函数拿主体，
 * 绝不从请求体、查询串或 `X-User-ID` 里取——那些都是客户端说了算的输入。
 *
 * 走到本函数的请求**理应都已经过身份门**（这两条路径不在豁免名单里），所以 `undefined`
 * 在今天的链路上几乎不可能出现。仍然逐个判，是因为「门已经拦过了」是**环境**给的保证，
 * 而这个函数是**这一层**自己的判据：哪天有人把路径加进豁免名单，这里还是关着的。
 */
function caller(request: HttpServerRequest.HttpServerRequest, secret: string) {
  return sessionOf(UserIdentity.cookieValue(request.headers.cookie, UserIdentity.COOKIE_NAME), secret).pipe(
    Effect.map((session) => session?.subject),
  )
}

/** nginx `/_auth` 子请求注入的内部头（auth-me 契约 §3.1）。公开路径由 nginx 剥掉它。 */
const VOICE_AUTH_HEADER = "x-openhive-voice-auth"

/** SHA-256 十六进制摘要的规范形：64 位**小写**（与 `digest("hex")` 的输出一致）。 */
const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * 从 `Cookie` 头按 **nginx 的解析语义**取具名值（1.27.0 `ngx_http_parse_multi_header_lines`）：
 *
 * - 重新认名的位置是**头起点**以及**每个 `;` 或 `,` 之后**——逗号也是分隔符，不是普通文本；
 * - 每个位置先跳过 `' '`（仅空格，不跳 `\t`），再对名字做**大小写不敏感**比较
 *   （nginx 用 `ngx_strncasecmp`）；
 * - 名字匹配后**再**跳过 `' '`，要求下一个字符是 `=`；否则该位置不算匹配；
 * - 值从 `=` 后取到 **`;`** 为止（`;` 不含）；**逗号在值内是普通字符**，不截断；
 * - **值不做 trim、不做解码**（nginx 的 `$cookie_*` 原样包含尾随空白与 `%xx`）。
 *
 * 出现 0 个或多于 1 个匹配（含空值）都返回 `undefined`。后者 fail-closed：nginx 取**第一个**
 * 匹配，内核若取了另一个，限流键与验签对象就不是同一个桶。
 *
 * 为什么不能 `split(";")` 近似：`x=,openhive_uid=zzz` 在 nginx 眼里是名为 `openhive_uid`
 * 的 cookie（值 `zzz`），按 `;` 切分却只看到名为 `x` 的一段 ⇒ 限流键与验签对象脱节，
 * 每次换一个 `zzz` 就换一个桶（这是「限流桶分裂」绕过的入口）。
 *
 * 为什么不复用 `UserIdentity.cookieValue`：它做 trim ＋ `decodeURIComponent`，两者都会把
 * 「nginx 眼里不同的桶」折叠成同一个串（`#002-06` 记在案：这份解析只服务原始文本这一件事）。
 */
function rawCookieValue(header: string | undefined, name: string) {
  if (!header) return undefined
  const wanted = name.toLowerCase()
  const found: string[] = []
  let position = 0
  // 扫描位置：头起点，以及每个 `;` / `,` 之后。
  while (position <= header.length) {
    let start = position
    while (start < header.length && header[start] === " ") start++
    const nameEnd = start + name.length
    if (nameEnd <= header.length && header.slice(start, nameEnd).toLowerCase() === wanted) {
      // 名字匹配后再跳过空格、要求 `=`；不满足则只是「名字前缀相同」，不算匹配。
      let separator = nameEnd
      while (separator < header.length && header[separator] === " ") separator++
      if (separator < header.length && header[separator] === "=") {
        // 值到 `;` 为止；逗号在值内是普通字符（下一步仍会在它之后重新认名，用于计数）。
        const end = header.indexOf(";", separator + 1)
        found.push(end === -1 ? header.slice(separator + 1) : header.slice(separator + 1, end))
      }
    }
    // 走到下一个 `;` 或 `,` 之后；没有分隔符就扫完了。
    const semicolon = header.indexOf(";", position)
    const comma = header.indexOf(",", position)
    if (semicolon === -1 && comma === -1) break
    const next = semicolon === -1 ? comma : comma === -1 ? semicolon : Math.min(semicolon, comma)
    position = next + 1
  }
  return found.length === 1 ? found[0] : undefined
}

/**
 * 内部子请求上的 `openhive_uid` 验签（auth-me 契约 §3.1）。
 *
 * 它**只回答一个问题**：这个限流桶是不是属于当前会话。身份仍只由会话 JWT 决定（`caller`）——
 * `openhive_uid` 不是授权凭证，验签通过也不会给出任何额外权限。
 *
 * 为什么必须验：限流键是 cookie（`nginx-security.md` §2/§4）。不验的话，脚本每次握手换一个随机
 * uid 就换一个限流桶，「每用户 1 路 / 10 次每分钟」全部绕过。
 *
 * `value` 是**原始（未解码、未 trim）**的 cookie 文本（`rawCookieValue`）。
 *
 * 判据：**原始值必须与规范值 `encodeURIComponent(policeNo) + "." + hmac` 逐字节相等**。
 * nginx 不解码也不去空白，任何「解码/去空白后相同、原文不同」的写法都是另一个限流桶，
 * 必须拒绝。前缀逐字节比较 + HMAC 段规范形闸 + `timingSafeEqual` 合起来等价于整串逐字节相等，
 * 且最后一步仍是恒定时间（不把 HMAC 当预言机）。
 */
function uidMatches(value: string | undefined, policeNo: string, secret: string) {
  // ① cookie 缺失 / 空串 ⇒ 认不出。
  if (!value) return false

  // ② 当前会话没有警号 ⇒ 签不出可比的期望值（与 `features.voice` 同一前提，fail-closed）。
  if (policeNo.length === 0) return false

  // ③ 按**最后一个** `.` 拆分（HMAC 十六进制串不含 `.`）。前缀必须是
  //    `encodeURIComponent(policeNo)` 的**原样输出**：`%30…` 这类重编码解码后虽相同，
  //    nginx 却按原文分桶，放行它等于再送一个新桶。不做 decode 后比较。
  const separator = value.lastIndexOf(".")
  if (separator <= 0 || separator === value.length - 1) return false
  if (value.slice(0, separator) !== encodeURIComponent(policeNo)) return false

  // ④ HMAC 段必须是规范形：64 位小写十六进制。`Buffer.from(x, "hex")` 大小写不敏感、
  //    遇非法字符即截断，只比 Buffer 会放行 `<合法hmac>zz` / 全大写 / 尾部 `%20` / `%61`。
  const actual = value.slice(separator + 1)
  const expected = uidHmac(secret, policeNo)
  if (actual.length !== expected.length) return false
  if (!SHA256_HEX.test(actual)) return false

  // ⑤ 恒定时间比较（HMAC 是秘密派生值，不逐字节短路）。
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
}

/**
 * 会话自查：把「我现在是谁、还要不要强制改密」告诉前端。
 *
 * 前端靠它一条请求决定三件事：显示登录页还是工作台、顶栏挂谁的名字、弹不弹强制改密框。
 * **刻意与登录成功回同一个形状**（见 `signedIn`）——前端因此只有一套身份结构要认，
 * 少一处「登录后能拿到的字段、刷新后拿不到」的漂移。
 *
 * `mustChangePw` 一律取**库里**的现值，不认可 Cookie 里的东西（cookie 里也没有）：
 * 民警改完密码刷新页面，这个框必须立刻不再弹。
 */
function handleMe(
  request: HttpServerRequest.HttpServerRequest,
  database: () => ReturnType<typeof connect>,
  secret: string,
) {
  return Effect.gen(function* () {
    const subject = yield* caller(request, secret)
    if (!subject) return unauthorized()

    // nginx `/_auth` 子请求才验 `openhive_uid`（auth-me 契约 §3.1）。**普通 `/me` 不看它**：
    // 它只是限流键，首次访问/旧浏览器没有它，那里 401 会让所有既有调用方一起红。
    // 失败一律走 `unauthorized()`：空体、无 `X-User-Id`、不重发任何 cookie（不把桶刷成新的有效期）。
    if (request.headers[VOICE_AUTH_HEADER] === "1") {
      // 取**原始**文本：`cookieValue` 会解码，`%61` 与 `a` 在它眼里相同，而 nginx 按原文分桶。
      const uid = rawCookieValue(request.headers.cookie, UID_COOKIE_NAME)
      if (!uidMatches(uid, subject.policeNo, secret)) return unauthorized()
    }

    const identity = yield* Effect.tryPromise({
      try: () => sessionIdentity(database(), subject.id),
      catch: (cause) => cause,
    }).pipe(Effect.orDie)

    // 查不到（账号没了）与已停用，在 `sessionIdentity` 里是同一个 `undefined`，对外也同一个 401。
    if (!identity) return unauthorized()

    // 与登录成功**同一个投影**（`featuresFor`，`#002-06`）：前端因此只有一套身份结构要认。
    const response = HttpServerResponse.jsonUnsafe(
      { ...identity, features: featuresFor(identity.policeNo) },
      // `X-User-Id` 只在 200 且有身份时下发，值是**警号**不是 UUID（契约 §2 / research D5）。
      { headers: identity.policeNo.length > 0 ? { "x-user-id": identity.policeNo } : undefined },
    )

    // 警号为空 ⇒ 不签发 `openhive_uid`（与 `features.voice=false` 同一前提，fail-closed）。
    if (identity.policeNo.length === 0) return response
    return appendSetCookie(response, [setCookieHeader(uidCookie(identity.policeNo, secret))])
  })
}

const ChangePasswordBody = Schema.Struct({ currentPassword: Schema.String, newPassword: Schema.String })

/**
 * 自助改密（FR-006）：核当前密码 → 换新哈希 → 解除强制改密。
 *
 * **请求体里没有 `userId`，也永远不会有**。改谁的密码这件事由凭证决定，不由调用方声明——
 * 否则这就是一个「知道别人 id 就能改别人密码」的接口。测试里专门有一条塞进别人的 id 来钉这件事。
 *
 * 三种「填得不对」各自回**自己的那句话**（与登录失败刻意相反）：能走到这里说明已经通过鉴权，
 * 说清楚不构成枚举信号，而说不清只会让民警在一个其实填对了的框前反复试。
 * 别的错误一律是**缺陷**，交给应用的错误层——不在这里编一句好听的话盖住。
 *
 * ⚠️ **停用账号在这一条上仍能改密**（`/me` 会先把它挡在界面外，但接口本身不看状态）。
 * 影响为零：改完照样登不进来（`login()` 认状态），`mustChangePw` 清成 0 也无从生效。
 * 为它加一次查询不划算，故**如实记在这里**，而不是假装已经拦了。
 */
function handleChangePassword(
  request: HttpServerRequest.HttpServerRequest,
  database: () => ReturnType<typeof connect>,
  secret: string,
  dispatchedPassword: string,
) {
  return Effect.gen(function* () {
    const subject = yield* caller(request, secret)
    if (!subject) return unauthorized()

    const body = yield* request.json.pipe(
      Effect.match({ onFailure: () => undefined as unknown, onSuccess: (value) => value as unknown }),
    )
    const payload = Schema.decodeUnknownOption(ChangePasswordBody)(body)
    if (Option.isNone(payload)) {
      return HttpServerResponse.jsonUnsafe({ error: "请求体不是合法的当前密码与新密码" }, { status: BAD_REQUEST })
    }

    return yield* Effect.tryPromise({
      try: () =>
        changePassword(
          database(),
          {
            userId: subject.id,
            currentPassword: payload.value.currentPassword,
            newPassword: payload.value.newPassword,
          },
          dispatchedPassword,
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.map(() => HttpServerResponse.empty({ status: NO_CONTENT })),
      Effect.catch((cause) => {
        const message = rejectedPassword(cause)
        return message === undefined
          ? Effect.die(cause)
          : Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: BAD_REQUEST }))
      }),
    )
  })
}

/** 三种「填得不对」的话都由领域错误自带；别的错误一律返回 `undefined`（= 走缺陷通道）。 */
function rejectedPassword(cause: unknown) {
  return cause instanceof EmptyNewPasswordError ||
    cause instanceof WeakNewPasswordError ||
    cause instanceof InvalidCurrentPasswordError
    ? cause.message
    : undefined
}

/** 认不出身份。响应体留空：这里没什么可对客户端说的，说多了只是给探测者回话。 */
function unauthorized() {
  return HttpServerResponse.empty({ status: UNAUTHORIZED })
}

/**
 * 登出：把会话与 `openhive_uid` **两条**都用 `Max-Age=0` 覆盖掉。
 *
 * 描述复用 `sessionCookie("")` / `uidCookie("")` 再改 `maxAge`，而不是另写一句字面量——名字、`Path`、
 * `SameSite`、`HttpOnly` 就都只有一处定义，改一处两边同时生效。
 *
 * ⚠️ 只清会话会留下一个 30 天的 `openhive_uid`：nginx 会把「已经退出的人」继续算进同一个
 * 限流桶，换人登录后更容易撞 429。删除只认「名 + Path」，所以 uid 那条属性必须与会话同名同 Path。
 */
function handleLogout(secret: string) {
  const expire = (cookie: SessionCookie): SessionCookie => ({
    ...cookie,
    value: "",
    options: { ...cookie.options, maxAge: 0 },
  })

  return appendSetCookie(HttpServerResponse.empty({ status: NO_CONTENT }), [
    setCookieHeader(expire(sessionCookie(""))),
    setCookieHeader(expire(uidCookie("", secret))),
  ])
}

/**
 * 把 `SessionCookie` 描述拼成 `Set-Cookie` 头。
 *
 * **字符串只由本函数拼**：属性（`HttpOnly` / `SameSite` / `Path` / `Max-Age`）是契约的一部分，
 * 拼出来的结果有测试逐项守着。挂到响应上走 `appendSetCookie`（Effect 的 `Cookies` 通道），
 * 本函数不负责那一步。
 */
function setCookieHeader(cookie: SessionCookie) {
  const attributes = [
    `Path=${cookie.options.path}`,
    `Max-Age=${cookie.options.maxAge}`,
    cookie.options.httpOnly ? "HttpOnly" : undefined,
    cookie.options.secure ? "Secure" : undefined,
    `SameSite=${cookie.options.sameSite === "lax" ? "Lax" : cookie.options.sameSite}`,
  ].filter((attribute) => attribute !== undefined)

  return [`${cookie.name}=${encodeURIComponent(cookie.value)}`, ...attributes].join("; ")
}

/**
 * 往响应上**追加** `Set-Cookie`，已有的一条都不动。全模块（登录、`/me`、续期、登出）只走这里。
 *
 * 为什么不直接把一个字符串数组塞进 `headers["set-cookie"]`：本版 Effect 的 `Headers.fromInput`
 * 会把数组**用 `", "` 拼成一个头**，`HttpServerResponse.toWeb` 再原样交给 Web `Headers`，
 * 于是 Bun 的 `getSetCookie()` 只看到**一条**（实测）。两条 cookie 拼在一个头里的形态，
 * 浏览器不保证能解析出第二条——症状正是「会话在、`openhive_uid` 丢」。
 * Effect 自带的 `cookies` 通道（`Cookies` 集合）才会在 `toWeb` 时逐条 append，`getSetCookie()`
 * 因此稳定拿到两条；`mergeCookies` 按 cookie 名合并，所以「续期时追加会话」不会碰 `openhive_uid`，
 * 反过来也一样（`#010-06`：同一份响应上的多个写者只能合并，不能先后 `setHeader` 覆盖）。
 */
function appendSetCookie(response: HttpServerResponse.HttpServerResponse, values: readonly string[]) {
  if (values.length === 0) return response
  return HttpServerResponse.mergeCookies(response, Cookies.fromSetCookie(values))
}
