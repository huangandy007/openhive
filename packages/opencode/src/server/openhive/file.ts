export * as OpenhiveFile from "./file"

/**
 * 005 T020 ＋ T018 · 文件树的**复制 / 移动 / 上传 / 下载**（T020）与**新建 / 重命名 / 删除**
 * （T018）共**十个**出口（FR-005）。
 *
 * ⚠️ 两笔不在同一次落的：T020 落了前四个，T018（2026-10-10）补的后三个。后三个**逐字沿用**
 * 前四个的判据原语（`gate` / `inside` / `realInside` / `attempt` / `exists` / `Made` /
 * `badRequest`），一处新判据都没有——除下面那条**名字**判据。它由后三个引进（它们要接收
 * 「新名字」），随后**回填**到前四个里的两个入口：`handleTransfer` / `handleUpload` 当时
 * 各自拿 `basename(...)` 取名，而那两处的 `basename` 救不了场（`basename("a:b")` 在 win32 上
 * 回 `"b"`——把名字换掉这件事**自己**）⇒ 同一条洞的两个入口，2026-10-10 一并堵上。
 *
 * ## 它填的是哪四个洞
 *
 * 侦察结论（T020 开工前，带行号）：① 上游 `handlers/file.ts` 只有六个 **GET**
 * （findText / findFile / findSymbol / list / content / status），**没有任何写入面**；
 * ② 全仓唯一回原始字节的是 `packages/server/src/handlers/fs.ts` 的 `fs.read`，而它**没有**
 * `Content-Disposition`（拖出浏览器到桌面靠的正是这个头）；③ `FileMutation.Service`
 * （`packages/core/src/file-mutation.ts`）只有 create / write / writeTextPreservingBom /
 * writeIfUnchanged / remove——**没有 copy / move**；④ 全仓**零**条接收文件字节流的上传端点。
 *
 * ⇒ 四项都是**从零加**，落成 fork 自有路由（用户裁定②：上游一字不动）。
 *
 * ## 挂载与接线
 *
 * `PREFIX` ＋ `PATH` ＋ `HttpRouter.use` ＋ 在 `server.ts` 的 `Layer.mergeAll` 里加一项
 * （带 `【保留的定制 · 同步上游时不要丢】`），与 `OpenhiveProject` 同形。**不改上游任何文件**。
 *
 * ## 基准目录：读**中间件改写后的 `?directory=`**，不自己拼
 *
 * 工作目录的唯一权威是 T017 的 `project-location.ts`：它把 `?directory=` / `location[directory]` /
 * `x-opencode-directory` 三处改写成 `join(沙箱根, projectId)`，**并把自己那个头摘掉**
 * （`rewriteRequest` 最后一步）。⇒ 本模块在 handler 里**读不到那个头**，也不该去读——
 * **读落地结果比读声明可靠**：`?directory=` 就是这次请求真正会落在哪儿。
 *
 * 同理**不重算** `join(root, userId)` 再去比：那等于把中间件那句 `join` 抄第二份
 * （`LEARNINGS #002-06`）。本模块问的是另一个问题——「**这次请求在不在一个项目里**」。
 *
 * ## 十个出口一律要求项目头在场（`tasks.md` T020 的「⚠️ 权限锚（**不新造判定**）」那条，安全判据）
 *
 * 头缺失时中间件**原样放行**，工作目录退回**沙箱根** `join(root, userId)`——而沙箱根是
 * **所有项目的父目录**（每个项目是它下面的一层）。于是 `prj_other/密件.txt` 这条相对路径
 * 当场可达：复制能把兄弟项目的文件抄出来、移动能把它搬走、上传能往兄弟项目里**塞一个新文件**
 * （这条才是判据的形状——「同名覆盖」那半句是错的：同名时**预检自己**就会拒，见下）。
 * ⇒ 判据：`?directory=` **恰好**是沙箱根**下面两层**（`{根}/{某用户}/{projectId}`，两段都合法）。
 * ⚠️ 2026-11-15（A14-10）之前是「本人沙箱下面一层」——共享项目的成员在**属主**的沙箱里干活，
 * 第一段是**属主**、不是本人，那条判据会把成员的每一次文件动作打成 400。第一段是谁由
 * `middleware/project-location.ts` 按名册定（成员关系 → 属主），本模块不重复判。
 *
 * ⚠️ 这条判据**不是**「再判一遍中间件判过的东西」：中间件拦的是「这个项目在不在、冻没冻」，
 * 本模块判的是「这次请求到底在不在项目里」。中间件**刻意**允许无头请求直通（那是大多数
 * 请求的正常路径），所以「不带头」在它那里**不是错误**、在十个出口这里**是**。
 *
 * ⚠️ 沙箱根那一层**不是「外面」**——同一用户的项目都并排住在那里。测试里那条「不带头 ⇒
 * 够得着兄弟项目」的用例（`openhive-file-ops.test.ts`）用的正是这个形状。
 *
 * ## 七项**文件动作**共同的规矩（都是「宁可拒，不许静默出事」）
 *
 * - **只动普通文件 / 只动普通目录**：源过 `lstat()`（`isFile()` / `isDirectory()` 各按用途）。
 *   符号链接两边都不算——`copyFile` **跟随**符号链接，源是一个指向沙箱外的链接时，越界发生在
 *   内核里，本模块的路径判据看不见；`lstat` 下链接又**两者皆为 false**（实测），故它天然落在
 *   两条支路之外，不必另写一条链接判据。拒掉这一支，比事后审计便宜。
 * - **目标存在就拒**（不用「覆盖」）：`fs.copyFile` **默认覆盖**，win32 的 `rename` 走
 *   `MOVEFILE_REPLACE_EXISTING`、**也默认覆盖**。两位都是「不报错地把用户的文件吃掉」。
 *   复制再加一道 `COPYFILE_EXCL`（预检与真写之间的竞态由它兜底）；**移动这一层没有对应的
 *   兜底**——见「已知不覆盖」第一条。
 * - **上传的文件名只取末段**：multipart 的 `filename` 是**客户端说了算**的字符串（浏览器给的是
 *   裸名，请求可以手造），`join(dir, name)` 直接就是一条 `../../` 越界通道。
 * - **越界一律 400，不 500**：路径越界 / 目标已存在 / 源不是普通文件，都是客户端的事。
 *   真故障（磁盘满之类）**不吞**——走 `Effect.die`，500 才看得见。
 * - **客户端给的「名字」必须真的是这个名字**（`usableName` / `noColon`）。
 *   `inside()` 与 `isSafePathSegment` 都**不**管这件事，而不管的后果是**静默改名**——
 *   见下面那一节。
 *
 * ## 名字判据 `usableName` / `noColon`：为什么 `inside()` 不够（2026-10-10 实测）
 *
 * win32 上 `:` 在路径里是**备用数据流（ADS）** 的分隔符，也是**盘符**标记。实测（探针，`LEARNINGS #003-04`）：
 *
 * - `writeFile(join(P, "sub", "a:b"), "偷渡内容", { flag: "wx" })` **成功**，
 *   而 `readdir(join(P, "sub"))` 只有 `["a"]` ⇒ 用户输入「a:b」，盘上多出一个叫 **`a`**
 *   的文件、内容藏在读不到的流里。**不报错、不越界**，只是名字被换掉了。
 * - `isSafePathSegment("a:b")` 为 **true**——它判的是「这一段会不会把路径 `join` 出去」，
 *   与「落下去还是不是这个名字」是**两个问题**（所以没并进那条判据：它还有 6 处
 *   userId / projectId 在用，那里不存在「名字」这回事）。
 * - `basename("\\…\\sub\\a:b")` 回 `"a:b"`（win32 的 `basename` 不切冒号）⇒ 事后摘不出来。
 * - ⚠️ **`basename("a:b")` 回 `"b"`**——同一个 `basename`，同一个字符，**另一台机制**：它把
 *   `a:` 当成**盘符**吃掉。⇒ 判据**必须吃原文**（`part.name`、`payload.value.path`），
 *   拿 `basename(...)` 的结果去过判据是**拿被换掉的名字去守这件事本身**，永远绿。
 * - ⚠️ **`inside()` 只在一种情形下拦得住它**：`inside(P, "a:b")`（整个输入就是名字）——
 *   `resolve` 把 `a:b` 当成**盘符**解成 `a:\b`，`relative` 于是回一个绝对路径 ⇒ 判越界。
 *   但 `inside(P, "sub/a:b")` 回 `P\sub\a:b`（首段不是盘符）⇒ **放行**。
 *   ⇒ 名字拼进 `dir` 之后，`inside()` 就管不着它了。**这才是要另写一条判据的原因。**
 *
 * 两处前四个出口上的**发作形状**也各不相同（2026-10-10 实测，逐条用例在
 * `openhive-file-ops.test.ts` 的「写盘用的名字含 `:`」那一组）：
 *
 * | 入口 | 少了判据时的实得 |
 * |---|---|
 * | `handleTransfer` 复制 | `copyFile` 抛 **`EINVAL`**（不在 `CLIENT_FAILURES` 里）⇒ **500**，**且**目标侧宿主 `a` 已经落下 |
 * | `handleTransfer` 移动 | `rename` 抛 **`EINVAL`** ⇒ **500**；盘上**什么都没多** |
 * | `handleUpload` | 名字在写盘**之前**就被换成 `b` ⇒ `writeFile` **成功**、回 **200**，盘上多个 `b` |
 *
 * ⚠️ 三个都**不是** 400 ⇒ 少了判据，「用户输了个怪名字」会以**服务端错误**或**静默改名**收场。
 *
 * 判据本体只挡**静默**的那一个字符（`:`）。其余 win32 非法字符（`"` `*` `?` `<` `>` `|`）
 * **不在这里挡**：实测它们当场报 `ENOENT`（**不是** `EINVAL`）⇒ 已经由下面那套「`ENOENT` ⇒ 400」
 * 的映射落成响亮失败，只是措辞另给一句（`NAME_UNMAKABLE`）。
 *
 * ⚠️ 这是 **win32 的安全边界**；POSIX 上 `a:b` 是合法文件名。**刻意不写平台分支**去「统一」它：
 * 判据要挡的是「落下去不是这个名字」，而 `:` 在**哪一种**平台上都不会是「用户想要的那个名字」
 * 的正当写法（真写了，文件拿回 Windows 客户端也用不了）。平台差异是实测出来的，不是设计出来的。
 *
 * ## 路径判据的写法（`inside`）
 *
 * 判据是「**解析之后再看相对位置**」（`resolve` 之后 `relative` 不含 `..`、也不是绝对路径），
 * 不是「字符串里有没有 `..`」——后者漏 `..\..`、`a/../..`、盘符、UNC 这些写法。
 *
 * ## 已知不覆盖
 *
 * - **移动的「目标已存在」判据在竞态下有缝**（2026-10-07 审查 R2，`LEARNINGS #002-02`：缺口写成缺口）：
 *   `move` 只有 `exists(target)` 预检 ＋ 裸 `rename`，而 Node 的 `fs` **没有**「目标存在就失败」的
 *   改名原语（`rename` 是 POSIX 语义、**静默替换**；win32 侧还叠了 `MOVEFILE_REPLACE_EXISTING`）。
 *   复制那侧有 `COPYFILE_EXCL` 兜住预检与真写之间那一瞬间，**移动这侧兜不住**——两个请求同时把
 *   不同的源移向同一个新名字时，后到的那个会把先到的**吃掉**，不报错。补它要么上比较并交换式的
 *   命名（改产品语义），要么对这四项串行化（改并发模型）——两条都超出本 task 的范围，故登记为缺口。
 * - **上传没有体积上限、四个动作都没有超时**（同一次审查）：`formData()` 把整个 body 收进内存，
 *   一个大文件就够把一个用户进程的常驻内存顶上去。⚠️ **上限是个产品数字**（话单 / 资金文件本来就
 *   大，本 feature 的存在理由之一就是它们），随便拍一个数反而会挡住正当用法 ⇒ 留待人裁定，不在这里
 *   自造一个常量（`LEARNINGS #002-02`）。
 * - **`Content-Disposition` 的引号 / 换行清洗在本机测不出**：win32 **不允许**文件名里出现
 *   `"`、`\`、CR、LF ⇒ 造不出那样一个文件（`LEARNINGS #002-02`：没覆盖的写成缺口，不是覆盖）。
 *   清洗仍在（头值里的裸 CR/LF 会破坏头，甚至让响应头被拆开），但它的正确性只有读代码一条路。
 * - **`inside` 对 UNC / 盘符写的判据没有独立用例**：win32 上 `relative` 遇到不同盘符会回一个
 *   绝对路径，`isAbsolute` 那一支因此是**活的**，但本套夹具造不出「另一个盘符」。
 * - **八项都要求项目头在场**（同 T020）：判据是「`?directory=` 恰好是沙箱根下面一层」，
 *   与中间件判的「项目在不在 / 冻没冻」不是同一件事——理由见上面「基准目录」那一节。
 * - **复制 / 上传 / 下载三项不做目录递归**（范围裁定：单文件——复制目录要递归、还得回答
 *   「深树里有一层是链接怎么办」，是另一轮的事）。UI 侧对应地**只把「复制」画在文件行上**。
 *   ⚠️ **移动不在此列**（2026-10-11 起源可以是目录）：它**不需要**递归——`rename` 对目录
 *   就是整棵搬走（平台语义），多出来的是两道守卫（`ROOT_UNMOVABLE` / `INTO_ITSELF`），
 *   不是一趟遍历。**删除也递归**（用户 2026-10-10 裁定「支持删文件夹」）。
 * - **重命名的「目标已存在」在竞态下有缝**：同 `move`，Node 没有「目标在就失败」的改名原语。
 */

