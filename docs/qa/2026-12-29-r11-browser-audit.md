# r11 公网页面与 OAuth 浏览器冒烟审查

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 检查范围

本次只读检查覆盖 r11 切换后的 test/formal 公网入口、登录门禁、OAuth discovery、protected resource metadata、健康端点和无凭据 MCP 响应。没有提交授权表单，没有签发 token，也没有修改业务数据。

## 结果

| 环境 | 首页 | 登录页 | OAuth AS metadata | Protected Resource | live | ready | MCP 无凭据 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `https://testnextstian.hedgly.si` | 307 | 200 | 200 | 200 | 200 | 200 | 401 |
| `https://nextstian.hedgly.si` | 307 | 200 | 200 | 200 | 200 | 200 | 401 |

首页的 307 是公开站点的预期入口跳转。未登录请求 `/api/oauth/authorize` 均返回同源 `/login?oauth_return=...` 的 302，说明登录门禁和 OAuth 返回地址拼装正常。

## 浏览器回归边界

r10 已完成真实 Chrome 授权同意页回归，包含 scope 展示、允许/拒绝按钮和页面 ACL、空间成员关系、路径前缀、`allow_mcp_write` 提示。r11 只修改 token 校验和失效逻辑，没有修改授权页或登录页。以上 r11 公网冒烟确认两个域名仍可到达这些页面和 metadata，正式环境没有代替用户点击“允许”，因此没有产生正式 token。

## 结论

r11 的公网页面、登录门禁和 OAuth 发现链路正常。需要完整授权同意页交互时，应在具备测试登录态的浏览器中按既有 r10 流程执行，避免在正式环境代替用户批准授权。
