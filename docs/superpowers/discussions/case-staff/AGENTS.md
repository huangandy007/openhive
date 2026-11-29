# AGENTS.md

> `FF - 制造业订单履约`：面向制造企业，管理客户订单从接收到交付的履约过程。

## 项目定位

- 项目根目录名：`OrderFulfillment`
- 对外产品名：`FF - 制造业订单履约`
- 内部工程标识：`order_fulfillment` / `order-fulfillment-ui`
- 目标用户与场景：计划、销售、采购、仓储、生产、质量和交付岗位的订单核查与协同跟进；当前由测试操作者验证各岗位场景。
- P0 核心旅程：选择订单 → 核对事实与缺口 → 比较条件性方案 → 记录事项承接与结果 → 条件变化后复查。
- 当前范围：[PRD v0.3](docs/PRD.md) 已确认为开发测试合同；使用现有客户文件和人工补录，保留六项功能、四项 NFR 和十三条 AC，具体范围与顺序以 PRD 为准。
- 明确不做：本轮不写真实 ERP/MES/WMS、不向客户或供应商实际发送消息，不把测试记录当成真实业务执行；真实系统接入和业务收益验证留正式试用阶段。

## 品牌与产品语言

- 用户可见名称逐字使用 `FF - 制造业订单履约`；内部工程名、缩写和临时代号不得进入界面。
- Logo 唯一来源：`frontend/public/brand/ff-logo.png`；原始文件为 PNG、RGB、300×300，SHA-256 为 `522944bbaee48d98190c8c5a0a0ac80f05b71b1975838807742a782e2aeceedc`。
- Logo 不得覆盖、重绘、反色、改色、裁切、拉伸或添加发光、渐变、旋转等装饰效果；明暗主题使用同一原图。
- 全局导航或页头必须把 Logo 放在完整产品名左侧，保持比例并提供 `FF - 制造业订单履约 Logo` 无障碍文本；不得使用菜单图标或临时字母图形替代。
- 凡出现版权、脚注或研发署名，逐字使用 `@赋范空间 独家研发`。
- 所有可滚动页面应在内容末尾提供统一脚注；固定高度工作台可将脚注放入侧栏或应用壳底部，但不得遮挡核心操作。
- 不默认在产品页头展示“演示模式”“Mock”“测试版”等内部研发阶段标签；确有用户告知义务时，必须由产品规格明确其位置与文案。
- 使用用户任务、业务对象、动作和可观察状态命名；避免“驾驶舱、宇宙、中枢、大脑、魔法”等包装词。

## 目录与架构边界

- 项目根目录名使用大驼峰（PascalCase），只包含英文字母和数字并以大写字母开头；例如 `AgenticRAG`、`OcrPlatform`。
- 外层原始资料入口为 `../Raw/`；既有客户原件保留在 `../客户交付资料/`，按需读取并保留原件；派生项目文档写入本项目的 `docs/`。
- 需求背景从 [需求上下文索引](docs/context/01_normalize-project-requirements/index.md) 定位客户需求、业务约定和沟通记录，保留来源中的待确认状态及适用限制。

```text
OrderFulfillment/
├── frontend/  # 前端源码、测试、静态资源和专属配置
│   └── public/brand/ff-logo.png  # Skill 内置 FF Logo，不得修改
├── backend/   # 后端、Agent/LLM、数据、测试和专属配置
├── docs/      # PRD、Product Spec、Feature 规格、架构和验证证据
├── evals/     # 按需创建，保存项目级验收用例与检查关联
├── README.md
├── AGENTS.md
└── CLAUDE.md
```

- 根目录只保留项目级文档、验收定义和真实跨服务编排文件。
- 前端专属内容不得散落到 `frontend/` 外；后端、Agent、LLM 和数据服务专属内容不得散落到 `backend/` 外。
- 不为目录整齐凭空添加 workspace、Compose、CI、数据库或部署设施。

## 文档职责

- `docs/PRD.md`：唯一产品级需求事实源，记录用户价值、范围、稳定需求 ID 和 Given/When/Then 验收。
- `docs/specs/product-spec.md`：唯一项目级总行为合同，记录跨 Feature 对象、状态、不变量、共享交互、安全恢复和兼容规则。
- `docs/specs/feature-map.md`：已确认 Feature 边界、需求/PSC 归属、优先级和依赖的唯一事实源。
- `docs/specs/FNNN-<slug>/spec.md`：单个 Feature 的行为、状态、边界和验收。
- `docs/specs/FNNN-<slug>/plan.md`：该 Feature 的实现方案、影响范围、顺序、风险和回退。
- `docs/specs/FNNN-<slug>/tasks.md`：可独立验证的任务、依赖、完成证据和验证方法。
- `docs/architecture/architecture.md`：框架、依赖、数据、服务边界和技术决策。
- `docs/verification/`：记录真实命令、退出状态、可观察结果和未验证项。
- `evals/FNNN.json` 与按需创建的 `evals/product.json`：引用已有 AC / PSC 的验收用例与检查绑定；业务合同仍以 PRD / Spec 为准。检查实现放入对应工程的测试目录。

