#!/usr/bin/env bash
# ============================================================
# OJ 平台 - 宝塔面板部署 / 升级脚本
# 架构：宝塔 Nginx(80/443) → Docker 应用(3000) + Docker MongoDB + Docker Redis
# 用法：
#   初次部署（HTTPS）：sudo bash scripts/bt-deploy.sh https://dsoj.run
#   初次部署（HTTP/IP）：sudo bash scripts/bt-deploy.sh http://服务器IP
#   升级更新：          sudo bash scripts/bt-deploy.sh --yes
#   切换域名：          sudo bash scripts/bt-deploy.sh https://新域名
#   仅重启不重建：      sudo bash scripts/bt-deploy.sh --no-build
#   清空全部构建缓存：  sudo bash scripts/bt-deploy.sh --prune
#   跳过镜像加速配置：  sudo bash scripts/bt-deploy.sh --skip-mirror
#   跳过 swap 配置：    sudo bash scripts/bt-deploy.sh --skip-swap
#   不装内存看门狗：    sudo bash scripts/bt-deploy.sh --skip-watchdog
#   强制类型检查：      sudo bash scripts/bt-deploy.sh --type-check
#   跳过交互确认：      sudo bash scripts/bt-deploy.sh --yes （宝塔终端推荐）
# ============================================================
set -euo pipefail

RED='\033[0;31m'   GREEN='\033[0;32m'   CYAN='\033[0;36m'   YELLOW='\033[1;33m'
NC='\033[0m'       BOLD='\033[1m'

info()  { echo -e "${GREEN}[✓]${NC} $1"; }
step()  { echo -e "\n${BOLD}${CYAN}:: $1${NC}"; }
warn()  { echo -e "${YELLOW}[!]${NC} $1"; }
err()   { echo -e "${RED}[✗]${NC} $1"; }

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
FRONTEND_URL_ARG=""
NO_BUILD=0
DO_PRUNE=0
SKIP_MIRROR=0
SKIP_SWAP=0
SKIP_WATCHDOG=0
FORCE_TYPE_CHECK=0
ASSUME_YES=0
CHECK_ONLY=0
KEEP_BUILD_CACHE=0
IMAGE_REF=""
# 部署并发锁：两个部署同时跑会互相覆盖镜像/端口/数据库同步
DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/var/lock/oj-deploy.lock}"
# 构建资源阈值（可用环境变量覆盖：sudo BUILD_MIN_FREE_GB=10 bash scripts/bt-deploy.sh）
BUILD_MIN_FREE_GB="${BUILD_MIN_FREE_GB:-8}"
BUILD_MIN_AVAIL_MB="${BUILD_MIN_AVAIL_MB:-1024}"
BUILD_GUARD_MIN_MEM_MB="${BUILD_GUARD_MIN_MEM_MB:-256}"
BUILD_GUARD_MIN_DISK_MB="${BUILD_GUARD_MIN_DISK_MB:-1024}"
BUILD_GUARD_MAX_SECONDS="${BUILD_GUARD_MAX_SECONDS:-3600}"
BUILD_GUARD_RESTART_DOCKER="${BUILD_GUARD_RESTART_DOCKER:-1}"
BUILD_CACHE_KEEP_MB="${BUILD_CACHE_KEEP_MB:-1536}"

usage() {
  cat <<USAGE
用法: sudo bash scripts/bt-deploy.sh [选项] [站点URL]

  站点URL           https://dsoj.run 或 http://IP（首次必填；升级时可省略）
  --no-build        跳过镜像构建，仅 up -d + 健康检查（配置热更适用）
  --prune           额外清空全部 BuildKit 缓存（默认已自动只保留最近一次构建缓存）
  --keep-cache      构建后不裁剪 BuildKit 缓存（默认裁剪到 ${BUILD_CACHE_KEEP_MB}MB）
  --image <ref>     直接拉取预构建镜像（GitHub Actions 产物），跳过源码构建
  --check           只做资源预检（磁盘/内存/swap/缓存），不部署
  --skip-mirror     不写入 /etc/docker/daemon.json 镜像加速
  --skip-swap       不自动配置 swap（低配机器不建议跳过）
  --skip-watchdog   不安装内存/磁盘看门狗 cron
  --type-check      强制在构建期执行 TypeScript 类型检查（低配机器有 OOM 风险）
  -y, --yes         跳过所有交互确认（宝塔终端推荐使用，避免 read 阻塞卡死终端）
  -h, --help        显示帮助

构建保护（可用环境变量覆盖）：
  BUILD_MIN_FREE_GB=8          构建前要求的最小磁盘可用空间
  BUILD_MIN_AVAIL_MB=1024      构建前要求的最小「可用内存 + swap」
  BUILD_GUARD_MIN_MEM_MB=256   构建中可用内存低于此值时中止构建
  BUILD_GUARD_MIN_DISK_MB=1024 构建中磁盘低于此值时中止构建（0 = 关闭磁盘守卫）
  BUILD_GUARD_RESTART_DOCKER=1 内存到临界值时重启 docker 终止构建（否则只杀客户端）
  BUILD_CACHE_KEEP_MB=1536     BuildKit 缓存保留上限（40G 小盘建议 1024~2048）
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build) NO_BUILD=1; shift ;;
    --prune) DO_PRUNE=1; shift ;;
    --keep-cache) KEEP_BUILD_CACHE=1; shift ;;
    --image) IMAGE_REF="${2:-}"; [[ -n "$IMAGE_REF" ]] || { err "--image 需要镜像地址"; exit 1; }; NO_BUILD=1; shift 2 ;;
    --check) CHECK_ONLY=1; shift ;;
    --skip-mirror) SKIP_MIRROR=1; shift ;;
    --skip-swap) SKIP_SWAP=1; shift ;;
    --skip-watchdog) SKIP_WATCHDOG=1; shift ;;
    --type-check) FORCE_TYPE_CHECK=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    http://*|https://*) FRONTEND_URL_ARG="$1"; shift ;;
    *)
      err "未知参数: $1"
      usage
      exit 1
      ;;
  esac
done

# ---------- helpers ----------
require_cmd() {
  if ! command -v "$1" &>/dev/null; then
    err "缺少命令: $1"
    exit 1
  fi
}

# 宝塔 / OpenCloudOS 等常见：只有独立二进制 docker-compose，没有 compose 插件
# 统一走 compose()，兼容：docker compose 插件 / docker-compose 独立程序
COMPOSE_KIND=""
COMPOSE_BIN=""

compose() {
  case "$COMPOSE_KIND" in
    plugin) docker compose "$@" ;;
    standalone) "$COMPOSE_BIN" "$@" ;;
    *)
      err "内部错误：Compose 未初始化"
      return 1
      ;;
  esac
}

try_set_standalone() {
  local bin="$1"
  [[ -n "$bin" && -x "$bin" ]] || return 1
  if "$bin" version &>/dev/null || "$bin" --version &>/dev/null; then
    COMPOSE_KIND=standalone
    COMPOSE_BIN="$bin"
    info "Compose 独立程序: $("$bin" version --short 2>/dev/null || "$bin" --version 2>/dev/null | head -1) ($bin)"
    return 0
  fi
  return 1
}

install_compose_standalone() {
  local dest="/usr/local/bin/docker-compose"
  local arch
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="x86_64" ;;
    aarch64|arm64) arch="aarch64" ;;
    *)
      warn "未知架构 ${arch}，跳过自动安装 Compose"
      return 1
      ;;
  esac

  local ver="v2.29.7"
  local name="docker-compose-linux-${arch}"
  # 国内优先镜像，失败再回退 GitHub
  local urls=(
    "https://get.daocloud.io/docker/compose/releases/download/${ver}/${name}"
    "https://github.com/docker/compose/releases/download/${ver}/${name}"
  )

  info "正在自动安装 docker-compose ${ver} → ${dest}"
  local url tmp
  tmp="$(mktemp)"
  for url in "${urls[@]}"; do
    echo "  尝试: $url"
    if curl -fsSL --connect-timeout 15 --max-time 120 "$url" -o "$tmp"; then
      if [[ -s "$tmp" ]] && head -c 4 "$tmp" | grep -q $'\x7fELF'; then
        install -m 755 "$tmp" "$dest"
        rm -f "$tmp"
        try_set_standalone "$dest" && return 0
      fi
    fi
  done
  rm -f "$tmp"
  return 1
}

detect_compose() {
  # 1) 官方插件：docker compose
  if docker compose version &>/dev/null; then
    COMPOSE_KIND=plugin
    info "Compose 插件: $(docker compose version --short 2>/dev/null || docker compose version | head -1)"
    return 0
  fi

  # 2) PATH / 常见安装路径中的 docker-compose
  local cand
  for cand in \
    "$(command -v docker-compose 2>/dev/null || true)" \
    /usr/local/bin/docker-compose \
    /usr/bin/docker-compose \
    /www/server/docker/docker-compose \
    /usr/libexec/docker/cli-plugins/docker-compose
  do
    if try_set_standalone "$cand"; then
      return 0
    fi
  done

  # 3) root 下尝试自动安装独立二进制（宝塔 OpenCloudOS 常见缺插件）
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    warn "未找到 Compose，尝试自动安装独立 docker-compose…"
    if install_compose_standalone; then
      return 0
    fi
  fi

  err "未检测到 Docker Compose（插件与 docker-compose 均不可用）"
  echo "  请任选一种方式后重试："
  echo "  1) 宝塔 → Docker管理器 → 安装/启用 Compose"
  echo "  2) 插件: dnf/yum install -y docker-compose-plugin   或   apt install -y docker-compose-plugin"
  echo "  3) 一键装独立程序（推荐，OpenCloudOS/宝塔常用）:"
  echo "       curl -fsSL https://get.daocloud.io/docker/compose/releases/download/v2.29.7/docker-compose-linux-x86_64 -o /usr/local/bin/docker-compose"
  echo "       chmod +x /usr/local/bin/docker-compose && docker-compose version"
  exit 1
}

