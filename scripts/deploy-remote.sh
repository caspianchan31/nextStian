#!/usr/bin/env bash
# 在部署服务器上执行，由 deploy.sh 通过 ssh 传入。
# 只改 Compose 里 nextstian 服务的 image 行，只重建应用容器，不动 PostgreSQL 容器和数据卷。
set -euo pipefail

APP=nextstian
IMAGE_RE='([a-z0-9._:-]+/)*nextstian:[A-Za-z0-9._-]+'
HEALTH_TIMEOUT=180
MIN_FREE_GB=6
LOG=/dev/null
SOURCE=""
SWITCHED=0

log() {
  local line
  line="[$(date -u +%H:%M:%SZ)] $*"
  printf '%s\n' "$line" >>"$LOG" || true
  printf '%s\n' "$line" 2>/dev/null || true
}

die() {
  log "失败: $*" >&2
  exit 1
}

compose() {
  docker compose --project-directory "$DIR" -f "$DIR/docker-compose.yml" "$@" </dev/null
}

compose_image() {
  local images
  images="$(sed -nE "s#^[[:space:]]*image:[[:space:]]*($IMAGE_RE)[[:space:]]*\$#\1#p" "$DIR/docker-compose.yml")"
  [[ -n "$images" && "$(wc -l <<<"$images")" -eq 1 ]] || die "$DIR/docker-compose.yml 里应当正好有一行 image: [仓库/]nextstian:<tag>"
  printf '%s\n' "$images"
}

container_id() {
  compose ps -a -q "$APP" | head -n 1
}

running_image() {
  local id
  id="$(container_id)"
  [[ -n "$id" ]] || return 0
  docker inspect -f '{{.Config.Image}}' "$id"
}

http_code() {
  curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" 2>/dev/null || true
}

probe() {
  local expected="$1" id state port base
  id="$(container_id)"
  [[ -n "$id" ]] || { PROBE="应用容器不存在"; return 1; }
  state="$(docker inspect -f '{{.Config.Image}} {{.State.Status}} {{.State.Health.Status}} {{.RestartCount}}' "$id")"
  local image status health restarts
  read -r image status health restarts <<<"$state"
  RESTARTS="$restarts"
  PROBE="image=$image status=$status health=$health restarts=$restarts"
  [[ "$image" == "$expected" && "$status" == running && "$health" == healthy ]] || return 1
  port="$(docker inspect -f '{{(index (index .HostConfig.PortBindings "3000/tcp") 0).HostPort}}' "$id")"
  base="http://127.0.0.1:$port"
  local live ready stats mcp
  live="$(http_code "$base/api/health/live")"
  ready="$(http_code "$base/api/health/ready")"
  stats="$(http_code "$base/api/stats")"
  mcp="$(http_code -X POST "$base/api/mcp")"
  PROBE="$PROBE live=$live ready=$ready stats=$stats mcp=$mcp"
  [[ "$live" == 200 && "$ready" == 200 && "$stats" == 200 && "$mcp" == 401 ]]
}

wait_healthy() {
  local expected="$1" deadline=$((SECONDS + HEALTH_TIMEOUT))
  while :; do
    RESTARTS=0
    if probe "$expected"; then
      log "健康检查通过: $PROBE"
      return 0
    fi
    if ((RESTARTS >= 3)); then
      log "容器反复重启: $PROBE"
      return 1
    fi
    if ((SECONDS >= deadline)); then
      log "健康检查超时(${HEALTH_TIMEOUT}s): $PROBE"
      return 1
    fi
    sleep "${NEXTSTIAN_DEPLOY_POLL_SECONDS:-3}"
  done
}

record() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$OLD" "$NEW" "$DUMP" "$COMPOSE_BACKUP" >>"$STATE/history.tsv"
}

set_image() {
  local tmp="$STATE/docker-compose.next"
  cp -p "$DIR/docker-compose.yml" "$tmp"
  sed -E "s#^([[:space:]]*image:[[:space:]]*)$IMAGE_RE[[:space:]]*\$#\1$1#" "$DIR/docker-compose.yml" >"$tmp"
  mv "$tmp" "$DIR/docker-compose.yml"
}

revert() {
  set +e
  trap '' INT TERM
  SWITCHED=0
  log "自动回滚到 $OLD"
  docker logs --tail 200 "$(container_id)" >>"$LOG" 2>&1
  cp -p "$COMPOSE_BACKUP" "$DIR/docker-compose.yml" &&
    compose up -d --no-deps "$APP" >>"$LOG" 2>&1 &&
    wait_healthy "$OLD"
  if (($? == 0)); then
    record "$ACTION" reverted
    log "已回滚，站点运行 $OLD。失败原因见 $LOG"
  else
    record "$ACTION" broken
    log "回滚后仍不健康，需要人工处理。Compose 备份 $COMPOSE_BACKUP，数据库备份 $DUMP，日志 $LOG"
    return 3
  fi
}

