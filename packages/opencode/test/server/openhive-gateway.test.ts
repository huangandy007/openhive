/**
 * 003 T014 · 网关（Auth 服务的 HTTP 面）。
 *
 * **挡在中间的是什么**：本组测「身份从哪来」这条链的**头一段**——网关按会话凭证覆盖注入身份、
 * 下发 httpOnly Cookie、把会话 JWT 交给内核。内核那一段（验签后才认）由 T003 的
 * `user-identity.test.ts` 独立守着，两个文件合起来才是 FR-002 的完整三层。
 *
 * ⚠️ **不覆盖**（`LEARNINGS #002-02`：测不了的写成缺口，不写成覆盖）：
 * ① `AUTH_JWT_SECRET` 的**轮转**（代码侧没有轮转机制，是部署纪律）；
 * ② Cookie 的 `Secure` 属性在真实 HTTPS 下的行为（`sessionCookie` 默认关，本组不验）；
 * ③ 内核端口的**真实网络可达性**（回环绑定 / 网络策略）——那是部署项 D-02，
 * 见 `docs/workspace/deploy-todo.md`，本机 win32 单进程验不了。
 *
 * 用**真库**（PGlite 经 TCP，002 的夹具）而不是内存替身：登录这一跳要穿过
 * `connect(process.env)` → drizzle → PG 三种形状，替身会让被测对象消失（`LEARNINGS #002-01`）。
 */

import { afterAll, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import type { connect } from "@opencode-ai/auth/db"
import { migrate } from "@opencode-ai/auth/migrate"
import {
  DEFAULT_PASSWORD_ENV,
  SESSION_ABSOLUTE_CAP_SECONDS,
  SESSION_COOKIE_NAME,
  TOKEN_TTL_SECONDS,
} from "@opencode-ai/auth/policy"
import { registerUser, type RegisterInput } from "@opencode-ai/auth/register"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, withProductionDb } from "@opencode-ai/auth/test-support"
import { disableAccounts } from "@opencode-ai/auth/zombie"
import { AuthGateway } from "../../src/server/openhive/gateway"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { UserIdentity } from "../../src/server/user-identity"

/** ≥32 字符，过 002 的密钥地板（`packages/auth/src/token.ts` 的 `jwtSecret`）。 */
const SECRET = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6"

const POLICE_NO = "000001"
/** 第二个账号：只在「身份只从会话取」那条用得上——要有一个**别人**可瞄准。 */
const OTHER_POLICE_NO = "000002"

/** 语音限流饼干（auth-me 契约 §3）：名、30 天寿命都与网关实现保持同一处来源。 */
const UID_COOKIE_NAME = "openhive_uid"
const UID_COOKIE_MAX_AGE = 2592000

/**
 * 临时根。**不能用默认路径**：带合法凭证访问 `/session` 会真的去开这个用户的库，
 * 默认根是本机真实的数据目录——测试不许碰它（`tenant-db-isolation.test.ts` 同款处理）。
 *
 * ⚠️ `OPENHIVE_DATA_ROOT` 只能走 `process.env`：`DatabaseRouter.layer` 读的是
 * `dataRoot(process.env)`，不是 Effect 的 `Config` 服务，塞进 `ConfigProvider` 会被无声忽略。
 */
const SANDBOX = mkdtempSync(path.join(tmpdir(), "openhive-gateway-"))
const DATA_ROOT = path.join(SANDBOX, "data")
const WORKSPACE_ROOT = path.join(SANDBOX, "workspaces")

const previousDataRoot = process.env.OPENHIVE_DATA_ROOT
process.env.OPENHIVE_DATA_ROOT = DATA_ROOT

/**
 * 本文件里「**这次部署配的**」默认密码。短名字只为本文件可读性，
 * 取值与「为什么刻意不等于 design-v2 §4.1 那个公开示例值」写在
 * `@opencode-ai/auth/test-support` 上（一处定义，免得各测试文件各漂一份）。
 */
const PW = DEPLOYED_DEFAULT_PASSWORD

/**
 * ⚠️ **必须走 `process.env`（`restorePoint`），不能塞进 `app(env)` 的 `ConfigProvider`**：
 * 网关读这个变量用的是 `process.env`，与 `OPENHIVE_BOOTSTRAP_ADMIN_POLICE_NO`、
 * `OPENHIVE_ACTIVITY_THROTTLE_SECONDS` 同一个读法（`gateway.ts` 的 `routes`）。
 * 塞进 `ConfigProvider` 会被**无声忽略**，然后整个文件的用例一起撞「缺环境变量」。
 *
 * 放在模块顶层而不是每个用例里：这是本文件「网关开着」这个前提的一部分，
 * 与上面那个 `OPENHIVE_DATA_ROOT` 同款处理。
 */
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: PW })

/**
 * 语音开关（`OPENHIVE_VOICE_ENABLED`）由网关**每个请求现读**。本文件其余用例都假定「未设 ⇒ 关」，
 * 所以模块顶层把它清掉、结束后还原；FR-036 那条用例自己在 `try/finally` 里三态来回切。
 */
const previousVoiceEnabled = process.env.OPENHIVE_VOICE_ENABLED
delete process.env.OPENHIVE_VOICE_ENABLED

afterAll(restoreDefaultPassword)

afterAll(() => {
  if (previousVoiceEnabled === undefined) delete process.env.OPENHIVE_VOICE_ENABLED
  else process.env.OPENHIVE_VOICE_ENABLED = previousVoiceEnabled
  if (previousDataRoot === undefined) delete process.env.OPENHIVE_DATA_ROOT
  else process.env.OPENHIVE_DATA_ROOT = previousDataRoot
  // Windows 上 SQLite 的 `-wal`/`-shm` 句柄可能仍被持有，`rm` 会 EBUSY。
  // 清不掉就留给系统——**清理失败不该变成测试失败**，那与被测对象无关。
  try {
    rmSync(SANDBOX, { recursive: true, force: true })
  } catch {}
})

/** 网关开着的最小环境：门开 + 密钥合规。db 那一半由 `withProductionDb` 临时塞进 `process.env`。 */
const ON: Record<string, string | undefined> = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
  OPENHIVE_WORKSPACE_ROOT: WORKSPACE_ROOT,
}

const input = (policeNo: string): RegisterInput => ({
  policeNo,
  name: "张三",
  idCard: "110101199001011234",
  phone: "13800000000",
  org: "市局",
  dept: "刑侦支队",
  section: "一大队",
  status: 1,
})

/**
 * **真应用**（`HttpApiApp.routes`，含 `createRoutes` 的全部接线）+ 指定环境变量。
 *
 * 为什么不用最小路由：网关的装法是「排在身份门**之前**的全局中间件」，
 * **次序本身就是被测对象之一**（排反了就抓不到身份、整层静默直通）。最小路由测不出次序。
 *
 * ⚠️ 两个调用纪律，都是实测撞出来的（`@opencode-ai/auth/test-support` 的文件头记了细节）：
 * ① **一次 `withProductionDb` 只起一个 `app()`**——每个 `app()` 会在首次登录时自建一个
 *    `bun-sql` 客户端，而同一台 PGlite 上**两个客户端执行同一句 SQL 必撞 42P05**；
 *    生产本来就是一个进程、一个连接池服务所有请求，一个请求一个客户端反而是失真。
 * ② **不能跨夹具缓存**：端口每个 `withProductionDb` 都不同，缓存下来的 handler
 *    会连着已经关掉的库。
 */
function app(env: Record<string, string | undefined>) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
    { disableLogger: true },
  ).handler

  return (url: string, init?: RequestInit) =>
    Effect.promise(() =>
      Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)),
    )
}

type Gateway = ReturnType<typeof app>

const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
})

const login = (policeNo: string, password: string) => post({ policeNo, password })

