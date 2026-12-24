/**
 * 「未入库 → 一键入库并提交」的登记表单（2026-11-01，设计 §4.3）。
 *
 * ## 只收表单这一半，请求在接线层
 *
 * 与 `file-create-dialog.tsx` 同一条分工：表单只管**问清楚、校验、交出去**；
 * 「先建草稿、再提交」两次 HTTP 与成功后的 toast / 刷新由 `workspace-entry.tsx` 决定。
 * 好处是组件测试离线：这层不碰 `fetch`。
 *
 * ## 功能描述必填，不是洁癖
 *
 * `auth.asset` 有 `CHECK (btrim(description) <> '')`（2026-11-01 实现期裁定）：空串在真库上
 * 根本存不进去。SKILL.md 没有 description 时，用户必须在这里补一句——否则一键入库会以
 * 一条看不懂的 400 收场。
 *
 * ## 可见范围没有「部门」输入框
 *
 * 设计 §4.3 列了「部门」，但 `POST /openhive/assets/draft` **不读** body 里的 department：
 * 它用登录者档案里的部门（`取部门()`）。再放一个输入框就是给用户一个改不动东西的假控件。
 *
 * ## `skillPath` 来自条目，不从 location 反推
 *
 * 沙箱根与 `<userId>` 目录布局只有服务端知道（`#010-04`）；Task 6.5 已让内核条目透传
 * 相对路径。缺席 = 服务端算不出来 ⇒ 表单不假装能提交。
 *
 * ## 站点技能（029 FR-006）
 *
 * 复用同一张表单：类型选「站点技能」时，源目录由用户填项目内相对路径（前端只校验非空，
 * 目录边界、符号链接真身与 7 字段 frontmatter 仍由服务端在复制前校验），提交带
 * `type: "site_skill"`。普通技能不传 `type`、仍用条目透传的 `skillPath`，流程不变。
 */
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogV2, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { TextareaV2 } from "@opencode-ai/ui/v2/textarea-v2"
import { TextInputV2 } from "@opencode-ai/ui/v2/text-input-v2"
import {
  ASSET_VISIBILITIES,
  ASSET_VISIBILITY_LABELS,
  type AssetVisibility,
} from "@opencode-ai/asset-service/metadata"
import { For, Show, createSignal, type JSX } from "solid-js"
import type { AssetCategoryRow } from "@/ai-assets/category-api"
import type { 入库入参, 入库资产类型 } from "./capability-action-api"
import type { 自带条目 } from "./capability-source"

/**
 * 站点技能的手动提交入口条（029 FR-006）。
 *
 * 站点技能不参与内核普通技能扫描，没有可预填的本地条目；面板上的「提交站点技能」
 * 交这一条给宿主，宿主沿用同一个 `onCreateAndSubmit` 打开本弹窗。源目录由用户在
 * 表单里填写（项目内相对路径），不新建在线编辑器。
 */
export interface 站点技能提交入口条 {
  readonly kind: "site_skill"
  readonly name: string
}

export type 提交入口条 = 自带条目 | 站点技能提交入口条

/**
 * `onConfirm` 的回话：
 * - `undefined`：成功，关闭弹窗；
 * - `string`：失败且没有可重试的草稿，错误就地显示；
 * - `{ error, assetId }`：第一段已建草稿、第二段提交失败；弹窗保留并锁定为「重试提交」，
 *   下一次确认只调 `onConfirm(input, { existingAssetId })`，不重复建草稿（I-3 修复）。
 */
export type 提交结果 =
  | string
  | { readonly error: string; readonly assetId: string }
  | undefined

export interface 提交重试选项 {
  readonly existingAssetId: string
}

export interface CapabilitySubmitDialogProps {
  /** 要提交的入口：未入库技能（预填名称/描述/目录）或站点技能手动入口。 */
  readonly 条: 提交入口条
  readonly projectId: string
  /** 管理员维护的启用分类（`GET /openhive/categories`）。 */
  readonly categories: readonly AssetCategoryRow[]
  /**
   * 分类接口最近一次的失败原因；`undefined` = 这次没报错。
   *
   * 只有 `rows` 是分不出「读不到」与「确实为空」的：两者都是 `[]`。失败原因在这里，
   * 表单据此说「暂时读不到」——**不把故障说成配置问题**（`#002-02`）。
   */
  readonly categoriesError?: string
  /**
   * 分类是否已经有过一次结论（成功或失败都算）。`false` = 首屏还没回来（「正在读取」）。
   *
   * 省略 = 调用方不提供加载态：按「已读完」处理，保住裸挂（组件测试 / 别的宿主）的旧行为。
   */
  readonly categoriesLoaded?: boolean
  /** 「暂时读不到分类」那颗重试的接线；省略 = 不画按钮（宿主管不了取数，就不放假按钮）。 */
  readonly onRetryCategories?: () => void
  /**
   * 回话约定（与 `FileCreateDialog.onConfirm` 同形）：**回一句字符串 = 没办成**，
   * 那句话就地显示、弹窗不关；`{ error, assetId }` = 草稿已建、提交失败，可原地重试；
   * `undefined` / `void` = 收工（弹窗关掉）。
   */
  readonly onConfirm: (
    输入: 入库入参,
    选项?: 提交重试选项,
  ) => 提交结果 | Promise<提交结果>
}

