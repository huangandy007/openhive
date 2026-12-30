/**
 * 【保留的定制 · 同步上游时不要丢】028 T016 · 认证中断与用户接管检测。
 *
 * 契约：contracts/bridge-protocol.md §5、data-model.md §3.4、FR-014/FR-016。
 *
 * ## 只识别、不代填
 *
 * 本模块是纯函数：只读取页面结构化快照/可见文本/site skill `auth_signals` 与用户活动标记，
 * 判断是否应暂停并返回固定错误码与固定中文提示。**不填表、不点击、不提交、不绕过任何认证，
 * 也不接收或保存凭据**；命中 `auth_required` / `user_takeover` 后由上层工具立即停止后续操作。
 *
 * ## 判据来源
 *
 * - 通用启发式：登录页（URL/title/登录提示/密码字段/登录按钮）、验证码、人脸、语音、UKey/证书；
 * - site skill frontmatter `auth_signals`（与 page_fingerprint 同风格：引号词或按描述引导/顿号/或拆词，
 *   任一具体词命中即暂停；支持 `url:`/`title:`/`text:`/`field:`/`button:`/`notice:` 前缀限定范围）；
 * - 登录文本匹配前剥离「已登录/登录状态/当前登录用户/登录日志/登录记录」等会话状态上下文，
 *   避免把已登录业务页/登录日志误判为登录页；
 * - 用户接管：显式 `manualTakeover`/`recentUserInput`，或 `lastUserInputAt`（含页面可信输入监听
 *   返回的时间戳）落在窗口内。
 *
 * 固定提示与服务端 `browser-relay.ts` 的 `BROWSER_ERROR_MESSAGES` 逐字一致。
 */

import { parseFixtureHtml, type PageSnapshot, type RawPageSnapshot } from "./snapshot"

/** 与服务端 `BROWSER_ERROR_MESSAGES.auth_required` 一致。 */
export const AUTH_REQUIRED_MESSAGE = "请先在浏览器中完成登录/认证，完成后告诉我继续"

/** 与服务端 `BROWSER_ERROR_MESSAGES.user_takeover` 一致。 */
export const USER_TAKEOVER_MESSAGE = "用户已接管浏览器，请等待用户操作完成后再继续。"

/** 默认接管判定窗口：最后一次用户输入距今 ≤ 2s 视为用户正在操作。 */
export const DEFAULT_TAKEOVER_WINDOW_MS = 2_000

export type AuthSignalKind = "login" | "captcha" | "face" | "voice" | "ukey" | "site_skill" | "user_takeover"

export type GuardStatus = "ok" | "auth_required" | "user_takeover"

export interface AuthFieldLike {
  readonly label?: string
  readonly type?: string
  readonly name?: string
  readonly id?: string
  readonly autocomplete?: string
  readonly value?: string
}

export interface AuthFormLike {
  readonly name?: string
  readonly fields?: readonly AuthFieldLike[]
}

export interface AuthButtonLike {
  readonly label?: string
  readonly kind?: string
}

export interface AuthSnapshotLike {
  readonly url?: string
  readonly title?: string
  readonly text?: string
  readonly forms?: readonly AuthFormLike[]
  readonly buttons?: readonly AuthButtonLike[]
  readonly notices?: readonly string[]
}

export interface UserActivity {
  /** 最近一次用户输入（键盘/鼠标/触摸）的时间戳（epoch ms）。 */
  readonly lastUserInputAt?: number
  /** 桥/页面脚本直接上报的「刚刚有用户输入」标记。 */
  readonly recentUserInput?: boolean
  /** 显式接管标记（例如桥检测到用户切换焦点到浏览器并开始操作）。 */
  readonly manualTakeover?: boolean
  readonly now?: number
}

export interface UserTakeoverOptions {
  readonly now?: number
  readonly windowMs?: number
}

export interface AuthDetectionInput {
  readonly url?: string
  readonly title?: string
  readonly text?: string
  readonly html?: string
  readonly notices?: readonly string[]
  readonly forms?: readonly AuthFormLike[]
  readonly buttons?: readonly AuthButtonLike[]
  readonly snapshot?: AuthSnapshotLike | PageSnapshot | RawPageSnapshot
  readonly authSignals?: readonly string[]
  readonly siteSkill?: { readonly auth_signals?: readonly string[] }
  readonly userActivity?: UserActivity
  readonly now?: number
  readonly takeoverWindowMs?: number
}

