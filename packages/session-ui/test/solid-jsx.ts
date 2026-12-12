import { plugin } from "bun"
import { mock } from "bun:test"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * 本包组件测试的 Bun 预载（025 T007 新增）。
 *
 * 两件事：
 *
 * 1. **把 Solid 解析到浏览器（DOM）构建**。本包的历史测试都是纯 `.ts`，跑的是 node 条件
 *    ⇒ `solid-js/web` 拿到的是 server 构建（`render` / `insert` / `spread` 全是 `notSup`）。
 *    组件测试要真渲染，必须换成 DOM 构建。
 *
 *    ⚠️ **不能用 `plugin().onResolve`**（实测：运行时对 node_modules 里的裸入口不回调，
 *    探针一次都没打印）⇒ 用 `mock.module` 把三个裸入口替换成同包里的 `dist/*.js`。
 *    顺序有讲究：先装 `solid-js` 的浏览器版，再装 store / web——后两者自己 `import "solid-js"`，
 *    必须让它们拿到**同一份**浏览器 core，否则是两个响应式系统。
 *    包根由 `Bun.resolveSync("solid-js/package.json")` 反查，不写死路径。
 *    ⚠️ 也不改 CLI 的 `--conditions`：本包测试命令由 feature 的 brief 冻结，不能靠命令行补。
 *
 * 2. **把 `.tsx` 编成 Solid 的 DOM 输出**（`babel-preset-solid` 的 `generate: "dom"`）。
 *    包 tsconfig 是 `"jsx": "preserve"` ⇒ Bun 会退化成 `React.createElement`。
 *    配方与 `packages/app/solid-jsx.ts` 同源——那边已验证过能渲染带 Kobalte 组件的树。
 *
 *    ⚠️ **不要退回到 `solid-js/h` 的 hyperscript**（试过）：`h` 会把 Kobalte 的
 *    `MenuV2 = Object.assign(Root, { Trigger, … })` 这层组件 / 子组件结构在
 *    Provider 建立上下文之前求值，`PromptInputV2` 的添加菜单直接抛
 *    `[kobalte]: useMenuRootContext must be used within a MenuRoot component`。
 *    DOM 编译器产出的 `template` / `insert` 保持惰性子节点，才与 Vite 下的语义一致。
 *
 *    Babel 从**本仓的 app 包**解析：session-ui 自己不声明这几个依赖（它们只在 app 的
 *    devDependencies 里）。用 `createRequire` 锚到 app 的 package.json，不写死 node_modules 路径。
 *
 * 只拦**非 node_modules** 的 `.tsx`：工作区源码（`packages/ui` / 本包）要编，第三方
 * 源码若也被编一遍会与它们自己的构建假设打架。
 */
const app目录 = join(import.meta.dir, "../../app")
const appRequire = createRequire(join(app目录, "package.json"))
const { transformAsync } = appRequire("@babel/core")
const solid = appRequire("babel-preset-solid")
const ts = appRequire("@babel/preset-typescript")

const solid根 = dirname(Bun.resolveSync("solid-js/package.json", import.meta.dir))

const 载入 = (相对: string) => import(pathToFileURL(join(solid根, 相对)).href)

const core = await 载入("dist/solid.js")
await mock.module("solid-js", () => core)
const store = await 载入("store/dist/store.js")
await mock.module("solid-js/store", () => store)
const web = await 载入("web/dist/web.js")
await mock.module("solid-js/web", () => web)

plugin({
  name: "session-ui-solid-jsx",
  setup(build) {
    build.onLoad({ filter: /^(?!.*[/\\]node_modules[/\\]).*\.[cm]?[jt]sx(?:[?#].*)?$/ }, async (args) => {
      const code = await Bun.file(args.path).text()
      const transformed = await transformAsync(code, {
        filename: args.path,
        configFile: false,
        babelrc: false,
        // Babel 按「倒序」执行 presets：`ts` 先剥类型，`solid` 再编 JSX。
        presets: [[solid, { generate: "dom" }], [ts]],
      })
      return { contents: transformed?.code ?? code, loader: "js" }
    })

    // Vite 的 `?worker&url` 后缀：被测组件的 import 链里可能带（与 app 预载同因同解）。
    build.onResolve({ filter: /\?worker(&url)?$/ }, (args) => ({ path: args.path, namespace: "worker-url-stub" }))
    build.onLoad({ filter: /.*/, namespace: "worker-url-stub" }, () => ({ contents: 'export default ""', loader: "js" }))

    // Vite 的资源导入：`.svg` 默认导出路径串。Bun 对它的 loader 判定不稳定且会进转译缓存
    // （详见 `packages/app/solid-jsx.ts` 里的现场记录）⇒ 显式桩成 `args.path`。
    build.onLoad({ filter: /\.svg$/ }, (args) => ({
      contents: `export default ${JSON.stringify(args.path)}`,
      loader: "js",
    }))
  },
})
