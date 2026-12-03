/**
 * lib/storage/cos-url.ts
 * 腾讯云 COS 公共访问地址推导（纯函数，Server / Client 均可安全导入）
 *
 * ⚠️ 禁止从此文件 import server-only / prisma / redis。
 *
 * 环境变量：
 *   COS_PUBLIC_BASE_URL  可选，CDN / 自定义域名（推荐，如 https://cdn.example.com）
 *   COS_BUCKET / COS_REGION  未配置自定义域名时，用默认域名
 *                           https://{bucket}.cos.{region}.myqcloud.com
 */

/** 头像在 COS 中的对象前缀（与本地 public/uploads/avatars 保持一致） */
export const COS_AVATAR_KEY_PREFIX = 'uploads/avatars'

/** 自动备份包在 COS 中的对象前缀 */
export const COS_BACKUP_KEY_PREFIX = 'backups'

function readEnv(name: string): string {
  const value = process.env[name]
  return typeof value === 'string' ? value.trim() : ''
}

/** 服务端运行期覆盖值（后台保存设置后由 lib/settings.ts 注入，优先级高于环境变量） */
let runtimeBaseUrl = ''

/** 由服务端设置模块在读取/保存配置后调用；客户端不调用。 */
export function setRuntimeCosPublicBaseUrl(base: string): void {
  runtimeBaseUrl = (base || '').trim().replace(/\/+$/, '')
}

/** COS 公共访问基础地址（不带末尾斜杠）；未完整配置时返回空字符串 */
export function getCosPublicBaseUrl(): string {
  if (runtimeBaseUrl) return runtimeBaseUrl

  const explicit = readEnv('COS_PUBLIC_BASE_URL') || readEnv('NEXT_PUBLIC_COS_PUBLIC_BASE_URL')
  if (explicit) return explicit.replace(/\/+$/, '')

  const bucket = readEnv('COS_BUCKET')
  const region = readEnv('COS_REGION')
  if (!bucket || !region) return ''
  return `https://${bucket}.cos.${region}.myqcloud.com`
}

/** 腾讯云 COS 默认域名（后台配置 bucket/region 时无需环境变量也能识别） */
const MYQCLOUD_COS_HOST_RE = /^https:\/\/[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com\//i

/** 是否为本项目 COS 公共地址下的 URL */
export function isCosUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false
  if (!/^https?:\/\//i.test(url) || /[\s<>"']/.test(url)) return false

  const base = getCosPublicBaseUrl()
  if (base && (url === base || url.startsWith(`${base}/`))) return true
  // 默认域名兜底：解决「后台刚保存设置、运行时缓存尚未注入」时的短暂竞态
  return MYQCLOUD_COS_HOST_RE.test(url)
}

/** 是否为 COS 中托管的头像 URL（限定在头像前缀下，避免接受桶内任意对象） */
export function isCosAvatarUrl(url: string | null | undefined): boolean {
  if (!isCosUrl(url) || typeof url !== 'string') return false
  const base = getCosPublicBaseUrl()
  if (base && url.startsWith(`${base}/${COS_AVATAR_KEY_PREFIX}/`)) return true
  return new RegExp(
    `^https://[a-z0-9-]+\\.cos\\.[a-z0-9-]+\\.myqcloud\\.com/${COS_AVATAR_KEY_PREFIX}/`,
    'i'
  ).test(url)
}
