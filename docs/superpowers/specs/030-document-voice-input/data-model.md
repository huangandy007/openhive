# Data Model · .md / .txt 文档编辑语音输入（030）

- 日期：2026-12-25
- 范围：仅前端内存态；**无数据库表、无持久化存储、无后端契约变更**。
- 状态/字段命名与实现保持一致；界面文案由 i18n key 给出，不在数据模型里存中文副本。

## 1. 实体总览

```text
文档路径 path ──1:1──> VoiceDraft（内存 Map）
                          ├─ text: string
                          ├─ proofread.status: VoiceProofreadStatus
                          └─ proofreadToken: number（按路径共享代次；store 级 Map）

页面（浏览器标签页）
  ├─ VoiceCaptureOwner（全局唯一，协调器持有）
  ├─ VoiceModelSource（右栏登记 + 最近成功解析回退；换项目/卸载清空）
  ├─ VoicePanelPrefs（全局一份界面偏好，仅数值）
  └─ 多个 DocumentVoice 实例（每个编辑视图一个）
        ├─ 状态机由 createVoiceController 提供（VoiceState）
        ├─ 本地 panelOpen: boolean（不跨挂载保留）
        └─ ownerId = "document:<path>#<实例序号>"

RichtextView
  ├─ draft-store（既有：正文/选区/保存状态）
  ├─ 上次选区: { start, end } | undefined（视图本地记忆）
  └─ DocumentInsertTarget（取框/解析选区/写入/改草稿）
```

## 2. VoiceDraft（按文档路径）

| 字段 | 类型 | 说明 |
|---|---|---|
| `path` | `string`（Map key） | 与 `RichtextView` 的 `props.path` 同源；路径相同即共享（分屏两视图共享草稿） |
| `text` | `string` | 语音文本框当前全部文字；仅 final 追加与人工编辑可改；不写项目文件/持久化 |
| `proofread.status` | `VoiceProofreadStatus` | 校对状态（见 §2.2） |
| `proofread.progress` | `{ done: number; total: number } \| undefined` | 长文本分段校对进度；仅 `checking` 时出现，终态清掉 |

### 2.1 校验与规则

- `text` 默认 `""`；码点数 `N = Array.from(text).length`（Unicode 码点，含空白与换行；emoji 计 1）。
- 草稿存在判定：`text !== ""`；空串即无待插入草稿（入口恢复「🎤 语音输入」）。
- 普通人工编辑、追加 final 都不做 `trim`；校对输入判空使用 `text.trim() === ""`。
- 草稿不持久化：页面刷新即无；不写 `localStorage` / `IndexedDB` / 项目文件。
- 项目切换 / 工作区卸载：`清空全部语音草稿()`（同时清路径代次映射），避免串项目或换人残留。
- 按路径校对代次：`取校对代次(path)` / `推进校对代次(path)`。全局计数单调递增；`清空全部语音草稿()` 清路径映射但不回拨全局计数（旧令牌永不与新令牌碰撞）；同路径分屏的两个控制器共享代次，一方作废即双方旧回包失效。

### 2.2 VoiceProofreadStatus 状态

| 状态 | 含义 | UI 文案（zh） |
|---|---|---|
| `idle` | 未校对 / 无状态（初值，也是编辑、清空、重录、取消在途校对后的归位） | 不显示状态条 |
| `checking` | 已发起校对请求，等待结果；长文本分段时带 `progress` | 正在校对… / 正在校对…（done/total 段） |
| `corrected` | 校对返回修改且已替换全文 | 已校对 |
| `skipped` | 返回无需改动（`corrected=false` 或结果与原文相同） | 校对已跳过 |
| `failed` | 请求失败/超时，或结果为空/仅空白 | 校对未完成，已保留原文 |
| `unavailable` | 未能解析到校对模型（未发请求） | 未校对：未选择模型，已保留原文 |

### 2.3 状态迁移