compose_cli() {
  if [[ "$COMPOSE_KIND" == "plugin" ]]; then
    echo "docker compose"
  else
    echo "docker-compose"
  fi
}

# 用 docker inspect 读健康状态，兼容旧版 compose 无 --format '{{.Health}}'
service_health() {
  local svc="$1"
  local cid
  cid="$(compose ps -q "$svc" 2>/dev/null | head -1 || true)"
  if [[ -z "$cid" ]]; then
    echo "missing"
    return 0
  fi
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null \
    || echo "unknown"
}

# 带 profile 的服务健康检查。
# worker 属于 split profile：`docker compose ps` 不带 --profile 时**看不到它**，
# 直接用 service_health worker 会误报 missing（进而误报「worker 未运行」）。
service_health_profile() {
  local svc="$1" profile="$2"
  local cid
  cid="$(compose --profile "$profile" ps -q "$svc" 2>/dev/null | head -1 || true)"
  if [[ -z "$cid" ]]; then
    echo "missing"
    return 0
  fi
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null \
    || echo "unknown"
}

# restart: always 时崩溃容器不会停在 exited，需看 Restarting / RestartCount
service_crash_looping() {
  local svc="$1"
  local cid
  cid="$(compose ps -q "$svc" 2>/dev/null | head -1 || true)"
  [[ -n "$cid" ]] || return 1
  local status restarts
  status="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null || true)"
  restarts="$(docker inspect -f '{{.RestartCount}}' "$cid" 2>/dev/null || echo 0)"
  # Status=restarting：明确处于重启中
  if echo "$status" | grep -qi 'restarting'; then
    return 0
  fi
  # RestartCount 阈值略高，避免冷启动偶发重启误判；且必须仍探活失败
  if [[ "${restarts:-0}" -ge 5 ]] && ! curl -sf "${HEALTH_URL:-}" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

check_host_port() {
  local bind="$1" port="$2"
  local listeners=""
  if command -v ss &>/dev/null; then
    listeners="$(ss -ltn 2>/dev/null | awk -v p=":${port}" '$4 ~ p"$" {print $4}' || true)"
  elif command -v netstat &>/dev/null; then
    listeners="$(netstat -ltn 2>/dev/null | awk -v p=":${port}" '$4 ~ p"$" {print $4}' || true)"
  else
    return 0
  fi
  [[ -z "$listeners" ]] && return 0

  # 本项目 compose 已占用则忽略
  if compose ps -q app 2>/dev/null | grep -q .; then
    local app_ports
    app_ports="$(compose port app 3000 2>/dev/null || true)"
    if [[ "$app_ports" == *":${port}"* ]] || [[ "$app_ports" == *" ${port}"* ]]; then
      return 0
    fi
  fi

  err "端口 ${port} 已被占用（绑定目标 ${bind}:${port}），app 无法启动："
  echo "$listeners" | sed 's/^/    /'
  err "若非本项目容器，请修改 .env 中 APP_HOST_PORT，或停止占用进程后重试"
  return 1
}

ensure_docker_mirrors() {
  if [[ "$SKIP_MIRROR" -eq 1 ]]; then
    info "已跳过镜像加速配置（--skip-mirror）"
    return 0
  fi
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    warn "非 root，跳过写入镜像加速；若拉镜像失败请用 sudo 重跑本脚本"
    return 0
  fi

  mkdir -p /etc/docker
  local conf="/etc/docker/daemon.json"
  local DO_RESTART_DOCKER=0

  # 注意：不再因「已有 registry-mirrors」直接跳过——旧源可能已失效（2024 后公共源大量停服），
  # 必须幂等合并追加缺失的新源并重启 Docker，否则 BuildKit 仍直连 docker.io 导致构建极慢。
  if [[ -f "$conf" ]]; then
    # 已有自定义 daemon.json：尝试用 python 合并，避免整文件覆盖
    if command -v python3 &>/dev/null; then
      # 捕获 python 输出（MERGED/UNCHANGED），仅实际变更时才重启 Docker，
      # 避免每次部署/升级都重启 Docker 打断运行中的容器与评测
      merge_result="$(
        python3 - "$conf" <<'PY' || echo "PYFAIL"
import json, sys, os, tempfile
path = sys.argv[1]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        sys.exit(2)
    mirrors = data.get("registry-mirrors")
    if mirrors is None:
        mirrors = []
    if not isinstance(mirrors, list):
        sys.exit(2)
    # 国内镜像源多源 fallback：
    # mirror.ccs.tencentyun.com 为腾讯云内网加速（仅腾讯云 CVM 可用，优先）；
    # 1panel.live 实测最稳（2026-08），其余保留作为备选
    wanted = ["https://mirror.ccs.tencentyun.com", "https://docker.1panel.live", "https://docker.1ms.run", "https://docker.xuanyuan.me", "https://docker.m.daocloud.io"]
    changed = False
    # 清理手工粘贴/文档复制带入的反引号、引号与空格（`` `https://x` `` 这类值会让 Docker 忽略该镜像源）
    cleaned = []
    seen = set()
    for m in mirrors:
        if not isinstance(m, str):
            changed = True
            continue
        mm = m.strip().strip('`').strip().strip('"').strip("'").strip()
        if not mm:
            changed = True
            continue
        if mm != m:
            changed = True
        if mm not in seen:
            cleaned.append(mm)
            seen.add(mm)
        else:
            changed = True
    mirrors = cleaned
    for m in wanted:
        if m not in mirrors:
            mirrors.append(m)
            changed = True
    data["registry-mirrors"] = mirrors
    # setdefault 仅补缺；log-driver/log-opts 实际新增时也计入 changed（否则文件被改却报 UNCHANGED 不重启）
    if "log-driver" not in data:
        data["log-driver"] = "json-file"
        changed = True
    if "log-opts" not in data:
        opts = {}
        data["log-opts"] = opts
        changed = True
    else:
        opts = data["log-opts"]
    if not isinstance(opts, dict):
        sys.exit(2)
    if "max-size" not in opts:
        opts["max-size"] = "10m"
        changed = True
    if "max-file" not in opts:
        opts["max-file"] = "3"
        changed = True
    # 原子写：先写临时文件再 os.replace，避免写盘中断损坏用户 daemon.json
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".daemon.json.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
        # mkstemp 默认 0600，os.replace 不保留原权限；继承原文件 mode（默认 0644）
        try:
            orig_mode = os.stat(path).st_mode & 0o777
        except Exception:
            orig_mode = 0o644
        os.chmod(tmp, orig_mode)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass
        raise
except Exception:
    sys.exit(2)
# print 置于最外层 try/except 之后：即使打印异常也不误判 PYFAIL（文件已改，shell 侧仍按 MERGED 重启）
print("MERGED" if changed else "UNCHANGED")
PY
      )"
      if [[ "$merge_result" == "PYFAIL" || "$merge_result" == "" ]]; then
        # python 异常可能发生在文件已写入之后（如 print 阶段）：先校验新源是否已落盘，
        # 已落盘则按 MERGED 处理并重启，避免「文件已改却报错不重启」导致新配置不生效
        if grep -q "docker.1panel.live" "$conf" 2>/dev/null; then
          info "daemon.json 已写入新镜像源（python 合并后输出异常，忽略）"
          DO_RESTART_DOCKER=1
        else
          warn "现有 /etc/docker/daemon.json 无法自动合并，请手动添加 registry-mirrors（未覆盖原文件）"
          return 0
        fi
      else
        if [[ "$merge_result" == "MERGED" ]]; then
          info "已向现有 daemon.json 合并 registry-mirrors（原配置保留）"
          DO_RESTART_DOCKER=1
        else
          info "daemon.json 已包含全部配置，无需变更"
        fi
      fi
    else
      warn "已有 /etc/docker/daemon.json 且无 python3，跳过写入以免覆盖自定义配置"
      warn "请手动添加 registry-mirrors 后: systemctl restart docker"
      return 0
    fi
  else
    cat > "$conf" <<'DOCKERCONF'
{
  "registry-mirrors": [
    "https://mirror.ccs.tencentyun.com",
    "https://docker.1panel.live",
    "https://docker.1ms.run",
    "https://docker.xuanyuan.me",
    "https://docker.m.daocloud.io"
  ],
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "3"
  }
}
DOCKERCONF
    info "已写入 Docker 镜像加速配置"
    DO_RESTART_DOCKER=1
  fi

  if [[ "$DO_RESTART_DOCKER" -eq 1 ]]; then
    if systemctl restart docker; then
      info "Docker 已重启以应用镜像加速"
      for _ in $(seq 1 30); do
        docker info &>/dev/null && break
        sleep 1
      done
    else
      warn "Docker 重启失败，请手动检查 /etc/docker/daemon.json"
    fi
  fi
}

