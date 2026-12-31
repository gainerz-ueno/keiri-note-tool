// D1 で、Supabase（PostgREST）と同じ形の読み書きをする部品。画面（/api/db）とサーバーの処理（api/_lib.js）の両方が使う。
// 表と列の名前は決まった物だけ通す（SQLに外からの文字を入れない）。

export const TABLES = {
  app_users: ['user_id', 'email', 'role', 'created_at'],
  settings: ['key', 'value'],
  months: ['ym', 'sales', 'ordinary', 'net', 'status'],
  entries: ['id', 'date', 'ym', 'item', 'part', 'title', 'detail', 'journals', 'status', 'decided_by', 'decided_at', 'from_proposal'],
  proposals: ['id', 'date', 'ym', 'item', 'part', 'title', 'detail', 'proposal', 'journals', 'status', 'comment', 'decided_by', 'decided_at'],
  issues: ['id', 'item', 'title', 'detail', 'status', 'created_at', 'resolved_at', 'resolution'],
  chats: ['id', 'item', 'sender', 'text', 'created_at'],
  rules: ['id', 'part', 'text'],
  recon: ['name', 'source', 'balance', 'status', 'as_of'],
  advice: ['id', 'date', 'title', 'body'],
  invoices: ['id', 'date', 'source', 'vendor', 'amount', 'regno', 'status', 'journal', 'subject', 'files', 'ext_id'],
  files: ['path', 'item', 'sub', 'name', 'size', 'uploaded_at', 'status', 'processed_at', 'note', 'reading', 'orig_path'],
  sync_status: ['kind', 'at', 'info'],
  autobook_runs: ['at', 'info', 'plan', 'review', 'result'],
  mf_journals: ['id', 'number', 'date', 'remarks', 'data'],
  integration_tokens: ['name', 'value', 'updated_at'],
  activity_log: ['id', 'at', 'actor', 'data'],
  members: ['email', 'role', 'name', 'active', 'created_at', 'updated_at'],
  journal_lines: ['id', 'entry_id', 'slip', 'line', 'date', 'debit_account', 'debit_sub', 'debit_tax', 'debit_amount', 'debit_tax_amount', 'credit_account', 'credit_sub', 'credit_tax', 'credit_amount', 'credit_tax_amount', 'partner', 'memo', 'created_at'],
}
// jsonb だった列（文字列で持ち、出し入れのときに変換する）
const JSONCOL = { settings: ['value'], files: ['reading'], invoices: ['files'], sync_status: ['info'], mf_journals: ['data'], activity_log: ['data'] }
// 自動で番号が付く表（insert で主キーを返す）
export const PK = { autobook_runs: 'at', app_users: 'user_id', settings: 'key', months: 'ym', entries: 'id', proposals: 'id', issues: 'id', chats: 'id', rules: 'id', recon: 'name', advice: 'id', invoices: 'id', files: 'path', sync_status: 'kind', mf_journals: 'id', integration_tokens: 'name', activity_log: 'id', members: 'email', journal_lines: 'id' }

export class DbError extends Error { constructor(m, status = 400) { super(m); this.status = status } }

const isJson = (t, c) => (JSONCOL[t] || []).includes(c)
function col(t, c) { if (!TABLES[t] || !TABLES[t].includes(c)) throw new DbError(`列 ${t}.${c} はありません`); return c }
function table(t) { if (!TABLES[t]) throw new DbError(`表 ${t} はありません`); return t }
const KEY_RE = /^[A-Za-z0-9_]{1,60}$/

// 列の指定（PostgREST の select）。 "a,b" / "*" / "別名:列->キー"（JSONのまま）/ "別名:列->>キー"（文字）
function parseCols(t, s) {
  const out = []
  for (let part of String(s || '*').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (part === '*') { for (const c of TABLES[t]) out.push({ sql: `"${c}"`, as: c, json: isJson(t, c) }); continue }
    let as = null
    const m = part.match(/^([A-Za-z0-9_]+):(.+)$/)
    if (m) { as = m[1]; part = m[2] }
    const j = part.match(/^([A-Za-z0-9_]+)(->>?)([A-Za-z0-9_]+)$/)
    if (j) {
      const c = col(t, j[1]); if (!isJson(t, c) || !KEY_RE.test(j[3])) throw new DbError('列の指定が正しくありません')
      const text = j[2] === '->>'
      out.push({ sql: text ? `json_extract("${c}", '$.${j[3]}')` : `json_extract("${c}", '$.${j[3]}')`, as: as || j[3], json: !text, rawjson: !text })
    } else {
      const c = col(t, part)
      out.push({ sql: `"${c}"`, as: as || c, json: isJson(t, c) })
    }
  }
  for (const o of out) if (!KEY_RE.test(o.as)) throw new DbError('列の別名が正しくありません')
  return out
}

// 絞り込み [列, 演算, 値]：eq / neq / gte / lte / gt / lt / in / is（null） / notis（null）
function where(t, filters, args) {
  const w = []
  for (const [c0, op, v] of filters || []) {
    const c = `"${col(t, c0)}"`
    if (op === 'eq') { w.push(`${c} = ?`); args.push(v) }
    else if (op === 'neq') { w.push(`${c} <> ?`); args.push(v) }
    else if (op === 'gte') { w.push(`${c} >= ?`); args.push(v) }
    else if (op === 'lte') { w.push(`${c} <= ?`); args.push(v) }
    else if (op === 'gt') { w.push(`${c} > ?`); args.push(v) }
    else if (op === 'lt') { w.push(`${c} < ?`); args.push(v) }
    else if (op === 'in') { const a = Array.isArray(v) ? v : []; if (!a.length) { w.push('0'); continue } w.push(`${c} in (${a.map(() => '?').join(',')})`); args.push(...a) }
    else if (op === 'is') { w.push(`${c} is null`) }
    else if (op === 'notis') { w.push(`${c} is not null`) }
    else throw new DbError(`絞り込み ${op} は使えません`)
  }
  return w.length ? ' where ' + w.join(' and ') : ''
}