import { ownersOf } from "@opencode-ai/auth/project-member"
import { projectDirectory } from "@opencode-ai/auth/workspace"
import { User } from "@opencode-ai/core/user"
import { Hash } from "@opencode-ai/core/util/hash"
import { Cause, Config as EffectConfig, Effect, Option, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { access, copyFile, constants, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
  type WorkerConfiguration,
  type ZipWriterConstructorOptions,
} from "@zip.js/zip.js"
import ignore from "ignore"
import { AnchorWorkspace } from "../routes/instance/httpapi/middleware/anchor-workspace"
import { enqueueMaterial } from "./case-ingest"
import { 自动入队开 } from "./case-ingest-settings"
import { 材料目录名, 解析方式 } from "./case-parseable"
import { 迁移材料路径, type MaterialKind, type Queryable } from "./case-store"
import { 列白名单, 自动启用可信技能 } from "./case-trusted-skill"
import { 模板字节 } from "./file-templates"
import { OpenhivePg } from "./pg"
import { 完整启用 } from "./project-assets"

/** 与 `OpenhiveProject.PREFIX` 同款：fork 自己的前缀。 */
export const PREFIX = "/openhive/file"

/** 十个出口的路径。写成表，调用方（与测试）按名字引用，不各自抄字符串。 */
export const PATH = {
  copy: `${PREFIX}/copy`,
  move: `${PREFIX}/move`,
  upload: `${PREFIX}/upload`,
  download: `${PREFIX}/download`,
  /**
   * 2026-10-12（第八个出口）：**只回大小，不读内容**。
   *
   * 为什么必须是新出口，而不是拿上游现成的用：上游文件组（`findText / findFile /
   * findSymbol / list / content / status`）**没有一个回大小**，而最接近的 `content`
   * 与我们的 `download` 都会 `readFile` —— 那正是闸门要在**读之前**躲开的那一下。
   */
  stat: `${PREFIX}/stat`,
  /**
   * 2026-10-12（第九个出口）：把中栏改过的正文**存回盘上**（`handleWrite`）。
   *
   * ⚠️ 它与另外八个**不同族**：那八个动的是**条目**（新建 / 搬走 / 删掉 / 读字节），
   * 它动的是**一个已有文件的正文**。放同一个模块是因为守卫链逐条同序（见 `handleWrite`）。
   */
  write: `${PREFIX}/write`,
  /** T018 的三项。`create` 的 `kind` 分文件 / 目录（用户 2026-10-10 裁定「新建文件夹」也要）。 */
  create: `${PREFIX}/create`,
  rename: `${PREFIX}/rename`,
  remove: `${PREFIX}/remove`,
  /** 2026-10-20（第十个出口）：把选中的文件夹 / 多选条目打成**一个** zip（设计 §5）。 */
  archive: `${PREFIX}/archive`,
} as const

const BAD_REQUEST = 400
const UNAUTHORIZED = 401

function unauthorized() {
  return HttpServerResponse.empty({ status: UNAUTHORIZED })
}

function badRequest(message: string, code?: string) {
  return HttpServerResponse.jsonUnsafe(
    code === undefined ? { error: message } : { error: message, code },
    { status: BAD_REQUEST },
  )
}

/**
 * 没有项目头（或头指向的项目查不到）时那句话。
 *
 * 措辞里带上头名：这是**客户端契约**（同 `PROJECT_HEADER` 的取向——说清是哪一样东西缺了，
 * 比「参数错误」有用）。
 */
const NO_PROJECT = "这次文件操作没有指明项目（缺少 x-openhive-project 头）"

/** 复制 / 移动的请求体。两项都是**相对项目根**的路径；`dir` 是目标**目录**（不是目标全路径）。 */
const TransferBody = Schema.Struct({
  path: Schema.String,
  dir: Schema.String,
})

/**
 * 新建的请求体：`kind` 定文件还是目录，`dir` 是落在哪个**目录**里，`name` 是**单段名**。
 *
 * ⚠️ **`Schema.Literals(数组)`**，不是 `Literal`：Effect 4 的 `Literal(x)` 只收**一个**值，
 * 多写的那些**被静默丢掉**——写成 `Literal("file", "directory")` 时 `kind: "directory"` 解不出来
 * ⇒ 整个请求 400（实测：那一组 22 条里**只红「建目录」一条**，因为文件那半边恰好是第一个值）。
 * 复数那条收的是**数组**（`Schema.Literals(["a","b"])`，同 `project.ts` 的 `PROJECT_TYPES`）。
 * ⚠️ 本次是**踩了已知的一条**：`project.ts:230` 那处注记写的正是这个坑，而我先按「多值 = 变参」
 * 写了一遍（`LEARNINGS #006-01`：前提可以错一半，只有用例会告诉你）。
 */
const CreateBody = Schema.Struct({
  kind: Schema.Literals(["file", "directory"]),
  dir: Schema.String,
  name: Schema.String,
})

/** 重命名的请求体：`path` 是**源**（相对项目根），`name` 是**新的单段名**（不搬家）。 */
const RenameBody = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
})

/** 删除的请求体：`path` 是**相对项目根**的目标（可以是嵌套路径，删目录是递归的）。 */
const RemoveBody = Schema.Struct({
  path: Schema.String,
})

/**
 * 存盘的请求体：要写哪个文件、写什么、以及**打开时那份原文**。
 *
 * `base` 是这一条的**并发保护**，不是冗余字段：编辑发生在一个 `<textarea>` 里，而文件可能
 * 在这段时间被别人（或别的会话）改过。客户端把「它打开时读到的那份」一并送上，服务端比对
 * 盘上**现在**这份——不同就拒（见 `handleWrite`）。
 */
const WriteBody = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  base: Schema.String,
})

/** 打包的请求体：`paths` 是相对项目根的选中集（去重与展开都在服务端做），`name` 由前端算好。 */
const ArchiveBody = Schema.Struct({
  paths: Schema.Array(Schema.String),
  name: Schema.String,
})

interface ArchiveLimits {
  maxFiles: number
  maxBytes: number
}

const ARCHIVE_EMPTY = "打包需要至少一个路径"
const ARCHIVE_ROOT = "不能打包项目根"
const ARCHIVE_FALLBACK = "打包.zip"
/**
 * Windows 解压不出的字符。**不带 `g`**：带 `g` 的 `RegExp.test` 会带 `lastIndex` 状态。
 *
 * `\` 也在内：POSIX 上文件名可以带它，而 Windows 解压器把它当分隔符——
 * `..\..\evil.txt` 会在解压目录之外落盘（zip-slip）。
 */