export function CapabilitySubmitDialog(props: CapabilitySubmitDialogProps): JSX.Element {
  const dialog = useDialog()
  const 是站点入口 = () => props.条.kind === "site_skill"
  const [类型, set类型] = createSignal<入库资产类型>(是站点入口() ? "site_skill" : "skill")
  /** 站点技能源目录（项目内相对路径）；普通技能不使用这个输入框。 */
  const [源目录, set源目录] = createSignal("")
  const [名称, set名称] = createSignal(props.条.name)
  const [描述, set描述] = createSignal(props.条.kind === "local" ? (props.条.description ?? "") : "")
  /** 用户动过描述框之后才报「不能为空」——一打开就红是噪音。 */
  const [描述动过, set描述动过] = createSignal(false)
  const [分类, set分类] = createSignal("")
  const [可见, set可见] = createSignal("")
  /** 上一次没办成的那句话；用户一动任一字段就清掉。 */
  const [失败话, set失败话] = createSignal<string | undefined>()
  /** 第一段已建好的草稿 id：非空时表单只重试提交审核，不再重复建草稿。 */
  const [待重试草稿, set待重试草稿] = createSignal<string | undefined>()
  const [忙, set忙] = createSignal(false)

  const 是站点技能 = () => 类型() === "site_skill"
  const 技能目录 = () => (props.条.kind === "local" ? props.条.skillPath : undefined)
  /**
   * 实际要交给服务端的 skillPath：
   * - 站点技能：表单里填的项目内相对源目录（只做非空校验，边界/格式仍由服务端把关）；
   * - 普通技能：沿用条目透传的 skillPath，普通流程不变。
   */
  const 有效目录 = () => {
    if (是站点技能()) {
      const 路径 = 源目录().trim()
      return 路径 === "" ? undefined : 路径
    }
    return 技能目录()
  }
  const 描述空 = () => 描述().trim() === ""
  /**
   * 分类下拉的三种「没有选项」（2026-11-01 最终修复轮）。
   *
   * 只看 `categories.length === 0` 会把「首屏还没回来」「接口 500 / 断网」和「管理员真的
   * 一个都没启用」说成同一句话，还叫人去找管理员。三态分开：加载中 / 读不到（可重试）/
   * 确实为空——三种要用户做的事完全不同。
   */
  const 分类已读 = () => props.categoriesLoaded ?? true
  const 分类读不到 = () => props.categories.length === 0 && props.categoriesError !== undefined
  const 分类加载中 = () => props.categories.length === 0 && !分类读不到() && !分类已读()
  /** 三个必填（名称 / 描述 / 分类 / 可见范围）＋ 一个前提（skillPath）全部满足才交得出去。 */
  const 能交 = () =>
    有效目录() !== undefined && 名称().trim() !== "" && !描述空() && 分类() !== "" && 可见() !== "" && !忙()

  const 清错误 = () => set失败话(undefined)

  async function 确定() {
    const 路径 = 有效目录()
    if (路径 === undefined || !能交()) return
    set忙(true)
    let 回话: 提交结果
    try {
      const 草稿编号 = 待重试草稿()
      回话 = await props.onConfirm(
        {
          // 普通技能保持既有请求契约（不传 type，服务端默认 skill）。
          ...(是站点技能() ? { type: "site_skill" as const } : {}),
          projectId: props.projectId,
          skillPath: 路径,
          name: 名称().trim(),
          description: 描述().trim(),
          category: 分类(),
          visibility: 可见(),
        },
        草稿编号 === undefined ? undefined : { existingAssetId: 草稿编号 },
      )
    } catch (err) {
      // 抛错 = 我们这边坏了：关掉弹窗，别让用户对着一个「填好了却没反应」的框。
      dialog.close()
      throw err
    } finally {
      set忙(false)
    }
    if (typeof 回话 === "object" && 回话 !== null) {
      set待重试草稿(回话.assetId)
      set失败话(回话.error)
      return
    }
    if (typeof 回话 === "string") {
      set失败话(回话)
      return
    }
    dialog.close()
  }

  // `fit`：容器默认写死 `height: 368px`（`dialog-v2.css:24`），而这个表单 6 个字段 ＋ 提示语
  // 本来就装不下——真浏览器实测「谁能用」底 637 > 容器底 616，`dialog-body{overflow:hidden}`
  // 又让它滚不动，用户根本选不到。`fit` 把高度交还给内容（用户拖高描述框时弹窗跟着长）。
  // `max-h`：拖高没有上限，超过视口就得封顶，否则头尾都跑到屏幕外；封顶后由 body 自己滚。
  return (
    <DialogV2 fit containerClass="max-h-[calc(100vh-2rem)]" class="w-[min(28rem,calc(100vw-3rem))]">
      <form
        data-slot="capability-submit-dialog"
        class="contents"
        onSubmit={(event) => {
          event.preventDefault()
          void 确定()
        }}
      >
        <DialogHeader>
          <DialogTitle>登记并提交审核</DialogTitle>
        </DialogHeader>
        {/* `!overflow-y-auto`：`[data-slot="dialog-body"]` 自带 `overflow: hidden`（不带 @layer），
            普通 utility 压不过；封顶到视口高度后，多出来的部分靠这里滚。 */}
        <DialogBody class="flex w-full flex-col gap-3 px-4 pt-4 pb-2 !overflow-y-auto">
          <label class="flex flex-col gap-1">
            <span class="text-[12px] text-v2-text-text-muted">类型</span>
            <select
              data-slot="capability-submit-type"
              aria-label="资产类型"
              disabled={忙() || 待重试草稿() !== undefined || 是站点入口()}
              value={类型()}
              onChange={(event) => {
                set类型(event.currentTarget.value === "site_skill" ? "site_skill" : "skill")
                清错误()
              }}
              class="h-8 rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-layer-02 px-2 text-[13px] text-v2-text-text-base"
            >
              <option value="skill" disabled={是站点入口()}>
                技能
              </option>
              <option value="site_skill">站点技能</option>
            </select>
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[12px] text-v2-text-text-muted">名称</span>
            <TextInputV2
              autofocus
              appearance="large"
              class="!w-full"
              name="capability-submit-name"
              aria-label="技能名称"
              value={名称()}
              onInput={(event) => {
                set名称(event.currentTarget.value)
                清错误()
              }}
            />
          </label>

          {/* 站点技能源目录：作者在项目内准备的相对目录（内含 SKILL.md）。只校验非空；
              目录边界、符号链接真身与 7 字段 frontmatter 由服务端在复制前校验。 */}
          <Show when={是站点技能()}>
            <label class="flex flex-col gap-1">
              <span class="text-[12px] text-v2-text-text-muted">源目录（项目内相对路径）</span>
              <TextInputV2
                appearance="large"
                class="!w-full"
                name="capability-submit-skill-path"
                aria-label="站点技能源目录"
                placeholder="例如：站点技能/jingzong"
                value={源目录()}
                onInput={(event) => {
                  set源目录(event.currentTarget.value)
                  清错误()
                }}
              />
              <p data-slot="capability-submit-skill-path-hint" class="text-[11px] text-v2-text-text-muted">
                填项目内相对目录；目录中需包含 SKILL.md（7 字段 frontmatter）
              </p>
            </label>
          </Show>

          <div class="flex flex-col gap-1">
            <span class="text-[12px] text-v2-text-text-muted">功能描述（必填）</span>
            <TextareaV2
              class="!w-full"
              name="capability-submit-description"
              aria-label="功能描述"
              rows={3}
              invalid={描述动过() && 描述空()}
              value={描述()}
              onInput={(event) => {
                set描述(event.currentTarget.value)
                set描述动过(true)
                清错误()
              }}
            />
            <p data-slot="capability-submit-description-hint" class="text-[11px] text-v2-text-text-muted">
              必填：空描述在库里存不进去
            </p>
            <Show when={描述动过() && 描述空()}>
              <p data-slot="capability-submit-description-error" class="text-[11px] text-v2-state-fg-danger">
                功能描述不能为空
              </p>
            </Show>
          </div>

          <label class="flex flex-col gap-1">
            <span class="text-[12px] text-v2-text-text-muted">分类</span>
            <select
              data-slot="capability-submit-category"
              aria-label="分类"
              disabled={忙()}
              value={分类()}
              onChange={(event) => {
                set分类(event.currentTarget.value)
                清错误()
              }}
              class="h-8 rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-layer-02 px-2 text-[13px] text-v2-text-text-base"
            >
              <option value="">请选择分类</option>
              <For each={props.categories}>{(行) => <option value={行.id}>{行.name}</option>}</For>
            </select>
            {/* 读不到不是配置问题：说清楚、给重试，别让人白跑一趟找管理员。 */}
            <Show when={分类读不到()}>
              <p data-slot="capability-submit-category-error" class="text-[11px] text-v2-state-fg-warning">
                暂时读不到分类：{props.categoriesError}
                <Show when={props.onRetryCategories}>
                  <button
                    type="button"
                    data-slot="capability-submit-category-retry"
                    class="ml-1 cursor-pointer rounded-[4px] px-1 text-[11px] text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover"
                    onClick={() => props.onRetryCategories?.()}
                  >
                    重试
                  </button>
                </Show>
              </p>
            </Show>
            <Show when={分类加载中()}>
              <p data-slot="capability-submit-category-loading" class="text-[11px] text-v2-text-text-muted">
                正在读取分类…
              </p>
            </Show>
            <Show when={props.categories.length === 0 && !分类读不到() && !分类加载中()}>
              <p data-slot="capability-submit-no-category" class="text-[11px] text-v2-text-text-muted">
                还没有可选的分类；请联系管理员在治理后台启用分类后再提交。
              </p>
            </Show>
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[12px] text-v2-text-text-muted">谁能用</span>
            <select
              data-slot="capability-submit-visibility"
              aria-label="可见范围"
              disabled={忙()}
              value={可见()}
              onChange={(event) => {
                set可见(event.currentTarget.value)
                清错误()
              }}
              class="h-8 rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-layer-02 px-2 text-[13px] text-v2-text-text-base"
            >
              <option value="">请选择可见范围</option>
              <For each={ASSET_VISIBILITIES}>
                {(值: AssetVisibility) => <option value={值}>{ASSET_VISIBILITY_LABELS[值]}</option>}
              </For>
            </select>
          </label>
          {/* 部门不是这个表单能改的字段：端点不读 body.department，部门取自登录者档案
              （`取部门()`）。给一句只读说明，别放一个改了也没用的输入框。 */}
          <Show when={可见() === "department"}>
            <p data-slot="capability-submit-department-note" class="text-[11px] text-v2-text-text-muted">
              部门可见时使用你账号档案中的部门；档案里没有部门会被拒绝
            </p>
          </Show>

          {/* 服务端算不出 skillPath ⇒ 接口必填项拿不到，不猜、也不放一颗点了必然失败的按钮。
              站点技能改用上面的源目录输入，不走这条。 */}
          <Show when={!是站点技能()}>
            <Show when={技能目录() === undefined}>
              <p data-slot="capability-submit-no-path" class="text-[12px] text-v2-state-fg-warning">
                未能确定技能目录，暂时无法提交（服务端没有报告它的相对路径）。
              </p>
            </Show>
            <Show when={技能目录()}>
              {(路径) => <p class="min-w-0 truncate text-[11px] text-v2-text-text-muted">技能目录：{路径()}</p>}
            </Show>
          </Show>

          <Show when={待重试草稿()}>
            <p data-slot="capability-submit-retry-note" class="text-[11px] text-v2-text-text-muted">
              草稿已入库，当前按钮只重试提交审核；如需修改内容请取消后重新提交。
            </p>
          </Show>
          <Show when={失败话()}>
            {(话) => (
              <p data-slot="capability-submit-error" role="alert" class="text-[13px] text-v2-state-fg-danger">
                {话()}
              </p>
            )}
          </Show>
        </DialogBody>
        <DialogFooter>
          <ButtonV2 data-slot="capability-submit-cancel" type="button" variant="neutral" onClick={() => dialog.close()}>
            取消
          </ButtonV2>
          <ButtonV2
            data-slot="capability-submit-ok"
            type="submit"
            variant={忙() ? "loading" : "contrast"}
            disabled={!能交()}
          >
            {待重试草稿() === undefined ? "提交审核" : "重试提交"}
          </ButtonV2>
        </DialogFooter>
      </form>
    </DialogV2>
  )
}