export interface AuthDetectionResult {
  readonly status: GuardStatus
  readonly code: "auth_required" | "user_takeover" | null
  readonly kind: AuthSignalKind | null
  readonly message: string | null
  /** 命中的具体特征（用于诊断/测试，不参与自动重试或绕过）。 */
  readonly matched: readonly string[]
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "")
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""
}

function normalizeFieldType(type: unknown): string {
  return typeof type === "string" ? type.trim().toLowerCase() : ""
}

function isPasswordLikeField(field: AuthFieldLike): boolean {
  const type = normalizeFieldType(field.type)
  if (type === "password" || type === "passwd" || type === "pwd" || type === "pass" || type === "passcode") {
    return true
  }
  const hints = [field.name, field.id, field.autocomplete, field.label].map(clean).join(" ")
  return /(password|passwd|pwd|passcode|密码|口令)/i.test(hints)
}

/** 近期用户输入 / 显式接管标记 → 是否判定为用户接管。 */
export function detectUserTakeover(activity?: UserActivity, options: UserTakeoverOptions = {}): boolean {
  if (activity === undefined) return false
  if (activity.manualTakeover === true || activity.recentUserInput === true) return true
  const at = activity.lastUserInputAt
  if (typeof at !== "number" || !Number.isFinite(at)) return false
  const now = options.now ?? activity.now ?? Date.now()
  const windowMs = options.windowMs ?? DEFAULT_TAKEOVER_WINDOW_MS
  if (!Number.isFinite(windowMs) || windowMs < 0) return false
  const elapsed = now - at
  return elapsed >= 0 && elapsed <= windowMs
}

// ---------------------------------------------------------------------------
// 通用特征
// ---------------------------------------------------------------------------

const CAPTCHA_PATTERNS: readonly RegExp[] = [
  /(?:图形|图片|短信|手机|邮箱|动态)?验证码/,
  /校验码/,
  /图形码/,
  /拖动滑块/,
  /滑块验证/,
  /请完成(?:安全)?验证/,
  /人机验证/,
  /安全验证/,
  /点击验证/,
  /拼图验证/,
  /\bcaptcha\b/i,
  /\bverification\s*code\b/i,
  /\brecaptcha\b/i,
  /slider\s*verification/i,
]

const FACE_PATTERNS: readonly RegExp[] = [
  /人脸识别/,
  /人脸核验/,
  /人脸认证/,
  /人脸比对/,
  /人脸验证/,
  /刷脸/,
  /面容识别/,
  /面部识别/,
  /活体检测/,
  /\bface\s*(?:recognition|verification|auth(?:entication)?|id)\b/i,
  /\bfacial\s*recognition\b/i,
]

const VOICE_PATTERNS: readonly RegExp[] = [
  /语音验证/,
  /语音认证/,
  /语音核验/,
  /声音验证/,
  /声纹(?:识别|验证|认证)?/,
  /语音识别验证/,
  /\bvoice\s*(?:verification|auth(?:entication)?|print)\b/i,
  /\bvoiceprint\b/i,
]

/**
 * UKey/证书类认证必须出现在「插入/未检测到/登录/认证」语境中。
 * 裸词（U盾、UKey、数字证书、加密狗）会出现在新闻/搜索结果/正常业务正文里
 * （2026-12-30 百度热搜「有银行紧急通知拔U盾」误报 auth_required），不能整页命中即暂停。
 */
