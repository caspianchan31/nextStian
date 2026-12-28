#!/usr/bin/env bash
set -euo pipefail

output="${1:-nextstian-$(date -u +%Y%m%dT%H%M%SZ).dump}"
if [[ "$output" == -* || -z "$output" ]]; then
  echo "用法: $0 [备份文件.dump]" >&2
  exit 2
fi

mkdir -p "$(dirname "$output")"
echo "正在导出 PostgreSQL 到 $output"
docker compose exec -T postgres pg_dump \
  -U "${POSTGRES_USER:-nextstian}" \
  -d "${POSTGRES_DB:-nextstian}" \
  --format=custom \
  --no-owner \
  --no-privileges > "$output"

test -s "$output"
echo "备份完成 $(wc -c < "$output" | tr -d ' ') bytes"
