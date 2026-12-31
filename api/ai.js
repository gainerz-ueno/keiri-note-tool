// Claude（経理担当）がパソコンなしでデータを読むための窓口。
// 合言葉そのものはコードに置かず、照合用のハッシュだけを置く。削除はできない。
import crypto from 'node:crypto';
import { sbSelect, sbUpsert, sbPatch, sbUpload, sbGetFile, send, HttpError, http, need, logActivity } from './_lib.js';

const HASH = String(process.env.AI_FULL_TOKEN_SHA256 || '');   // AIの全権の合言葉の SHA-256（使う会社が自分で設定。無ければ使えない）
// 読むだけの合言葉（POSTは不可）
const READ_HASH = String(process.env.AI_READ_TOKEN_SHA256 || '');   // AIに読ませる合言葉の SHA-256（使う会社が自分で設定。無ければ使えない）
// 読む＋マネーフォワードの仕訳の書き込みだけの合言葉（全権とは別）
const WRITE_HASH = String(process.env.AI_WRITE_TOKEN_SHA256 || '');   // AIに書かせる合言葉の SHA-256（同上）
const TABLES = {
  mf_journals: 'id,number,date,remarks,data', months: '*', entries: '*', proposals: '*', issues: '*', rules: '*',
  recon: '*', advice: '*', invoices: '*', files: 'path,item,sub,name,size,uploaded_at,status,processed_at,note,orig_path',
  sync_status: '*', chats: '*', activity_log: '*', settings: '*',
};

export default async function handler(req, res) {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    const tok = String(req.headers['x-ai-token'] || '');
    const h = crypto.createHash('sha256').update(tok).digest('hex');
    const full = !!tok && /^[0-9a-f]{64}$/.test(HASH) && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(HASH));
    const readOnly = !!tok && /^[0-9a-f]{64}$/.test(READ_HASH) && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(READ_HASH));
    const writer = !!tok && /^[0-9a-f]{64}$/.test(WRITE_HASH) && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(WRITE_HASH));
    if (!full && !readOnly && !writer) throw new HttpError(401, 'unauthorized');
    if (readOnly && req.method !== 'GET') throw new HttpError(403, 'read only');
    const q = req.query || {};
    if (req.method === 'POST') {
      const b = req.body || {};
      if (b.action === 'entry') return send(res, 200, await addEntry(b));
      if (b.action === 'upload') return send(res, 200, await addFile(b));
      if (b.action === 'mf') return send(res, 200, await mfProxy(b, writer ? 'AI（書き込み）' : 'AI'));
      if (b.action === 'edit') return send(res, 200, await mfEdit(b, writer ? 'AI（書き込み）' : 'AI'));
      if (b.action === 'mark_done') return send(res, 200, await markDone(b, writer ? 'AI（書き込み）' : 'AI'));
      if (writer) throw new HttpError(403, 'not allowed');   // 書き込みの合言葉は MF の仕訳の書き込み・直しと、資料の処理済の印（mark_done）だけ
      return send(res, 200, await setSalesSub(b));
    }
    if (q.file) {                       // 資料（PDF・画像など）をそのまま返す
      const path = String(q.file);
      if (!/^[a-z]+\/[0-9]{4}-[0-9]{2}\/[0-9a-f-]{36}\.[a-z0-9]{1,5}$/.test(path)) throw new HttpError(400, 'bad path');
      const buf = await sbGetFile(path);
      if (!buf) throw new HttpError(404, 'not found');
      res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(buf);
    }
    if (q.mf === 'journals') {          // マネーフォワードの最新の仕訳を直接読む（確認用）
      const from = String(q.from || ''), to = String(q.to || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new HttpError(400, 'bad date');
      const out = [];
      for (let page = 1; ; page++) {
        const r = await mf('GET', `/journals?start_date=${from}&end_date=${to}&page=${page}&per_page=1000`);
        out.push(...(r.journals || []));
        if (page >= ((r.metadata || {}).total_pages || 1)) break;
      }
      return send(res, 200, out);
    }
    if (q.mf === 'unbooked') {          // 連携口座・カードの未仕訳の明細を読むだけ（登録・変更はしない）
      const to = String(q.to || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10));
      const from = String(q.from || new Date(Date.parse(to) - 365 * 864e5).toISOString().slice(0, 10));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || isNaN(Date.parse(from)) || isNaN(Date.parse(to))
        || Date.parse(to) < Date.parse(from) || Date.parse(to) - Date.parse(from) > 365 * 864e5) throw new HttpError(400, 'bad date');
      const st = String(q.status || 'none');
      if (!/^(none|excluded|registered|modified|new_voucher_attached|all)$/.test(st)) throw new HttpError(400, 'bad status');
      return send(res, 200, await mfUnbooked(from, to, st));
    }
    const t = String(q.table || '');
    if (!(t in TABLES)) throw new HttpError(400, 'table not allowed');
    const lim = Math.min(parseInt(q.limit || '1000', 10) || 1000, 1000), off = Math.max(parseInt(q.offset || '0', 10) || 0, 0);
    const extra = typeof q.filter === 'string' && /^[a-z_]+=(eq|gte|lte|like|ilike)\.[^&]{1,100}$/.test(q.filter) ? '&' + q.filter : '';
    const rows = await sbSelect(t, `select=${TABLES[t]}${extra}&limit=${lim}&offset=${off}`);
    send(res, 200, rows);
  } catch (e) { send(res, e.status || 500, { error: e.status ? e.message : String(e.message || 'error').replace(/Bearer\s+\S+/g, '').slice(0, 300) }); }
}

