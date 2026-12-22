// Production server for the proxy trade dashboard: a login page, the built app (dist/), and a signer for one
// server-held key (SIGNER_SEED, e.g. the relay's gateway key) so the app can trade as that proxy without a
// browser extension. The key's secret never leaves this process. It signs only trades: proxy.proxy wrapping
// a SubtensorModule stake buy/sell, and the MEV Shield wrapper (mevShield.submitEncrypted). Everything else
// (transfers, proxy changes, other calls, raw messages) is refused.
//
// Env: PORT (3010), SIGNAL_USER, SIGNAL_PASSWORD, SESSION_SECRET, SIGNER_SEED, SIGNER_NAME, RPC_URL.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApiPromise, WsProvider } from '@polkadot/api'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const PORT = Number(process.env.PORT ?? 3010)
const USER = process.env.SIGNAL_USER ?? ''
const PASSWORD = process.env.SIGNAL_PASSWORD ?? ''
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex')
const RPC_URL = process.env.RPC_URL ?? 'wss://entrypoint-finney.opentensor.ai:443'
const SESSION_DAYS = 30
const COOKIE = 'signal_session'
if (!PASSWORD) throw new Error('Set SIGNAL_PASSWORD')

// ---- signer -------------------------------------------------------------------------------------------
await cryptoWaitReady()
const pair = process.env.SIGNER_SEED ? new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromUri(process.env.SIGNER_SEED.trim()) : null
const SIGNER_NAME = process.env.SIGNER_NAME ?? 'Gateway key'
let apiPromise = null
function chainApi() {
  apiPromise ??= ApiPromise.create({ provider: new WsProvider(RPC_URL), noInitWarn: true }).catch((error) => { apiPromise = null; throw error })
  return apiPromise
}

const STAKE_CALLS = new Set(['addStake', 'addStakeLimit', 'removeStake', 'removeStakeLimit'])

/** Why this payload may not be signed, or null when it is a trade. */
function refusal(api, payload) {
  if (!payload || typeof payload !== 'object') return 'No payload.'
  if (String(payload.address) !== pair.address) return 'The payload is not for the server key.'
  if (String(payload.genesisHash) !== api.genesisHash.toHex()) return 'Only Finney mainnet is supported with the server key.'
  if (Number(payload.specVersion) !== api.runtimeVersion.specVersion.toNumber()) return 'The chain was upgraded: reload the page.'
  let call
  try { call = api.registry.createType('Call', payload.method) } catch { return 'The call could not be decoded.' }
  if (call.section === 'mevShield' && call.method === 'submitEncrypted') return null
  if (call.section === 'proxy' && call.method === 'proxy') {
    const inner = call.args[2]
    if (inner?.section === 'subtensorModule' && STAKE_CALLS.has(inner.method)) return null
    return `The server key signs only stake trades, not ${inner?.section}.${inner?.method}.`
  }
  return `The server key signs only trades, not ${call.section}.${call.method}.`
}

// ---- sessions and login ---------------------------------------------------------------------------------
const sign = (value) => createHmac('sha256', SECRET).update(value).digest('base64url')
const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y) }
function sessionOk(req) {
  const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
  if (!raw) return false
  const [expires, mac] = raw.split('.')
  return !!expires && !!mac && Number(expires) > Date.now() && same(mac, sign(expires))
}
const failures = new Map() // address -> { count, until }
const clientIp = (req) => String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? '')

