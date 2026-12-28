> 历史参考，不是规则。记录于 2026-12-28，模型：未知。

# issue #5 波次 3 页面层级与 MCP ACL

## 本波次决定

- 继续采用 Notion 风格的页面对象模型。每篇文档通过稳定的 `document_id` 表示页面，根页面的 `parent_id` 为空，子页面通过 `parent_id` 关联父页面。
- 保留现有 path、folder_meta 和 MCP path 作为兼容投影，先提供页面层级基础接口，不在本波次重写旧 URL、导入导出或目录 UI。
- MCP `resources/list` 在列出资源前执行页面权限过滤，restricted 页面没有授权时不进入资源目录。

## 已实现

- `documents.parent_id` 自引用字段和 `0006_page_hierarchy.sql` 迁移。
- REST 创建页面支持 `parentId`。
- 服务层提供子页面列表和页面面包屑读取。
- 读取字段补齐 `parentId`，缺失面包屑统一返回 404。
- MCP Resource 列表复用页面 ACL 判定，restricted 页面过滤回归已加入 `tests/mcp-v05.test.ts`。

## 155 验证

- 镜像 `nextstian:0.5.0-issue5-hierarchy-mcp-20261228` 已部署测试与正式 Compose。
- `npm run types:check` 通过。
- 页面层级、页面权限、MCP、proposals 定向测试共 41 项通过。
- `npm run verify` 25/25 通过。
- 两套数据库均确认存在 `access_mode`、`parent_id` 和 `document_permissions`，应用和数据库容器 healthy，live、ready、stats 均返回 200。

## 明确未完成

- 父页面 restricted 时，所有后代入口的统一祖先链门禁仍需补齐。
- 嵌套页面树、拖动排序和整棵子树移动尚未实现。
- 搜索、`llms.txt`、导出、附件、提案审批和 MCP Tools 写入仍需逐入口接入页面 ACL。

## 祖先 ACL 收口补充

- `5c4466d` 接入 `canReadPageChain`，沿 live `parent_id` 检查所有祖先页面。受限父页面不可见时，子页面不会从摘要、目录、子页面列表、读取或写入入口泄露。
- `dd1b1f5` 将祖先链检查接入 MCP `resources/list`。
- `16092e8` 修复服务器构建发现的 Map 类型错误。
- 155 服务器最终验证为类型检查通过、页面权限/页面层级/MCP/proposals 共 42 项通过，`npm run verify` 25/25 通过。测试与正式均运行 `nextstian:0.5.0-issue5-ancestor-acl2-20261228`。
