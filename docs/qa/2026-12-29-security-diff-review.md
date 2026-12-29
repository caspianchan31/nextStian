> 独立审查报告，不是规则。记录于 2026-12-29，模型：未知。

# Key 二次编辑与同步改名安全审查

## 结论

当前实现没有发现可直接扩大 API Key 有效权限的越权路径。`PUT /api/admin/keys` 先读取目标 Key，再复用原有 `evaluateAdminKeyAccess`，成员只能编辑自己的 Key，非 Owner 管理员需要对原 Key 的全部空间具备管理权。新 scope 还会经过当前操作者的角色上限检查，运行时仍会和 Key 所属成员当前角色做交集。路径前缀会重新绑定到本次提交的授权空间，不能借用未授权空间的裸路径。

同步改名已经收敛到 `moveDoc` 同一事务。路径移动、frontmatter 标题、数据库标题、内容哈希和 revision 会一起更新，版本号递增两次，返回最终版本。授权仍使用原页面的 `tree` 和页面 `manage` 门禁，`syncTitle` 只能由已授权的重命名请求触发。

## 已验证的安全点

- `asUser` 先执行可信来源校验和登录会话校验，PUT 不接受匿名调用。
- 目标 Key 不存在或已吊销时返回 not found，避免泄露无权 Key 的细节。
- 非 Owner 管理员编辑其他用户 Key 时，目标空间需要全部可管理，不能通过改写 `spaceIds` 扩大到任意可读空间。
- `scope` 只接受固定枚举，`admin` 仍受角色交集约束。
- `pathPrefixes` 经过数量、NUL、规范化和空间绑定检查。
- `key_hash`、`key_prefix` 和 `id` 不在更新字段中，原始 secret 可以继续使用。
- 同步改名在单事务内检查页面权限，更新内容和 revision，避免移动成功而标题更新失败的半完成状态。
- 现有定向回归覆盖 Key 编辑原 secret/ID 保留、OAuth 页面 ACL、PKCE、refresh replay 和 consent CSRF。

## 剩余风险与建议

1. **缺少 API Key 权限变更审计事件**。编辑、吊销和签发目前没有一个统一的 `key.permission_changed` 事件，管理员难以追踪谁把哪些 scope、空间或路径改成了什么。建议记录 actor、key id、旧值摘要、新值摘要和时间，禁止记录 secret。
2. **更新没有乐观锁版本**。两个管理员同时编辑同一 Key 时采用最后写入者胜出，用户不会收到冲突提示。建议增加 `updatedAt` 或整数版本字段，并在 PUT 中接收 `expectedVersion`。
3. **吊销与编辑之间的窄竞态已收口**。`updateKey` 的 UPDATE 条件现在同时要求 `revokedAt IS NULL`，吊销先发生时返回 `404`，不会继续修改已吊销行。定向测试覆盖该场景。
4. **同步改名的 `title` 由路径 stem 生成**。中文标题、大小写和连字符会按文件名写入 frontmatter，符合“同步”语义，但未来可以在 UI 预览最终标题和 URL，避免用户误以为会自动做标题美化。
5. **当前 UI 只对页面重命名默认开启同步**。移动操作不会改变标题，这是合理的，但 API 文档应明确 `syncTitle` 仅用于 rename 语义。

## 验收建议

- 增加 revoke/update 并发测试，确认吊销获胜时 PUT 返回 404，且 Key 仍不可用。
- 增加非 Owner site admin、空间 admin、普通成员三种角色的编辑矩阵测试。
- 增加 revision 和审计事件断言，确保同步改名只生成预期的版本和事件。
