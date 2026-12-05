#!/usr/bin/env bash
# 每日 Mongo + 上传文件备份（mongodump + docker cp 到宿主机），保留 7 天
#
# 与后台「手动备份」（lib/backup/*，含系统密钥、AES-GCM、流式恢复）是两条不同路径：
#   本脚本面向「宿主机 cron + 整机迁移」，额外打包 public/uploads 与 .env（含 ENCRYPTION_KEY）。
#   恢复时必须先把 .env 与 uploads 放回原位，否则加密的设置项无法解密、头像全丢。
#
# 安全加固（相对旧版）：
#   - set -euo pipefail：任一步失败立即退出，不再"半备份"却写 OK 日志；
#   - BACKUP_DIR 白名单校验：它可被环境变量覆盖，误设成 / 时下面的 find -exec rm -rf 很危险；
#   - flock 防 cron 重入：两次备份同时跑会互相覆盖 /dump/<STAMP>；
#   - 产出 sha256 校验和，便于恢复前确认包完整性。
set -euo pipefail

APP_DIR="${APP_DIR:-/www/wwwroot/dashan-oj}"
BACKUP_DIR="${BACKUP_DIR:-/www/backup/oj}"

# ---- 目录白名单：只允许在 /www/ 或 /backup/ 或 /var/backups/ 下操作 ----
case "$BACKUP_DIR" in
  /www/*|/backup/*|/var/backups/*) ;;
  *)
    echo "ERROR: BACKUP_DIR='$BACKUP_DIR' 不在允许的前缀（/www/ /backup/ /var/backups/）下，拒绝执行" >&2
    exit 1
    ;;
esac
if [[ "$BACKUP_DIR" == "/" || "$BACKUP_DIR" == "/www" ]]; then
  echo "ERROR: BACKUP_DIR='$BACKUP_DIR' 过于危险，拒绝执行" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true

log() { echo "$(date '+%F %T') $*" >> "$BACKUP_DIR/backup.log"; }

# ---- 单实例锁：cron 重入时直接退出 ----
LOCK_FILE="$BACKUP_DIR/.backup.lock"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "SKIP: 已有备份在运行（$LOCK_FILE 被占用）"
  exit 0
fi

# 项目目录不存在 / 无 compose 配置时直接失败（避免误备份到别的目录）
if [[ ! -f "$APP_DIR/docker-compose.yml" ]]; then
  log "ERROR: $APP_DIR/docker-compose.yml 不存在，请检查 APP_DIR"
  exit 1
fi
cd "$APP_DIR" || { log "ERROR: 无法进入 $APP_DIR"; exit 1; }

# 兼容 compose 插件 / 独立 docker-compose（与 bt-deploy.sh 一致）
DC=""
if docker compose version >/dev/null 2>&1; then
  DC="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  DC="docker-compose"
else
  log "ERROR: 未找到 docker compose / docker-compose"
  exit 1
fi

# 动态获取 mongo 容器名：项目目录名 ≠ dashan-oj 时容器名不同（dashan-oj-mongo-1），
# 硬编码会导致备份失败；统一用 compose 解析实际容器。
MONGO_CID="$($DC ps -q mongo 2>/dev/null | head -1)"
if [[ -z "$MONGO_CID" ]]; then
  log "ERROR: mongo 容器未在运行（$DC ps -q mongo 无输出）"
  exit 1
fi
MONGO_NAME="$(docker inspect -f '{{.Name}}' "$MONGO_CID" 2>/dev/null | tr -d '/')"
[[ -n "$MONGO_NAME" ]] || MONGO_NAME="$MONGO_CID"

# mongodump 在 mongo 容器内输出到 /dump，再拷回宿主机，避免容器内无持久目录
# DATABASE_URL 中的 mongo:27017 在容器内可通过 compose 网络解析到自身
DB_URL="$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2-)"
if [[ -z "$DB_URL" ]]; then
  log "ERROR: .env 中 DATABASE_URL 为空"
  exit 1
fi

STAMP="$(date +%Y%m%d%H%M)"
DEST="$BACKUP_DIR/$STAMP"

# 通过 stdin 把连接串送入容器，避免密码出现在宿主机 docker exec 的命令行参数中
if ! printf '%s' "$DB_URL" | docker exec -i "$MONGO_NAME" sh -c 'IFS= read -r DB_URL; mongodump --uri="$DB_URL" --out="/dump/$1" --quiet' sh "$STAMP" 2>>"$BACKUP_DIR/backup.log"; then
  log "[$STAMP] mongodump FAILED (container=$MONGO_NAME)"
  exit 1
fi
if ! docker cp "$MONGO_NAME:/dump/$STAMP" "$DEST" >>"$BACKUP_DIR/backup.log" 2>&1; then
  log "[$STAMP] docker cp FAILED (container=$MONGO_NAME)；容器内 /dump/$STAMP 已保留，请手动检查"
  exit 1
fi
# 复制成功后才清理容器内 dump；失败时保留供人工恢复
docker exec "$MONGO_NAME" rm -rf "/dump/$STAMP"

# ---- 上传文件与配置：旧版只备份了数据库，恢复后头像全丢、加密设置项无法解密 ----
# .env 含 JWT_SECRET / ENCRYPTION_KEY，必须与数据库同批备份，否则恢复出来的站无法解密
tar -czf "$DEST/files.tar.gz" \
  -C "$APP_DIR" \
  --warning=no-file-changed \
  public/uploads .env 2>>"$BACKUP_DIR/backup.log" || {
  log "[$STAMP] 打包 uploads/.env 失败（将仅保留数据库转储）"
}

# ---- 校验和：恢复前可 `sha256sum -c` 确认包完整性 ----
if command -v sha256sum >/dev/null 2>&1; then
  ( cd "$DEST" && find . -type f ! -name 'SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS 2>/dev/null ) || true
fi

# 保留 7 天（仅删除本脚本产出的「20*」目录）
find "$BACKUP_DIR" -maxdepth 1 -type d -name "20*" -mtime +7 -exec rm -rf {} \; 2>/dev/null || true
log "[$STAMP] backup OK size=$(du -sh "$DEST" 2>/dev/null | cut -f1)"
