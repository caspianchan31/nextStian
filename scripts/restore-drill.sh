#!/usr/bin/env bash
# 把一份备份恢复进一次性、无网络、数据放内存盘的 PostgreSQL 容器，核对行数后删除容器。
# 只读备份文件；可选地用只读事务统计线上库行数做对照。不输出任何行内容。
set -euo pipefail

NAME=""
WORK=""

now_ms() { date +%s%3N; }

step() {
  local label="$1" started="$2"
  printf '耗时 %-24s %s ms\n' "$label" "$(($(now_ms) - started))"
}

cleanup() {
  local code=$?
  if [[ -n "$NAME" ]]; then
    docker rm -f -v "$NAME" >/dev/null 2>&1 || true
    if docker inspect "$NAME" >/dev/null 2>&1; then
      echo "清理失败，请手工删除容器 $NAME" >&2
      code=1
    else
      echo "已删除演练容器 $NAME"
    fi
  fi
  [[ -n "$WORK" ]] && rm -rf -- "$WORK"
  exit "$code"
}

COUNT_SQL="select schemaname||'.'||tablename||' '||(xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1"

main() {
  local dump="${1:-}" image="postgres:19-alpine" live=""
  [[ -n "$dump" && -f "$dump" ]] || { echo "用法: $0 备份.dump [--image postgres:19-alpine] [--compare-container 容器名]" >&2; exit 2; }
  shift
  while (($#)); do
    case "$1" in
      --image) image="${2:?}"; shift 2 ;;
      --compare-container) live="${2:?}"; shift 2 ;;
      *) echo "未知参数: $1" >&2; exit 2 ;;
    esac
  done

  umask 077
  trap cleanup EXIT
  trap 'exit 130' INT TERM HUP
  WORK="$(mktemp -d)"
  local total started
  total="$(now_ms)"
  echo "备份文件 $(basename "$dump")  $(wc -c <"$dump" | tr -d ' ') bytes"

  started="$(now_ms)"
  NAME="nextstian-restore-drill-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  docker run -d --name "$NAME" --network none --memory 512m \
    --tmpfs /var/lib/postgresql:rw,size=1g \
    -e POSTGRES_DB=drill -e POSTGRES_PASSWORD="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')" \
    "$image" </dev/null >/dev/null
  local attempt
  for ((attempt = 0; ; attempt += 1)); do
    docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U postgres -d drill </dev/null && break
    ((attempt < 60)) || { echo "演练库启动超时" >&2; exit 1; }
    sleep 1
  done
  step "启动隔离 PostgreSQL" "$started"

  started="$(now_ms)"
  docker exec -i "$NAME" pg_restore -U postgres -d drill --no-owner --no-privileges --exit-on-error <"$dump"
  step "pg_restore" "$started"

  started="$(now_ms)"
  docker exec -i "$NAME" pg_restore --data-only -f - <"$dump" |
    awk '/^COPY / { table = $2; gsub(/"/, "", table); rows = 0; copying = 1; next }
         copying && $0 == "\\." { print table " " rows; copying = 0; next }
         copying { rows++ }' | LC_ALL=C sort >"$WORK/dump"
  docker exec "$NAME" psql -U postgres -d drill -X -q -At -v ON_ERROR_STOP=1 -c "$COUNT_SQL" </dev/null | LC_ALL=C sort >"$WORK/restored"
  if [[ -n "$live" ]]; then
    docker exec -e PGOPTIONS='-c default_transaction_read_only=on' -e COUNT_SQL="$COUNT_SQL" "$live" \
      sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -At -v ON_ERROR_STOP=1 -c "$COUNT_SQL"' </dev/null |
      LC_ALL=C sort >"$WORK/live"
  fi
  step "行数核对" "$started"

  echo "表 备份内行数 恢复后行数${live:+ 线上当前行数}"
  if [[ -n "$live" ]]; then
    LC_ALL=C join -a 1 -a 2 -e - -o 0,1.2,2.2 "$WORK/dump" "$WORK/restored" |
      LC_ALL=C join -a 1 -e - -o 0,1.2,1.3,2.2 - "$WORK/live"
  else
    LC_ALL=C join -a 1 -a 2 -e - -o 0,1.2,2.2 "$WORK/dump" "$WORK/restored"
  fi

  local tables
  tables="$(wc -l <"$WORK/restored" | tr -d ' ')"
  step "合计" "$total"
  if ((tables > 0)) && cmp -s "$WORK/dump" "$WORK/restored"; then
    echo "结果: 通过，$tables 张表行数与备份一致"
  else
    echo "结果: 不一致" >&2
    exit 1
  fi
}

main "$@"
exit
