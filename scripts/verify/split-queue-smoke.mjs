/**
 * scripts/verify/split-queue-smoke.mjs
 * 拆分拓扑（API + 独立 worker + Redis Stream）验收脚本。
 *
 * 前置：
 *   1) API 以拆分模式启动：JUDGE_QUEUE_DRIVER=redis、JUDGE_WORKER_ENABLED=false
 *   2) 先**不要**启动 worker（脚本会自己拉起）
 *   3) 需要 redis-cli 可用（检查 Stream / PEL），worker 通过 `npm run start:worker` 拉起
 *
 * 验证内容：
 *   A. 无 worker 时提交停在 PENDING，但消息已进 Stream、去重标记存在（任务没丢）
 *   B. 启动 worker 后任务被消费并 ACK，PEL 清空、标记清理
 *   C. /api/metrics 暴露 judge_stream_* 指标
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:3000 ADMIN_USER=admin ADMIN_PASS=*** \
 *   METRICS_TOKEN=*** REPO_DIR=/path/to/repo node scripts/verify/split-queue-smoke.mjs
 */
import { execSync, spawn } from 'node:child_process'

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000'
const USER = process.env.ADMIN_USER || ''
const PASS = process.env.ADMIN_PASS || ''
const METRICS_TOKEN = process.env.METRICS_TOKEN || ''
const REPO = process.env.REPO_DIR || process.cwd()
const STREAM = process.env.JUDGE_STREAM_KEY || 'judge:queue'
const GROUP = process.env.JUDGE_STREAM_GROUP || 'judge-workers'

const jar = new Map()
let failures = 0
let checks = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ok = (n, e = '') => { checks++; console.log(`  ✓ ${n}${e ? ` — ${e}` : ''}`) }
const bad = (n, d) => { checks++; failures++; console.log(`  ✗ ${n} — ${d}`) }
const assert = (n, c, d = '') => (c ? ok(n) : bad(n, d || 'failed'))

function storeCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  for (const c of list) {
    const pair = c.split(';')[0]
    const i = pair.indexOf('=')
    const k = pair.slice(0, i).trim()
    const v = pair.slice(i + 1)
    if (!v) jar.delete(k); else jar.set(k, v)
  }
}
async function req(method, path, opts = {}) {
  const headers = { origin: BASE, referer: BASE + '/', ...(opts.headers || {}) }
  if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
  let body = opts.body
  if (body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(body) }
  const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' })
  storeCookies(res)
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch {}
  return { status: res.status, text, json, headers: res.headers }
}
const csrf = () => jar.get('csrf') || jar.get('__Host-csrf') || ''
async function ensureCsrf() { if (!csrf()) await req('GET', '/api/auth/csrf'); return csrf() }
const sh = (cmd) => execSync(cmd, { shell: '/bin/bash', encoding: 'utf8' }).trim()
const redis = (...args) => sh(`redis-cli ${args.join(' ')}`)

/** 用 spawn+detached 启动，避免 execSync 等后台进程的管道（会永久挂起） */
function startWorker() {
  const child = spawn('bash', ['-lc', `cd ${REPO} && exec npm run start:worker > /tmp/judge-worker.$$.log 2>&1`], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  console.log(`    worker 已拉起 pid=${child.pid}`)
}
function stopWorker() {
  try { sh("pkill -f '[j]udge-worker\.ts' || true") } catch { /* ignore */ }
}

async function waitStatus(sid, want, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const r = await req('GET', `/api/submissions/${sid}`)
    last = (r.json?.data?.submission || r.json?.data)?.status
    if (want.includes(last)) return last
    await sleep(800)
  }
  return last
}

async function main() {
  console.log(`\n== 拆分拓扑验收 ${BASE} ==\n`)
  if (!PASS) {
    console.log('未提供 ADMIN_PASS，退出')
    process.exit(1)
  }

  stopWorker()
  await sleep(1000)
  assert('起始状态：worker 未运行', !sh("pgrep -f '[j]udge-worker.ts' || true"), '仍有 worker')

  await ensureCsrf()
  const login = await req('POST', '/api/auth/login', {
    body: { username: USER, password: PASS },
    headers: { 'x-csrf-token': csrf() },
  })
  assert('管理员登录', login.status === 200, `status=${login.status}`)
  if (login.status !== 200) return finish()

  console.log('[1] API-only：任务不丢，停在 PENDING')
  let sid = null
  {
    await ensureCsrf()
    const mk = await req('POST', '/api/admin/problems', {
      headers: { 'x-csrf-token': csrf() },
      body: {
        title: `split-smoke ${Date.now()}`,
        description: 'split 拓扑验收用临时题目，可安全删除（描述需 ≥10 字）。',
        input: 'a b', output: 'a+b',
        samples: [{ input: '1 2', output: '3' }],
        difficulty: '入门', visibility: 'public', tags: ['split'],
        timeLimit: 2000, memoryLimit: 128,
        testCases: [{ input: '1 2\n', output: '3\n', score: 100 }],
      },
    })
    const pid = mk.json?.data?.problem?.id || mk.json?.data?.id
    assert('创建题目', Boolean(pid), `status=${mk.status}`)
    if (pid) {
      const code = '#include <bits/stdc++.h>\nint main(){long long a,b;if(!(std::cin>>a>>b))return 1;std::cout<<a+b<<"\\n";return 0;}\n'
      const sub = await req('POST', '/api/submissions', {
        headers: { 'x-csrf-token': csrf() },
        body: { problemId: pid, language: 'cpp', code },
      })
      sid = sub.json?.data?.submissionId
      assert('提交成功', Boolean(sid), `status=${sub.status} ${sub.text.slice(0, 120)}`)
    }
  }
  if (sid) {
    await sleep(4000)
    const st = await waitStatus(sid, ['PENDING'], 6000)
    assert('无 worker 时停在 PENDING', st === 'PENDING', `status=${st}`)
    assert('消息已进 Stream', Number(redis('xlen', STREAM)) >= 1, `xlen=${redis('xlen', STREAM)}`)
    assert('去重标记存在', redis('exists', `judge:queued:${sid}`) === '1')
  }

  console.log('[2] 启动 worker：消费 → ACK')
  startWorker()
  if (sid) {
    const st = await waitStatus(sid, ['AC', 'WA', 'TLE', 'MLE', 'RE', 'CE', 'SE', 'OLE'])
    assert('任务被消费并 AC', st === 'AC', `status=${st}`)
    await sleep(1500)
    const pending = redis('xpending', STREAM, GROUP)
    assert('PEL 已清空', /^0$/m.test(pending) || pending.startsWith('0'), pending)
    assert('去重标记已清理', redis('exists', `judge:queued:${sid}`) === '0')
  }

  console.log('[3] /metrics 暴露 Stream 指标')
  if (METRICS_TOKEN) {
    const r = await req('GET', '/api/metrics', { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
    assert('含 judge_stream_length', r.status === 200 && r.text.includes('judge_stream_length'), `status=${r.status}`)
    assert('含 judge_stream_lag（真实积压）', r.text.includes('judge_stream_lag'))
    assert('含 driver=redis 标记', r.text.includes('judge_queue_driver_redis'))
  } else {
    console.log('    （未提供 METRICS_TOKEN，跳过）')
  }

  return finish()
}

function finish() {
  console.log(`\n== ${checks - failures}/${checks} 通过，失败 ${failures} ==\n`)
  process.exitCode = failures > 0 ? 1 : 0
}

main().catch((e) => { console.error('CRASHED:', e); process.exit(1) })
