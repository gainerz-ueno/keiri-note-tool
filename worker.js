// 経理ノート（Cloudflare 版）。画面＝public/、データ＝D1（DB）、資料＝R2（DOCS）。
// 入口は Cloudflare Access（Google でログイン）。ここでも Access の札を確かめ、登録メンバー（app_users）だけ通す。
// 閲覧＝登録メンバー、書き込み＝owner、削除はだれにもさせない（Supabase 版の RLS と同じ決まり）。
import * as D from './db.js'
import { HttpError } from './api/_lib.js'
import readH from './api/read.js'
import syncH from './api/sync.js'
import tokenH from './api/token.js'
import aiH from './api/ai.js'
import { runCron } from './api/cron.js'

const enc = new TextEncoder()

// ---- Cloudflare Access の札を確かめる ----
let certCache = { at: 0, keys: [] }
function b64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/')
  while (s.length % 4) s += '='
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
}
async function accessKeys(team) {
  if (Date.now() - certCache.at < 3600000 && certCache.keys.length) return certCache.keys
  const res = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`)
  const b = await res.json()
  certCache = { at: Date.now(), keys: b.keys ?? [] }
  return certCache.keys
}
async function accessEmail(env, req) {
  if (env.DEV_EMAIL && env.DEV_LOCAL === '1') return env.DEV_EMAIL   // 手元の試験だけ（本番の設定には入れない）
  // ログインの入口（Cloudflare Access）の チーム名と AUD：設定に入っていればそれを使う。
  // 入っていなければ、入れた直後の最初のログインで、Cloudflare の署名を確かめたうえで覚える（導入する会社が値を写す手間をなくす）
  let team = env.ACCESS_TEAM || '', audWant = env.ACCESS_AUD || '', learn = false
  if (!team || !audWant) {
    const row = await env.DB.prepare("select value from settings where key = 'access_pin'").first().catch(() => null)
    const pin = row ? (() => { try { return JSON.parse(row.value) } catch { return null } })() : null
    if (pin && pin.team && pin.aud) { team = pin.team; audWant = pin.aud } else learn = true
  }
  const token = req.headers.get('Cf-Access-Jwt-Assertion') ?? (req.headers.get('Cookie') ?? '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  if (!token) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  let head, body
  try {
    head = JSON.parse(new TextDecoder().decode(b64url(parts[0])))
    body = JSON.parse(new TextDecoder().decode(b64url(parts[1])))
  } catch { return null }
  if (head.alg !== 'RS256') return null
  if (learn) {
    const m = String(body.iss || '').match(/^https:\/\/([a-z0-9-]{1,63})\.cloudflareaccess\.com$/)
    if (!m) return null
    team = m[1]; audWant = Array.isArray(body.aud) ? String(body.aud[0] || '') : String(body.aud || '')
    if (!/^[0-9a-f]{64}$/.test(audWant)) return null
  }
  const jwk = (await accessKeys(team)).find((k) => k.kid === head.kid)
  if (!jwk) return null
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), enc.encode(parts[0] + '.' + parts[1])))) return null
  const now = Math.floor(Date.now() / 1000)
  const aud = Array.isArray(body.aud) ? body.aud : [body.aud]
  if (!aud.includes(audWant) || (body.exp && body.exp < now)) return null
  if (body.iss !== `https://${team}.cloudflareaccess.com`) return null
  const email = String(body.email ?? '').toLowerCase() || null
  // 入口を覚えるのは、入れるときに決めた責任者（OWNER_EMAIL）本人がログインしたときだけ（ほかの人の Access から先に入られて乗っ取られるのを防ぐ）
  if (learn) {
    const owner = String(env.OWNER_EMAIL || '').trim().toLowerCase()
    if (!owner || email !== owner) return null
    await env.DB.prepare("insert into settings (key, value) values ('access_pin', ?) on conflict(key) do nothing").bind(JSON.stringify({ team, aud: audWant })).run()
  }
  return email
}

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })

