# 站点技能编写指南（029 资产化后）

- 示例文件：仓库内 `skills/browser-automation/sites/example-case-query.md`（可复制修改；脱敏、无真实数据）
- 既有存量示例：`skills/browser-automation/sites/pilot-system.md`
- 唯一格式校验器：`packages/opencode/src/server/openhive/browser-site-skill.ts` 的 `parseSiteSkill`
- 相关规格：同目录 `spec.md`、`data-model.md`、`contracts/http-api.md`、`contracts/runtime-site-skill.md`

> 以后新增/修改站点技能，只需要写一份 `SKILL.md`，按「项目目录 → 站点技能入库 → 业务审核 → 技术发布」走资产流程；不需要改代码，也不需要重启内核。

## 1. 放在哪里

1. 在项目沙箱目录内新建一个**子目录**（不能是项目根目录 `.`），目录里放固定文件名 `SKILL.md`。例如：

   ```text
   <项目目录>/站点技能/案件查询/SKILL.md
   ```

2. 源目录及整棵子树里**不能有符号链接**（文件/目录链接都不行），否则入库会被拒绝（403）。
3. 源文件按 UTF-8 保存，单文件**不超过 64 KiB**；超限在草稿/提交/发布/迭代/重新上线都会被拒绝。

## 2. 文件结构

`SKILL.md` = YAML frontmatter（固定 7 个字段，不能多、不能少）+ 自由 Markdown 正文。

```markdown
---
id: example-case-query
name: 示例案件查询系统（脱敏示例）
entry_urls:
  - https://case-demo.example/cases
page_fingerprint:
  - title:案件查询
  - text:案件编号
  - text:案件名称
auth_signals:
  - text:请输入账号
  - text:请输入密码
  - text:验证码
  - UKey
forbidden:
  - button:删除
  - button:批量删除
  - page:权限管理
  - field:身份证号
  - url:/admin
  - 任何认证控件（账号口令、验证码、UKey、人脸、语音）
writes:
  - 按钮「保存」→ save_record
  - 按钮「提交」→ submit_form
  - 按钮「确认」→ click_write_button
---

# 站点名称

## 字段语义对照
...
```

### 7 个字段怎么填

| 字段 | 必填 | 规则与写法 | 作用 |
|---|---|---|---|
| `id` | 是 | 只能匹配 `^[a-z0-9_-]+$`；与文件名/资产 `site_id` 对应；**创建后不可改** | 运行时 `system` 标识 |
| `name` | 是 | 非空字符串（一般用系统显示名） | `list_systems` 返回的显示名 |
| `entry_urls` | 是 | 字符串数组；每项必须是 `http://` 或 `https://` 绝对 URL（不能 `ftp:`、`javascript:`、相对地址） | 内网业务系统入口页；`open_page` 传 `system` 时可自动使用 |
| `page_fingerprint` | 是 | 字符串数组；每项至少命中一个特征（可空 `[]`） | 入口页识别；不匹配时桥停下报 `page_mismatch` |
| `auth_signals` | 是 | 字符串数组；登录/认证提示词（可空 `[]`） | 命中后按 `auth_required` 停下，交用户本人认证 |
| `forbidden` | 是 | 字符串数组；禁止操作规则（可空 `[]`） | 运行时硬拦，命中即 `forbidden_action`，不执行动作 |
| `writes` | 是 | 字符串数组；写按钮与工具映射（可空 `[]`） | 约定哪些按钮对应哪种写工具（`save_record` / `submit_form` / `delete_record` / `click_write_button`） |

**注意**：其余列表字段（`page_fingerprint` / `auth_signals` / `forbidden` / `writes`）允许空数组 `[]`；列表项不能是空字符串。frontmatter 未知字段、缺字段、类型错误、非法 `id`、`entry_urls` 非 http/https 都会被 `parseSiteSkill` 拒绝。

## 3. 各字段写法细解

### 3.1 `page_fingerprint`（入口页特征）