/**
 * 从 `Set-Cookie` 里取出**会话**那一对的 `名=值`，供下一步原样带上。
 *
 * 登录与 `/me` 现在**同时下发两条**（会话 + `openhive_uid`，auth-me 契约 §3），
 * 所以必须**按名字挑**：续期路径里先挂的是 `openhive_uid`，取第一条会拿错。
 * 这也是本文件从 `headers.get("set-cookie")`（单值、逗号拼接）改成 `getSetCookie()` 的理由——
 * 拼接后的字符串没法稳定地按名拆（`toEqual` 那类结构断言同理见 `/me` 用例）。
 */
function cookieOf(response: Response): string {
  const cookie = namedCookie(response, SESSION_COOKIE_NAME)
  if (!cookie) throw new Error("响应里没有会话 Set-Cookie")
  return cookie.slice(0, cookie.indexOf(";"))
}

/** 按名取**一整条** `Set-Cookie`（含属性）；没有则 `undefined`。 */
function namedCookie(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`))
}

/**
 * 把一次拒绝变成一段文本，供 `toContain` 断言。
 *
 * 失败方向是**安全的**：认不出形状时交回空串，于是「本该失败」的断言会红，
 * 而不是被一段噪声糊过去（`LEARNINGS #002-02` 那类假绿）。
 *
 * 用 `instanceof` 收窄、不用 `as`——本项目的门禁判据是「本次改动文件 0 命中」，
 * 而 `no-unsafe-type-assertion` 会拦。（Effect 的缺陷是 `FiberFailure`，它继承 `Error`。）
 */
function rejectionText(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message
  return typeof thrown === "string" ? thrown : ""
}

/** 以某人的身份向**这个**网关发起一次登录，返回响应。 */
async function signIn(gateway: Gateway, policeNo = POLICE_NO, password = PW) {
  return Effect.runPromise(gateway(AuthGateway.PATH.login, login(policeNo, password)))
}

/** 起一个真库、写入一个可登录的账号，并把**这一个**网关交给回调（一个夹具一个，理由见 `app()`）。 */
const withAccount = <T>(fn: (seeded: { id: string; gateway: Gateway }) => Promise<T>) =>
  withProductionDb(async (db) => {
    await migrate(db)
    const seeded = await registerUser(db, input(POLICE_NO), PW)
    return fn({ id: seeded.id, gateway: app(ON) })
  })

/**
 * 比 `withAccount` 多两样，都是 T015 的用例自己要的：
 * ① **库本身**——「账号被停用」那条得先把账号停掉，走 `disableAccounts` 而不是在测试里拼 SQL
 *    （auth 已有公开函数时就走它：另拼一份 SQL 等于把「怎么停账号」在测试里再写一遍，
 *    `LEARNINGS #002-06`。010 T003 的模板分配没有公开函数，那一条才直接写库）；
 * ② **第二个账号**——「身份只从会话取」要有一个具体的人可以瞄准，只靠「没被改到」证明不了什么。
 */
const withAccounts = <T>(
  fn: (seeded: { db: ReturnType<typeof connect>; 甲: string; 乙: string; gateway: Gateway }) => Promise<T>,
) =>
  withProductionDb(async (db) => {
    await migrate(db)
    const 甲 = await registerUser(db, input(POLICE_NO), PW)
    const 乙 = await registerUser(db, input(OTHER_POLICE_NO), PW)
    return fn({ db, 甲: 甲.id, 乙: 乙.id, gateway: app(ON) })
  })

describe("T014 网关门面", () => {
  test(
    "[FR-029] 登录成功：下发 httpOnly 会话 Cookie，并回身份与 mustChangePw",
    () =>
      withAccount(async ({ id, gateway }) => {
        const response = await signIn(gateway)

        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          id,
          policeNo: POLICE_NO,
          name: "张三",
          isAdmin: false,
          mustChangePw: true,
        })

        // ⚠️ 必须**按名取会话那一条**：响应里现在还有 `openhive_uid`，而 Bun 1.4.4 的
        // `headers.get("set-cookie")` 会把两条逗号拼成一条——`toContain("HttpOnly")` 可能
        // 由 uid cookie 满足（`LEARNINGS #005-47` 的假绿）。属性要逐项落在**会话**这条上。
        const cookie = namedCookie(response, SESSION_COOKIE_NAME)
        expect(cookie).toBeDefined()
        expect(cookie).toContain(`${SESSION_COOKIE_NAME}=`)
        // `HttpOnly` 是「脚本读不到凭证」这条的全部依据，掉一个字符就作废。
        expect(cookie).toContain("HttpOnly")
        expect(cookie).toContain("SameSite=Lax")
        expect(cookie).toContain("Path=/")
      }),
    30_000,
  )

  test(
    "凭证不对与账号不存在：同一个 401、同一句话、都不下发 Cookie",
    () =>
      withAccount(async ({ gateway }) => {
        const wrongPassword = await signIn(gateway, POLICE_NO, "not-the-password")
        const noSuchAccount = await signIn(gateway, "999999", PW)

        expect(wrongPassword.status).toBe(401)
        expect(noSuchAccount.status).toBe(401)
        // 各读一次（响应体只能读一次，读两遍会 ERR_BODY_ALREADY_USED）。
        const wrongBody = await wrongPassword.json()
        const noSuchBody = await noSuchAccount.json()

        // 两种失败必须**逐字相同**：分辨得出「账号存不存在」等于白送一个账号枚举接口。
        expect(wrongBody).toEqual(noSuchBody)
        expect(wrongBody).toMatchObject({ error: "账号或密码错误" })
        expect(wrongPassword.headers.get("set-cookie")).toBeNull()
        expect(noSuchAccount.headers.get("set-cookie")).toBeNull()
      }),
    30_000,
  )

  test(
    "登录拿到的 Cookie 能过内核身份门（会话 JWT 透传到内核，内核再验一次）",
    () =>
      withAccount(async ({ gateway }) => {
        const authed = await signIn(gateway)

        const response = await Effect.runPromise(
          gateway("/session/ses_x", { headers: { Cookie: cookieOf(authed) } }),
        )

        // 断言的是「内核**不是**因为认不出身份而拒绝」——拦不拦得住是路由自己的事。
        expect(response.status).not.toBe(401)
      }),
    60_000,
  )

  test("登出：清掉会话 Cookie", async () => {
    const response = await Effect.runPromise(app(ON)(AuthGateway.PATH.logout, { method: "POST" }))

    expect(response.status).toBe(204)
    // 同登录那条：按名取会话那一条，避免被 `openhive_uid` 的 `Max-Age=0` 满足（`#005-47`）。
    const cookie = namedCookie(response, SESSION_COOKIE_NAME)
    expect(cookie).toBeDefined()
    expect(cookie).toContain(`${SESSION_COOKIE_NAME}=;`)
    // `Max-Age=0` 才是「删掉」；只把值置空，浏览器会留下一条空 Cookie。
    expect(cookie).toContain("Max-Age=0")
  })

  test("开关关（默认）：网关整体不注册，登录端点不存在——今天所有客户端都还没登录，关着才是零回归", async () => {
    const response = await Effect.runPromise(app({})(AuthGateway.PATH.login, login(POLICE_NO, PW)))

    // ⚠️ **不能断言 404**：真应用里「没被任何路由接管」的路径会落到 UI 的 `/*` 兜底
    // （上游行为，返回页面而不是 404）。能钉死的是「它没有被登录端点处理」——
    // 既没下发会话 Cookie，也不是登录端点那种 JSON 响应（真被接管了就一定是 JSON，
    // 成功/失败都一样）。
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("content-type") ?? "").not.toContain("application/json")
  })
})