// 社員の権限（members）を先に見る。無効にした人は通さない。members に無い人は前からの app_users（owner／viewer）の権限
async function member(env, email) {   // env.OWNER_EMAIL：入れるときに決める責任者のメールアドレス
  if (!email) throw new HttpError(401, 'ログインが必要です')
  // members の表がまだ無い D1（表を足す前）でも、前からの app_users で通す
  const m = await env.DB.prepare('select email, role, name, active from members where email = ?').bind(email).first().catch(() => null)
  if (m) {
    if (!m.active) throw new HttpError(403, 'この経理ノートを使う権限がありません（無効になっています）')
    return { email: m.email, role: m.role, name: m.name || '' }
  }
  const r = await env.DB.prepare('select user_id, email, role from app_users where email = ?').bind(email).first()
  if (!r) {
    // 入れたばかりで誰も登録されていなければ、最初にログインした人を「全部できる人」にする（入口の Access を通った人だけがここに来る）
    const cnt = await env.DB.prepare('select (select count(*) from members) + (select count(*) from app_users) as n').first().catch(() => null)
    if (cnt && Number(cnt.n) === 0 && email === String(env.OWNER_EMAIL || '').trim().toLowerCase()) {   // 最初の責任者は、入れるときに決めたメールアドレスの人だけ
      await env.DB.prepare("insert into members (email, role, name, active) values (?, 'owner', '', 1)").bind(email).run()
      return { email, role: 'owner', name: '' }
    }
    throw new HttpError(403, 'この経理ノートを使う権限がありません')
  }
  return { email: r.email, role: r.role, name: '' }
}
function sameOrigin(req) {
  const o = req.headers.get('Origin')
  if (o && new URL(o).host !== new URL(req.url).host) throw new HttpError(403, 'forbidden')
}

// ---- 画面からの読み書き（Supabase の sb.from(...) の代わり） ----
// 権限：owner＝全部（app_users は不可）／approver＝処理案の承認（proposals・entries・journal_lines・chats・activity_log）
//       staff＝資料を上げるだけ（files・activity_log の追加。見られるのは会社の基本設定と資料の一覧だけ）／viewer＝見るだけ
const NO_READ = new Set(['integration_tokens'])
const STAFF_READ = new Set(['settings', 'files', 'members', 'app_users'])
const STAFF_SETTINGS = ['setup_done', 'company', 'company_alias', 'fy_end_month', 'boss', 'soft', 'banks', 'cards', 'loans']
const WRITE = {
  approver: { proposals: ['upsert', 'update'], entries: ['insert', 'upsert'], journal_lines: ['insert', 'upsert'], chats: ['insert'], activity_log: ['insert'] },
  staff: { files: ['insert'], activity_log: ['insert'] },
}
const ROLES = new Set(['owner', 'approver', 'staff', 'viewer'])
const EMAIL_RE = /^[^\s@,;<>"']{1,100}@[A-Za-z0-9.-]{1,100}\.[A-Za-z]{2,}$/
function checkMembers(rows, me) {
  const list = Array.isArray(rows) ? rows : [rows]
  if (!list.length || list.length > 50) throw new HttpError(400, '一度に登録できるのは50人までです')
  return list.map((r) => {
    const email = String(r.email || '').trim().toLowerCase()
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'メールアドレスの形が正しくありません')
    const role = String(r.role || '')
    if (!ROLES.has(role)) throw new HttpError(400, '権限の種類が正しくありません')
    const active = r.active === undefined ? 1 : (r.active === true || r.active === 1 || r.active === '1') ? 1 : 0
    const name = r.name == null ? null : String(r.name).trim().slice(0, 40)
    if (email === me.email && (role !== 'owner' || !active)) throw new HttpError(400, '自分の権限は下げられません（ほかの owner に頼んでください）')
    return { email, role, name, active, updated_at: new Date().toISOString() }
  })
}
async function dbApi(env, req, me) {
  const q = await req.json()
  const t = String(q.table || '')
  if (!D.TABLES[t] || NO_READ.has(t)) throw new HttpError(403, 'この表は使えません')
  if (q.op === 'select') {
    if (me.role === 'staff' && !STAFF_READ.has(t)) throw new HttpError(403, 'この表を見る権限がありません')
    if (t === 'app_users') q.filters = [...(q.filters || []), ['email', 'eq', me.email]]   // 自分の行だけ
    if (t === 'members' && me.role !== 'owner') q.filters = [...(q.filters || []), ['email', 'eq', me.email]]
    if (t === 'settings' && me.role === 'staff') q.filters = [...(q.filters || []), ['key', 'in', STAFF_SETTINGS]]
    return D.select(env.DB, q)
  }
  sameOrigin(req)
  if (t === 'app_users') throw new HttpError(403, 'この表は書き換えられません')
  if (t === 'members') {
    if (me.role !== 'owner') throw new HttpError(403, '社員の登録は owner だけができます')
    if (q.op !== 'upsert') throw new HttpError(400, 'この操作はできません')   // 消さずに active=0 にする
    await D.upsert(env.DB, 'members', checkMembers(q.rows, me), 'email')
    return { data: null }
  }
  if (me.role !== 'owner') {
    const ok = (WRITE[me.role] || {})[t] || []
    if (!ok.includes(q.op)) throw new HttpError(403, '書き込みの権限がありません')
  }
  if (q.op === 'insert') return { data: await D.insert(env.DB, t, q.rows, { returning: q.returning }) }
  if (q.op === 'upsert') { await D.upsert(env.DB, t, q.rows, q.onConflict, { ignore: !!q.ignore }); return { data: null } }
  if (q.op === 'update') { await D.update(env.DB, t, q.filters, q.values); return { data: null } }
  throw new HttpError(400, 'この操作はできません')   // 削除はさせない
}