// ---- 売上高の補助科目だけを付け替える（ほかの項目は一切変えない） ----
const MF_API = 'https://api-accounting.moneyforward.com/api/v3';
const SALES_SUBS = ['イベント関連', '食品関連'];
let mfTok = null;
async function mf(method, path, json) {
  if (!mfTok) mfTok = (await http('POST', 'https://api.biz.moneyforward.com/auth/exchange', { headers: { Authorization: 'Bearer ' + need('MF_API_KEY') } })).access_token;
  const sep = path.includes('?') ? '&' : '?';
  return http(method, `${MF_API}${path}${sep}office_code=${encodeURIComponent(need('MF_OFFICE_CODE'))}`, { headers: { Authorization: 'Bearer ' + mfTok, Accept: 'application/json' }, json });
}
// 連携サービス（口座・カード）ごとに、未仕訳の明細をまとめて返す。読むだけ
async function mfUnbooked(from, to, st = 'none') {
  const ca = await mf('GET', '/connected_accounts');
  const accounts = ca.connected_accounts || [];
  const items = [];
  let meta = null;
  for (let page = 1; page <= 20; page++) {
    const r = await mf('GET', `/transactions?start_date=${from}&end_date=${to}${st === 'all' ? '' : '&journalizing_statuses=' + st}&order=asc&page=${page}&per_page=500`);
    if (!meta) meta = r.metadata || null;
    items.push(...(r.transactions || []));
    if (page >= ((r.metadata || {}).total_pages || 1)) break;
  }
  const byAcc = new Map();
  for (const x of items) {
    const k = x.connected_account_id + '|' + (x.connected_sub_account_id || '');
    if (!byAcc.has(k)) byAcc.set(k, { connected_account_id: x.connected_account_id, connected_sub_account_id: x.connected_sub_account_id || null, count: 0, income: 0, expense: 0, transactions: [] });
    const g = byAcc.get(k);
    g.count++; if (x.side === 'INCOME') g.income += x.value || 0; else g.expense += x.value || 0;
    g.transactions.push({ id: x.id, date: x.date, status: x.journalizing_status, side: x.side, value: x.value, content: x.content ?? null, memo: x.memo ?? null, vouchers: (x.voucher_file_ids || []).length });
  }
  return { from, to, status: st, total: items.length, meta, connected_accounts: accounts, groups: [...byAcc.values()] };
}

// 更新時の金額は税込で送る（取得時は税抜で返ってくるため）
const line = d => d && ({ value: d.value + (d.tax_value || 0), tax_value: d.tax_value, account_id: d.account_id, sub_account_id: d.sub_account_id, tax_id: d.tax_id,
  department_id: d.department_id, trade_partner_code: d.trade_partner_code, invoice_kind: d.invoice_kind });
