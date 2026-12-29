# Worktree 状态核验

> 只读审计，不是规则。记录于 2026-12-29。

## 当前绑定

仓库当前有三个位于项目内的 linked worktree：

- `.worktrees/issue5-acl-write-audit`，分支 `codex/issue-5-acl-write-audit`，HEAD `0147198`
- `.worktrees/issue5-asset-drawer`，分支 `codex/issue-5-asset-drawer`，HEAD `62ebf03`
- `.worktrees/issue5-hierarchy-tree-ui`，分支 `codex/issue-5-hierarchy-tree-ui`，HEAD `21c8c7d`

此外还有 Codex 管理目录下的 detached worktree `/Users/cfywork/.codex/worktrees/4650/nextStian`，HEAD `b6e37d6`。

## 清理结论

三个项目内 worktree 分支都不是当前 `main` 的祖先，仍然是分叉提交。不能直接删除目录，也不建议直接删除分支。若要释放磁盘空间，应先逐个检查 diff、确认提交已被替代或需要 cherry-pick，再使用 `git worktree remove <path>`，最后按确认结果删除对应分支。

当前安全动作是保留 `.worktrees/`，把它作为待清理项。直接使用 `rm -rf` 会绕过 Git worktree 元数据，可能留下损坏的 worktree 记录。

