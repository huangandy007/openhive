# Specification Quality Checklist: 语音专有名词表（全局默认 + 项目/案件）

**Purpose**: Validate specification completeness and quality before proceeding to planning
**Created**: 2026-12-28
**Feature**: [spec.md](../spec.md)

## Content Quality

- [x] No implementation details (languages, frameworks, APIs)
- [x] Focused on user value and business needs
- [x] Written for non-technical stakeholders
- [x] All mandatory sections completed

## Requirement Completeness

- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Requirements are testable and unambiguous
- [x] Success criteria are measurable
- [x] Success criteria are technology-agnostic (no implementation details)
- [x] All acceptance scenarios are defined
- [x] Edge cases are identified
- [x] Scope is clearly bounded
- [x] Dependencies and assumptions identified

## Feature Readiness

- [x] All functional requirements have clear acceptance criteria
- [x] User scenarios cover primary flows
- [x] Feature meets measurable outcomes defined in Success Criteria
- [x] No implementation details leak into specification

## Notes

- 需求唯一来源：`docs/superpowers/specs/2026-12-28-voice-glossary-design.md`；范围严格限定为设计确认的“全局默认表 + 项目/案件词表”，不增加未被要求的自动导入、纠错词对、个人词表、统计或额外界面；非目标全部列入 Out of Scope。
- 关于「实现细节」：spec 中出现的 PostgreSQL `auth.voice_glossary`、`/openhive/voice/*`、设置/语音面板入口、现有 STT 默认配置等均为设计文档与澄清已确认的产品/部署/验收契约；具体代码结构、SQL 迁移写法、路由挂载与算法留待 plan 阶段。
- TDD 契约：FR-001..FR-024 全部编号且可测；TDD-001..TDD-010 规定用例先行、FR 覆盖守卫、红→绿→变异、独立测试、测试分层、断言口径、隔离与「未跑即未覆盖」；真实案件词表效果与真栈人工验收必须单独记录；STT 按会话热词/多节点拓扑属于 Phase 2，不在 MVP 计为已覆盖。
- 无 [NEEDS CLARIFICATION]：词表内容范围、双层作用域、存储位置、额度（全局 100/项目 200/生效 200）、权限、入口、降级/旧兼容、临时验证清理均已在设计讨论与澄清确定。
- 2026-12-28 澄清落库 5 项：① MVP 不含 STT 按会话热词下发链路（前端取热词、WS 配置消息、STT 启动层改造、80 条截取列入 Phase 2）；② 项目词表仅项目属主（owner）可写，普通成员只读，平台管理员仅维护全局表，不新增项目管理员角色；③ MVP 入口 = 文档语音面板“专有名词”弹窗 + 现有设置/管理入口的全局默认表管理员页，不新建独立项目设置页/项目侧栏入口；④ 审计仅行内元数据 created_by/time，不写 auth.audit_event/差异摘要，词条原文不写日志；⑤ 既有环境变量 OPENHIVE_VOICE_GLOSSARY 不自动迁移/导入，保持兼容读取，管理员按需在新界面重建。
- 结论：全部条目通过；2026-12-28 澄清 5 项已整合并校验，可进入 `/speckit-plan`。