describe("T014 剥离并覆盖注入 X-User-ID（FR-002 ①）", () => {
  const SUBJECT: TokenSubject = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    policeNo: "020601",
    name: "张三",
    isAdmin: false,
  }
  const FORGED = "u_999999"

  const token = Effect.promise(() => signToken(SUBJECT, SECRET))

  /**
   * 最小路由：**只装身份注入层**，让下游把它收到的 `x-user-id` 原样报回来。
   *
   * 为什么不能只看「真应用返回 200」：真实链路里「头缺失」与「头被覆盖成正确值」**都会** 200，
   * 断言分不出「剥离过」与「根本没动它」。把下游收到的东西报出来，才测得到这一层做了什么。
   */
  function echoApp(config: Layer.Layer<UserIdentity.Config>) {
    const handler = HttpRouter.toWebHandler(
      HttpRouter.use((router) =>
        router.add("GET", "/*", () =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest
            return HttpServerResponse.jsonUnsafe({ hint: request.headers[UserIdentity.HEADER] ?? null })
          }),
        ),
      ).pipe(Layer.provide(AuthGateway.layer.pipe(Layer.provide(config)))),
      { disableLogger: true },
    ).handler

    return (headers: Record<string, string>) =>
      Effect.promise(() =>
        Promise.resolve(handler(new Request(new URL("/anything", "http://localhost"), { headers }), HttpApiApp.context)),
      )
  }

  const on = UserIdentity.Config.configLayer({ required: true, secret: Option.some(SECRET) })

  test("客户端自带的 X-User-ID 被**剥离**：没有凭证时它到不了下游", async () => {
    const response = await Effect.runPromise(echoApp(on)({ [UserIdentity.HEADER]: FORGED }))

    expect(await response.json()).toEqual({ hint: null })
  })

  test("剥离之后按**验签结果覆盖注入**：头不是被删空了，是换成了真的那个 id", async () => {
    const response = await Effect.runPromise(
      echoApp(on)({
        Cookie: `${UserIdentity.COOKIE_NAME}=${await Effect.runPromise(token)}`,
        [UserIdentity.HEADER]: FORGED,
      }),
    )

    expect(await response.json()).toEqual({ hint: SUBJECT.id })
  })

  test(
    "真应用：伪造的 X-User-ID 不会让合规凭证的请求被拒（头已不是输入，剩的矛盾只可能来自链路被改写）",
    () =>
      withAccount(async ({ gateway }) => {
        const authed = await signIn(gateway)

        const response = await Effect.runPromise(
          gateway("/session/ses_x", {
            headers: { Cookie: cookieOf(authed), [UserIdentity.HEADER]: FORGED },
          }),
        )

        expect(response.status).not.toBe(401)
      }),
    60_000,
  )
})

describe("T014 启动路径的密钥地板（D-03）", () => {
  /**
   * 「**层构建**」= 这里被测的那一步。走的正是生产的路子（`toWebHandler` 在第一次请求时
   * 建 `routes` 那一整个层树），所以它建不起来 ⇔ 进程起不来，不是某种只在测试里存在的构造方式。
   *
   * 返回值是**会被拒的 promise**：缺陷从 `Layer.buildWithScope` 里冒出来，`runPromise` 直接拒。
   */
  const build = (secret: Option.Option<string>) =>
    HttpRouter.toWebHandler(
      AuthGateway.layer.pipe(Layer.provide(UserIdentity.Config.configLayer({ required: true, secret: secret }))),
      { disableLogger: true },
    ).handler(new Request(new URL("/", "http://localhost")), HttpApiApp.context)

  test("密钥短于 32 字符 → 网关层构建即失败（起不来，不是「能登录、但登录接口 500」）", async () => {
    expect(build(Option.some("short-secret"))).rejects.toThrow("32")
  })

  test("没配密钥 → 网关层构建即失败，且报的是缺哪个环境变量", async () => {
    expect(build(Option.none())).rejects.toThrow("AUTH_JWT_SECRET")
  })
})

/**
 * 003 T020 的**接线**那一半：`policy.ts` 的 `defaultPassword(env)` 自己「缺失即抛」有单测守着，
 * 但「**网关有没有在层构造期调它**」是另一件事——这一组才守得住。
 *
 * 少了这一组，把网关里那两句 `defaultPassword(process.env)` 改成别的东西（或挪到请求期），
 * **其余用例全绿**：它们都在模块顶层把变量配好了，于是「配了就会用」两边都成立，
 * 只有「没配会不会当场炸」这一条能把两种实现分开（`LEARNINGS #002-02`）。
 */
describe("T020 默认口令的启动地板（与密钥地板同款）", () => {
  test("网关开着却没配默认密码 → 建应用即失败，且报的是缺哪个环境变量", async () => {
    const saved = process.env[DEFAULT_PASSWORD_ENV]
    delete process.env[DEFAULT_PASSWORD_ENV]
    try {
      // ⚠️ **建的是真应用**（`HttpApiApp.routes`），不是上面那组的 `AuthGateway.layer`。
      // 实测（2026-10-01）：单建 `AuthGateway.layer` 这条**永远是绿的**——默认密码只在
      // `AuthGateway.routes` 与 `bootstrap()` 里解析，`layer` 那条路根本不碰它。
      // 一个「永远绿」的用例比没有更糟：它看上去守着这件事，实际什么都没守。
      //
      // `toWebHandler` 惰性建层（同 `openhive-bootstrap.test.ts` 的用法），所以必须**发一次请求**
      // 才走到层构造期——那正是「启动」在这套测试里的对应动作。
      //
      // 刻意**不用** `expect(...).rejects.toThrow()`：oxlint 的 `await-thenable` 判它
      // 「不是 thenable」，而顺着它去掉 `await` 会让断言**空转**（拒绝没人接住，测试照绿）——
      // `openhive-bootstrap.test.ts` 里记了同一件事。换个不会两难的形式：两种结局都接住，
      // 再断言接到的是哪一种。
      const reason = await Effect.runPromise(app(ON)(AuthGateway.PATH.logout, { method: "POST" })).then(
        () => "这次启动成功了",
        rejectionText,
      )

      // 密钥这次是好的、`bootstrap` 的开关也没开，所以失败只可能来自默认密码：
      // 报错里得点名那个变量，否则部署方拿到一句无从下手的「缺环境变量」，还得自己去猜是哪一个。
      expect(reason).toContain(DEFAULT_PASSWORD_ENV)
    } finally {
      if (saved !== undefined) process.env[DEFAULT_PASSWORD_ENV] = saved
    }
  })
})

/**
 * 下面两条端点的 URL **写成字面量、不引 `AuthGateway.PATH`**：它们是前端硬编码要打的地址，
 * 属**线格式契约**，不是实现细节。跟着常量走的断言，在有人改常量名时会跟着一起漂，
 * 反而测不出「前端打不到这个地址」。
 */
const ME = "/openhive/auth/me"
const CHANGE_PASSWORD = "/openhive/auth/change-password"

const NEW_PASSWORD = "ju-2026-0912-Aa"

