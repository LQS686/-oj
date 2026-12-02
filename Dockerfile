# syntax=docker/dockerfile:1.4
# 启用 BuildKit 缓存：apt / npm / next build 三处慢操作使用 --mount=type=cache，
# 即使 docker compose build --no-cache 也能复用 host 上的包缓存，大幅缩短构建时间。

# 构建阶段 - 固定次要版本，避免 floating tag 漂移
# 使用 debian-slim（glibc）而非 alpine（musl）：
# musl 的 printf/scanf/math 比 glibc 慢 5-8 倍，导致评测耗时严重放大。
# 实测同一份代码：glibc 0.15s vs musl 1.17s（7.6x 慢）。
# node 24 对齐本地与 CI，三端 npm 版本一致，避免 lockfile 兼容问题。
# 使用 trixie 变体：评测编译器 g++ 从 12.x(bookworm) 升到 14.x，实测同一代码快 ~10%。
ARG NODE_IMAGE=node:24-trixie-slim
FROM ${NODE_IMAGE} AS builder

WORKDIR /app

# 设置构建时环境变量（仅构建时使用，不写入运行时密钥）
# JWT_SECRET：构建阶段只用固定占位符，禁止通过 ARG 注入真实密钥进入镜像层。
# 运行时由 docker-compose environment / k8s secret 注入真实 JWT_SECRET。
ARG DATABASE_URL=mongodb://localhost:27017/oj_platform
# NEXT_PUBLIC_* 必须在构建时传递，会被硬编码到 JS 中
ARG NEXT_PUBLIC_API_URL=https://dsoj.run
ARG NEXT_PUBLIC_BASE_URL=https://dsoj.run
ENV NEXT_PHASE=phase-production-build
ENV JWT_SECRET=build-time-placeholder-not-for-runtime-use-only
ENV DATABASE_URL=${DATABASE_URL}
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ENV NEXT_PUBLIC_BASE_URL=${NEXT_PUBLIC_BASE_URL}

# ---- 构建期内存保护（低配服务器防「整机假死」的关键）----
# docker build 不受 docker-compose 的 mem_limit 约束，会直接吃宿主机内存。
# 实测 next build 的「Running TypeScript」阶段需要数 GB 内存；4G 宿主 + 无 swap 时
# 会触发整机 OOM —— 症状是网站/宝塔面板/SSH 全部无响应，只能去云控制台重启。
#   NODE_MAX_OLD_SPACE_MB  限制 Node 堆上限，让构建「受控变慢」而不是拖垮整机
#   SKIP_TYPE_CHECK=true   跳过构建期类型检查（已由 npm run typecheck / CI 完整覆盖），
#                          显著降低内存峰值；本地/CI 构建保持 false 不受影响
#   NEXT_TELEMETRY_DISABLED 构建期也关闭遥测，避免受限网络下的额外等待
# 默认值面向内存充裕的机器（行为与之前一致）；bt-deploy.sh 会按宿主内存自动收紧。
ARG NODE_MAX_OLD_SPACE_MB=4096
ARG SKIP_TYPE_CHECK=false
ENV NODE_OPTIONS=--max-old-space-size=${NODE_MAX_OLD_SPACE_MB}
ENV SKIP_TYPE_CHECK=${SKIP_TYPE_CHECK}
ENV NEXT_TELEMETRY_DISABLED=1

