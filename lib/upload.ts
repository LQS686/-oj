import sharp from 'sharp'
import { join, basename, extname } from 'path'
import { once } from 'events'
import { writeFile, readFile, unlink, mkdir, readdir, stat } from 'fs/promises'
import { existsSync, createWriteStream } from 'fs'
import { logger } from '@/lib/logger'
import { ApiError } from '@/lib/api/errors'
import { isCosConfigured, uploadToCos, deleteCosObjects, parseCosObjectKey } from '@/lib/storage/cos'
import { COS_AVATAR_KEY_PREFIX } from '@/lib/storage/cos-url'

const UPLOAD_DIR = join(process.cwd(), 'public', 'uploads', 'avatars')
const TEMP_DIR = join(process.cwd(), 'temp', 'uploads')

export const ensureUploadDirs = async () => {
  if (!existsSync(UPLOAD_DIR)) await mkdir(UPLOAD_DIR, { recursive: true })
  if (!existsSync(TEMP_DIR)) await mkdir(TEMP_DIR, { recursive: true })
}

// 严格校验 uploadId 为标准 UUID 格式，防止通过 uploadId 构造路径穿越
const UPLOAD_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isValidUploadId(id: string): boolean {
  return typeof id === 'string' && UPLOAD_ID_REGEX.test(id)
}

function assertValidUploadId(uploadId: string): void {
  if (!isValidUploadId(uploadId)) {
    throw new ApiError('INVALID_UPLOAD_ID', '无效的上传ID', 400)
  }
}

export interface ProcessAvatarResult {
  filename: string
  path: string
  url: string
  size: number
}

/**
 * 通过 magic number（文件头魔数）检测图片实际 MIME 类型。
 * 不信任 Content-Type / 扩展名，防止上传伪装的恶意文件。
 */
export function detectImageMime(buffer: Buffer): string | null {
  if (buffer.length < 4) return null
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  )
    return 'image/png'
  // GIF: 47 49 46 38 (GIF8)
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38)
    return 'image/gif'
  // WebP: 52 49 46 46 ?? ?? ?? ?? 57 45 42 50 (RIFF....WEBP)
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  )
    return 'image/webp'
  return null
}

const AVATAR_MAX_BYTES = 5 * 1024 * 1024
/** 防止解压像素炸弹：约 4096×4096 */
const AVATAR_MAX_INPUT_PIXELS = 4096 * 4096

export async function processAvatar(
  buffer: Buffer,
  userId: string,
  _originalName: string
): Promise<ProcessAvatarResult> {
  await ensureUploadDirs()

  if (buffer.length > AVATAR_MAX_BYTES) {
    throw new ApiError('FILE_TOO_LARGE', '头像文件不能超过 5MB', 400)
  }

  // MIME 校验：通过 magic number（文件头魔数）检测实际类型，防止伪装扩展名上传恶意文件
  const detectedMime = detectImageMime(buffer)
  if (!detectedMime) {
    throw new ApiError('INVALID_FILE_TYPE', '仅支持 JPEG/PNG/GIF/WebP 图片', 400)
  }

  const timestamp = Date.now()
  const filename = `${userId}_${timestamp}.webp`
  const thumbFilename = `${userId}_${timestamp}_thumb.webp`
  const filepath = join(UPLOAD_DIR, filename)

  const sharpOpts = {
    limitInputPixels: AVATAR_MAX_INPUT_PIXELS,
    sequentialRead: true,
    animated: false,
  }

  // 主图 400x400 + 缩略图 100x100，先转成 Buffer：本地落盘与 COS 上传共用同一份处理结果
  let mainBuffer: Buffer
  let thumbBuffer: Buffer
  try {
    mainBuffer = await sharp(buffer, sharpOpts)
      .rotate()
      .resize(400, 400, {
        fit: 'cover',
        position: 'center',
      })
      .webp({ quality: 80 })
      .toBuffer()
    thumbBuffer = await sharp(buffer, sharpOpts)
      .rotate()
      .resize(100, 100, { fit: 'cover' })
      .webp({ quality: 70 })
      .toBuffer()
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    throw new ApiError(
      'INVALID_IMAGE',
      message.includes('pixel') ? '图片分辨率过大' : '图片处理失败',
      400
    )
  }

  // 已配置 COS：上传主图 + 缩略图，URL 指向对象存储
  if (isCosConfigured()) {
    const key = `${COS_AVATAR_KEY_PREFIX}/${filename}`
    const thumbKey = `${COS_AVATAR_KEY_PREFIX}/${thumbFilename}`
    const url = await uploadToCos(key, mainBuffer, 'image/webp')
    try {
      await uploadToCos(thumbKey, thumbBuffer, 'image/webp')
    } catch (err) {
      // 缩略图失败时清理已上传的主图，避免桶内残留孤儿对象
      await deleteCosObjects([key])
      throw err
    }
    return {
      filename,
      path: key,
      url,
      size: mainBuffer.length,
    }
  }

  // 未配置 COS：回退本地磁盘（public/uploads/avatars）
  await writeFile(filepath, mainBuffer)
  await writeFile(join(UPLOAD_DIR, thumbFilename), thumbBuffer)

  return {
    filename,
    path: filepath,
    url: `/uploads/avatars/${filename}`,
    size: mainBuffer.length,
  }
}

export async function saveChunk(uploadId: string, chunkIndex: number, buffer: Buffer) {
  assertValidUploadId(uploadId)
  await ensureUploadDirs()
  const safeId = basename(uploadId)
  const chunkPath = join(TEMP_DIR, `${safeId}_${chunkIndex}`)
  await writeFile(chunkPath, buffer)
}