describe("T015 会话自查 /me", () => {
  test(
    "带会话 Cookie：回身份与 mustChangePw——前端靠它决定「显示登录页」还是「弹改密框」",
    () =>
      withAccount(async ({ id, gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))

        expect(response.status).toBe(200)
        // 契约 §4 的必改点：加了 `features` 之后不能再 `toEqual` 死整个对象。
        // 精确性改由下面那条**键集合**断言守住——多出来的字段（比如把 `token` 顺带透出去）仍会红。
        const body = await response.json()
        expect(body).toMatchObject({
          id,
          policeNo: POLICE_NO,
          name: "张三",
          isAdmin: false,
          mustChangePw: true,
          // 010 T003：普通民警没有治理板块 ⇒ 空数组（不是缺字段）。前端据此把导航清空。
          governance: [],
          // 025 T011：未设 `OPENHIVE_VOICE_ENABLED` ⇒ 关闭（fail-closed）。
          features: { voice: false },
        })
        expect(Object.keys(body).sort()).toEqual([
          "features",
          "governance",
          "id",
          "isAdmin",
          "mustChangePw",
          "name",
          "policeNo",
        ])
      }),
    30_000,
  )

  test(
    "010 T003 两类管理员各见各的板块：/me 与登录响应是同一份（导航按它收敛）",
    () =>
      withAccounts(async ({ db, 甲, 乙, gateway }) => {
        // 今天没有「分配模板」的公开接口（T005 的账号管理页才落），夹具直接写库。
        // 这不构成对实现的旁路：被测的是「库里有什么 ⇒ 身份里回什么」。
        await db.execute(sql`update auth.user set is_admin = 1 where id in (${甲}, ${乙})`)
        await db.execute(
          sql`insert into auth.user_role (user_id, role_id) values (${甲}, 'gov-system-admin'), (${乙}, 'gov-business-expert')`,
        )

        const 登录甲 = await signIn(gateway, POLICE_NO, PW)
        const cookie甲 = cookieOf(登录甲)

        const 登录乙 = await signIn(gateway, OTHER_POLICE_NO, PW)
        const cookie乙 = cookieOf(登录乙)

        const 系统管理员板块 = [
          "account-manage",
          "org-tree",
          "asset-governance",
          "usage-cost",
          "audit-log",
          "data-source",
        ]
        const 业务专家板块 = ["asset-governance", "template-lib", "data-project-perm"]

        // 响应体只读一次：先各读一份，后面 /me 用 Cookie 另开请求。
        expect(await 登录甲.json()).toMatchObject({ governance: 系统管理员板块 })
        expect(await 登录乙.json()).toMatchObject({ governance: 业务专家板块 })

        // 登录响应与 /me **逐值相同**：两边走同一个投影（`governanceBoards`），
        // 也就是说「登进来能看见」与「刷新后能看见」不可能分家。
        const 自查甲 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie甲 } }))
        const 自查乙 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie乙 } }))
        expect(await 自查甲.json()).toMatchObject({ governance: 系统管理员板块 })
        expect(await 自查乙.json()).toMatchObject({ governance: 业务专家板块 })
      }),
    30_000,
  )

  test(
    "认不出凭证：401——没带、乱写、签名不符都是同一个结果",
    () =>
      withAccount(async ({ gateway }) => {
        const 没带 = await Effect.runPromise(gateway(ME))
        const 乱写 = await Effect.runPromise(gateway(ME, { headers: { Cookie: `${SESSION_COOKIE_NAME}=nonsense` } }))

        expect(没带.status).toBe(401)
        expect(乱写.status).toBe(401)
      }),
    30_000,
  )

  test(
    "改密之后回 false：这个字段只可能来自库里那一行（凭证载荷里没有它）",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const 自查 = async () => (await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))).json()

        expect(await 自查()).toMatchObject({ mustChangePw: true })

        await Effect.runPromise(
          gateway(
            CHANGE_PASSWORD,
            post({ currentPassword: PW, newPassword: NEW_PASSWORD }, { Cookie: cookie }),
          ),
        )

        expect(await 自查()).toMatchObject({ mustChangePw: false })
      }),
    30_000,
  )

  test(
    "账号被停用：会话还没过期也不放行——门面不该把停用的人放进工作台",
    () =>
      withAccounts(async ({ db, 甲, gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        await disableAccounts(db, [甲])

        const response = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))

        expect(response.status).toBe(401)
      }),
    30_000,
  )
})

/**
 * 025 T011 · 身份回包扩展（契约 `docs/superpowers/specs/025-voice-transcription/contracts/auth-me.md`）。
 *
 * 守的是语音转写的**服务端前置**：能力开关回包、限流键头、限流键 cookie。三条纪律：
 * ① 登录与 `/me` **同形状**（同一投影，`#002-06`）；
 * ② 会话 cookie 与 `openhive_uid` 必须**同时**出现在响应里，且互不覆盖（`#010-06`）；
 * ③ 警号缺失/空 ⇒ 三样（`features.voice` / `X-User-Id` / `openhive_uid`）一律**不签发**（fail-closed）。
 */
