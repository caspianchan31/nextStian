# v2.5 数据库视图方案

记录于 2027-01-01，基线 `origin/main` 39c5ea8。调研见 [`2026-12-31-reuse-review.md`](2026-12-31-reuse-review.md) 的“数据库视图（v2.5）”和“v2.5 数据库视图”两节。

## 模型

数据库就是一个普通页面，它的直接子页面就是行。没有新的“数据库”对象，页面的权限、回收站、移动、导入导出、修订历史照常适用。

### 属性定义：存在数据库页面的 frontmatter

```yaml
---
title: 需求池
database:
  properties:
    - { key: status, name: 状态, type: select, options: [未开始, 进行中, 完成] }
    - { key: due, name: 截止, type: date }
---
```

- 类型：`text`、`number`、`select`、`multi_select`、`date`（`YYYY-MM-DD`）、`checkbox`、`url`。
- `key` 是行里存值用的名字，建好后界面不让改；`name` 是显示名，可以随便改。
- 上限：每个数据库 50 个属性，每个单选/多选 100 个选项。
- 放在 frontmatter 里，所以改属性定义会留一条修订，能回滚，导出的 MDX 里也带着。MCP 用现有的 `read_doc` 读、`replace_doc` 或 `batch_write` 写（`update_frontmatter` 只收平铺的值，放不下嵌套的 `database` 和 `properties`），不加新工具，不改现有工具的参数。并发修改靠现有的 `expectedVersion` 冲突检查。

### 属性值：存在每一行的 frontmatter

```yaml
---
title: 登录页改版
properties:
  status: 进行中
  due: 2027-01-15
---
```

- 值放在 `properties` 这一个键下面，不和 `title`、`icon`、`full` 这些现有字段混在一起。
- 所有写入（网页、REST、MCP 的 `create_doc`、`replace_doc`、`update_frontmatter`）在服务端走同一套检查：只检查这次改了的属性，值必须符合父页面里的定义。没改的旧值即使已经不符合（比如选项被删了）也不拦，读的时候标成“无效值”。
- 不是数据库子页面的页面，`properties` 只做结构检查（值只能是文字、数字、布尔或文字列表）。
- 表格里连续改同一行：同一个人 10 分钟内的属性修改合并成一条修订，沿用现有自动保存的合并规则。

### 视图定义：存在新表 `database_views`

多人同时调整视图（列顺序、排序、筛选）时，如果存进页面 frontmatter 会互相覆盖版本号，所以单独建表（迁移 `0023_database_views`，只新增表）。字段：所属空间、数据库页面、名称、类型（`table`，后续加 `board`、`calendar`）、配置（显示哪些列、排序、筛选，JSON）、位置、创建人、时间。页面被彻底删除时视图跟着删；页面在回收站里时视图读不到。

视图配置里只存属性 `key`，不存行 ID，所以视图本身不会泄露任何页面。

迁移编号：0022 已经被 `0022_document_links` 用了，`0023_database_views` 排在它后面（`idx: 23`，`when` 1799040000000，比 0022 大）。drizzle 只执行 `when` 比已执行的最后一条还大的迁移，所以以后新加的迁移 `when` 都要继续往上加。

## 权限

- 读视图：必须能读数据库页面本身（否则统一 404）。
- 行：逐行检查页面权限链（含受限子页面、祖先页面）和 API Key 的路径范围。读不到的行在排序、筛选、计数之前就被去掉，任何返回值（行、总数、筛选结果数）都只按可见行算。
- 改属性：需要那一行的编辑权限。只读 Key 不能写，提议模式 Key 走现有的提议流程。
- 改属性定义、建/改/删视图：需要数据库页面的编辑权限。
- 空间隔离：所有查询都带 `space_id`，跨空间传 ID 一律 404。

## 分几个 PR

1. **本 PR**：属性定义和编辑、表格视图（列显隐、排序、筛选、多个表格视图）、新建行、行内编辑。REST 接口放在 `/api/spaces/{slug}/databases/...`，先不进 `/api/v1` 稳定契约。
2. 看板：按单选属性分组，拖拽改值，手动排序用分数索引（`@atlaskit/pragmatic-drag-and-drop`，已有依赖）。
3. 日历：按日期属性排，拖拽改日期（`@fullcalendar/react` 标准版）。
4. 人员属性（候选名单按空间权限过滤）、MCP 专用工具（如 `query_database`）、接口进 `/api/v1` 契约、行数多时的虚拟滚动和服务端索引。

## 明确不做

- relation、rollup、公式：推迟到 v2.5 之后。relation 要逐个检查目标页面权限，否则会通过关联泄露标题。
- 本期不做：人员属性（第 4 个 PR）、模板、跨数据库视图、把行从侧栏隐藏、选项改名时自动改已有行、CSV 导入。
- 第一个 PR 一个数据库最多显示 500 行，超出时提示，不做分页和虚拟滚动；frontmatter 不加索引，查询按现有的 `(space_id, parent_id)` 索引走，排序筛选在服务端内存里做。

## 借用

- 表格：`@tanstack/react-table`（已有依赖，管列模型和显隐）。
- 校验：`zod`（已有依赖），属性定义、值、视图配置各一份 schema，网页、REST、MCP 共用。
- 筛选结构参考 Notion API 的 filter JSON，做成 `{ property, op, value }` 的简化版。
- 自写部分：单元格编辑器、筛选面板、权限过滤。没有现成库能接上我们的页面权限链。