export async function mergeChunks(
  uploadId: string,
  totalChunks: number,
  userId: string,
  originalName: string,
  expectedFileSize?: number
): Promise<ProcessAvatarResult> {
  assertValidUploadId(uploadId)
  const safeId = basename(uploadId)
  const mergedFilePath = join(TEMP_DIR, `${safeId}_merged`)
  const writeStream = createWriteStream(mergedFilePath)

  // 必须立即挂 'error' 监听：创建/写入期间（磁盘满、权限不足）emit 的 'error'
  // 若无人监听会触发未捕获异常并可能导致进程退出；同时保证已有 rejection 被消费。
  const writeFinished = new Promise<void>((resolve, reject) => {
    writeStream.once('finish', () => resolve())
    writeStream.once('error', reject)
  })
  writeFinished.catch(() => {})

  const maxBytes =
    typeof expectedFileSize === 'number' && expectedFileSize > 0
      ? Math.min(expectedFileSize, AVATAR_MAX_BYTES)
      : AVATAR_MAX_BYTES

  try {
    let totalBytes = 0
    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = join(TEMP_DIR, `${safeId}_${i}`)
      if (!existsSync(chunkPath)) {
        throw new ApiError('CHUNK_MISSING', `分片 ${i} 缺失`, 400)
      }
      const chunkData = await readFile(chunkPath)
      totalBytes += chunkData.length
      if (totalBytes > maxBytes) {
        throw new ApiError('FILE_TOO_LARGE', '合并后文件超过申报大小或上限', 400)
      }
      // 背压：write 返回 false 时等待 drain（期间若 emit 'error'，once 会 reject）
      if (!writeStream.write(chunkData)) {
        await once(writeStream, 'drain')
      }
    }
    writeStream.end()

    await writeFinished

    // 累加字节须与申报 fileSize 一致（允许分片编码误差 ≤ 0）
    if (
      typeof expectedFileSize === 'number' &&
      expectedFileSize > 0 &&
      totalBytes !== expectedFileSize
    ) {
      throw new ApiError(
        'SIZE_MISMATCH',
        `文件大小与申报不符（申报 ${expectedFileSize}，实际 ${totalBytes}）`,
        400
      )
    }

    const mergedBuffer = await readFile(mergedFilePath)
    // 合并后再次校验魔数，防止分片拼接出非图片内容
    if (!detectImageMime(mergedBuffer)) {
      throw new ApiError('INVALID_FILE_TYPE', '仅支持 JPEG/PNG/GIF/WebP 图片', 400)
    }
    const result = await processAvatar(mergedBuffer, userId, originalName)

    await unlink(mergedFilePath)
    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = join(TEMP_DIR, `${safeId}_${i}`)
      if (existsSync(chunkPath)) await unlink(chunkPath)
    }

    return result
  } catch (error) {
    // 关闭写句柄：否则 Windows 上删除打开中的临时文件会失败并残留，且句柄泄漏
    writeStream.destroy()
    if (existsSync(mergedFilePath)) await unlink(mergedFilePath).catch(() => {})
    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = join(TEMP_DIR, `${safeId}_${i}`)
      if (existsSync(chunkPath)) await unlink(chunkPath).catch(() => {})
    }
    throw error
  }
}

export async function cleanOldTempFiles() {
  try {
    if (!existsSync(TEMP_DIR)) return
    const files = await readdir(TEMP_DIR)
    const now = Date.now()
    const ONE_DAY = 24 * 60 * 60 * 1000

    for (const file of files) {
      const filePath = join(TEMP_DIR, file)
      const stats = await stat(filePath)
      if (now - stats.mtimeMs > ONE_DAY) {
        await unlink(filePath).catch(() => {})
      }
    }
  } catch (e) {
    logger.error('Clean temp error', e)
  }
}

/** 在扩展名前插入 `_thumb`（与 processAvatar 中缩略图命名一致） */
function withThumbSuffix(filename: string): string {
  const ext = extname(filename)
  const baseName = ext ? filename.slice(0, -ext.length) : filename
  return `${baseName}_thumb${ext}`
}

/**
 * 根据头像 URL 删除已上传的头像文件（主图 + 缩略图）。
 *
 * 支持两种来源：
 *   - COS 对象 URL（`${COS_PUBLIC_BASE_URL}/uploads/avatars/xxx.webp`）
 *   - 本地路径（`/uploads/avatars/xxx.webp`）
 *
 * 安全：COS 仅删除头像前缀下的对象，本地仅处理 `/uploads/avatars/` 前缀；
 * 文件不存在时静默忽略（已经是干净状态）。
 */
export async function deleteAvatarFilesByUrl(avatarUrl: string): Promise<void> {
  if (!avatarUrl) return

  // COS 对象：反解 key 后删除主图 + 缩略图
  const cosKey = parseCosObjectKey(avatarUrl)
  if (cosKey) {
    if (!cosKey.startsWith(`${COS_AVATAR_KEY_PREFIX}/`)) return
    const parts = cosKey.split('/')
    const filename = parts.pop() || ''
    if (!filename) return
    parts.push(withThumbSuffix(filename))
    await deleteCosObjects([cosKey, parts.join('/')])
    return
  }

  if (!avatarUrl.startsWith('/uploads/avatars/')) return

  const filename = basename(avatarUrl)
  if (!filename) return

  // 主图
  const mainPath = join(UPLOAD_DIR, filename)
  // 缩略图：在扩展名前插入 _thumb（与 processAvatar 中 thumbFilename 命名一致）
  const thumbPath = join(UPLOAD_DIR, withThumbSuffix(filename))

  await Promise.all([unlink(mainPath).catch(() => {}), unlink(thumbPath).catch(() => {})])
}
