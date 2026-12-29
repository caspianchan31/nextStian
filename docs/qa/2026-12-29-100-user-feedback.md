> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 100 路用户旅程回归

### 方法

- 在测试环境 `https://testnextstian.hedgly.si` 并发运行 100 路 HTTP 用户旅程，每类 10 路。
- 覆盖文档首页、使用指南、MCP 介绍、部署说明、Key 页面、MCP 演练台、提案页、空间设置、编辑页和 OAuth discovery。
- 另用真实 Playwright 浏览器检查页面标题、首屏标题、导航和控制台错误。

### 结果

- 100/100 请求返回 HTTP 200。
- 中位响应时间为 1.54 秒，P95 为 2.40 秒，最大值为 2.98 秒。
- 页面首屏标题和中文内容均正常，未发现路由级 404、空白页或跨空间跳转。
- 代表性浏览器检查曾发现所有页面都会请求 `/favicon.ico`，r9 已修复为 `200 image/x-icon`，控制台错误已关闭。

### 已处理意见

- 用户反馈希望 Agent 接入更明确。已在 OAuth 指南、README 和 Key 页面接入配置中增加 MCP OAuth 配置示例和首次浏览器授权说明。
- 用户反馈 OAuth 登录同意操作需要防伪造。授权页已增加同源校验和短时 HttpOnly consent cookie，授权码不会由跨站表单直接签发。
- 用户反馈 OAuth 令牌应继续遵守页面权限。OAuth principal 现在继承授权用户的页面 ACL 身份，同时仍受 scope、空间角色和路径前缀限制。
- `/favicon.ico` 的 404 已补充 `app/favicon.ico`，r9 部署后真实请求返回 `200 image/x-icon`，控制台错误已关闭。

### 后续建议

- 继续补充登录态下的多角色旅程，包括 viewer、editor、space admin 和 site owner。
- 在接入配置卡片中根据客户端能力区分 OAuth 自动发现和 API Key 兼容模式，避免用户误以为所有 Agent 都自动支持 OAuth。
- 将 P95 首屏响应时间纳入每次发布验收，目标保持在 2.5 秒以内。

### r9 收口与新增体验反馈

- r9 已部署测试和正式环境。两套 `/api/health/ready`、OAuth discovery 和 Protected Resource metadata 返回 200，MCP 未带凭据返回 401。
- `/favicon.ico` 已由 r9 修复，真实请求返回 `200 image/x-icon`，此前的浏览器控制台 404 已关闭。
- 用户提出 Key 权限需要二次编辑。新增 `PUT /api/admin/keys`，在原 Key 上更新名称、scope、路径、授权空间和写入模式，保留原始 Key 明文、`id` 和哈希。页面新增“编辑权限”入口，保存后原连接配置继续有效。
- 用户提出重命名时标题和文件名应同步。页面重命名默认勾选“同步更新页面标题和文件名”，接口支持 `syncTitle: true`，同时更新路径与 frontmatter 标题，并保留可取消的独立路径改名选项。
- Key 二次编辑和同步改名的定向回归均已通过。登录态多角色旅程仍列为后续补测项。
