#!/usr/bin/env bash
set -euo pipefail

input="${1:-}"
confirmation="${2:-}"
if [[ -z "$input" || "$input" == -* || "$confirmation" != "--confirm" || ! -f "$input" ]]; then
  echo "用法: $0 备份文件.dump --confirm" >&2
  echo "恢复会清理当前数据库对象，请先停止写入并确认备份文件。" >&2
  exit 2
fi

# 动数据库之前先确认备份读得完整，并且是 NextStian 的备份。
refuse() {
  echo "$1，没有改动数据库。" >&2
  exit 1
}
listing="$(docker compose exec -T postgres pg_restore --list <"$input")" ||
  refuse "读不出备份目录（需要 pg_dump --format=custom 生成的文件）"
docker compose exec -T postgres pg_restore -f /dev/null <"$input" || refuse "备份文件不完整或已损坏"
grep -q ' TABLE public documents ' <<<"$listing" || refuse "备份里没有 documents 表"

echo "即将把 $input 恢复到当前 Compose PostgreSQL"
# 搜索索引和链接索引是可重建的派生数据。它们引用 documents，更早的备份不认识它们，会导致 --clean 删不掉旧表。
tables="document_search_index, document_links, document_link_sources"
# 早于 0014 的备份不认识协作与评审表，同样要先删，其中的记录会丢失。较新的备份由 --clean 自己处理。
if ! grep -q ' TABLE public comment_threads ' <<<"$listing"; then
  echo "这份备份早于协作与评审功能，现有的评论、评审和通知会被删除。"
  tables="$tables, comments, comment_threads, review_items, review_reviewers, review_events, review_bundles, notifications, collaboration_settings"
fi
docker compose exec -T postgres sh -c \
  'psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" -c "DROP TABLE IF EXISTS $1"' sh "$tables"
# 0016 把 space_members、document_permissions 从表换成了视图。两边结构不一致时，--clean 删不掉同名对象。
if grep -q ' TABLE public space_member_grants ' <<<"$listing"; then
  grants='DO $$ BEGIN IF to_regclass('\''public.space_member_grants'\'') IS NULL THEN DROP TABLE IF EXISTS space_members, document_permissions; END IF; END $$'
else
  echo "这份备份早于访问治理功能，现有的授权到期设置和访问复查记录会被删除。"
  grants='DO $$ BEGIN IF to_regclass('\''public.space_member_grants'\'') IS NOT NULL THEN DROP VIEW space_members, document_permissions; DROP TABLE space_member_grants, document_permission_grants, access_review_items, access_reviews; END IF; END $$'
fi
docker compose exec -T postgres sh -c \
  'psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" -c "$1"' sh "$grants"
docker compose exec -T postgres sh -c \
  'pg_restore -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --clean --if-exists --no-owner --no-privileges' < "$input"
echo "恢复完成。请重新执行 docker compose up -d，并检查 /api/health/ready。"
