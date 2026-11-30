# Quickstart · 专案内勤二期端到端验证

**用途**: 实现完成后，按本文件从零跑一遍，证明 P2-1～P2-10 全部可验收。
**不包含**: 实现代码与完整测试套件（见 `contracts/`）。字段口径见 `data-model.md`。
**纪律**: 每条命令都带 `timeout`；只报实际输出；真栈部分不重启正在运行的栈（需用户授权才重启）。

---

## 0. 前置

| 项 | 要求 |
|---|---|
| 仓库 | `D:\project\study\openhive\openhive`（分支 `multi-tenant`） |
| Python | 3.12（仅标准库） |
| Bun | ≥ 1.4.2 |
| 真栈 | 可选；内核/前端端口以 `%TEMP%/openhive-real-stack.json` 的 `ports` 为准（**不要把该文件内容贴进任何文档/提交**） |

```bash
cd /d/project/study/openhive/openhive
python --version
bun --version
```

---

## 1. 单测与门禁

### 1.1 Python（技能）

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests -v
```

**期望**: 退出码 0，末行 `OK`；新增用例数与 tasks 记录一致。

### 1.2 前端（`packages/app`）

```bash
cd packages/app
timeout 300 bun run test:unit
timeout 300 bun run test:components
timeout 300 bun run typecheck
```

**期望**: 三条都退出码 0；`test:components` 含 `case-overview.test.tsx` / `workspace-entry.test.tsx` / `richtext-view.test.tsx`。

### 1.3 内核（`packages/opencode`）

```bash
cd packages/opencode
timeout 300 bun test ./test/server/openhive-case-mcp-phase2.test.ts
# 本期改过的既有回归文件（diff 里改了断言，必须一起跑）
timeout 300 bun test ./test/server/openhive-case-materials.test.ts
timeout 300 bun test ./test/server/openhive-case-mcp-server.test.ts
timeout 300 bun test ./test/server/openhive-case-mcp-tools.test.ts
timeout 300 bun run typecheck
```

**期望**: 退出码 0；T1–T14 全绿；三个回归文件分别 44 / 36 / 83 pass。

> 路径一律带 `./`：不带时 `bun test` 按**过滤器**解释，写错文件名会打「had no matches」
> 却**退出码 0**，门禁会假绿。

### 1.4 静态检查（仓库根）

```bash
cd /d/project/study/openhive/openhive
timeout 300 bun run lint
```

**期望**: 退出码 0，无新增告警。**不要**在根目录跑 `bun test`（脚本强制 `exit 1`）。

---

## 2. P2-1 新项目初始化

```bash
cd /d/project/study/openhive/openhive/skills/case-staff
TMP=$(mktemp -d); echo "$TMP"
python scripts/init_case.py --root "$TMP/案件" --case-name "张三案" --case-no "A2026-001" --json > "$TMP/init.json"
python - "$TMP/init.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
print("dirs", len(d["created_directories"]), "files", len(d["created_files"]))
PY
test -f "$TMP/案件/摘录/00-材料摘录台账.md" && echo "Z台账 存在"
grep -c '^| 摘录号' "$TMP/案件/摘录/00-材料摘录台账.md"
```

**期望**: 42 个目录条目、51 个落盘文件；Z 台账存在；表头命中 1 次。

---

## 3. P2-2 / P2-3 校验与编号

```bash
cd /d/project/study/openhive/openhive/skills/case-staff
python - "$TMP/案件" <<'PY'
import sys, pathlib
root = pathlib.Path(sys.argv[1])
p = root / "摘录/00-材料摘录台账.md"
text = p.read_text(encoding="utf-8")
row = lambda z, m, t, ev, st, fact="事实", loc="第1页": \
    f"| {z} | {m} | {t} | 2026-03-05 | 张三 | {fact} | {loc} | {ev} | {st} |"