on_exit() {
  local code=$?
  if ((SWITCHED)); then
    revert || code=$?
    ((code == 0)) && code=1
  fi
  if [[ -n "$SOURCE" ]]; then
    rm -rf -- "$SOURCE"
  fi
  exit "$code"
}

backup() {
  local stamp label
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  label="${NEW##*:}"
  mkdir -p "$DIR/backups"
  DUMP="$DIR/backups/$PROJECT-before-$label-$stamp.dump"
  COMPOSE_BACKUP="$DIR/docker-compose.yml.before-$label-$stamp"
  log "备份数据库到 $DUMP"
  compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner --no-privileges' >"$DUMP.partial" 2>>"$LOG" ||
    die "pg_dump 失败"
  docker compose --project-directory "$DIR" -f "$DIR/docker-compose.yml" exec -T postgres pg_restore -f /dev/null <"$DUMP.partial" 2>>"$LOG" ||
    die "备份文件无法读取: $DUMP.partial"
  mv "$DUMP.partial" "$DUMP"
  cp -p "$DIR/docker-compose.yml" "$COMPOSE_BACKUP"
  log "备份完成 $(wc -c <"$DUMP" | tr -d ' ') bytes；Compose 备份 $COMPOSE_BACKUP"
}

switch_to_new() {
  log "切换 $OLD -> $NEW"
  SWITCHED=1
  set_image "$NEW"
  [[ "$(compose_image)" == "$NEW" ]] || die "改写 Compose 失败"
  compose config -q >>"$LOG" 2>&1 || die "改写后的 Compose 校验失败"
  compose up -d --no-deps "$APP" >>"$LOG" 2>&1 || die "启动新容器失败"
  wait_healthy "$NEW" || die "新版本未通过健康检查"
  SWITCHED=0
}

migration_tags() {
  docker run --rm --network none --entrypoint cat "$1" /app/drizzle/meta/_journal.json </dev/null 2>>"$LOG" |
    grep -o '"tag"[[:space:]]*:[[:space:]]*"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' | sort
}

report_migrations() {
  local old_tags new_tags added
  if ! old_tags="$(migration_tags "$OLD")" || ! new_tags="$(migration_tags "$NEW")"; then
    log "注意: 读不到镜像里的迁移清单，无法判断数据库结构是否变化"
    return 0
  fi
  added="$(comm -13 <(printf '%s\n' "$old_tags") <(printf '%s\n' "$new_tags") | tr '\n' ' ')"
  if [[ -n "${added// /}" ]]; then
    log "注意: 新镜像会执行迁移 ${added}。回滚只换镜像，不撤销迁移；旧版本不兼容时需人工从 ${DUMP:-部署前备份} 恢复"
  fi
}

image_exists() {
  docker image inspect "$1" >/dev/null 2>&1
}

