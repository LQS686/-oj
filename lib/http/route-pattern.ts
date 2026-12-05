/**
 * lib/http/route-pattern.ts
 * 把具体请求路径归一成「路由模板」，用于限流分桶。
 *
 * 为什么要归一：
 *   middleware 原先用 `mw:${ip}:${pathname}` 做 key，`/api/problems/1`、`/api/problems/2`…
 *   每个 ObjectId 都会拿到一个独立计数桶，默认 100/min 的额度被路径枚举线性放大，
 *   等同于没有限流。归一后同一个路由只有 1 个桶。
 *
 * 只替换 24 位十六进制（MongoDB ObjectId）与纯数字段，避免误伤固定路径；
 * 问号/锚点等符号不需要处理（调用方传入的是 URL.pathname）。
 */
const OBJECT_ID_SEGMENT = /(^|\/)[0-9a-fA-F]{24}(?=\/|$)/g
const NUMERIC_SEGMENT = /(^|\/)\d{1,12}(?=\/|$)/g

export function apiRoutePattern(pathname: string): string {
  if (!pathname) return '/'
  return pathname.replace(OBJECT_ID_SEGMENT, '$1:objectId').replace(NUMERIC_SEGMENT, '$1:number')
}