describe("FR-020/023/036 身份回包扩展（语音前置）", () => {
  /** 服务端认定的 `openhive_uid` 值：`encodeURIComponent(policeNo)` + `.` + HMAC 十六进制。 */
  const uidValueOf = (policeNo: string) =>
    `${encodeURIComponent(policeNo)}.${createHmac("sha256", SECRET).update(policeNo).digest("hex")}`

  /** 只取 HMAC 十六进制（规范形：64 位小写）。 */
  const hmacOf = (policeNo: string) => createHmac("sha256", SECRET).update(policeNo).digest("hex")

  /** nginx `/_auth` 子请求注入的内部头（auth-me 契约 §3.1）；普通 `/me` 不带它。 */
  const VOICE_AUTH_HEADER = "x-openhive-voice-auth"

  test(
    "FR-020 /me 下发 X-User-Id 且值为 policeNo（不是 id UUID）",
    () =>
      withAccount(async ({ id, gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))

        expect(response.status).toBe(200)
        expect(response.headers.get("x-user-id")).toBe(POLICE_NO)
        // 值域与 id 明确分开：nginx 的 `auth_request_set` 读的是这个头，不是 UUID。
        expect(response.headers.get("x-user-id")).not.toBe(id)
      }),
    30_000,
  )

  test("FR-020 未登录 /me 不带 X-User-Id（401 时没有身份可注入）", async () => {
    const response = await Effect.runPromise(app(ON)(ME))

    expect(response.status).toBe(401)
    expect(response.headers.get("x-user-id")).toBeNull()
  })

  test(
    "FR-020 登录与 /me 的键集合一致（含 features）",
    () =>
      withAccount(async ({ gateway }) => {
        const 登录 = await signIn(gateway)
        const 登录体 = await 登录.json()
        const 自查 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookieOf(登录) } }))
        const 自查体 = await 自查.json()

        // 键集合排序后相等：前端因此只有一套身份结构要认，不会「登录后看到按钮、刷新后消失」。
        expect(Object.keys(登录体).sort()).toEqual(Object.keys(自查体).sort())
        expect(Object.keys(自查体)).toContain("features")
      }),
    30_000,
  )

  test(
    "FR-036 features.voice 随 OPENHIVE_VOICE_ENABLED 开/关（未设 / 1 / 0 / true）",
    () =>
      withAccount(async ({ gateway }) => {
        const saved = process.env.OPENHIVE_VOICE_ENABLED
        const 改开关 = (value: string | undefined) => {
          if (value === undefined) delete process.env.OPENHIVE_VOICE_ENABLED
          else process.env.OPENHIVE_VOICE_ENABLED = value
        }
        /** 登录与 `/me` 两边都读一次：只测一条路径会漏掉「两处各判一次」的漂移。 */
        const 两边 = async () => {
          const 登录 = await signIn(gateway)
          const cookie = cookieOf(登录)
          const 自查 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))
          return [(await 登录.json()).features, (await 自查.json()).features]
        }

        try {
          // 未设 ⇒ 缺省关闭（fail-closed）。
          改开关(undefined)
          expect(await 两边()).toEqual([{ voice: false }, { voice: false }])

          改开关("1")
          expect(await 两边()).toEqual([{ voice: true }, { voice: true }])

          // 只认字面量 "1"：`"0"` 与 `"true"` 都不算开（真值判断会把它们误开）。
          改开关("0")
          expect(await 两边()).toEqual([{ voice: false }, { voice: false }])

          改开关("true")
          expect(await 两边()).toEqual([{ voice: false }, { voice: false }])
        } finally {
          改开关(saved)
        }
      }),
    30_000,
  )

  test(
    "FR-023 openhive_uid 确定性与属性：与会话 cookie 同一次响应、同值、30 天、HttpOnly",
    () =>
      withAccount(async ({ gateway }) => {
        const 登录 = await signIn(gateway)
        const cookie = cookieOf(登录)

        // ① 同一个响应里两条都在（不是一条把另一条覆盖掉）。
        expect(登录.headers.getSetCookie()).toHaveLength(2)
        expect(namedCookie(登录, SESSION_COOKIE_NAME)).toBeDefined()
        const 登录Uid = namedCookie(登录, UID_COOKIE_NAME)
        expect(登录Uid).toBeDefined()

        // ② 值 = encodeURIComponent(policeNo).hmacSha256(secret, policeNo)，顺序与算法都钉死。
        expect(登录Uid).toContain(`${UID_COOKIE_NAME}=${uidValueOf(POLICE_NO)}`)

        // ③ 属性逐项：删 Max-Age 会让它变成会话 cookie，删 HttpOnly 等于把限流键暴露给脚本。
        expect(登录Uid).toContain("HttpOnly")
        expect(登录Uid).toContain("SameSite=Lax")
        expect(登录Uid).toContain("Path=/")
        expect(登录Uid).toContain(`Max-Age=${UID_COOKIE_MAX_AGE}`)

        // ④ 确定性：`/me` 重发同一条（不因请求变化 ⇒ nginx 可当稳定限流键）。
        const 自查甲 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))
        const 自查乙 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))
        expect(namedCookie(自查甲, UID_COOKIE_NAME)).toBe(登录Uid)
        expect(namedCookie(自查乙, UID_COOKIE_NAME)).toBe(登录Uid)
      }),
    30_000,
  )

  test(
    "FR-023 伪造 openhive_uid 不影响普通 /me：仍按会话 JWT 判身份，并重发正确 cookie",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const 伪造 = `${UID_COOKIE_NAME}=${uidValueOf(OTHER_POLICE_NO)}`

        const response = await Effect.runPromise(gateway(ME, { headers: { Cookie: `${cookie}; ${伪造}` } }))

        // 没有内部头（`X-Openhive-Voice-Auth`）时，openhive_uid 只是 nginx 的限流键，**不参与授权**。
        expect(response.status).toBe(200)
        expect((await response.json()).policeNo).toBe(POLICE_NO)
        const 重发 = namedCookie(response, UID_COOKIE_NAME)
        expect(重发).toContain(`${UID_COOKIE_NAME}=${uidValueOf(POLICE_NO)}`)
        expect(重发).not.toContain(uidValueOf(OTHER_POLICE_NO))
      }),
    30_000,
  )

  /*
   * §3.1 · 内部子请求验签（nginx `/_auth`）。三条拒绝 + 一条放行：
   * 身份**始终**由会话 JWT 决定（`caller`）；`openhive_uid` 只回答「这个限流桶是否属于当前会话」。
   * 不符时走 `unauthorized()`（空体、无 `X-User-Id`、不重发任何 cookie）。
   */
  test(
    "FR-023 内部头 + 缺失 uid ⇒ 401（不返回 identity、不重发 cookie）",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(
          gateway(ME, { headers: { Cookie: cookie, [VOICE_AUTH_HEADER]: "1" } }),
        )

        expect(response.status).toBe(401)
        expect(response.headers.get("x-user-id")).toBeNull()
        // 「不重发 `openhive_uid`」——不是「任何 cookie」：快到点的会话仍会被既有身份中间件
        // 滑动续期，那是预期行为；这条守的是**被拒的限流桶**不被刷成新的有效期。
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
        expect(await response.text()).toBe("")
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + 伪造 uid（HMAC 不符）⇒ 401",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        // 长度与真 HMAC 相同（64 个十六进制字符），确保走到恒定时间比较而不是长度短路。
        const forged = `${encodeURIComponent(POLICE_NO)}.${"0".repeat(64)}`

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: { Cookie: `${cookie}; ${UID_COOKIE_NAME}=${forged}`, [VOICE_AUTH_HEADER]: "1" },
          }),
        )

        expect(response.status).toBe(401)
        expect(response.headers.get("x-user-id")).toBeNull()
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + uid 属于别人（HMAC 合法但与当前会话不符）⇒ 401",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        // 这不是「伪造 hmac」：值是服务端真的会为乙签出的那个。Fix round 3 起，前缀必须与
        // `encodeURIComponent(当前会话警号)` **逐字节相等**，所以它在前缀闸就被拒；
        // HMAC 的恒定时间比较仍是从「前缀已相同」之后守护值的最后一道。
        const other = uidValueOf(OTHER_POLICE_NO)

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: { Cookie: `${cookie}; ${UID_COOKIE_NAME}=${other}`, [VOICE_AUTH_HEADER]: "1" },
          }),
        )

        expect(response.status).toBe(401)
        expect(response.headers.get("x-user-id")).toBeNull()
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + 正确 uid ⇒ 200：与普通 /me 同体，并续期两条 cookie",
    () =>
      withAccount(async ({ id, gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const uid = uidValueOf(POLICE_NO)
        const both = `${cookie}; ${UID_COOKIE_NAME}=${uid}`

        const 普通 = await Effect.runPromise(gateway(ME, { headers: { Cookie: both } }))
        const 内部 = await Effect.runPromise(
          gateway(ME, { headers: { Cookie: both, [VOICE_AUTH_HEADER]: "1" } }),
        )

        expect(内部.status).toBe(200)
        // 「与普通 /me 同体」：验签只决定放行，不改回包形状。
        expect(await 内部.json()).toEqual(await 普通.json())
        expect(namedCookie(内部, UID_COOKIE_NAME)).toContain(`${UID_COOKIE_NAME}=${uid}`)

        // 会话快到点时，两条 cookie 一起续期——验签不应挡掉续期这条既有路径。
        const 旧 = await 快到点的凭证(id, 秒())
        const 近 = await Effect.runPromise(
          gateway(ME, {
            headers: {
              Cookie: `${SESSION_COOKIE_NAME}=${旧}; ${UID_COOKIE_NAME}=${uid}`,
              [VOICE_AUTH_HEADER]: "1",
            },
          }),
        )
        expect(近.status).toBe(200)
        expect(tokenOf(近)).not.toBe(旧)
        expect(namedCookie(近, UID_COOKIE_NAME)).toContain(`${UID_COOKIE_NAME}=${uid}`)
      }),
    30_000,
  )

  /**
   * 规范形闸：`openhive_uid` 的十六进制段必须是**64 位小写**。
   *
   * nginx 的限流键是**原始** `$cookie_openhive_uid`，而 `Buffer.from(hex, "hex")` 大小写不敏感、
   * 遇非法字符即截断：`<合法hmac>zz` / 全大写 / 尾部 `%20` 都能解码出同样 32 字节。
   * 只比 Buffer 的话，同一用户每换一个变体就换一个限流桶 ⇒ 每用户 1 路 / 10 次每分钟全部绕过。
   */
  const 规范形变体 = [
    ["全大写", () => `${encodeURIComponent(POLICE_NO)}.${hmacOf(POLICE_NO).toUpperCase()}`],
    ["尾部 zz", () => `${uidValueOf(POLICE_NO)}zz`],
    ["尾部 %20", () => `${uidValueOf(POLICE_NO)}%20`],
    ["长度 63", () => `${encodeURIComponent(POLICE_NO)}.${hmacOf(POLICE_NO).slice(0, 63)}`],
  ] as const

  for (const [名字, 变体] of 规范形变体) {
    test(
      `FR-023 内部头 + uid 非规范形（${名字}）⇒ 401 —— 变体不得各自占一个限流桶`,
      () =>
        withAccount(async ({ gateway }) => {
          const cookie = cookieOf(await signIn(gateway))

          const response = await Effect.runPromise(
            gateway(ME, {
              headers: { Cookie: `${cookie}; ${UID_COOKIE_NAME}=${变体()}`, [VOICE_AUTH_HEADER]: "1" },
            }),
          )

          expect(response.status).toBe(401)
          expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
        }),
      30_000,
    )
  }

  /**
   * 规范形闸必须看**原始 cookie 文本**，不是解码后的值：`%61` 解码后仍是合法的 `a`，
   * 只判解码值会放行——而 nginx 的限流键是原始 cookie，`%61…` 与 `a…` 会被当成两个用户。
   */
  const 重编码Hmac = (uid: string) => {
    const separator = uid.lastIndexOf(".")
    const hmac = uid.slice(separator + 1)
    const index = hmac.indexOf("a")
    if (index === -1) throw new Error("夹具的 HMAC 里没有 a，换一个字符构造重编码")
    return `${uid.slice(0, separator + 1)}${hmac.slice(0, index)}%61${hmac.slice(index + 1)}`
  }

  test(
    "FR-023 内部头 + uid 的 HMAC 段被百分号重编码（a → %61）⇒ 401 —— 原始 cookie 才是限流键",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        // 解码后与规范值**逐字相同**，唯一差别是原始文本里多了一个 `%61`。
        const uid = 重编码Hmac(uidValueOf(POLICE_NO))

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: { Cookie: `${cookie}; ${UID_COOKIE_NAME}=${uid}`, [VOICE_AUTH_HEADER]: "1" },
          }),
        )

        expect(response.status).toBe(401)
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + 警号前缀被百分号重编码（%30…）⇒ 401 —— nginx 不解码，原文才是唯一规范形",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        // 解码后与当前会话警号一致，但原文不是 `encodeURIComponent(policeNo)` 的输出：
        // nginx 按原文分桶，放行它等于再送一个新桶。
        const 编码警号 = POLICE_NO.split("").map((c) => `%${c.charCodeAt(0).toString(16)}`).join("")
        const uid = `${编码警号}.${hmacOf(POLICE_NO)}`

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: { Cookie: `${cookie}; ${UID_COOKIE_NAME}=${uid}`, [VOICE_AUTH_HEADER]: "1" },
          }),
        )

        expect(response.status).toBe(401)
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + uid 值带尾随空格或前置制表符 ⇒ 401 —— nginx 把空白原样计入限流键",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const uid = uidValueOf(POLICE_NO)
        // ⚠️ 末尾补一个哑段：Fetch `Headers` 会 trim **整条头**的首尾空白，若把空格放在头末尾，
        // 它根本到不了处理器；放进 `;` 之前才等价于 nginx 从原始请求里看到的值。
        const 请求 = (raw: string) =>
          Effect.runPromise(
            gateway(ME, {
              headers: { Cookie: `${cookie}; ${UID_COOKIE_NAME}=${raw}; x=y`, [VOICE_AUTH_HEADER]: "1" },
            }),
          )

        // 值两端**不做 trim**：尾随空格、前置制表符都是 nginx 限流键的一部分。
        // 两边都先取下实得再一起断言——否则第一条失败会遮住第二条的证据。
        const 尾随空格 = (await 请求(`${uid} `)).status
        const 前置制表符 = (await 请求(`\t${uid}`)).status
        expect({ 尾随空格, 前置制表符 }).toEqual({ 尾随空格: 401, 前置制表符: 401 })
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + cookie 名大小写不敏感出现多个同名 ⇒ 401（含空值，fail-closed）",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const uid = uidValueOf(POLICE_NO)
        const 请求 = (extra: string) =>
          Effect.runPromise(
            gateway(ME, { headers: { Cookie: `${cookie}; ${extra}; ${UID_COOKIE_NAME}=${uid}`, [VOICE_AUTH_HEADER]: "1" } }),
          )

        // nginx 用 `ngx_strncasecmp` 取第一个匹配 ⇒ 同名变体让它与内核认定的桶不一致；
        // 多于一个匹配（无论大小写、无论空值）一律 fail-closed。
        const 有值变体 = (await 请求("OpenHive_Uid=zzz")).status
        const 空值变体 = (await 请求("OpenHive_Uid=")).status
        expect({ 有值变体, 空值变体 }).toEqual({ 有值变体: 401, 空值变体: 401 })
      }),
    30_000,
  )

  /**
   * 逗号也是 nginx 的「重新认名」位置（auth-me 契约 §3.1 / 1.27.0
   * `ngx_http_parse_multi_header_lines`）：名字失配后的跳跃循环把 `;` **与** `,` 都当分隔符。
   *
   * `x=,openhive_uid=zzz` 在 nginx 眼里是名为 `openhive_uid` 的 cookie（值 `zzz`），
   * 而 `split(";")` 只看到名为 `x` 的一段 ⇒ 限流键 `zzz`、网关却读后面的规范值 ⇒ 每次换一个
   * `zzz` 就换一个桶。所以在逗号后必须重新认名，且匹配数 ≠ 1 一律 401。
   */
  test(
    "FR-023 内部头 + 逗号分隔的同名伪造值 ⇒ 401 —— nginx 在逗号后重新认名",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const uid = uidValueOf(POLICE_NO)

        const response = await Effect.runPromise(
          gateway(ME, {
            // nginx 取第一个匹配 `zzz` 当限流键；网关若只认 `;` 就会漏掉它、拿规范值放行。
            headers: {
              Cookie: `${cookie}; x=,${UID_COOKIE_NAME}=zzz; ${UID_COOKIE_NAME}=${uid}`,
              [VOICE_AUTH_HEADER]: "1",
            },
          }),
        )

        expect(response.status).toBe(401)
        expect(response.headers.get("x-user-id")).toBeNull()
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  /**
   * 正控制：**不是「见逗号就拒」**。逗号后只有一个规范匹配时，nginx 的限流键与网关验签的是
   * 同一个值，必须照常放行——过修会让正常浏览器的 cookie 串莫名 401。
   */
  test(
    "FR-023 内部头 + 逗号分隔但仅一个规范匹配 ⇒ 200 —— 正控制",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        // 逗号只是普通分隔位置：`x=zzz` 的名字不是目标名，之后才是唯一匹配。
        const response = await Effect.runPromise(
          gateway(ME, {
            headers: {
              Cookie: `${cookie}; x=zzz, ${UID_COOKIE_NAME}=${uidValueOf(POLICE_NO)}`,
              [VOICE_AUTH_HEADER]: "1",
            },
          }),
        )

        expect(response.status).toBe(200)
        expect(response.headers.get("x-user-id")).toBe(POLICE_NO)
      }),
    30_000,
  )

  /**
   * 名字与 `=` 之间允许空格：nginx 匹配名字后跳过 `' '` 再要求 `=`，限流键仍是同一个规范值，
   * 网关必须同样认。此前按 `split(";")` + 精确名比较会把它当成 `openhive_uid `（带空格）而 401，
   * 属**过度拒绝**——与 nginx 的分桶不一致，也会误伤合法客户端。
   */
  test(
    "FR-023 内部头 + cookie 名后带空格 ⇒ 200 —— 与 nginx 一致",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: {
              Cookie: `${cookie}; ${UID_COOKIE_NAME} =${uidValueOf(POLICE_NO)}`,
              [VOICE_AUTH_HEADER]: "1",
            },
          }),
        )

        expect(response.status).toBe(200)
        expect(response.headers.get("x-user-id")).toBe(POLICE_NO)
      }),
    30_000,
  )

  /**
   * 计数闸回归护栏：**首个匹配本身合法**时也必须数「多于一个」。
   *
   * 只取第一个匹配的实现（`>= 1` 版）在这里会拿规范值放行——而 nginx 仍取第一个匹配当
   * 限流键；只要头里还有第二个同名 cookie，分桶就可能与验签对象不一致（后续同名段的值
   * 由客户端控制），因此「恰好一个匹配」是唯一可接受形态。
   */
  test(
    "FR-023 内部头 + 同名重复（首个匹配也合法）⇒ 401 —— 计数闸回归护栏",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const uid = uidValueOf(POLICE_NO)

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: {
              Cookie: `${cookie}; ${UID_COOKIE_NAME}=${uid}; ${UID_COOKIE_NAME}=${uid}`,
              [VOICE_AUTH_HEADER]: "1",
            },
          }),
        )

        expect(response.status).toBe(401)
        expect(response.headers.get("x-user-id")).toBeNull()
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  /**
   * 更狠的同款：首个匹配合法、后面跟着伪造同名。取第一个的实现会 200，
   * 但「存在多个同名」本身已说明限流键与验签对象不可判等，必须 fail-closed。
   */
  test(
    "FR-023 内部头 + 首个匹配合法、后随伪造同名 ⇒ 401 —— 计数闸回归护栏",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: {
              Cookie: `${cookie}; ${UID_COOKIE_NAME}=${uidValueOf(POLICE_NO)}; ${UID_COOKIE_NAME}=zzz`,
              [VOICE_AUTH_HEADER]: "1",
            },
          }),
        )

        expect(response.status).toBe(401)
        expect(response.headers.get("x-user-id")).toBeNull()
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  test(
    "FR-023 内部头 + 快到点会话 + 缺 uid ⇒ 401；会话续期属预期，但不重发 uid",
    () =>
      withAccount(async ({ id, gateway }) => {
        const 旧 = await 快到点的凭证(id, 秒())

        const response = await Effect.runPromise(
          gateway(ME, {
            headers: { Cookie: `${SESSION_COOKIE_NAME}=${旧}`, [VOICE_AUTH_HEADER]: "1" },
          }),
        )

        expect(response.status).toBe(401)
        // 身份中间件的滑动续期**照常**发生（不为这条 401 改中间件行为）。
        expect(namedCookie(response, SESSION_COOKIE_NAME)).toBeDefined()
        // 被拒的限流桶不能被刷成新的有效期——uid cookie 一条都不许有。
        expect(namedCookie(response, UID_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  test("FR-023 登出同时清掉会话与 openhive_uid（同名同属性、Max-Age=0）", async () => {
    const response = await Effect.runPromise(app(ON)(AuthGateway.PATH.logout, { method: "POST" }))

    expect(response.status).toBe(204)
    expect(response.headers.getSetCookie()).toHaveLength(2)

    const 会话 = namedCookie(response, SESSION_COOKIE_NAME)
    const uid = namedCookie(response, UID_COOKIE_NAME)
    expect(会话).toContain("Max-Age=0")
    expect(uid).toBeDefined()
    // 删 cookie 只认「名 + Path」：属性必须与会话那条一致，否则浏览器会留下一条空值 uid。
    expect(uid).toContain("Max-Age=0")
    expect(uid).toContain("Path=/")
    expect(uid).toContain("HttpOnly")
    expect(uid).toContain("SameSite=Lax")
  })

  test(
    "FR-036 policeNo 缺失/空 ⇒ 不签发 features.voice / X-User-Id / openhive_uid（fail-closed）",
    () =>
      withAccounts(async ({ db, 甲, gateway }) => {
        const saved = process.env.OPENHIVE_VOICE_ENABLED
        // 开关**打开**着造缺失警号：证明拦下它的不是开关，而是「拿不到限流键」这个前提。
        process.env.OPENHIVE_VOICE_ENABLED = "1"
        try {
          // 身份系统允许空警号是契约前置假设的反面；这里直接造出来，看网关怎么处置。
          await db.execute(sql`update auth.user set police_no = '' where id = ${甲}`)

          const 登录 = await signIn(gateway, "", PW)
          expect(登录.status).toBe(200)
          expect((await 登录.json()).features).toEqual({ voice: false })
          expect(namedCookie(登录, UID_COOKIE_NAME)).toBeUndefined()

          const cookie = cookieOf(登录)
          const 自查 = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))
          expect(自查.status).toBe(200)
          expect(自查.headers.get("x-user-id")).toBeNull()
          expect(namedCookie(自查, UID_COOKIE_NAME)).toBeUndefined()
          expect((await 自查.json()).features).toEqual({ voice: false })
        } finally {
          if (saved === undefined) delete process.env.OPENHIVE_VOICE_ENABLED
          else process.env.OPENHIVE_VOICE_ENABLED = saved
        }
      }),
    30_000,
  )
})

describe("T015 自助改密", () => {
  test(
    "改密成功：204；新密码能登录、旧密码不能，且 mustChangePw 一并解除",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const changed = await Effect.runPromise(
          gateway(
            CHANGE_PASSWORD,
            post({ currentPassword: PW, newPassword: NEW_PASSWORD }, { Cookie: cookie }),
          ),
        )
        expect(changed.status).toBe(204)

        const 新 = await signIn(gateway, POLICE_NO, NEW_PASSWORD)
        expect(新.status).toBe(200)
        expect(await 新.json()).toMatchObject({ mustChangePw: false })

        expect((await signIn(gateway, POLICE_NO, PW)).status).toBe(401)
      }),
    30_000,
  )

  test(
    "当前密码不对：400 + 说得清的领域消息，且密码原封不动",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(
          gateway(
            CHANGE_PASSWORD,
            post({ currentPassword: "not-the-password", newPassword: NEW_PASSWORD }, { Cookie: cookie }),
          ),
        )

        // 这里**允许**说清楚原因（与登录失败刻意相反）：能改密说明已经通过鉴权，
        // 不再构成账号枚举信号，而说不清只会让民警反复试一个填对的框。
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: "当前密码不正确" })

        // 「报了错」与「没改掉」是两件事，各测各的——只测其一，另半边错了也看不出来。
        expect((await signIn(gateway, POLICE_NO, PW)).status).toBe(200)
      }),
    30_000,
  )

  test(
    "新密码不合规各自回各自的消息：空白 / 等于默认密码",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const 试 = async (newPassword: string) => {
          const response = await Effect.runPromise(
            gateway(
              CHANGE_PASSWORD,
              post({ currentPassword: PW, newPassword }, { Cookie: cookie }),
            ),
          )
          return [response.status, (await response.json()).error]
        }

        // 空白串按「空」处理：只判 `length === 0` 会放行 "   "，而 "   " 正是可登录的密码。
        expect(await 试("   ")).toEqual([400, "新密码不能为空"])
        // 默认密码是写在文档里的公开值，放行它等于账号停在人尽皆知的口令上、且 mustChangePw 已清成 0。
        expect(await 试(PW)).toEqual([400, "新密码不能是系统默认密码"])
      }),
    30_000,
  )

  test(
    "新密码与当前密码相同：400 + 「新密码不能与当前密码相同」",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))
        const 换 = (currentPassword: string, newPassword: string) =>
          Effect.runPromise(
            gateway(CHANGE_PASSWORD, post({ currentPassword, newPassword }, { Cookie: cookie })),
          )

        // 这条要先真的改一次：当前密码还是默认密码时，会被上面那条地板先拦下，测不到这一条。
        expect((await 换(PW, NEW_PASSWORD)).status).toBe(204)

        const same = await 换(NEW_PASSWORD, NEW_PASSWORD)
        expect([same.status, (await same.json()).error]).toEqual([400, "新密码不能与当前密码相同"])
      }),
    30_000,
  )

  test(
    "身份只从会话取：请求体里塞一个**别人的** userId 不生效，改的仍是自己的密码",
    () =>
      withAccounts(async ({ 乙, gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const forged = await Effect.runPromise(
          gateway(
            CHANGE_PASSWORD,
            post({ userId: 乙, currentPassword: PW, newPassword: NEW_PASSWORD }, { Cookie: cookie }),
          ),
        )
        expect(forged.status).toBe(204)

        // 两半都要断：承认「甲改成了」不够，要的恰恰是「乙没被动到」。
        expect((await signIn(gateway, POLICE_NO, NEW_PASSWORD)).status).toBe(200)
        expect((await signIn(gateway, OTHER_POLICE_NO, PW)).status).toBe(200)
      }),
    30_000,
  )

  test("没有会话凭证：401——这两条路径**不在**网关豁免名单里，落在受保护那一侧", async () => {
    const 裸 = (path: string, init?: RequestInit) => Effect.runPromise(app(ON)(path, init))

    expect((await 裸(CHANGE_PASSWORD, post({ currentPassword: PW, newPassword: NEW_PASSWORD }))).status).toBe(401)
    expect((await 裸(ME)).status).toBe(401)
  })
})

