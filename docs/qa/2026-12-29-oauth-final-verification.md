# OAuth 2.1 最终验证记录

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 已合并到当前工作树的改动

- 授权码兑换在事务内校验客户端状态、client secret、redirect URI、PKCE 和一次性消费。
- refresh token rotation 在事务内以条件更新保证同一 token 至多一次成功。并发重放会在事务外撤销整个 family，避免回滚撤销结果。
- refresh token 在用户被停用后会拒绝续期并撤销 family。已签发 access token 会在用户停用或 OAuth client 被撤销后立即失效。
- 动态注册客户端仍是公共客户端，不发 client secret。机密客户端的授权码兑换现在必须提供正确 secret。
- README、README.zh-CN、OAuth 指南和设计决策已补齐 Agent 接入、scope、动态注册、明文不落库和实时权限收窄说明。

## 当前验证结果

- `npm run types:check` 通过。
- `npx next build --webpack` 通过。Next.js 16.5.3 Webpack 生产构建完成，23 个静态页和全部 OAuth 路由产物生成成功。
- `npx vitest run tests/oauth.test.ts --reporter=dot` 通过，9/9。
- `npx vitest run tests/oauth.test.ts tests/page-permissions.test.ts tests/mcp-v05.test.ts --reporter=dot` 通过，32/32。
- 受控环境 `npm test -- --reporter=dot` 通过，31 个测试文件、367 个测试全部通过。
- 默认沙箱中 Turbopack 和 3 个 webhook 测试曾因本机端口监听 `EPERM` 失败。使用 Webpack 构建器和允许本机监听的受控环境复核后通过，这属于环境限制，不是代码失败证据。
- test/formal 的 r10 部署、健康检查、OAuth discovery、动态注册、MCP 401、Chrome 授权同意页和错误路径已完成真实回归。正式环境没有代替用户点击“允许”，因此没有签发正式 token。

## 已知后续边界

- 动态注册客户端目前没有公开撤销端点，后续应增加管理员撤销与清理能力。
- PKCE challenge 比较仍可进一步统一为常量时间比较。
- `path_prefix` 在授权时会绑定到用户可读空间集合，后续可增加显式空间选择以减少多空间授权时的歧义。
