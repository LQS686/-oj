#!/usr/bin/env bash
# ============================================================
# 构建资源守卫：内存/磁盘低于阈值时主动中止构建，避免整机假死
#
# 为什么需要：
#   4G 内存的小机器上 `next build` 峰值可达数 GB。没有约束时内核会疯狂换页，
#   一旦 swap 抖动，sshd / nginx / 宝塔面板全部无响应，只能去云控制台强制重启。
#   OOM 免疫只在真的 OOM 时有用；swap 抖动不触发 OOM，但表现就是假死。
#
# 三级处置（逐级升级，默认只做前两级）：
#   1) 丢弃页缓存（drop_caches）：临时腾出内存，让面板/SSH 先恢复响应；
#   2) 仍低于阈值 → 杀掉构建进程并退出 90（部署中止，旧镜像保留，网站不受影响）；
#   3) 打开 --restart-docker-on-critical 且内存已到「即将假死」时：
#      重启 docker 守护进程（构建跑在 dockerd/buildkitd 内部，只有重启它才能真正停下），
#      退出 91。compose 服务是 restart: always，恢复后容器会自动拉起。
#
# 用法（一般由 bt-deploy.sh 调用）：
#   bash scripts/deploy/build-guard.sh --pid 12345 --pattern 'buildx build' \
#     --min-mem-mb 256 --min-disk-mb 1024 [--restart-docker-on-critical]
#
#   --pid <pid>                     被监视的构建进程（退出即结束守卫）
#   --pattern <regex>               触发时要 kill 的进程匹配（pgrep -f，可多次传）
#   --min-mem-mb <n>                可用内存下限（默认 256）
#   --min-disk-mb <n>               目标分区可用空间下限（默认 1024）
#   --critical-mem-mb <n>           「即将假死」阈值（默认 96），触发第 3 级处置
#   --watch-path <path>             磁盘检查路径（默认 /）
#   --interval <sec>                采样间隔（默认 2）
#   --max-seconds <n>               兜底超时（默认 0 = 不限制）
#   --log <file>                    日志文件（默认 stderr）
#   --restart-docker-on-critical    允许第 3 级处置（重启 docker）
# ============================================================
set -uo pipefail

PID=""
PATTERNS=()
MIN_MEM_MB=256
MIN_DISK_MB=1024
CRITICAL_MEM_MB=96
WATCH_PATH="/"
INTERVAL=2
MAX_SECONDS=0
LOG_FILE=""
RESTART_DOCKER=0
ABORT_AFTER=3

die() { echo "[build-guard] ERROR: $*" >&2; exit 2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pid) PID="${2:-}"; shift 2 ;;
    --pattern) PATTERNS+=("${2:-}"); shift 2 ;;
    --min-mem-mb) MIN_MEM_MB="${2:-}"; shift 2 ;;
    --min-disk-mb) MIN_DISK_MB="${2:-}"; shift 2 ;;
    --critical-mem-mb) CRITICAL_MEM_MB="${2:-}"; shift 2 ;;
    --watch-path) WATCH_PATH="${2:-}"; shift 2 ;;
    --interval) INTERVAL="${2:-}"; shift 2 ;;
    --max-seconds) MAX_SECONDS="${2:-}"; shift 2 ;;
    --log) LOG_FILE="${2:-}"; shift 2 ;;
    --abort-after) ABORT_AFTER="${2:-}"; shift 2 ;;
    --restart-docker-on-critical) RESTART_DOCKER=1; shift ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) die "未知参数: $1" ;;
  esac
done

[[ "$MIN_MEM_MB" =~ ^[0-9]+$ ]] || die "--min-mem-mb 需要整数"
[[ "$MIN_DISK_MB" =~ ^[0-9]+$ ]] || die "--min-disk-mb 需要整数"
[[ "$INTERVAL" =~ ^[0-9]+$ ]] || die "--interval 需要整数"

log() {
  local line="[build-guard] $(date '+%F %T') $*"
  if [[ -n "$LOG_FILE" ]]; then
    printf '%s\n' "$line" >>"$LOG_FILE"
  else
    printf '%s\n' "$line" >&2
  fi
}

mem_available_mb() {
  awk '/^MemAvailable:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0
}
swap_free_mb() {
  awk '/^SwapFree:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0
}
disk_available_mb() {
  df -Pm "$WATCH_PATH" 2>/dev/null | awk 'NR==2{printf "%d", $4}' || echo 0
}

