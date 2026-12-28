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
docker compose exec -T postgres pg_restore \
  -U "${POSTGRES_USER:-nextstian}" \
  -d "${POSTGRES_DB:-nextstian}" \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges < "$input"
echo "恢复完成。请重新执行 docker compose up -d，并检查 /api/health/ready。"