ensure_image() {
  image_exists "$1" && return 0
  [[ "$1" == */* ]] || die "本机没有镜像 $1，可能已被清理"
  log "拉取 $1"
  docker pull -q "$1" </dev/null >>"$LOG" 2>&1 || die "拉取镜像失败，站点未改动: $1"
}

build_image() {
  local version tag existing
  [[ -f "$SOURCE/Dockerfile" && -f "$SOURCE/package.json" ]] || die "源码目录缺少 Dockerfile 或 package.json"
  version="$(sed -n 's/^  "version":[[:space:]]*"\([A-Za-z0-9._-]*\)".*/\1/p' "$SOURCE/package.json" | head -n 1)"
  [[ -n "$version" ]] || die "读不到 package.json 的版本号"
  tag="${TAG:-nextstian:$version-${REVISION:0:7}}"
  NEW="$tag"
  if image_exists "$tag"; then
    existing="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$tag")"
    [[ "$existing" == "$REVISION" ]] ||
      die "镜像 $tag 已存在且不是由本脚本从该提交构建。用 --image $tag 部署现有镜像，或用 --tag 指定新名字"
    log "复用已构建的镜像 $tag"
    return 0
  fi
  local free root
  root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
  free="$(df -Pk "${root:-/}" 2>/dev/null | awk 'NR==2 {print int($4 / 1048576)}' || true)"
  [[ -n "$free" ]] || free="$(df -Pk / | awk 'NR==2 {print int($4 / 1048576)}')"
  ((free >= MIN_FREE_GB)) || die "磁盘剩余 ${free}GB，构建要求至少 ${MIN_FREE_GB}GB。请先清理构建缓存"
  log "构建 $tag（剩余磁盘 ${free}GB，输出写入 $LOG）"
  local started=$SECONDS
  if ! docker buildx build --load --label "org.opencontainers.image.revision=$REVISION" -t "$tag" "$SOURCE" </dev/null >>"$LOG" 2>&1; then
    tail -n 30 "$LOG" || true
    die "镜像构建失败，站点未改动"
  fi
  log "构建完成，用时 $((SECONDS - started))s"
}

previous_image() {
  [[ -f "$STATE/history.tsv" ]] || return 0
  awk -F '\t' -v current="$1" '$2 == "deploy" && $3 == "ok" && $5 == current { found = $4 } END { print found }' "$STATE/history.tsv"
}

main() {
  trap '' HUP PIPE
  umask 077
  ACTION="${1:-}"
  local target="${2:-}"
  [[ "$ACTION" =~ ^(deploy|rollback|status)$ && "$target" =~ ^(test|prod)$ ]] || { echo "参数错误" >&2; exit 2; }
  shift 2

  local image="" to="" confirmed=0
  TAG=""
  REVISION=""
  while (($#)); do
    case "$1" in
      --confirm-prod) confirmed=1; shift; continue ;;
    esac
    (($# >= 2)) || { echo "缺少参数值: $1" >&2; exit 2; }
    case "$1" in
      --image) image="$2" ;;
      --tag) TAG="$2" ;;
      --to) to="$2" ;;
      --revision) REVISION="$2" ;;
      --source)
        [[ "$2" == /tmp/nextstian-deploy.* && "$2" != *..* && -d "$2" ]] || { echo "源码目录异常" >&2; exit 2; }
        SOURCE="$2"
        ;;
      --health-timeout) HEALTH_TIMEOUT="$2" ;;
      --min-free-gb) MIN_FREE_GB="$2" ;;
      *) echo "未知参数: $1" >&2; exit 2 ;;
    esac
    shift 2
  done
  trap on_exit EXIT
  trap 'exit 130' INT TERM

  local name
  for name in "$image" "$TAG" "$to"; do
    [[ -z "$name" || "$name" =~ ^${IMAGE_RE}$ ]] || die "镜像名必须是 [仓库/]nextstian:<tag>"
  done
  [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ && "$MIN_FREE_GB" =~ ^[0-9]+$ ]] || die "超时和磁盘阈值必须是整数"

  PROJECT="nextstian-$target"
  DIR="${NEXTSTIAN_DEPLOY_ROOT:-/opt}/$PROJECT"
  STATE="$DIR/.deploy"
  [[ -f "$DIR/docker-compose.yml" ]] || die "找不到 $DIR/docker-compose.yml"

  if [[ "$ACTION" == status ]]; then
    OLD="$(compose_image)"
    echo "compose: $OLD"
    echo "running: $(running_image)"
    HEALTH_TIMEOUT=0
    wait_healthy "$OLD" || true
    if [[ -f "$STATE/history.tsv" ]]; then
      echo "最近记录（时间 动作 结果 原镜像 新镜像）:"
      tail -n 10 "$STATE/history.tsv" | cut -f 1-5
    fi
    return 0
  fi

  [[ "$target" != prod || "$confirmed" == 1 ]] || die "操作正式站需要加 --confirm-prod"
  mkdir -p "$STATE/logs"
  exec 9>"$STATE/lock"
  flock -n 9 || die "另一个部署或回滚正在进行"
  LOG="$STATE/logs/$(date -u +%Y%m%dT%H%M%SZ)-$ACTION.log"
  DUMP=""
  COMPOSE_BACKUP=""

  OLD="$(compose_image)"
  local running
  running="$(running_image)"
  [[ "$running" == "$OLD" ]] ||
    die "运行中的镜像(${running:-无})和 Compose($OLD)不一致，先人工确认后执行 docker compose up -d"

  if [[ "$ACTION" == rollback ]]; then
    NEW="${to:-$(previous_image "$OLD")}"
    [[ -n "$NEW" ]] || die "没有 $OLD 的部署记录，请用 --to 指定目标镜像"
    ensure_image "$NEW"
  elif [[ -n "$image" ]]; then
    NEW="$image"
    ensure_image "$NEW"
  else
    [[ -n "$SOURCE" && "$REVISION" =~ ^[0-9a-f]{40}$ ]] || die "缺少源码目录或提交号"
    build_image
  fi

  if [[ "$NEW" == "$OLD" ]]; then
    log "$PROJECT 已经运行 $NEW，没有改动"
    return 0
  fi

  local health_timeout="$HEALTH_TIMEOUT"
  HEALTH_TIMEOUT=0
  wait_healthy "$OLD" >/dev/null || log "注意: 切换前当前版本就不健康: $PROBE"
  HEALTH_TIMEOUT="$health_timeout"

  backup
  if [[ "$ACTION" == deploy ]]; then
    report_migrations
  fi
  switch_to_new
  record "$ACTION" ok
  log "$PROJECT 现在运行 $NEW。回滚: scripts/deploy.sh rollback $target"
}

main "$@"
exit