const UKEY_CREDENTIAL = "(?:u\\s*key|u-?key|usb\\s*key|usbkey|u盾|uk盾|智能卡|加密狗|数字证书|ca证书|证书)"
const UKEY_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?:请|需|需要|请先)?\\s*(?:插入|连接|使用)\\s*(?:您?的?)?${UKEY_CREDENTIAL}`, "i"),
  new RegExp(`(?:未检测到|未识别到|未插入|找不到)\\s*${UKEY_CREDENTIAL}`, "i"),
  new RegExp(`${UKEY_CREDENTIAL}\\s*(?:登录|登陆|认证|验证|核验)`, "i"),
  new RegExp(`(?:登录|登陆|认证|验证|核验)\\s*(?:需|需要|使用|请使用|支持)?\\s*${UKEY_CREDENTIAL}`, "i"),
  /\b(?:insert|connect|use)\b.{0,24}\b(?:u\s*key|usb\s*key|smart\s*card)\b/i,
  /\b(?:u\s*key|usb\s*key|smart\s*card)\b.{0,24}\b(?:login|log\s*in|sign\s*in|auth(?:entication)?)\b/i,
]

const LOGIN_URL_PATTERN = /(?:^|[/?#&=_.-])(?:login|log-in|logon|signin|sign-in|sign_in|passport|sso|auth)(?:[/?#&=_.-]|$)/i

/**
 * 已登录/会话状态文本（不是登录页）：整页 innerText 经常含「当前登录用户 / 最后登录时间 /
 * 登录状态：已登录」等；标题与按钮判定必须先排除这些上下文，避免把正常业务页误判成登录页。
 */
const LOGIN_STATUS_PATTERN =
  /已登录|登录状态|当前登录|登录用户|登录人|登录时间|登录ip|登录次数|登录日志|登录记录|登录历史|最后登录|退出登录|注销登录/i

const LOGIN_TEXT_PATTERNS: readonly RegExp[] = [
  /请(?:先)?登录/,
  /请重新登录/,
  /用户登录(?!日志|记录|历史|统计)/,
  /账号登录(?!日志|记录|历史|统计)/,
  /登录系统(?!日志|记录|历史|统计)/,
  /登录(?:已)?过期/,
  /重新登录/,
  /尚未登录/,
  /未登录/,
  /会话(?:已)?过期/,
  /登录超时/,
  /统一身份认证/,
  /统一认证/,
  /单点登录/,
  /请输入用户名/,
  /请输入账号/,
  /请输入密码/,
  /忘记密码/,
]

/** 去掉「已登录/登录状态/当前登录用户/登录日志/登录记录」等会话状态上下文后再匹配登录提示。 */
function stripLoginStatusContext(text: string): string {
  const global = new RegExp(LOGIN_STATUS_PATTERN.source, "gi")
  return text.replace(global, " ")
}

const LOGIN_BUTTON_PATTERN = /(?:登录|登陆|login|signin)(?:系统)?$/

function matchPatterns(text: string, patterns: readonly RegExp[]): string[] {
  const matched: string[] = []
  for (const pattern of patterns) {
    const hit = text.match(pattern)
    if (hit !== null && hit[0].trim() !== "") matched.push(hit[0].trim())
  }
  return matched
}

function hasLoginTitle(title: string): boolean {
  if (title === "") return false
  if (LOGIN_STATUS_PATTERN.test(title)) return false
  if (/日志|记录|历史/.test(title)) return false
  return /登录|登陆|\blog\s*in\b|\bsign\s*in\b|统一身份认证|统一认证|单点登录|\bsso\b/i.test(title)
}

/** 表单里是否出现登录表单上下文（密码框或用户名/账号类字段）；仅凭页眉「Sign In/登录」按钮不判登录页。 */
function hasLoginFormContext(fields: readonly AuthFieldLike[]): boolean {
  if (fields.length === 0) return false
  if (fields.some(isPasswordLikeField)) return true
  const hints = fields
    .map((field) => [clean(field.label), clean(field.name), clean(field.id), clean(field.autocomplete)].join(" "))
    .join(" ")
  return /用户名|账号|帐号|账户|username|user\s*name|account/i.test(hints)
}

function isLoginButtonLabel(label: string): boolean {
  const compact = normalizeForMatch(label)
  if (compact === "") return false
  if (/退出|注销|logout|signout/.test(compact)) return false
  if (LOGIN_STATUS_PATTERN.test(compact)) return false
  return LOGIN_BUTTON_PATTERN.test(compact)
}

function siteSkillSignals(input: AuthDetectionInput): string[] {
  const signals: string[] = []
  for (const item of input.authSignals ?? []) if (typeof item === "string") signals.push(item)
  for (const item of input.siteSkill?.auth_signals ?? []) if (typeof item === "string") signals.push(item)
  return signals
}

interface Haystacks {
  readonly url: string
  readonly title: string
  readonly text: string
  readonly notices: string
  readonly fields: string
  readonly buttons: string
  readonly all: string
}

const SIGNAL_QUOTED_PATTERN = /[「『《"'`]([^」』》"'`]+)[」』》"'`]/g

/**
 * 把一条 auth_signals 特征解析为检索词（与 page_fingerprint 同风格）：
 * - 有引号词 → 取全部引号词；
 * - 无引号 → 去掉「出现/包含/显示/为/是」等描述性引导，再按空白/逗号/顿号/分号/竖线/或 拆词；
 * - 仍为空则退回整条。
 * auth_signals 是「出现即暂停」的告警特征，故多条检索词按 OR 命中（任意一条出现即命中）。
 */
function signalNeedles(raw: string): { scope: string; needles: string[] } {
  const prefixed = raw.match(/^(url|title|text|notice|field|button):(.*)$/i)
  const scope = prefixed === null ? "all" : prefixed[1]!.toLowerCase()
  const body = (prefixed === null ? raw : prefixed[2]!).trim()
  const needles: string[] = []
  SIGNAL_QUOTED_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SIGNAL_QUOTED_PATTERN.exec(body)) !== null) {
    const term = match[1]!.trim()
    if (term !== "") needles.push(term)
  }
  if (needles.length > 0) return { scope, needles }

  const cue = body.match(/^(?:.*?)(?:包含|含|出现|显示|为|是)(.+)$/)
  const target = (cue === null ? body : cue[1] ?? body).trim()
  const parts = target
    .split(/[\s,，、;；|]+|或/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
  if (parts.length > 0) return { scope, needles: parts }
  return { scope, needles: body === "" ? [] : [body] }
}

function matchSiteSkill(signals: readonly string[], stacks: Haystacks): string[] {
  const matched: string[] = []
  const buckets: Record<string, string> = {
    url: stacks.url,
    title: stacks.title,
    text: stacks.text,
    notice: stacks.notices,
    field: stacks.fields,
    button: stacks.buttons,
  }
  for (const raw of signals) {
    const signal = raw.trim()
    if (signal === "") continue
    const { scope, needles } = signalNeedles(signal)
    if (needles.length === 0) continue
    const target = normalizeForMatch(scope === "all" ? stacks.all : buckets[scope] ?? "")
    const hit = needles.some((needle) => {
      const normalized = normalizeForMatch(needle)
      return normalized !== "" && target.includes(normalized)
    })
    if (hit) matched.push(`site_skill:${signal}`)
  }
  return matched
}

function buildHaystacks(input: AuthDetectionInput, derived: RawPageSnapshot | undefined): {
  stacks: Haystacks
  fields: AuthFieldLike[]
  buttons: AuthButtonLike[]
  url: string
  title: string
  pageText: string
  notices: string[]
} {
  const snapshot = input.snapshot as
    | (AuthSnapshotLike & { text?: string })
    | undefined
  const url = clean(input.url ?? snapshot?.url ?? derived?.url ?? "")
  const title = clean(input.title ?? snapshot?.title ?? derived?.title ?? "")

  const notices = [
    ...(input.notices ?? []),
    ...(snapshot?.notices ?? []),
    ...(derived?.notices ?? []),
  ]
    .map((item) => clean(item))
    .filter((item) => item !== "")

  const pageText = [input.text, snapshot?.text, derived?.text]
    .filter((part): part is string => typeof part === "string" && part.trim() !== "")
    .join("\n")

  const fields: AuthFieldLike[] = [
    ...(input.forms ?? []).flatMap((form) => form.fields ?? []),
    ...(snapshot?.forms ?? []).flatMap((form) => form.fields ?? []),
    ...(derived?.forms ?? []).flatMap((form) => form.fields ?? []),
  ]
  const buttons: AuthButtonLike[] = [
    ...(input.buttons ?? []),
    ...(snapshot?.buttons ?? []),
    ...(derived?.buttons ?? []),
  ]
  const formNames = [
    ...(input.forms ?? []),
    ...(snapshot?.forms ?? []),
    ...(derived?.forms ?? []),
  ].map((form) => clean(form.name))

  const fieldText = fields
    .map((field) => [clean(field.label), clean(field.name), clean(field.id), clean(field.autocomplete)].join(" "))
    .join(" ")
  const buttonText = buttons.map((button) => clean(button.label)).join(" ")
  const noticeText = notices.join(" ")
  const all = [url, title, pageText, noticeText, fieldText, buttonText, formNames.join(" ")].join("\n")

  return {
    stacks: {
      url,
      title,
      text: [pageText, noticeText].join("\n"),
      notices: noticeText,
      fields: fieldText,
      buttons: buttonText,
      all,
    },
    fields,
    buttons,
    url,
    title,
    pageText,
    notices,
  }
}

/**
 * 检测认证页与用户接管。
 *
 * 返回结构固定：命中认证页 → `{status:"auth_required", code:"auth_required", message:固定文案}`；
 * 否则命中用户接管 → `{status:"user_takeover", code:"user_takeover", message:固定文案}`；
 * 否则 `{status:"ok", code:null, kind:null, message:null}`。
 */
export function detectAuth(input: AuthDetectionInput = {}): AuthDetectionResult {
  const derived =
    input.html !== undefined ? parseFixtureHtml(input.html, { url: input.url, title: input.title }) : undefined
  const { stacks, fields, buttons, url, title, pageText } = buildHaystacks(input, derived)

  const matched: string[] = []
  const kinds: AuthSignalKind[] = []
  const addMatches = (kind: AuthSignalKind, tokens: string[]) => {
    if (tokens.length === 0) return
    kinds.push(kind)
    for (const token of tokens) {
      const value = `${kind}:${token}`
      if (!matched.includes(value)) matched.push(value)
    }
  }

  // 1) 具体强认证方式优先。
  addMatches("ukey", matchPatterns(stacks.all, UKEY_PATTERNS))
  addMatches("face", matchPatterns(stacks.all, FACE_PATTERNS))
  addMatches("voice", matchPatterns(stacks.all, VOICE_PATTERNS))
  addMatches("captcha", matchPatterns(stacks.all, CAPTCHA_PATTERNS))

  // 2) 登录页：URL / 标题 / 提示语 / 密码字段 / 登录按钮。
  const loginTokens: string[] = []
  if (url !== "" && LOGIN_URL_PATTERN.test(url)) loginTokens.push(url)
  if (hasLoginTitle(title)) loginTokens.push(title)
  loginTokens.push(
    ...matchPatterns(stripLoginStatusContext([pageText, stacks.notices].join("\n")), LOGIN_TEXT_PATTERNS),
  )
  const passwordField = fields.find(isPasswordLikeField)
  if (passwordField !== undefined) {
    loginTokens.push(clean(passwordField.label) || clean(passwordField.name) || "password")
  }
  if (loginTokens.length > 0 || hasLoginFormContext(fields)) {
    for (const button of buttons) {
      const label = clean(button.label)
      if (isLoginButtonLabel(label)) loginTokens.push(label)
    }
  }
  addMatches("login", loginTokens)

  // 3) site skill auth_signals（兜底命中，任何位置都暂停）。
  const skillTokens = matchSiteSkill(siteSkillSignals(input), stacks)
  if (skillTokens.length > 0) {
    for (const token of skillTokens) if (!matched.includes(token)) matched.push(token)
  }

  if (matched.length > 0) {
    const kind = kinds[0] ?? "site_skill"
    return {
      status: "auth_required",
      code: "auth_required",
      kind,
      message: AUTH_REQUIRED_MESSAGE,
      matched,
    }
  }

  // 4) 用户接管（认证页优先，避免登录过程中被误报为普通接管）。
  const takeover = detectUserTakeover(input.userActivity, {
    now: input.now,
    windowMs: input.takeoverWindowMs,
  })
  if (takeover) {
    return {
      status: "user_takeover",
      code: "user_takeover",
      kind: "user_takeover",
      message: USER_TAKEOVER_MESSAGE,
      matched: ["user_activity"],
    }
  }

  return { status: "ok", code: null, kind: null, message: null, matched: [] }
}

/** 与 `detectAuth` 同义（T017 工具执行面按 guard 语义调用）。 */
export const evaluatePageGuard = detectAuth