const WINDOWS_ILLEGAL = /[<>:"|?*\\\u0000-\u001f]/

const 超文件数 = (actual: number, limit: number) =>
  `这次要打 ${actual} 个文件，超过上限 ${limit}（OPENHIVE_ARCHIVE_MAX_FILES）`
const 超字节数 = (actual: number, limit: number) =>
  `这次要打 ${actual} 字节，超过上限 ${limit}（OPENHIVE_ARCHIVE_MAX_BYTES）`
const 不是普通条目 = (path: string) => `「${path}」不是普通文件或文件夹（链接、设备文件不进包）`
const 读不出来 = (path: string) => `「${path}」读不出来`
const 名字解不出 = (path: string) => `「${path}」的名字在 Windows 上解压不出来（含 : * ? " < > | \\ 等字符）`

/**
 * 整条相对路径里任何一段命中 Windows 非法字符 ⇒ 解压不出来。
 *
 * 判**整条**而不是末段：顶层直接选中的文件可能带几层没被单独遍历过的父目录名。
 */
export const 解不开 = (path: string) =>
  // 绝对条目单独挡：名字以 `\` 开头时归一后会是 `/evil.txt`（absolute zip-slip）。
  // `..` 段同理——`..\..\evil.txt` 归一后只剩 `../../evil.txt` 这个形状。
  path.startsWith("/") || path.split("/").some((段) => 段 === ".." || WINDOWS_ILLEGAL.test(段))

/**
 * `useCompressionStream` 在 zip.js 2.7.62 的声明里挂在 `WorkerConfiguration` 上，而
 * `ZipWriterConstructorOptions` 没有继承它（运行期读的就是这个键，见 `zip-writer.js`）。
 * 用**那个类型**接一次，避免一个与运行期无关的 `as`。
 */
const ZIP_OPTIONS: ZipWriterConstructorOptions & WorkerConfiguration = { useCompressionStream: true }

/**
 * 解请求体：畸形 JSON 与形状不对**归成同一件事**（都是 400 ＋ 一句话）。
 *
 * 与 `member.ts` 的 `bodyOf` / `archive.ts` **逐字同款**——从 `handleTransfer` 里提出来的，
 * 写第二、三、四处时才有理由提炼（`LEARNINGS #002-06`：同一个判断不许多处各写一份）。
 */
const bodyOf = <A>(request: HttpServerRequest.HttpServerRequest, schema: Schema.Codec<A>) =>
  Effect.map(
    request.json.pipe(
      Effect.match({ onFailure: () => undefined as unknown, onSuccess: (value) => value as unknown }),
    ),
    (raw) => Schema.decodeUnknownOption(schema)(raw),
  )

/**
 * 名字里**不许有 `:`**——win32 上它既是**盘符**标记，也是备用数据流（ADS）分隔符。
 *
 * 从 `usableName` 里**单独拎出来**，是因为两个入口判的**不是同一种东西**：
 * `usableName` 判「客户端给的一段名字」（`create` / `rename` / `remove`，必须是不含分隔符的单段，
 * 所以那一半的 `isSafePathSegment` 要留着）；`handleTransfer` / `handleUpload` 判的是
 * 「客户端**原样送来**的那串」（一条路径 `sub/a:b` 是合法的，套不上 `isSafePathSegment`）。
 * 而 `:` 这一条对两者都成立——`#006-25`：镜像边界语义，不能只镜像主路径。
 *
 * ⚠️ 两处都必须判**原文**，不许判 `basename(...)`：win32 上 `basename("a:b")` 回 **`"b"`**
 * （把 `a:` 当盘符吃掉），是一条**看着安全**的值——拿它去守正是这个洞本身（实测见文件头）。
 */
const noColon = (name: string) => !name.includes(":")

/**
 * 客户端给的名字**落下去还是不是这个名字**（判据本体与实测依据见文件头「名字判据」那一节）。
 *
 * 与 `User.isSafePathSegment` **不是**同一条：那条判「这段会不会把路径 `join` 出去」，这条判
 * 「写下去之后还是不是它」——所以是 `&&` 而不是并进去。`isSafePathSegment` 那一半照样要，
 * 空串 / `.` / `..` / 含分隔符由它拦（`:` 那一半见 `noColon`）。
 */
const usableName = (name: string) => User.isSafePathSegment(name) && noColon(name)

/** 路径的**末段**（`/` 分隔——客户端给的相对路径一律用 `/`，同文件树 `paths`）。 */
const lastName = (path: string) => {
  const cut = path.lastIndexOf("/")
  return cut === -1 ? path : path.slice(cut + 1)
}

/**
 * 名字在文件系统层**建不出来**（win32 非法字符，实测报 `ENOENT`）。
 *
 * 单独一句措辞：同是 `ENOENT`，在「新建」这一支**几乎只可能**是名字里有非法字符——因为
 * 落点目录在上面已经 `stat` 过、确认是个目录了。
 */
const NAME_UNMAKABLE = "这个名字在系统里建不出来（含非法字符）"

/** 名字里含 `:`——win32 会把它当分隔符 / 盘符，**静默**落成另一个名字（两种机制见文件头）。 */
const NAME_ALIASED = "文件名里不能含 `:`（win32 会把它当作盘符或数据流分隔符，落成另一个名字）"

/** 不许删项目根。`inside()` 刻意放行 `rest === ""`，那一条对删除是灾难——见 `handleRemove`。 */
const ROOT_UNDELETABLE = "项目根不能删"

/**
 * 不许移动 / 复制项目根。与 `ROOT_UNDELETABLE` 同一个位置、同一条理（`inside()` 放行
 * `rest === ""`）。
 *
 * ⚠️ **它挡的不是安全，是措辞**（2026-10-11 变异实测）：撤掉这一句，`path: ""` **照样 400**
 * ——项目根**包含**任何合法的目标目录，于是被下面那条 `INTO_ITSELF` 接住，回一句
 * 「不能把一个目录搬到它自己或它自己的子目录里」。那句话不算错，但对着「用户什么都没做、
 * 只是把根当成一项来搬」说它很费解；`dir` 非法或不存在时更是各自回另一句无关的话。
 * ⇒ 这里提早给一句**说得准的**，不让它落到下游去猜。
 */
const ROOT_UNMOVABLE = "项目根不能移动"

/** 目录不许搬进它自己（或自己的子目录）里——`rename` 对它是 `EINVAL`，会落成 500。 */
const INTO_ITSELF = "不能把一个目录搬到它自己或它自己的子目录里"

/** 写出口的成功回参：新条目**相对项目根**的路径；写正文时再带上新的底本。 */
const Made = (path: string, base?: string) =>
  HttpServerResponse.jsonUnsafe(base === undefined ? { path } : { path, base })

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const config = yield* AnchorWorkspace.Config
    const pg = yield* OpenhivePg.Service
    // 构造期取、请求期用（同 `project.ts`：请求 fiber 的 context 里没有 app 层服务）。
    const root = config.root
    // 打包下载的两道容量闸（设计 §6.1）。必须与其它配置**同一时点**取——请求期取不到
    // app 层配置（`archive.ts` 记过的实测约束）。
    const 打包上限: ArchiveLimits = {
      maxFiles: yield* EffectConfig.number("OPENHIVE_ARCHIVE_MAX_FILES").pipe(EffectConfig.withDefault(5000)),
      maxBytes: yield* EffectConfig.number("OPENHIVE_ARCHIVE_MAX_BYTES").pipe(
        EffectConfig.withDefault(512 * 1024 * 1024),
      ),
    }

    yield* router.add("POST", PATH.copy, (request) => handleTransfer(request, root, pg, "copy"))
    yield* router.add("POST", PATH.move, (request) => handleTransfer(request, root, pg, "move"))
    yield* router.add("POST", PATH.upload, (request) => handleUpload(request, root, pg))
    yield* router.add("GET", PATH.download, (request) => handleDownload(request, root))
    // 2026-10-12：读**前**问一句大小（前端闸门，表格 5 MB / 其余 10 MB）。
    yield* router.add("GET", PATH.stat, (request) => handleStat(request, root))
    // T018 的三项。落在**同一个模块**里 ⇒ `server.ts` 一行不动（先例是 `archive.ts`）。
    yield* router.add("POST", PATH.create, (request) => handleCreate(request, root))
    yield* router.add("POST", PATH.rename, (request) => handleRename(request, root, pg))
    yield* router.add("POST", PATH.remove, (request) => handleRemove(request, root))
    // 2026-10-12（第九个出口）：把中栏改过的正文存回盘上（同属 T018 那一族，见 `handleWrite`）。
    yield* router.add("POST", PATH.write, (request) => handleWrite(request, root))
    // 2026-10-20（第十个出口）：打包下载。整包失败、零字节（设计 §4.4）。
    yield* router.add("POST", PATH.archive, (request) => handleArchive(request, root, 打包上限))
  }),
)

/**
 * 这次请求落在**哪个项目目录**；不在任何一个项目里给 `undefined`（= 调用方回 400）。
 *
 * 判据：`?directory=` 相对**本人沙箱根**恰好一层、且那一段是合法路径段。
 *
 * ⚠️ 这里**不复述**中间件的判定（它判的是「项目在不在 / 冻没冻」），而是**从落地结果反推**：
 * 中间件在场时 `?directory=` 只能是 `join(沙箱根, projectId)` 这一个形状，不在场时是沙箱根本身
 * ——「几层」就把两者分开了，不需要读那个已经被摘掉的头。
 *
 * ⚠️ **恰好一层**（不是「两层或更深」）：深一层意味着本模块的「项目根」不再是项目根，
 * 而这套判据的全部意义就是让四项动作**永远在同一个项目目录里**动手。
 *
 * 判据里两条都不能少：`parts.length === 1` 挡掉沙箱根（0 段）与更深的形态；
 * `isSafePathSegment` 挡掉 `..`（`resolve` 之后仍可能出现的唯一一种「一段但会往上走」）。
 */
function projectDirectoryOf(
  request: HttpServerRequest.HttpServerRequest,
  root: string,
): string | undefined {
  const directory = new URL(request.url, "http://localhost").searchParams.get("directory")
  if (directory === null) return undefined

  // 相对**沙箱根**恰好两层：`{某用户}/{projectId}`。第一段是属主还是本人，由定位层按名册
  // 判（共享项目的成员落在属主目录），本模块只判「这次请求在不在**某个**项目里」。
  const below = relative(root, directory)
  if (below === "" || isAbsolute(below)) return undefined

  const parts = below.split(/[\\/]/)
  if (parts.length !== 2) return undefined
  if (!parts.every((part) => User.isSafePathSegment(part))) return undefined
  return directory
}

/**
 * 把客户端给的**相对路径**解析成 `base` **里面**的绝对路径；越界给 `undefined`。
 *
 * `base` 自身是允许的落点（`rest === ""`）——目标目录可以就是项目根，「在项目根上放东西」
 * 是正常操作。**源**那一侧则要各自收紧：`rest === ""` 意味着「源就是项目根」，
 * 而项目根**是个目录**——`isFile()` 那类判据挡得住复制、**挡不住移动**（2026-10-11 起移动认目录），
 * 所以 `handleTransfer` 与 `handleRemove` 各自显式挡一句（`ROOT_UNMOVABLE` / `ROOT_UNDELETABLE`）。
 *
 * `\0` 单独挡：Node 的 fs 遇到它抛的是 `TypeError`（**不是**带 `code` 的 `ErrnoException`），
 * 混进下面那套错误映射里会变成 500。
 */
export function inside(base: string, input: string): string | undefined {
  if (input.includes("\0")) return undefined
  const target = resolve(base, input)
  const rest = relative(base, target)
  if (isAbsolute(rest) || rest === ".." || rest.startsWith(`..${sep}`) || rest.startsWith("../")) return undefined
  return target
}

/**
 * 绝对路径 → 项目根相对、`/` 分隔（回参形状，也是前端重拉清单后的路径形状）。
 *
 * 只把**平台分隔符**换成 `/`，不用 `replaceAll("\\", "/")`：POSIX 上文件名里的 `\`
 * 是正文字符，不是分隔符——归一它会把 `\evil.txt` 变成绝对条目 `/evil.txt`、
 * 把 `a\b.txt` 静默改成 `a/b.txt`（`解不开` 因此也失去判据）。
 */
const relativePath = (base: string, absolute: string) => relative(base, absolute).split(sep).join("/")

/** 收件箱（上传落点）的单层名。归档 = 从它下面搬走，搬空的子目录没有留存意义。 */
const 收件箱目录名 = "00-待归档"

/**
 * 归档移动之后清理收件箱里的空目录（2026-11-27 用户报：归档后收件箱里剩空文件夹）。
 *
 * **只在源就在 `材料/00-待归档/` 之下时触发**——那是「归档」这个方向；往收件箱里搬
 * （退件、暂存）不清理，免得把刚落位的目录顺手删掉。`源` 是被移走那一项的**旧绝对路径**
 * （文件或目录都行，判的是它原来所在的那一层）。
 *
 * 只删**空**目录：先递归子目录，再删自己；有文件、有 `.gitkeep` 的都留着。`rmdir` 本身
 * 对非空目录会拒，所以与并发上传的竞态也是安全的（不会删掉刚写进文件的目录）。
 *
 * 尽力而为：归档已经完成，清理成败不该让移动报错——失败只是少删几条，返回删掉的相对路径。
 */
export async function 清理归档空目录(项目根: string, 源: string): Promise<string[]> {
  const 收件箱 = join(项目根, 材料目录名, 收件箱目录名)
  const 源目录 = dirname(源)
  if (源目录 !== 收件箱 && inside(收件箱, 源目录) === undefined) return []

  const 删掉: string[] = []
  const 扫 = async (目录: string): Promise<void> => {
    const 条目 = await readdir(目录, { withFileTypes: true }).catch(() => [])
    for (const 项 of 条目) {
      // `isDirectory()` 对符号链接为 false ⇒ 链接不会被当成目录删。
      if (!项.isDirectory()) continue
      const 子 = join(目录, 项.name)
      await 扫(子)
      const 空了 = await rmdir(子).then(
        () => true,
        () => false,
      )
      if (空了) 删掉.push(relativePath(项目根, 子))
    }
  }
  // 收件箱本身不在（整个被移走 / 还没初始化）⇒ 没有可清理的。
  if (!(await lstat(收件箱).then((信息) => 信息.isDirectory(), () => false))) return []
  await 扫(收件箱)
  return 删掉
}

/** 链接把落点带出了项目——各出口共用一句话，免得同一件事长出多种措辞。 */
export const LINK_ESCAPE = "这个位置经过链接指向了项目外面（链接不算项目内的路径）"

/** 碰到版本库元数据时回的那句话。各出口共用一句（同 `LINK_ESCAPE` 的理）。 */
export const GIT_LOCKED = "项目里的 .git 是版本库的元数据，不许查看或改动"