# Debian 软件源：默认阿里云，失败时自动回退腾讯云 / 官方源。
# 避免单一镜像源抖动或容器 DNS 异常时，整个构建卡在 apt 数分钟后失败。
# 可通过 docker compose build arg 覆盖：APT_MIRROR=mirrors.tencentyun.com
# BuildKit 缓存 /var/cache/apt，下次 build 时直接复用已下载的 .deb 包
ARG APT_MIRROR=mirrors.aliyun.com
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    set -eu; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      src=/etc/apt/sources.list.d/debian.sources; \
    else \
      src=/etc/apt/sources.list; \
    fi; \
    cp "$src" /tmp/apt-sources.orig; \
    export DEBIAN_FRONTEND=noninteractive; \
    printf '%s\n' 'Acquire::ForceIPv4 "true";' 'Acquire::Retries "1";' 'Acquire::http::Timeout "10";' 'Acquire::https::Timeout "10";' > /etc/apt/apt.conf.d/99build-net; \
    installed=0; \
    for mirror in "$APT_MIRROR" mirrors.aliyun.com deb.debian.org mirrors.tencentyun.com; do \
      cp /tmp/apt-sources.orig "$src"; \
      sed -i "s|deb.debian.org|$mirror|g; s|security.debian.org|$mirror|g" "$src"; \
      echo "==> apt mirror: $mirror"; \
      if apt-get update \
         && apt-get install -y --no-install-recommends python3 make g++; then \
        installed=1; \
        break; \
      fi; \
      echo "!!! apt 镜像源 $mirror 不可用，尝试下一个"; \
    done; \
    rm -f /tmp/apt-sources.orig; \
    rm -rf /var/lib/apt/lists/*; \
    [ "$installed" -eq 1 ] || { echo "所有 apt 镜像源均不可用，请检查构建网络 / DNS" >&2; exit 1; }
# python3 / make / g++：node-gyp 通用编译工具链（sharp 等纯 JS native addon 仍可能需要）
# 不再需要 liblzma-dev：题包 tar.xz 压缩/解压改用系统 xz 命令（见 runner 阶段 xz-utils）

# 安装依赖（使用淘宝镜像）
# BuildKit 缓存 /root/.npm，下次 build 时复用已下载的 npm 包
COPY package*.json ./
# 使用 npm ci 保证与 package-lock.json 完全一致（可复现构建）
# --ignore-scripts：跳过 postinstall（prisma generate 在下方单独执行）
RUN --mount=type=cache,target=/root/.npm \
    npm config set registry https://registry.npmmirror.com && npm ci --ignore-scripts

# 注：不再需要编译 lzma-native 原生绑定。
# 题包 tar.xz 压缩/解压改用系统 xz 命令（runner 阶段安装 xz-utils），无 native 编译开销。

# 复制Prisma schema并生成客户端
COPY prisma ./prisma/
RUN npx prisma generate

# 独立目录安装 prisma CLI（版本与 package.json 对齐）：
# runner 阶段 npm ci --omit=dev 不含 devDependencies（prisma CLI 在 devDependencies），
# 部署脚本需在运行容器内执行 prisma db push 幂等同步 MongoDB 集合/索引，故单独安装。
# 与应用 node_modules 完全隔离，不参与依赖解析，无版本漂移副作用。
RUN mkdir -p /opt/prisma-cli && echo '{"name":"prisma-cli","private":true}' > /opt/prisma-cli/package.json && \
    PRISMA_VER="$(node -p "require('./package.json').devDependencies.prisma")" && \
    npm config set registry https://registry.npmmirror.com && \
    npm install --prefix /opt/prisma-cli --no-package-lock "prisma@${PRISMA_VER}"

# 复制源代码
COPY . .

# 构建应用
# BuildKit 缓存 .next/cache，下次 build 时复用 Next.js 的构建缓存（如 SWC 转换、TypeScript 类型检查）
RUN --mount=type=cache,target=/app/.next/cache \
    npm run build

# 生产阶段
ARG NODE_IMAGE=node:24-trixie-slim
FROM ${NODE_IMAGE} AS runner

WORKDIR /app

# Debian 软件源：与 builder 阶段相同的多源回退策略
# 注意：apt install 是构建中最慢的步骤（g++ 等大包 ~200MB+），缓存后下次 build 秒级完成
# debian-slim 自带 glibc，选手代码在 glibc 下编译运行，与本地开发环境一致
# glibc 版的 libasan / libubsan 可用（apt install libasan8 libubsan1），但默认仍关闭以节省空间
ARG APT_MIRROR=mirrors.aliyun.com
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    set -eu; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      src=/etc/apt/sources.list.d/debian.sources; \
    else \
      src=/etc/apt/sources.list; \
    fi; \
    cp "$src" /tmp/apt-sources.orig; \
    export DEBIAN_FRONTEND=noninteractive; \
    printf '%s\n' 'Acquire::ForceIPv4 "true";' 'Acquire::Retries "1";' 'Acquire::http::Timeout "10";' 'Acquire::https::Timeout "10";' > /etc/apt/apt.conf.d/99build-net; \
    installed=0; \
    for mirror in "$APT_MIRROR" mirrors.aliyun.com deb.debian.org mirrors.tencentyun.com; do \
      cp /tmp/apt-sources.orig "$src"; \
      sed -i "s|deb.debian.org|$mirror|g; s|security.debian.org|$mirror|g" "$src"; \
      echo "==> apt mirror: $mirror"; \
      if apt-get update \
         && apt-get install -y --no-install-recommends \
              bash coreutils python3 make g++ gcc libasan8 libubsan1 wget curl ca-certificates xz-utils; then \
        installed=1; \
        break; \
      fi; \
      echo "!!! apt 镜像源 $mirror 不可用，尝试下一个"; \
    done; \
    rm -f /tmp/apt-sources.orig; \
    rm -rf /var/lib/apt/lists/*; \
    [ "$installed" -eq 1 ] || { echo "所有 apt 镜像源均不可用，请检查构建网络 / DNS" >&2; exit 1; }
# xz-utils：题包 tar.xz 压缩/解压（spawn('xz') 调用，替代 lzma-native native binding）
# libasan8 / libubsan1：可选 ASan/UBSan 评测用，默认关闭

# 设置环境变量
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# 创建非root用户
RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --gid nodejs --home-dir /app --shell /bin/bash nextjs

# 复制 standalone 产物（Next.js 构建输出 + 追踪到的依赖）
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/package*.json ./

# 显式复制 server.ts 和 lib（standalone 不追踪自定义 server 文件）
# 这一步是必须的：server.ts 用 tsx 启动，不在 Next.js 构建图里，
# 默认 standalone 不会包含它，必须显式 COPY。
COPY --from=builder --chown=nextjs:nodejs /app/server.ts ./
COPY --from=builder --chown=nextjs:nodejs /app/lib ./lib
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./prisma
# tsx 在运行时按 tsconfig.json 解析 @/* 路径别名；tsconfig.server.json 继承它
COPY --from=builder --chown=nextjs:nodejs /app/tsconfig.json ./
COPY --from=builder --chown=nextjs:nodejs /app/tsconfig.server.json ./

# 复制tailwind和postcss配置
COPY --from=builder --chown=nextjs:nodejs /app/tailwind.config.ts ./
COPY --from=builder --chown=nextjs:nodejs /app/postcss.config.mjs ./

# 安装生产依赖
# 注意：standalone 模式只追踪 Next.js 构建图里的依赖，但 server.ts 动态 import 了
# 很多模块（dotenv、socket.io、ioredis、jsonwebtoken、mongodb、bcryptjs、adm-zip、
# katex、nodemailer 等），这些可能没被完全追踪。必须运行 npm install --omit=dev 确保所有
# 生产依赖都装上。tsx 现在在 dependencies 中（之前在 devDependencies），也会被装上。
# BuildKit 缓存 /root/.npm，复用 builder 阶段已下载的 npm 包
# 安装生产依赖：与 lockfile 对齐
# --ignore-scripts：跳过 postinstall（prisma generate）。npm ci 会清空 node_modules，
# 因此生成客户端必须在下方 npm ci 之后从 builder 回拷，不能提前 COPY。
RUN --mount=type=cache,target=/root/.npm \
    npm config set registry https://registry.npmmirror.com && npm ci --omit=dev --ignore-scripts

# .prisma 是 prisma generate 产物，standalone / npm ci 都不会保留，必须在 npm ci 之后回拷
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/@prisma ./node_modules/@prisma

# 复制 builder 阶段独立安装的 prisma CLI 到 runner：
# 部署脚本（bt-deploy.sh）会在每次部署/升级后在运行容器内执行
# `prisma db push --skip-generate` 幂等同步 MongoDB 集合/索引
#（如新增的 ObjectiveQuestion 等集合），已有数据不受影响。
# root 属主 + 默认 755 权限即可，nextjs 用户只需读执行。
COPY --from=builder /opt/prisma-cli /opt/prisma-cli

# 注：不再需要 COPY lzma-native 编译产物。
# 题包 tar.xz 压缩/解压改用系统 xz 命令（xz-utils 已在 runner 阶段安装）。

# 创建必要的目录并设置权限
# 不再将 nextjs 加入 root 组（避免提权）。内存/CPU 硬限依赖 dsoj-watch + ulimit 软限制；
# public/uploads/avatars: 头像持久化目录，docker-compose 会挂载 volume 到此处，
# 预创建并 chown 确保 nextjs 用户有写权限（volume 首次挂载时属主为 root，需要显式赋权）
# data/testdata: 测点磁盘缓存（洛谷式），docker-compose 挂载 app_testdata 卷。
# 若不在镜像内预创建并赋权，卷首次挂载时目录属主为 root，评测进程（nextjs，uid 1001）
# 无法写入，materializeTestCaseToDisk 缓存写失败 → 每次评测回源 Mongo 拉百万行字符串，
# 大测点性能异常（本地可写、容器不可写的直接原因）。
RUN mkdir -p /app/temp /app/logs /app/public/uploads/avatars /app/data/testdata /app/data/backups && \
    chown -R nextjs:nodejs /app/temp /app/logs /app/public/uploads /app/data

# 预编译评测监视器：同步密采样进程树 RssAnon（自适应间隔），避免 /usr/bin/time 总 RSS 虚高与后台轮询竞态
RUN cc -O2 -o /app/lib/judge/dsoj-watch /app/lib/judge/dsoj-watch.c && \
    chown nextjs:nodejs /app/lib/judge/dsoj-watch

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# 启动命令 - 使用 tsx 运行 server.ts（自定义 server，包含 socket.io）
# 必须带 --conditions=react-server：与 package.json 的 start/dev 一致。
# 否则 import 'server-only'（如 lib/prisma.ts）会解析到抛错的 index.js，而非 empty.js。
# tsx 已在 dependencies 中，npm install --omit=dev 会安装，npx 可直接本地解析。
CMD ["npx", "tsx", "--conditions=react-server", "server.ts"]
