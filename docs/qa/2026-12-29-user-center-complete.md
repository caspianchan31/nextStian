# 用户中心补全记录

> 记录日期：2026-12-29

## 范围

本批只处理用户中心，不改层级目录和版本核对文档审批流程。

- 保留当前账号摘要，显示名称、邮箱和角色。
- 保留登录设备列表，可刷新设备、撤销其他设备或退出当前设备。
- 新增“常用入口”，提供文档阅读、API Key、空间设置和提案审批的快捷入口。
- 新增用户中心内的浅色 / 深色偏好切换，复用现有主题状态并提供 `aria-pressed` 状态。

## 变更文件

- `app/(shell)/account/page.tsx`
- `components/user-center-tools.tsx`

## 验证

- `npm run types:check` 通过。
- `npx vitest run tests/editor-qualify.test.ts --reporter=dot` 通过，7 个测试通过。
- `npx next build --webpack` 通过，Next.js 产物包含 `/account` 路由。

## 状态

本地代码和构建已验证。尚未由本子任务单独部署，正式环境部署与真实浏览器回归由主代理统一执行。