const LOGIN_PAGE = (error = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Bittensor Proxy Dashboard</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e6e6e6;font:15px system-ui,sans-serif}
form{width:300px;padding:28px;border:1px solid #2a2f3a;border-radius:12px;background:#161a22;display:grid;gap:12px}
h1{margin:0 0 4px;font-size:18px}label{display:grid;gap:4px;font-size:13px;color:#a9b0bf}
input{padding:9px 10px;border-radius:8px;border:1px solid #2f3542;background:#0f1115;color:#e6e6e6;font-size:15px}
button{padding:10px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-size:15px;cursor:pointer}.err{color:#f87171;font-size:13px;margin:0}</style></head>
<body><form method="post" action="/login"><h1>Sign in</h1>${error ? `<p class="err">${error}</p>` : ''}
<label>User<input name="user" autocomplete="username" autofocus></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">Sign in</button></form></body></html>`

// ---- http -----------------------------------------------------------------------------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.woff2': 'font/woff2' }
const send = (res, status, body, type = 'application/json', headers = {}) => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers })
  res.end(type === 'application/json' ? JSON.stringify(body) : body)
}
async function body(req, limit = 64_000) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function serveStatic(req, res) {
  const url = new URL(req.url, 'http://x')
  let file = path.join(ROOT, path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ''))
  if (!file.startsWith(ROOT)) return send(res, 404, 'Not found', 'text/plain')
  try { if (!(await stat(file)).isFile()) file = path.join(ROOT, 'index.html') } catch { file = path.join(ROOT, 'index.html') }
  const data = await readFile(file)
  const hashed = file.includes(`${path.sep}assets${path.sep}`)
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-store' })
  res.end(data)
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/favicon.svg') return serveStatic(req, res)
    if (url.pathname === '/login' && req.method === 'GET') return send(res, 200, LOGIN_PAGE(), 'text/html; charset=utf-8')
    if (url.pathname === '/login' && req.method === 'POST') {
      const ip = clientIp(req)
      const f = failures.get(ip)
      if (f && f.count >= 5 && f.until > Date.now()) return send(res, 429, LOGIN_PAGE('Too many attempts. Try again in 15 minutes.'), 'text/html; charset=utf-8')
      const form = new URLSearchParams(await body(req, 4_000))
      if ((!USER || same(form.get('user') ?? '', USER)) && same(form.get('password') ?? '', PASSWORD)) {
        failures.delete(ip)
        const expires = String(Date.now() + SESSION_DAYS * 86_400_000)
        return send(res, 303, '', 'text/plain', { Location: '/', 'Set-Cookie': `${COOKIE}=${expires}.${sign(expires)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86_400}` })
      }
      failures.set(ip, { count: (f && f.until > Date.now() ? f.count : 0) + 1, until: Date.now() + 15 * 60_000 })
      return send(res, 401, LOGIN_PAGE('Wrong user or password.'), 'text/html; charset=utf-8')
    }
    if (url.pathname === '/logout') return send(res, 303, '', 'text/plain', { Location: '/login', 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` })

    if (!sessionOk(req)) {
      if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'Sign in again.' })
      return send(res, 303, '', 'text/plain', { Location: '/login' })
    }

    if (url.pathname === '/api/key' && req.method === 'GET') {
      return pair ? send(res, 200, { address: pair.address, name: SIGNER_NAME }) : send(res, 404, { error: 'No server key configured.' })
    }
    if (url.pathname === '/api/sign' && req.method === 'POST') {
      if (!pair) return send(res, 404, { error: 'No server key configured.' })
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'JSON only.' })
      const { payload } = JSON.parse(await body(req))
      const api = await chainApi()
      const why = refusal(api, payload)
      if (why) { console.log(`[sign] refused: ${why}`); return send(res, 403, { error: why }) }
      const { signature } = api.registry.createType('ExtrinsicPayload', payload, { version: payload.version }).sign(pair)
      const call = api.registry.createType('Call', payload.method)
      console.log(`[sign] ${call.section}.${call.method}${call.method === 'proxy' ? ` -> ${call.args[2].section}.${call.args[2].method} for ${call.args[0].toString()}` : ''} nonce ${Number(payload.nonce)}`)
      return send(res, 200, { id: 1, signature })
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found.' })
    return serveStatic(req, res)
  } catch (error) {
    console.error(error)
    if (!res.headersSent) send(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}).listen(PORT, '127.0.0.1', () => console.log(`signal on 127.0.0.1:${PORT}${pair ? `, server key ${pair.address}` : ', no server key'}`))