```text
idle ──(自然收尾: 文本 trim 非空 && 有模型)──> checking
idle ──(自然收尾: 文本 trim 非空 && 无模型)──> unavailable
idle ──(自然收尾: 文本 trim 为空)──> idle（不发请求、不显示状态）

checking ──(结果 ok && 非空 && corrected && text != snapshot)──> corrected（替换 text）
checking ──(结果 ok && 非空 && (!corrected || text == snapshot))──> skipped
checking ──(请求失败/超时 || 结果 text.trim()=="")──> failed
checking ──(用户编辑 / 清空 / 重新开始录音 / 插入取消 / 切换文档 / 卸载)──> idle（旧结果作废）

corrected / skipped / failed / unavailable ──(用户编辑)──> idle
corrected / skipped / failed / unavailable ──(重新开始录音)──> idle
corrected / skipped / failed / unavailable ──(清空)──> idle
corrected / skipped / failed / unavailable ──(插入成功)──> 草稿删除（无状态）
corrected / skipped / failed / unavailable ──(切换/卸载)──> 保留原状态
checking ──(切换/卸载)──> idle（保留文本）
```

> 说明：设计文档 §4.5 曾写「编辑但未取消时记 skipped」，与澄清 Q5 / spec FR-011 的「重置未校对」冲突，本模型按**澄清后 spec**执行：全文单次校对期间编辑 → `idle`。
> 切换/卸载仅取消在途校对（`checking → idle`）；已完成状态（`corrected/skipped/failed/unavailable`）不被破坏则随草稿保留（FR-016）。
> 竞态判据使用按路径共享代次（§2.1）：任何实例推进该路径代次后，其他实例的在途回包一律丢弃。
>
> ### 长文本分段校对（2026-12-26 优化）
>
> - `text.length <= 600`：沿用全文单次校对（代次 + 快照保护）。
> - `text.length > 600`：按段落/句子边界切成 ≤500 字的连续分段，每段带各 ≤120 字前后文，最多 3 路并发；每段独立请求、独立失败回退。
> - 进度写入 `proofread.progress = { done, total }`，每段落定后推进；终态清掉 `progress`。
> - 分段任务记录原始分段坐标与已应用替换；回包按「任务身份 + 路径代次 + 当前文本中片段定位」校验后落回，用户编辑某段只丢弃该段旧回包，未改段仍可落地；清空/重录/取消/切换/卸载/插入仍作废整个任务。
> - 后端校对接口仅新增可选 `contextBefore` / `contextAfter`，只进提示、不参与编辑落点，旧调用方不变。

## 3. VoicePanelPrefs（当前浏览器会话，不持久化）

| 字段 | 默认 | 范围 | 步进/说明 |
|---|---|---|---|
| `height`（px） | 120 | 64 – 50vh | 原生纵向拖动；超过上限按 `max(64, floor(innerHeight * 0.5))` 收；下限 64 |
| `fontSize`（px） | 14 | 12 – 24 | `A-`/`A+` 每次 ±2；到边界按钮禁用 |

- 模块级信号，跨文档/组件重挂保留；**不写 localStorage**；测试提供重置函数。
- 仅数值，不含任何文档/语音正文。
- `ResizeObserver` 写回高度偏好时的视口钳制守卫：实测高度顶在视口 50vh 上限（`>= 视口上限 - 1`）且已存偏好更大 ⇒ 判定为视口缩小导致 CSS `max-h-[50vh]` 钳低，不写回偏好；用户真实拖动（含拖到上限）仍写回。

## 4. VoiceCaptureOwner（单路采集）

- 协调器状态：`activeOwner: string | undefined`。
- 取值：
  - 右栏：`"prompt#<n>"`（模块级实例计数，每实例唯一；同页多实例互斥、卸载只释放自己的锁）
  - 文档：`"document:<path>#<实例序号>"`（实例序号模块级递增，确保同路径分屏也不可同时持有）
- 迁移：

