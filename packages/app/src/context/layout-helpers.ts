import type { Accessor } from "solid-js"

export function ensureSessionKey(key: string, touch: (key: string) => void, seed: (key: string) => void) {
  touch(key)
  seed(key)
  return key
}

export function createSessionKeyReader(sessionKey: string | Accessor<string>, ensure: (key: string) => void) {
  const key = typeof sessionKey === "function" ? sessionKey : () => sessionKey
  return () => {
    const value = key()
    ensure(value)
    return value
  }
}

export function pruneSessionKeys(input: {
  keep?: string
  max: number
  used: Map<string, number>
  view: string[]
  tabs: string[]
}) {
  if (!input.keep) return []

  const keys = new Set<string>([...input.view, ...input.tabs])
  if (keys.size <= input.max) return []

  const score = (key: string) => {
    if (key === input.keep) return Number.MAX_SAFE_INTEGER
    return input.used.get(key) ?? 0
  }

  return Array.from(keys)
    .sort((a, b) => score(b) - score(a))
    .slice(input.max)
}

/**
 * 【保留的定制 · 同步上游时不要丢】2026-12-23：旧布局的「启动时预加载所有已打开项目会话」
 * 只服务旧侧栏；新布局按当前项目按需加载。新布局下不要预加载，否则每个项目都会触发一次
 * 内核实例引导 + 项目复制刷新（10 个项目约 14 秒）拖慢打开与切换项目。
 */
export function shouldPreloadProjectSessions(newLayoutDesigns: boolean): boolean {
  return !newLayoutDesigns
}
