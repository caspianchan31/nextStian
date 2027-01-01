#!/usr/bin/env bash
# 一条命令备份 Compose 里的 PostgreSQL、全部附件和清单到一个新文件夹。在 docker-compose.yml 所在目录运行。
# 数据库用 backup-postgres.sh 导出，附件和清单由应用容器里的 scripts/backup.ts 通过当前存储驱动读出。
set -euo pipefail

dir="${1:-backups/nextstian-$(date -u +%Y%m%dT%H%M%SZ)}"
if [[ $# -gt 1 || -z "$dir" || "$dir" == -* ]]; then
  echo "用法: $0 [新的备份文件夹]" >&2
  exit 2
fi
if [[ -e "$dir" && -n "$(ls -A "$dir")" ]]; then
  echo "$dir 不是空文件夹，请换一个新文件夹。" >&2
  exit 2
fi

here="$(cd "$(dirname "$0")" && pwd)"
app=nextstian
stage=""
cleanup() {
  [[ -n "$stage" ]] && docker compose exec -T "$app" rm -rf -- "$stage" </dev/null || true
}
trap cleanup EXIT

umask 077
mkdir -p "$dir"
"$here/backup-postgres.sh" "$dir/database.dump"

stage="$(docker compose exec -T "$app" mktemp -d </dev/null | tr -d '\r')"
[[ "$stage" == /* ]] || { echo "没能在应用容器里建临时目录" >&2; exit 1; }
docker compose exec -T "$app" sh -c 'cat >"$1/database.dump"' sh "$stage" <"$dir/database.dump"
echo "正在通过应用容器导出附件和清单"
docker compose exec -T "$app" ./node_modules/.bin/tsx scripts/backup.ts backup "$stage" --database-file database.dump </dev/null
docker compose exec -T "$app" tar -C "$stage" -cf - manifest.json assets </dev/null | tar -C "$dir" -xf -
test -s "$dir/manifest.json"
echo "备份完成: $dir"
echo "BETTER_AUTH_SECRET 不在备份里，请另外保管，不要和备份放在一起。"
