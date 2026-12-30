# OIDC 威胁模型

范围是管理员配置的 OIDC 单点登录和组到空间角色映射。配置方法见 [OIDC 配置指南](../guides/oidc.md)。

## 信任关系

- 身份提供方是受信任方。能控制它、它的账号目录或签名密钥的人，能以关联账号的身份登录并改变组归属。
- 能修改服务器环境变量或数据库的人拥有全部权限。
- 浏览器、回调请求的参数和网络路径不受信任。

## 要保护的东西

会话、账号归属、空间角色，以及 client secret。

## 威胁与防护

| 威胁 | 已实现的防护 | 自动化测试 |
| --- | --- | --- |
| 授权码被截获后兑换 | PKCE (S256)；换取令牌时还要求 client secret | 登录成功路径 |
| 把别人的回调塞给受害者（登录 CSRF） | `state` 与发起登录的浏览器 cookie 绑定，一次性使用并会过期 | `state` 错误、换浏览器、重放 |
| 伪造或挪用回调中的 ID token | 按 discovery 的 JWKS 验签，校验 `iss`、`aud`、`exp`，并核对本次登录的 `nonce` | 签名、签发者、受众、过期、`nonce` 错误 |
| 绕过 ID token 校验 | 令牌响应没有 ID token 时拒绝登录；不接受客户端提交的 ID token | 令牌响应缺 ID token、客户端提交 ID token |
| 用户改写自己的组声明 | 组声明只由身份提供方回调写入 | 登录用户提交组声明 |
| 混用另一个签发者的响应 | 回调带 `iss` 参数时必须与 discovery 一致 | `iss` 不一致 |
| 用相同邮箱接管本地账号 | 关联已有账号要求两边邮箱都已验证 | 任一侧未验证 |
| 陌生人自助获得账号 | 自动建号默认关闭；新账号只是站点 `member` | 关闭自动建号 |
| 组映射给出过大权限 | 只按管理员配置的映射授予，最高到空间 `admin`，手动授予优先，只撤销同步自己授予的角色 | 跨空间隔离、撤组 |
| 停用账号继续登录 | 停用账号时结束会话，且不再签发新会话 | 停用后登录 |
| 回调的跨站放行被滥用 | 只对回调路径的顶层 `GET` 导航忽略 `Sec-Fetch-Site`；Host 白名单、一次性 `state` 和浏览器 cookie 照常校验 | 脚本请求、iframe、其他认证路径、陌生 Host、`POST` |
| 配置错误导致弱连接 | discovery 地址必须是 HTTPS；配置不完整时拒绝启用 | 配置校验 |
| 密钥进入日志 | 认证日志在输出前脱敏 | 无专门的 OIDC 用例 |

自动化测试在 `tests/oidc-login.test.ts`、`tests/oidc-config.test.ts`、`tests/oidc-groups.test.ts`、`tests/oidc-cross-site-callback.test.ts` 和 `tests/auth-identity-hardening.test.ts`。其中的身份提供方是测试进程内的模拟实现，没有覆盖具体厂商。

## 运营方需要承担的部分

- 身份提供方侧开启多因素认证，并限制谁能使用这个应用。
- 对外只提供 HTTPS，正确设置 `BETTER_AUTH_URL` 和 `NEXTSTIAN_ALLOWED_HOSTS`。
- 定期轮换 client secret。
- 人员离开时在 NextStian 里停用账号。身份提供方的停用不会结束已有会话和 API Key。

## 未覆盖

SCIM、单点登出、身份提供方发起的登录和按邮箱域名映射空间均未实现。