/**
 * 这个**已经过 `inside()`** 的项目内绝对路径，是不是落在**项目根的 `.git`** 里
 * （它自己，或它下面的任何一层）。
 *
 * ## 为什么要有这道判据（2026-10-11）
 *
 * 建项目时**无条件** `git init`（`project.ts:454`，紧跟那步 `resolve()` 少了它当场 `Effect.die`）
 * ⇒ 每个项目里都有一个 `.git`。而文件树那条链认不出它：`handlers/file.ts` 的 `list` 拿
 * `ignore()` 加的是项目根的 `.gitignore` / `.ignore`，**默认规则集里没有 `.git`**（实测：
 * `ignore().ignores(".git/")` ⇒ `false`）⇒ 它连同内容一起被列出来、右键就能删 / 搬 / 建。
 * 删掉它，这个项目不再是 git 仓库，而归档、备份那些记录还指着它。
 *
 * ## 为什么**不**写进 `inside()`
 *
 * `inside()` 是「在不在 `base` 里面」这一件事的原语，`handleTransfer` 里还有一次
 * `inside(source, …)` 拿它判「目标在不在源里面」——把版本库这条塞进去，那句也会跟着多一层
 * 与它无关的意思。而且这一处要回一句**说得准的话**（「越出项目目录」对着 `.git` 是假话：
 * `.git` 明明就在项目里），共用 `inside()` 就只剩 `undefined` 一个出口，措辞没处长。
 * ⇒ 一台判据（这一台）＋ 各落点各接一行，同 `realInside` 那种「一台函数 ＋ N 个调用点」。
 *
 * ## 判据的写法
 *
 * 比的是**相对项目根的第一段**，不是整串前缀：`.git/config` 与 `.git` 一样堵，
 * 而 `资料/.git` 放行——项目根的 `.git` 才是这个项目的版本库（`project.ts` 就在那一层 init），
 * 子目录里那个是用户自己资料里的普通目录，堵它是误伤。
 *
 * ⚠️ **不分大小写**（本机 win32 实测）：`.git` / `.GIT` / `.Git` 三个名字 `lstat` 回的都是
 * 同一个目录、`.GIT/CONFIG` 读出来就是 `.git/config` 的正文；而 `realpath("…/.GIT")` 回的是
 * `…\.GIT`（**原样保留调用方的大小写**，不规范化），所以「比真身」那条路挡不住它。
 * POSIX 上 `.GIT` 本是另一个目录，这里**多堵一个名字**——同 `noColon` 那条「不写平台分支」
 * 的取向：这个写法在**哪一种**平台上都不会是「用户想要的那个资料目录」的正当名字。
 */
function inGit(project: string, absolute: string): boolean {
  const 首段 = relative(project, absolute).split(/[\\/]/)[0] ?? ""
  return 首段.toLowerCase() === ".git"
}

/**
 * `inGit` 的**薄导出**（2026-11-15，T006）：关系图的四个端点要过**同一道**版本库闸。
 *
 * 判据本身只此一份（上面那段注释里的全部理由都适用）；这里不复制逻辑、不改 `inGit` 的
 * 可见性，免得另一个模块（`hgraph-ops.ts`）长出第二份「哪算 `.git`」的写法。
 */
export function inGitOf(project: string, absolute: string): boolean {
  return inGit(project, absolute)
}

/**
 * `existing`（**词法上**已由 `inside` 判过在 `project` 里）的**真身**是否也还在项目里。
 *
 * ## 为什么 `inside` 不够（2026-10-07 实测，`LEARNINGS #003-04`）
 *
 * `inside` 是**纯词法**判据：`resolve` ＋ `relative`，它看的是**字符串**。而「链接」是
 * **文件系统**里的一层——`project/link` 这个词法上就是项目内的一个普通名字。实测：
 * `stat(link).isDirectory()` 为 **true**（`stat` **跟随**链接），`realpath(link)` 指向兄弟项目，
 * `copyFile(源, link/x.txt, COPYFILE_EXCL)` **执行成功**、文件真落在兄弟项目里。⇒ 绕过
 * 「四项动作永远在同一个项目目录里动手」**不需要任何畸形输入**，只要项目里有这么一个链接。
 *
 * ## 判据的写法
 *
 * 比的是**两个真身**：`realpath(existing)` 是否**恰好**等于「项目根真身 ＋ 它相对项目根那一段」。
 * - 目标那一侧：`project` 自己整条链上全是普通目录时，两边逐字相同 ⇒ 放行；
 *   中间任何一层是链接，`realpath` 一折叠两边就不同 ⇒ 拒。
 * - **两边都用 `realpath`**（而不是只把 `existing` 解一遍、再和词法的 `project` 比）：
 *   万一项**目根本身**就是经由链接到达的（沙箱根是 junction 之类），只解一边会把**所有**
 *   正常路径一起拒掉。逐段比 tail 才对这种情形免疫。
 *
 * ⚠️ **`existing` 必须已经存在**（`realpath` 解不出不存在的路径）。调用点都排在各自的
 * `stat` 检查**之后**——那样「目标目录不存在」还是它自己那句话，不会被误报成链接越界。
 */
export function realInside(project: string, existing: string) {
  return Effect.promise(async () => {
    const [真项目, 真路径] = await Promise.all([
      realpath(project).catch(() => undefined),
      realpath(existing).catch(() => undefined),
    ])
    if (真项目 === undefined || 真路径 === undefined) return false
    return 真路径 === join(真项目, relative(project, existing))
  })
}

interface 磁盘文件 {
  readonly 绝对: string
  readonly 字节: Buffer
  readonly 文件名: string
}

/** `读项目内文件` 的失败回执。`原因` 只在 `选项.不跟链接` 时出现（既有调用者看不到它）。 */
interface 读盘失败 {
  readonly 错误: string
  readonly code: string
  readonly status: number
  /** 给复用方（MCP 代办）做错误映射用；HTTP 读口不读它，行为逐字不变。 */
  readonly 原因?: "越界" | "非普通文件" | "读失败"
}

/**
 * 项目内相对路径 → **已过三道闸**的文件字节（002 起 `case-parse.ts` 的私有 `读盘文件`，
 * 2026-11-29 提取到这里供 MCP 工具复用，`LEARNINGS #002-06`：同一前提不写两遍）。
 *
 * **按需读盘**：只有「入队 / 重新解析 / 跳过一份还没有记录的文件」需要字节。取消与「跳过已有
 * 记录」**不碰盘**——文件已经删了，用户仍要能取消排队、仍要能把一条旧记录标成跳过；把读盘放在
 * 动作之前会让这两种操作凭空失败。所以调用方自己决定何时调它，本函数不预读。
 *
 * 闸的顺序是判据的一部分，不许调换：
 * ① `inside` 纯词法 → 越界 `400 bad_request`；② `stat` 必须是普通文件 → 否则 `404 file_missing`；
 * ③ `realInside` 真身仍在项目里 → 链接越界 `400 LINK_ESCAPE`；最后才 `readFile`。
 * ② 排在 ③ 之前：`realpath` 解不出不存在的路径，先 `stat` 才能让「不存在」说它自己那句话。
 *
 * 回参二选一：成功是 `{绝对, 字节, 文件名}`，失败是 `{错误, code, status}`——调用方用
 * `"错误" in 读` 分。`错误` 是给人看的中文句子，`code`/`status` 是 HTTP/MCP 侧的机器判据。
 *
 * `选项.不跟链接` 是给 MCP 代办用的**同一条闸**（`LEARNINGS #002-06`）：HTTP 读口要 `stat`
 * （解链接），而 `enqueue_ingest` 要求「链接本身不是普通文件」⇒ 用 `lstat`。两种模式共用同一
 * 套顺序与文案，失败时额外回 `原因`，调用方不必再写一份 lstat / realInside / readFile。
 */
export function 读项目内文件(
  root: string,
  /** 项目的**落点属主**（不是调用者）：共享项目里成员读的是属主那份目录。 */
  userId: string,
  projectId: string,
  path: string,
  /**
   * `不跟链接: true` ⇒ 用 `lstat`（符号链接 / 目录都算「非普通文件」），失败回执追加 `原因`。
   * 默认 `false`：既有 HTTP 读口仍 `stat`，回执与行为逐字不变。
   */
  选项: { readonly 不跟链接?: boolean } = {},
): Effect.Effect<磁盘文件 | 读盘失败> {
  return Effect.gen(function* () {
    const 报原因 = 选项.不跟链接 === true
    const 项目 = projectDirectory(root, userId, projectId)
    const 绝对 = inside(项目, path)
    if (绝对 === undefined)
      return {
        错误: "path 越出了项目目录",
        code: "bad_request",
        status: 400,
        ...(报原因 ? { 原因: "越界" as const } : {}),
      }

    const 信息 = yield* Effect.promise(() => (报原因 ? lstat(绝对) : stat(绝对)).catch(() => undefined))
    if (信息 === undefined || !信息.isFile())
      return {
        错误: "盘上找不到这个文件",
        code: "file_missing",
        status: 404,
        ...(报原因 ? { 原因: "非普通文件" as const } : {}),
      }

    if (!(yield* realInside(项目, 绝对)))
      return {
        错误: LINK_ESCAPE,
        code: "bad_request",
        status: 400,
        ...(报原因 ? { 原因: "越界" as const } : {}),
      }

    const 字节 = yield* Effect.promise(() => readFile(绝对).catch(() => undefined))
    if (字节 === undefined)
      return {
        错误: "盘上找不到这个文件",
        code: "file_missing",
        status: 404,
        ...(报原因 ? { 原因: "读失败" as const } : {}),
      }
    return { 绝对, 字节, 文件名: basename(path) }
  })
}

/** 文件系统层失败里**属于客户端**的那两个码：目标被占 / 源不在了。其余不吞（`Effect.die`）。 */
const CLIENT_FAILURES = ["EEXIST", "ENOENT"]

/** `unknown` → 错误码。`catch` 回来的是 `unknown`，读 `code` 前先证明它是带字符串 `code` 的对象。 */
function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return ""
  const code: unknown = (error as { code?: unknown }).code
  return typeof code === "string" ? code : ""
}

/** 跑一步 fs，把「抛」收敛成「回一个值」——后面的分支才有地方长。 */
const attempt = (run: () => Promise<unknown>) =>
  Effect.promise(() => run().then(() => undefined, (error: unknown) => error))

/** 这个路径上现在有没有东西（`access` 抛 = 没有）。**不抛出去**：没有是正常分支。 */
const exists = (path: string) => Effect.promise(() => access(path).then(() => true, () => false))

/**
 * 十个出口共用的那道闸：身份 ＋ **项目在场**。
 *
 * 回的是 `string`（项目目录）或一个已经成形的响应——调用方 `typeof` 一判就能返回，
 * 不必把「401 还是 400」那套判断在七个 handler 里各写一遍。
 */
const gate = (
  request: HttpServerRequest.HttpServerRequest,
  root: string,
): Effect.Effect<string | HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const user = yield* Effect.serviceOption(User.Service)
    if (Option.isNone(user)) return unauthorized()

    const directory = projectDirectoryOf(request, root)
    if (directory === undefined) return badRequest(NO_PROJECT)
    return directory
  })

/**
 * 项目目录 → `(projectId, 作业目录前缀)`；形状与 `入队材料` 用的是同一条判据：
 * 沙箱根相对**恰好两层**。算不出就不迁库——文件已经搬走了，不拿猜测去改别人的材料行。
 */
function 项目标识(root: string, project: string): { projectId: string; 作业目录: string } | undefined {
  const 沙箱相对 = relative(root, project).split(sep).join("/")
  const 段 = 沙箱相对.split("/")
  if (段.length !== 2 || 段.some((s) => s === "" || s === "..")) return undefined
  const projectId = 段[1]
  return projectId === undefined ? undefined : { projectId, 作业目录: 沙箱相对 }
}

/**
 * 落盘成功后的**尽力**库迁移（终审阻塞 2）。
 *
 * ⚠️ 失败只记 WARN，**不**把请求改成 500：文件已经搬了，回「操作失败」会让用户以为没搬成。
 * 失败留给下一次解析自愈（用户右键刷新 / 重新入队时按新路径重新建档）。不许空 `catch {}`
 * （`#006-28`：吞掉失败等于把它写成「没发生」）。
 */