# 给 Docker 守护进程补充公共 DNS。
# 背景：若 daemon.json 未配置 dns，容器会沿用宿主机 DNS；systemd-resolved 的
# 127.0.0.53 会被剔除并回退到 8.8.8.8（国内常不可达），表现为构建日志里
# apt/npm「Temporary failure resolving ...」。显式配置国内公共 DNS 更稳定；
# 已有非回环 dns 配置时保持不变。
ensure_docker_dns() {
  if [[ "$SKIP_MIRROR" -eq 1 ]]; then
    return 0
  fi
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    return 0
  fi
  command -v python3 &>/dev/null || return 0

  local conf="/etc/docker/daemon.json"
  local result
  result="$(
    python3 - "$conf" <<'PY' || echo "PYFAIL"
import json, os, sys, tempfile

path = sys.argv[1]

data = {}
if os.path.exists(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        sys.exit(2)
    if not isinstance(data, dict):
        sys.exit(2)

# 已有可用的非回环 DNS 时保持用户配置不变
existing = data.get("dns")
if isinstance(existing, list):
    usable = [d for d in existing if isinstance(d, str) and not d.startswith("127.") and d != "::1"]
    if usable:
        print("UNCHANGED")
        sys.exit(0)

data["dns"] = ["223.5.5.5", "119.29.29.29"]

fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".daemon.json.", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    try:
        mode = os.stat(path).st_mode & 0o777
    except Exception:
        mode = 0o644
    os.chmod(tmp, mode)
    os.replace(tmp, path)
except Exception:
    try:
        os.unlink(tmp)
    except Exception:
        pass
    raise

print("MERGED")
PY
  )"

  case "$result" in
    MERGED)
      info "已为 Docker 补充公共 DNS（223.5.5.5 / 119.29.29.29）"
      if systemctl restart docker; then
        for _ in $(seq 1 30); do
          docker info &>/dev/null && break
          sleep 1
        done
      else
        warn "Docker 重启失败，请手动检查 /etc/docker/daemon.json"
      fi
      ;;
    PYFAIL)
      warn "自动补充 Docker DNS 失败；可手动在 /etc/docker/daemon.json 添加 \"dns\": [\"223.5.5.5\", \"119.29.29.29\"] 后重启 docker"
      ;;
  esac
}

# 宿主机能否解析常用软件源域名（任意一个成功即认为 DNS 可用）
has_dns_resolution() {
  local host
  for host in mirrors.tencentyun.com mirrors.aliyun.com mirrors.cloud.tencent.com deb.debian.org registry.npmmirror.com; do
    if getent hosts "$host" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

# 构建网络预检。
# Docker 构建容器默认继承 Docker 守护进程 DNS，systemd-resolved 环境
# （/etc/resolv.conf → 127.0.0.53）下常见「Temporary failure resolving」，
# apt 会反复重试数分钟后才失败。ensure_docker_dns 会为 Docker 补充公共 DNS，
# 这里在构建前再检查宿主机 DNS，缺失时临时补到 resolv.conf 兜底。
ensure_build_network() {
  if has_dns_resolution; then
    info "构建网络预检通过（宿主机 DNS 正常）"
    return 0
  fi

  warn "宿主机 DNS 解析失败，apt / npm 构建会在长时间等待后失败；尝试临时补充公共 DNS..."
  if [[ -w /etc/resolv.conf ]] && ! grep -qE '^[[:space:]]*nameserver[[:space:]]+223\.5\.5\.5' /etc/resolv.conf 2>/dev/null; then
    {
      printf '\n# 由 bt-deploy.sh 临时补充（系统若自动生成 resolv.conf，重启后可能被覆盖）\n'
      printf 'nameserver 223.5.5.5\nnameserver 119.29.29.29\n'
    } >> /etc/resolv.conf 2>/dev/null || true
    sleep 1
  fi

  if has_dns_resolution; then
    info "已补充公共 DNS（223.5.5.5 / 119.29.29.29），构建继续"
    return 0
  fi

  err "DNS 仍不可用，已中止构建（避免 apt 卡数分钟后才报错）"
  echo "  请手动修复 DNS 后重跑，例如："
  echo "    sudo sh -c 'printf \"nameserver 223.5.5.5\\nnameserver 119.29.29.29\\n\" > /etc/resolv.conf'"
  echo "  或给 Docker 配置 DNS：/etc/docker/daemon.json 增加 \"dns\": [\"223.5.5.5\", \"119.29.29.29\"] 后重启 docker"
  exit 1
}

# ------------------------------------------------------------
# 构建前资源预检 + 垃圾回收
# 40G 小盘 + 4G 内存的组合，最常见的两个死法：
#   磁盘写满（ENOSPC → 构建失败 → 严重时 I/O 卡死）
#   内存换页抖动（构建 swap thrash → 面板/SSH 全部无响应，只能强制重启）
# ------------------------------------------------------------
preflight_build_resources() {
  step "构建资源预检"

  if [[ -f "$PROJECT_DIR/scripts/deploy/disk-hygiene.sh" ]]; then
    info "先回收一次构建垃圾（悬空镜像 / 过期 BuildKit 缓存）"
    if ! bash "$PROJECT_DIR/scripts/deploy/disk-hygiene.sh" --keep-cache-mb "$BUILD_CACHE_KEEP_MB" >/tmp/oj-disk-hygiene.log 2>&1; then
      warn "垃圾回收未完全成功（详见 /tmp/oj-disk-hygiene.log），继续执行"
    fi
  fi

  local disk_mb mem_avail swap_free ram_total
  disk_mb="$(df -Pm "$PROJECT_DIR" | awk 'NR==2{printf "%d", $4}')"
  mem_avail="$(awk '/^MemAvailable:/{printf "%d", $2/1024}' /proc/meminfo)"
  swap_free="$(awk '/^SwapFree:/{printf "%d", $2/1024}' /proc/meminfo)"
  ram_total="$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo)"

  echo "  磁盘可用 ${disk_mb}MB ｜ 内存可用 ${mem_avail}MB ｜ swap 空闲 ${swap_free}MB"

  if (( disk_mb < BUILD_MIN_FREE_GB * 1024 )); then
    err "磁盘可用 ${disk_mb}MB，低于构建要求 ${BUILD_MIN_FREE_GB}GB，已中止"
    echo "  清理后重试: bash scripts/deploy/disk-hygiene.sh"
    echo "  或降低要求（不推荐）: BUILD_MIN_FREE_GB=6 sudo -E bash scripts/bt-deploy.sh"
    exit 1
  fi

  if (( mem_avail + swap_free < BUILD_MIN_AVAIL_MB )); then
    err "可用内存 + swap 仅 $((mem_avail + swap_free))MB，低于 ${BUILD_MIN_AVAIL_MB}MB，已中止"
    echo "  先释放内存（或稍后再部署）；也可提高 swap: sudo bash scripts/setup-swap.sh --size 4"
    exit 1
  fi

  if (( swap_free == 0 && ram_total <= 4608 )); then
    warn "内存 ${ram_total}MB 但没有可用 swap：构建期极易整机假死"
    echo "  建议先执行: sudo bash scripts/setup-swap.sh（幂等，重启后仍生效）"
  fi
}

# ------------------------------------------------------------
# 带资源守卫的构建：后台跑构建，前台跑守卫
# 守卫触发时返回 2（区别于构建自身失败），由调用方决定是否尝试兜底方式
# ------------------------------------------------------------
run_guarded_build() {
  local label="$1"
  shift
  local guard_log="${BUILD_GUARD_LOG:-/tmp/oj-build-guard.log}"
  local guard_script="$PROJECT_DIR/scripts/deploy/build-guard.sh"
  if [[ ! -f "$guard_script" ]]; then
    warn "未找到构建守卫脚本，直接执行构建（无保护）"
    "$@"
    return $?
  fi

  local nice_cmd=(nice -n 10)
  command -v ionice >/dev/null 2>&1 && nice_cmd+=(ionice -c 2 -n 7)

  info "构建方式: ${label}（守卫: 内存>${BUILD_GUARD_MIN_MEM_MB}MB / 磁盘>${BUILD_GUARD_MIN_DISK_MB}MB / 超时 ${BUILD_GUARD_MAX_SECONDS}s）"
  # setsid：让构建自成进程组，守卫可以整组杀掉，不会留下孤儿 docker CLI
  setsid "${nice_cmd[@]}" "$@" &
  local build_pid=$!

  local guard_args=(
    --pid "$build_pid"
    --min-mem-mb "$BUILD_GUARD_MIN_MEM_MB"
    --min-disk-mb "$BUILD_GUARD_MIN_DISK_MB"
    --max-seconds "$BUILD_GUARD_MAX_SECONDS"
    --log "$guard_log"
  )
  [[ "$BUILD_GUARD_RESTART_DOCKER" -eq 1 ]] && guard_args+=(--restart-docker-on-critical)

  bash "$guard_script" "${guard_args[@]}"
  local guard_rc=$?
  if [[ "$guard_rc" -ne 0 ]]; then
    wait "$build_pid" 2>/dev/null || true
    case "$guard_rc" in
      90)
        err "构建已被资源守卫中止（内存或磁盘低于安全阈值）"
        echo "  这比让整机假死好：旧镜像未受影响，站点仍在运行。"
        ;;
      91)
        err "内存到达临界值，已重启 docker 以终止构建（容器 restart: always，会自动恢复）"
        echo "  等 10 秒确认站点恢复再重试；反复出现请扩容内存或 swap"
        ;;
      *)
        err "构建守卫异常退出（code=${guard_rc}）"
        ;;
    esac
    echo "  守卫日志: ${guard_log}"
    return 2
  fi

  wait "$build_pid"
}

# 用 buildx + 宿主机网络直接构建（默认构建方式）。
# 适用于 Docker 容器 DNS 异常、无法访问 apt/npm 源的机器。
# --allow=network.host 显式授权，避免 BuildKit 的「requesting privileges」交互失败。
# 构建参数与 docker-compose.yml 保持一致，产物 tag 仍为 oj-platform:app。
build_app_with_host_network() {
  command -v docker >/dev/null 2>&1 || return 1
  docker buildx version >/dev/null 2>&1 || return 1

  local progress="plain"
  [[ -t 1 ]] && progress="tty"

  docker buildx build \
    --progress "$progress" \
    --allow=network.host \
    --network=host \
    --build-arg "NEXT_PUBLIC_API_URL=${FRONTEND_URL}" \
    --build-arg "NEXT_PUBLIC_BASE_URL=${FRONTEND_URL}" \
    --build-arg "NODE_MAX_OLD_SPACE_MB=${NODE_MAX_OLD_SPACE_MB}" \
    --build-arg "SKIP_TYPE_CHECK=${SKIP_TYPE_CHECK}" \
    --build-arg "APT_MIRROR=${APT_MIRROR:-mirrors.aliyun.com}" \
    -t oj-platform:app \
    --load .
}