/**
 * 2026-10-13 · 活跃续期（用户裁定：**滑动续期 ＋ 绝对上限 24 小时**）。
 *
 * 判定与 cookie 构造的**算术**在 `packages/auth/src/renewal.test.ts` 用纯函数钉着；这一组守的是
 * **接线**——「网关有没有把那张 cookie 真的挂到响应上」。这两件事分开测的理由见 `LEARNINGS #006-18`：
 * 单测全绿不代表接线接上了，而接线的失效恰恰**只在真应用的路由栈里**才现形（挂错层、挂错时机、
 * 响应出去之后才注册）。这里跑的是真应用（`HttpApiApp.routes`），中间件、次序、响应写回全是真的。
 *
 * ⚠️ **两条记法**（都是实测撞出来的）：
 * ① 凭证要过 `verify`，而它按**真实时钟**判过期 ⇒ 时刻必须贴着「现在」签（`秒()`），
 *    不能用固定时间戳（签出来当下就过期）。`现在` 在每个用例**开头现取**，免得文件跑久了过期。
 * ② 时间线全用**相对量**（`剩 ~600 秒`），断言取区间（`> 阈值` / `≤ 上限`），
 *    不断死一个秒——真栈从签名到发请求隔着几毫秒到几秒，断死一个值会 flaky（`LEARNINGS #006-31`）。
 *
 * ⚠️ **不覆盖**（缺口表，`#002-02`）：**部署前签发的旧凭证（没有 `auth_time`）不续发**这条，
 * 真栈层没测——造一张没有 `auth_time` 的凭证要绕过 `signToken` 裸签，而 `hono/jwt` 不是本包
 * 的声明依赖。该性质由 `renewal.test.ts`「旧凭证没有 auth_time ⇒ 不续」＋ `token.test.ts`
 * 「旧凭证照旧认得出身份、authTime 为 undefined」两条单测合起来钉住，而网关那侧只剩
 * `if (!cookie) return` 一句，不构成新的接缝风险。
 */

