> 历史参考，不是规则。记录于 2026-12-29。

# 路径目录转父页面（数据转换）

- 目的：侧栏只保留父页面一种层级。页面网址不变，没有换镜像，没有数据库迁移。
- 做法：一次性脚本调用应用的建页和移动逻辑，为每个路径目录建同名父页面，并更新 `main` 根目录排序。
- 测试站：4 个目录、13 页。备份 `/opt/nextstian-test/backups/nextstian-test-before-folder-pages-20261230T044326Z.dump`。
- 正式站：6 个目录、15 页。备份 `/opt/nextstian-prod/backups/nextstian-prod-before-folder-pages-20261230T044614Z.dump`。
- 检查：两站重跑脚本均无可改项；抽查页面和 `/llms.txt` 返回 200。
- 回滚：用备份恢复数据库，会丢失备份之后的写入。
- 遗留：新建带目录路径的页面仍可能产生新目录，修复在 v1.1。
