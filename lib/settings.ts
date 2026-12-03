import { logger } from '@/lib/logger'
import { encrypt, decrypt, maskApiKey, isEncryptedSecret } from '@/lib/crypto'
import {
  defaultSettings,
  mergeJudgeSettings,
  type SystemSettings,
  type JudgeSettings,
} from '@/lib/settings-defaults'
import { errorLike } from '@/lib/api/errors'
import { setRuntimeCosPublicBaseUrl } from '@/lib/storage/cos-url'

const SETTINGS_KEY = 'system_settings'

let memorySettings: Record<string, unknown> | null = null

function envStr(name: string): string {
  const v = process.env[name]
  return typeof v === 'string' ? v.trim() : ''
}

function envBool(name: string, fallback: boolean): boolean {
  const v = envStr(name).toLowerCase()
  if (!v) return fallback
  return ['1', 'true', 'yes', 'on'].includes(v)
}

function envInt(name: string, min: number, max: number, fallback: number): number {
  const n = parseInt(envStr(name), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export type { SystemSettings, JudgeSettings }
export { defaultSettings, mergeJudgeSettings }
export { defaultJudgeSettings, normalizeFailFast } from '@/lib/settings-defaults'

function normalizeMerged(raw: Record<string, unknown>): SystemSettings {
  const judgeRaw =
    raw.judge && typeof raw.judge === 'object' ? (raw.judge as Partial<JudgeSettings>) : undefined
  const merged = {
    ...defaultSettings,
    ...raw,
    judge: mergeJudgeSettings(judgeRaw ?? defaultSettings.judge),
  } as SystemSettings
  merged.siteName = (merged.siteName && merged.siteName.trim()) || defaultSettings.siteName
  merged.siteDescription =
    (merged.siteDescription && merged.siteDescription.trim()) || defaultSettings.siteDescription
  // 布尔开关统一按严格 true 读取，避免历史脏数据中的字符串 "false" 被当成开启
  merged.allowAvatarUpload = merged.allowAvatarUpload === true

  // —— 存储与备份：DB 尚未保存过该字段时回退到环境变量（兼容旧部署） ——
  const hasRaw = (key: string) => Object.prototype.hasOwnProperty.call(raw, key)
  if (!hasRaw('cosSecretId')) merged.cosSecretId = envStr('COS_SECRET_ID')
  if (!hasRaw('cosSecretKey')) merged.cosSecretKey = envStr('COS_SECRET_KEY')
  if (!hasRaw('cosBucket')) merged.cosBucket = envStr('COS_BUCKET')
  if (!hasRaw('cosRegion')) merged.cosRegion = envStr('COS_REGION')
  if (!hasRaw('cosPublicBaseUrl')) merged.cosPublicBaseUrl = envStr('COS_PUBLIC_BASE_URL')
  if (!hasRaw('backupAutoEnabled')) merged.backupAutoEnabled = envBool('BACKUP_AUTO_ENABLED', false)
  if (!hasRaw('backupAutoHour')) merged.backupAutoHour = envInt('BACKUP_AUTO_HOUR', 0, 23, 3)
  if (!hasRaw('backupAutoMinute')) merged.backupAutoMinute = envInt('BACKUP_AUTO_MINUTE', 0, 59, 0)
  if (!hasRaw('backupAutoPassphrase')) {
    merged.backupAutoPassphrase = envStr('BACKUP_AUTO_PASSPHRASE')
  }
  if (!hasRaw('backupKeepDays')) merged.backupKeepDays = envInt('BACKUP_KEEP_DAYS', 1, 365, 7)
  if (!hasRaw('backupKeepCount')) merged.backupKeepCount = envInt('BACKUP_KEEP_COUNT', 1, 100, 7)
  if (!hasRaw('backupMaxSizeMb')) {
    merged.backupMaxSizeMb = envInt('BACKUP_MAX_SIZE_MB', 1, 51200, 4096)
  }

  // 类型与范围归一化
  merged.cosSecretId = String(merged.cosSecretId || '').trim()
  merged.cosSecretKey = String(merged.cosSecretKey || '').trim()
  merged.cosBucket = String(merged.cosBucket || '').trim()
  merged.cosRegion = String(merged.cosRegion || '').trim()
  merged.cosPublicBaseUrl = String(merged.cosPublicBaseUrl || '')
    .trim()
    .replace(/\/+$/, '')
  if (merged.cosPublicBaseUrl && !/^https?:\/\//i.test(merged.cosPublicBaseUrl)) {
    merged.cosPublicBaseUrl = ''
  }
  merged.backupAutoEnabled = merged.backupAutoEnabled === true
  merged.backupAutoHour = clampInt(merged.backupAutoHour, 0, 23, 3)
  merged.backupAutoMinute = clampInt(merged.backupAutoMinute, 0, 59, 0)
  merged.backupKeepDays = clampInt(merged.backupKeepDays, 1, 365, 7)
  merged.backupKeepCount = clampInt(merged.backupKeepCount, 1, 100, 7)
  merged.backupMaxSizeMb = clampInt(merged.backupMaxSizeMb, 1, 51200, 4096)

  // 注入 COS 公共访问地址，供头像 URL 生成与白名单校验使用
  const cosBase =
    merged.cosPublicBaseUrl ||
    (merged.cosBucket && merged.cosRegion
      ? `https://${merged.cosBucket}.cos.${merged.cosRegion}.myqcloud.com`
      : '')
  setRuntimeCosPublicBaseUrl(cosBase)

  // 历史脏数据可能含 java/javascript；与评测支持语言对齐
  if (!['cpp', 'c', 'python'].includes(merged.defaultLanguage)) {
    merged.defaultLanguage = defaultSettings.defaultLanguage
  }
  return merged
}

/**
 * 读取原始设置（smtpPassword 保持加密态），供内部发信服务使用。
 *
 * 兜底：若数据库中 siteName/siteDescription 为空字符串（历史脏数据或绕过校验写入），
 * 回退到默认值，确保对外永不返回空品牌信息。
 */
/**
 * 读取原始设置。DB 失败且无内存缓存时抛错，避免调用方误用 defaultSettings 开注册。
 */
async function getRawSystemSettings(): Promise<SystemSettings> {
  try {
    // 延迟加载 prisma：settings 会被 server.ts / 备份配置等模块在 dotenv 加载前静态引用，
    // 顶层 import prisma 会过早在缺少 DATABASE_URL 时构造客户端。
    const { prisma } = await import('@/lib/prisma')
    const setting = await prisma.systemConfig.findUnique({
      where: { key: SETTINGS_KEY },
    })
    if (setting && setting.value && typeof setting.value === 'object') {
      const merged = normalizeMerged(setting.value as Record<string, unknown>)
      memorySettings = merged as unknown as Record<string, unknown>
      return merged
    }
    // 无配置行：合法空库，返回默认值（允许首次部署）。
    // 传空对象走 normalizeMerged，使存储/备份等字段可从环境变量回退。
    const defaults = normalizeMerged({})
    memorySettings = defaults as unknown as Record<string, unknown>
    return defaults
  } catch (error) {
    logger.error('获取系统设置失败', error)
    if (memorySettings) {
      return normalizeMerged(memorySettings)
    }
    throw error
  }
}

/**
 * 启动预热：失败时写入 fail-closed 内存快照（关闭注册），避免评测同步读崩溃。
 */
export async function warmSystemSettingsCache(): Promise<SystemSettings> {
  try {
    return await getRawSystemSettings()
  } catch {
    const closed = { ...normalizeMerged({}), allowRegistration: false }
    memorySettings = closed as unknown as Record<string, unknown>
    return closed
  }
}

/**
 * 读取系统设置（对外/前端用）：smtpPassword 返回掩码，避免泄露授权码。
 */
function maskSecrets(settings: SystemSettings): SystemSettings {
  return {
    ...settings,
    smtpPassword: settings.smtpPassword ? maskApiKey(settings.smtpPassword) : '',
    cosSecretKey: settings.cosSecretKey ? maskApiKey(settings.cosSecretKey) : '',
    backupAutoPassphrase: settings.backupAutoPassphrase
      ? maskApiKey(settings.backupAutoPassphrase)
      : '',
  }
}

export async function getSystemSettings(): Promise<SystemSettings> {
  const raw = await getRawSystemSettings()
  return maskSecrets(raw)
}

function getRawSettingsSync(): SystemSettings {
  if (memorySettings) return normalizeMerged(memorySettings)
  return normalizeMerged({})
}

export function getSystemSettingsSync(): SystemSettings {
  return maskSecrets(getRawSettingsSync())
}

/** 解密 DB 中的密文；环境变量等明文原样返回 */
function decryptIfNeeded(value: string, label: string): string {
  if (!value) return ''
  if (!isEncryptedSecret(value)) return value
  try {
    return decrypt(value)
  } catch (e) {
    logger.error(`[settings] ${label} 解密失败，相关功能将不可用`, e)
    return ''
  }
}

export interface CosRuntimeConfig {
  secretId: string
  secretKey: string
  bucket: string
  region: string
}

/** COS 运行期配置（密钥已解密）；未配置完整时返回 null */
export function getCosRuntimeConfigSync(): CosRuntimeConfig | null {
  const s = getRawSettingsSync()
  const secretId = s.cosSecretId.trim()
  const secretKey = decryptIfNeeded(s.cosSecretKey, 'COS SecretKey').trim()
  const bucket = s.cosBucket.trim()
  const region = s.cosRegion.trim()
  if (!secretId || !secretKey || !bucket || !region) return null
  return { secretId, secretKey, bucket, region }
}

export interface BackupRuntimeConfig {
  autoEnabled: boolean
  autoHour: number
  autoMinute: number
  /** 已解密；未配置时 null */
  passphrase: string | null
  keepDays: number
  keepCount: number
  maxSizeMb: number
}

/** 备份运行期配置（保留策略 + 自动备份 + 已解密的恢复口令） */
export function getBackupRuntimeConfigSync(): BackupRuntimeConfig {
  const s = getRawSettingsSync()
  return {
    autoEnabled: s.backupAutoEnabled === true,
    autoHour: s.backupAutoHour,
    autoMinute: s.backupAutoMinute,
    passphrase: decryptIfNeeded(s.backupAutoPassphrase, '备份恢复口令').trim() || null,
    keepDays: s.backupKeepDays,
    keepCount: s.backupKeepCount,
    maxSizeMb: s.backupMaxSizeMb,
  }
}

/** 头像上传开关（读取内存缓存，避免每个分片请求都查库） */
export function isAvatarUploadEnabled(): boolean {
  return getSystemSettingsSync().allowAvatarUpload === true
}

/** 对前端公开的设置子集（品牌信息 / 注册开关 / 是否待引导） */
export interface PublicSettings {
  siteName: string
  siteDescription: string
  allowRegistration: boolean
  /** 是否允许用户上传自定义头像（关闭时仅使用内置头像库） */
  allowAvatarUpload: boolean
  /** 空库（尚无任何用户）时为 true，前端据此展示「创建管理员」入口 */
  needsBootstrap: boolean
  defaultLanguage: string
}

/**
 * 读取公开设置。
 *
 * Root Layout（SSR 注入，避免每页加载后再发一次 /api/settings/public）与
 * /api/settings/public 共用本实现，保证两处口径一致。
 *
 * 异常时 fail-closed：关闭「常规开放注册」，避免配置读取失败时误开注册；
 * needsBootstrap 保持 true，避免空库被误判为已初始化而看不到引导入口。
 */
export async function getPublicSettings(): Promise<PublicSettings> {
  try {
    const settings = await getSystemSettings()
    // 默认按「待引导」处理：只有明确查到用户才关闭引导
    let needsBootstrap = true
    try {
      // 只判断「是否存在用户」：findFirst + projection 与用户总量无关，
      // 比 count() 更适合放在每个页面都要走的热路径上。
      const { prisma } = await import('@/lib/prisma')
      needsBootstrap = (await prisma.user.findFirst({ select: { id: true } })) === null
    } catch (probeError) {
      logger.warn(
        '[settings/public] 用户存在性检查失败，needsBootstrap=true（避免空库被误判为已初始化）',
        probeError
      )
      needsBootstrap = true
    }
    return {
      siteName: settings.siteName,
      siteDescription: settings.siteDescription,
      allowRegistration: settings.allowRegistration,
      allowAvatarUpload: settings.allowAvatarUpload === true,
      needsBootstrap,
      defaultLanguage: settings.defaultLanguage,
    }
  } catch (error) {
    logger.error('[settings/public] 读取失败，fail-closed（保留 needsBootstrap 引导）', error)
    return {
      siteName: '大山 OJ',
      siteDescription: '代码如山·算法为径·陪你从入门到顶峰',
      allowRegistration: false,
      allowAvatarUpload: false,
      // 读库失败时不能断言「已有用户」，否则首次部署永远看不到注册入口
      needsBootstrap: true,
      defaultLanguage: 'cpp',
    }
  }
}

/**
 * 保存系统设置。
 *
 * smtpPassword 特殊处理：
 *   - 若传入值为空或含掩码占位 `****`，说明前端未修改授权码，保留原加密值；
 *   - 否则视为新授权码，加密后入库。
 */
export async function saveSystemSettings(settings: Partial<SystemSettings>): Promise<boolean> {
  try {
    const currentRaw = await getRawSystemSettings()
    const incoming: Record<string, unknown> = { ...settings }

    // trim 字符串字段，防止粘贴带入的空格/不可见字符
    for (const k of [
      'smtpHost',
      'smtpUser',
      'smtpFrom',
      'cosSecretId',
      'cosBucket',
      'cosRegion',
      'cosPublicBaseUrl',
    ]) {
      if (k in incoming && typeof incoming[k] === 'string') {
        incoming[k] = (incoming[k] as string).trim()
      }
    }

    // 仅当 smtpHost 相对已存值发生变化时做 DNS/SSRF 校验，
    // 避免「只改允许注册」等无关开关时因 DNS 抖动导致整次保存失败。
    if ('smtpHost' in incoming && typeof incoming.smtpHost === 'string' && incoming.smtpHost) {
      const host = (incoming.smtpHost as string).trim()
      const prevHost = (currentRaw.smtpHost || '').trim()
      if (host !== prevHost) {
        // 禁止 IP / localhost；仅允许 FQDN，降低 SSRF/内网 SMTP 滥用面
        if (
          !/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/.test(
            host
          ) ||
          host.toLowerCase() === 'localhost' ||
          host.endsWith('.local') ||
          host.endsWith('.internal')
        ) {
          throw new Error('SMTP Host 必须是合法公网域名（禁止 IP / localhost）')
        }
        const dns = await import('dns')
        const { ssrf } = await import('@/lib/security/safe-fetch')
        let addresses: { address: string; family: number }[]
        try {
          addresses = await dns.promises.lookup(host, { all: true })
        } catch {
          throw new Error('SMTP Host DNS 解析失败')
        }
        if (!addresses.length || addresses.some((a) => ssrf.isPrivateIp(a.address))) {
          throw new Error('SMTP Host 解析结果包含内网地址，已拒绝')
        }
      }
      incoming.smtpHost = host
    }

    // 网站名称/描述：trim 后若为空，回退到默认值，避免前端显示空白
    if ('siteName' in incoming && typeof incoming.siteName === 'string') {
      const trimmed = (incoming.siteName as string).trim()
      incoming.siteName = trimmed || defaultSettings.siteName
    }
    if ('siteDescription' in incoming && typeof incoming.siteDescription === 'string') {
      const trimmed = (incoming.siteDescription as string).trim()
      incoming.siteDescription = trimmed || defaultSettings.siteDescription
    }

    if ('smtpPassword' in incoming) {
      const pwd = (incoming.smtpPassword as string) || ''
      if (!pwd || pwd.includes('****')) {
        incoming.smtpPassword = currentRaw.smtpPassword
      } else {
        incoming.smtpPassword = encrypt(pwd)
      }
    }

    // COS SecretKey / 备份恢复口令：与 SMTP 授权码一致，
    // 空值或掩码占位表示未修改；否则加密后入库（环境变量来源的明文也转为密文）。
    for (const k of ['cosSecretKey', 'backupAutoPassphrase'] as const) {
      if (!(k in incoming)) continue
      const val = typeof incoming[k] === 'string' ? (incoming[k] as string) : ''
      if (!val || val.includes('****')) {
        const current = currentRaw[k]
        incoming[k] = current && !isEncryptedSecret(current) ? encrypt(current) : current
      } else {
        incoming[k] = encrypt(val)
      }
    }

    // 自定义域名只接受 http(s)，末尾斜杠统一去掉
    if (typeof incoming.cosPublicBaseUrl === 'string') {
      const base = incoming.cosPublicBaseUrl.replace(/\/+$/, '')
      incoming.cosPublicBaseUrl = /^https?:\/\//i.test(base) ? base : ''
    }

    // 深度合并 + 校验评测配置
    if ('judge' in incoming && incoming.judge && typeof incoming.judge === 'object') {
      incoming.judge = mergeJudgeSettings({
        ...currentRaw.judge,
        ...(incoming.judge as Partial<JudgeSettings>),
      })
    }

    const newSettings = normalizeMerged({
      ...(currentRaw as unknown as Record<string, unknown>),
      ...incoming,
    })

    const { prisma } = await import('@/lib/prisma')
    await prisma.systemConfig.upsert({
      where: { key: SETTINGS_KEY },
      update: { value: newSettings as unknown as object },
      create: { key: SETTINGS_KEY, value: newSettings as unknown as object },
    })

    memorySettings = newSettings as unknown as Record<string, unknown>

    // 热更新评测运行时（动态 import 避免 settings ↔ judge 循环依赖）
    try {
      const { applyJudgeRuntimeConfig } = await import('@/lib/judge/config')
      applyJudgeRuntimeConfig()
    } catch (e) {
      logger.warn('评测配置热更新失败（不影响设置保存）', {
        error: e instanceof Error ? e.message : String(e),
      })
    }

    // 热更新自动备份调度（启用/关闭/改时间后立即生效）
    try {
      const { applyAutoBackupRuntimeConfig } = await import('@/lib/backup/scheduler')
      applyAutoBackupRuntimeConfig()
    } catch (e) {
      logger.warn('自动备份配置热更新失败（不影响设置保存）', {
        error: e instanceof Error ? e.message : String(e),
      })
    }

    return true
  } catch (error) {
    logger.error('保存系统设置失败', error)
    // 向上抛出可读错误，避免管理端只看到笼统「保存设置失败」
    if (error instanceof Error) throw error
    throw new Error(String(error))
  }
}

/**
 * 解密 SMTP 授权码。仅接受 AES-GCM 密文，拒绝明文。
 */
function tryDecryptPassword(stored: string): string {
  if (!stored) return ''
  if (!isEncryptedSecret(stored)) {
    throw new Error('SMTP 授权码必须为加密存储，请重新保存邮件设置')
  }
  try {
    return decrypt(stored)
  } catch (err: unknown) {
    const e = errorLike(err)
    logger.error('[settings] SMTP 授权码解密失败', { reason: e.message })
    throw new Error('SMTP 授权码解密失败，请重新保存邮件设置')
  }
}

/**
 * 供邮件服务使用：返回解密后的 SMTP 配置。未配置关键字段时返回 null。
 */
export async function getSmtpConfig(): Promise<{
  host: string
  port: number
  secure: boolean
  user: string
  pass: string
  from: string
} | null> {
  const raw = await getRawSystemSettings()
  const host = (raw.smtpHost || '').trim()
  const user = (raw.smtpUser || '').trim()
  const from = (raw.smtpFrom || '').trim()
  if (!host || !user || !raw.smtpPassword) return null
  let pass: string
  try {
    pass = tryDecryptPassword(raw.smtpPassword)
  } catch {
    // 密文损坏时 fail-closed：视为未配置，禁止用错误凭据发信
    return null
  }
  return {
    host,
    port: raw.smtpPort,
    secure: raw.smtpSecure,
    user,
    pass,
    from: from || user,
  }
}

export function setMemorySettings(settings: Record<string, unknown>) {
  memorySettings = settings
}
