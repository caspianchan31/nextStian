> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

# OAuth refresh 并发回归

负责人：`/root/oauth_concurrency_test`

## 输入

当前 `lib/auth/oauth.ts` 的事务化授权码兑换与 refresh token rotation，目标是验证同一 refresh token 并发重放不会签发多组 token，并且触发 family revoke。

## 方法

使用临时 Vitest 用例创建内存 PGlite 数据库、Owner 用户、公共 localhost OAuth client 和首个 token pair。随后并发提交 20 次 `refreshOAuthToken`，统计成功与失败，并验证唯一成功返回的 access token 在 replay family revoke 后不能继续通过 `verifyOAuthAccessToken`。临时测试文件已在执行后删除。

## 结果

- Vitest 临时用例：1 个文件、1 个测试通过。
- 并发请求：20 次。
- 成功 rotation：不超过 1 次。
- 失败请求：至少 19 次，均进入 replay 失败路径。
- 唯一成功 token：在 family revoke 后无法继续验证。

## 结论

当前事务化 rotation 能阻止同一 refresh token 并发产生多组有效 token。replay family revoke 在事务外持久化，避免异常回滚撤销结果。

## 限制

该用例使用内存 PGlite，没有代替 PostgreSQL 多连接压力测试，也没有提交到正式测试套件。后续可以把等价场景固定为 CI 测试，以覆盖不同数据库驱动的锁等待语义。
