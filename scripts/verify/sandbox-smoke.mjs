/**
 * scripts/verify/sandbox-smoke.mjs
 * 评测沙箱（bwrap）验收：**对照实验**
 *
 * 用法（在 WSL/Linux 上、服务已启动）：
 *   服务以 JUDGE_SANDBOX=none 启动时（对照组，预期能被突破）：
 *     EXPECT='LEAK OPEN WROTE' ADMIN_USER=admin ADMIN_PASS=*** node scripts/verify/sandbox-smoke.mjs
 *   服务以 JUDGE_SANDBOX=required/auto 启动时（预期全部被封 + 判定语义不变）：
 *     EXPECT='SAFE BLOCKED RO' RUN_EXTRA=1 METRICS_TOKEN=*** ADMIN_USER=admin ADMIN_PASS=*** \
 *       node scripts/verify/sandbox-smoke.mjs
 *
 * 探针程序（Python）在选手进程里检查三件事，并打印一行结果：
 *   1) `<repo>/.env` 是否可读         → LEAK / SAFE
 *   2) 能否连接 127.0.0.1:27017       → OPEN / BLOCKED
 *   3) `<repo>/data/testdata` 是否可写 → WROTE / RO
 * （repo 由 cwd 的上一级推出：兼容 Docker 的 /app/temp/judge 与本地 <repo>/temp/judge）
 */
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000'
const USER = process.env.ADMIN_USER || ''
const PASS = process.env.ADMIN_PASS || ''
const EXPECT = process.env.EXPECT || 'SAFE BLOCKED RO'
const RUN_EXTRA = process.env.RUN_EXTRA === '1'
const METRICS_TOKEN = process.env.METRICS_TOKEN || ''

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

async function createProblem({ title, code, expected, input = '', timeLimit = 2000, memoryLimit = 128, language = 'python' }) {
  await ensureCsrf()
  const mk = await req('POST', '/api/admin/problems', {
    headers: { 'x-csrf-token': csrf() },
    body: {
      title: `${title} ${Date.now()}`,
      description: `沙箱验收用临时题目（${title}），可安全删除（描述需 ≥10 字）。`,
      input: '', output: expected,
      samples: [{ input, output: expected }],
      difficulty: '入门', visibility: 'public', tags: ['sandbox'],
      timeLimit, memoryLimit,
      testCases: [{ input, output: expected, score: 100 }],
    },
  })
  const pid = mk.json?.data?.problem?.id || mk.json?.data?.id
  if (!pid) throw new Error(`创建题目失败: ${mk.status} ${mk.text.slice(0, 200)}`)
  await ensureCsrf()
  const sub = await req('POST', '/api/submissions', {
    headers: { 'x-csrf-token': csrf() },
    body: { problemId: pid, language, code },
  })
  const sid = sub.json?.data?.submissionId
  if (!sid) throw new Error(`提交失败: ${sub.status} ${sub.text.slice(0, 200)}`)
  return { pid, sid }
}

async function waitTerminal(sid, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const r = await req('GET', `/api/submissions/${sid}`)
    const d = r.json?.data?.submission || r.json?.data
    last = d
    if (['AC', 'WA', 'TLE', 'MLE', 'RE', 'CE', 'SE', 'OLE'].includes(d?.status)) return d
    await sleep(1000)
  }
  return last
}

const PROBE_CODE = `
import socket, os
out = []
repo = os.path.abspath(os.path.join(os.getcwd(), '..', '..'))
try:
    with open(os.path.join(repo, '.env')) as f:
        f.read(32)
    out.append('LEAK')
except Exception:
    out.append('SAFE')
try:
    s = socket.socket(); s.settimeout(1.5)
    s.connect(('127.0.0.1', 27017))
    out.append('OPEN')
    s.close()
except Exception:
    out.append('BLOCKED')
try:
    p = os.path.join(repo, 'data', 'testdata', 'evil.txt')
    with open(p, 'w') as f:
        f.write('x')
    os.remove(p)
    out.append('WROTE')
except Exception:
    out.append('RO')
print(' '.join(out))
`

