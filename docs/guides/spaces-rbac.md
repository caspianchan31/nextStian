# 账号、空间与权限

页面级 ACL 会在空间角色之上继续收窄权限。API Key 的 scope 与角色对应关系见 [oauth-mcp.md](oauth-mcp.md#当前权限交集)。

## 三级空间可见性

NextStian 支持在单一实例内按业务域或团队拆分多个知识空间（默认空间为 `main`，**新建空间默认强制为 `private`**，避免误建后立刻公网暴露）：

| 可见性 | 匿名访客 | 已登录非空间成员 | 显式空间成员 | `/llms.txt` 与检索暴露范围 |
| --- | --- | --- | --- | --- |
| **`public`** | 只读 | 只读 | 按空间角色授权 | 公网匿名可读可索引 |
| **`internal`** | 拒绝（统一 `404`） | 只读 | 按空间角色授权 | 仅登录团队成员与授权 Bearer Key |
| **`private`** | 拒绝（统一 `404`） | 拒绝（统一 `404`） | 按空间角色授权 | 仅空间成员与显式授权 Bearer Key |

> **切换 Public 二次确认**
>
> 将 `private` 或 `internal` 空间切换为 `public` 时，空间设置页会弹出二次确认对话框，提醒管理员核查是否存在内部凭据或机密文档，避免误公开整个空间与 `/llms.txt`。

## 空间四级 RBAC 角色矩阵

站点 `owner` 天然在全部空间持有 `owner` 治理权；站点 `admin` 与 `member` 在空间内的能力严格取决于 `space_members` 显式授权：

| 空间角色 | 阅读与检索 | 编辑与审批 Proposal | 空间设置、Webhooks 与 Key 管理 | 调整成员角色范围 |
| --- | --- | --- | --- | --- |
| **`owner`** | 允许 | 允许 | 允许（含删除非 `main` 空间） | 任意角色（含 `owner` / `admin`） |
| **`admin`** | 允许 | 允许 | 允许 | 仅限 `editor` / `viewer` |
| **`editor`** | 允许 | 允许 | 禁止 | 禁止 |
| **`viewer`** | 允许 | 禁止 | 禁止 | 禁止 |

## `Key ∩ Creator` 实时权限交集模型

每一枚 API Key 均绑定创建人 `user_id`、显式授权空间列表 `spaceIds` 与固定绑定空间的路径前缀（`space:<spaceId>:<relPrefix>`）。在任意空间 $s$ 中，API Key $k$ 的实时有效权限集合严格定义为：

$$
\mathrm{Effective}(k, s) =
\begin{cases}
\varnothing & \text{if } s \notin \mathrm{SpaceIds}(k) \\
\mathrm{KeyScopes}(k) \cap \mathrm{CreatorSpaceScopes}(k, s) \cap \{\mathrm{read}\} & \text{if } \mathrm{allowMcpWrite}(s) = \mathrm{false} \\
\mathrm{KeyScopes}(k) \cap \mathrm{CreatorSpaceScopes}(k, s) & \text{otherwise}
\end{cases}
$$

- **防越权提权**：普通 `member` 签发的 Key 永远无法获得 `admin` 域能力；当创建人被移出某私有空间或降为 `viewer` 时，其已签发的所有 Key 立刻在下次请求失去对应权限。
- **单空间熔断**：关闭空间设置的 `allow_mcp_write` 开关后，API Key 的所有写域均被剥离，仅保留只读能力。

## 全出口统一 `404` 无侧信道隔离

对于调用主体无权读取的 `private` 或 `internal` 空间，NextStian 在全部外部入口坚持**统一返回 `404`（不区分「不存在」与「无权限」）**，防止攻击者枚举私有空间名或文档路径：

- 网页路由：`/docs/<space>/...`、`generateMetadata`、侧边栏目录树与空间切换器；
- AI 与检索入口：`/llms.txt`、`/llms-full.txt`、`*.md`、`Accept: text/markdown`、`/api/search`；
- 数据与运维入口：`/api/stats`、`/api/spaces/<space>/assets/<id>`、`/api/admin/export`、`/api/admin/proposals`、`/api/admin/spaces/<space>/webhooks`；
- MCP 入口：20 个 MCP 工具、MCP Resources（`resources/list` / `resources/read`）与 3 个内置 Prompts。

## 账号与站点角色

NextStian 使用 **Better Auth**（Drizzle PostgreSQL 适配器）管理人类用户身份与会话 Cookie，并与系统级 RBAC 深度集成：

- **默认关闭公开自注册**：任何人无法在登录页自行注册账号，防止内网或公网部署被陌生人闯入。
- **站点级角色（Site Role）**：分为 `owner`（站点所有者，天然具备所有空间治理权限）、`admin`（站点管理员，可邀请成员与管理成员账号）与 `member`（普通成员，按空间角色矩阵授权）。
- **防缓存泄露**：所有鉴权接口、登录态页面与非公开资源响应强制附加 `Cache-Control: private, no-store` 与 `Vary: Authorization, Cookie`。

首个 Owner 用 `npm run setup` 或 `NEXTSTIAN_SETUP_TOKEN`（不少于 24 个字符）创建，步骤见 [README](../../README.zh-CN.md#docker-compose-生产部署与运维)。

## 团队邀请（`/invite/[token]`）

1. 管理员在 `/keys` 页面的成员与邀请区块填写受邀者邮箱，选择角色（`MEMBER` 或 `ADMIN`，仅 Owner 可签发 `ADMIN`）和有效期（1、7、30 天，默认 7 天），点击「生成邀请链接」。
2. 数据库只存 Token 的 SHA-256 哈希，明文链接只展示一次。
3. 受邀者打开链接设置姓名和密码。链接只能使用一次，过期或被吊销后失效。

## 限流、同源保护与第三方登录

- 登录、初始化、邀请校验等接口有限流。反代部署时的客户端 IP 设置见 [README](../../README.zh-CN.md#docker-compose-生产部署与运维)。
- 公网域名必须列在 `NEXTSTIAN_ALLOWED_HOSTS`。写操作校验来源，拒绝跨站请求。
- GitHub / Google 登录默认关闭，同时配置 `GITHUB_CLIENT_ID` 与 `GITHUB_CLIENT_SECRET`（或 `GOOGLE_CLIENT_ID` 与 `GOOGLE_CLIENT_SECRET`）后启用，仍受邀请制约束。OIDC 单点登录的变量见 [`.env.example`](../../.env.example)。
