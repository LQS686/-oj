#!/usr/bin/env bash
# 运行时冒烟（需要一套已启动的服务 + MongoDB + Redis）
#
#   BASE_URL=http://127.0.0.1:3000 \
#   ADMIN_USER=admin ADMIN_PASS='******' \
#   METRICS_TOKEN='<.env 里的 METRICS_TOKEN>' \
#   REDIS_CLI=redis-cli \
#   MONGO_URI='mongodb://127.0.0.1:27017/oj_platform' \
#   node scripts/verify/runtime-smoke.mjs
#
# 覆盖：健康/就绪探针、metrics 鉴权、登录会话、CSRF、题目缓存失效、评测 AC、缓存订阅、审计日志。
# 首次使用需要先有一个 SYSTEM_ADMIN 账号（空库时第一个注册用户即是）。
set -euo pipefail

: "${BASE_URL:=http://127.0.0.1:3000}"
: "${ADMIN_USER:?请设置 ADMIN_USER}"
: "${ADMIN_PASS:?请设置 ADMIN_PASS}"

export BASE_URL ADMIN_USER ADMIN_PASS

exec node "$(dirname "$0")/runtime-smoke.mjs"