function 同步材料路径(
  pg: OpenhivePg.Interface,
  root: string,
  project: string,
  source: string,
  target: string,
) {
  const 标识 = 项目标识(root, project)
  if (标识 === undefined) return Effect.void
  return Effect.promise(() =>
    迁移材料路径(pg.pg(), {
      projectId: 标识.projectId,
      旧相对: relativePath(project, source),
      新相对: relativePath(project, target),
      作业目录: 标识.作业目录,
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("文件已改名/移动，但材料路径迁移失败（下次解析会按新路径自愈）", {
        error: Cause.prettyErrors(cause).map((e) => e.name),
      }),
    ),
  )
}

/** 复制 / 移动：同一个形状、只差最后那一句（所以只有一处「目标已存在」的规矩）。 */
function handleTransfer(
  request: HttpServerRequest.HttpServerRequest,
  root: string,
  pg: OpenhivePg.Interface,
  mode: "copy" | "move",
) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    // 畸形 JSON ⇒ 400（客户端的事），同 `OpenhiveProject.handleCreate` 的处置。
    // ⚠️ 这四行 2026-10-10 提成了 `bodyOf`（T018 的三项要同一件事）——**行为逐字未变**。
    const payload = yield* bodyOf(request, TransferBody)
    if (Option.isNone(payload)) return badRequest("请求体需要 path 与 dir 两个字符串")

    const source = inside(project, payload.value.path)
    if (source === undefined) return badRequest("源路径越出项目目录")
    if (inGit(project, source)) return badRequest(GIT_LOCKED)

    // 项目根本身是**目录** ⇒ 放开目录这一支之后它会走到最后那句「目标已有同名文件」。
    // **排在这里**（与 `handleRemove` 同款）：`payload.value.path` 为空串时，下面那条
    // 名字判据取出来的末段是空串，先落名字那条会回错话。
    if (source === project) return badRequest(ROOT_UNMOVABLE)

    // 名字判据：`:` 在 win32 上是盘符 / 流分隔符 ⇒ 这个名字**落下去就不是它**了，而下面
    // `basename(源)` 取出来的正是那个被换掉的名字（实测：`copyFile` 抢在报错前把宿主落下）。
    // 判**原文**而不是 `basename(原文)`——理由见 `noColon`。
    if (!noColon(payload.value.path)) return badRequest(NAME_ALIASED)

    const targetDir = inside(project, payload.value.dir)
    if (targetDir === undefined) return badRequest("目标目录越出项目目录")
    if (inGit(project, targetDir)) return badRequest(GIT_LOCKED)
    const dirInfo = yield* Effect.promise(() => stat(targetDir).catch(() => undefined))
    if (dirInfo === undefined || !dirInfo.isDirectory()) return badRequest("目标目录不存在")
    // 词法上在项目里 ≠ 真身在项目里：中间有一层是链接就伸到外面去了——见 `realInside`。
    if (!(yield* realInside(project, targetDir))) return badRequest(LINK_ESCAPE)

    // 源必须是**普通文件**（复制）或**普通文件 / 普通目录**（移动）：符号链接两条都拒——
    // `lstat` 下它既非文件也非目录（实测），故天然落在两支之外，不必另写一条链接判据。
    // ⚠️ 复制仍只认文件：目录要递归复制、还得回答「深树里有一层是链接怎么办」，是另一轮的事
    //    （裁定与理由见文件头）。移动则天然是整棵——`rename` 对目录就是平台语义。
    const info = yield* Effect.promise(() => lstat(source).catch(() => undefined))
    if (info === undefined) return badRequest("源文件不存在")
    if (mode === "copy" && !info.isFile()) return badRequest("复制只能对普通文件做（目录与符号链接暂不支持）")
    if (mode === "move" && !info.isFile() && !info.isDirectory()) return badRequest("移动只能对普通文件或目录做（符号链接不算）")

    // 源是**目录**时，目标不许是它自己、也不许在它**内部**：把 `资料` 搬进 `资料/8·17` 是在给
    // 文件系统出一个无理数——`rename` 抛 `EINVAL`，而 `EINVAL` **不在** `CLIENT_FAILURES` 里
    // ⇒ 用户点了两下、报「服务端坏了」（500）。这条判据**必须在服务端**：UI 侧也会不画这种目标，
    // 但前端不是安全边界。
    //
    // 判据**复用 `inside`**（不另写一套前缀比较）：把目标写成**相对源**的那串再过同一个原语——
    // `resolve` 之后回得来就说明它在源里；`""`（目标就是源自己）同样算「在里面」。
    // 目标在源外面时 `relative` 回 `..\…`（或另一个盘符的绝对路径），`inside` 当场判越界。
    if (info.isDirectory() && inside(source, relative(source, targetDir)) !== undefined)
      return badRequest(INTO_ITSELF)
    // ⚠️ `lstat(source)` 只看**最后一段**：`link/密件.txt` 的末段是普通文件，露馅的是上面那一层。
    if (!(yield* realInside(project, dirname(source)))) return badRequest(LINK_ESCAPE)

    // 目标名取源的**末段**（`basename` 不会给出分隔符 ⇒ 不会借这一句越界）。
    const target = join(targetDir, basename(payload.value.path))
    if (yield* exists(target)) return badRequest("目标位置已经有同名文件")

    const failed = yield* attempt(() =>
      mode === "copy" ? copyFile(source, target, constants.COPYFILE_EXCL) : rename(source, target),
    )
    if (failed !== undefined) {
      // `EEXIST` 是预检与真写之间那点竞态（复制用 `COPYFILE_EXCL` 兜在这一层）；
      // `ENOENT` 是源在这一瞬间被别人删了。两者都是客户端可见的、可重试的结局。
      if (CLIENT_FAILURES.includes(errorCode(failed))) return badRequest("目标位置已经有同名文件，或源已经不在原处")
      yield* Effect.die(failed)
    }

    // 只有 move 会搬走源：copy 之后原件还在原路径，材料行不该跟着复制件跑（复制件没有材料行）。
    if (mode === "move") {
      yield* 同步材料路径(pg, root, project, source, target)
      // 归档搬空收件箱的子目录后不留空夹；判据只此一份（MCP 的 `move_material` 同一函数）。
      yield* Effect.promise(() => 清理归档空目录(project, source))
    }
    return Made(relativePath(project, target))
  })
}

/**
 * 文本材料的类型猜测（R9）：只认最常见的笔录，其余一律 `其他`。
 * 不做内容识别——猜错只影响类型标签，不影响抽取；内容识别是后续计划的事。
 */
function 猜测文本类型(fileName: string): MaterialKind {
  return /笔录|询问|讯问|陈述/.test(fileName) ? "笔录" : "其他"
}

/**
 * 把一份盘上文件登记为材料并排入解析队列（右键「解析入库」的落库步骤）。
 *
 * 三条自我约束：
 * - **只认可解析扩展名（表格 ∪ 文本）**：产物与探索中间文件不经这里登记；即便经
 *   `入队材料` 进来的行，也由 `kind = 产物` 的硬边界拦住。
 * - **算不出项目就跳过**：项目目录恒为 `{根}/{userId}/{projectId}`（`project.ts:14` /
 *   `@opencode-ai/auth/workspace` 的 `projectDirectory`），**恰好两层**才算得清
 *   「哪个项目」与「沙箱内落点」。层数不对时宁可入不了队，也不猜。
 * - **不认识文件内容**：`bytes` 由调用方给，这里不读盘。
 *
 * 返回 `undefined` = 没入队（不是失败）。调用方据此什么都不做。
 */
export async function 入队材料(
  db: Queryable,
  input: {
    /** 沙箱根的**绝对路径**。 */
    root: string
    /** 项目目录的**绝对路径**。 */
    project: string
    /** 文件落点的**绝对路径**。 */
    target: string
    bytes: Uint8Array
    fileName: string
    by: string
    /**
     * 强制重解析：右键「重新解析」传 `true`，已解析的材料也重新排队。
     *
     * ⚠️ 默认值必须保持「幂等」：普通「解析入库」不重跑已解析的材料，
     * 强制重来是**用户显式点的**那一下。
     */
    force?: boolean
    /**
     * 置顶优先：只有人工「解析入库」（`case-parse.ts` 的 `action === "入队"`）传。
     * 「重新解析」保持 FIFO——顺带重跑不该插到别人前面。
     */
    置顶?: boolean
    /** 人工指定的卡片模板；不传按表自动建议。 */
    templateId?: string
  },
): Promise<{ materialId: string; enqueued: boolean } | undefined> {
  // 相对输入一律跳过：下面两道 `inside` 闸在相对 base 下是 **fail-open**
  // （相对 input 会被拼到 base 上，兄弟目录被判成「在里面」）。宁可入不了队，也不猜。
  if (!isAbsolute(input.root) || !isAbsolute(input.project) || !isAbsolute(input.target)) return undefined

  // 两道归属闸：算不出「这个文件属于这个项目」就**不入队**（正是函数注释里那句「不猜」）。
  // 用既有的 `inside`，它已经挡 `..`、绝对路径与 NUL，且是纯词法判据（目标不必存在）。
  if (inside(input.root, input.project) === undefined) return undefined
  if (inside(input.project, input.target) === undefined) return undefined

  const 项目相对 = relativePath(input.project, input.target)
  const 方式 = 解析方式(项目相对)
  if (方式 === undefined) return undefined

  const 沙箱相对 = relative(input.root, input.project).split(sep).join("/")
  const 段 = 沙箱相对.split("/")
  if (段.length !== 2 || 段.some((段) => 段 === "" || 段 === "..")) return undefined

  return enqueueMaterial(db, {
    projectId: 段[1],
    path: 项目相对,
    sourcePath: `${沙箱相对}/${项目相对}`,
    fileName: input.fileName,
    // 指纹是**内容哈希**：同一个文件换个名字重拖仍是同一条材料（判据 A2）。
    fingerprint: Hash.sha256(Buffer.from(input.bytes)),
    by: input.by,
    // 文本材料先按文件名给一个可解释的类型；表格保持 `其他`，由 `runJob` 认列后回填。
    ...(方式 === "文本" ? { kind: 猜测文本类型(input.fileName) } : {}),
    ...(input.force === true ? { force: true } : {}),
    ...(input.置顶 === true ? { 置顶: true } : {}),
    ...(input.templateId === undefined ? {} : { templateId: input.templateId }),
  })
}

/**
 * 上传落盘后的**尽力**自动入队（016 T004）。
 *
 * 三个条件**同时**成立才动手：项目相对路径首段是 `材料`、扩展名在可解析白名单里（`解析方式`）、
 * 项目开关开着。是否真的排作业不在这里判——交给 `入队材料` 内部的 `该走哪个动作`（R14：
 * 「已解析 ＋ 同内容」不新增作业，「有问题」重来）。
 *
 * ⚠️ 失败只记 WARN，**不**改上传响应：文件已经落盘，回 500 会让用户以为没传成（同
 * `同步材料路径` 的口径，`#006-28`：不许空 `catch`）。取不到身份就跳过——`gate` 理论上
 * 已经挡过，这里不报错。
 */
function 自动入队(
  pg: OpenhivePg.Interface,
  input: { root: string; project: string; target: string; bytes: Uint8Array; fileName: string },
) {
  return Effect.gen(function* () {
    const 标识 = 项目标识(input.root, input.project)
    if (标识 === undefined) return
    const 开 = yield* Effect.promise(() => 自动入队开(pg.pg(), 标识.projectId))
    if (!开) return

    const user = yield* Effect.serviceOption(User.Service)
    if (Option.isNone(user)) return

    yield* Effect.promise(() =>
      入队材料(pg.pg(), {
        root: input.root,
        project: input.project,
        target: input.target,
        bytes: input.bytes,
        fileName: input.fileName,
        by: user.value.id,
      }),
    ).pipe(
      // 入队成功后再尽力自动启用可信技能（016 review R2 / FR-047：成员拖入匹配文件 ⇒
      // 开关开着且可信已发布 ⇒ 自动启用并解析）。失败**不**影响上传与入队。
      Effect.tap(() => 自动启用尽力(pg, { root: input.root, projectId: 标识.projectId })),
      Effect.catchCause((cause) =>
        Effect.logWarning("文件已上传，但自动入队失败（可右键「解析入库」重试）", {
          error: Cause.prettyErrors(cause).map((error) => `${error.name}: ${error.message}`),
        }),
      ),
    )
  })
}