env_get() {
  local key="$1"
  [[ -f .env ]] || return 1
  grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" .env 2>/dev/null \
    | head -1 \
    | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${key}=//" \
    | sed -E 's/^["'\'']//;s/["'\'']$//'
}

env_set() {
  local key="$1" val="$2"
  if grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=" .env 2>/dev/null; then
    sed -i -E "s|^[[:space:]]*(export[[:space:]]+)?${key}=.*|${key}=${val}|" .env
  else
    printf '\n%s=%s\n' "$key" "$val" >> .env
  fi
}

env_ensure() {
  local key="$1" val="$2"
  local cur
  cur="$(env_get "$key" || true)"
  if [[ -z "${cur// }" ]]; then
    env_set "$key" "$val"
    info "已补齐缺失配置: ${key}"
  fi
}

# 向已有 .env 追加「新版本可选配置」注释块（幂等）。
# detect 关键字已存在（无论是否被注释）时跳过，避免重复追加；不覆盖任何已有值。
env_append_optional_block() {
  local detect="$1"
  local block="$2"
  if grep -qF "$detect" .env 2>/dev/null; then
    return 0
  fi
  printf '\n%s\n' "$block" >> .env
  info "已向 .env 追加新版本可选配置（${detect}），按需填写后重启生效"
}

rand_secret() {
  openssl rand -base64 48 | tr -d '+/=\n' | head -c 43
}

rand_pass() {
  openssl rand -base64 24 | tr -d '+/=\n' | head -c 24
}