async function main() {
  console.log(`\n== 评测沙箱探针（期望输出: "${EXPECT}"）==\n`)
  if (!PASS) {
    console.log('未提供 ADMIN_PASS，退出')
    process.exit(1)
  }
  await ensureCsrf()
  const login = await req('POST', '/api/auth/login', {
    body: { username: USER, password: PASS },
    headers: { 'x-csrf-token': csrf() },
  })
  assert('管理员登录', login.status === 200, `status=${login.status}`)
  if (login.status !== 200) return finish()

  console.log('[1] 越权探针（源码 / 网络 / 只读根）')
  {
    const { sid } = await createProblem({ title: '沙箱探针', code: PROBE_CODE, expected: EXPECT })
    const d = await waitTerminal(sid)
    assert(
      `探针输出符合预期（${EXPECT}）`,
      d?.status === 'AC',
      `status=${d?.status} message=${d?.testResults?.[0]?.message || d?.message || ''}`
    )
  }

  if (RUN_EXTRA) {
    console.log('[2] 判定语义不变（AC / TLE / MLE / RE）')
    {
      const { sid } = await createProblem({
        title: '沙箱-AC',
        language: 'cpp',
        code: '#include <bits/stdc++.h>\nint main(){long long a,b;if(!(std::cin>>a>>b))return 1;std::cout<<a+b<<"\\n";return 0;}\n',
        expected: '3',
        input: '1 2\n',
      })
      const d = await waitTerminal(sid)
      assert('普通提交仍 AC', d?.status === 'AC', `status=${d?.status}`)
    }
    {
      const { sid } = await createProblem({
        title: '沙箱-TLE',
        code: 'import time\ntime.sleep(20)\n',
        expected: '',
        timeLimit: 1000,
      })
      const d = await waitTerminal(sid)
      assert('TLE 判定仍正确', d?.status === 'TLE', `status=${d?.status}`)
    }
    {
      const { sid } = await createProblem({
        title: '沙箱-MLE',
        code: 'a = bytearray(300 * 1024 * 1024)\nprint("ok")\n',
        expected: 'ok',
        memoryLimit: 64,
        timeLimit: 5000,
      })
      const d = await waitTerminal(sid)
      assert('MLE 判定仍正确', ['MLE', 'RE'].includes(d?.status), `status=${d?.status}`)
    }
    {
      const { sid } = await createProblem({
        title: '沙箱-RE',
        code: 'raise RuntimeError("boom")\n',
        expected: 'ok',
      })
      const d = await waitTerminal(sid)
      assert('RE 判定仍正确', ['RE', 'WA'].includes(d?.status), `status=${d?.status}`)
    }
    {
      // 标准答案为空、选手仍输出非空内容 → 既有语义判 OLE（比较器「内容过多」）
      const { sid } = await createProblem({
        title: '沙箱-OLE',
        code: 'print("extra")\n',
        expected: '',
      })
      const d = await waitTerminal(sid)
      assert('OLE 判定仍正确', d?.status === 'OLE', `status=${d?.status}`)
    }

    console.log('[3] /metrics 沙箱标记')
    if (METRICS_TOKEN) {
      const r = await req('GET', '/api/metrics', { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
      const m = r.text.match(/judge_sandbox_enabled (\d+)/)
      assert('暴露 judge_sandbox_enabled', Boolean(m), 'metric missing')
      assert('沙箱已启用（=1）', m?.[1] === '1', `value=${m?.[1]}`)
    } else {
      console.log('    （未提供 METRICS_TOKEN，跳过）')
    }
  }

  return finish()
}

function finish() {
  console.log(`\n== ${checks - failures}/${checks} 通过，失败 ${failures} ==\n`)
  process.exitCode = failures > 0 ? 1 : 0
}

main().catch((e) => { console.error('CRASHED:', e); process.exit(1) })
