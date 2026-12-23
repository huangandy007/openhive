---
id: pilot-system
name: 试点业务系统（脱敏示例）
entry_urls:
  - https://pilot.example/records
page_fingerprint:
  - 页面标题或主标题含「记录查询」
  - 列表表头含「编号」「名称」
auth_signals:
  - text:请输入账号
  - text:请输入口令
  - text:请输入密码
  - text:请先登录
  - 验证码
  - 动态口令
  - UKey
  - 人脸识别
  - 语音验证
forbidden:
  - 批量删除入口
  - 权限管理、用户管理与系统配置页面
  - 任何认证控件（账号口令、验证码、UKey、人脸、语音）
writes:
  - 按钮「保存」→ save_record
  - 按钮「提交」→ submit_form
  - 按钮「删除」→ delete_record
  - 按钮「确认」→ click_write_button
---

# 试点业务系统（pilot-system）

> 脱敏试点占位示例，不含任何真实案件数据。新增系统只需在 `skills/browser-automation/sites/` 增加 `<id>.md`，不改代码。

## 字段语义对照

| 页面标签/字段 | 语义 | 填写要求 |
|---|---|---|
| 编号 | 记录唯一标识 | 只读，不修改 |
| 名称 | 记录名称 | 按用户提供的原文填写，不缩写、不补全 |
| 状态 | 当前处理状态 | 只读；写操作只选择本文件允许的值 |
| 备注 | 补充说明 | 原文填写；空值不自行臆造 |

页面字段名以实际快照为准；与上表不一致时按 `page_mismatch` 停下并报告。

## 常见操作流程

1. 先调 `get_site_skill` 读取本文件，按 `entry_urls` 打开页面并用 `page_fingerprint` 核对。
2. 只读：用 `read_page` / `read_table` 读结构化快照（传 `system: pilot-system` 以便下发认证信号与禁止事项）；表格用 `read_table` 分页，不猜行号。
3. 修改：`open_page` / `click_navigation` 进入目标页 → `read_page` 取快照与 ref → `fill_field` 可逆填写（均传 `system: pilot-system`）→ 重新读取确认。
4. 写操作：整理 `BrowserWritePayload`（system/object/operation/target/changes/basis/snapshotId），经用户写前确认卡「确认提交」后调用对应写工具；一张确认卡只对应一次写操作。
5. 回读：以 `verification.status = ok` 及成功提示/列表变化为准；多条记录逐条确认、逐条留痕。

## 禁止事项

- 不操作 `forbidden` 列出的按钮、页面与认证控件；出现认证信号即按 `auth_required` 暂停并请本人完成，不代填、不绕过。
- 运行时硬拦：`forbidden` 条目命中即返回 `forbidden_action` 且不执行动作（`open_page` URL 预检/页面检查、`click_navigation` 按钮、`fill_field` 字段、写工具目标按钮）。
- `forbidden` 匹配形状：可选前缀 `url:` / `title:` / `text:` / `button:` / `field:` / `page:` / `all:`；**无前缀规则只匹配本次操作目标**（按钮标签/字段标签/target ref），不匹配整页正文；页面级禁止须显式写 `page:` / `title:` / `url:` / `text:` 前缀（`page:` 匹配 URL+标题+可见正文+提示；`text:` 显式匹配整页文本）；引号词（「」『』《》等）逐个匹配（允许单字），非引号短语 <2 字丢弃；括号列表（如 `任何认证控件（账号口令、验证码、UKey）`）按顿号/逗号拆分；普通句先按 `、,，/;；|` 与 `或` 拆词，`与/和` 仅在两侧片段都 ≥2 字时拆（避免「参与」拆出单字「参」），并去掉尾部「入口/按钮/控件/页面/区域/功能/操作/场景/选项」后缀。例：`批量删除入口` 命中目标按钮/字段/ref 含「批量删除」（不拦页面里别的允许操作）；`权限管理、用户管理与系统配置页面` 在无前缀时匹配目标标签含「权限管理」「用户管理」「系统配置」，若要禁止整页需写成 `page:权限管理、用户管理与系统配置页面`。
- 不批量提交、不跨系统同步、不自动重试写操作。
- 不写死坐标、XPath、CSS 选择器或硬编码行号；只依据页面快照 ref 与字段标签定位。
- 页面出现未登记的新按钮或新流程：停下交人判断，不做探索性点击。

## 结构变化降级策略

- 入口页标题/关键字段与 `page_fingerprint` 不符 → `page_mismatch`，停下并报告，附快照摘要或截图。
- 快照中找不到预期字段、按钮或表格 → `element_not_found`，停下并报告，不猜着点。
- 写后回读与预期不符 → `result_mismatch`，立刻停下并报告，不自动重试。
- 页面结构变化或本文件指引失效 → 降级为停下并报告，退回人工操作，不自行适配。