```text
none ──tryAcquire(owner)──> owner
owner ──tryAcquire(other)──> 拒绝（返回 false，不改变 owner，不发起 getUserMedia）
owner ──tryAcquire(same)──> true（幂等）
owner ──release(owner)──> none
owner ──release(other)──> 无操作
```

- 获取时机：点击开始录音时（在调用 controller.toggle 之前）；持有覆盖 `requesting_permission` / `connecting` / `recording` / `finalizing`。
- 释放时机：自然收尾到 `idle`、预览取消、错误（`error` 或 `idle` 失败落点）、清空不释放（仍在录音则继续）、卸载、切预览、切换文档、切换会话（右栏既有取消路径）。
- `blocked(owner) = activeOwner !== undefined && activeOwner !== owner`；被阻止方不调用 `getUserMedia`。
- 校对阶段不占用 owner。

## 5. DocumentVoiceController 状态

- 直接复用 `VoiceState`（`VoicePhase = idle | requesting_permission | connecting | recording | finalizing | error`）作为采集阶段；通过 `VoiceController` 的 `onStateChange` 同步。
- 控制器自有逻辑状态：
  - `pendingFinals: string[]` + 响应式 `待定稿数`：输入法组合期间收到的 final；`compositionend` 按序追加；组合态与待定稿数都通过 `composing()` / `canInsert()` 暴露，供插入按钮禁用与 `insert()` 守卫。
  - 路径校对代次：经 store 的 `proofreadToken(path)` / `bumpProofreadToken(path)` 按路径共享；编辑/清空/重录/取消/生命周期/卸载/插入均推进；回包时比对，过期丢弃（替代旧的实例内 `proofreadGen`）。
  - `proofreadSnapshot: string`：发起校对时文本框全文；回包落地前再次核对。
  - `suppressProofread: boolean`：取消/预览/生命周期/错误路径抑制自然收尾触发。
  - `needProofread: boolean`：自然收尾已发生但还在等待组合队列清空时，待 flush 后触发一次。
  - `ownerId`：本实例采集权标识。

### 5.1 录音阶段与 UI 映射

| `phase` | 面板顶部 | 话筒按钮 | 插入按钮 |
|---|---|---|---|
| `idle` | 校对状态条（若 status≠idle），否则无 | 开始录音（被占用则禁用+提示） | 文本非空且 `canInsert()` 为真时可用；`checking` 点击会取消校对再插；输入法组合中/待定稿未冲刷禁用 |
| `requesting_permission` / `connecting` | 无（或保持校对条） | 开始录音（toggle 无操作，防重入） | **禁用**（采集忙碌：插入会清草稿/收起面板，随后麦克风启动造成隐藏录音） |
| `recording` | 预览条 `VoicePreviewStrip` | 停止录音（`aria-pressed=true`） | 禁用（采集忙碌） |
| `finalizing` | 预览条（显示「正在完成…」，stable/volatile 置空） | 正在完成…（禁用） | 禁用（采集忙碌） |
| `error` | 校对状态条（若有） | 开始录音（点击先 dismiss 再启动，受互斥约束） | 按文本/`canInsert()` |

- 预览条与校对状态条**互斥**：`recording/finalizing` 只渲染预览条；其余阶段才渲染校对状态条。
- 面板展开状态 `panelOpen` 为视图本地信号：切换文档/卸载后丢失（回到收起入口）；插入成功显式收起；清空/取消不收起。

## 6. DocumentInsertTarget（正文插入目标）

- 输入：`text`（文本框全部内容）、`textarea` 引用、当前 `draft-store` 草稿。
- 选区解析（优先级）：

| 条件 | 使用选区 |
|---|---|
| 正文 textarea 聚焦（`document.activeElement === 框`） | 当前 `selectionStart/End` |
| 焦点在按钮/别处，且记忆过选区 | 「上次选区」（含仅经 `selectionchange` 移动、在失焦时记录的光标） |
| 从未定位过（无当前也无上次） | 聚焦正文，折叠选区放到末尾 `{ len, len }` |

