# 附件媒体库与 MCP 短链上传

## 支持的图片格式与安全红线

NextStian 为每个知识空间提供独立的附件媒体库，所有上传（无论来自网页抽屉还是 MCP 短链）都会经过严格的二进制魔数校验，**绝不轻信文件扩展名或客户端 `Content-Type`**：

| 允许格式 | 魔数特征 | 单文件体积上限 | 安全策略 |
| --- | --- | --- | --- |
| `PNG` | `89 50 4E 47 0D 0A 1A 0A` | `10 MiB` | 允许 |
| `JPEG` | `FF D8 FF` | `10 MiB` | 允许 |
| `WebP` | `RIFF....WEBP` | `10 MiB` | 允许 |
| `GIF` | `GIF87a` / `GIF89a` | `10 MiB` | 允许 |
| `AVIF` | ISO BMFF `ftypavif` / `ftypavis` | `10 MiB` | 允许 |
| `SVG` / 其他 | XML 脚本载体 | — | **严格禁止**（防止内联 XSS 攻击） |

> **附件下载响应沙箱**
>
> 所有图片读取路由（`GET /api/spaces/<space>/assets/<id>`）均强制附加 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`；对于非 `public` 空间或携带鉴权凭据的请求，同时下发 `Cache-Control: private, no-store` 且对无权主体统一返回 `404`。

## 存储后端配置：本地卷 vs S3 / Cloudflare R2

默认情况下，NextStian 直接将附件写入本地持久化卷（无需额外部署 MinIO）；当配置 `NEXTSTIAN_S3_*` 环境变量后，自动切换至 **Node 原生 AWS SigV4 + `fetch`** 直连 S3 兼容对象存储（零臃肿 AWS SDK 依赖）。

### 本地持久化卷（默认）

```dotenv
# 默认目录：.nextstian/assets（Docker Compose 已挂载独立持久化卷）
NEXTSTIAN_ASSETS_DIR=/app/.nextstian/assets
```

### S3 / Cloudflare R2

```dotenv
NEXTSTIAN_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
NEXTSTIAN_S3_REGION=auto
NEXTSTIAN_S3_BUCKET=nextstian-assets
NEXTSTIAN_S3_ACCESS_KEY_ID=your-access-key
NEXTSTIAN_S3_SECRET_ACCESS_KEY=your-secret-key
# 可选：路径前缀与 Path-Style 开关
NEXTSTIAN_S3_PREFIX=spaces
NEXTSTIAN_S3_FORCE_PATH_STYLE=true
```

## 网页端附件库

在阅读页或在线编辑页点击顶栏右侧 **附件库** 胶囊即可唤起右侧非模态悬浮抽屉：

- 支持拖拽上传或点击选择本地光栅图片；
- 展示缩略图、文件名、等宽文件体积与像素尺寸；
- 一键 **复制 Markdown**（`![alt](/api/spaces/<space>/assets/<id>)`）或直接插入光标处；
- 文档正文通过原生 HTML `img` 元素渲染（不走 Next.js 图片优化代理），自动携带浏览器会话 Cookie，确保 `internal` 与 `private` 空间图片无缝鉴权加载。

## MCP 5 分钟一次性短链上传

由于 JSON-RPC 文本协议不适合直接传输多兆字节 Base64 二进制，AI Agent 上传图片采用两步**短链令牌（Short-Lived Single-Use Upload URL）**工作流：

**步骤 1**

Agent 调用 MCP 工具 `create_asset_upload`（需具备目标空间的 `write` 权限，且 Key 的 `write_mode` 必须为 `direct`），声明 `space`、`filename` 与 `contentType`。

**步骤 2**

服务端在数据库签发一枚 **5 分钟有效、单次防重放** 的加密上传令牌，返回 `uploadUrl`（`PUT /api/assets/upload/<token>`）与预生成 Markdown 引用。

**步骤 3**

Agent 向 `uploadUrl` 直接发送原始图片二进制流；服务端原子校验令牌未过期、未被消费且文件魔数与体积合规后落盘，立刻将令牌标记已消耗，防止重放上传。

## 短链上传接口参考（OpenAPI）

```yaml
openapi: 3.1.0
info:
  title: NextStian Asset Upload API
  version: 0.5.0
paths:
  /api/assets/upload/{token}:
    put:
      summary: 使用 MCP 一次性短链令牌上传光栅图片
      description: 校验 5 分钟有效且未被消费的令牌，按文件魔数验证 PNG/JPEG/WebP/GIF/AVIF（最大 10 MiB）后持久化存储。
      parameters:
        - name: token
          in: path
          required: true
          description: 由 MCP create_asset_upload 签发的一次性上传令牌
          schema:
            type: string
      responses:
        '201':
          description: 上传成功并返回资产元数据与 Markdown 引用
          content:
            application/json:
              example:
                asset:
                  id: ast_9f3c2a1b4d8e
                  spaceSlug: main
                  filename: architecture.png
                  mimeType: image/png
                  sizeBytes: 184320
                  url: /api/spaces/main/assets/ast_9f3c2a1b4d8e
                  markdown: "![architecture.png](/api/spaces/main/assets/ast_9f3c2a1b4d8e)"
        '400':
          description: 不支持的格式（如 SVG）、魔数不匹配或超出 10 MiB 限制
        '404':
          description: 令牌不存在、已过期或已被消费
```
