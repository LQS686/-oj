/**
 * lib/storage/cos.ts
 * 腾讯云 COS 对象存储封装（仅服务端）
 *
 * 环境变量：
 *   COS_SECRET_ID / COS_SECRET_KEY  子账号密钥（建议仅授予该桶的数据读写权限）
 *   COS_BUCKET                     存储桶名称（含 APPID，如 oj-1250000000）
 *   COS_REGION                     存储桶地域（如 ap-guangzhou）
 *   COS_PUBLIC_BASE_URL            可选：CDN / 自定义域名
 *
 * 未配置时 isCosConfigured() 返回 false，调用方回退到本地磁盘存储。
 */
import { logger } from '@/lib/logger'
import { ApiError } from '@/lib/api/errors'
import { getCosPublicBaseUrl } from './cos-url'

export interface CosConfig {
  secretId: string
  secretKey: string
  bucket: string
  region: string
}

/** 只声明本项目用到的 SDK 方法，避免直接依赖 SDK 的类型定义 */
interface CosClientLike {
  putObject(
    params: {
      Bucket: string
      Region: string
      Key: string
      Body: Buffer
      ContentType?: string
    },
    callback: (err: Error | null) => void
  ): void
  /** 大文件分片上传（SDK 内部并发 + 断点续传） */
  sliceUploadFile(
    params: {
      Bucket: string
      Region: string
      Key: string
      FilePath: string
      ContentType?: string
      ACL?: string
    },
    callback: (err: Error | null) => void
  ): void
  deleteObject(
    params: { Bucket: string; Region: string; Key: string },
    callback: (err: Error | null) => void
  ): void
  getBucket(
    params: {
      Bucket: string
      Region: string
      Prefix?: string
      MaxKeys?: number
      Marker?: string
    },
    callback: (
      err: Error | null,
      data?: {
        Contents?: Array<{ Key?: string; Size?: string | number; LastModified?: string }>
        IsTruncated?: boolean | string
        NextMarker?: string
      }
    ) => void
  ): void
  getObjectUrl(
    params: {
      Bucket: string
      Region: string
      Key: string
      Sign?: boolean
      Expires?: number
    },
    callback: (err: Error | null, data?: { Url?: string }) => void
  ): void
}

export interface CosObjectInfo {
  key: string
  sizeBytes: number
  /** ISO8601 */
  lastModified: string
}

function readEnv(name: string): string {
  const value = process.env[name]
  return typeof value === 'string' ? value.trim() : ''
}

/** 读取 COS 配置；任一项缺失时返回 null（视为未启用对象存储） */
export function getCosConfig(): CosConfig | null {
  const secretId = readEnv('COS_SECRET_ID')
  const secretKey = readEnv('COS_SECRET_KEY')
  const bucket = readEnv('COS_BUCKET')
  const region = readEnv('COS_REGION')
  if (!secretId || !secretKey || !bucket || !region) return null
  return { secretId, secretKey, bucket, region }
}

export function isCosConfigured(): boolean {
  return getCosConfig() !== null
}

let clientPromise: Promise<CosClientLike> | null = null

async function getCosClient(config: CosConfig): Promise<CosClientLike> {
  if (!clientPromise) {
    clientPromise = import('cos-nodejs-sdk-v5').then((mod) => {
      const CosCtor = (
        mod as unknown as { default?: new (opts: { SecretId: string; SecretKey: string }) => unknown }
      ).default
      if (typeof CosCtor !== 'function') {
        throw new Error('cos-nodejs-sdk-v5 加载失败')
      }
      return new CosCtor({
        SecretId: config.secretId,
        SecretKey: config.secretKey,
      }) as CosClientLike
    })
    // 加载失败时允许下次重试，避免一次瞬时错误导致进程内永久不可用
    clientPromise.catch(() => {
      clientPromise = null
    })
  }
  return clientPromise
}

/**
 * 生成 COS 对象的公共访问 URL。
 * 调用前需确保已配置（isCosConfigured）。
 */
export function buildCosObjectUrl(key: string): string {
  const base = getCosPublicBaseUrl()
  if (!base) {
    throw new ApiError('COS_NOT_CONFIGURED', '对象存储未配置', 500)
  }
  return `${base}/${key.replace(/^\/+/, '')}`
}

/** 从 COS 公共 URL 反解对象 key；非本项目 COS 地址返回 null */
export function parseCosObjectKey(url: string): string | null {
  const base = getCosPublicBaseUrl()
  if (!base || typeof url !== 'string' || !url.startsWith(`${base}/`)) return null
  const key = url.slice(base.length + 1).split('?')[0]
  if (!key || key.includes('\0')) return null
  return key
}

/**
 * 上传 Buffer 到 COS，返回公共访问 URL。
 * 上传失败抛 ApiError（调用方不应静默回退本地：DB 中的 URL 必须与真实存储一致）。
 */
