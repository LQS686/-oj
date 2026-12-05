/**
 * /api/users/avatar/upload/init - 初始化头像分片上传
 */
import { randomInt } from 'crypto'
import { withApi, ok, readJson, throw400, throw403 } from '@/lib/api/withApi'
import { cleanOldTempFiles } from '@/lib/upload'
import { logger } from '@/lib/logger'
import { registerAvatarUpload } from '@/lib/avatar-upload-registry'
import { isAvatarUploadEnabled } from '@/lib/settings'

export const POST = withApi.auth(async (req, _ctx, { user }) => {
  // 头像上传总开关（后台系统设置）：关闭时拒绝，防止绕过前端直接调用
  if (!isAvatarUploadEnabled()) {
    throw403('头像上传功能已关闭，请从内置头像库中选择')
  }
  // 1/100 概率异步触发 GC，不阻塞本请求；用 crypto.randomInt 而非 Math.random
  if (randomInt(100) === 0) {
    setImmediate(() => {
      cleanOldTempFiles().catch((err) => logger.error('cleanOldTempFiles failed', err))
    })
  }

  const body = await readJson<{ filename?: string; fileSize?: number }>(req)
  const { filename, fileSize } = body

  if (typeof filename !== 'string' || !filename || typeof fileSize !== 'number') {
    throw400('INVALID_REQUEST', 'Invalid request')
  }
  // 上限 5MB；同时必须为正数——原实现只判断 `!fileSize`，负数能绕过（-1 是 truthy）
  if (!Number.isFinite(fileSize) || fileSize < 1 || fileSize > 5 * 1024 * 1024) {
    throw400('INVALID_FILE_SIZE', '文件大小须在 1 字节 - 5MB 之间')
  }
  // 文件名只用于展示/落盘，长度收敛，避免超长字符串进入注册表与日志
  if (filename.length > 255) {
    throw400('INVALID_FILENAME', '文件名过长')
  }

  const uploadId = await registerAvatarUpload({
    userId: user.id,
    filename,
    fileSize,
  })

  return ok({
    uploadId,
    chunkSize: 1024 * 1024,
  })
})
