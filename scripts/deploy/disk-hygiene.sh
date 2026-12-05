#!/usr/bin/env bash
# ============================================================
# Docker 构建垃圾治理（面向 40G 小盘）
#
# 部署一次会留下：旧的 dangling 镜像、BuildKit 缓存（可达数 GB）、
# 已退出的构建容器。40G 盘上几次部署就能吃满，随后：
#   - 构建 ENOSPC 失败
#   - Mongo 写不进去、日志写不进去
#   - 更糟的是磁盘写满后 I/O 卡死，面板/SSH 都打不开
#
# 本脚本只做**安全清理**：不碰数据卷（volume），不动运行中的容器。
#
# 用法：
#   bash scripts/deploy/disk-hygiene.sh                 # 清理并打印前后占用
#   bash scripts/deploy/disk-hygiene.sh --dry-run       # 只统计，不删除
#   bash scripts/deploy/disk-hygiene.sh --report-only   # 只看 docker system df
#   bash scripts/deploy/disk-hygiene.sh --keep-cache-mb 1024
#
#   --keep-cache-mb <n>  BuildKit 保留的缓存上限（默认 1536MB）
#   --until <dur>        只清理超过该时长的缓存（默认 24h，避免把刚用过的层删掉）
# ============================================================
set -uo pipefail

KEEP_CACHE_MB=1536
UNTIL="24h"
MODE="apply"

usage() {
  sed -n '2,26p' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) MODE="dry" ; shift ;;
    --report-only) MODE="report"; shift ;;
    --keep-cache-mb) KEEP_CACHE_MB="${2:-}"; shift 2 ;;
    --until) UNTIL="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage; exit 2 ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "未找到 docker，跳过清理"; exit 0; }
docker info >/dev/null 2>&1 || { echo "docker 守护进程不可用，跳过清理"; exit 0; }

free_mb() {
  df -Pm / 2>/dev/null | awk 'NR==2{printf "%d", $4}' || echo 0
}

report() {
  echo "  根分区可用: $(( $(free_mb) / 1024 ))GB"
  echo "  ---- docker system df ----"
  docker system df 2>/dev/null | sed 's/^/  /'
}

echo "== Docker 磁盘占用 =="
report

if [[ "$MODE" == "report" ]]; then
  exit 0
fi

if [[ "$MODE" == "dry" ]]; then
  echo ""
  echo "[dry-run] 将执行："
  echo "  docker image prune -f                      # 悬空镜像（旧 app 镜像层）"
  echo "  docker container prune -f                  # 已退出的容器"
  if docker builder prune --help 2>/dev/null | grep -q -- '--keep-storage'; then
    echo "  docker builder prune -f --filter until=${UNTIL} --keep-storage ${KEEP_CACHE_MB}MB"
  else
    echo "  docker builder prune -f --filter until=${UNTIL}   # 当前 Docker 不支持 --keep-storage"
  fi
  exit 0
fi

echo ""
echo "== 清理悬空镜像 =="
docker image prune -f 2>&1 | sed 's/^/  /' || true

echo "== 清理已退出容器 =="
docker container prune -f 2>&1 | sed 's/^/  /' || true

echo "== 清理 BuildKit 缓存（保留最近 ${UNTIL} / 上限 ${KEEP_CACHE_MB}MB）=="
if docker builder prune --help 2>/dev/null | grep -q -- '--keep-storage'; then
  docker builder prune -f --filter "until=${UNTIL}" --keep-storage "${KEEP_CACHE_MB}MB" 2>&1 | sed 's/^/  /' || true
else
  # 老版本只支持按时间过滤：宁可少删，保证常用层还在
  docker builder prune -f --filter "until=${UNTIL}" 2>&1 | sed 's/^/  /' || true
fi

echo ""
echo "== 清理后 =="
report
echo ""
echo "注意：未清理数据卷（mongo/redis 数据）。如需进一步腾空间请先确认备份。"