- 无前缀默认匹配整页（URL + 标题 + 可见文本 + 字段/按钮/表格等）；也可显式写：
  - `url:片段`、`title:片段`、`text:片段`、`field:片段`、`button:片段`、`table:片段`、`notice:片段`、`all:片段`
- 最省心写法：用引号写关键短语，或直接写「页面标题含『…』」这类句子：
  ```yaml
  page_fingerprint:
    - 页面标题含「案件查询」
    - 页面出现「案件编号」「案件名称」
  ```
- 多条特征默认是「全部都要命中」；只保留最稳定、最能代表入口页的 2–4 个特征。
- 入口页结构变化时宁可让 `page_fingerprint` 失败（停下报告），也不要放宽到随便一个页面都匹配。

### 3.2 `auth_signals`（认证信号）

- 写页面出现登录/认证时的提示文本，例如：
  ```yaml
  auth_signals:
    - text:请输入账号
    - text:请输入密码
    - 验证码
    - 动态口令
    - UKey
    - 人脸识别
    - 语音验证
  ```
- 命中任意一条即视为需要用户亲自认证：暂停、请用户在浏览器完成认证后告知继续；**不要代填、不要绕过、不要重试**。

### 3.3 `forbidden`（禁止事项，运行时硬拦）

匹配形状：
- 可选作用域前缀：`url:` / `title:` / `text:` / `button:` / `field:` / `page:` / `all:`；
- **无前缀默认只匹配本次操作目标**（按钮标签/字段标签/target ref），不会因为页面出现某个词就拦截其他允许操作；
- **整页级禁止**请显式写 `page:` / `title:` / `url:` / `text:`（`page:` 匹配 URL+标题+正文+提示；`all:` 匹配整页+目标）；
- 引号词「」『』《》等逐个匹配（允许单字）；非引号短语 <2 字会被丢弃；
- 括号列表如 `任何认证控件（账号口令、验证码、UKey）` 按顿号/逗号/斜杠/分号拆分；
- 普通句按 `、，,/；|` 与「或」拆词，「与/和」只在两侧片段都 ≥2 字时拆；尾部「入口/按钮/控件/页面/区域/功能/操作/场景/选项」后缀会去掉。

推荐写法示例：

```yaml
forbidden:
  - button:删除
  - button:批量删除
  - page:权限管理
  - page:系统设置
  - page:数据导出
  - field:身份证号
  - url:/admin
  - 任何认证控件（账号口令、验证码、UKey、人脸、语音）
```

### 3.4 `writes`（写按钮映射）

- 推荐写成 `按钮「按钮文案」→ 工具名`，例如：
  ```yaml
  writes:
    - 按钮「保存」→ save_record
    - 按钮「提交」→ submit_form
    - 按钮「确认」→ click_write_button
    - 按钮「删除」→ delete_record   # 若希望删除被禁止，同时把「删除」写进 forbidden
  ```
- 可用的写工具：`submit_form`、`save_record`、`delete_record`、`click_write_button`。
- 任何写操作都必须经过用户写前确认卡；一张确认卡只对应一次写操作，不批量提交、不自动重试。

## 4. 正文怎么写（给 AI 的操作说明）

建议按这 5 节写（示例文件已全部给出）：

1. **适用范围**：这个系统允许做什么、不允许做什么。
2. **字段语义对照**：表格列出页面标签 → 业务含义 → 只读/必填/填写要求；明确「与页面快照不一致时停下」。
3. **常见操作流程**：入口核对 → 只读查询/翻页 → 查看详情 → 填写 → 写工具 → 回读验证；写清工具用法、传 `system`、不猜按钮/字段、按快照 ref 定位。
4. **禁止事项**：页面级禁止、认证控件、敏感字段、批量/删除/导出、写确认纪律。
5. **结构变化与异常降级**：`page_mismatch` / `element_not_found` / `forbidden_action` / `result_mismatch` / `write_failed` 分别何时停下、如何报告。

