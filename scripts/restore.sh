#!/usr/bin/env bash
# 一条命令把 backup.sh 生成的文件夹还原到 Compose 里的 PostgreSQL 和当前附件存储。在 docker-compose.yml 所在目录运行。
# 先在应用容器里核对清单、数据库文件和每个附件的校验值，不通过就什么都不改。
set -euo pipefail

dir="${1:-}"
confirmation="${2:-}"
if [[ $# -ne 2 || -z "$dir" || "$dir" == -* || "$confirmation" != "--confirm" ]]; then
  echo "用法: $0 备份文件夹 --confirm" >&2
  echo "还原会替换当前数据库，并写入备份里的附件。请先停止写入并确认备份文件夹。" >&2
  exit 2
fi
[[ -f "$dir/manifest.json" ]] || { echo "$dir 里没有 manifest.json，不是 backup.sh 生成的文件夹，没有改动任何数据。" >&2; exit 1; }
[[ -f "$dir/database.dump" ]] || { echo "$dir 里没有 database.dump，没有改动任何数据。" >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"
app=nextstian
stage=""
cleanup() {
  [[ -n "$stage" ]] && docker compose exec -T "$app" rm -rf -- "$stage" </dev/null || true
}
trap cleanup EXIT

stage="$(docker compose exec -T "$app" mktemp -d </dev/null | tr -d '\r')"
[[ "$stage" == /* ]] || { echo "没能在应用容器里建临时目录" >&2; exit 1; }
tar -C "$dir" -cf - . | docker compose exec -T "$app" tar -xf - -C "$stage"

echo "正在核对清单并写入附件"
if ! docker compose exec -T "$app" ./node_modules/.bin/tsx scripts/backup.ts restore "$stage" --confirm --assets-only </dev/null; then
  echo "备份没有通过检查或附件没有全部写入（原因见上），没有改动数据库。" >&2
  exit 1
fi
"$here/restore-postgres.sh" "$dir/database.dump" --confirm
