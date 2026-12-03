#!/usr/bin/env bash
# ============================================================
# 磁盘清理脚本（默认安全：只清 Docker 构建缓存 / 悬空镜像 / 已停止容器）
#
# 用法：
#   sudo bash scripts/cleanup-disk.sh
#       只保留最近一次构建使用的缓存（默认 ≤4GB、24h 内），删除更早的构建层
#
#   sudo bash scripts/cleanup-disk.sh --all
#       清空全部 BuildKit 构建缓存 + 未使用镜像（下次构建会重新下载依赖，耗时更长）
#
#   BUILD_CACHE_KEEP_STORAGE=2GB sudo -E bash scripts/cleanup-disk.sh
#       自定义缓存大小上限；设为 0 等同 --all 的缓存清理部分
#
# 不会删除：容器数据卷（MongoDB / Redis / 上传文件 / 备份包）、运行中的容器。
# ============================================================
set -euo pipefail

GREEN='\033[0;32m'   RED='\033[0;31m'   YELLOW='\033[1;33m'   CYAN='\033[0;36m'   NC='\033[0m'
info()  { echo -e "${GREEN}[✓]${NC} $1"; }
warn()  { echo -e "${YELLOW}[!]${NC} $1"; }
err()   { echo -e "${RED}[✗]${NC} $1"; }
step()  { echo -e "\n${CYAN}:: $1${NC}"; }

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
BUILD_CACHE_KEEP_STORAGE="${BUILD_CACHE_KEEP_STORAGE:-4GB}"
BUILD_CACHE_MAX_AGE="${BUILD_CACHE_MAX_AGE:-24h}"
ALL=0

usage() {
  cat <<USAGE
用法: sudo bash scripts/cleanup-disk.sh [选项]

  --all      清空全部构建缓存与未使用镜像（下次构建较慢）
  -h, --help 显示帮助

环境变量:
  BUILD_CACHE_KEEP_STORAGE  构建缓存大小上限（默认 4GB，0=全部清空）
  BUILD_CACHE_MAX_AGE       只保留最近多久用过的缓存（默认 24h）
  APP_DIR                   项目目录（默认脚本父目录）
USAGE
}

for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    -h|--help) usage; exit 0 ;;
    *) err "未知参数: $arg"; usage; exit 1 ;;
  esac
done

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  err "请使用 sudo 运行（需要访问 Docker）"
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  err "未找到 docker 命令"
  exit 1
fi

show_usage() {
  df -h / | awk 'NR==1 || NR==2'
  docker system df 2>/dev/null || true
}

step "清理前磁盘占用"
show_usage

# 1) 悬空镜像（被新构建替换下来的旧 oj-platform:app 层）
step "清理悬空镜像"
docker image prune -f >/dev/null 2>&1 || true
info "已清理悬空镜像"

# 2) 本项目已停止的容器（按 compose 项目名过滤，不影响宝塔上其他项目）
step "清理已停止容器（仅本项目）"
PROJECT_NAME="$(basename "$APP_DIR" | tr '[:upper:]' '[:lower:]')"
docker container prune -f --filter "label=com.docker.compose.project=${PROJECT_NAME}" >/dev/null 2>&1 || \
  docker container prune -f --filter "label=com.docker.compose.project=$(basename "$APP_DIR")" >/dev/null 2>&1 || true
info "已清理本项目停止的容器"

# 3) 构建缓存：默认只保留最近一次构建（按时间 + 总大小双限制）
step "清理构建缓存"
before_size="$(du -sh /var/lib/docker/buildkit 2>/dev/null | awk '{print $1}' || true)"
if [[ "$ALL" -eq 1 || "$BUILD_CACHE_KEEP_STORAGE" == "0" ]]; then
  docker builder prune -af >/dev/null 2>&1 || true
  warn "已清空全部 BuildKit 缓存（下次构建会重新下载依赖）"
else
  docker builder prune -f \
    --filter "until=${BUILD_CACHE_MAX_AGE}" \
    --keep-storage="${BUILD_CACHE_KEEP_STORAGE}" >/dev/null 2>&1 || true
  info "已保留最近 ${BUILD_CACHE_MAX_AGE} / 最多 ${BUILD_CACHE_KEEP_STORAGE} 的构建缓存"
fi
after_size="$(du -sh /var/lib/docker/buildkit 2>/dev/null | awk '{print $1}' || true)"
echo "  BuildKit 缓存: ${before_size:-?} → ${after_size:-?}"

# 4) --all：额外清理所有未被运行容器使用的镜像
if [[ "$ALL" -eq 1 ]]; then
  step "清理未使用镜像（--all）"
  docker image prune -a -f >/dev/null 2>&1 || true
  warn "已删除所有未被运行容器使用的镜像（基础镜像会在下次构建时重新拉取）"
fi

step "清理后磁盘占用"
show_usage
info "清理完成"
