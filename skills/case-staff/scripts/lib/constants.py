"""data-model §9「状态字面量总表」——模板与校验器共用的唯一一份。

元组的顺序即展示顺序；校验器只做成员判断，模板说明行按同一顺序书写。
``T_DERIVED_STATUSES`` 不是可写状态：逾期由「期限早于今日且未完成」派生。
``PLATFORM_PARSE_STATUSES`` 是平台只读域，模板不抄写这些值。
"""

M_STATUSES = ("待归档", "已归档", "待归类")

E_LEGAL_KINDS = (
    "物证",
    "书证",
    "证人证言",
    "被害人陈述",
    "犯罪嫌疑人供述和辩解",
    "鉴定意见",
    "勘验检查辨认侦查实验等笔录",
    "视听资料电子数据",
    "待定",
)
E_STATUSES = ("草稿", "已确认", "已排除")

A_STATUSES = ("新发现", "分析中", "已证实", "已排除", "待补证")
A_CONFIDENCES = ("高", "中", "低")

F_STATUSES = ("未覆盖", "部分覆盖", "已覆盖")

L_STATUSES = ("待核查", "核查中", "已证实", "已排除", "转研判")

V_RESULTS = ("证实", "证伪", "部分证实")

T_STATUSES = ("待办", "进行中", "已完成", "已取消")
T_DERIVED_STATUSES = ("逾期",)

P_STATUSES = ("在逃", "已到案", "已处理", "待定")

# 校验器派生口径（从上面的受控状态派生，检查函数不再另写状态字面量）：
# 逾期只认未完成状态（data-model §6.3/§7）；到案 = 已到案 ∪ 已处理（§7 汇总校验）；
# 积压只认「待归类」行。
T_OPEN_STATUSES = tuple(status for status in T_STATUSES if status in ("待办", "进行中"))
M_PENDING_STATUSES = tuple(status for status in M_STATUSES if status in ("待归类",))
P_ARRIVED_STATUSES = tuple(status for status in P_STATUSES if status in ("已到案", "已处理"))
P_AT_LARGE_STATUSES = tuple(status for status in P_STATUSES if status in ("在逃",))

D_STATUSES = ("草稿", "待法制审核", "已签发", "已发放")

STAGE_STATUSES = ("未开始", "进行中", "已完成", "受阻", "退回")

PLATFORM_PARSE_STATUSES = ("未入队", "排队中", "解析中", "已解析", "有问题", "已跳过")

# 019 data-model §2.1–§2.2：摘录台账 Z（9 列，顺序即 FR-015）。
Z_LEDGER = "摘录/00-材料摘录台账.md"
Z_HEADER = (
    "摘录号", "M编号", "材料类型", "时间", "主体", "要点（事实）",
    "原文定位", "可作证据", "状态",
)
Z_TYPES = ("言词", "书证", "电子数据", "鉴定意见")
Z_EVIDENCE = ("待评估", "是", "否")
Z_STATUSES = ("草稿", "已核对")

# data-model §4.1 / references/命名与编号.md：我方新建文件名禁用词。
FORBIDDEN_FILENAME_WORDS = ("最终版", "最新", "修改版", "副本", "新建", "未命名")

# 结论列禁止罪名认定：只放最小标记（与「…罪」组合拦截），不写具体罪名。
CONCLUSION_CHARGE_MARKERS = ("构成", "涉嫌")
