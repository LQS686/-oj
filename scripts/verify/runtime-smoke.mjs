/**
 * scripts/verify/runtime-smoke.mjs
 * 端到端运行时冒烟（需要一套**已启动**的服务 + MongoDB + Redis）
 *
 * 为什么单独一份：`tests/` 里的单测都是纯函数，覆盖不到「限流真的生效吗」
 * 「缓存真的失效了吗」「评测真的能 AC 吗」。这份脚本是针对这些行为的最小验收。
 *
 * 用法：
 *   1) 先起服务（npm run dev 或 docker compose up -d）
 *   2) BASE_URL=http://127.0.0.1:3000 \
 *      ADMIN_USER=你的管理员用户名 ADMIN_PASS=你的密码 \
 *      METRICS_TOKEN=<.env 里的 METRICS_TOKEN> \
 *      node scripts/verify/runtime-smoke.mjs
 *
 * 可选：
 *   REDIS_CLI=redis-cli  MONGO_URI=mongodb://127.0.0.1:27017/oj_platform
 *   （提供 MONGO_URI 时会额外断言「审计日志已写入」；提供 REDIS_CLI 时断言缓存订阅与心跳键）
 *
 * 退出码：0 全部通过；1 有失败。
 */
import { execFileSync } from 'node:child_process'

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000'
const USER = process.env.ADMIN_USER || 'verifyadmin'
const PASS = process.env.ADMIN_PASS || ''
const METRICS_TOKEN = process.env.METRICS_TOKEN || ''
const REDIS_CLI = process.env.REDIS_CLI || ''
const MONGO_URI = process.env.MONGO_URI || ''

let failures = 0
let checks = 0
const jar = new Map()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const ok = (n, e = '') => { checks++; console.log(`  ✓ ${n}${e ? ` — ${e}` : ''}`) }
const bad = (n, d) => { checks++; failures++; console.log(`  ✗ ${n} — ${d}`) }
const assert = (n, c, d = '') => (c ? ok(n) : bad(n, d || 'assertion failed'))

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

function redis(...args) {
  if (!REDIS_CLI) return ''
  try { return execFileSync(REDIS_CLI, args, { encoding: 'utf8' }).trim() } catch { return '' }
}
function mongoCount(js) {
  if (!MONGO_URI) return null
  try {
    return execFileSync('mongosh', ['--quiet', MONGO_URI, '--eval', js], { encoding: 'utf8' }).trim()
  } catch { return null }
}

