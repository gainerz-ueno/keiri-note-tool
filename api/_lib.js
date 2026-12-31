// 共通処理（サーバー側だけで動く。鍵は環境変数から読み、画面には一切返さない）
// Cloudflare 版：データは D1（env.DB）、資料は R2（env.DOCS）。worker.js が globalThis.__env に入れる。
import * as D from '../db.js';
const env = () => globalThis.__env;

export function need(name) {
  const v = process.env[name];
  if (!v) throw new HttpError(500, `環境変数 ${name} が未設定です`);
  return v;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function http(method, url, { headers = {}, form, json, body, raw = false, timeout = 60000 } = {}) {
  const h = { ...headers };
  let b = body;
  if (form) { b = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
  if (json !== undefined) { b = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { method, headers: h, body: b, signal: ctl.signal });
    if (!r.ok) {
      const txt = (await r.text()).slice(0, 300);
      throw new Error(`${r.status} ${url.split('?')[0]} ${txt}`);
    }
    if (raw) return Buffer.from(await r.arrayBuffer());
    const txt = await r.text();
    return txt ? JSON.parse(txt) : {};
  } finally { clearTimeout(t); }
}

// ---- D1（権限は呼ぶ前に必ず確かめる） ----
export async function sbSelect(table, query = '') {
  return (await D.select(env().DB, D.fromPostgrest(table, query))).data;
}
export async function sbUpsert(table, rows, onConflict) {
  if (!rows.length) return;
  await D.upsert(env().DB, table, rows, onConflict);
}
export async function sbPatch(table, query, row) {
  const q = D.fromPostgrest(table, query);
  await D.update(env().DB, table, q.filters, row);
}
export async function sbInsertIgnore(table, rows, onConflict) {
  if (!rows.length) return;
  await D.upsert(env().DB, table, rows, onConflict, { ignore: true });
}
export async function sbUpload(path, buf, contentType) {
  if (await env().DOCS.head(path)) throw new Error('同じ名前の資料がすでにあります');
  await env().DOCS.put(path, buf, { httpMetadata: { contentType: contentType || 'application/octet-stream' } });
}
export async function sbGetFile(path) {
  const o = await env().DOCS.get(path);
  return o ? Buffer.from(await o.arrayBuffer()) : null;
}
export async function getToken(name, fallbackEnv) {
  const r = await sbSelect('integration_tokens', `name=eq.${encodeURIComponent(name)}&select=value`);
  return (r[0] && r[0].value) || (fallbackEnv ? process.env[fallbackEnv] : null);
}
export async function setToken(name, value) {
  await sbUpsert('integration_tokens', [{ name, value, updated_at: new Date().toISOString() }], 'name');
}
export async function markSync(kind, info) {
  await sbUpsert('sync_status', [{ kind, at: new Date().toISOString(), info }], 'kind');
}
export async function logActivity(actor, data) {
  try { await D.insert(env().DB, 'activity_log', { actor, data }); } catch (e) { /* 記録失敗は本処理を止めない */ }
}

// ---- 呼び出し元の確認 ----
// 入口は Cloudflare Access（Google でログイン）。worker.js が札を確かめて req.accessEmail に入れる
export async function requireUser(req, role = 'owner') {
  const email = req.accessEmail;
  if (!email) throw new HttpError(401, 'ログインが必要です');
  // 社員の権限（members）を先に見る。無効（active=0）の人は通さない。members に無ければ前からの app_users
  const m = await sbSelect('members', `email=eq.${encodeURIComponent(email)}&select=role,active`).catch(() => []);   // 表が無い D1 でも前からの app_users で通す
  const rows = m[0] ? (m[0].active ? m : []) : await sbSelect('app_users', `email=eq.${encodeURIComponent(email)}&select=role`);
  if (!rows[0] || (role === 'owner' && rows[0].role !== 'owner')) throw new HttpError(403, '権限がありません');
  return { id: email, email, role: rows[0].role };
}

export function requireCron(req) {
  const secret = need('CRON_SECRET');
  if ((req.headers.authorization || '') !== `Bearer ${secret}`) throw new HttpError(401, 'unauthorized');
}

export function sameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin && new URL(origin).host !== host) throw new HttpError(403, 'forbidden');
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function checkDate(v) {
  if (!v || !DATE_RE.test(v) || isNaN(Date.parse(v))) throw new HttpError(400, '日付の形式が正しくありません');
  return v;
}
export const todayJST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

export function send(res, status, obj) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(JSON.stringify(obj));
}