function outRow(t, cols, r) {
  const o = {}
  for (const c of cols) {
    let v = r[c.as]
    if (c.json && typeof v === 'string') { try { v = JSON.parse(v) } catch { /* そのまま */ } }
    o[c.as] = v === undefined ? null : v
  }
  return o
}
function inVal(t, c, v) {
  if (v === undefined) return null
  if (isJson(t, c)) return v == null ? null : JSON.stringify(v)
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v !== null && typeof v === 'object') return JSON.stringify(v)
  return v
}

export async function select(db, q) {
  const t = table(q.table), cols = parseCols(t, q.cols), args = []
  const w = where(t, q.filters, args)
  if (q.count) {
    const c = await db.prepare(`select count(*) as n from "${t}"${w}`).bind(...args).first()
    if (q.head) return { data: null, count: c.n }
    var count = c.n
  }
  let sql = `select ${cols.map((c) => `${c.sql} as "${c.as}"`).join(', ')} from "${t}"${w}`
  if (q.order) { const os = Array.isArray(q.order) ? q.order : [q.order]; sql += ' order by ' + os.map((o) => `"${col(t, o.col)}" ${o.asc === false ? 'desc' : 'asc'}`).join(', ') }
  const lim = Math.min(Math.max(parseInt(q.limit ?? 1000, 10) || 1000, 1), 5000), off = Math.max(parseInt(q.offset ?? 0, 10) || 0, 0)
  sql += ` limit ${lim} offset ${off}`
  const r = await db.prepare(sql).bind(...args).all()
  return { data: r.results.map((x) => outRow(t, cols, x)), count }
}

export async function insert(db, t, rows, { returning } = {}) {
  table(t)
  const list = Array.isArray(rows) ? rows : [rows], out = []
  for (const row of list) {
    const ks = Object.keys(row).map((k) => col(t, k))
    const sql = `insert into "${t}" (${ks.map((k) => `"${k}"`).join(',')}) values (${ks.map(() => '?').join(',')})` + (returning ? ` returning "${col(t, returning)}"` : '')
    const st = db.prepare(sql).bind(...ks.map((k) => inVal(t, k, row[k])))
    if (returning) out.push(await st.first()); else await st.run()
  }
  return out
}

// upsert：onConflict の列がぶつかったら、渡した列だけ上書きする（ignore=true なら何もしない）
export async function upsert(db, t, rows, onConflict, { ignore = false } = {}) {
  table(t)
  const list = Array.isArray(rows) ? rows : [rows]
  const oc = String(onConflict || PK[t]).split(',').map((c) => col(t, c.trim()))
  const stmts = []
  for (const row of list) {
    const ks = Object.keys(row).map((k) => col(t, k))
    const upd = ks.filter((k) => !oc.includes(k))
    const tail = ignore || !upd.length ? ' do nothing' : ' do update set ' + upd.map((k) => `"${k}" = excluded."${k}"`).join(', ')
    stmts.push(db.prepare(`insert into "${t}" (${ks.map((k) => `"${k}"`).join(',')}) values (${ks.map(() => '?').join(',')}) on conflict (${oc.map((k) => `"${k}"`).join(',')})${tail}`).bind(...ks.map((k) => inVal(t, k, row[k]))))
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50))
}

export async function update(db, t, filters, values) {
  table(t)
  if (!filters || !filters.length) throw new DbError('絞り込みのない書き換えはできません')
  const ks = Object.keys(values).map((k) => col(t, k)), args = ks.map((k) => inVal(t, k, values[k]))
  const w = where(t, filters, args)
  await db.prepare(`update "${t}" set ${ks.map((k) => `"${k}" = ?`).join(', ')}${w}`).bind(...args).run()
}

// PostgREST の問い合わせ文字列（例 "path=eq.x&select=a,b&limit=10"）を、上の select の形にする
export function fromPostgrest(t, qs) {
  const q = { table: t, filters: [] }
  for (const part of String(qs || '').split('&').filter(Boolean)) {
    const i = part.indexOf('='); const k = decodeURIComponent(part.slice(0, i)); const v = decodeURIComponent(part.slice(i + 1))
    if (k === 'select') q.cols = v
    else if (k === 'limit') q.limit = v
    else if (k === 'offset') q.offset = v
    else if (k === 'order') q.order = v.split(',').map((o) => { const [c, d] = o.split('.'); return { col: c, asc: d !== 'desc' } })
    else {
      const m = v.match(/^(not\.)?([a-z]+)\.(.*)$/s)
      if (!m) throw new DbError('問い合わせの形が正しくありません')
      const [, not, op, val] = m
      if (op === 'is') q.filters.push([k, not ? 'notis' : 'is'])
      else if (op === 'in') q.filters.push([k, 'in', val.replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, ''))])
      else if (!not) q.filters.push([k, op, val])
      else throw new DbError('問い合わせの形が正しくありません')
    }
  }
  return q
}