kill_build() {
  local sig="${1:-TERM}"
  local pid
  for pat in "${PATTERNS[@]:-}"; do
    [[ -n "$pat" ]] || continue
    # pgrep -f 会匹配到「守卫自己的命令行」（因为它含 --pattern 参数原文），
    # 必须排除自身与父进程，否则守卫会把自己 TERM 掉，退出码变成 143。
    while read -r pid; do
      [[ -n "$pid" ]] || continue
      [[ "$pid" == "$$" || "$pid" == "$PPID" ]] && continue
      kill -"$sig" "$pid" >/dev/null 2>&1 || true
    done < <(pgrep -f "$pat" 2>/dev/null || true)
  done
  if [[ -n "$PID" && "$PID" != "$$" ]]; then
    kill -"$sig" "$PID" >/dev/null 2>&1 || true
  fi
}

drop_caches() {
  # 只丢弃可回收的页缓存，不影响数据安全；用于把面板/SSH 从「假死」边缘拉回来
  if [[ -w /proc/sys/vm/drop_caches ]]; then
    sync
    if echo 1 >/proc/sys/vm/drop_caches 2>/dev/null; then
      log "已丢弃页缓存释放内存"
      return 0
    fi
  fi
  return 1
}

restart_docker() {
  if command -v systemctl >/dev/null 2>&1; then
    log "内存持续低于临界阈值，重启 docker 以终止构建（容器 restart: always，会自行恢复）"
    systemctl restart docker >/dev/null 2>&1 || true
    sleep 3
    return 0
  fi
  log "未检测到 systemd，无法重启 docker；仅终止构建客户端"
  return 1
}

log "启动：pid=${PID:-无} patterns=${PATTERNS[*]:-无} mem>${MIN_MEM_MB}MB(临界 ${CRITICAL_MEM_MB}) disk>${MIN_DISK_MB}MB path=${WATCH_PATH} restartDocker=${RESTART_DOCKER}"
START_TS="$(date +%s)"
LAST_DROP=0
CRITICAL_HITS=0
LOW_HITS=0

while :; do
  if [[ -n "$PID" ]] && ! kill -0 "$PID" 2>/dev/null; then
    log "被监视进程已退出，守卫结束"
    exit 0
  fi

  MEM="$(mem_available_mb)"
  DISK="$(disk_available_mb)"
  SWAP="$(swap_free_mb)"
  NOW="$(date +%s)"

  # ---- 磁盘：低于下限直接中止（写满后 I/O 卡死，宝塔也打不开）----
  if [[ "$DISK" -lt "$MIN_DISK_MB" ]]; then
    log "磁盘可用 ${DISK}MB < ${MIN_DISK_MB}MB，中止构建"
    kill_build TERM
    sleep 3
    kill_build KILL
    exit 90
  fi

  # ---- 内存：三级处置 ----
  if [[ "$MEM" -lt "$MIN_MEM_MB" ]]; then
    LOW_HITS=$((LOW_HITS + 1))
    if [[ "$MEM" -lt "$CRITICAL_MEM_MB" ]]; then
      CRITICAL_HITS=$((CRITICAL_HITS + 1))
      log "可用内存 ${MEM}MB 低于临界 ${CRITICAL_MEM_MB}MB（swap 剩 ${SWAP}MB，第 ${CRITICAL_HITS} 次）"
      if [[ "$CRITICAL_HITS" -ge 2 ]]; then
        if [[ "$RESTART_DOCKER" -eq 1 ]] && restart_docker; then
          kill_build KILL
          exit 91
        fi
        log "第 3 级处置不可用，改为终止构建客户端（构建可能仍在 dockerd 内继续）"
        kill_build TERM
        sleep 3
        kill_build KILL
        exit 90
      fi
    else
      CRITICAL_HITS=0
    fi

    # 第 1 级：最多每 30s 丢一次页缓存，先让面板/SSH 恢复响应
    if (( NOW - LAST_DROP >= 30 )); then
      drop_caches || true
      LAST_DROP="$NOW"
    fi

    # 第 2 级：连续多次低于下限 → 中止构建（比临界值更早，避免进入 swap 抖动）
    if (( LOW_HITS >= ABORT_AFTER )); then
      log "可用内存连续 ${LOW_HITS} 次低于 ${MIN_MEM_MB}MB（当前 ${MEM}MB，swap 剩 ${SWAP}MB），中止构建"
      kill_build TERM
      sleep 3
      kill_build KILL
      exit 90
    fi
  else
    LOW_HITS=0
    CRITICAL_HITS=0
  fi

  if [[ "$MAX_SECONDS" -gt 0 ]] && (( NOW - START_TS > MAX_SECONDS )); then
    log "构建超过 ${MAX_SECONDS}s 上限，中止"
    kill_build TERM
    sleep 3
    kill_build KILL
    exit 90
  fi

  sleep "$INTERVAL"
done
