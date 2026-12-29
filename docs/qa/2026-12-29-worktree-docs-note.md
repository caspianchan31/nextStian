# Worktree 保留记录核验

> 独立核验报告，不是规则。记录于 2026-12-29。

## 结果

项目文档已经记录 `.worktrees/` 的保留理由。`docs/qa/2026-12-29-worktree-state-check.md` 和 `docs/qa/2026-12-29-final-docs-cleanup.md` 明确列出了三个 linked worktree、对应分支以及不能直接 `rm -rf` 的原因。`docs/qa/2026-12-29-postdeploy-final-audit.md` 和 `docs/qa/2026-12-29-issue5-final-check.md` 也记录了它仍是唯一未跟踪路径。

当前安全结论是暂时保留 `.worktrees/`。三个分支仍在 Git 元数据中注册，并且与 `main` 分叉。若需要清理，应先逐个检查差异并确认代理产物已合并或替代，再执行 `git worktree remove <path>`，最后按确认结果删除本地分支。直接删除目录会绕过 worktree 元数据并可能丢失未合并内容。
