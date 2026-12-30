# SCIM 评估结论（v1.6）

日期：2026-12-30

## 结论

v1.6 不实现 SCIM，不新增依赖。现在没有组织级需求。账号和授权沿用 OIDC 登录、组到空间角色映射和邀请制本地账号。

`ROADMAP.md` v1.6 把 SCIM 列为可选项。其退出条件里的“SCIM 重复事件”本版不适用，改作将来接入时的准入测试。

## 评估的候选

以下依据 npm 上 1.7.32 的元数据、包内代码和官方文档（2026-12-30 查阅），没有安装运行。

| 候选 | 许可证 / 版本 | 与现状的关系 |
| --- | --- | --- |
| [`@better-auth/scim`](https://www.better-auth.com/docs/plugins/scim) | MIT / 1.7.32 | 与锁定的 `better-auth` 1.7.32 同版本，peer 范围满足。不依赖 organization 插件 |
| [organization 插件](https://www.better-auth.com/docs/plugins/organization) | MIT，随 `better-auth` 1.7.32 | 增加 `organization`、`member`、`invitation`（可选 `team`、`organizationRole` 等）表和自己的成员角色 |
| [admin 插件](https://www.better-auth.com/docs/plugins/admin) | MIT，随 `better-auth` 1.7.32 | 在 `user` 上使用 `role`、`banned`、`banReason`、`banExpires`，在 `session` 上增加 `impersonatedBy` |

版本和许可证来源：[npm `@better-auth/scim`](https://www.npmjs.com/package/@better-auth/scim)、[npm `better-auth`](https://www.npmjs.com/package/better-auth)、[仓库](https://github.com/better-auth/better-auth)。

## 接入会带来什么

### 数据

- 目录数据表：`scimConnectionBinding`、`scimSubject`、`scimUser`、`scimIdentityTombstone`、`scimProjectionGrant`、`scimGroup`、`scimGroupMember`。
- 使用插件托管连接时再加：`scimManagedConnection`、`scimManagedCredential`、`scimManagedConnectionEvent`。
- `scimUser` 保存用户名、邮箱、姓名、`externalId`、`active` 和其他目录属性。这是一份新的个人信息副本，需要纳入备份和保留策略。
- 插件不直接授予本项目的权限。停用处理和角色落地要由应用实现 `identity` / `projection` 回调。
- SCIM 请求要求适配器支持原生事务。当前 `drizzleAdapter` 配置没有开启 `transaction`，按官方文档，未开启时所有 `/scim/v2` 请求返回 501。开启会影响整个认证层，需要 PGlite 和 PostgreSQL 19 双引擎回归。
- 现有 `databaseHooks.user.create.before` 只放行 OIDC 回调建号。SCIM 建号路径需要单独设计和验证。

### 身份威胁面

- 长期 SCIM token：持有者可以批量建号、改资料、停用账号和改组。托管凭据只存 HMAC 摘要，带过期时间，支持轮换和撤销。我们仍要负责密钥保管、权限范围、到期提醒和异常告警。
- 重复事件：重复建号返回唯一性冲突。删除后用同一 `externalId` 重建时靠 tombstone 关联。应用回调必须幂等。
- 乱序事件：插件声明不支持 ETag。晚到的旧 PUT/PATCH 能否覆盖新状态，未核实。
- 停用账号：最后一个有效来源停用或删除时，插件删除该用户的会话。官方文档写明这不能阻止再次登录，应用要自己持久化停用状态。
- API Key 和 OAuth token：插件代码中未见撤销处理，必须由应用接到现有撤销流程。
- 历史公告：
  [GHSA-rjg6-39jm-rgg4](https://github.com/advisories/GHSA-rjg6-39jm-rgg4)（严重）、
  [GHSA-j8v8-g9cx-5qf4](https://github.com/advisories/GHSA-j8v8-g9cx-5qf4)（高）、
  [GHSA-2vg6-77g8-24mp](https://github.com/advisories/GHSA-2vg6-77g8-24mp)（低）。
  公告列出的受影响范围均不含 1.7.32。

## 不采用的理由

- 没有团队提出自动开通或回收账号的需求。
- 现有 OIDC 组映射、到期授权、访问复查、组同步预演与撤销覆盖当前的治理目标。没有 SCIM 时，目录侧的变更要到用户下次 OIDC 登录才同步，紧急停用仍由管理员手动执行。
- 接入要新增上述表、开启适配器事务，并长期维护一个高权限的入站接口。
- organization 插件和 admin 插件会带来第二套角色或停用状态，与 `user.role`、`space_members`、`user.disabledAt` 重叠。SCIM 插件本身不需要它们。

## 重新评估的触发条件

满足任一条即重开评估：

- 实际部署的团队要求由目录自动开通和回收账号。
- 合规要求离职账号在规定时限内停用，且不能依赖用户登录或管理员手动操作。
- 账号规模使手动停用和访问复查无法按期完成。

重开时重新核对版本、peer 依赖、安全公告和上表，并用目标 IdP 做重复、乱序、停用和重建的实测。

## 将来采用时的约束

- 优先用官方 `@better-auth/scim`，不自写 SCIM 协议层，不引入 organization 或 admin 插件承载角色。
- SCIM 组只能映射进现有 `space_members` 和组映射，保留手动授予与组同步授予的归属区分。不建第二套角色模型。
- 目录数据不能授予站点 `owner`，也不能放宽页面 ACL 或 API Key 的 scope 交集。
- 停用走现有撤销服务：写 `disabledAt`，撤销会话、API Key、OAuth access/refresh token 和未使用的邀请，并保留最后一个 owner 的保护。重新启用不恢复旧凭据。
- 事件处理幂等，乱序时不得让已停用账号或已移除授权复活。每次变更写现有审计事件，不记录 token。
- SCIM token 设过期时间和最小 scope，可轮换和即时撤销。功能默认关闭。
- 本地邀请登录和受限 API Key 保持为后备路径。
