# 契约 · 台账与文件内容

**Feature**: 024-personal-work-kb | **Data model**: [../data-model.md](../data-model.md) | **CLI**: [skill-cli.md](./skill-cli.md)

本契约规定**文件里写什么**：表头字节、必需小节、术语边界、链接与命名。脚本测试与内容测试都以此为准；
`assets/` 下的模板必须逐字满足本文件的小节要求（由 `test_package.py` 断言）。

---

## 1. `台账.tsv`

### 1.1 精确表头（16 列，Tab 分隔，行尾 `\n`）

```text
标题	类型	来源	日期	文号	发文机关	业务条线/警种	密级	状态	存放位置	原文路径	正文路径	摘要页	消化状态	登记时间	更新时间
```

- UTF-8 **无 BOM**；不得有前导空格、不得有 `\r`；
- 表头由 `assets/ledger.template.tsv` 提供，初始化时逐字节复制；
- 数据行 16 列；列数不符 ⇒ `ledger_invalid`（**不猜测补列**）。

### 1.2 枚举（逐字）

| 列 | 允许值 |
|---|---|
| 类型 | `文章` `上级文件` `方案` `计划` `简报` `考核数据` `其他` |
| 来源 | `本人撰写` `上级下发` `收集` （可空） |
| 密级 | `公开` `内部` `秘密` `机密` `绝密` `未标注` |
| 状态 | `草稿` `定稿` `报送` `归档` `已删除` |
| 存放位置 | `工作区` `raw` `回收站` |
| 消化状态 | `已登记` `已编译` `需复核` `需人工处理` |

不在表内的值 ⇒ 写入被拒绝（`ledger_invalid`），错误信息列出列名与非法值。

### 1.3 时间格式

`YYYY-MM-DDTHH:MM:SS+08:00`（本机时区；秒级；固定偏移写法，便于排序）。
`日期` 列是**文档日期**，只写 `YYYY-MM-DD` 或空。

### 1.4 空值与转义

- 空 → 空串（两个 Tab 相邻）；
- 字段内 Tab → 一个空格；`\r\n` / `\n` → 一个空格；
- 字段内双引号**不转义**（TSV 不用引号包围）；含制表符的标题在写入前已被替换。

### 1.5 唯一性

- `原文路径` 唯一；
- 同一内容哈希只允许一行（首次入库者保留；后者 `skipped`）；
- 判定哈希时**必须**对真实文件计算，不信任 `.kb-cache.json`。

---

## 2. `AGENTS.md`（给 AI 的常驻合同）

### 2.1 首行标记

```markdown
<!-- personal-work-kb:agents:v1 -->
```

第二行起为 `# 个人业务知识库 · AI 工作合同`。标记用于幂等判定与升级识别（FR-002）。

### 2.2 必需二级标题（顺序固定，名称逐字）

```text
## 一、这是什么
## 二、三个空间与写入规则
## 三、台账是唯一事实源
## 四、脚本与调用规则
## 五、登记：先入库，不编译
## 六、编译：按需生成摘要页
## 七、查询：带出处、3–5 份来源
## 八、归档与删除
## 九、置信度与出处
## 十、禁止事项
```

各节必须写明的硬约束（测试按关键词断言，不断言长句）：

| 节 | 必须具备的明确语句 |
|---|---|
| 二 | 工作区=唯一写作空间；raw=只追加；wiki=只由 AI 维护；不得在 raw 里改原文 |
| 三 | 台账是唯一事实源；`index.md` 与 `.kb-cache.json` 是派生物；不得手工编造行 |
| 四 | 只调用 `scripts/`；先 `--dry-run` 或先看 impact；`ok=false` 必须停 |
| 五 | 登记不跑模型；元数据不确定标 `需复核`；不编造文号/日期/机关 |
| 六 | 编译必须 `validate_step1.py` 通过再 `create_page.py`；`AMBIGUOUS`/`UNVERIFIED` 进「待核实」 |
| 七 | 每个结论带 `原文路径`/摘要页；默认 3–5 份来源；找不到就说找不到 |
| 八 | 删除默认软删；必须用户确认；彻底删除需二次确认；恢复不自动 |
| 九 | `EXTRACTED`/`INFERRED` 必须有 evidence；低置信度必须标出 |
| 十 | 不联网；不外传；不写项目根之外；不把密级内容输出到外部；不改 `.opencode/` |

### 2.3 脚本调用写法

`AGENTS.md` 中脚本路径统一写成**相对于技能目录**的形式：

```bash
python "<技能目录>/scripts/init_kb.py" --root "<项目根>" --project-type private
```

并说明「技能目录 = 本次 skill 工具返回的 `Base directory for this skill`」。**不得**写死
`.opencode/skill/<assetId>`（assetId 随发布变化）。

### 2.4 禁止内容

- 不写具体 assetId、租户名、内网域名、人员姓名；
- 不写「可以联网查一下」「可以调用外部 API」；
- 不写与本项目无关的通用编码规范（保持 < 200 行）。

---

