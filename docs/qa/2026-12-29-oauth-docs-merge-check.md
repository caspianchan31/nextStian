# OAuth 文档合并检查

- 检查范围：`README.md`、`README.zh-CN.md`、`docs/guides/oauth-mcp.md` 当前未提交改动。
- README 英文和中文均已补 OAuth 2.1、PKCE、动态公共客户端、refresh rotation、权限交集和哈希存储说明。
- `README.zh-CN.md` 已新增 OAuth 接入段，说明 `token_endpoint_auth_method=none`、`read` 必选 scope、登录前置条件和权限实时收窄。
- `docs/guides/oauth-mcp.md` 已补动态注册 curl 示例、scope 清单、登录前置条件和“只保存哈希”表述。
- 发现一个文档格式问题：`docs/guides/oauth-mcp.md` 客户端流程编号仍为 `1, 2, 2, 3, 4, 5, 7`，应改为 `1` 到 `7` 连续编号。
- 语义检查：指南关于成员关系变化已改成“下一次请求重新收窄权限”，与代码的实时角色交集逻辑一致。动态注册只创建公共客户端的描述与 `/api/oauth/register` 当前实现一致。

验收结论：内容方向通过，编号问题需在合并前修正。报告只读审查，未修改共享文档。
