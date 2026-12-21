/**
 * 027 · 个人记忆身份解析（纯函数，可单测）。
 *
 * 身份只来自 `User.Service`（经调用方传入的 user）与实例目录 `InstanceRef.directory`；
 * **绝不**读 `session.metadata` / 模型参数当身份（C-SEC-1）。
 *
 * `projectId` 取实例目录最后一段，且必须满足：
 * ① 目录恰好在沙箱根下两层（`{root}/{userId}/{projectId}`），不越界、不更深；
 * ② 首段必须是当前用户自己的 userId（不借用别人的目录上下文）；
 * ③ 最后一段是安全路径段（不含分隔符/冒号/控制字符）。
 * 任一不满足 ⇒ 视为无项目（`projectId: null`），不阻断仅有 `global` 作用域的会话。
 */

import { isAbsolute, relative, resolve } from "node:path"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { isSafePathSegment } from "./paths"

export interface IdentityUser {
  readonly id: string
}

export interface IdentityInput {
  /** `User.Service` 的当前用户；`null` / `undefined` 表示无身份。 */
  readonly user?: IdentityUser | null
  /** `InstanceRef.directory` 的实例目录。 */
  readonly directory?: string | null
  /** 沙箱根；测试可显式注入。省略时读 `env` 的 `OPENHIVE_WORKSPACE_ROOT`。 */
  readonly root?: string
  readonly env?: Record<string, string | undefined>
}

export interface PersonalMemoryIdentity {
  readonly userId: string
  /** 当前项目 id；无法从实例目录安全解析时为 `null`。 */
  readonly projectId: string | null
}

/**
 * 从实例目录解析当前项目 id。纯函数：给定相同路径结果确定，不碰文件系统外的状态。
 * 目录不是「沙箱根下恰好两层 + 首段本人 + 末段安全」之一 ⇒ `null`。
 */
export function projectIdOfDirectory(directory: string, root: string, userId: string): string | null {
  if (!isSafePathSegment(userId)) return null
  const rel = relative(resolve(root), resolve(directory))
  if (!rel || isAbsolute(rel)) return null
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (segments[0] === "..") return null
  if (segments.length !== 2) return null
  const owner = segments[0]
  const projectId = segments[1]
  if (!owner || !projectId) return null
  if (owner !== userId) return null
  if (!isSafePathSegment(owner) || !isSafePathSegment(projectId)) return null
  return projectId
}

export interface OwnerIdentity {
  readonly userId: string
  readonly projectId: string | null
}

/**
 * 从实例目录解析「该目录属于哪个用户 / 项目」（仅目录路径推导，不读元数据）。
 * 只认 `{root}/{userId}`（userId 目录）或 `{root}/{userId}/{projectId}`（项目目录）两种形态；
 * 越界、更深或路径段不安全 ⇒ `null`。供无 User 服务的后台 Idle 检查点使用。
 */
export function resolveOwnerFromDirectory(
  directory: string | null | undefined,
  root: string,
): OwnerIdentity | null {
  if (typeof directory !== "string" || directory.length === 0) return null
  const rel = relative(resolve(root), resolve(directory))
  if (!rel || isAbsolute(rel)) return null
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (segments[0] === "..") return null
  if (segments.length > 2) return null
  const owner = segments[0]
  if (!owner || !isSafePathSegment(owner)) return null
  if (segments.length === 1) return { userId: owner, projectId: null }
  const projectId = segments[1]
  if (!projectId || !isSafePathSegment(projectId)) return null
  return { userId: owner, projectId }
}

/**
 * 解析个人记忆身份：无 User / 非法 userId ⇒ `null`（不编造用户）；
 * 有用户但目录无法安全解析出项目 ⇒ `{ userId, projectId: null }`。
 */
export function resolveIdentity(input: IdentityInput): PersonalMemoryIdentity | null {
  const user = input.user
  if (!user || typeof user.id !== "string" || !isSafePathSegment(user.id)) return null
  const root = input.root ?? workspaceRoot(input.env ?? process.env)
  const projectId =
    input.directory && input.directory.length > 0
      ? projectIdOfDirectory(input.directory, root, user.id)
      : null
  return { userId: user.id, projectId }
}
