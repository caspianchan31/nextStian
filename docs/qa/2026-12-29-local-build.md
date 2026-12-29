# 本地构建核验

> 记录时间：2026-12-29 UTC

## 环境

- 工作目录：`/Users/cfywork/Documents/开源项目维护/nextStian`
- Node.js：`v26.15.0`
- npm：`11.21.3`
- Next.js：`16.5.3`
- 构建器：Turbopack

## 结果

### 类型检查

命令：`npm run types:check`

结果：通过。`next typegen` 成功，`tsc --noEmit` 成功。耗时约 `0.89s`。

### 生产构建

命令：`npm run build`

结果：通过。Turbopack 编译、TypeScript、静态页面生成和页面优化均完成。共生成 23 个静态页面，API、OAuth、MCP、编辑器和文档路由均被识别。耗时约 `6.14s`。

构建输出显示 `agentUpgrade` 实验能力处于 caution 状态，这是 Next.js 的实验特性提示，不是构建失败。

## 结论

当前代码可以在本地直接完成类型检查和生产构建。此前远端构建变慢或失败的主要原因来自远程 Docker 基础镜像被清理，不是源码无法构建。后续部署可优先在本地构建验证通过后再构建远端镜像。

## 完整测试补充

- `npm test -- --reporter=dot` 通过。
- 31 个测试文件、363 个测试全部通过，耗时约 14.28 秒。
- 输出中的 Better Auth `User not found`、`Invalid password` 和 KaTeX strict-mode 提示来自预期安全测试路径，没有形成失败断言。