## 技术基线与真实命令

- React / TypeScript / Vite 前端；Python 3.13 / FastAPI 后端。精确依赖分别锁在 `frontend/package-lock.json` 和 `backend/uv.lock`。
- 实现位于 `backend/src/order_fulfillment/`；`ingestion` 负责 F001，`modeling` 负责 F002；`application` 与 `reasoning` 负责 F003—F006。React 页面和共用证据组件位于 `frontend/src/App.tsx`，样式在 `style.css`。独立本体展示位于 `frontend/src/ontology/`，上游图形适配位于 `frontend/src/vendor/ontology-playground/`，只读接口在 `modeling/viewer.py`，入口 `/ontology`。
- Semantica 0.7.0 的接入、本体/图及推理接口已实际调用；内置 EvoOntology MCP 管理语义版本、轨迹、查看与演化；LangGraph 1.2.14 / SqliteSaver 3.1.1 管理持久化核查及人工恢复。
- 本地原生解析＋Docling/RapidOCR，JSONL 交接；SQLite 管理来源、发布、判断、事项与变化。不可变来源/模型版本和检查点在 `backend/.runtime`，禁止当作纯缓存整体删除。
- OpenRouter 默认 `deepseek/deepseek-v4-pro-0813`；密钥仅从进程环境接收。学员版没有个人凭证库读取入口；计费调用须明确范围，不得重置账本绕过额度。
- 安装：`uv sync --project backend --locked`；`npm --prefix frontend ci`。
- 构建：`npm --prefix frontend run build`。启动：`backend/.venv/bin/python backend/scripts/start.py`；停止：`backend/.venv/bin/python backend/scripts/stop.py`。
- 后端验证：`backend/.venv/bin/python -m pytest backend/tests/test_contracts.py -q`。浏览器验证在 `frontend` 下执行 `PLAYWRIGHT_BROWSERS_PATH=.runtime/browsers npx playwright test tests/business-language.spec.ts tests/product-ui.spec.ts tests/journey.spec.ts tests/delivery.spec.ts --grep-invert 本体浏览器`；会保留明确命名的本地验收事项。
- 当前入口、依赖/数据生命周期及本轮凭证范围见 [README](README.md)；实际结果见 [开发验证记录](docs/verification/implementation-2026-10-08.md)。

## 开发规则

- 只实现 Feature Map 中已确认且由当前请求授权的 Feature；保持 PRD、Product Spec、Feature Map、三件套、架构和实现一致。
- 产品范围或验收变化时使用 `$product-prd`；跨 Feature 合同变化时使用 `$product-spec`；Feature 边界或任务变化时使用 `$feature-spec-planning`。
- 使用 `$project-evals` 将本次 AC 具体化为用例，在实际工程中绑定并运行检查。用例结构通过只证明定义一致；完成验收需有效行为证据。变更时只更新受影响用例，原始日志和大报告不默认进入 Git。
- Task 按可独立验证的结果拆分，可以跨页面、服务、数据和测试；不得使用 FE、BE、INT 或 Pack 技术车道标签。
- 只有完成证据和最窄验证真实通过后才勾选 Task；需求变化先更新 PRD、Product Spec 和 Feature Map。
- 先映射用户旅程、状态、前后端合同和可见结果，再修改代码。
- 正常、加载、空、失败和成功状态服从产品实际需要，不用假成功或隐藏 mock 冒充真实结果。
- 每项验收只使用一个最窄且充分的验证方法；通过后记录证据并停止。
- 不读取、回显、提交或复制真实凭证；计费调用、外部写入和部署必须获得明确授权。
- 保留用户已有改动，不使用破坏性工作区回滚。

## Definition of Done

- 行为可追踪到已确认需求 ID 与验收标准；
- 直接受影响的页面、API、数据和后台状态一致；
- 最窄相关检查通过，核心旅程得到可观察结果；
- README、AGENTS、PRD、Product Spec、Feature Map、三件套、架构和验证证据已同步；
- 未执行项、外部依赖和剩余风险已如实记录。

## 项目交付

按当前授权范围交付项目源码、必要配置和文档。README 提供已验证的安装、启动、测试与构建命令；`docs/verification/` 记录验收结果、未验证项、外部依赖和已知限制。目录初始化或部分功能完成不得误报为整个项目交付完成。当前交付入口为 [docs/delivery/README.md](docs/delivery/README.md)，区分开发验收、目标环境接手和客户签收。

不默认附加培训或推广材料、演示截图或视频，也不为这些额外材料创建目录。开发验收所需的界面截图仍可作为验证证据。

## 学员源码版边界

当前为 `0.1.0-student-20261009`。Evo 运行依赖在 `backend/vendor/evoontology`；开发 Skills 另按课程资料安装。运行库和原作者环境未提供，按 README 指向 Part8 数据并初始化。历史验证报告只证明原开发范围，本次副本结果见 `docs/delivery/验收报告.md`。
