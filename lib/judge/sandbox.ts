/**
 * lib/judge/sandbox.ts
 * 评测沙箱：用 bubblewrap（bwrap）把「runner.sh + 选手程序」装进命名空间。
 *
 * 为什么需要（审查报告 P0-1）：
 *   改造前只有 ulimit 资源限制，选手程序与 Web 同 uid、同文件系统、同网络：
 *   - 能读仓库源码 / `.env`（JWT_SECRET、DATABASE_URL 等）；
 *   - 能读 data/testdata 里*其它题目*的测点；
 *   - 能访问内网 Mongo / Redis（27017 / 6379）与外网（外传数据）。
 *
 * 做法：
 *   用 bwrap 构造一个「空 root」：
 *     /usr,/etc 只读 + /proc + /dev + /tmp(tmpfs)  → 系统可用但不可写
 *     runner.sh / dsoj-watch 按原路径只读 bind    → 运行器代码不变
 *     temp/judge 读写 bind（同一路径）            → 编译产物/IO 文件可读写
 *     data/testdata 只读 bind（存在时）           → 大测点直接复用，无需改路径
 *     --unshare-all（user/pid/net/mount/ipc/uts）+ --cap-drop ALL
 *   → /app 源码与 .env 在沙箱里**根本不存在**，网络栈是空的，根文件系统只读。
 *
 * 为什么按原绝对路径 bind：执行器与 runner.sh 里已经有一堆绝对路径（可执行文件、
 * 输入输出文件、mem/time 文件），保持路径一致就**不需要任何路径改写**，改动面最小。
 *
 * 失败策略：
 *   - 默认 `auto`：探测不到 bwrap 就退回旧行为（仅 ulimit），并**只告警一次**；
 *   - `JUDGE_SANDBOX=required`：探测/自检失败直接抛错（安全优先的部署用）；
 *   - `JUDGE_SANDBOX=none`：显式关闭（本地调试）。
 */
import 'server-only'
import { existsSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { logger } from '@/lib/logger'

export type SandboxMode = 'bwrap' | 'none'

export interface SandboxBinary {
  path: string
  /** 用户级解包安装时需要把依赖库加进 bwrap 进程自己的 LD_LIBRARY_PATH */
  libPath?: string
}

interface SandboxState {
  resolved: boolean
  binary: SandboxBinary | null
  /** 自检结果：bwrap 能否在当前内核/容器里真正创建命名空间 */
  usable: boolean
  mode: SandboxMode
  reason?: string
}

const state: SandboxState = (() => {
  // 挂在 globalThis 上：Next.js 的 server.ts 图与 route handler 图是**两个模块实例**，
  // 用模块级变量会导致「worker 里已启用沙箱，但 /api/metrics 读到的仍是 none」。
  const g = globalThis as typeof globalThis & { __judgeSandboxState?: SandboxState }
  if (!g.__judgeSandboxState) {
    g.__judgeSandboxState = {
      resolved: false,
      binary: null,
      usable: false,
      mode: 'none',
    }
  }
  return g.__judgeSandboxState
})()

function envValue(name: string): string {
  return (process.env[name] || '').trim()
}

/** 探测 bwrap 可执行文件：环境变量 > PATH 常见位置 > 用户级安装目录 */
function detectBinary(): SandboxBinary | null {
  const explicit = envValue('JUDGE_SANDBOX_BIN')
  if (explicit) {
    return existsSync(explicit) ? { path: explicit } : null
  }

  const home = process.env.HOME || ''
  const candidates: SandboxBinary[] = [
    { path: '/usr/bin/bwrap' },
    { path: '/usr/local/bin/bwrap' },
    { path: '/bin/bwrap' },
    // 无 sudo 的用户级安装（scripts/verify 与 WSL 开发环境用）
    ...(home
      ? [
          {
            path: join(home, '.local/bwrap/usr/bin/bwrap'),
            libPath: [
              join(home, '.local/bwrap/usr/lib/x86_64-linux-gnu'),
              join(home, '.local/bwrap/lib/x86_64-linux-gnu'),
            ].join(':'),
          },
        ]
      : []),
  ]
  return candidates.find((c) => existsSync(c.path)) ?? null
}

/**
 * 公共的命名空间与只读系统 bind。
 * 自检与实际执行**共用同一份**，避免「自检通过但真实参数写错」这类漂移。
 */
function commonArgs(): string[] {
  return [
    '--die-with-parent',
    // 新会话：选手无法通过 TIOCSTI 等方式影响外部终端
    '--new-session',
    // user/pid/net/mount/ipc/uts/cgroup 全部隔离
    '--unshare-all',
    '--cap-drop',
    'ALL',
    // 只读根：/usr 提供编译器与解释器，/etc 提供时区/动态链接配置
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/sbin',
    '/sbin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind-try',
    '/etc',
    '/etc',
    // /proc 供 dsoj-watch 读取 RssAnon/stat；/dev 最小设备集；/tmp 独立 tmpfs
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
  ]
}

/** 自检：用与真实评测相同的命名空间参数跑一次 /bin/true */
function selfTest(binary: SandboxBinary): boolean {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(binary.libPath ? { LD_LIBRARY_PATH: binary.libPath } : {}),
  }
  const version = spawnSync(binary.path, ['--version'], { encoding: 'utf8', timeout: 5000, env })
  if (version.status !== 0) return false

  const run = spawnSync(binary.path, [...commonArgs(), '--', '/bin/true'], {
    timeout: 10_000,
    env,
  })
  return run.status === 0
}

