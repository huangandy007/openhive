"""知识库格式契约的唯一出处（data-model §1–§3 / contracts）。

**同一字面量只允许出现在本文件一处**（``LEARNINGS #002-06``）：列名、枚举、
初始化目录/文件、大小上限都从这里导出，其它脚本与模板测试只能引用，不得另抄一份。
"""

# 知识库格式版本（写入 .kb-schema.md 的 generator_version；与平台资产版本无关）。
SKILL_VERSION = "1.0.0"
SCHEMA_VERSION = 1

# 根目录固定文件名（T003/T005 欠账归一，避免各脚本另抄字面量）。
LEDGER_NAME = "台账.tsv"
CACHE_NAME = ".kb-cache.json"
CONFLICTS_NAME = ".conflicts.json"
LOG_NAME = "log.md"
INDEX_NAME = "index.md"
RECYCLE_PREFIX = "raw/_回收站/"
TEXT_PREFIX = ".kb-text/"

# 台账 16 列（顺序固定，data-model §3.1 / contracts §1.1）。
LEDGER_COLUMNS = (
    "标题",
    "类型",
    "来源",
    "日期",
    "文号",
    "发文机关",
    "业务条线/警种",
    "密级",
    "状态",
    "存放位置",
    "原文路径",
    "正文路径",
    "摘要页",
    "消化状态",
    "登记时间",
    "更新时间",
)

# 台账枚举（逐字，contracts §1.2）。键必须存在于 LEDGER_COLUMNS。
DOC_TYPES = ("文章", "上级文件", "方案", "计划", "简报", "考核数据", "其他")
DOC_SOURCES = ("本人撰写", "上级下发", "收集")
CLASSIFICATIONS = ("公开", "内部", "秘密", "机密", "绝密", "未标注")
# 需要在登记/编译前提醒「是否允许进入知识库」的三级（FR-017，唯一出处）。
MARKED_CLASSIFICATIONS = ("绝密", "机密", "秘密")
DOC_STATUSES = ("草稿", "定稿", "报送", "归档", "已删除")
LOCATIONS = ("工作区", "raw", "回收站")
DIGEST_STATUSES = ("已登记", "已编译", "需复核", "需人工处理")

# 页面置信度闭集（data-model §7.1；validate_step1 / create_page 共用）。
CONFIDENCE_LEVELS = ("EXTRACTED", "INFERRED", "AMBIGUOUS", "UNVERIFIED")

# 派生页（汇编 / 查询 / 会话结晶）的目录、格式闭集与固定置信度（data-model
# §7.5–7.7，contracts/skill-cli.md §7）。
SYNTHESIS_DIRECTORY = "wiki/synthesis"
SESSION_DIRECTORY = "wiki/synthesis/sessions"
QUERY_DIRECTORY = "wiki/queries"
SYNTHESIS_FORMATS = ("report", "compare", "timeline", "annual", "writing-reference")
DERIVED_PAGE_CONFIDENCE = "INFERRED"

# 归档目录映射（contracts §8 / data-model §4）与 Windows 保留名（唯一出处）。
ARCHIVE_CATEGORY_BY_TYPE = {
    "文章": "本人文章",
    "上级文件": "上级文件",
    "方案": "方案计划",
    "计划": "方案计划",
    "简报": "简报",
    "考核数据": "考核数据",
    "其他": "其他",
}
WINDOWS_RESERVED_NAMES = frozenset(
    ["CON", "PRN", "AUX", "NUL"]
    + ["COM%d" % number for number in range(1, 10)]
    + ["LPT%d" % number for number in range(1, 10)]
)

# 删除的确认阈值与 journal 容量规避（T013 / contracts §9）。
# 内联预算按条目累计 base64 大小；超出者转 move 临时子树。
DELETE_CASCADE_PAGE_THRESHOLD = 5
PURGE_INLINE_TOTAL_MAX_BYTES = 1536 * 1024

# 检索层闭集与上限（contracts/skill-cli.md §5；catalog_query 专用）。
QUERY_MODES = ("search", "catalog", "context", "reference")
QUERY_DEFAULT_LIMIT = 5
QUERY_MAX_LIMIT = 5
QUERY_DEFAULT_STATUSES = ("归档", "草稿", "报送", "定稿")
QUERY_EXCERPT_CHARS = 200
QUERY_CONTEXT_CHARS = 4000
QUERY_SEGMENTS_PER_KEYWORD = 3
QUERY_SEGMENTS_TOTAL = 15

