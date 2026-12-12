import { GlobalRegistrator } from "../../app/node_modules/@happy-dom/global-registrator/lib/index.js"

// TODO(025): session-ui 还没声明 `@happy-dom/global-registrator`（app 包用的是 20.12.0）。
// 本任务不允许跑 `bun install`（会污染 bun.lock），所以先引用 app 包 node_modules 里的构建产物。
// 下次合规安装时：把它提为 session-ui 的 devDependency（版本对齐 20.12.0），改成裸导入，
// 并去掉对 app/node_modules 内部路径的依赖。ESM 目录导入在 Bun 下不稳，别改成目录导入。
export function setupGlobalDOM() {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
}

export function teardownGlobalDOM() {
  if (GlobalRegistrator.isRegistered) return GlobalRegistrator.unregister()
  return Promise.resolve()
}