async function setSalesSub(body) {
  const id = String(body.id || ''), subName = String(body.sub || ''), dry = !!body.dry;
  if (!/^[A-Za-z0-9%_\-=]{10,120}$/.test(id) || !SALES_SUBS.includes(subName)) throw new HttpError(400, 'bad input');
  const { journal: j } = await mf('GET', `/journals/${id}`);
  let subId = null, accId = null, changed = 0;
  for (const b of j.branches) for (const side of ['debitor', 'creditor']) {
    const d = b[side]; if (!d || d.account_name !== '売上高') continue;
    accId = d.account_id;
  }
  if (!accId) throw new HttpError(400, '売上高の行がありません');
  const subs = await mf('GET', `/sub_accounts?account_id=${accId}`);
  const list = subs.sub_accounts || subs.data || subs;
  const hit = (Array.isArray(list) ? list : []).find(x => x.name === subName);
  if (!hit) throw new HttpError(400, '補助科目が見つかりません');
  subId = hit.id;
  const branches = j.branches.map(b => {
    const nb = { remark: b.remark ?? null, debitor: line(b.debitor) ?? null, creditor: line(b.creditor) ?? null };
    for (const side of ['debitor', 'creditor']) {
      const d = b[side];
      if (d && d.account_name === '売上高' && (d.sub_account_name == null || SALES_SUBS.includes(d.sub_account_name)) && d.sub_account_id !== subId) { nb[side].sub_account_id = subId; changed++; }
    }
    return nb;
  });
  const out = { number: j.number, date: j.transaction_date, changed };
  if (!changed || dry) return { ...out, dry, branches };
  const put = { journal: { transaction_date: j.transaction_date, journal_type: j.journal_type, memo: j.memo ?? '', tags: j.tags || [], branches } };
  const { journal: put0 } = await mf('PUT', `/journals/${id}`, put);
  const { journal: a } = await mf('GET', `/journals/${put0.id || id}`);   // 更新後を取り直して確かめる（更新の返答は金額が税込で返るため）
  // 付け替え後に、補助科目以外が変わっていないか確かめる
  const strip = x => JSON.stringify({ d: x.transaction_date, m: x.memo || '', v: (x.voucher_file_ids || []).length,
    b: x.branches.map(b => ({ r: b.remark || '', l: ['debitor', 'creditor'].map(s => b[s] && [b[s].account_id, b[s].value, b[s].tax_id, b[s].tax_value]) })) });
  const same = strip(a) === strip(j);
  await sbUpsert('mf_journals', [{ id: String(a.id), number: a.number ?? null, date: a.transaction_date, remarks: (a.branches || []).map(b => b.remark || '').join(' '), data: a }], 'id');
  return { ...out, newId: a.id, same, voucherBefore: (j.voucher_file_ids || []).length, voucherAfter: (a.voucher_file_ids || []).length };
}