LEDGER_ENUMS = {
    "类型": DOC_TYPES,
    "来源": DOC_SOURCES,
    "密级": CLASSIFICATIONS,
    "状态": DOC_STATUSES,
    "存放位置": LOCATIONS,
    "消化状态": DIGEST_STATUSES,
}

# 初始化精确创建的 20 个目录（data-model §1.1）。
INIT_DIRECTORIES = (
    "工作区",
    "工作区/_模板",
    "raw",
    "raw/documents",
    "raw/documents/上级文件",
    "raw/documents/本人文章",
    "raw/documents/方案计划",
    "raw/documents/简报",
    "raw/documents/考核数据",
    "raw/notes",
    "raw/assets",
    "raw/_回收站",
    ".kb-text",
    "wiki",
    "wiki/sources",
    "wiki/topics",
    "wiki/entities",
    "wiki/synthesis",
    SESSION_DIRECTORY,
    "wiki/queries",
)

# 初始化精确写入的 26 个文件（data-model §1.2）：13 份内容文件 + 13 份 .gitkeep。
INIT_CONTENT_FILE_TARGETS = (
    "AGENTS.md",
    "使用说明.md",
    "purpose.md",
    "index.md",
    "台账.tsv",
    ".kb-schema.md",
    ".kb-cache.json",
    "log.md",
    "工作区/_模板/文章.template.md",
    "工作区/_模板/方案.template.md",
    "工作区/_模板/简报.template.md",
    ".kb-text/.gitignore",
    CONFLICTS_NAME,
)

INIT_GITKEEP_DIRECTORIES = (
    "raw/documents/上级文件",
    "raw/documents/本人文章",
    "raw/documents/方案计划",
    "raw/documents/简报",
    "raw/documents/考核数据",
    "raw/notes",
    "raw/assets",
    "raw/_回收站",
    "wiki/sources",
    "wiki/topics",
    "wiki/entities",
    SESSION_DIRECTORY,
    "wiki/queries",
)

INIT_FILE_TARGETS = INIT_CONTENT_FILE_TARGETS + tuple(
    directory + "/.gitkeep" for directory in INIT_GITKEEP_DIRECTORIES
)

# .kb-schema.md 的 limits 块（data-model §2）。
SCHEMA_LIMITS = {
    "max_file_bytes": 20 * 1024 * 1024,
    "max_unzip_bytes": 50 * 1024 * 1024,
    "max_text_chars": 2_000_000,
    "max_xlsx_sheets": 8,
    "max_xlsx_rows_per_sheet": 200_000,
    "max_xlsx_sheet_cells": 20_000_000,
    "max_xlsx_workbook_cells": 40_000_000,
}

# 支持抽取 / 登记的扩展名（唯一出处，data-model §1 / contracts §2）。
# ``lib/text_extract.FORMAT_BY_EXTENSION`` 直接引用本表，lint 也只从这里取。
FORMAT_BY_EXTENSION = {
    ".docx": "docx",
    ".xlsx": "xlsx",
    ".html": "html",
    ".htm": "html",
    ".md": "md",
    ".markdown": "md",
    ".txt": "txt",
    ".csv": "csv",
    ".pdf": "pdf",
}
SUPPORTED_EXTENSIONS = tuple(FORMAT_BY_EXTENSION)

# 体检扫描口径（data-model §12，lint_kb.py 专用）。
LINT_TOP_DIRECTORIES = ("raw", "工作区")
LINT_SKIP_PREFIXES = (RECYCLE_PREFIX.rstrip("/"), "工作区/_模板")
LINT_REQUIRED_DOCS = ("AGENTS.md", "使用说明.md")
LINT_UNPROCESSED_STATUSES = ("需人工处理", "需复核")

# 发布包与 journal 上限（plan.md Constraints / data-model §10）。
PACKAGE_MAX_FILES = 80
PACKAGE_MAX_BYTES = 2 * 1024 * 1024
JOURNAL_MAX_BYTES = 5 * 1024 * 1024