## 3. `使用说明.md`（给民警）

### 3.1 必需二级标题（顺序固定）

```text
## 1. 这是什么
## 2. 第一次使用：先写清楚你的岗位
## 3. 文件放在哪里
## 4. 让 AI 帮你登记文件
## 5. 让 AI 帮你整理一份文件
## 6. 向知识库提问
## 7. 把定稿文件归档
## 8. 删除与恢复
## 9. 定期体检
## 10. 常见问题
```

### 3.2 术语禁用清单（面向用户文档）

`使用说明.md` 与 `工作区/_模板/*` 中**不得出现**：

```text
API、JSON、YAML、token、prompt、脚本、命令行、CLI、frontmatter、SHA256、哈希、
路径、索引文件、Markdown、目录树、字段、枚举、journal、cache
```

替代说法：脚本→「功能」；路径→「位置」；哈希→「内容指纹」（仅在必须解释去重时）；
frontmatter→「文件头」；索引→「总目录」；字段→「一项信息」。

> `AGENTS.md` 不受此限（它给 AI 看，需要精确术语）。

### 3.3 语气与结构

- 每节 ≤ 300 字，先「做什么」再「怎么做」，用编号步骤；
- 不假设用户懂文件扩展名；提到格式时写「Word 文件（.docx）」；
- 所有操作都给出「对 AI 说什么」的示例句，例如：
  「帮我把 `工作区/2026/` 里的文件登记一下。」

---

## 4. `purpose.md`（岗位说明书）

```markdown
# 我的岗位与知识库范围

## 岗位与警种
（待填写）

## 我主要收哪些文件
（待填写）

## 我最常需要回答的问题
（待填写）

## 本单位常用简称
（待填写）

## 不放进这个库的内容
（待填写）
```

- 初始化只写骨架 + `（待填写）`，**不替用户编造**；
- `SKILL.md` 要求 AI 在首次使用时访谈用户并代填，填完告知「已写入 purpose.md」。

---

## 5. `工作区/_模板/`（用户写作骨架）

三份：`文章.template.md`、`方案.template.md`、`简报.template.md`。共同要求：

- 无机器 frontmatter（不是 wiki 页）；
- 首行 `# 标题`，第二行 `日期：____`；
- 之后按文体给 3–6 个二级标题骨架；
- 不含任何技术术语（受 §3.2 约束）；
- 用户复制模板新建文件，模板本身不被登记（`register_docs.py` 跳过 `_模板/`）。

---

## 6. Wiki 页面

### 6.1 frontmatter 语法（受支持子集）

只允许简单 YAML 子集，供无 PyYAML 的解析器读取：

```yaml
---
type: source
title: 纯文本（含冒号时用双引号）
created: 2026-12-06
updated: 2026-12-06
confidence: EXTRACTED
sources:
  - 台账.tsv
tags: [反诈, 宣传]
---
```

- 键：`^[a-z][a-z0-9_]*$`（如 `source_sha256`）；
- 值：标量、`[a, b]` 内联数组、`- item` 块数组（只一层）；
- 不支持嵌套对象、多行字符串、锚点；解析失败 ⇒ `page_invalid`（lint error）。

### 6.2 各 kind 的必需键与必需二级标题

| kind | 必需键（除通用 6 键） | 必需二级标题 |
|---|---|---|
| source | `source_path` `source_sha256` | 基本信息 / 核心观点 / 关键概念 / 关联 / 原文摘录 / 待核实 |
| topic | `topic` | 核心观点 / 来源 / 关键概念 / 待解问题 |
| entity | `entity_type` `aliases` | 简介 / 关键信息 / 详情 / 不同说法 |
| synthesis | `derived` `format` | 来源集 / 正文 / 待核实 |
| query | `derived` `question` | 问题 / 回答 / 出处 |
| session | `derived` | 背景 / 核心洞见 / 关键决策与原因 / 出处 / 后续 |

通用 6 键：`type` `title` `created` `updated` `confidence` `sources`。

### 6.3 `sources` 写法

- 台账路径：`raw/documents/…/a.docx`（项目相对）；
- 页面：`sources/2026-03-12-xxx`（相对 `wiki/`，不带 `.md`）；
- 会话：用户明确给出的 `工作区/…` 或本项目内文件；
- **禁止**绝对路径、`..`、URL、`http://`、`file://`。

### 6.4 链接写法

- 页面间：`[[sources/2026-03-12-xxx]]`，解析为 `wiki/sources/2026-03-12-xxx.md`；
- 台账引用：反引号包路径 `` `raw/.../a.docx` ``，不自动转链接；
- 页面内不得出现指向项目外的链接（lint 检查 `[](http`、`[](file:`、`..`）。

### 6.5 托管块（topic / entity 增量更新）

```markdown
<!-- AUTO:BEGIN source:<stem> -->
- 来源：[[sources/<stem>]]
- 要点：
  - …
<!-- AUTO:END source:<stem> -->
```