// ---- 処理の履歴に記録を足す ----
const ITEMS = ['bank', 'card', 'loan', 'subsidy', 'sales', 'pay', 'other'];
const str = (v, n) => String(v ?? '').slice(0, n);
async function addEntry(b) {
  if (!ITEMS.includes(b.item) || !/^\d{4}-\d{2}$/.test(b.ym || '') || !b.title) throw new HttpError(400, 'bad input');
  const rows = await sbSelect('entries', 'select=id&limit=1000');
  const n = Math.max(0, ...rows.map(r => parseInt(String(r.id).slice(1), 10) || 0)) + 1;
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const row = { id: 'E' + String(n).padStart(3, '0'), date: today, ym: b.ym, item: b.item, part: str(b.part, 40) || null, title: str(b.title, 300),
    detail: str(b.detail, 20000) || null, journals: str(b.journals, 300) || null, status: '決裁済', decided_by: '承認者', decided_at: today };
  await sbUpsert('entries', [row], 'id');
  await logActivity('Claude', { type: '記録追加', id: row.id, title: row.title });
  return row;
}
// ---- 資料を保管場所に入れる（PDF・画像のみ、4MBまで） ----
const UP = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.csv': 'text/csv' };
async function addFile(b) {
  const name = str(b.name, 200).replace(/[\\/:*?"<>|\r\n\t]+/g, '_');
  const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  if (!ITEMS.includes(b.item) || !b.sub || !UP[ext]) throw new HttpError(400, 'bad input');
  const buf = Buffer.from(String(b.data || ''), 'base64');
  if (!buf.length || buf.length > 4 * 1024 * 1024) throw new HttpError(400, 'size');
  const now = new Date();
  const path = `${b.item}/${new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 7)}/${crypto.randomUUID()}${ext}`;
  await sbUpload(path, buf, UP[ext]);
  const row = { path, item: b.item, sub: str(b.sub, 60), name, size: buf.length, uploaded_at: now.toISOString(), status: b.done ? '処理済' : '未処理', processed_at: b.done ? now.toISOString() : null, note: str(b.note, 500) || null };
  await sbUpsert('files', [row], 'path');
  await logActivity('Claude', { type: 'アップロード', item: b.item, name });
  return row;
}

// ---- 資料1件に「処理済」の印だけ付ける（画面の「処理済にする」ボタンと同じ変化：status と processed_at だけ）。入力は資料の path（id）だけ。削除・金額・日付・ほかの列は変えられない ----
const FILE_PATH_RE = /^[a-z]+\/[0-9]{4}-[0-9]{2}\/[0-9a-f-]{36}\.[a-z0-9]{1,5}$/;
async function markDone(b, who = 'Claude') {
  const path = String(b.path || '');
  if (!FILE_PATH_RE.test(path)) throw new HttpError(400, 'bad path');
  const rows = await sbSelect('files', `select=path,name,status&path=eq.${encodeURIComponent(path)}&limit=1`);
  if (!rows.length) throw new HttpError(404, 'not found');
  const f = rows[0];
  if (f.status === '処理済') return { path, name: f.name, status: '処理済', changed: false };
  if (b.dry) return { path, name: f.name, status: f.status, changed: false, dry: true };
  await sbPatch('files', `path=eq.${encodeURIComponent(path)}`, { status: '処理済', processed_at: new Date().toISOString() });
  await logActivity(who, { type: '資料を処理済', path });
  return { path, name: f.name, status: '処理済', changed: true };
}

// ---- マネーフォワードへの限られた操作（読む：科目・税区分など／書く：仕訳の作成・更新、証憑の添付）。削除はできない ----
const MF_GET_OK = /^\/(accounts|sub_accounts|taxes|trade_partners|departments|reports\/trial_balance_bs|reports\/trial_balance_pl|reports\/transition_bs|reports\/transition_pl)(\?[A-Za-z0-9_=&%.-]{0,200})?$|^\/journals\/[A-Za-z0-9%_\-=]{10,120}$/;
const JID = /^[A-Za-z0-9%_\-=]{10,120}$/;
async function mfProxy(b, who = 'Claude') {
  const m = String(b.method || 'GET').toUpperCase(), p = String(b.path || '');
  let r;
  if (m === 'GET' && MF_GET_OK.test(p)) r = await mf('GET', p);
  else if (m === 'POST' && p === '/journals' && b.body && b.body.journal) r = await mf('POST', '/journals', { journal: b.body.journal });
  else if (m === 'PUT' && /^\/journals\/[A-Za-z0-9%_\-=]{10,120}$/.test(p) && b.body && b.body.journal) r = await mf('PUT', p, { journal: b.body.journal });
  else if (m === 'POST' && p === '/vouchers' && JID.test(String((b.body || {}).journal_id || '')) && Array.isArray(b.body.voucher_files) && b.body.voucher_files.length === 1) {
    const f = b.body.voucher_files[0], name = str(f.file_name, 120).replace(/[\\/:*?"<>|\r\n\t]+/g, '_');
    if (!/\.(jpe?g|png|pdf)$/i.test(name) || !f.file_data || String(f.file_data).length > 4_000_000) throw new HttpError(400, 'bad file');
    r = await mf('POST', '/vouchers', { journal_id: b.body.journal_id, voucher_files: [{ file_name: name, file_data: String(f.file_data) }] });
  } else throw new HttpError(400, 'not allowed');
  if (m !== 'GET') await logActivity(who, { type: 'MF操作', method: m, path: p.slice(0, 80) });
  return r;
}

// ---- 既にある仕訳を、決めた項目だけ直す（科目・補助科目・税区分・摘要・メモ）。金額・日付・行の数は変えない ----
// b = { id, dry, memo?, changes: [{ branch: 0始まり, side: 'debitor'|'creditor', account?: 科目名, sub_account?: 補助科目名|null, tax?: 税区分名, remark?: 摘要 }] }
const nameOf = x => [x.name, x.abbreviation, x.short_name, x.long_name].filter(Boolean);
async function findIn(path, key, name) {
  const r = await mf('GET', path);
  const list = r[key] || r.data || (Array.isArray(r) ? r : []);
  const hit = list.filter(x => nameOf(x).includes(name));
  if (hit.length !== 1) throw new HttpError(400, `${name} が ${hit.length ? '複数' : '見つかりません'}（${key}）`);
  return hit[0].id;
}
async function mfEdit(b, who = 'Claude') {
  const id = String(b.id || ''), dry = !!b.dry, ch = Array.isArray(b.changes) ? b.changes : [];
  if (!JID.test(id) || ch.length > 20 || (!ch.length && b.memo == null)) throw new HttpError(400, 'bad input');
  const { journal: j } = await mf('GET', `/journals/${id}`);
  const branches = j.branches.map(x => ({ remark: x.remark ?? null, debitor: line(x.debitor) ?? null, creditor: line(x.creditor) ?? null }));
  const want = [];
  for (const c of ch) {
    const i = Number(c.branch), side = String(c.side || '');
    if (!Number.isInteger(i) || !branches[i] || !['debitor', 'creditor'].includes(side)) throw new HttpError(400, 'bad branch');
    const nb = branches[i];
    if (c.remark != null) { nb.remark = str(c.remark, 200); want.push(`行${i + 1} 摘要`); }
    if (c.account == null && c.sub_account === undefined && c.tax == null && c.invoice_kind == null) continue;
    const d = nb[side];
    if (!d) throw new HttpError(400, `行${i + 1} の${side === 'debitor' ? '借方' : '貸方'}がありません`);
    if (c.account != null) { d.account_id = await findIn('/accounts', 'accounts', str(c.account, 60)); d.sub_account_id = null; want.push(`行${i + 1} ${side} 科目`); }
    if (c.sub_account !== undefined) {
      d.sub_account_id = c.sub_account == null ? null : await findIn(`/sub_accounts?account_id=${d.account_id}`, 'sub_accounts', str(c.sub_account, 60));
      want.push(`行${i + 1} ${side} 補助科目`);
    }
    if (c.tax != null) { d.tax_id = await findIn('/taxes', 'taxes', str(c.tax, 40)); want.push(`行${i + 1} ${side} 税区分`); }
    if (c.invoice_kind != null) {   // インボイス区分（税区分を変えると元の値と合わず MF が拒否するため、合わせて直せるようにする）
      if (!/^INVOICE_KIND_[A-Z0-9_]{2,40}$/.test(String(c.invoice_kind))) throw new HttpError(400, 'bad invoice_kind');
      d.invoice_kind = String(c.invoice_kind); want.push(`行${i + 1} ${side} インボイス区分`);
    }
  }
  const memo = b.memo != null ? str(b.memo, 200) : (j.memo ?? '');
  const out = { number: j.number, date: j.transaction_date, changes: want };
  if (dry) return { ...out, dry, before: j.branches, after: branches };
  const put = { journal: { transaction_date: j.transaction_date, journal_type: j.journal_type, memo, tags: j.tags || [], branches } };
  const { journal: put0 } = await mf('PUT', `/journals/${id}`, put);
  const { journal: a } = await mf('GET', `/journals/${put0.id || id}`);   // 取り直して確かめる
  const money = x => JSON.stringify({ d: x.transaction_date, n: x.branches.length, v: (x.voucher_file_ids || []).length,
    b: x.branches.map(y => ['debitor', 'creditor'].map(s => y[s] && (y[s].value || 0) + (y[s].tax_value || 0))) });
  const sameMoney = money(a) === money(j);
  await sbUpsert('mf_journals', [{ id: String(a.id), number: a.number ?? null, date: a.transaction_date, remarks: (a.branches || []).map(y => y.remark || '').join(' '), data: a }], 'id');
  await logActivity(who, { type: 'MF仕訳の直し', number: a.number, changes: want.join('・').slice(0, 200), sameMoney });
  return { ...out, newId: a.id, sameMoney, after: a.branches };
}