/** 「现在」的 Unix 秒——每个用例开头现取，见注释 ①。 */
const 秒 = () => Math.floor(Date.now() / 1000)

/** 带某 id 的凭证主体（`name` / `policeNo` 与 `withAccount` 种下的那行一致）。 */
const subjectOf = (id: string): TokenSubject => ({ id, policeNo: POLICE_NO, name: "张三", isAdmin: false })

/**
 * 快到点的凭证：**剩 ~600 秒**（< 续发阈值 3600 ⇒ 该续），且 `authTime` 就在这一刻
 * ⇒ 离绝对上限还远（换发能推满 2 小时）。
 */
const 快到点的凭证 = (id: string, now: number) => {
  const 登录时刻 = now - (TOKEN_TTL_SECONDS - 600)
  return signToken(subjectOf(id), SECRET, { authTime: 登录时刻, now: 登录时刻 })
}

/**
 * 快到**绝对上限**的凭证：`authTime` 取成「上限落在 `现在 + 1800`」，凭证本身剩 ~600 秒
 * ⇒ 是续发候选，但换发只能推到上限（1800 秒后），推不满 2 小时。
 */
const 近上限凭证 = (id: string, now: number) =>
  signToken(subjectOf(id), SECRET, {
    authTime: now - (SESSION_ABSOLUTE_CAP_SECONDS - 1800),
    now: now - (TOKEN_TTL_SECONDS - 600),
  })

