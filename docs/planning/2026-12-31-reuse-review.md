# 写作体验、数据库视图、实时协作开源复用调研

记录于 2026-12-31。基线 `origin/main` 7590bf8（v2.0.1 之后）。只做调研，没有安装依赖，没有改代码，没有做原型。对应的版本计划是“写着顺手 → 数据库视图 → 团队同时编辑”，三块都要。同日重排版本号后，三块分别放在 v2.2、v2.5、v2.6，见 `ROADMAP.md` 的 Planned Order。

## 许可证规则

项目是 AGPL-3.0，但 `CLA.md` 保留了商业双授权，所以：

- MIT、Apache-2.0、BSD、ISC：可以作为依赖，也可以复制代码。BSD 要保留版权声明。
- MPL-2.0：只能作为不修改的依赖。
- AGPL、GPL、BSL、SSPL、Sustainable Use、付费扩展、托管服务：只参考做法，不复制代码，不引入。

## 核对方式

- 星数、最近推送、是否归档：GitHub 公开 API，2026-12-31 查询。
- 许可证：仓库 LICENSE 原文或 npm 元数据，下表逐条注明。
- 版本和 peer 依赖：`npm view`。主代理复核了 TanStack Table、FullCalendar、FileHandler、pragmatic-drag-and-drop、Hocuspocus transformer、approx-string-match、Playwright 的 npm 元数据，以及 Hypothesis、pragmatic-drag-and-drop 的 LICENSE 原文和 yjs/yhub 的许可证。
- Docmost、Outline 的做法来自阅读它们的源文件，只记思路。调研时下载的源文件只放在本机临时目录，没有进入仓库。

## 结论

- 编辑器继续用现有的 Tiptap 3.35.3 和自写的 MDX 往返，不换成 BlockNote、Novel 或 BlockSuite。
- 拖拽统一用 Atlassian 的 `pragmatic-drag-and-drop`（Apache-2.0），侧栏页面树、看板和表格行排序共用一个库。
- 表格用 TanStack Table 和 TanStack Virtual（MIT），日历用 FullCalendar 标准版 7.x（MIT）。
- 实时协作用 Hocuspocus、Yjs 和 Tiptap 的协同扩展（MIT），协同服务自托管。权限复查、代次重建和多人归属参考 Docmost 与 Outline 的做法，代码自写。
- 块级评论锚点按 W3C `TextQuoteSelector` 存储，定位参考 Hypothesis 的 `match-quote.ts`（BSD-2），模糊匹配用 `approx-string-match`（MIT）。
- 就地编辑、自动保存、属性写回、撤权通知和 MCP 冲突处理是项目自己的数据模型，没有可直接用的库，要自写。

### 统一拖拽库

两份调研给出的方案不一样：写作调研选了 pragmatic-drag-and-drop，数据库调研选了 dnd-kit。最后统一用 pragmatic-drag-and-drop，原因如下：

- 它基于浏览器原生拖拽，和 `components/app-shell.tsx` 现在的写法一致，不接管 fumadocs 侧栏的渲染。
- `-hitbox` 的 tree-item 能区分放在上方、放在下方和成为子页面三种落点，侧栏排序正需要这个。
- 仓库维护活跃（12810 星，2026-12-31 有推送），核心包没有 React peer 依赖。官方示例里也有看板。
- dnd-kit 的稳定线（`@dnd-kit/core` 6.3.1）最后发布在 2024-12，新版 `@dnd-kit/react` 还在 0.x。

### FullCalendar 版本

`@fullcalendar/react` 7.2.0 依赖 `@fullcalendar/core` 7.2.0，月、周、列表等视图都从它的子路径导入（如 `@fullcalendar/react/daygrid`）。`@fullcalendar/daygrid` 和 `@fullcalendar/interaction` 的 npm latest 仍是 6.1.22，它们要求 core 为 `~6.1.22`，不能和 7.x 混装。7.x 的 peer 依赖还要求 `temporal-polyfill`。timeline、resource 等 premium 插件是商业许可，不能引入。