/**
 * 解析当前可用的沙箱（进程内只解析一次）。
 * @param required 配置为 required 时，不可用直接抛错
 */
export function resolveSandbox(required = false): SandboxMode {
  if (state.resolved) {
    if (required && !state.usable) throw new Error(state.reason || '沙箱不可用')
    return state.mode
  }
  state.resolved = true

  const configured = envValue('JUDGE_SANDBOX').toLowerCase() || 'auto'
  if (configured === 'none') {
    state.mode = 'none'
    state.reason = 'JUDGE_SANDBOX=none'
    logger.warn('[sandbox] 已按配置关闭沙箱：选手程序将只受 ulimit 限制（不隔离源码/网络）')
    return state.mode
  }

  const binary = detectBinary()
  if (!binary) {
    state.reason = '未找到 bwrap（可 apt install bubblewrap，或设 JUDGE_SANDBOX_BIN）'
    state.mode = 'none'
    if (configured === 'required' || required) throw new Error(state.reason)
    logger.warn(`[sandbox] ${state.reason}；评测将退回「仅 ulimit」模式`)
    return state.mode
  }
  state.binary = binary

  if (!selfTest(binary)) {
    state.reason = `bwrap 自检失败（${binary.path}）：内核可能禁止非特权 user namespace`
    state.mode = 'none'
    if (configured === 'required' || required) throw new Error(state.reason)
    logger.warn(`[sandbox] ${state.reason}；评测将退回「仅 ulimit」模式`)
    return state.mode
  }

  state.usable = true
  state.mode = 'bwrap'
  logger.info('[sandbox] 评测沙箱已启用', { binary: binary.path })
  return state.mode
}

/**
 * 当前沙箱模式。未解析时惰性解析一次——见 isSandboxAvailable 的说明
 * （拆分拓扑下 API 进程不在评测初始化路径上，否则指标会误报 0）。
 */
export function getSandboxMode(): SandboxMode {
  if (!state.resolved) resolveSandbox(false)
  return state.mode
}

