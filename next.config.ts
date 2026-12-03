import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  poweredByHeader: false,
  output: 'standalone',

  images: {
    remotePatterns: [
      {
        protocol: 'http',
        hostname: 'localhost',
        port: '',
        pathname: '/**',
      },
    ],
    // 禁用 SVG 加载：SVG 可内嵌 <script>，存在 XSS 风险。
    // 项目头像上传已限定 JPG/PNG/GIF/WebP（见 lib/user/service.ts），无需 SVG。
    dangerouslyAllowSVG: false,
    // 为了更好的兼容性，我们设置 unoptimized 为 true
    // 这将禁用 Next.js 的图片优化，直接使用原文件
    unoptimized: true,
  },

  async headers() {
    // 头像等上传资源可能托管在腾讯云 COS，需把其来源加入 img-src 白名单，
    // 否则浏览器会按 CSP 拦截图片（表现为头像空白）。
    const cosImageOrigin = (() => {
      const explicit = (
        process.env.COS_PUBLIC_BASE_URL ||
        process.env.NEXT_PUBLIC_COS_PUBLIC_BASE_URL ||
        ''
      ).trim()
      if (explicit) {
        try {
          return new URL(explicit).origin
        } catch {
          return ''
        }
      }
      const bucket = (process.env.COS_BUCKET || '').trim()
      const region = (process.env.COS_REGION || '').trim()
      return bucket && region ? `https://${bucket}.cos.${region}.myqcloud.com` : ''
    })()
    // 开发模式：React/Turbopack dev 的调试特性（如 devtools callstack 重建、
    // HMR）依赖 eval()，必须放行 'unsafe-eval'，否则控制台报
    // "eval() is not supported in this environment"。
    // 生产模式 React 不使用 eval()，不放行以保持 CSP 严格。
    const isDev = process.env.NODE_ENV === 'development'
    const scriptSrc = isDev
      ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://cdn.jsdelivr.net"
      : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net"
    const cspDirectives = [
      "default-src 'self'",
      // 'wasm-unsafe-eval'：允许 WASM；'unsafe-inline' 保留给 Next.js 内联引导脚本（删除会破坏 SSR）。
      scriptSrc,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      // img-src 白名单：允许常见 OJ 题库图床（洛谷/Codeforces/AtCoder/Hydro/牛客等）加载题目图片
      // 题面常含跨域图片资源，白名单需覆盖主流图床域名，否则 CSP 会静默拦截图片加载
      "img-src 'self' data: blob: http://localhost:* " +
        'https://*.myqcloud.com ' + // 腾讯云 COS 默认域名（后台可配 bucket/region）
        (cosImageOrigin ? `${cosImageOrigin} ` : '') + // 自定义 CDN / COS 域名（环境变量）
        'https://*.googleusercontent.com ' + // Google 头像
        'https://cdn.luogu.com.cn https://*.cdn.luogu.com.cn ' + // 洛谷图床
        'https://codeforces.com https://*.codeforces.com ' + // Codeforces
        'https://atcoder.jp https://*.atcoder.jp ' + // AtCoder
        'https://*.hydro.org.cn ' + // Hydro OJ
        'https://*.nowcoder.com https://*.nosdn.net ' + // 牛客
        'https://img-blog.csdnimg.cn https://*.csdnimg.cn ' + // CSDN 图床（部分题面引用）
        'https://i.loli.net https://*.i.loli.net ' + // sm.ms 图床
        'https://githubusercontent.com https://raw.githubusercontent.com https://*.githubusercontent.com ' + // GitHub
        'https://pic.leetcode-cn.com https://*.leetcode-cn.com ' + // 力扣
        'https://*.oi-wiki.org ' + // OI-Wiki
        'https://bing.com https://*.bing.com', // 必应图片
      "connect-src 'self' http://localhost:* ws://localhost:* https://fonts.googleapis.com https://fonts.gstatic.com https://cdn.jsdelivr.net",
      "font-src 'self' data: https://fonts.gstatic.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      // 注意：不要添加 "upgrade-insecure-requests" 指令！
      // 该指令会强制浏览器将 HTTP 请求升级为 HTTPS，导致 HTTP 部署环境下
      // 静态资源（CSS/JS）请求变为 https:// 协议而加载失败（ERR_CONNECTION_REFUSED）。
      // 在域名备案完成、切换到 HTTPS 后方可考虑添加此指令。
    ].join('; ')

    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value:
              'camera=(), microphone=(), geolocation=(), interest-cohort=(), payment=(), sync-xhr=()',
          },
          // HSTS：仅显式 FORCE_HSTS=true 时启用，避免 HTTP 部署被浏览器强制升级
          ...(process.env.FORCE_HSTS === 'true'
            ? [
                {
                  key: 'Strict-Transport-Security',
                  value: 'max-age=31536000; includeSubDomains',
                },
              ]
            : []),
          {
            key: 'Content-Security-Policy',
            value: cspDirectives,
          },
        ],
      },
    ]
  },

  typescript: {
    // 构建期类型检查：Docker 构建可由 SKIP_TYPE_CHECK=true 跳过（低配服务器防 OOM，
    // 见 Dockerfile / bt-deploy.sh）。类型检查已由 npm run typecheck 与 CI 完整覆盖，
    // 跳过它不会降低质量门禁；本地与 CI 构建默认仍执行检查。
    ignoreBuildErrors: process.env.SKIP_TYPE_CHECK === 'true',
  },
}

export default nextConfig