/** 正好**停在绝对上限**上的凭证：`exp` 与上限同时落在 `现在 + 900`。 */
const 到顶凭证 = (id: string, now: number) =>
  signToken(subjectOf(id), SECRET, {
    authTime: now - (SESSION_ABSOLUTE_CAP_SECONDS - 900),
    now: now - (TOKEN_TTL_SECONDS - 900),
  })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** 不验签、直接看凭证载荷——断言 `auth_time` / `exp` 的**线格式**（同 `token.test.ts` 的读法）。 */
function payloadOf(token: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString())
  if (!isRecord(parsed)) throw new Error("凭证载荷不是对象")
  return parsed
}

/** 从 `Set-Cookie` 里取出**凭证值**（去掉 cookie 名与属性）。 */
function tokenOf(response: Response): string {
  const pair = cookieOf(response)
  return pair.slice(pair.indexOf("=") + 1)
}

/**
 * 从**会话**那条 `Set-Cookie` 里取 `Max-Age=` 的数值；没有这条 cookie 或没写 Max-Age 时为 null。
 *
 * 必须按名取：`/me` 现在总是同时下发 `openhive_uid`（30 天），而它可能排在会话前面——
 * 直接对 `headers.get("set-cookie")` 跑正则会读到 uid 的 2592000，把续期断言全带偏。
 */
function maxAgeOf(response: Response): number | null {
  const header = namedCookie(response, SESSION_COOKIE_NAME)
  if (!header) return null
  const 命中 = /Max-Age=(\d+)/i.exec(header)
  if (!命中?.[1]) return null
  return Number(命中[1])
}

const 带 = (token: string, headers: Record<string, string> = {}) => ({
  headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}`, ...headers },
})

describe("活跃续期：网关把该续的凭证挂回响应（滑动 ＋ 绝对上限 24h）", () => {
  test(
    "还早（刚登录，剩满 2 小时）⇒ 不下发新会话 Cookie——不是每个请求都写 Set-Cookie",
    () =>
      withAccount(async ({ gateway }) => {
        const cookie = cookieOf(await signIn(gateway))

        const response = await Effect.runPromise(gateway(ME, { headers: { Cookie: cookie } }))

        expect(response.status).toBe(200)
        // `/me` 现在总会续期 `openhive_uid`，所以不能再断言「整个 set-cookie 为空」；
        // 这条要守的是**会话凭证不换发**。
        expect(namedCookie(response, SESSION_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )

  test(
    "快到点（剩 ~10 分钟）⇒ 换发一张新 Cookie：值变了、活得更久，且新的这张当场能用",
    () =>
      withAccount(async ({ id, gateway }) => {
        const cookie = await 快到点的凭证(id, 秒())

        const response = await Effect.runPromise(gateway(ME, 带(cookie)))

        expect(response.status).toBe(200)
        expect(response.headers.get("set-cookie")).not.toBeNull()
        expect(tokenOf(response)).not.toBe(cookie)
        // 换发推满滑动窗口（约 2 小时）——「新有效期 = 现在 + 2h」。
        expect(maxAgeOf(response)).toBeGreaterThan(TOKEN_TTL_SECONDS - 60)

        // 「换了」与「换的是张**能用的**」是两件事：拿新的再打一次，得 200。
        const 再用 = await Effect.runPromise(gateway(ME, 带(tokenOf(response))))
        expect(再用.status).toBe(200)
      }),
    30_000,
  )

  test(
    "换发**不重置** auth_time（绝对上限的锚点）——新凭证的 auth_time 仍是这次登录的时刻，exp 往后推",
    () =>
      withAccount(async ({ id, gateway }) => {
        const now = 秒()
        const 旧 = await 快到点的凭证(id, now)

        const response = await Effect.runPromise(gateway(ME, 带(旧)))

        const 新载荷 = payloadOf(tokenOf(response))
        expect(新载荷.auth_time).toBe(payloadOf(旧).auth_time)
        expect(Number(新载荷.exp)).toBeGreaterThan(Number(payloadOf(旧).exp))
      }),
    30_000,
  )

  test(
    "快到绝对上限 ⇒ 仍换发，但新有效期被夹在 authTime + 24h（约 1800 秒，不是 2 小时）",
    () =>
      withAccount(async ({ id, gateway }) => {
        const 旧 = await 近上限凭证(id, 秒())
        const 上限 = Number(payloadOf(旧).auth_time) + SESSION_ABSOLUTE_CAP_SECONDS

        const response = await Effect.runPromise(gateway(ME, 带(旧)))

        expect(response.headers.get("set-cookie")).not.toBeNull()
        const maxAge = maxAgeOf(response)
        expect(maxAge).toBeGreaterThan(1700)
        expect(maxAge).toBeLessThanOrEqual(1800)
        // 新凭证的 exp 正好落在上限上——推不过它。
        expect(Number(payloadOf(tokenOf(response)).exp)).toBe(上限)
      }),
    30_000,
  )

  test(
    "已停在绝对上限 ⇒ 不再换发（换也延不了，省一条无意义的 Set-Cookie）",
    () =>
      withAccount(async ({ id, gateway }) => {
        const cookie = await 到顶凭证(id, 秒())

        const response = await Effect.runPromise(gateway(ME, 带(cookie)))

        expect(response.status).toBe(200)
        // 同「还早」那条：`openhive_uid` 照旧续期，不换发的是会话凭证。
        expect(namedCookie(response, SESSION_COOKIE_NAME)).toBeUndefined()
      }),
    30_000,
  )
})