text += row("Z999", "M999", "言词", "待评估", "已核对", loc="") + "\n"
text += row("Z998", "M001", "口供", "是", "草稿", loc="") + "\n"
p.write_text(text, encoding="utf-8")
PY
python scripts/validate_case.py --root "$TMP/案件" --json > "$TMP/v.json"; echo "exit=$?"
python - "$TMP/v.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
print(sorted({e["code"] for e in d["errors"]}))
print(sorted({w["code"] for w in d["warnings"]}))
PY
```

**期望**: 退出码 2；errors 含 `Z_M_REF_UNKNOWN`、`Z_TYPE_INVALID`、`Z_LOCATOR_MISSING`；warnings 含 `Z_LOCATOR_DRAFT`；`Z_EVIDENCE_INVALID` / `Z_STATUS_INVALID` / `Z_FACT_MISSING` 由 P5 用例覆盖（本手工只抽 3 条）。

编号：

```bash
python - <<'PY'
import sys; sys.path.insert(0, "scripts")
from lib.ids import next_id
print(next_id("Z", "| Z999 |"))
PY
```

**期望**: `Z1000`。

---

## 4. P2-4 升级只加不删

```bash
cd /d/project/study/openhive/openhive/skills/case-staff
TMP2=$(mktemp -d)
python scripts/init_case.py --root "$TMP2/旧案" --case-name "旧案" --json > /dev/null
rm -rf "$TMP2/旧案/摘录"
find "$TMP2/旧案" -type f -exec sha256sum {} + | sort > "$TMP2/before.txt"
python scripts/init_case.py --root "$TMP2/旧案" --case-name "旧案" --json > "$TMP2/up1.json"
test -f "$TMP2/旧案/摘录/00-材料摘录台账.md" && echo "补上了"
find "$TMP2/旧案" -type f ! -path '*/摘录/*' -exec sha256sum {} + | sort > "$TMP2/after.txt"
diff "$TMP2/before.txt" "$TMP2/after.txt" && echo "既有文件零变化"
python scripts/init_case.py --root "$TMP2/旧案" --case-name "旧案" --json | python -c "import json,sys;d=json.load(sys.stdin);print(len(d['created_directories']),len(d['created_files']))"
```

**期望**: `补上了`、`既有文件零变化`；第二次输出 `0 0`。

---

## 5. P2-5 索引与看板

```bash
cd /d/project/study/openhive/openhive/skills/case-staff
python scripts/init_case.py --root "$TMP2/旧案" --case-name "旧案" --json > /dev/null
python scripts/digest.py --root "$TMP2/旧案" --date 2026-11-29 --json > "$TMP2/d.json"; echo "exit=$?"
test -f "$TMP2/旧案/01-展示区/看板.html" && echo "看板 存在"
python - "$TMP2" <<'PY'
import json, pathlib, re, sys
tmp = pathlib.Path(sys.argv[1])
d = json.load(open(tmp / "d.json", encoding="utf-8"))
print("board 字段:", d.get("board"))
html = (tmp / "旧案/01-展示区/看板.html").read_text(encoding="utf-8")
print("bytes", len(html.encode("utf-8")))
for bad in ("<script", "href=", "src=", "@import"):
    print(bad, bad in html)
