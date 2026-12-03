/**
 * /api/admin/settings/test-cos - 测试已保存的 COS 配置（仅系统管理员）
 *
 * POST 使用当前后台保存的 COS 凭据列出 1 个对象，验证密钥 / 桶 / 地域 / 权限是否可用。
 */
import { withApi, ok } from '@/lib/api/withApi'
import { ApiError } from '@/lib/api/errors'
import { getCosConfig, listCosObjects } from '@/lib/storage/cos'
import { logger } from '@/lib/logger'

export const runtime = 'nodejs'

export const POST = withApi.systemAdmin(async () => {
  const config = getCosConfig()
  if (!config) {
    throw new ApiError('COS_NOT_CONFIGURED', '尚未配置 COS（SecretId / SecretKey / Bucket / Region）')
  }

  try {
    await listCosObjects('', 1)
  } catch (error) {
    logger.warn('[settings] COS 连接测试失败', {
      bucket: config.bucket,
      region: config.region,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ApiError('COS_TEST_FAILED', 'COS 连接失败，请检查密钥、存储桶名称、地域与授权策略')
  }

  return ok({
    bucket: config.bucket,
    region: config.region,
    message: 'COS 连接正常',
  })
})
