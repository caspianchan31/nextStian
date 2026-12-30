#!/usr/bin/env bash
# 本地入口：把指定提交的源码和 deploy-remote.sh 送到部署服务器执行。
# 用法见 docs/deployment/2026-12-29-deploy-script.md。
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
用法:
  NEXTSTIAN_DEPLOY_HOST=<user@host> scripts/deploy.sh deploy   <test|prod> [提交] [--image 镜像] [--tag 镜像] [--confirm-prod]
  NEXTSTIAN_DEPLOY_HOST=<user@host> scripts/deploy.sh rollback <test|prod> [--to 镜像] [--confirm-prod]
  NEXTSTIAN_DEPLOY_HOST=<user@host> scripts/deploy.sh status   <test|prod>
EOF
  exit 2
}

main() {
  local action="${1:-}" target="${2:-}"
  [[ "$action" =~ ^(deploy|rollback|status)$ && "$target" =~ ^(test|prod)$ ]] || usage
  shift 2

  local ref="" has_image=0
  local -a passthrough=()
  while (($#)); do
    case "$1" in
      --image | --tag | --to | --health-timeout | --min-free-gb)
        (($# >= 2)) || usage
        [[ "$2" =~ ^[A-Za-z0-9._:/-]+$ ]] || { echo "参数值含不允许的字符: $1" >&2; exit 2; }
        [[ "$1" == --image ]] && has_image=1
        passthrough+=("$1" "$2")
        shift 2
        ;;
      --confirm-prod)
        passthrough+=("$1")
        shift
        ;;
      -*) usage ;;
      *)
        [[ "$action" == deploy && -z "$ref" ]] || usage
        ref="$1"
        shift
        ;;
    esac
  done

  local host="${NEXTSTIAN_DEPLOY_HOST:-}"
  [[ -n "$host" && "$host" != -* ]] || { echo "请设置 NEXTSTIAN_DEPLOY_HOST，例如 user@host" >&2; exit 2; }
  local ssh_bin="${NEXTSTIAN_SSH:-ssh}"
  local -a ssh_cmd=("$ssh_bin" -o ServerAliveInterval=30 -o ServerAliveCountMax=10 "$host")

  local repo script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo="$(git -C "$script_dir" rev-parse --show-toplevel)"

  if [[ "$action" == deploy && "$has_image" == 0 ]]; then
    local revision remote_source
    revision="$(git -C "$repo" rev-parse --verify "${ref:-HEAD}^{commit}")"
    if [[ -z "$ref" && -n "$(git -C "$repo" status --porcelain)" ]]; then
      echo "注意: 工作区有未提交改动，只会部署已提交的 ${revision:0:7}" >&2
    fi
    remote_source="$("${ssh_cmd[@]}" 'mktemp -d /tmp/nextstian-deploy.XXXXXX' </dev/null | tr -d '\r')"
    [[ "$remote_source" =~ ^/tmp/nextstian-deploy\.[A-Za-z0-9]+$ ]] || { echo "服务器临时目录异常" >&2; exit 1; }
    echo "上传 ${revision:0:7} 的源码"
    git -C "$repo" -c core.autocrlf=false -c core.eol=lf archive --format=tar "$revision" |
      "${ssh_cmd[@]}" "tar -xf - -C '$remote_source'"
    passthrough+=(--revision "$revision" --source "$remote_source")
  elif [[ -n "$ref" ]]; then
    echo "--image 和提交不能同时指定" >&2
    exit 2
  fi

  local remote_args
  remote_args="$(printf '%q ' "$action" "$target" ${passthrough[@]+"${passthrough[@]}"})"
  tr -d '\r' <"$script_dir/deploy-remote.sh" | "${ssh_cmd[@]}" "bash -s -- $remote_args"
}

main "$@"