async function main() {
  console.log(`\n== runtime smoke: ${BASE} ==\n`)

  console.log('[1] 健康探针')
  {
    const r = await req('GET', '/api/health')
    assert('GET /api/health 200', r.status === 200 && r.json?.success === true, `status=${r.status}`)
    const ready = await req('GET', '/api/health/ready')
    assert('ready 200', ready.status === 200, `status=${ready.status}`)
    assert('ready: mongo ok', ready.json?.checks?.mongo?.ok === true, JSON.stringify(ready.json?.checks?.mongo))
  }

  console.log('[2] /api/metrics 鉴权')
  {
    const anon = await req('GET', '/api/metrics')
    assert('无凭证 → 404', anon.status === 404, `status=${anon.status}`)
    if (METRICS_TOKEN) {
      const r = await req('GET', '/api/metrics', { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
      assert('Bearer → 200 且含队列指标', r.status === 200 && r.text.includes('judge_queue_waiting'), `status=${r.status}`)
    } else {
      console.log('    （未提供 METRICS_TOKEN，跳过）')
    }
  }

  console.log('[3] 登录 / 会话')
  if (!PASS) {
    console.log('    （未提供 ADMIN_PASS，跳过后续需要登录的用例）')
    return finish()
  }
  {
    await ensureCsrf()
    const r = await req('POST', '/api/auth/login', {
      body: { username: USER, password: PASS },
      headers: { 'x-csrf-token': csrf() },
    })
    assert('管理员登录', r.status === 200, `status=${r.status} ${r.text.slice(0, 100)}`)
    const me = await req('GET', '/api/auth/me')
    assert('会话可用', me.status === 200, `status=${me.status}`)
  }

  console.log('[4] CSRF 负向')
  {
    const r = await req('POST', '/api/reports', {
      body: { targetType: 'SOLUTION', targetId: '0123456789abcdef01234567', reason: '垃圾广告' },
      headers: { 'x-csrf-token': '' },
    })
    assert('写请求缺 CSRF → 403', r.status === 403, `status=${r.status}`)
  }

  console.log('[5] 题目创建 → 读取 → 更新 → 再读取（缓存失效）')
  let problemId
  {
    await ensureCsrf()
    const mk = await req('POST', '/api/admin/problems', {
      headers: { 'x-csrf-token': csrf() },
      body: {
        title: `smoke ${Date.now()}`,
        description: 'runtime smoke 用临时题目，可安全删除（描述需 ≥10 字）。',
        input: 'a b', output: 'a+b',
        samples: [{ input: '1 2', output: '3' }],
        difficulty: '入门', visibility: 'public', tags: ['smoke'],
        timeLimit: 2000, memoryLimit: 128,
        testCases: [
          { input: '1 2\n', output: '3\n', score: 50 },
          { input: '100 200\n', output: '300\n', score: 50 },
        ],
      },
    })
    problemId = mk.json?.data?.problem?.id || mk.json?.data?.id
    assert('创建题目', Boolean(problemId), `status=${mk.status} ${mk.text.slice(0, 140)}`)
  }
  if (problemId) {
    const first = await req('GET', `/api/problems/${problemId}`)
    const oldTitle = first.json?.data?.title
    await ensureCsrf()
    const newTitle = `smoke(updated) ${Date.now()}`
    const upd = await req('PATCH', `/api/admin/problems/${problemId}`, {
      headers: { 'x-csrf-token': csrf() },
      body: { title: newTitle },
    })
    assert('更新题目', upd.status === 200, `status=${upd.status}`)
    const second = await req('GET', `/api/problems/${problemId}`)
    assert('缓存已失效（标题立即可见）', second.json?.data?.title === newTitle,
      `old=${oldTitle} expect=${newTitle} got=${second.json?.data?.title}`)

    console.log('[6] 评测端到端（C++ → AC）')
    await ensureCsrf()
    const code = '#include <bits/stdc++.h>\nint main(){long long a,b;if(!(std::cin>>a>>b))return 1;std::cout<<a+b<<"\\n";return 0;}\n'
    const sub = await req('POST', '/api/submissions', {
      headers: { 'x-csrf-token': csrf() },
      body: { problemId, language: 'cpp', code },
    })
    const sid = sub.json?.data?.submissionId
    assert('提交代码', Boolean(sid), `status=${sub.status} ${sub.text.slice(0, 120)}`)
    if (sid) {
      if (REDIS_CLI) {
        let seenHeartbeat = false
        for (let i = 0; i < 10; i++) {
          if (redis('exists', `judge:active:${sid}`) === '1') { seenHeartbeat = true; break }
          await sleep(300)
        }
        // 极快的题可能测完就清掉了心跳，没观察到不算失败
        console.log(`    心跳键：${seenHeartbeat ? '已观察到' : '未观察到（可能评测过快）'}`)
      }
      let st
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        const r = await req('GET', `/api/submissions/${sid}`)
        st = (r.json?.data?.submission || r.json?.data)?.status
        if (['AC', 'WA', 'TLE', 'MLE', 'RE', 'CE', 'SE', 'OLE'].includes(st)) break
        await sleep(1000)
      }
      assert('评测完成且 AC', st === 'AC', `status=${st}`)
    }
  }

  console.log('[7] 缓存订阅 / 审计日志（可选）')
  {
    if (REDIS_CLI) {
      await req('GET', '/api/problems')
      let subs = 0
      for (let i = 0; i < 10; i++) {
        const out = redis('pubsub', 'numsub', 'dsoj:cache:invalidate')
        subs = Number((out.split('\n').pop() || '0').trim())
        if (subs >= 1) break
        await sleep(300)
      }
      assert('跨实例失效订阅已建立', subs >= 1, `subs=${subs}`)
    }
    const n = mongoCount('print(db.AuditLog.countDocuments({ action: /^ADMIN_/ }))')
    if (n !== null) assert('管理写操作已落审计日志', Number(n) > 0, `admin_audit=${n}`)
  }

  console.log('[8] 列表页服务端取数（/contests 的 SSR HTML 应直接含标题）')
  {
    const title = `ssr-${Date.now()}`
    await ensureCsrf()
    const mk = await req('POST', '/api/contests', {
      headers: { 'x-csrf-token': csrf() },
      body: {
        title,
        description: 'runtime smoke 用临时竞赛，可删除',
        type: 'OI',
        startTime: new Date(Date.now() + 3600_000).toISOString(),
        endTime: new Date(Date.now() + 7200_000).toISOString(),
        isPublic: true,
      },
    })
    assert('创建竞赛', mk.status < 400, `status=${mk.status} ${mk.text.slice(0, 120)}`)

    const res = await fetch(BASE + '/contests', {
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    })
    const html = await res.text()
    assert('SSR HTML 直接包含竞赛标题', html.includes(title), `html=${html.length}B`)
  }

  console.log('[9] 写接口 schema：类型不符 → 400 而不是 500')
  {
    await ensureCsrf()
    const ann = await req('POST', '/api/admin/announcements', {
      headers: { 'x-csrf-token': csrf() },
      body: { title: 123, content: 'x' },
    })
    assert('公告 title 传数字 → 400', ann.status === 400 && ann.json?.code === 'VALIDATION',
      `status=${ann.status} code=${ann.json?.code}`)

    const tr = await req('POST', '/api/trainings', {
      headers: { 'x-csrf-token': csrf() },
      body: { title: 123, description: 'x' },
    })
    assert('题单 title 传数字 → 400', tr.status === 400 && tr.json?.code === 'VALIDATION',
      `status=${tr.status} code=${tr.json?.code}`)
  }

  console.log('[10] 表单 a11y：label 与控件已关联')
  {
    const res = await fetch(BASE + '/settings?tab=preferences', {
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    })
    const html = await res.text()
    assert('设置页 200', res.status === 200, `status=${res.status}`)
    assert('通知开关有 id + label[for]', /id="notif-[a-zA-Z-]+"/.test(html) && /<label[^>]+for="notif-/.test(html))
    assert('默认语言下拉有 for 关联', /<label[^>]+for="default-code-language"/.test(html))
  }

  return finish()
}

function finish() {
  console.log(`\n== ${checks - failures}/${checks} 通过，失败 ${failures} ==\n`)
  process.exitCode = failures > 0 ? 1 : 0
}

main().catch((e) => { console.error('SMOKE CRASHED:', e); process.exit(1) })
