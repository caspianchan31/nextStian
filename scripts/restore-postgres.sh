#!/usr/bin/env bash
set -euo pipefail

input="${1:-}"
confirmation="${2:-}"
if [[ -z "$input" || "$input" == -* || "$confirmation" != "--confirm" || ! -f "$input" ]]; then
  echo "用法: $0 备份文件.dump --confirm" >&2
  echo "恢复会清理当前数据库对象，请先停止写入并确认备份文件。" >&2
  exit 2
fi

echo "即将把 $input 恢复到当前 Compose PostgreSQL"
# 搜索索引是可重建的派生数据。它引用 documents，早于 0013 的备份不认识它，会导致 --clean 删不掉旧表。
# 协作与评审表同理：早于 0014 的备份不认识它们。恢复到旧备份时这些记录会被丢弃，需要保留请先在空间设置里导出。
docker compose exec -T postgres sh -c \
  'psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" -c "DROP TABLE IF EXISTS document_search_index, comments, comment_threads, review_items, review_reviewers, review_events, review_bundles, notifications, collaboration_settings"'
docker compose exec -T postgres sh -c \
  'pg_restore -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --clean --if-exists --no-owner --no-privileges' < "$input"
echo "恢复完成。请重新执行 docker compose up -d，并检查 /api/health/ready。"
