/**
 * lib/user/avatar-config.ts
 * 头像功能配置（纯常量模块，Server / Client 均可安全导入）
 *
 * ⚠️ 禁止从此文件 import server-only / prisma / redis。
 */

/**
 * 头像上传开关已迁移到「后台 → 系统设置 → 权限设置 → 允许自定义头像」。
 * 默认关闭，仅允许从内置头像库（public/avatars/）中选择。
 * 运行开关见 lib/settings.ts 的 isAvatarUploadEnabled()。
 */

/** 内置头像所在目录前缀（对应 public/avatars/ 下的静态 SVG） */
export const BUILTIN_AVATAR_PREFIX = '/avatars/'

/**
 * 内置可选头像清单。
 * 均为自绘的几何 / 抽象图形（无人物、无文字、无色情暴力等不健康元素），
 * 以静态 SVG 托管在本站，不依赖外部图床。
 */
export const BUILTIN_AVATARS: readonly string[] = [
  `${BUILTIN_AVATAR_PREFIX}avatar-01.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-02.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-03.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-04.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-05.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-06.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-07.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-08.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-09.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-10.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-11.svg`,
  `${BUILTIN_AVATAR_PREFIX}avatar-12.svg`,
]

/**
 * 是否为合法内置头像路径（精确匹配清单，避免 `/avatars/../x` 之类越界写法）。
 */
export function isBuiltinAvatar(url: string | null | undefined): boolean {
  return typeof url === 'string' && BUILTIN_AVATARS.includes(url)
}
