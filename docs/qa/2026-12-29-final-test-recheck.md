# r11 最终测试复核

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 复核范围

只读核对 OAuth、页面权限、MCP 定向测试以及生产构建证据。没有改源码、配置、数据库或部署文件。

## 可复核结果

- `npx vitest run tests/oauth.test.ts tests/page-permissions.test.ts tests/mcp-v05.test.ts --reporter=dot`
  - 3 个测试文件通过，32 个测试通过，耗时约 2.38 秒。
  - 输出中的 MCP SDK capability warning 仅表示测试客户端未声明 resources/prompts capability，不是失败。
- `npm run types:check`
  - 通过。Next route types 生成成功，`tsc --noEmit` 无错误。
- `npx next build --webpack`
  - 通过。Next.js 16.5.3 Webpack 生产构建完成，23 个静态页面生成成功，OAuth discovery、authorize、register、token 和 MCP 路由均出现在路由清单中。
- 项目验证文档 `docs/qa/2026-12-29-oauth-final-verification.md` 记录的受控全量回归为 31 个测试文件、367 个测试通过，与本次定向复核结果一致。

## 残余风险与边界

- 本次复核没有重新执行受控环境全量测试，沿用现有最终验证记录中的 31/367 结果。
- 默认沙箱对 webhook 本机监听曾返回 `EPERM`，全量结果需在允许本机监听的受控环境复核。该环境限制已在最终验证文档中记录。
- 动态 OAuth client 尚无公开撤销端点，PKCE challenge 比较仍可进一步统一为常量时间比较，`path_prefix` 仍按当前用户可读空间集合解释。
- 真实正式站浏览器冒烟和 r11 部署健康检查由 `docs/qa/2026-12-29-r11-browser-audit.md` 与 `docs/deployment/2026-12-28-155-server.md` 记录，本任务未代替正式用户提交 OAuth 同意。