- 块外内容 AI/用户可改，脚本不碰；
- 同一页内 block id 唯一；缺失 END ⇒ lint `PAGE_INVALID`；
- `create_page.py --update-blocks` 只增/替换这些块与 frontmatter `sources`。

### 6.6 命名

| 类型 | 文件名 |
|---|---|
| source | `<YYYY-MM-DD>-<slug>.md` |
| topic / entity | `<slug>.md` |
| synthesis | `<slug>-<format>.md` |
| query | `<slug>-<YYYY-MM-DD>.md` |
| session | `<slug>-<YYYY-MM-DD>.md` |

`slug`：去 `\/:*?"<>|` 与控制字符、空白→`-`、连续 `-` 合并、去首尾 `-`、截 24 字；
为空 ⇒ `untitled`；同名即同页：source 返回 `page_exists`，topic/entity 在带 `--update-blocks` 时合并（不追加 `-2`、`-3`）；无该参数仍按 `page_exists`。

---

## 7. `index.md`

- 首行 `# 知识库索引`；
- 固定提示行：`> 本文件由 rebuild_index.py 从 台账.tsv 生成，请勿手工修改。`；
- 固定二级标题（顺序固定）：`## 总览` `## 按类型` `## 按年度` `## 按警种` `## 按密级`
  `## 最近登记（10）` `## 最近编译（10）` `## 待办`；
- 表格列固定：总览 `指标 | 数量`；分类 `值 | 数量`；
- 所有计数由脚本重算；`lint_kb.py` 只比对，不修。

---

## 8. `log.md`

- 首行 `# 操作日志`；
- 每条 `## <ISO 时间> <动作> <结果摘要>`；
- 动作闭集：`init` `register` `compile` `archive` `delete` `restore` `synthesis` `session` `query` `lint` `index` `cache`；
- 失败条目必须含 `路径` + 错误码 + 一句话原因；
- **只追加**；脚本不得改写历史条目；`log.md` 的写入与本次操作同一 journal。

---

## 9. 回收站布局（FR-028、FR-029）

```text
raw/_回收站/
  20261206/
    raw/documents/方案计划/2026/a.docx
    wiki/sources/2026-03-12-xxx.md
```

- 保留原相对路径镜像，避免同名冲突；
- 同一天多次删除进同一日期目录；同名冲突加 `-2`；
- 恢复（人工或后续版本）：把文件移回原位 + 台账改回 `归档`/`草稿` + `摘要页` 复原；
  v1 不提供自动恢复命令，`使用说明.md` 写「联系管理员或让 AI 按 log.md 记录手动恢复」。

---

## 10. 路径与编码

| 约束 | 说明 |
|---|---|
| 编码 | 全部 UTF-8 无 BOM；禁止 GB18030 落盘 |
| 分隔符 | 落盘用系统分隔符；台账/frontmatter/JSON 输出一律 `/` |
| 相对性 | 台账与页面只写项目相对路径；不得以 `/`、`C:\`、`\\` 开头 |
| 越界 | 任何 `..` realpath 后越出根 ⇒ `path_outside_root` |
| 大小写 | 不依赖大小写敏感；比较路径用 `os.path.normcase` |
| 符号链接 | 不跟随到项目根外；junction 指向根内才允许 |
| 禁止目录 | 脚本跳过 `.git/`、`.opencode/`、`node_modules/`、`.kb-text/`、`wiki/`、`raw/_回收站/`、`工作区/_模板/` |

---

## 11. 密级与敏感信息

- `密级` 只从正文前 2000 字命中；命中 `绝密`/`机密`/`秘密` 时在登记报告 `reminders` 提示
  「该文件标注为 X 级，请确认是否允许进入知识库」（`code=classification_marked`，不阻断）；
- `create_page.py --kind source` 编译前按台账 `密级` 再提醒一次：三级 ⇒ `classification_marked`，
  `未标注` ⇒ `classification_unmarked`，同样不阻断；
- 身份证号、手机号、银行卡号只做**报告提醒**，不在台账存储、不自动脱敏原文；
- `使用说明.md` 必须有一节说明「涉密文件按单位规定管理，本库不替代保密审查」；
- 任何脚本不得把文件内容发送到项目外（无网络能力）。

---

## 12. 模板与契约的测试对应

| 断言 | 测试文件 |
|---|---|
| `台账.tsv` 表头逐字 16 列 | `test_register_docs.py::test_header_exact` |
| `AGENTS.md` 十个二级标题逐字 | `test_templates.py::test_fr036_ten_sections_exact_and_in_order` |
| `使用说明.md` 十节 + 禁用词零命中 | `test_templates.py::test_fr037_ten_sections_exact_and_in_order`、`test_fr037_zero_banned_terms` |
| 页面必需小节 | `test_templates.py::test_fr036_required_headings_exact_and_in_order` |
| frontmatter 子集可解析 | `test_templates.py::test_fr036_frontmatter_parser_supports_documented_subset` |
| 链接/路径不外指 | `test_lint.py::test_no_external_links` |
| 回收站镜像布局 | `test_archive_delete.py::test_recycle_layout` |