index = (tmp / "旧案/01-展示区/案件索引.md").read_text(encoding="utf-8")
print("link ok", "[`材料/00-材料登记表.md`](../材料/00-材料登记表.md)" in index)
print("摘录行 ok", bool(re.search(r"\| 摘录 \| \d+ 条 \|", index)))
PY
```

**期望**: `board` = `01-展示区/看板.html`；bytes < 307200；三个 `False`；`link ok True`；`摘录行 ok True`。

失败即不写：

```bash
cp -r "$TMP2/旧案" "$TMP3" 2>/dev/null || TMP3=$(mktemp -d) && cp -r "$TMP2/旧案" "$TMP3/"
# 破坏 Z 表头
sed -i 's/^| 摘录号 |/| Z号 |/' "$TMP3/旧案/摘录/00-材料摘录台账.md"
sha256sum "$TMP3/旧案/01-展示区/案件索引.md" "$TMP3/旧案/01-展示区/看板.html" > "$TMP3/before.txt"
python scripts/digest.py --root "$TMP3/旧案" --date 2026-11-29 --json > /dev/null; echo "exit=$?"
sha256sum -c "$TMP3/before.txt"
```

**期望**: 退出码 2；两份校验和 `OK`（字节未变）。

---

## 6. P2-6 / P2-7 / P2-8 前端

这三条以组件用例为准（`packages/app` 的 F1–F7，见 `contracts/frontend-seams.md` §6）。手工版（需真栈，见 §8）依次做：

| 步骤 | 动作 | 看什么 |
|---|---|---|
| P2-6a | 打开案件项目 | 中栏直接是索引（页头「案件索引 · 案名」+ 五行表格），没有点文件树 |
| P2-6b | 打开普通项目 | 中栏是原「从左侧选择文件查看…」提示 |
| P2-6c | 删除/改名索引后重新打开 | 「这个案子还没有生成索引」+ 刷新指引 |
| P2-7a | 点索引「材料」行入口 | 中栏打开 `材料/00-材料登记表.md`，不新开浏览器标签、不整页刷新 |
| P2-7b | 点索引「工作区」行（如有入口文本） | 不跳转 |
| P2-7c | 预览里点 `../材料/…` 相对链接 | 与 P2-7a 一致 |
| P2-8a | 三个按钮逐个点 | 新会话输入框预填对应话术，**未自动发送** |
| P2-8b | 普通项目看左栏 | 无这三个按钮 |
| P2-8c | 点按钮前后比对项目文件 | 零变化（按钮只预填） |

---

## 7. P2-9 / P2-10 MCP 工具

以 `openhive-case-mcp-phase2.test.ts` 为准（T1–T14）。手工版通过会话内模型调用：

```text
（在案件项目的会话里）
1. "把 材料/06-话单与资金/资金/张三建行流水.xlsx 解析了"   → 结果应为 已入队 / 已解析 / 排队中 / 不能解析 之一
2. 再发一次同一句                                          → 结果不重复入队（已入队 → 排队中/已解析）
3. "登记 研判/01-专题研判/A001-…/研判报告.md 的引用"       → 返回登记 n / 删除 n / 跳过 []
4. 再发一次同一句                                          → 登记不增长（幂等）
5. 对一张图片发起登记                                       → 可读原因（只登记文本产物）
```

**期望**: 每次回复的 `数据.结果` 或 `数据.登记` 是明确值；无 `tool_failed`；队列里该作业的 `queued_by` 是当前用户号。

---

## 8. 真栈人工验收（需授权）

**前提**：正在运行的内核/前端服务的是**启动时那份代码**（不热重载）。因此真栈上看到新界面/新工具，必须重启栈——**需用户明确授权**；未授权时本节整段记为「未执行」，写入缺口表。

授权后的顺序建议（不改状态根，不删 `%TEMP%\openhive-real-stack-state`）：

1. 停栈 → 启动（三变量齐全；`STACK_READY` 的 `db` 字段须为 `remote`）。
2. 对运行中的**三个案件项目**跑升级（只加不删）：
   ```bash
   cd /d/project/study/openhive/openhive/skills/case-staff
   python scripts/init_case.py --root "<项目目录>" --json
   ```
   项目目录从 `GET /openhive/projects` 的 `directory` 取（不要凭记忆手拼）。
3. 跑一次 `digest.py`（人触发），检查 `案件索引.md` 与 `看板.html`。
4. 走 §6 的 P2-6/7/8 与 §7 的 1–5。
5. 断网打开 `看板.html`，打印预览（A4）。

**期望**: §6/§7 全绿；断网控制台无外部请求；打印页头含案名/生成时间/数据基准。

---

## 9. 缺口表（实现结束时按实际填写）

| 项 | 本机能否验 | 说明 |
|---|---|---|
| 真模型驱动的工具选择 | 否 | 单测钉的是工具函数；模型是否会主动调用由真栈人工验 |
| 真 PG（远端）上的引用登记 | 部分 | 单测用 PGlite；真栈 §8 人工验 |
| 持续集成 | 否 | 本机无 CI 配置 |
| 三份原子写之间被强杀 | 否 | 已知边界，不可在单测复现 |
| 首页 1 秒内（SC-009） | 需真栈 | 组件测试不覆盖时序 |
| `layout-new` 注入的目录缺失 toast | 视夹具而定 | 无组件夹具则 §8 人工验 |