> 「上次选区」在 `onSelect` / `onInput` / 工具栏 `落结论` / 插入成功后更新，并在正文
> `onBlur` 时记录当前光标并同步 `draft-store` 的 `selection`（真实 Chromium 点击光标/方向键/
> `Ctrl+Home/End` 只触发 `selectionchange`，不触发 `select`；失焦是去点语音入口的必经点）。

- 插入结果：成功 ⇒ 新正文 + 选区移动到插入文本末尾（`start + text.length`）；返回 `true`。
- 写入路径：`execCommand("insertText")` 成功优先；但仅在返回 true 且 `框.value === 期望值` 时算成功（防谎报成功）；否则 `setRangeText` 回退并再次校验值，仍不匹配返回 `false`（不擅动选区）；随后 `改草稿(path, value, newSelection)`（触发脏状态、自动保存、冲突检测）；更新「上次选区」。
- 失败条件：无 textarea / 非编辑态 / 无草稿 / 写入异常 / 值未变为期望文本；返回 `false`（调用方保留草稿与面板，toast `voice.error.insertFailed`）。
- 冲突态：`改草稿` 在 `status === "conflict"` 时仍更新正文，但保持 `conflict` 与提示，不静默覆盖盘上版本。
- 撤销：`execCommand` 路径保留浏览器原生撤销栈；插入后语音草稿已清空（按 FR-015/Edge Cases，撤销不恢复语音草稿）。

## 7. 生命周期事件 → 动作

| 事件 | 录音 | 在途校对 | 已累计草稿 | 面板 | 采集权 |
|---|---|---|---|---|---|
| **分屏变化 / 所在栏被隐藏**（右栏收起时节点仍在、`display:none`，**不卸载**） | 取消，丢弃未定稿/组合队列 | 取消，`checking→idle` | 保留 | 收起 | 释放 |
| 切换文档 / 切 Tab（视图卸载或路径变化） | 取消，丢弃未定稿/组合队列 | 取消，`checking→idle` | 按路径保留 | 收起（本地状态销毁） | 释放 |
| 切回预览（保存成功后 `改着()` 变 false） | 取消 | 取消，`checking→idle` | 保留 | 收起 | 释放 |
| 组件卸载 | 取消 | 取消，`checking→idle` | 保留 | — | 释放 |
| 页面刷新 | — | — | 全部丢失（内存） | — | — |
| 换项目 / 工作区卸载 | 取消 | 取消 | 清空全部 + 清空模型来源 | 收起 | 释放 |
| 插入成功 | —（禁用） | 已取消 | 删除当前路径 | 收起 | — |
| 插入失败 | — | 已取消（`checking→idle`） | 保留 | 保持展开 | — |
| 插入被拒（采集忙碌/空文本/IME 组合或待定稿） | — | 不涉及（`checking` 未变） | 保留（含待定稿） | 保持展开 | — |
| 清空 | 继续录音 | 取消，`checking→idle` | 当前路径删除 | 保持展开 | 保留 |
| 预览条取消 | 取消当前会话 | 不涉及（录音前已清） | 已入文本框的 final 保留；组合队列丢弃 | 保持展开 | 释放 |
| 自然收尾 `finalizing→idle` | 结束 | 待组合队列清空后对全文发起校对 | 保留 | 保持展开 | 释放 |

## 8. 隐私边界

- 音频只经既有同源 `/stt/ws/transcribe`（控制器/协议不变）。
- 校对只发送 `VoiceDraft.text` 全文到 `/openhive/voice/proofread`；不附带文档正文、文件路径或会话上下文。
- `VoiceDraft` 仅内存；无 localStorage / IndexedDB / 项目文件写入；页面刷新即失。
- 只有用户点击「插入」且 `改草稿` 成功后才进入文档正文与项目保存链路。