/**
 * 上传成功后的**尽力**自动启用（016 review R2，FR-047）。
 *
 * 只在「自动入队也成功」之后跑；任何失败都只记 WARN，不改上传响应（同 `自动入队` 的口径，
 * `#006-28`：不许空 `catch` / 静默）。
 *
 * ## 属主：无行 ⇒ 直接不做（fail-closed）
 *
 * 自动启用与人工启用同一口径：只有项目属主能往项目目录里写链接（`#004-09`）。这里**不**用
 * `项目属主()`——它会把「PG 里没有属主行」的坏账回落到调用者自己；在上传链上没有调用者身份
 * 可信，编一个属主等于替数据异常做决定。`ownersOf()` 的「没有属主行的项目键缺席」正好是
 * 我们要的 fail-closed。
 *
 * ## 空候选提前返回
 *
 * 白名单为空时 `自动启用可信技能` 内部的开关判断也只会全部跳过（无副作用），省掉那一次调用
 * 与一次设置查询；两种实现同义，这里选省一次查。
 *
 * ## `store: Option.none()` 的理由
 *
 * 上传处理器拿不到 `InstanceStore`；`丢缓存` 自带「实例层缺席」日志，不会假装丢了。
 * 链接落在**属主**的项目目录，上传者自己的实例缓存本来就不该丢（与 R8「其他成员需
 * 自己对账才可见」同口径）。
 */
function 自动启用尽力(
  pg: OpenhivePg.Interface,
  input: { root: string; projectId: string },
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const 属主们 = yield* Effect.promise(() => ownersOf(pg.pg(), [input.projectId]))
    const ownerId = 属主们.get(input.projectId)
    if (ownerId === undefined) return

    const 候选 = (yield* Effect.promise(() => 列白名单(pg.pg())))
      .filter((条) => 条.status === "published")
      .map((条) => 条.assetId)
    if (候选.length === 0) return

    const 结果 = yield* Effect.promise(() =>
      自动启用可信技能(pg.pg(), {
        projectId: input.projectId,
        userId: ownerId,
        资产id们: 候选,
        操作人是属主: true,
        启用: (id) =>
          Effect.runPromise(
            // `启用依赖.pg` 是**函数**（`Deps` 的形状），不是 `OpenhivePg.Interface` 本体。
            完整启用({ pg: pg.pg, root: input.root, store: Option.none() }, ownerId, input.projectId, id),
          ),
      }),
    )
    if (结果.失败.length > 0) yield* Effect.logWarning("自动启用可信技能部分失败", { 失败: 结果.失败 })
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("自动启用可信技能失败（不影响入队）", {
        error: Cause.prettyErrors(cause).map((error) => `${error.name}: ${error.message}`),
      }),
    ),
  )
}

/**
 * 上传：`multipart/form-data`，一个 `file` 字段，`?dir=` 指出落在哪个目录（相对项目根）。
 *
 * **一次一个文件**（范围裁定）：拖进来的是一批时由前端逐个发——按文件分开的成败，
 * 比「一个请求里有的成一个失败」在界面上好交代得多。
 *
 * 读体走 `HttpServerRequest.toWeb` ＋ 平台自带的 `formData()`：**不手搓 multipart 解析**。
 * 边界帧格式（`; boundary=`、CRLF、引号转义）是那份实现的事，抄一份进来只会多一处会漂的判据
 * （`LEARNINGS #003-05`）。本项目跑在 `HttpRouter.toWebHandler` 上，`toWeb` 走的是
 * 「源本来就是 Web `Request` ⇒ 原样返回」那条快路。
 *
 * ⚠️ 中间件不会碰这个体：它只在 `content-type` 会被当 JSON 解时读体，而 multipart 不是
 * （`project-location.ts` 的 `isJsonRequest`）——两件事各归各的，别把「中间件不管」读成「没中间件」。
 */
function handleUpload(request: HttpServerRequest.HttpServerRequest, root: string, pg: OpenhivePg.Interface) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const dir = new URL(request.url, "http://localhost").searchParams.get("dir") ?? ""
    const targetDir = inside(project, dir)
    if (targetDir === undefined) return badRequest("目标目录越出项目目录")
    if (inGit(project, targetDir)) return badRequest(GIT_LOCKED)
    const dirInfo = yield* Effect.promise(() => stat(targetDir).catch(() => undefined))
    if (dirInfo === undefined || !dirInfo.isDirectory()) return badRequest("目标目录不存在")
    if (!(yield* realInside(project, targetDir))) return badRequest(LINK_ESCAPE)

    const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orElseSucceed(() => undefined))
    if (web === undefined) return badRequest("请求体读不出来")
    const form = yield* Effect.promise(() => web.formData().catch(() => undefined))
    if (form === undefined) return badRequest("请求体不是合法的 multipart/form-data")

    const part = form.get("file")
    if (!(part instanceof File)) return badRequest("表单里缺少名为 file 的文件字段")

    // 名字判据，判 `part.name` **原文**：这一处尤其不能判 `basename(part.name)`——win32 上
    // `basename("a:b")` 回 `"b"`，看着毫无问题，而它正是「名字已经被换掉」这件事本身。
    // （实测：少了这一句，`a:b` 会以 `b` 的名字落盘并回 200。理由见 `noColon`。）
    if (!noColon(part.name)) return badRequest(NAME_ALIASED)

    // **只取末段**：`filename` 是客户端说了算的字符串，直接 `join` 就是一条越界通道。
    const target = join(targetDir, basename(part.name))
    if (yield* exists(target)) return badRequest("目标位置已经有同名文件")

    const bytes = new Uint8Array(yield* Effect.promise(() => part.arrayBuffer()))
    // `wx` = 文件已存在就失败，**不覆盖**（与复制那条同一个口径）。上面的预检挡的是常规情形，
    // 这个标志挡的是竞态。
    const failed = yield* attempt(() => writeFile(target, bytes, { flag: "wx" }))
    if (failed !== undefined) {
      if (CLIENT_FAILURES.includes(errorCode(failed))) return badRequest("目标位置已经有同名文件")
      yield* Effect.die(failed)
    }

    // 落盘之后的**尽力**自动入队（016 T004）：项目 `材料/` 目录 ＋ 可解析扩展名 ＋ 项目开关开着
    // ⇒ 顺手登记材料并排队。其余情形与 feature 011 起的行为一致：只落盘，入库仍可走右键
    // 「解析入库」（`case-parse.ts` 的 `action === "入队"`）。响应**恒为**落盘相对路径——
    // 入队返回 undefined / 不排队 / 抛错都不改变它（见 `自动入队`）。
    const 项目相对 = relativePath(project, target)
    if (项目相对.split("/")[0] === 材料目录名 && 解析方式(项目相对) !== undefined) {
      // 外层再兜一道：`pg.pg()` 同步抛会成为 Effect failure ⇒ 500，破坏「响应恒为落盘路径」。
      // 这里只记 WARN，不改响应（内层 `自动入队` 已兜住入队本身的失败）。
      yield* 自动入队(pg, { root, project, target, bytes, fileName: basename(target) }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("自动入队未执行（上传已成功）", {
            error: Cause.prettyErrors(cause).map((error) => `${error.name}: ${error.message}`),
          }),
        ),
      )
    }
    return Made(项目相对)
  })
}

/**
 * 下载：回**原始字节** ＋ `Content-Disposition: attachment`（拖出浏览器到桌面靠它；
 * 少了这个头浏览器会**直接打开**而不是存盘）。
 *
 * 内容类型统一 `application/octet-stream`：本出口的用途是「把文件取回本地」，
 * 猜 MIME 只会让浏览器在某些类型上又改回「打开」。文件名由 disposition 给。
 */
function handleDownload(request: HttpServerRequest.HttpServerRequest, root: string) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const path = new URL(request.url, "http://localhost").searchParams.get("path")
    if (path === null) return badRequest("缺少 path")

    const target = inside(project, path)
    if (target === undefined) return badRequest("路径越出项目目录")
    if (inGit(project, target)) return badRequest(GIT_LOCKED)

    // `lstat` 而非 `stat`：**最后一段是链接**时 `stat` 会跟着链接看目标（实测：`stat(链).isFile()`
    // 为 true、`lstat(链).isSymbolicLink()` 为 true）⇒ 链接指向项目外就等于把那个文件读出来。
    const info = yield* Effect.promise(() => lstat(target).catch(() => undefined))
    if (info === undefined || !info.isFile()) return badRequest("文件不存在")
    if (!(yield* realInside(project, dirname(target)))) return badRequest(LINK_ESCAPE)

    const bytes = yield* Effect.promise(() => readFile(target).catch(() => undefined))
    if (bytes === undefined) return badRequest("文件读不出来")

    return HttpServerResponse.uint8Array(bytes, {
      contentType: "application/octet-stream",
      headers: { "content-disposition": disposition(basename(target)) },
    })
  })
}

/**
 * 打包下载：把选中的顶层条目递归成一个 zip（设计 §4–§6）。
 *
 * ## 守卫链与 `handleDownload` 逐条同序
 *
 * `gate` → `inside` → 项目根 → `inGit` → `lstat`（**不跟链接**）→ `realInside`。
 * 多出来的只有三样：容量闸、去重、递归。
 *
 * ## 三条容易写错的判据
 *
 * ① **顶层显式选中的不看 ignore**：用户点的是它，跳过它等于「点了却说没有」。
 *    ignore 只作用于**递归出来的子项**（与文件树「看得见才下得到」同口径）。
 * ② **`lstat` 不是 `stat`**：`stat` 会跟随最后一段的链接，等于把项目外的文件读进包。
 * ③ **整包失败**：任何一条坏条目都直接 400 返回，**不跳过**。对办案材料，
 *    「看起来完整、实际缺件」比「下载失败」危险得多（设计 §4.4）。
 *
 * ⚠️ `.git` 的递归守卫在当前 API 下**不可达**（顶层 `.git` 已被 `inGit` 拒，而 `inGit` 只认
 * 相对项目根的第一段；子目录里的 `.git` 是用户自己的普通目录，放行）。留着它是纵深防御，
 * 不是一条已覆盖的分支（`#002-02`）。
 */