## 候选项目

### 写着顺手（v2.2）

| 项目 | 许可证 | 星数、最近推送 | 能借什么 | 结论 |
| --- | --- | --- | --- | --- |
| [ueberdosis/tiptap](https://github.com/ueberdosis/tiptap) | MIT（npm 已核） | 39426，2026-12-30 | `@tiptap/extension-file-handler` 3.35.3 负责粘贴和拖入文件；`@tiptap/extension-image` 3.35.3 可选 | 采用为依赖。FileHandler 的 peer 依赖要求 `@tiptap/extension-text-style` 3.35.3 |
| [atlassian/pragmatic-drag-and-drop](https://github.com/atlassian/pragmatic-drag-and-drop) | Apache-2.0（LICENSE 已核） | 12810，2026-12-31 | `@atlaskit/pragmatic-drag-and-drop` 4.0.2、`-hitbox` 3.0.1、`-react-drop-indicator`、`-auto-scroll` | 采用为依赖 |
| [microsoft/playwright](https://github.com/microsoft/playwright) | Apache-2.0（npm 已核） | 103956，2026-12-31 | `@playwright/test` 1.66.1，覆盖 Chromium、Firefox、WebKit 和手机视口 | 采用为开发依赖 |
| [lukasbach/headless-tree](https://github.com/lukasbach/headless-tree) | MIT | 912，2026-11-24 | 树状态、拖拽、键盘和无障碍 | 备选。要替换整个侧栏 |
| [TypeCellOS/BlockNote](https://github.com/TypeCellOS/BlockNote) | 主体 MPL-2.0，`@blocknote/xl-*` 为 GPL-3.0 | 10463，2026-12-30 | 斜杠菜单、拖拽把手、文件块的交互 | 参考做法。自带块结构和 Markdown 转换，会替换我们的 MDX 往返 |
| [steven-tey/novel](https://github.com/steven-tey/novel) | Apache-2.0 | 16470，2025-01-18 | 图片上传占位和上传中状态 | 参考做法。依赖 Tiptap 2，不兼容 3.35 |
| [docmost/docmost](https://github.com/docmost/docmost) | AGPL-3.0 | 22783，2026-12-31 | 阅读即编辑、页面树拖拽、图片上传的交互 | 只参考做法 |
| [outline/outline](https://github.com/outline/outline) | BSL 1.1（2030-12-22 转 Apache-2.0） | 41733，2026-12-31 | 就地编辑，自动保存与版本历史分开 | 只参考做法 |
| [makeplane/plane](https://github.com/makeplane/plane) | AGPL-3.0 | 64865，2026-12-30 | 编辑器的图片上传和块菜单 | 只参考做法 |
| [toeverything/blocksuite](https://github.com/toeverything/blocksuite) | MPL-2.0 | 6145，2026-12-21 | 无 | 不用。它的编辑引擎不是 ProseMirror |
| [jameskerr/react-arborist](https://github.com/jameskerr/react-arborist) | MIT | 3725，2026-12-28 | 无 | 不用。它自带渲染，会替换侧栏 |

### 数据库视图（v2.5）

| 项目 | 许可证 | 星数、最近推送 | 能借什么 | 结论 |
| --- | --- | --- | --- | --- |
| [TanStack/table](https://github.com/TanStack/table) | MIT（npm 已核） | 28926，2026-12-28 | `@tanstack/react-table` 9.3.8 提供列模型、排序、过滤、分组、列宽和列显隐，peer 为 `react>=18` | 采用为依赖 |
| [TanStack/virtual](https://github.com/TanStack/virtual) | MIT | 7276，2026-12-30 | `@tanstack/react-virtual` 3.15.6 做行虚拟滚动 | 采用为依赖 |
| [fullcalendar/fullcalendar](https://github.com/fullcalendar/fullcalendar) | 标准版 MIT（npm 已核），premium 插件为商业许可 | 20864，2026-12-17 | `@fullcalendar/react` 7.2.0 及其 `/daygrid` 子路径 | 采用为依赖，只用标准版 |
| [Comcast/react-data-grid](https://github.com/Comcast/react-data-grid) | MIT | 7693，2026-12-31 | 现成的可编辑单元格和键盘导航 | 备选。7.0.0 仍是 beta |
| [schedule-x/schedule-x](https://github.com/schedule-x/schedule-x) | MIT | 2630，2026-12-30 | 日历视图 | 备选。会带进 preact |
| [react-querybuilder](https://github.com/react-querybuilder/react-querybuilder) | MIT | 1766，2026-12-31 | 规则 JSON 结构 | 参考做法。解包 2580 KB，太重 |
| [baserow/baserow](https://github.com/baserow/baserow) | 主体 MIT，`premium/`、`enterprise/` 另有许可 | 6630，2026-12-30 | 字段类型、类型转换规则、视图配置模型 | 参考 MIT 部分的设计。技术栈是 Django 和 Vue |
| [glideapps/glide-data-grid](https://github.com/glideapps/glide-data-grid) | MIT | 5470，2026-12-26 | 无 | 不用。peer 只到 React 18，Canvas 渲染对中文输入法不友好 |
| [nocodb/nocodb](https://github.com/nocodb/nocodb) | Sustainable Use License | 65866，2026-12-30 | 视图和过滤的交互 | 只参考做法 |
| [teableio/teable](https://github.com/teableio/teable) | 主应用 AGPL-3.0 | 22151，2026-12-31 | 在 Postgres 上做多维表格的思路 | 只参考做法 |
| [twentyhq/twenty](https://github.com/twentyhq/twenty) | 主体 AGPL-3.0，另有企业许可文件 | 62980，2026-12-30 | 表格和看板视图的交互 | 只参考做法 |
| [AppFlowy-IO/AppFlowy](https://github.com/AppFlowy-IO/AppFlowy) | AGPL-3.0 | 81111，2026-12-23 | 网格、看板、日历三视图切换 | 只参考做法 |

### 团队同时编辑（v2.6）

v2.0 评估已核过 Yjs、y-protocols、y-prosemirror、Hocuspocus、Tiptap 协同扩展的许可证，都是 MIT，见 [`docs/decisions/2026-12-30-v2.0-collab-evaluation.md`](../decisions/2026-12-30-v2.0-collab-evaluation.md)。

| 项目 | 许可证 | 星数、最近推送 | 能借什么 | 结论 |
| --- | --- | --- | --- | --- |
| [ueberdosis/hocuspocus](https://github.com/ueberdosis/hocuspocus) | MIT | 2720，2026-12-22 | `onAuthenticate`、`connection.readOnly`、`closeConnections`、`sendStateless`、`DirectConnection.transact`、`onStoreDocument` 防抖 | 采用为依赖 |
| `@hocuspocus/transformer` 4.11.0 | MIT（npm 已核） | 同上 | `TiptapTransformer`。必须传入我们自己的扩展，默认的 StarterKit 不认只读块节点 | 采用为依赖 |
| y-prosemirror 1.3.7、`@tiptap/y-tiptap` 3.3.3 | MIT | 未单独查 | `prosemirrorJSONToYDoc`、`updateYFragment` | 采用为依赖 |
| [hypothesis/client](https://github.com/hypothesis/client) | BSD-2-Clause（LICENSE 已核） | 745，2026-12-28 | `src/annotator/anchoring/match-quote.ts`：按原文、前文、后文模糊匹配并打分 | 复制单个文件并保留版权声明，改成在 MDX 纯文本上定位 |
| `approx-string-match` 2.0.3 | MIT（npm 已核，无运行时依赖） | npm 更新于 2026-11-15 | Myers 算法的容错子串查找 | 采用为依赖 |
| [W3C Web Annotation](https://www.w3.org/TR/annotation-model/) | W3C 规范 | 不适用 | `TextQuoteSelector` 和 `TextPositionSelector` 的字段结构 | 采用数据结构 |
| `fast-check` 5.0.1 | MIT | 未单独查 | 随机操作序列测试，失败时自动缩到最短 | 采用为开发依赖，用于原型 |
| [docmost/docmost](https://github.com/docmost/docmost) | AGPL-3.0 | 22783，2026-12-31 | 协同令牌、撤权复查频道、多人归属 | 只参考做法 |
| [outline/outline](https://github.com/outline/outline) | BSL 1.1 | 41733，2026-12-31 | 状态代次、`DocumentReset`、首次建房加行锁、状态压缩 | 只参考做法 |
| [yjs/yhub](https://github.com/yjs/yhub)（原 y-redis） | AGPL-3.0（API 已核） | 311，2026-12-26 | 无 | 不用。需要多实例时改用 Hocuspocus 的 MIT Redis 扩展 |
| [jamsocket/y-sweet](https://github.com/jamsocket/y-sweet) | MIT | 1029，2025-12-04 | 无 | 不用。一年没有推送 |
| [y-websocket](https://github.com/yjs/y-websocket) | MIT | 717，2026-11-18 | 无 | 不用。缺少鉴权和关连接的钩子 |
| [BlockNote](https://github.com/TypeCellOS/BlockNote) 评论、[tiptap-comment-extension](https://github.com/sereneinserenade/tiptap-comment-extension) | MPL-2.0；MIT | 10463；511 | `ThreadStoreAuth` 的权限划分 | 不用。两者都把评论 ID 写进正文，转回 MDX 就丢 |
| PartyKit、Liveblocks、Tiptap Cloud | MIT；商业托管 | 不适用 | 无 | 不用。前者面向 Cloudflare，后两者是托管服务 |
| [Automerge](https://github.com/automerge/automerge)、[Loro](https://github.com/loro-dev/loro) | MIT | 6821；6400 | 无 | 不用。要整套替换 Yjs，Tiptap 3 的协同扩展只支持 Yjs |

## 各需求的方案

### v2.2 写着顺手

| 需求 | 借用 | 自写部分 |
| --- | --- | --- |
| 阅读页就地编辑 | Next.js `dynamic()` 按需加载现有 `components/block-editor.tsx` | 阅读和编辑视图的切换、权限判断、离开提示。`/edit` 保留给源码和分屏 |
| 块编辑默认开启 | 无 | 所有空间（含存量空间）默认开启，做法见“已拍板”第 2 条 |
| 自动保存 | 无 | 直接保存到页面，同一作者的连续编辑合并为一条修订，做法见“已拍板”第 1 条 |
| 粘贴或拖入图片上传 | `@tiptap/extension-file-handler` | 接到现有附件上传接口，做上传占位和失败提示。图片现在是只读的行内原子（`lib/editor/schema.ts`），改动后要重跑往返测试 |
| 侧栏同级拖拽排序 | pragmatic-drag-and-drop 的 tree-item 命中区和落点指示器 | 把三种落点翻译成接口调用。跨父页面移动和定位要合并成一个事务，见“已拍板”第 3 条 |
| 浏览器自动化测试 | `@playwright/test` | 覆盖建页面、拖拽、块编辑保存、图片粘贴、版本冲突，桌面和手机各一套。真实输入法和 iOS Safari 仍需人工验证 |

### v2.5 数据库视图

采用“数据库就是父页面，每行是一个子页面，属性存在子页面 frontmatter”的方案。Notion 公开 API 的数据模型就是每行一个页面，Obsidian Bases 用笔记的 frontmatter 生成表格视图，这两个是先例。

| 需求 | 借用 | 自写部分 |
| --- | --- | --- |
| 表格视图 | TanStack Table、TanStack Virtual | 8 种单元格编辑器：文本、数字、单选、多选、日期、人员、复选框、URL |
| 看板视图 | pragmatic-drag-and-drop | 拖拽后写回属性值和排序键，要经过页面权限和修订 |
| 日历视图 | `@fullcalendar/react` 7.x | 日期属性和事件的映射，拖拽改日期后写回 |
| 过滤、排序、分组 | 参考 Notion API 的 filter/sort JSON 结构 | 用 zod 定义规则，在服务端翻译成 Drizzle 查询；过滤器界面自写 |
| 保存视图 | 无 | 新建 `database_views` 表。如果把视图存进父页面 frontmatter，多人同时改视图会互相覆盖 |
| 属性定义和校验 | 类型转换规则参考 Baserow | 每种属性一个 zod schema，网页、REST、MCP 的写入都在服务端用同一套校验 |
| 回收站和模板 | 现有的 `documents.deletedAt` 和部分唯一索引 | 回收站列表、恢复和彻底删除。父页面已删除时的恢复处理。模板用带标记的子页面实现 |

风险和处理：

- 每改一格就多一条修订。短时间内的连续编辑要合并成一条，每行用乐观锁。
- 现在 jsonb 没有索引。给 `frontmatter` 加 `jsonb_path_ops` 的 GIN 索引，常用的排序键加表达式索引，查询按 `space_id` 和 `parent_id` 限定范围。两种数据库引擎都要实测。
- `documents` 没有同级排序列。手动排序用分数索引，拖一次只改一行。
- 人员属性的候选名单要按空间权限过滤。
- relation、rollup 和公式推迟到 v2.5 之后。relation 必须逐个检查目标页面的权限，否则会通过关联泄露页面标题。

### v2.6 团队同时编辑

| 需求 | 借用 | 自写部分 |
| --- | --- | --- |
| 多人编辑和光标 | `@hocuspocus/server` 作为单独的进程，搭配 `@hocuspocus/provider`、`@tiptap/extension-collaboration`、`@tiptap/extension-collaboration-caret` | 房间初始化时用我们自己的 MDX 转换（`lib/editor/conversion.ts`） |
| 在线状态 | Hocuspocus awareness | 用户字段以服务端在 `onAuthenticate` 时写入的为准，丢弃客户端自报的字段 |
| 撤权断开 | Docmost 和 Outline 的做法：事务提交后通知协同进程，按范围复查连接；降为只读时改连接状态，无权时断开；每 30 秒兜底复查一次 | 内部通知接口，接到现有的 `assertPageAccess` |
| 代次与重建 | Outline 的做法：房间名用 `documentId:epoch`，代次不对就拒绝 | 自写，工作量小 |
| 首次建房 | Outline 的做法：加行锁后只生成一次初始状态 | 协同进程通过主应用的内部接口完成，因为 PGlite 不能被两个进程同时打开 |
| 保存与归属 | Docmost 的做法：`onChange` 累计参与者 | `onStoreDocument` 只更新 CRDT 缓存；修订仍走 `PUT` 加 `expectedVersion`；修订表要新增参与者字段，需要一次迁移 |
| MCP 并发写入 | `DirectConnection.transact` 加 `updateYFragment` | 会话没有未保存改动时，直接把新版本写进房间；有未保存改动时冻结会话，用现有 `DiffViewer` 展示差异，由人处理 |
| 块级评论 | W3C selector、Hypothesis `match-quote.ts`、`approx-string-match` | 在 MDX 纯文本上定位。找不到或匹配到多处时，归为页面级评论 |
| 部署 | Docker Compose 新增一个 `collab` 服务，用同一镜像换启动命令 | 反向代理在 `/collab` 路径转发 `Upgrade`；补健康检查和一键关闭。协同功能默认关闭 |

开发前先用 Vitest 在 Node 里做原型，验证 v2.0 评估里的两个门槛：

1. 撤权后 5 秒内停止收发。测法：两个 provider 连同一页面，收回其中一个的权限后，断言它在 5 秒内断开，之后收不到更新，积压的离线更新也写不进房间。通知丢失时，30 秒兜底复查要生效。
2. MCP 并发写入不会静默丢内容。测法：用 `fast-check` 随机生成会话编辑、保存、MCP 写入、恢复、进程重启和旧代次重连的序列，检查四条不变量：每个已提交的修订要么进入后续修订链，要么被标记为冲突；会话保存只在 `expectedVersion` 匹配时成功；旧代次的更新进不了新房间；正文里没有重复段落。

## 已拍板（2026-12-31，对标 Notion）

以下三条都纳入 v2.2 范围。

1. 自动保存直接写入页面，不单独做服务端草稿表。
   - 编辑停顿约 1–2 秒后直接保存到页面，仍走 `expectedVersion`。
   - 同一作者在 10 分钟内的连续编辑合并为一条修订，审计事件和 `doc.updated` webhook 也按同样规则合并。
   - 现有 `sessionStorage` 草稿只作为断网时的本地缓存。
   - 不做服务端草稿表的原因：v2.6 实时协作上线后内容实时同步，草稿表会成为要拆除的中间层。
   - 代价：AI 和 webhook 会读到写到一半的内容。需要审完再发布的空间继续用提案流程。
2. 所有空间默认开启块编辑，包括存量空间。源码模式保留为高级选项。
   - 先通过 v2.2 的 Playwright 测试，再人工验证真实 Safari、手机和中文输入法，之后才全面开启。先上测试站，再上正式站。
   - 单个页面打不开块编辑时（超出上限或往返校验不一致），自动退回源码模式，不拦住用户。
   - 大量使用 MDX 组件（Tabs、Cards、OpenAPI 等）的页面默认用源码打开，避免整页都是只读块。
   - 空间管理员仍可关闭块编辑。
3. 跨父页面拖拽在一个事务里完成。
   - 现状：`lib/docs/service.ts` 的 `moveDoc` 和 `reorderTree` 各自调用一次 `runWriteTx`。一次拖拽要写两次，中途失败会留下“已移动、位置不对”的状态。
   - 做法：把两段写入抽成可在同一事务内调用的函数，给移动接口加可选的落点参数（放在哪个页面之前），MCP `move_doc` 同步增加这个可选参数，旧调用不受影响。工作量为一个模块。

## 后续差距：链接随移动改变

Notion 的页面链接按页面 ID 生成，移动后不变。NextStian 的链接和同级顺序都来自路径：链接由 `path` 生成，同级顺序按路径名存在 `folder_meta` 里。移动页面会改变链接，旧链接靠重定向保留。要做到移动后链接不变，需要改成按页面 ID 生成链接，改动较大，排在 v2.5 之后再评估。

## 未核实

- 各候选包的传递依赖许可证和 `npm audit` 结果。
- pragmatic-drag-and-drop 接入 fumadocs-ui 17 侧栏的实际成本，以及在看板上的手感。
- FullCalendar 7.x 的拖拽改日期是否仍是内置功能，7.x 的打包体积。
- PGlite 0.6.4 上 jsonb GIN 索引和表达式索引的实际表现。
- Playwright 用 CDP 模拟中文输入法组字，在 Tiptap 3.35 上是否稳定。
- Hocuspocus 有没有内置的 awareness 字段校验。
- Plane 协同服务的鉴权细节，以及 Outline 怎么处理协同会话期间通过 API 改正文。
- BlockNote 的 LICENSE 原文。现在的结论依据是它的 README 和 npm 元数据。
- Obsidian Bases 和 AppFlowy 的具体能力细节。
