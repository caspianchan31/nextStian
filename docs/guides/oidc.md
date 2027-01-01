# OIDC 单点登录配置指南

NextStian 支持接入一个由管理员配置的 OpenID Connect 身份提供方，流程为 Authorization Code + PKCE。密码登录和邀请制保持不变。防护设计见 [OIDC 威胁模型](../security/oidc-threat-model.md)，组同步的日常操作见[身份与治理手册](governance.md#oidc-组同步)。

## 在身份提供方注册应用

- 应用类型选机密客户端（有 client secret），授权类型选 Authorization Code，启用 PKCE（S256）。
- 回调地址填 `<BETTER_AUTH_URL 的来源>/api/auth/callback/oidc`，例如 `https://docs.example.com/api/auth/callback/oidc`。
- 身份提供方要提供 discovery 文档，其中包含 `issuer` 和 `jwks_uri`。
- 换取令牌的响应里必须带 ID token，只返回访问令牌的身份提供方无法登录。
- 让身份提供方返回 `sub`、`email`、`email_verified` 和 `name`。要做组映射时，还要返回组声明。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `NEXTSTIAN_OIDC_DISCOVERY_URL` | discovery 文档地址，必须是 HTTPS |
| `NEXTSTIAN_OIDC_CLIENT_ID` | 客户端 ID |
| `NEXTSTIAN_OIDC_CLIENT_SECRET` | 客户端密钥，只放在环境变量或密钥管理系统里 |
| `NEXTSTIAN_OIDC_NAME` | 身份提供方名称，默认“团队单点登录” |
| `NEXTSTIAN_OIDC_SCOPES` | 逗号分隔，默认 `openid,profile,email` |
| `NEXTSTIAN_OIDC_AUTO_PROVISION` | `1` 或 `true` 时为陌生身份自动建号，默认关闭 |
| `NEXTSTIAN_OIDC_GROUPS_CLAIM` | 组声明的名称，默认 `groups` |
| `NEXTSTIAN_OIDC_GROUP_SPACE_ROLES` | 组到空间角色的映射 |

前三项必须同时设置，全部留空表示不启用。只设了一部分、discovery 地址不是 HTTPS 或映射格式有误时，认证接口会直接报错，密码登录也一起失败，所以改完配置要马上验证登录。改动后需要重启服务。

生产环境还要设置 `BETTER_AUTH_URL`（对外的 HTTPS 地址）、`BETTER_AUTH_SECRET` 和 `NEXTSTIAN_ALLOWED_HOSTS`。

## 账号从哪里来

默认只允许已有账号使用单点登录。按邮箱关联已有账号，要求两边的邮箱都已验证：

- 身份提供方返回 `email_verified: true`。
- 本地账号的邮箱已验证。首次初始化的所有者和通过**绑定邮箱的邀请**创建的账号满足这一条；通过不绑定邮箱的邀请创建的账号不满足。

不满足时登录页返回 `account_not_linked`。没有匹配账号时返回 `signup_disabled`。

开启 `NEXTSTIAN_OIDC_AUTO_PROVISION` 后，陌生身份首次登录会创建账号，站点角色是 `member`。开启前确认身份提供方只允许应当访问本站的人使用这个应用。

每次单点登录都会用身份提供方返回的姓名和邮箱更新本地账号。

## 组到空间角色

```dotenv
NEXTSTIAN_OIDC_GROUP_SPACE_ROLES=engineering=docs:editor,readers=handbook:viewer
```

- 角色只能是 `viewer`、`editor` 或 `admin`。空间要事先建好，不存在的空间会被忽略。
- 同一空间命中多个组时取最高角色。
- 手动授予的成员关系优先，组同步不改它。组同步只修改和撤销自己授予的角色。
- 身份提供方里的组变动在本人下次单点登录时生效。
- 组声明可以是字符串数组，也可以是空格或逗号分隔的字符串，最多取 200 个。
- ID token 同时带 `sub` 和 `email` 时，资料只从 ID token 读取，这时组声明也必须放在 ID token 里。否则从 userinfo 端点读取。

不支持按邮箱域名映射空间。

## 停用与离职

在身份提供方停用账号只能阻止他下一次单点登录，已有的会话、API Key 和 OAuth 授权仍然有效。人员离开时要在 NextStian 里停用账号。停用后密码登录和单点登录都拿不到新会话。

## 从密码登录迁移

开启 OIDC 后密码登录照常可用，两种方式可以并行一段时间。目前没有只允许单点登录的开关。

1. 核对邮箱。单点登录按邮箱关联已有账号，不区分大小写，两边的邮箱都要已验证（见“账号从哪里来”）。通过不绑定邮箱的邀请创建的账号关联不上，也没有界面把它标为已验证，这些人继续用密码登录。
2. 先不开 `NEXTSTIAN_OIDC_AUTO_PROVISION`，只让已有账号关联。设置三个必填变量后重启，用所有者账号试一次单点登录，再用密码登录确认没受影响。
3. 通知成员改用单点登录。关联后账号同时保留密码和单点登录。首次单点登录会用身份提供方的姓名和邮箱覆盖本地资料，之后用密码登录要填新邮箱。
4. 要用组映射时，先在“OIDC 组同步”里预演。预演只覆盖至少单点登录过一次的账号。已有的手动成员关系不随组变化，要交给组同步管理，在成员操作里选“交还给组同步管理”。
5. 确认已有账号都关联好后，再按需要开启自动建号。

只清空 `NEXTSTIAN_OIDC_GROUP_SPACE_ROLES` 而保留 OIDC，每个人下次单点登录时会撤销组同步授予的全部角色，手动授予的不受影响。

## 关闭 OIDC 与回退

清空三个必填变量并重启，登录页不再显示单点登录按钮，其他登录方式不变。

- 关联过的账号仍可用密码登录，邮箱是最后一次单点登录时身份提供方给的邮箱。
- 自动建号的账号没有密码，关闭后登录不了。关闭前先给这些人设好密码：站点管理员在用户中心对他“重置密码”，这会结束他的会话并撤销他的 API Key 和 OAuth 授权。所有者账号不能这样重置，要在服务器上运行 `npm run admin:recover -- --email <邮箱> --reset-password`。关闭后也能用同样的办法补救。
- 组同步授予的成员关系保留当时的角色，之后不再随组变化。“OIDC 组同步”在未配置 OIDC 时无法预演或应用，需要收回的角色请在空间成员里手动移除。
- 重新开启后，已关联的账号不用重新关联，组同步在每个人下次单点登录时按当前映射重新计算。

## 排查

| 现象 | 常见原因 |
| --- | --- |
| 登录页没有单点登录按钮 | 三个必填变量不完整，或 discovery 地址不是 HTTPS |
| 点击后报错找不到 provider | discovery 文档拉取失败，或缺少 `issuer`、`jwks_uri`，查看服务日志 |
| `state_mismatch` | 登录用了太久、换了浏览器，或 `BETTER_AUTH_URL` 与访问地址不一致 |
| `issuer_mismatch`、`unable_to_get_user_info` | discovery 的 `issuer` 与令牌不一致、client ID 填错，或服务器时间偏差过大 |
| `account_not_linked`、`signup_disabled` | 见“账号从哪里来” |
| 403 `Cross site request rejected` | 回调不是浏览器的顶层跳转，例如登录页被嵌在 iframe 里，或反向代理改写了 `Sec-Fetch-Mode`、`Sec-Fetch-Dest` |
| 身份验证通过后仍然报 `unable_to_get_user_info` | 令牌响应里没有 ID token，检查应用类型和 scope 是否包含 `openid` |