function handleArchive(
  request: HttpServerRequest.HttpServerRequest,
  root: string,
  limits: ArchiveLimits,
) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const parsed = yield* bodyOf(request, ArchiveBody)
    if (Option.isNone(parsed)) return badRequest("请求体格式不对")
    const { paths, name } = parsed.value
    if (paths.length === 0) return badRequest(ARCHIVE_EMPTY)
    if (paths.length > limits.maxFiles) return badRequest(超文件数(paths.length, limits.maxFiles))

    // ── 顶层：一次一条，逐条复用单文件下载那串守卫 ──────────────────────────────
    const 候选 = new Map<string, string>()
    for (const path of paths) {
      const target = inside(project, path)
      if (target === undefined) return badRequest("路径越出项目目录")
      if (target === project) return badRequest(ARCHIVE_ROOT)
      if (inGit(project, target)) return badRequest(GIT_LOCKED)

      const info = yield* Effect.promise(() => lstat(target).catch(() => undefined))
      if (info === undefined) return badRequest(`「${path}」不存在`)
      if (!info.isFile() && !info.isDirectory()) return badRequest(不是普通条目(path))
      if (!(yield* realInside(project, dirname(target)))) return badRequest(LINK_ESCAPE)

      // Map 去重：同一个相对路径选两次只打一次（`paths` 可能从上一次的选中集原样带来）。
      候选.set(relativePath(project, target), target)
    }

    // ── 去重：祖先与后代同时选中时只留祖先（设计 §4.2） ────────────────────────
    const 排序后 = [...候选].sort((左, 右) => {
      const 深 = 左[0].split("/").length - 右[0].split("/").length
      return 深 !== 0 ? 深 : 左[0].localeCompare(右[0])
    })
    const 顶层: Array<{ 相对: string; 绝对: string }> = []
    for (const [相对, 绝对] of 排序后) {
      if (顶层.some((已选) => 相对.startsWith(`${已选.相对}/`))) continue
      顶层.push({ 相对, 绝对 })
    }

    // ── ignore：与上游 `handlers/file.ts` 同口径（根 `.gitignore` ＋ `.ignore`） ──
    const 忽略 = ignore()
    for (const 规则文件 of [".gitignore", ".ignore"]) {
      const 文本 = yield* Effect.promise(() => readFile(join(project, 规则文件), "utf8").catch(() => undefined))
      if (文本 !== undefined) 忽略.add(文本)
    }

    const writer = new ZipWriter(new Uint8ArrayWriter(), ZIP_OPTIONS)
    let files = 0
    let bytes = 0

    /** 递归一条。回 `undefined` ＝ 通过；回字符串 ＝ 那句要原样交给民警的话。 */
    const 走 = (相对: string, 绝对: string): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        const info = yield* Effect.promise(() => lstat(绝对).catch(() => undefined))
        if (info === undefined) return 读不出来(相对)
        // 链接（最后一段）在 `lstat` 下既不是 file 也不是 directory ⇒ 从这里出局。
        if (!info.isFile() && !info.isDirectory()) return 不是普通条目(相对)

        if (info.isFile()) {
          if (解不开(相对)) return 名字解不出(相对)
          if (files + 1 > limits.maxFiles) return 超文件数(files + 1, limits.maxFiles)
          // 读前预检：`info.size` 已经在手，先按它拦。否则一个超过上限的大文件会先被
          // `readFile` 整个读进内存——容量闸反倒成了内存崩溃入口。下面的读后复检保留，兜 TOCTOU：
          // 预检与读之间文件可能长大，也可能读到的是另一种字节数（`#002-02`）。
          if (bytes + info.size > limits.maxBytes) return 超字节数(bytes + info.size, limits.maxBytes)
          const data = yield* Effect.promise(() => readFile(绝对).catch(() => undefined))
          if (data === undefined) return 读不出来(相对)
          if (bytes + data.byteLength > limits.maxBytes) return 超字节数(bytes + data.byteLength, limits.maxBytes)
          yield* Effect.promise(() => writer.add(相对, new Uint8ArrayReader(data)))
          files += 1
          bytes += data.byteLength
          return undefined
        }

        if (解不开(相对)) return 名字解不出(相对)
        // 目录自身也要验真身：顶层可能是 junction（词法在项目内、真身在外面）。
        if (!(yield* realInside(project, 绝对))) return LINK_ESCAPE
        yield* Effect.promise(() => writer.add(`${相对}/`, undefined, { directory: true }))

        const 小孩 = yield* Effect.promise(() => readdir(绝对, { withFileTypes: true }).catch(() => undefined))
        if (小孩 === undefined) return 读不出来(相对)
        const 排好 = [...小孩].sort((左, 右) => 左.name.localeCompare(右.name))
        for (const 项 of 排好) {
          const 孩子相对 = `${相对}/${项.name}`
          const 孩子绝对 = join(绝对, 项.name)
          if (inGit(project, 孩子绝对)) continue
          // 判据是**项目根相对**的整条路径（上游 `handlers/file.ts` 同口径）。只喂末段的话，
          // `甲/忽略.txt` 这种带目录的规则永远匹配不上，而别处的同名文件反被误伤。
          if (忽略.ignores(`${孩子相对}${项.isDirectory() ? "/" : ""}`)) continue
          const 失败 = yield* 走(孩子相对, 孩子绝对)
          if (失败 !== undefined) return 失败
        }
        return undefined
      })

    for (const { 相对, 绝对 } of 顶层) {
      const 失败 = yield* 走(相对, 绝对)
      if (失败 !== undefined) return badRequest(失败)
    }

    const zip = yield* Effect.promise(() => writer.close())
    return HttpServerResponse.uint8Array(zip, {
      contentType: "application/zip",
      headers: {
        "content-disposition": disposition(name.length > 0 ? name : ARCHIVE_FALLBACK),
        "x-openhive-file-count": String(files),
      },
    })
  })
}

/**
 * 问大小（2026-10-12 / FR-005 的前置闸门）：**只读元信息，不读内容**。
 *
 * ## 与 `handleDownload` 是**同一串守卫、逐条同序**
 *
 * `gate` → 取 `path` → `inside` → `inGit` → `lstat`（不是 `stat`）→ `realInside`。
 * 两处判据必须同样严：这两条是同一个项目目录上的两个出口，松一档的那个就是别人的旁路
 * （`LEARNINGS #004-09`：「被拒」与「门在副作用之前」是两条独立判据，这里连「拒绝」
 * 本身都要两条出口同口径；`#004-01`：同一件事散在 N 个出口上时，逐个数、别只数写的那个）。
 *
 * ⚠️ 回应里**只有大小**，不带内容、不带类型、不带头像时间：本出口的用途单一，
 * 多回一样就多一个「以后有人拿它当 list 用」的口子。
 */
function handleStat(request: HttpServerRequest.HttpServerRequest, root: string) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const path = new URL(request.url, "http://localhost").searchParams.get("path")
    if (path === null) return badRequest("缺少 path")

    const target = inside(project, path)
    if (target === undefined) return badRequest("路径越出项目目录")
    if (inGit(project, target)) return badRequest(GIT_LOCKED)

    // `lstat` 而非 `stat`：最后一段是链接时 `stat` 会跟着看目标（同 `handleDownload` 那条注释
    // 实测过的同一件事）⇒ 跟着看就等于把项目外那个文件的**大小**漏出去。
    const info = yield* Effect.promise(() => lstat(target).catch(() => undefined))
    if (info === undefined || !info.isFile()) return badRequest("文件不存在")
    if (!(yield* realInside(project, dirname(target)))) return badRequest(LINK_ESCAPE)

    return HttpServerResponse.jsonUnsafe({ size: info.size })
  })
}

/**
 * 新建（T018）：在 `dir` 下面造一个**目录**，或一个文件——文件按后缀写入最小预置模板
 * （013 · T1，`file-templates.ts`；未列出的后缀仍写 0 字节）。
 *
 * ⚠️ **目标路径走 `inside()` 拼，绝不用 `join()`**：`join(project, "sub", "a:b")` 在 win32 上
 * 会静默写进备用数据流（实测）。但 `inside` **只**在「首段就是那个名字」时拦得住——`sub/a:b`
 * 照样放行 ⇒ 真正的门是 `usableName`，这里两道都要（见文件头「名字判据」那一节）。
 *
 * ⚠️ 落点目录单独验三样：`inside` 在项目内、`stat` 是目录、`realInside` 真身在项目内。
 * 第三样防的是「中间有一层是链接」——与 T020 的四项同因（实测见 `realInside` 的注释）。
 */
function handleCreate(request: HttpServerRequest.HttpServerRequest, root: string) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const payload = yield* bodyOf(request, CreateBody)
    if (Option.isNone(payload)) return badRequest("请求体需要 kind、dir、name 三个字段")
    const { kind, dir, name } = payload.value

    // 名字这一道**必须最先**：它是唯一挡得住「静默改名」的那条。
    if (!usableName(name)) return badRequest(NAME_ALIASED)

    const targetDir = inside(project, dir)
    if (targetDir === undefined) return badRequest("目标目录越出项目目录")
    if (inGit(project, targetDir)) return badRequest(GIT_LOCKED)
    const dirInfo = yield* Effect.promise(() => stat(targetDir).catch(() => undefined))
    if (dirInfo === undefined || !dirInfo.isDirectory()) return badRequest("目标目录不存在")
    if (!(yield* realInside(project, targetDir))) return badRequest(LINK_ESCAPE)

    const target = inside(project, dir === "" ? name : `${dir}/${name}`)
    if (target === undefined) return badRequest("目标路径越出项目目录")
    if (inGit(project, target)) return badRequest(GIT_LOCKED)

    if (yield* exists(target)) return badRequest("这个位置已经有同名的东西了")

    // 013 T1：文件按后缀写一份最小可用的预置模板（`.docx` / `.xlsx` / `.pdf` / 图片…）；
    // 未列出的后缀（含 `.md` / `.txt` / `.csv`）仍是 0 字节。前端勾选的结果就是「名字带该后缀」，
    // 故 API 契约不变（`spec.md` §4.3）。
    const 模板 = kind === "file" ? yield* Effect.promise(() => 模板字节(name)) : undefined

    // 目录：`mkdir` **不递归**（落点目录刚验过、确实存在，多出来的层次一律是笔误）。
    // 文件：`wx` = 已存在就失败、**不覆盖**（同复制 / 上传那两处一个口径——预检挡常规情形，
    // 这个标志挡预检与真写之间那一瞬间）。
    const failed = yield* attempt(() =>
      kind === "directory" ? mkdir(target) : writeFile(target, 模板 ?? "", { flag: "wx" }),
    )
    if (failed !== undefined) {
      if (errorCode(failed) === "EEXIST") return badRequest("这个位置已经有同名的东西了")
      // 落点目录上面已经 `stat` 过 ⇒ 这里的 `ENOENT` 几乎只可能是名字里有非法字符。
      if (errorCode(failed) === "ENOENT") return badRequest(NAME_UNMAKABLE)
      yield* Effect.die(failed)
    }

    return Made(relativePath(project, target))
  })
}

/**
 * 重命名（T018）：把 `path` 换成**同一目录**下的 `name`（**不搬家**——要搬是「移动」那个出口的事）。
 *
 * 目录也认（用户裁定「重命名」要用得到文件夹上）：`rename` 对目录是整棵搬走，那是平台语义。
 */
function handleRename(request: HttpServerRequest.HttpServerRequest, root: string, pg: OpenhivePg.Interface) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const payload = yield* bodyOf(request, RenameBody)
    if (Option.isNone(payload)) return badRequest("请求体需要 path 与 name 两个字段")
    const { path: from, name } = payload.value

    if (!usableName(name)) return badRequest(NAME_ALIASED)

    const source = inside(project, from)
    if (source === undefined) return badRequest("源路径越出项目目录")
    if (inGit(project, source)) return badRequest(GIT_LOCKED)

    // `lstat`：链接在它下面**两者皆 false**（实测）⇒ 链接自己落在这句之外，不必另写判据。
    const info = yield* Effect.promise(() => lstat(source).catch(() => undefined))
    if (info === undefined) return badRequest("源不存在")
    if (!info.isFile() && !info.isDirectory()) return badRequest("这里只能重命名普通文件或目录")

    // 源**所在目录**的真身也必须还在项目里：`link/密件.txt` 的末段是普通文件，露馅的是上面那层。
    if (!(yield* realInside(project, dirname(source)))) return badRequest(LINK_ESCAPE)

    // 目标 = **源所在目录** ＋ 新名。目录段由 `dirname(source)` 反推，而不是切 `from` 那个字符串
    // ——后者遇到客户端发来的 `a\b.txt` 会把目标算到项目根，凭空搬一次家。
    // `from` 是项目根本身时 `dirname` 落在项目外，`inside` 当场判越界（项目根不许重命名）。
    const parentRel = relative(project, dirname(source)).replaceAll("\\", "/")
    const target = inside(project, parentRel === "" ? name : `${parentRel}/${name}`)
    if (target === undefined) return badRequest("目标路径越出项目目录")
    if (inGit(project, target)) return badRequest(GIT_LOCKED)

    if (yield* exists(target)) return badRequest("这个位置已经有同名的东西了")

    const failed = yield* attempt(() => rename(source, target))
    if (failed !== undefined) {
      if (errorCode(failed) === "EEXIST") return badRequest("这个位置已经有同名的东西了")
      // 「名字建不出来」与「源在这一瞬间被别人删了」在这一句里分不开 ⇒ 措辞两样都点到。
      if (errorCode(failed) === "ENOENT") return badRequest(`${NAME_UNMAKABLE}，或源已经不在原处`)
      yield* Effect.die(failed)
    }

    yield* 同步材料路径(pg, root, project, source, target)
    return Made(relativePath(project, target))
  })
}