export async function uploadToCos(
  key: string,
  body: Buffer,
  contentType: string
): Promise<string> {
  const config = getCosConfig()
  if (!config) {
    throw new ApiError('COS_NOT_CONFIGURED', '对象存储未配置', 500)
  }

  try {
    const client = await getCosClient(config)
    await new Promise<void>((resolve, reject) => {
      client.putObject(
        {
          Bucket: config.bucket,
          Region: config.region,
          Key: key,
          Body: body,
          ContentType: contentType,
        },
        (err) => (err ? reject(err) : resolve())
      )
    })
    return buildCosObjectUrl(key)
  } catch (error) {
    logger.error('[cos] 上传对象失败', {
      key,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ApiError('COS_UPLOAD_FAILED', '对象存储上传失败，请稍后重试', 500)
  }
}

/**
 * 上传大文件（备份包）到 COS，使用分片上传避免整包读入内存。
 * 备份包含数据库快照与系统密钥，强制对象为私有读写，不受存储桶公有读策略影响。
 */
export async function uploadFileToCos(
  key: string,
  filePath: string,
  contentType: string
): Promise<string> {
  const config = getCosConfig()
  if (!config) {
    throw new ApiError('COS_NOT_CONFIGURED', '对象存储未配置', 500)
  }

  try {
    const client = await getCosClient(config)
    await new Promise<void>((resolve, reject) => {
      client.sliceUploadFile(
        {
          Bucket: config.bucket,
          Region: config.region,
          Key: key,
          FilePath: filePath,
          ContentType: contentType,
          ACL: 'private',
        },
        (err) => (err ? reject(err) : resolve())
      )
    })
    return buildCosObjectUrl(key)
  } catch (error) {
    logger.error('[cos] 上传文件失败', {
      key,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ApiError('COS_UPLOAD_FAILED', '对象存储上传失败，请稍后重试', 500)
  }
}

/** 批量删除 COS 对象；失败仅记录日志（与本地文件删除的容错策略一致） */
export async function deleteCosObjects(keys: string[]): Promise<void> {
  const config = getCosConfig()
  if (!config || keys.length === 0) return

  let client: CosClientLike
  try {
    client = await getCosClient(config)
  } catch (error) {
    logger.error('[cos] 客户端初始化失败，跳过删除', {
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }

  await Promise.all(
    keys.map(
      (key) =>
        new Promise<void>((resolve) => {
          client.deleteObject(
            { Bucket: config.bucket, Region: config.region, Key: key },
            (err) => {
              if (err) {
                logger.warn('[cos] 删除对象失败', { key, error: err.message })
              }
              resolve()
            }
          )
        })
    )
  )
}

/** 列出指定前缀下的对象（按修改时间倒序），未配置 COS 时返回空数组 */
export async function listCosObjects(prefix: string, maxKeys = 1000): Promise<CosObjectInfo[]> {
  const config = getCosConfig()
  if (!config) return []

  try {
    const client = await getCosClient(config)
    const collected: CosObjectInfo[] = []
    let marker: string | undefined

    // COS 单次最多返回 1000 条，按 NextMarker 翻页直到取够或没有更多
    while (collected.length < maxKeys) {
      const limit = Math.min(1000, maxKeys - collected.length)
      const data = await new Promise<{
        Contents?: Array<{ Key?: string; Size?: string | number; LastModified?: string }>
        IsTruncated?: boolean | string
        NextMarker?: string
      }>((resolve, reject) => {
        client.getBucket(
          {
            Bucket: config.bucket,
            Region: config.region,
            Prefix: prefix,
            MaxKeys: limit,
            Marker: marker,
          },
          (err, res) => (err ? reject(err) : resolve(res ?? {}))
        )
      })

      for (const item of data.Contents ?? []) {
        if (typeof item.Key !== 'string') continue
        collected.push({
          key: item.Key,
          sizeBytes: Number(item.Size) || 0,
          lastModified: item.LastModified || '',
        })
      }

      const truncated = data.IsTruncated === true || data.IsTruncated === 'true'
      if (!truncated || !data.NextMarker) break
      marker = data.NextMarker
    }

    return collected.sort((a, b) => (a.lastModified < b.lastModified ? 1 : -1))
  } catch (error) {
    logger.error('[cos] 列出对象失败', {
      prefix,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ApiError('COS_LIST_FAILED', '读取云端备份列表失败', 500)
  }
}

/**
 * 清理前缀下超过保留天数的对象，返回删除数量。
 * 与本地备份保留策略一致；失败仅记录日志，不阻断备份流程。
 */
export async function cleanupExpiredCosObjects(prefix: string, keepDays: number): Promise<number> {
  if (!getCosConfig() || keepDays <= 0) return 0

  const cutoff = Date.now() - keepDays * 24 * 3600 * 1000
  try {
    const objects = await listCosObjects(prefix, 10000)
    const expired = objects.filter((obj) => {
      const time = Date.parse(obj.lastModified)
      return Number.isFinite(time) && time < cutoff
    })
    if (expired.length === 0) return 0

    await deleteCosObjects(expired.map((obj) => obj.key))
    logger.info('[cos] 已清理过期备份', {
      prefix,
      count: expired.length,
      keepDays,
    })
    return expired.length
  } catch (error) {
    logger.warn('[cos] 清理过期备份失败（忽略）', {
      prefix,
      error: error instanceof Error ? error.message : String(error),
    })
    return 0
  }
}

/** 生成对象的临时签名下载地址（默认 1 小时有效），用于私有备份包下载 */
export async function getCosSignedUrl(key: string, expiresSeconds = 3600): Promise<string> {
  const config = getCosConfig()
  if (!config) {
    throw new ApiError('COS_NOT_CONFIGURED', '对象存储未配置', 500)
  }

  try {
    const client = await getCosClient(config)
    const data = await new Promise<{ Url?: string }>((resolve, reject) => {
      client.getObjectUrl(
        {
          Bucket: config.bucket,
          Region: config.region,
          Key: key,
          Sign: true,
          Expires: expiresSeconds,
        },
        (err, res) => (err ? reject(err) : resolve(res ?? {}))
      )
    })
    if (!data.Url) throw new Error('签名地址为空')
    return data.Url
  } catch (error) {
    logger.error('[cos] 生成下载链接失败', {
      key,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ApiError('COS_SIGN_FAILED', '生成下载链接失败，请稍后重试', 500)
  }
}