export interface SandboxInvocationInput {
  /** runner.sh 的绝对路径（沙箱内保持同一路径） */
  runnerPath: string
  /** dsoj-watch 二进制路径 */
  watchBinPath: string
  /** dsoj-watch 源码路径（bind 只为让 runner.sh 的 mtime 判断短路，不参与运行） */
  watchSrcPath: string
  /** 评测工作目录（编译产物、输入输出、mem/time 文件都在这） */
  workDir: string
  /** 需要只读暴露的额外目录（如 data/testdata），不存在的会被跳过 */
  readOnlyDirs?: string[]
  /** 沙箱要执行的命令与参数（在沙箱内执行） */
  inner: {
    command: string
    args: string[]
  }
  /** 期望传入子进程的环境变量（会被显式 setenv 进沙箱） */
  env: NodeJS.ProcessEnv
}

export interface SandboxInvocation {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  sandboxed: boolean
}

/** 需要透传进沙箱的环境变量白名单（其余一律清空） */
const PASSTHROUGH_ENV = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'DSOJ_MEM_FILE',
  'DSOJ_TIME_FILE',
  'DSOJ_STDIN_FILE',
  'DSOJ_STDOUT_FILE',
  'DSOJ_STDERR_FILE',
  'DSOJ_OUTPUT_LIMIT_BYTES',
  'DSOJ_CPU_LIMIT_MS',
  'DSOJ_WALL_LIMIT_MS',
  'DSOJ_FORCE_ULIMIT_V',
  'DSOJ_NPROC_LIMIT',
  'ASAN_OPTIONS',
  'UBSAN_OPTIONS',
] as const

/**
 * 构造实际要 spawn 的命令。
 * 沙箱不可用时返回原命令（行为与改造前完全一致）。
 */
export function buildSandboxedInvocation(input: SandboxInvocationInput): SandboxInvocation {
  const mode = resolveSandbox(envValue('JUDGE_SANDBOX').toLowerCase() === 'required')
  if (mode !== 'bwrap' || !state.binary) {
    return {
      command: input.inner.command,
      args: input.inner.args,
      env: input.env,
      sandboxed: false,
    }
  }

  const bwrap = state.binary
  const args: string[] = [...commonArgs()]

  // 运行器与监视器按原路径只读暴露（runner.sh 依赖同目录的 dsoj-watch）
  args.push(
    '--ro-bind-try',
    input.runnerPath,
    input.runnerPath,
    '--ro-bind-try',
    input.watchBinPath,
    input.watchBinPath,
    '--ro-bind-try',
    input.watchSrcPath,
    input.watchSrcPath,
    // 工作目录读写（编译产物 + IO 文件 + mem/time）
    '--bind',
    input.workDir,
    input.workDir
  )

  for (const dir of input.readOnlyDirs ?? []) {
    if (existsSync(dir)) {
      args.push('--ro-bind-try', dir, dir)
    }
  }

  args.push('--chdir', input.workDir, '--clearenv')
  // HOME 指向工作目录：避免解释器尝试写 ~/.cache 等（根只读会报错）
  args.push('--setenv', 'HOME', input.workDir)
  for (const key of PASSTHROUGH_ENV) {
    const value = input.env[key]
    if (typeof value === 'string' && value.length > 0) {
      args.push('--setenv', key, value)
    }
  }

  args.push('--', input.inner.command, ...input.inner.args)

  const env: NodeJS.ProcessEnv = { ...input.env }
  if (bwrap.libPath) {
    // 用户级解包安装：bwrap 自身需要 LD_LIBRARY_PATH 才能找到 libcap 等依赖。
    // 注意这不影响沙箱内部（内部已 --clearenv 并只保留白名单）。
    env.LD_LIBRARY_PATH = bwrap.libPath
  }

  return { command: bwrap.path, args, env, sandboxed: true }
}

/**
 * 供启动自检/文档使用：当前是否具备沙箱能力。
 *
 * 注意：拆分拓扑下 API 进程不会走评测初始化，若这里直接返回缓存状态，
 * `/api/metrics` 的 `judge_sandbox_enabled` 会永远是 0（并误触发沙箱告警）。
 * 因此未解析时先按 auto 解析一次（进程内缓存，含一次 ~30ms 自检）。
 */
export function isSandboxAvailable(): boolean {
  if (!state.resolved) resolveSandbox(false)
  return state.usable
}