// ---- 資料（R2） ----
const PATH_OK = (p) => typeof p === 'string' && p.length < 300 && !p.includes('..') && !p.startsWith('/') && /^[\w\-./()\u3000-\u9fff\uff00-\uffef ]+$/.test(p)
async function fileApi(env, req, me, url) {
  const path = url.searchParams.get('path') || ''
  if (!PATH_OK(path)) throw new HttpError(400, '資料の場所が正しくありません')
  if (req.method === 'GET') {
    const o = await env.DOCS.get(path)
    if (!o) throw new HttpError(404, '資料が見つかりません')
    return new Response(o.body, { headers: { 'Content-Type': o.httpMetadata?.contentType || 'application/octet-stream', 'Cache-Control': 'private, max-age=300' } })
  }
  if (req.method === 'POST') {
    sameOrigin(req)
    if (!['owner', 'approver', 'staff'].includes(me.role)) throw new HttpError(403, '資料を上げる権限がありません')
    if (await env.DOCS.head(path)) throw new HttpError(409, '同じ名前の資料がすでにあります')
    const len = Number(req.headers.get('Content-Length') || 0)
    if (len > 52428800) throw new HttpError(413, '50MBまでの資料にしてください')
    await env.DOCS.put(path, req.body, { httpMetadata: { contentType: req.headers.get('Content-Type') || 'application/octet-stream' } })
    return json(200, { ok: true })
  }
  throw new HttpError(405, 'method not allowed')
}

// ---- Vercel の形で書かれた処理（api/*.js）をそのまま動かす ----
async function legacy(handler, req, url, email) {
  const headers = {}
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
  headers.host = url.host
  let body
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const txt = await req.text()
    try { body = txt ? JSON.parse(txt) : {} } catch { body = {} }
  }
  const r = { method: req.method, headers, query: Object.fromEntries(url.searchParams), body, accessEmail: email }
  let status = 200, outBody = '', h = {}
  const res = {
    status(s) { status = s; return res },
    setHeader(k, v) { h[k] = v; return res },
    send(b) { outBody = b; return res },
  }
  await handler(r, res)
  return new Response(outBody, { status, headers: h })
}

export default {
  async fetch(req, env, ctx) {
    globalThis.__env = env
    const url = new URL(req.url)
    const p = url.pathname
    if (!p.startsWith('/api/')) return env.ASSETS.fetch(req)
    try {
      if (p === '/api/ai') return legacy(aiH, req, url, null)        // 合言葉で使う窓口（担当のAI用）。ログインの代わりに合言葉を確かめる
      const email = await accessEmail(env, req)
      if (p === '/api/me') { const me = await member(env, email); return json(200, { email: me.email, role: me.role, name: me.name }) }
      if (p === '/api/db' && req.method === 'POST') { const me = await member(env, email); return json(200, await dbApi(env, req, me)) }
      if (p === '/api/file') { const me = await member(env, email); return await fileApi(env, req, me, url) }
      if (p === '/api/read') return legacy(readH, req, url, email)
      if (p === '/api/sync') return legacy(syncH, req, url, email)
      if (p === '/api/token') return legacy(tokenH, req, url, email)
      return json(404, { error: 'not found' })
    } catch (e) {
      const st = e.status || 500
      if (st >= 500) console.error(String(e && e.stack || e).slice(0, 500))
      return json(st, { error: st < 500 ? e.message : '処理できませんでした' })
    }
  },
  // 毎朝6時（日本時間）に自動で取り込む
  async scheduled(ev, env, ctx) {
    globalThis.__env = env
    ctx.waitUntil(runCron())
  },
}