/**
 * 删除（T018）：文件直接删，**目录递归删**（用户 2026-10-10 裁定「支持删文件夹」）。
 *
 * 两道别的出口没有的守卫：
 *
 * ① **项目根不许删**。`inside()` 刻意允许 `rest === ""`（往项目根上放东西是正常操作），
 *    而那一条对**删除**是灾难：`rm(项目根, { recursive: true })` 会把整个项目清空，
 *    而归档、成员、MinIO 备份那些记录都还指着它。判据比的是**解析后的路径**
 *    （`absolute === project`），不是 `from === ""`——`"."` 与 `sub/..` 同样解析成项目根。
 * ② **真身也要在项目里**（`realInside(所在目录)`）。少了它，`link/密件.txt`（`link` 是指向
 *    兄弟项目的 junction）会把**兄弟项目的文件删掉**——`lstat` 看到的末段是普通文件，
 *    露馅的只有上面那一层。
 *
 * `rm` 用 `{ recursive: true, force: false }`：`force: false` 让「不存在」成为**错误**
 * （由上面那句 `lstat` 与下面那句 `ENOENT` 双保险），而不是静默成功。
 * ⚠️ 递归**不跟随**链接：实测 `rm` 一个装着 junction 的目录只 unlink 链接本身、目标一个字节没少
 * （探针③）——本组有一条用例把这个事实钉住。
 */
function handleRemove(request: HttpServerRequest.HttpServerRequest, root: string) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const payload = yield* bodyOf(request, RemoveBody)
    if (Option.isNone(payload)) return badRequest("请求体需要 path")
    const { path: from } = payload.value

    const absolute = inside(project, from)
    if (absolute === undefined) return badRequest("路径越出项目目录")
    if (inGit(project, absolute)) return badRequest(GIT_LOCKED)

    // ① 项目根。**排在名字守卫之前**：`from: ""` 的末段就是空串，先落到名字那条会回错话。
    if (absolute === project) return badRequest(ROOT_UNDELETABLE)

    // 名字守卫这里也要：`rm(P\sub\a:b)` 删掉的是那条**数据流**，而用户以为删了「a:b」。
    if (!usableName(lastName(from))) return badRequest(NAME_ALIASED)

    const info = yield* Effect.promise(() => lstat(absolute).catch(() => undefined))
    if (info === undefined) return badRequest("找不到要删的东西")
    // 链接两者皆 false ⇒ 「删链接」这件事本出口不做（同另外六项：链接不算项目内的条目）。
    if (!info.isFile() && !info.isDirectory()) return badRequest("这里只能删普通文件或目录")

    // ② 真身。
    if (!(yield* realInside(project, dirname(absolute)))) return badRequest(LINK_ESCAPE)

    const failed = yield* attempt(() => rm(absolute, { recursive: true, force: false }))
    if (failed !== undefined) {
      if (errorCode(failed) === "ENOENT") return badRequest("找不到要删的东西")
      yield* Effect.die(failed)
    }

    return Made(relativePath(project, absolute))
  })
}

/**
 * 客户端手上那份原文与盘上现在这份**不是同一份**时那句（2026-10-12，第九个出口）。
 *
 * 说清**三件事**：这份文件变过、我们**没有**覆盖、用户该做什么（关掉重开）。措辞里不出现
 * 「冲突 / 版本 / 合并」这类词——那是工程师的话，而这句要念给不懂代码的民警听。
 */
const STALE = "这份文件在你打开之后被改过（可能有人在别处改过）。为避免覆盖别人的改动，请关掉重新打开再改。"

/**
 * 存盘（2026-10-12 · 用户实报「打开的文件现在不能复制，编辑，修改，和保存」的第三、四步）：
 * 把中栏那个编辑框里的正文写回**项目里已存在的那个文件**。
 *
 * ## 守卫与同族的另外九个出口**逐条同序**
 *
 * `gate` → `inside` → `inGit` → `lstat`（**不是** `stat`）→ `realInside`（同 `handleStat` /
 * `handleDownload` 那一串）。这不是抄一遍：这一层是**唯一**决定「这次写落在盘上哪儿」的地方，
 * 松一档的出口就是别人的旁路（`LEARNINGS #004-01`：数「底层动作被调用的地方」，不是数
 * 「已经有守卫的地方」）。
 *
 * ## 只改**已经存在的普通文件**（两条各自的理由）
 *
 * - **不存在 ⇒ 拒，不顺手建出来**。否则「打开了一个已被别人删掉的文件、按保存」会在盘上
 *   凭空造一个新文件——用户以为在改旧文件，其实造了个新的（而他还看不到这个区别）。
 *   要建新文件是 `create` 那个出口的事。
 * - **最后一段是链接 ⇒ 拒**（`lstat` 而不是 `stat`，同 `handleStat` 那条实测注释）：跟着看
 *   就等于经链接写进另一个文件/项目，而这一层的路径判据看不见那件事。
 *
 * ## 并发：比对 `base`，不同就**拒**，不写、不合并
 *
 * 比对的是「**读口交回来的那份**」：上游 `handlers/file.ts:116` 给客户端的正文是
 * `TextDecoder("utf-8").decode(bytes).trim()`（BOM 被吃、首尾空白被削），所以这里的「现在这份」
 * 必须用**同一套解码**算出来——拿**原始字节**去比会让每个「以换行结尾」的文件都假冲突
 * （`LEARNINGS #006-25`：镜像的边界语义要对齐，不能只对齐主路径）。
 *
 * ## 写回去的是 `信封 ＋ content`，不是 `content`
 *
 * 读口削掉的那圈「信封」（BOM / 首尾空白 / 行尾风格）**是这个文件的形状**，不是噪声：
 * 一次「打开→保存」把整个 .txt 的 CRLF 折成 LF，是别的工具也看得见的改动（git 上是整份 diff）。
 * 故存回去时照原样裹上：BOM 按原样补、行尾按盘上多数派还原、首尾空白原样接回。
 * 代价写在这里：**编辑框里首尾的空行看不见也改不动**（读口本来就削掉了它们）。
 *
 * ## 与 `FileMutation.writeIfUnchanged` 的关系（**刻意不用它**，别以为漏了）
 *
 * `packages/core/src/file-mutation.ts` 里那条做的正是同一个判断（读原文、比对、不同则抛
 * `StaleContentError`），但它在本进程里**拿不到**：`grep -rn "FileMutation" src/` 在
 * `packages/opencode/src` 下**零命中**（只有本文件头那条注释提过它）——用它得把 core 的服务树
 * 整层接进 server，为一次「比一下字节」付一整棵 layer 的代价。**分叉是刻意的**，记在这里。
 *
 * ## 已知不覆盖
 *
 * - **「读现在这份 → 比对 → 写」之间有一瞬空隙**（同「移动的目标已存在」那条：Node 没有
 *   「内容没变才写」的原语）。两个请求同时存同一个文件时，后到的那个可能盖掉先到的。
 *   要真原子得对同一路径串行化——超出本出口的范围，登记为缺口（`#002-02`）。
 * - **只读文件 / 无权限 ⇒ 500**：`EACCES` / `EPERM` 不在 `CLIENT_FAILURES` 里，走 `Effect.die`
 *   （同另外七个出口的口径）。民警遇到的是「保存失败」，而服务端日志里那句才是真相。
 */
function handleWrite(request: HttpServerRequest.HttpServerRequest, root: string) {
  return Effect.gen(function* () {
    const project = yield* gate(request, root)
    if (typeof project !== "string") return project

    const payload = yield* bodyOf(request, WriteBody)
    if (Option.isNone(payload)) return badRequest("请求体需要 path、content、base 三个字符串")
    const { path: 路径, content, base } = payload.value

    const target = inside(project, 路径)
    if (target === undefined) return badRequest("路径越出项目目录")
    if (inGit(project, target)) return badRequest(GIT_LOCKED)
    // `.hgraph` 有**唯一写入者**（`/openhive/hgraph/ops`）：从这里改正文会绕过版本 CAS 与
    // 写前全量校验，把「两人同时编辑」变回静默覆盖。契约 hgraph-ops §6 明写本口对关系图只读。
    // 后缀按小写比（与 `hgraph-ops.ts` 的后缀闸同一口径：win32 上 `.HGRAPH` 是同一个文件）。
    if (basename(target).toLowerCase().endsWith(".hgraph")) {
      return badRequest("只能改关系图文件（.hgraph）", "HGRAPH_READONLY")
    }

    const info = yield* Effect.promise(() => lstat(target).catch(() => undefined))
    if (info === undefined) return badRequest("文件不存在")
    if (!info.isFile()) return badRequest("这里只能改普通文件")
    if (!(yield* realInside(project, dirname(target)))) return badRequest(LINK_ESCAPE)

    const 原始 = yield* Effect.promise(() => readFile(target).catch(() => undefined))
    if (原始 === undefined) return badRequest("文件读不出来")

    // 与读口**同一套解码**（见上面那条注释）：畸形 UTF-8 落到替换字符上，对不上 `base` ⇒ 拒。
    const 文本 = new TextDecoder("utf-8").decode(原始)
    if (文本.trim() !== base) return badRequest(STALE, "STALE")

    // 「信封」＝ 读口削掉、而这次要原样裹回去的那一圈。
    const 去头 = 文本.trimStart()
    const 头 = 文本.slice(0, 文本.length - 去头.length)
    const 尾 = 去头.slice(去头.trimEnd().length)
    const 有BOM = 原始[0] === 0xef && 原始[1] === 0xbb && 原始[2] === 0xbf
    const crlf数 = (文本.match(/\r\n/g) ?? []).length
    const 裸lf数 = (文本.match(/\n/g) ?? []).length - crlf数
    // `content.trim()`：与读口对齐（编辑框里首尾的空行本来就是它削掉的，见上面那条代价）。
    const 正文 = content.trim()
    // ⚠️ BOM 用转义写（"\ufeff"）：不敲字面字符——不可见字符进源码，下一个人 diff 时只会看到一个空格。
    const BOM字符 = "\ufeff"
    const 落盘 = (有BOM ? BOM字符 : "") + 头 + (crlf数 > 裸lf数 ? 正文.replace(/\r?\n/g, "\r\n") : 正文) + 尾

    const failed = yield* attempt(() => writeFile(target, 落盘, "utf8"))
    if (failed !== undefined) yield* Effect.die(failed)

    // ⚠️ `落盘.trim()` 与读口同一套解码（`handlers/file.ts` 的 `text.value.trim()`）：
    // BOM 与首尾空白都被吃掉、CRLF 原样留着。客户端下一次拿它当 `base` 才对得上。
    return Made(relativePath(project, target), 落盘.trim())
  })
}

/**
 * `Content-Disposition` 的文件名。**两份**（RFC 6266）：ASCII 兜底 ＋ `filename*` 的 UTF-8 版。
 *
 * 中文名靠后者：`filename="中文.txt"` 里的字节不是合法 `token`，各家浏览器的处理不一致，
 * 而民警的文件名**绝大多数是中文**——这不是细节。
 *
 * ⚠️ **先清洗再拼**：头值里出现裸 `"` / `\` / CR / LF 会**破坏头**（CRLF 注入让响应头被拆开）。
 * `encodeURIComponent` 本身会把 CR/LF 编码掉，所以 `filename*` 那一侧是安全的；
 * 危险的是 ASCII 那一侧——把非可打印字符与 `"` `\` 一起换成 `_`。
 */
function disposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_")
  // `encodeURIComponent` 会漏掉 `!'()*`——它们不是 RFC 5987 的 `attr-char`，补上。
  const utf8 = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}