is_http_url()  { [[ "$1" == http://* ]]; }
is_https_url() { [[ "$1" == https://* ]]; }

normalize_url() {
  echo "${1%/}"
}

domain_from_url() {
  echo "$1" | sed -E 's|^https?://||; s|/.*||'
}

check_disk() {
  local avail_kb
  avail_kb="$(df -Pk "$PROJECT_DIR" 2>/dev/null | awk 'NR==2{print $4}')"
  if [[ -z "$avail_kb" ]]; then
    warn "无法检测磁盘空间，继续执行"
    return 0
  fi
  if [[ "$avail_kb" -lt 4194304 ]]; then
    err "磁盘可用空间不足 4GB（当前约 $((avail_kb / 1024))MB），构建极易 ENOSPC 失败"
    echo "  可先执行: docker image prune -f && docker builder prune -af --filter until=168h"
    exit 1
  fi
  info "磁盘可用约 $((avail_kb / 1024 / 1024))GB"
}

# ------------------------------------------------------------
# 宿主内存加固：swap + 关键服务 OOM 免疫
#
# 背景：docker build 不受 compose 的 mem_limit 约束，会直接吃宿主机内存。
#   next build 的类型检查阶段实测需要数 GB 内存；4G 宿主 + 无 swap 时会触发整机 OOM，
#   把 nginx / 宝塔面板 / sshd 一起杀掉 → 网站与面板全打不开、SSH 也连不上，
#   只能去云控制台强制重启（控制台仍显示「运行中」，因为虚拟机电源没断）。
#
# 原则：任何加固步骤失败都只告警，绝不中断部署（部署可用性优先）。
# ------------------------------------------------------------
ensure_host_hardening() {
  local swap_script="${PROJECT_DIR}/scripts/setup-swap.sh"
  local oom_script="${PROJECT_DIR}/scripts/setup-oom-protection.sh"

  if [[ "$SKIP_SWAP" -eq 1 ]]; then
    info "已跳过 swap 配置（--skip-swap）"
  elif [[ -f "$swap_script" ]]; then
    if ! bash "$swap_script"; then
      warn "swap 配置未完成，可稍后手动执行: sudo bash scripts/setup-swap.sh"
    fi
  else
    warn "未找到 scripts/setup-swap.sh，跳过 swap 配置"
  fi

  if [[ -f "$oom_script" ]]; then
    if ! bash "$oom_script"; then
      warn "OOM 保护未完成，可稍后手动执行: sudo bash scripts/setup-oom-protection.sh"
    fi
  else
    warn "未找到 scripts/setup-oom-protection.sh，跳过 OOM 保护"
  fi
}

dump_failure() {
  warn "部署未完全就绪，最近日志如下："
  echo ""
  compose ps 2>/dev/null || true
  echo ""
  echo "---- app (tail) ----"
  compose logs --tail=80 app 2>/dev/null || true
  echo ""
  echo "---- mongo (tail) ----"
  compose logs --tail=40 mongo 2>/dev/null || true
  echo ""
  echo "---- redis (tail) ----"
  compose logs --tail=20 redis 2>/dev/null || true
  echo ""
  warn "排查: compose logs -f app"
}

write_nginx_snippet() {
  local site_url="$1"
  local domain protocol proto_header
  domain="$(domain_from_url "$site_url")"
  if is_https_url "$site_url"; then
    protocol=https
    proto_header=https
  else
    protocol=http
    proto_header=http
  fi

  mkdir -p "$PROJECT_DIR/nginx"
  local out="$PROJECT_DIR/nginx/baota-proxy.conf"
  local app_port
  app_port="$(env_get APP_HOST_PORT 2>/dev/null || echo 3000)"
  [[ -n "${app_port// }" ]] || app_port=3000

  # 公共反代片段（WebSocket + Next）
  local proxy_common
  proxy_common=$(cat <<PROXY
        proxy_pass http://127.0.0.1:${app_port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto ${proto_header};
        proxy_connect_timeout 60s;
        proxy_send_timeout 60s;
        proxy_buffering off;
PROXY
)

  if [[ "$protocol" == "https" ]]; then
    cat > "$out" <<NGINX
# 宝塔：网站 → 设置 → 配置文件（先申请 Let's Encrypt 证书）
# 若证书路径不同，以面板「SSL」页显示为准
server {
    listen 80;
    server_name ${domain};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl http2;
    server_name ${domain};

    ssl_certificate /www/server/panel/vhost/cert/${domain}/fullchain.pem;
    ssl_certificate_key /www/server/panel/vhost/cert/${domain}/privkey.pem;

    # 大文件备份包恢复上传（管理员/空库引导）：上限对齐 BACKUP_MAX_SIZE_MB（默认 4096MB、硬上限 50GB）
    client_max_body_size 50g;

    location /socket.io/ {
${proxy_common}
        proxy_read_timeout 86400;
    }

    location / {
${proxy_common}
        proxy_read_timeout 300s;
        proxy_cache_bypass \$http_upgrade;
    }
}
NGINX
  else
    cat > "$out" <<NGINX
# 宝塔：网站 → 设置 → 配置文件（HTTP / IP 测试用，勿开强制 HTTPS）
server {
    listen 80;
    server_name ${domain};

    # 大文件备份包恢复上传（管理员/空库引导）：上限对齐 BACKUP_MAX_SIZE_MB（默认 4096MB、硬上限 50GB）
    client_max_body_size 50g;

    location /socket.io/ {
${proxy_common}
        proxy_read_timeout 86400;
    }

    location / {
${proxy_common}
        proxy_read_timeout 300s;
        proxy_cache_bypass \$http_upgrade;
    }
}
NGINX
  fi

  echo "$out"
}

# ========================================================
# 0. 预检
# ========================================================
step "检查环境"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  warn "建议使用 root 运行（sudo bash scripts/bt-deploy.sh），否则可能无法写 /etc/docker 或重启 Docker"
fi

require_cmd docker
require_cmd openssl
require_cmd curl
info "Docker $(docker --version | awk '{print $3}' | tr -d ',')"
detect_compose

# ------------------------------------------------------------
# --check：只做资源体检，不部署（升级前先跑一遍，避免带着风险开构建）
# ------------------------------------------------------------
if [[ "$CHECK_ONLY" -eq 1 ]]; then
  step "部署资源体检（--check）"
  disk_kb="$(df -Pk "$PROJECT_DIR" | awk 'NR==2{print $4}')"
  mem_total="$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo)"
  mem_avail="$(awk '/^MemAvailable:/{printf "%d", $2/1024}' /proc/meminfo)"
  swap_total="$(awk '/^SwapTotal:/{printf "%d", $2/1024}' /proc/meminfo)"
  swap_free="$(awk '/^SwapFree:/{printf "%d", $2/1024}' /proc/meminfo)"
  echo "  磁盘可用:      $((disk_kb / 1024))MB（构建要求 ≥ ${BUILD_MIN_FREE_GB}GB）"
  echo "  物理内存:      ${mem_total}MB（可用 ${mem_avail}MB）"
  echo "  Swap:          总 ${swap_total}MB / 空闲 ${swap_free}MB"
  echo "  内存+swap 可用: $((mem_avail + swap_free))MB（构建要求 ≥ ${BUILD_MIN_AVAIL_MB}MB）"
  echo "  构建内存守卫:  低于 ${BUILD_GUARD_MIN_MEM_MB}MB 中止；低于 96MB 且 BUILD_GUARD_RESTART_DOCKER=1 时重启 docker"
  echo "  缓存保留上限:  ${BUILD_CACHE_KEEP_MB}MB"
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    echo "  ---- docker system df ----"
    docker system df 2>/dev/null | sed 's/^/  /'
  fi
  if [[ "$((disk_kb / 1024))" -lt "$((BUILD_MIN_FREE_GB * 1024))" ]]; then
    warn "磁盘不足：可先执行 bash scripts/deploy/disk-hygiene.sh 清理"
  fi
  if [[ "$((mem_avail + swap_free))" -lt "$BUILD_MIN_AVAIL_MB" ]]; then
    warn "内存余量不足：建议先停掉无关进程，或稍后再部署"
  fi
  exit 0
fi

# ------------------------------------------------------------
# 部署并发锁：两个部署同时跑会互相覆盖镜像与数据库结构
# ------------------------------------------------------------
mkdir -p "$(dirname "$DEPLOY_LOCK_FILE")" 2>/dev/null || true
exec 9>"$DEPLOY_LOCK_FILE" 2>/dev/null || true
if ! flock -n 9 2>/dev/null; then
  err "另一个部署正在进行（锁文件 ${DEPLOY_LOCK_FILE}）"
  echo "  若确认没有其他部署在跑，可删除该文件后重试：rm -f ${DEPLOY_LOCK_FILE}"
  exit 1
fi
info "已获取部署锁（${DEPLOY_LOCK_FILE}）"

check_disk

# ========================================================
# 宿主内存加固（防构建期内存耗尽导致整机假死）
# ========================================================
step "宿主内存加固（swap + OOM 保护）"
ensure_host_hardening

# ========================================================
# 配置 Docker 镜像加速（国内服务器必需）
# ========================================================
step "配置 Docker 镜像加速"
ensure_docker_mirrors
ensure_docker_dns

cd "$PROJECT_DIR"

# ============================================================
# 1. 生成 / 同步 .env
# ============================================================
if [[ ! -f ".env" ]]; then
  step "首次部署：生成配置"

  FRONTEND_URL="${FRONTEND_URL_ARG:-}"
  if [[ -z "$FRONTEND_URL" ]]; then
    if [[ "$ASSUME_YES" -eq 1 ]]; then
      err "首次部署必须传入站点 URL：sudo bash scripts/bt-deploy.sh https://你的域名"
      exit 1
    elif [[ -t 0 ]]; then
      # 宝塔终端等 Web 终端下 read 会阻塞；加 120s 超时避免永久卡死
      if ! read -r -t 120 -p "请输入站点完整 URL（如 https://dsoj.run 或 http://IP）: " FRONTEND_URL; then
        err "输入超时（120s）。请以参数形式传入：sudo bash scripts/bt-deploy.sh https://你的域名"
        exit 1
      fi
    else
      err "首次部署必须传入站点 URL：sudo bash scripts/bt-deploy.sh https://你的域名"
      exit 1
    fi
  fi
  FRONTEND_URL="$(normalize_url "$FRONTEND_URL")"
  if ! is_http_url "$FRONTEND_URL" && ! is_https_url "$FRONTEND_URL"; then
    err "URL 必须以 http:// 或 https:// 开头，当前: ${FRONTEND_URL}"
    exit 1
  fi

  PASS="$(rand_pass)"
  FORCE_SECURE=true
  if is_http_url "$FRONTEND_URL"; then
    FORCE_SECURE=false
    warn "检测到 HTTP 站点：FORCE_SECURE_COOKIE=false（浏览器才能保存登录 Cookie）"
  fi

  cat > .env <<EOF
NODE_ENV=production
TZ=Asia/Shanghai
PORT=3000
DATABASE_URL=mongodb://ojuser:${PASS}@mongo:27017/oj_platform?authSource=oj_platform&replicaSet=rs0
JWT_SECRET=$(rand_secret)
ENCRYPTION_KEY=$(rand_secret)
REDIS_URL=redis://:${PASS}@redis:6379
FRONTEND_URL=${FRONTEND_URL}
NEXT_PUBLIC_API_URL=${FRONTEND_URL}
NEXT_PUBLIC_BASE_URL=${FRONTEND_URL}
TRUSTED_PROXIES=1
FORCE_SECURE_COOKIE=${FORCE_SECURE}
JUDGE_COMPILE_TIMEOUT=20000
JUDGE_JOB_TIMEOUT=300
JUDGE_EXTRA_TIME_RATIO=0
JUDGE_REJUDGE_TIMES=1
JUDGE_MAX_CONCURRENT=1
JUDGE_CASE_CONCURRENCY=3
JUDGE_LARGE_CASE_CONCURRENCY=3
# 评测拓扑：memory = 单容器内跑评测（默认）；redis = 拆出独立 worker（compose --profile split）
JUDGE_QUEUE_DRIVER=memory
JUDGE_WORKER_ENABLED=true
# 评测沙箱：auto 自动探测 bwrap（不可用则降级为仅 ulimit 并告警）；required 不可用则报错
JUDGE_SANDBOX=auto
MONGO_WIREDTIGER_CACHE_GB=0.5
LOG_LEVEL=info
MONGO_ROOT_USER=admin
MONGO_ROOT_PASSWORD=${PASS}
MONGO_APP_USER=ojuser
MONGO_APP_PASSWORD=${PASS}
REDIS_PASSWORD=${PASS}
APP_HOST_BIND=127.0.0.1
APP_HOST_PORT=3000

# ===== 可选：腾讯云 COS 对象存储 =====
# 未配置时头像等上传文件仍存服务器本地 public/uploads
# 子账号密钥建议只授予该存储桶的数据读写权限；桶权限建议「公有读私有写」
#COS_SECRET_ID=
#COS_SECRET_KEY=
#COS_BUCKET=
#COS_REGION=
#COS_PUBLIC_BASE_URL=

# ===== 可选：自动备份 =====
# 每天定时生成备份包；配置 COS 时同时上传，并清理超过 BACKUP_KEEP_DAYS（默认 7 天）的云端备份
#BACKUP_AUTO_ENABLED=false
#BACKUP_AUTO_HOUR=3
#BACKUP_AUTO_MINUTE=0
#BACKUP_AUTO_PASSPHRASE=
EOF
  chmod 600 .env
  info ".env 已生成（FORCE_SECURE_COOKIE=${FORCE_SECURE}）"
else
  step "同步已有 .env"
  info ".env 已存在"

  if [[ -n "$FRONTEND_URL_ARG" ]]; then
    FRONTEND_URL="$(normalize_url "$FRONTEND_URL_ARG")"
    if ! is_http_url "$FRONTEND_URL" && ! is_https_url "$FRONTEND_URL"; then
      err "URL 必须以 http:// 或 https:// 开头"
      exit 1
    fi
    old_url="$(env_get FRONTEND_URL || true)"
    env_set FRONTEND_URL "$FRONTEND_URL"
    env_set NEXT_PUBLIC_API_URL "$FRONTEND_URL"
    env_set NEXT_PUBLIC_BASE_URL "$FRONTEND_URL"
    if is_http_url "$FRONTEND_URL"; then
      env_set FORCE_SECURE_COOKIE false
      env_set NODE_ENV production
      warn "已切换为 HTTP：FORCE_SECURE_COOKIE=false"
    else
      env_set FORCE_SECURE_COOKIE true
      env_set NODE_ENV production
      info "已切换为 HTTPS：FORCE_SECURE_COOKIE=true"
    fi
    if [[ -n "$old_url" && "$old_url" != "$FRONTEND_URL" ]]; then
      warn "FRONTEND_URL: ${old_url} → ${FRONTEND_URL}（NEXT_PUBLIC_* 需重建镜像才生效）"
      if [[ -n "$IMAGE_REF" ]]; then
        # 镜像里的前端地址是 CI 构建时固化的，本机无法重建
        warn "--image 模式下无法重建镜像：请在 CI 把 FRONTEND_URL 改一致后重新发布镜像"
      elif [[ "$NO_BUILD" -eq 1 ]]; then
        warn "--no-build 与换域名冲突：将强制重新构建"
        NO_BUILD=0
      fi
    fi
  fi

  env_ensure TZ Asia/Shanghai
  env_ensure NODE_ENV production
  env_ensure TRUSTED_PROXIES 1
  env_ensure LOG_LEVEL info
  env_ensure JUDGE_MAX_CONCURRENT 1
  env_ensure JUDGE_CASE_CONCURRENCY 3
  env_ensure JUDGE_LARGE_CASE_CONCURRENCY 3
  # 评测拓扑与沙箱（新增）：默认与旧版本行为一致（单容器 + 自动探测沙箱）
  env_ensure JUDGE_QUEUE_DRIVER memory
  env_ensure JUDGE_WORKER_ENABLED true
  env_ensure JUDGE_SANDBOX auto
  env_ensure MONGO_WIREDTIGER_CACHE_GB 0.5
  env_ensure APP_HOST_BIND 127.0.0.1
  env_ensure APP_HOST_PORT 3000

  # 升级时追加新版本可选配置说明（幂等；不覆盖已有值）
  env_append_optional_block "COS_SECRET_ID" '# ===== 可选：腾讯云 COS 对象存储（新增） =====
# 未配置时头像等上传文件仍存服务器本地 public/uploads
# 子账号密钥建议只授予该存储桶的数据读写权限；桶权限建议「公有读私有写」
#COS_SECRET_ID=
#COS_SECRET_KEY=
#COS_BUCKET=
#COS_REGION=
#COS_PUBLIC_BASE_URL='

  env_append_optional_block "BACKUP_AUTO_ENABLED" '# ===== 可选：自动备份（新增） =====
# 每天定时生成备份包；配置 COS 时同时上传，并清理超过 BACKUP_KEEP_DAYS（默认 7 天）的云端备份
#BACKUP_AUTO_ENABLED=false
#BACKUP_AUTO_HOUR=3
#BACKUP_AUTO_MINUTE=0
#BACKUP_AUTO_PASSPHRASE='

  env_append_optional_block "ALERT_WEBHOOK_URL" '# ===== 可选：告警 webhook（新增） =====
# 配置后每分钟巡检：评测沙箱未启用 / Redis 不可用 / 队列积压 / 任务长期未 ACK
# payload 带 text 字段，兼容飞书 / Slack 文本消息；内网地址允许（自建接收端）
#ALERT_WEBHOOK_URL=
#ALERT_COOLDOWN_MS=900000
#ALERT_LAG_THRESHOLD=50
#ALERT_PENDING_THRESHOLD=20'

  if [[ -z "$(env_get JWT_SECRET || true)" ]]; then
    env_set JWT_SECRET "$(rand_secret)"
  fi
  if [[ -z "$(env_get ENCRYPTION_KEY || true)" ]]; then
    env_set ENCRYPTION_KEY "$(rand_secret)"
  fi

  for k in MONGO_ROOT_PASSWORD MONGO_APP_PASSWORD REDIS_PASSWORD; do
    if [[ -z "$(env_get "$k" || true)" ]]; then
      err ".env 缺少 ${k}。请勿手工删密码字段；若已丢失需对照旧备份恢复或重建数据卷"
      exit 1
    fi
  done

  if [[ -z "$(env_get REDIS_URL || true)" ]]; then
    rp="$(env_get REDIS_PASSWORD)"
    env_set REDIS_URL "redis://:${rp}@redis:6379"
  fi
  if [[ -z "$(env_get DATABASE_URL || true)" ]]; then
    mu="$(env_get MONGO_APP_USER || echo ojuser)"
    mp="$(env_get MONGO_APP_PASSWORD)"
    env_set DATABASE_URL "mongodb://${mu}:${mp}@mongo:27017/oj_platform?authSource=oj_platform&replicaSet=rs0"
  fi

  cur_fe="$(env_get FRONTEND_URL || true)"
  cur_secure="$(env_get FORCE_SECURE_COOKIE || true)"
  if is_https_url "${cur_fe:-}" && [[ "$cur_secure" == "false" ]]; then
    warn "检测到 HTTPS 却 FORCE_SECURE_COOKIE=false，已自动改为 true"
    env_set FORCE_SECURE_COOKIE true
  fi
  if is_http_url "${cur_fe:-}" && [[ "$cur_secure" != "false" ]]; then
    warn "检测到 HTTP 却未关闭 Secure Cookie，已自动 FORCE_SECURE_COOKIE=false（否则无法登录）"
    env_set FORCE_SECURE_COOKIE false
  fi
fi

FRONTEND_URL="$(env_get FRONTEND_URL)"
if [[ -z "$FRONTEND_URL" ]]; then
  err ".env 中 FRONTEND_URL 为空"
  exit 1
fi

# ============================================================
# 2. 生成 MongoDB KeyFile（仅首次）
# ============================================================
step "准备 MongoDB KeyFile"
if [[ ! -f "mongo-keyfile" ]]; then
  openssl rand -base64 512 | tr -d '\n' > mongo-keyfile
  info "MongoDB KeyFile 已生成"
fi
chmod 600 mongo-keyfile
if [[ ! -s mongo-keyfile ]]; then
  err "mongo-keyfile 为空，请删除后重跑脚本"
  exit 1
fi

# ============================================================
# 3. 拉取基础镜像 + 构建应用
# ============================================================
export DOCKER_BUILDKIT=1
export COMPOSE_DOCKER_CLI_BUILD=1

# ------------------------------------------------------------
# 构建期内存参数（按宿主内存自动收紧）
# 通过 export 传给 docker-compose.yml 的 build.args（见 docker-compose.yml / Dockerfile）。
# 4G 宿主是「整机假死」高发区：此时自动跳过构建期类型检查（该检查已由
# npm run typecheck / CI 完整覆盖，不降低质量门禁），并把 Node 堆上限压到安全区间。
# ------------------------------------------------------------
RAM_MB="$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 4096)"
if [[ "$FORCE_TYPE_CHECK" -eq 1 ]]; then
  export SKIP_TYPE_CHECK=false
  BUILD_NOTE="类型检查: 强制开启（--type-check）"
elif (( RAM_MB <= 4608 )); then
  export SKIP_TYPE_CHECK=true
  BUILD_NOTE="类型检查: 已跳过（宿主 $((RAM_MB / 1024))G 防 OOM；本地/CI 仍会完整检查）"
else
  export SKIP_TYPE_CHECK=false
  BUILD_NOTE="类型检查: 启用"
fi
# 堆上限 = 宿主内存 - 1.5G（留给内核与其他容器），夹在 [1G, 8G]
NODE_HEAP_MB=$((RAM_MB - 1536))
(( NODE_HEAP_MB < 1024 )) && NODE_HEAP_MB=1024
(( NODE_HEAP_MB > 8192 )) && NODE_HEAP_MB=8192
export NODE_MAX_OLD_SPACE_MB="$NODE_HEAP_MB"

# 构建前先做 DNS 预检（--no-build 仅重启时跳过，避免无谓中断）
if [[ "$NO_BUILD" -eq 0 ]]; then
  ensure_build_network
fi

step "拉取基础镜像"
if ! compose pull mongo redis; then
  warn "基础镜像拉取失败，将尝试使用本地已有镜像继续"
fi

if [[ -n "$IMAGE_REF" ]]; then
  # ------------------------------------------------------------
  # 预构建镜像模式（GitHub Actions / 本地构建后推送，服务器只拉取）
  # 服务器完全不跑 docker build：没有 next build 的内存峰值，也不产生 BuildKit 缓存
  # ------------------------------------------------------------
  step "拉取预构建镜像（跳过源码构建）"
  echo "  镜像: ${IMAGE_REF}"
  if ! docker pull "$IMAGE_REF"; then
    err "镜像拉取失败：${IMAGE_REF}"
    echo "  1) 确认镜像地址/标签是否正确（GitHub Actions 的 Release Image 任务会打印部署命令）"
    echo "  2) 私有仓库需先登录：docker login <registry>"
    echo "  3) 国内服务器拉 ghcr.io 可能超时，建议改用腾讯云 TCR / 阿里云 ACR"
    exit 1
  fi
  docker tag "$IMAGE_REF" oj-platform:app

  # 镜像里的 NEXT_PUBLIC_* 是构建时固化的，与服务器 .env 不一致会导致前端请求打到错误域名
  img_frontend="$(docker image inspect "$IMAGE_REF" \
    --format '{{ index .Config.Labels "dsoj.frontend-url" }}' 2>/dev/null || true)"
  if [[ -n "$img_frontend" && "$img_frontend" != "$FRONTEND_URL" ]]; then
    warn "镜像构建时固化的前端地址是 ${img_frontend}，与当前 .env 的 ${FRONTEND_URL} 不一致"
    echo "  这会导致浏览器端请求发往错误域名。请在 CI 里把 FRONTEND_URL 变量改成一致的值后重新构建。"
  fi
  info "已拉取并标记为 oj-platform:app（本次不做源码构建）"
elif [[ "$NO_BUILD" -eq 1 ]]; then
  step "跳过构建（--no-build）"
else
  step "构建应用镜像（首次约 5-10 分钟；BuildKit 缓存可大幅加速后续构建）"
  echo "  宿主内存 $((RAM_MB / 1024))GB | Node 堆上限 ${NODE_HEAP_MB}MB | ${BUILD_NOTE}"

  BUILD_OK=0
  # 后台构建没有 TTY，统一用 plain 进度（tty 进度在重定向/后台会刷满 ANSI）
  BUILD_PROGRESS=(--progress plain)

  preflight_build_resources

  # 常规 compose 构建（已验证可用）；失败时再用 buildx + 宿主机网络兜底，
  # 规避部分机器容器 DNS / 内网镜像不可达的问题。
  # 两种方式都跑在资源守卫下：内存/磁盘触阈值会主动中止，而不是拖死整机。
  read -r -a COMPOSE_CMD <<<"$(compose_cli)"
  GUARDED_RC=0
  if run_guarded_build "compose build" "${COMPOSE_CMD[@]}" build "${BUILD_PROGRESS[@]}" app; then
    BUILD_OK=1
  else
    GUARDED_RC=$?
    # rc=2 表示被资源守卫中止：此时**不要**再试兜底构建，
    # 否则会在内存/磁盘已经告急时再来一次峰值，把风险放大一倍。
    if [[ "$GUARDED_RC" -eq 2 ]]; then
      warn "构建被资源守卫中止，跳过兜底构建（避免连续两次内存峰值）"
      err "本次部署已中止；请先降低构建并发/释放内存，或改用 --no-build 仅重启"
      echo "  资源体检: sudo bash scripts/bt-deploy.sh --check"
      exit 1
    fi
    warn "常规构建失败，尝试使用宿主机网络构建（规避容器 DNS 问题）..."
    if run_guarded_build "buildx host-network" docker buildx build \
      --progress plain \
      --allow=network.host \
      --network=host \
      --build-arg "NEXT_PUBLIC_API_URL=${FRONTEND_URL}" \
      --build-arg "NEXT_PUBLIC_BASE_URL=${FRONTEND_URL}" \
      --build-arg "NODE_MAX_OLD_SPACE_MB=${NODE_MAX_OLD_SPACE_MB}" \
      --build-arg "SKIP_TYPE_CHECK=${SKIP_TYPE_CHECK}" \
      --build-arg "APT_MIRROR=${APT_MIRROR:-mirrors.aliyun.com}" \
      -t oj-platform:app \
      --load .; then
      BUILD_OK=1
    fi
  fi

  if [[ "$BUILD_OK" -ne 1 ]]; then
    err "应用镜像构建失败（旧镜像未受影响，站点仍在运行）"
    echo "  常见原因: 磁盘不足 / 镜像源超时 / 网络中断 / 内存不足被 OOM killer 杀掉"
    echo "  apt 阶段报 Temporary failure resolving: 先在宿主机执行 getent hosts mirrors.aliyun.com 检查 DNS"
    echo "  apt 镜像已内置多源回退，仍失败可重跑并指定: APT_MIRROR=mirrors.tencentyun.com sudo -E bash scripts/bt-deploy.sh"
    echo "  排查 OOM: dmesg -T | grep -i -E 'oom|killed process' | tail"
    echo "  资源体检: sudo bash scripts/bt-deploy.sh --check"
    echo "  清理磁盘: bash scripts/deploy/disk-hygiene.sh"
    echo "  守卫日志: ${BUILD_GUARD_LOG:-/tmp/oj-build-guard.log}"
    echo "  低配机器建议后台构建（避免终端断连/无法中断）:"
    echo "    nohup sudo bash scripts/bt-deploy.sh --yes > /tmp/deploy.log 2>&1 & tail -f /tmp/deploy.log"
    exit 1
  fi
fi

# ============================================================
# 4. 清理 Docker 构建垃圾（防止磁盘被撑满）
# ============================================================
step "清理 Docker 构建垃圾"
PROJECT_NAME="$(basename "$PROJECT_DIR" | tr '[:upper:]' '[:lower:]')"

if [[ "$DO_PRUNE" -eq 1 ]]; then
  # 显式 --prune：彻底清空构建缓存（下次构建会重新下载依赖）
  docker builder prune -af >/dev/null 2>&1 || true
  info "已清空全部 BuildKit 缓存（--prune）"
fi

# 仅清理本项目（compose 项目名）的 stopped 容器，避免误删宝塔上其他项目的容器
docker container prune -f --filter "label=com.docker.compose.project=${PROJECT_NAME}" >/dev/null 2>&1 || \
  docker container prune -f --filter "label=com.docker.compose.project=$(basename "$PROJECT_DIR")" >/dev/null 2>&1 || true

if [[ "$KEEP_BUILD_CACHE" -eq 1 ]]; then
  info "已按 --keep-cache 跳过缓存裁剪（仅清理悬空镜像）"
  docker image prune -f >/dev/null 2>&1 || true
elif [[ -f "$PROJECT_DIR/scripts/deploy/disk-hygiene.sh" ]]; then
  # 统一走治理脚本：悬空镜像 + 过期缓存（保留 ${BUILD_CACHE_KEEP_MB}MB）+ 占用报告
  if bash "$PROJECT_DIR/scripts/deploy/disk-hygiene.sh" \
    --keep-cache-mb "$BUILD_CACHE_KEEP_MB" >/tmp/oj-disk-hygiene.log 2>&1; then
    info "构建垃圾已回收（缓存上限 ${BUILD_CACHE_KEEP_MB}MB，详见 /tmp/oj-disk-hygiene.log）"
  else
    warn "垃圾回收未完全成功，可手动执行: bash scripts/deploy/disk-hygiene.sh"
  fi
  sed -n '/根分区可用/p;/docker system df/,$p' /tmp/oj-disk-hygiene.log 2>/dev/null | head -20 | sed 's/^/  /'
else
  docker image prune -f >/dev/null 2>&1 || true
  docker builder prune -f --filter "until=24h" --keep-storage "${BUILD_CACHE_KEEP_MB}MB" >/dev/null 2>&1 || true
fi

docker system df 2>/dev/null || true

# ============================================================
# 5. 启动服务（先依赖，再 app）
# ============================================================
step "启动服务"
APP_PORT="$(env_get APP_HOST_PORT || echo 3000)"
APP_BIND="$(env_get APP_HOST_BIND || echo 127.0.0.1)"
# 端口被非本项目进程占用：直接失败（避免 compose up 绑定失败后才报错）
check_host_port "$APP_BIND" "$APP_PORT" || exit 1

compose up -d mongo redis
echo -n "等待 mongo/redis healthy"
dep_ok=0
# 从 .env 读 root 账号供回退探测。
# export 后经 compose exec -e（不带值，继承本进程环境）注入容器，mongosh 在 --eval 内
# 通过 process.env 读取密码并 db.auth() 认证，密码不进入任何 ps 命令行参数。
MONGO_ROOT_USER="$(env_get MONGO_ROOT_USER || echo admin)"
MONGO_ROOT_PASSWORD="$(env_get MONGO_ROOT_PASSWORD || true)"
export MONGO_ROOT_USER MONGO_ROOT_PASSWORD
for i in $(seq 1 60); do
  mongo_h="$(service_health mongo)"
  redis_h="$(service_health redis)"
  if [[ "$mongo_h" == "healthy" && "$redis_h" == "healthy" ]]; then
    echo ""
    info "mongo / redis 已 healthy"
    dep_ok=1
    break
  fi
  if [[ -n "$MONGO_ROOT_PASSWORD" ]] \
     && timeout 10 compose exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping' 2>/dev/null | grep -q PONG \
     && timeout 15 compose exec -T -e MONGO_ROOT_USER -e MONGO_ROOT_PASSWORD mongo mongosh --quiet --eval 'const pwd = process.env.MONGO_ROOT_PASSWORD; const admin = db.getSiblingDB("admin"); admin.auth(process.env.MONGO_ROOT_USER, pwd) && db.adminCommand("ping").ok' 2>/dev/null | grep -q 1; then
    echo ""
    info "mongo / redis 可连通（health 字段可能暂不可用：mongo=${mongo_h} redis=${redis_h}）"
    dep_ok=1
    break
  fi
  echo -n "."
  sleep 3
done
echo ""
if [[ "$dep_ok" -ne 1 ]]; then
  warn "mongo/redis 等待超时（mongo=$(service_health mongo) redis=$(service_health redis)），仍继续启动 app"
  compose logs --tail=30 mongo redis || true
fi

# 重启前检测进行中的评测（app 重启会清空内存队列，进行中的提交将被标记为 SE）
# 仅当 app 已在运行且 DB 可查时检测
if compose ps -q app 2>/dev/null | grep -q .; then
  ACTIVE_CNT="$(timeout 30 compose exec -T -e MONGO_ROOT_USER -e MONGO_ROOT_PASSWORD mongo mongosh --quiet \
    --eval 'const pwd = process.env.MONGO_ROOT_PASSWORD; const admin = db.getSiblingDB("admin"); admin.auth(process.env.MONGO_ROOT_USER, pwd); try { print(db.getSiblingDB("oj_platform").Submission.countDocuments({status:{$in:["PENDING","JUDGING","RUNNING"]}})) } catch(e) { print("?") }' 2>/dev/null | tr -d '\r' || true)"
  if [[ "$ACTIVE_CNT" =~ ^[0-9]+$ ]] && [[ "$ACTIVE_CNT" -gt 0 ]]; then
    warn "检测到 ${ACTIVE_CNT} 个进行中的评测；重启 app 将中断它们并标记为 SE（系统错误），需用户重新提交"
    if [[ "$ASSUME_YES" -eq 1 ]]; then
      info "已自动确认继续（--yes）"
    elif [[ -t 0 ]]; then
      # 宝塔终端等 Web 终端下 read 无超时会永久阻塞，导致终端卡死
      # 60s 超时后默认取消（安全侧），避免意外中断评测
      if ! read -r -t 60 -p "确认继续重启？(y/N) " ans; then
        warn "输入超时（60s），已取消部署。如需自动确认请使用: sudo bash scripts/bt-deploy.sh --yes"
        exit 0
      fi
      if [[ ! "$ans" =~ ^[yY]$ ]]; then
        info "已取消部署"
        exit 0
      fi
    fi
  fi
fi

# ============================================================
# 5.5 同步数据库结构（启动 app 之前）
# ============================================================
# 先完成集合/索引同步再启动应用，避免新版本启动阶段查询尚未创建的集合/字段。
# prisma db push 需要独立 CLI（见 Dockerfile /opt/prisma-cli）；旧镜像可能没有，跳过并提示重建。
step "同步数据库结构（prisma db push，启动前）"
PRISMA_BIN="/opt/prisma-cli/node_modules/.bin/prisma"
if timeout 60 compose run --rm --no-deps app test -x "$PRISMA_BIN" >/dev/null 2>&1; then
  # </dev/null：阻断 prisma 交互提示读取终端（宝塔 Web 终端会卡死），非交互失败即告警
  if timeout 300 compose run --rm --no-deps app "$PRISMA_BIN" db push --skip-generate </dev/null; then
    info "数据库结构已同步（集合/索引与 prisma/schema.prisma 对齐）"
    # 数据迁移：db push 只同步集合/索引，不回填数据（如 UserSolved 回填、计数器重算）。
    # migrate.ts 自带 _migrations 记录，重复执行是幂等的；失败不阻断启动（仅告警）。
    step "执行数据迁移（migrate.ts，启动前）"
    if timeout 600 compose run --rm --no-deps app \
      npx tsx --conditions=react-server migrate.ts </dev/null; then
      info "数据迁移已完成（或无需执行）"
    else
      warn "数据迁移执行失败：应用仍会启动，但计数器/新集合可能与历史数据不一致"
      echo "  可单独重试: $(compose_cli) run --rm --no-deps app npx tsx --conditions=react-server migrate.ts"
      echo "  只看状态:   $(compose_cli) run --rm --no-deps app npx tsx --conditions=react-server migrate.ts --status"
      echo "  对账报告:   $(compose_cli) run --rm --no-deps app npx tsx --conditions=react-server migrate.ts --reconcile"
    fi
  else
    warn "prisma db push 未成功（常见原因：历史重复数据阻止创建唯一索引，或存在破坏性 schema 变更）"
    echo "  应用仍会启动；请先备份数据并修复数据/索引后手动重试："
    echo "  $(compose_cli) run --rm --no-deps app $PRISMA_BIN db push"
    echo "  确认无误需接受数据丢失时: $(compose_cli) run --rm --no-deps app $PRISMA_BIN db push --accept-data-loss"
  fi
else
  warn "镜像内无独立 prisma CLI（旧镜像），跳过启动前数据库同步"
  echo "  请执行: sudo bash scripts/bt-deploy.sh （不带 --no-build，重建镜像后可自动同步）"
fi

# ============================================================
# 5.6 启动（按评测拓扑决定是否带 split profile）
# ============================================================
# JUDGE_QUEUE_DRIVER=redis 时 worker 服务在 compose 的 split profile 内，
# 不带 --profile split 只会启动 app/mongo/redis，提交会一直停在 PENDING。
JUDGE_DRIVER="$(env_get JUDGE_QUEUE_DRIVER || echo memory)"
if [[ "$JUDGE_DRIVER" == "redis" ]]; then
  # profiles 是 Docker Compose v2 特性；宝塔上常见的独立版 docker-compose v1 不支持，
  # 会在这里直接报错（比启动后「提交一直 PENDING」好排查）。
  if [[ "$COMPOSE_KIND" != "plugin" ]]; then
    err "JUDGE_QUEUE_DRIVER=redis 需要 Docker Compose v2（profiles 特性），当前是独立版 docker-compose"
    echo "  方案一（推荐）：安装 compose 插件后重跑本脚本"
    echo "  方案二：在 .env 改回 JUDGE_QUEUE_DRIVER=memory 后用单容器拓扑"
    exit 1
  fi
  info "JUDGE_QUEUE_DRIVER=redis：同时启动独立评测 worker（compose profile: split）"
  compose --profile split up -d
else
  compose up -d
fi

# ============================================================
# 6. 等待健康检查
# ============================================================
step "等待应用就绪"
HEALTH_URL="http://127.0.0.1:${APP_PORT}/healthcheck-static"
DB_HEALTH_URL="http://127.0.0.1:${APP_PORT}/api/health/db"

echo -n "探测 ${HEALTH_URL}"
ready=0
for i in $(seq 1 90); do
  if curl -sf "$HEALTH_URL" >/dev/null 2>&1; then
    echo ""
    info "应用已就绪（/healthcheck-static）"
    ready=1
    break
  fi
  app_state="$(service_health app)"
  if [[ "$app_state" == "exited" || "$app_state" == "dead" ]]; then
    echo ""
    err "app 容器已退出"
    dump_failure
    exit 1
  fi
  # 第 5 轮起再判崩溃循环，避免误伤冷启动（start_period / 首次依赖就绪）
  if [[ "$i" -ge 5 ]] && service_crash_looping app; then
    echo ""
    err "app 疑似崩溃重启循环（Status=restarting 或 RestartCount≥5），停止空等"
    dump_failure
    exit 1
  fi
  echo -n "."
  sleep 3
done
echo ""

if [[ "$ready" -ne 1 ]]; then
  dump_failure
  exit 1
fi

# 评测拓扑自检：拆分拓扑下 worker 必须真的在跑，否则提交会一直 PENDING
if [[ "$(env_get JUDGE_QUEUE_DRIVER || true)" == "redis" ]]; then
  worker_state="$(service_health_profile worker split)"
  if [[ "$worker_state" == "healthy" || "$worker_state" == "running" ]]; then
    info "评测 worker 运行中（${worker_state}）"
  else
    warn "评测 worker 未正常运行（state=${worker_state}）：提交会一直停在 PENDING"
    echo "  查看日志: $(compose_cli) logs --tail=100 worker"
    echo "  确认启动时带了 --profile split（SCRIPT 已按 .env 自动处理）"
  fi
fi

# 沙箱自检提示：单容器拓扑下 app 容器默认 seccomp 通常会阻止 bwrap 创建命名空间
if [[ "$(env_get JUDGE_SANDBOX || true)" == "required" ]] \
   && [[ "$(env_get JUDGE_QUEUE_DRIVER || true)" != "redis" ]]; then
  warn "JUDGE_SANDBOX=required 但当前是单容器拓扑：app 容器默认 seccomp 可能阻止 bwrap，评测会直接失败"
  echo "  建议改用拆分拓扑：JUDGE_QUEUE_DRIVER=redis + JUDGE_WORKER_ENABLED=false（worker 服务已放开 seccomp）"
fi

# 修复评测卷属主（幂等）：卷首次挂载时目录属主为 root，评测进程（nextjs uid=1001）
# 无法写入 data/testdata 缓存，导致大测点每次回源 Mongo、性能异常。
# 直接以 root 在 app 容器内对可写卷目录 chown（app 镜像已装 coreutils，无需额外镜像）。
# /app/temp 是 tmpfs 挂载，uid/gid 已在 docker-compose.yml 中指定，无需 chown。
if timeout 60 compose exec -T -u root app chown -R 1001:1001 /app/data /app/public/uploads 2>/dev/null; then
  info "已修复评测卷属主（app_testdata / app_uploads → nextjs 1001）"
else
  warn "自动修复评测卷属主失败，请手动执行："
  echo "  docker compose exec -u root app chown -R 1001:1001 /app/data /app/public/uploads"
fi

if [[ "$(service_health mongo)" == "healthy" ]]; then
  info "数据库健康检查通过（mongo 容器 healthy）"
else
  warn "mongo 容器健康状态: $(service_health mongo)（可用 docker compose ps 查看；若刚完成首次初始化可再等片刻）"
fi

# ============================================================
# 7. 安装内存/磁盘看门狗（防止再次发展成「整机假死」）
# ============================================================
if [[ "$SKIP_WATCHDOG" -eq 1 ]]; then
  step "已跳过看门狗安装（--skip-watchdog）"
else
  step "安装内存/磁盘看门狗"
  watchdog_script="${PROJECT_DIR}/scripts/oj-watchdog.sh"
  if [[ -f "$watchdog_script" ]]; then
    if ! bash "$watchdog_script" --install; then
      warn "看门狗安装失败（不影响服务运行）: sudo bash scripts/oj-watchdog.sh --install"
    fi
  else
    warn "未找到 scripts/oj-watchdog.sh，跳过看门狗安装"
  fi
fi

# ============================================================
# 8. 输出宝塔 Nginx 配置
# ============================================================
SNIPPET="$(write_nginx_snippet "$FRONTEND_URL")"
DOMAIN="$(domain_from_url "$FRONTEND_URL")"
COMPOSE_HINT="$(compose_cli)"

echo ""
echo -e "${BOLD}========================================${NC}"
echo -e "${BOLD}  Docker 服务已启动${NC}"
echo -e "${BOLD}========================================${NC}"
echo ""
echo -e "  站点 URL:   ${GREEN}${FRONTEND_URL}${NC}"
echo -e "  本机探测:   ${GREEN}${HEALTH_URL}${NC}"
echo -e "  监听绑定:   ${APP_BIND}:${APP_PORT} → 容器 3000"
echo ""
echo -e "  容器状态:"
compose ps --format "table {{.Name}}\t{{.Status}}" 2>/dev/null || compose ps
echo ""
echo -e "  ${BOLD}宿主加固：${NC}"
SWAP_LINE="$(swapon --show --noheadings 2>/dev/null | awk 'NR==1{print $1" "$3}')"
if [[ -n "$SWAP_LINE" ]]; then
  echo -e "    swap:     ${GREEN}已启用${NC} (${SWAP_LINE})"
else
  echo -e "    swap:     ${YELLOW}未启用${NC} —— sudo bash scripts/setup-swap.sh"
fi
if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -qF "dsoj-watchdog"; then
  echo -e "    看门狗:   ${GREEN}已安装${NC} (每 3 分钟自愈)"
else
  echo -e "    看门狗:   ${YELLOW}未安装${NC} —— sudo bash scripts/oj-watchdog.sh --install"
fi
echo -e "    构建内存: Node 堆上限 ${NODE_HEAP_MB}MB | ${BUILD_NOTE}"
echo ""
echo -e "  ${BOLD}首次使用：浏览器打开站点 → 注册首个账号（自动成为系统管理员）${NC}"
echo -e "  ${YELLOW}说明: 空库时即使后台关闭了「开放注册」，登录页仍会显示「创建管理员账号」入口${NC}"
echo ""

if is_https_url "$FRONTEND_URL"; then
  echo -e "  ${BOLD}下一步：在宝塔配置 Nginx + SSL${NC}"
  echo "  1) 网站 → 添加站点 → 域名 ${DOMAIN}"
  echo "  2) SSL → Let's Encrypt → 申请证书"
  echo "  3) 设置 → 配置文件 → 粘贴下面内容（或直接打开文件）："
else
  echo -e "  ${BOLD}下一步：在宝塔配置 Nginx（HTTP）${NC}"
  echo "  1) 网站 → 添加站点 → 域名填 ${DOMAIN}（或服务器 IP）"
  echo "  2) 不要强制 HTTPS；设置 → 配置文件 → 粘贴下面内容"
  echo "  3) 备案完成后执行: sudo bash scripts/bt-deploy.sh https://你的域名"
fi
echo ""
echo -e "  配置文件已写入: ${CYAN}${SNIPPET}${NC}"
echo -e "  ${YELLOW}注意: 反代端口为 ${APP_PORT}（与 .env APP_HOST_PORT 一致）${NC}"
echo -e "${CYAN}────────────────── 配置预览 ──────────────────${NC}"
cat "$SNIPPET"
echo -e "${CYAN}────────────────── 预览结束 ──────────────────${NC}"

echo ""
echo -e "  ${BOLD}常用命令:${NC}"
echo -e "    cd ${PROJECT_DIR}"
echo -e "    ${COMPOSE_HINT} logs -f app"
echo -e "    sudo bash scripts/bt-deploy.sh                 # 升级（git pull 后）"
echo -e "    sudo bash scripts/bt-deploy.sh --yes           # 跳过交互确认（宝塔终端推荐）"
echo -e "    sudo bash scripts/bt-deploy.sh --no-build      # 仅重启"
echo -e "    sudo bash scripts/bt-deploy.sh --prune         # 升级并深度清理构建缓存"
echo -e "    sudo bash scripts/bt-deploy.sh https://域名    # 切域名并重建"
echo -e "    sudo bash scripts/setup-swap.sh                # 配置 swap（防整机假死）"
echo -e "    sudo bash scripts/oj-watchdog.sh --status      # 查看内存/磁盘看门狗状态"
echo ""
if [[ "$COMPOSE_KIND" == "standalone" ]]; then
  echo -e "  ${YELLOW}提示: 本机使用 docker-compose 独立程序；脚本已自动兼容。${NC}"
  echo ""
fi
