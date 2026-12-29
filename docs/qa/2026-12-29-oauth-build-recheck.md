# OAuth 本地构建复核

- 时间：2026-12-29 UTC
- 范围：当前工作树的 OAuth 事务修复和机密客户端授权码交换改动
- 负责人：oauth_build_recheck 子代理

## 结果

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| `npx next build --webpack` | 通过 | Next.js 16.5.3 生产构建完成，23 个页面生成，OAuth discovery、authorize、token、register 路由均进入产物 |
| `npx vitest run tests/oauth.test.ts` | 通过 | 1 个文件，6 个测试通过，包含机密客户端必须提供 `client_secret` 的回归 |
| `npm test -- --reporter=dot`（受控环境） | 通过 | 31 个测试文件，365 个测试全部通过 |
| `npm test -- --reporter=dot`（默认沙箱） | 环境阻塞 | 30 个文件、361 个测试通过，3 个 webhook 用例因 `listen EPERM 127.0.0.1` 被环境拒绝监听而失败 |
| `npm run types:check` | 当前失败 | `lib/auth/oauth.ts:349` 的 `result.replayFamilyId` 联合类型被 Drizzle `eq` 推断为 `never`。这是一处待合入的类型修复，不是构建器错误 |

## 结论

Webpack 生产构建和 OAuth 定向测试可复现通过。全量测试在允许本机监听时全部通过。提交前必须先修复 `types:check` 的 `replayFamilyId` 类型，再重新运行类型检查、定向 OAuth 测试和生产构建。