写作原则：
- 写「字段标签」和「业务含义」，不写死 CSS 选择器、XPath、坐标、行号。
- 规则要可判定：能写成「必须/必须不/停下报告」就不要写「尽量/视情况」。
- 正文是给 AI 执行的，不要放真实账号口令、真实案件数据或无关的开发说明。
- 保持简短（≤64KiB；一般几百行以内），关键约束放前面。

## 5. 提交、审核、发布

1. 把写好 `SKILL.md` 的子目录放到项目目录内（如 `<项目>/站点技能/案件查询/`）。
2. 在 OpenHive 项目「能力」面板点击 **「提交站点技能」**（或复用现有项目技能提交入口，类型选「站点技能」），填写：
   - 源目录（项目内相对路径，如 `站点技能/案件查询`，不能是 `.`）；
   - 名称/功能描述/分类/可见范围。
3. 系统校验源目录边界、符号链接、7 字段与 64KiB 上限后创建 `site_skill` 草稿；作者提交审核（`POST /openhive/assets/:id/submit`）。
4. 业务审核通过 → 系统管理员技术发布，选择发布范围：
   - `全局`：所有登录用户运行时可见；
   - `部门`：同部门用户可见；
   - `指定人员`：按授权用户/组可见；
   - `个人`：站点技能**不可发布**（会被拒绝）。
5. 发布后无需重启内核；浏览器自动化运行时的 `list_systems` / `get_site_skill` 与工具派发立即使用新版本。
6. 后续修改/迭代：作者发起迭代并修改工作副本中的 `SKILL.md`（`id` 不可改），提交迭代后由技术发布；`iterating` 期间运行时继续提供旧发布版本，发布迭代后下一次调用生效。MVP 阶段作者侧迭代通过既有 HTTP 迭代接口完成（界面列 M2）。

## 6. 常见错误与处理

| 现象 / 错误 | 原因 | 处理 |
|---|---|---|
| `site_skill_invalid`：缺少字段 / 未知字段 / 非法 id | frontmatter 不是严格 7 字段，或 `id` 不符合 `[a-z0-9_-]+` | 对照示例修正 frontmatter |
| `site_skill_invalid`：entry_urls 必须是 http/https URL | 写了相对路径、`ftp:`、`javascript:` 等 | 改成 `http://` 或 `https://` 绝对地址 |
| `site_skill_invalid`：超过大小上限 | `SKILL.md` 超过 64 KiB | 精简正文/字段 |
| 403 源目录必须在项目目录之内 / 目录包含符号链接 | 路径越界，或源目录树里有链接 | 放到项目内普通子目录，去掉符号链接 |
| 400 没有 SKILL.md | 源目录里缺固定文件名 | 添加 `SKILL.md` |
| 400 源目录不能是项目根目录 | 填了 `skillPath="."` | 放到项目内子目录 |
| 409 `site_id_conflict` | 活跃状态已有同 `id` 站点技能 | 换 `id`，或先让占用资产下线/归档 |
| 400 `site_id_immutable` | 迭代时改了 frontmatter `id` | 恢复为原 `id` |
| 发布被拒（personal） | 站点技能选择了个人可见范围发布 | 改选部门/全局/指定人员，或改可见范围后发布 |

## 7. 提交前自检清单

- [ ] `id` 全部小写字母/数字/下划线/连字符，且不与活跃站点技能重名
- [ ] 7 个字段齐全、没有额外字段；列表字段类型正确
- [ ] `entry_urls` 只含 `http/https` 绝对 URL
- [ ] `page_fingerprint` 能稳定识别入口页，不是过宽泛的词
- [ ] `auth_signals` 覆盖本系统登录/认证提示
- [ ] `forbidden` 用对了作用域：页面级用 `page:`/`url:`，按钮用 `button:`，字段用 `field:`
- [ ] `writes` 与页面实际按钮、可用写工具一致
- [ ] 正文写清只读/写流程、字段语义、禁止事项、异常降级与停止条件
- [ ] 无真实敏感数据、账号口令；文件 ≤64 KiB；源目录在项目内且无符号链接
