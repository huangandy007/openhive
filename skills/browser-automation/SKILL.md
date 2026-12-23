---
name: browser-automation
description: 操作已接入本机浏览器的内网业务系统时使用：先按系统加载 site skill，再读页面快照执行只读/可逆填写；写操作必须经用户写前确认卡；认证或结构异常时停下交人。
---

# 内网系统浏览器自动化（browser-automation）

只操作用户终端已登录的浏览器页面；不碰本地文件、其他软件、桌面；不代填、不绕过登录/验证码/人脸/语音/UKey。

## 何时使用
- 用户要求查看某个 URL、或读取本机浏览器里已打开/指定的网页（公网或内网均可）时：**优先使用本机浏览器工具（`open_page` / `read_page` 等），不要先用 `webfetch`**；`webfetch` 超时或抓取失败时也改用本机浏览器。
- 用户要求在已接入的内网业务系统里查询、翻页、读表、填表、保存、提交或删除记录时。
- 本机浏览器未接入或页面未登录：提示用户先完成接入或由本人完成登录，不猜地址、不模拟登录。

## 执行前先加载系统指引
1. 判断目标类别：用户给的是一个网址 / 任意网页，还是 `list_systems` 里配置了站点技能的内网业务系统。
2. **内网业务系统**：
   - 不知道目标系统 id：先调 `list_systems` 查看可用系统。
   - 执行任何操作前，必须先调 `get_site_skill` 读取该系统 site skill 原文，按其入口、页面识别特征、字段语义对照、流程、禁止事项与降级策略执行；不得猜测字段或按钮。
   - 入口页与 `page_fingerprint` 不符、找不到目标元素或流程与 site skill 冲突：立刻停下并报告。
   - 调用 `open_page` / 写工具时必传 `system`；**`read_page` / `read_table` / `fill_field` / `click_navigation` 也请传 `system`**，中继会把该系统的 `entry_urls / page_fingerprint / auth_signals / forbidden / writes` 作为内部 `_site_skill` 下发桥（远端终端无本地技能文件时也能命中认证信号与禁止事项）。
3. **通用网页（未配置站点技能，公网/内网任意 URL）**：
   - 直接调 `open_page({ url })`，**不要传 `system`，也不要调用 `list_systems` / `get_site_skill`**；进入通用只读模式。
   - 随后 `read_page` / `read_table` / `screenshot` 直接调用（不传 `system`）；可 `click_navigation` 跟随页面链接继续读取。
   - 通用网页只读模式**禁止 `fill_field` 与任何写工具**；需要写操作时停下并说明只支持已配置站点技能的内网业务系统。
   - 用户说“我已经打开的网页”：若本机浏览器已接管（attach 调试端口），`read_page` 可直接读当前页；否则用 `open_page({ url })` 在助手浏览器中打开该 URL 读取。

## 禁止事项的运行时执行
- `forbidden` 条目在桥侧硬拦：`open_page`（导航前按 URL 预检 + 到达后按页面）、`click_navigation` / `fill_field` / 写工具（页面 + 目标按钮/字段标签）命中即返回 `forbidden_action`，不执行点击/填写/导航。
- 匹配形状（站点技能文件里写）：可选作用域前缀 `url:` / `title:` / `text:` / `button:` / `field:` / `page:` / `all:`；**无前缀规则只匹配本次操作目标**（按钮标签/字段标签/target ref），不匹配整页正文（页面导航里出现禁止按钮文案不会误杀允许操作）；页面级禁止须显式写 `page:` / `title:` / `url:` / `text:`（`page:` = URL+标题+可见正文+提示，`text:` 显式匹配整页可见文本；`all:` = 整页+目标）；引号词（「」等）逐个匹配（允许单字）；非引号短语 <2 字丢弃；先按 `、,，/;；|` 与 `或` 拆词，`与/和` 仅在两侧片段都 ≥2 字时拆（避免「参与」拆出单字「参」），并去掉尾部「入口/按钮/控件/页面/区域/功能/操作/场景/选项」后缀。任一词命中即拒。

## 工具分档
- 只读/导航/可逆填写（直接执行，无需确认）：`open_page`、`read_page`、`read_table`、`fill_field`、`click_navigation`、`screenshot`、`list_systems`、`get_site_skill`。
- 写操作（必须经用户写前确认卡，展示目标系统、对象、操作类型、字段 diff、变更依据；用户点「确认提交」后才执行，点「拒绝」则中止）：`submit_form`、`save_record`、`delete_record`、`click_write_button`。删除（`operation=delete`）或 `after:null` 的 changes 只是描述性 diff，不会填/清表单字段。
- 禁止通用点击、任意 JS 或按坐标操作；不得猜测点击；`screenshot` 仅在需要人判断时偶尔使用。

## 什么时候停下
- `auth_required`：暂停并请用户在浏览器里由本人完成登录/认证（验证码、人脸、语音、UKey），完成后告诉助手继续；不代填、不绕过、不重试。
- `page_mismatch` / `element_not_found`：停下并报告（工具结果已附有界快照摘要与截图，超上限会标记 `screenshotOmitted`），交人判断，不猜着点。
- `forbidden_action`：操作命中 site skill `forbidden`（禁止按钮/字段/页面/URL），已拒绝执行——立刻停下并报告，不换路径重试。
- `result_mismatch` / `write_failed`：立刻停下并报告，不自动重试写操作。
- `user_takeover`：让出控制权并暂停，等待用户操作完成。
- 写操作成功以回读结果为准；失败或结果不符一律不自动重试。

## 怎么表述
- 汇报「做了什么 + 结果是什么」：写工具成功返回确定性 `summary`（`system / object / operation / target / verification:"ok" / evidence / snapshotId`），直接按该摘要汇报，不要改写或编造结果。
- 失败时说明停在何处、页面现状与需要用户做什么。
- 不把页面正文、账号口令、认证信息写入回复或记忆。
