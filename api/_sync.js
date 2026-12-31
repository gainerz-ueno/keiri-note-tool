// 外部サービスからの取り込み（読み取りのみ）。マネーフォワード会計・クラウド請求書・Zoho Mail
import crypto from 'node:crypto';
import { http, need, sbSelect, sbUpsert, sbInsertIgnore, sbPatch, sbUpload, getToken, setToken, markSync, logActivity } from './_lib.js';

const MF_EXCHANGE = 'https://api.biz.moneyforward.com/auth/exchange';
const MF_API = 'https://api-accounting.moneyforward.com/api/v3';
const MFI_TOKEN = 'https://api.biz.moneyforward.com/token';
const MFI_API = 'https://invoice.moneyforward.com/api/v3';
const ZOHO = { jp: ['https://accounts.zoho.jp', 'https://mail.zoho.jp'], com: ['https://accounts.zoho.com', 'https://mail.zoho.com'] };
const INVOICE_WORDS = ['請求書', '領収書', 'invoice', 'receipt', '請求', 'ご利用明細'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// マネーフォワード会計の鍵：画面から登録したもの（integration_tokens の mf_api_key・mf_office_code）を先に、無ければ前からの秘密の設定
const mfKey = async () => (await getToken('mf_api_key', 'MF_API_KEY')) || '';
const mfOffice = async () => (await getToken('mf_office_code', 'MF_OFFICE_CODE')) || '';
export const configured = async () => ({
  mf: !!((await mfKey()) && (await mfOffice())),
  invoice: !!(process.env.MFI_CLIENT_ID && process.env.MFI_CLIENT_SECRET && process.env.MFI_REFRESH_TOKEN),
  zoho: !!(process.env.ZOHO_CLIENT_ID && process.env.ZOHO_CLIENT_SECRET && process.env.ZOHO_REFRESH_TOKEN),
});

async function selectAll(table, query) {
  const out = [];
  for (let off = 0; ; off += 1000) {
    const r = await sbSelect(table, `${query}&limit=1000&offset=${off}`);
    out.push(...r);
    if (r.length < 1000) return out;
  }
}

// ---------- マネーフォワード会計 ----------
let mfTok = null;
async function mfGet(path, params = {}) {
  const key = await mfKey(), office = await mfOffice();
  if (!key || !office) throw new Error('マネーフォワードの鍵がまだ登録されていません');
  if (!mfTok) mfTok = (await http('POST', MF_EXCHANGE, { headers: { Authorization: 'Bearer ' + key } })).access_token;
  const p = new URLSearchParams({ ...params, office_code: office });
  return http('GET', `${MF_API}${path}?${p}`, { headers: { Authorization: 'Bearer ' + mfTok, Accept: 'application/json' } });
}
function findRow(rows, pred) {
  for (const r of rows || []) {
    if (pred(r.name || '')) return r;
    const hit = findRow(r.rows, pred);
    if (hit) return hit;
  }
  return null;
}
export async function mfSync(start, end) {
  const journals = [];
  for (let page = 1; ; page++) {
    const r = await mfGet('/journals', { start_date: start, end_date: end, page, per_page: 1000 });
    journals.push(...(r.journals || []));
    if (page >= ((r.metadata || {}).total_pages || 1)) break;
  }
  await sbUpsert('mf_journals', journals.map(j => ({
    id: String(j.id), number: j.number ?? null, date: j.transaction_date || j.date || null,
    remarks: (j.branches || []).map(b => b.remark || '').join(' '), data: j,
  })), 'id');
  const pl = await mfGet('/reports/transition_pl', { type: 'monthly' });
  const cols = pl.columns || [], rows = pl.rows || [];
  const fy = parseInt((pl.start_date || start).slice(0, 4), 10), sm = parseInt(pl.start_month || 1, 10);
  const pick = (...keys) => (findRow(rows, n => keys.some(k => n.includes(k))) || {}).values || [];
  const sales = pick('売上高合計'), ordi = pick('経常損益', '経常利益'), net = pick('当期純損益', '当期純利益');
  const months = [];
  cols.forEach((c, i) => {
    if (!/^\d+$/.test(String(c))) return;
    const m = parseInt(c, 10), y = fy + (m < sm ? 1 : 0);
    months.push({ ym: `${y}-${String(m).padStart(2, '0')}`, sales: sales[i] ?? null, ordinary: ordi[i] ?? null, net: net[i] ?? null });
  });
  // 数字が入っている月だけ更新（状況欄は変えない）
  const cur = await sbSelect('months', 'select=ym');
  const have = new Set(cur.map(r => r.ym));
  const upd = months.filter(x => have.has(x.ym) && x.sales != null && (x.sales || x.ordinary))
    .map(x => ({ ym: x.ym, sales: Math.round(x.sales), ordinary: Math.round(x.ordinary ?? 0), net: Math.round(x.net ?? 0) }));
  for (const u of upd) {
    await sbPatch('months', `ym=eq.${u.ym}`, u);
  }
  await markSync('mf', { start, end, journals: journals.length });
  await logActivity('連携', { type: 'MF取り込み', start, end, journals: journals.length, months: upd.length });
  return { journals: journals.length, months: upd.length };
}


// はじめの設定：過去の仕訳を1期ずつ・1ページずつ読む（1回の処理を小さく保つ）。
// その期がマネーフォワードに無い（会計期間が登録されていない）ときは skip を返し、画面は次の期へ進む
export async function mfPastPage(start, end, page) {
  let r;
  try { r = await mfGet('/journals', { start_date: start, end_date: end, page, per_page: 200 }); }
  catch (e) { if (/^4\d\d /.test(String(e.message)) && /accounting period|会計期間/i.test(String(e.message))) return { skip: true, page, total: 0, lines: [] }; throw e; }
  const js = r.journals || [];
  await sbUpsert('mf_journals', js.map(j => ({
    id: String(j.id), number: j.number ?? null, date: j.transaction_date || j.date || null,
    remarks: (j.branches || []).map(b => b.remark || '').join(' '), data: j,
  })), 'id');
  const lines = [];
  for (const j of js) for (const b of (j.branches || [])) {
    const d = b.debitor || {}, c = b.creditor || {};
    lines.push({ date: j.transaction_date || j.date || '', da: d.account_name || '', ds: d.sub_account_name || '', ca: c.account_name || '', cs: c.sub_account_name || '',
      amt: d.value || c.value || 0, memo: b.remark || j.remarks || '', partner: d.trade_partner_name || c.trade_partner_name || '' });
  }
  return { page, total: (r.metadata || {}).total_pages || 1, lines };
}

// ---------- クラウド請求書 ----------
let mfiTok = null;
async function mfiGet(path, params) {
  if (!mfiTok) {
    const basic = Buffer.from(need('MFI_CLIENT_ID') + ':' + need('MFI_CLIENT_SECRET')).toString('base64');
    const refresh = await getToken('mfi_refresh_token', 'MFI_REFRESH_TOKEN');
    const r = await http('POST', MFI_TOKEN, { headers: { Authorization: 'Basic ' + basic }, form: { grant_type: 'refresh_token', refresh_token: refresh } });
    if (r.refresh_token) await setToken('mfi_refresh_token', r.refresh_token);   // 使うたびに変わるので必ず保存
    mfiTok = r.access_token;
  }
  return http('GET', `${MFI_API}${path}?${new URLSearchParams(params)}`, { headers: { Authorization: 'Bearer ' + mfiTok, Accept: 'application/json' } });
}
export async function invoiceSync(start, end) {
  const rows = [];
  for (let page = 1; ; page++) {
    const r = await mfiGet('/billings', { range_key: 'billing_date', from: start, to: end, page, per_page: 100 });
    rows.push(...(r.data || []));
    if (page >= parseInt((r.pagination || {}).total_pages || 1, 10)) break;
  }
  const slim = rows.map(b => ({ date: b.billing_date, due: b.due_date, number: b.billing_number, partner: b.partner_name, title: b.title, total: b.total_price, payment: b.payment_status }));
  // 帳簿の摘要に「No.請求書番号」があれば入金済みとみなす
  const rem = (await selectAll('mf_journals', 'select=remarks')).map(r => r.remarks || '').join(' ');
  const unbooked = slim.filter(x => x.number && !rem.includes('No.' + x.number));
  await markSync('invoice', { start, end, count: rows.length, unbooked, all: slim });   // all：入出金の照合ページで使う
  await logActivity('連携', { type: 'クラウド請求書照合', start, end, count: rows.length, unbooked: unbooked.length });
  return { count: rows.length, unbooked };
}

// ---------- Zoho Mail ----------
let zoTok = null;
const zoDom = () => ZOHO[process.env.ZOHO_REGION || 'jp'] || ZOHO.jp;
async function zoGet(path, params, raw = false) {
  if (!zoTok) {
    const r = await http('POST', zoDom()[0] + '/oauth/v2/token', { form: {
      refresh_token: need('ZOHO_REFRESH_TOKEN'), grant_type: 'refresh_token', client_id: need('ZOHO_CLIENT_ID'), client_secret: need('ZOHO_CLIENT_SECRET') } });
    if (!r.access_token) throw new Error('Zohoのトークン更新に失敗しました');
    zoTok = r.access_token;
  }
  const url = zoDom()[1] + '/api' + path + (params ? '?' + new URLSearchParams(params) : '');
  return http('GET', url, { raw, headers: { Authorization: 'Zoho-oauthtoken ' + zoTok, Accept: raw ? 'application/octet-stream' : 'application/json' } });
}
const safe = s => (String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim().slice(0, 80) || 'file');
const CT = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

export async function zohoSync(since) {
  let aid = await getToken('zoho_account_id', 'ZOHO_ACCOUNT_ID');
  if (!aid) { aid = String((await zoGet('/accounts')).data[0].accountId); await setToken('zoho_account_id', aid); }
  const d = new Date(since + 'T00:00:00Z');
  const fdate = `${String(d.getUTCDate()).padStart(2, '0')}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
  const keys = INVOICE_WORDS.map(w => `subject:${w}::has:attachment::fromDate:${fdate}`)
    .concat(['請求', '領収', 'invoice', 'receipt'].map(w => `fileName:${w}::fromDate:${fdate}`));
  const found = new Map();
  for (const key of keys) {
    for (let start = 1; ; start += 200) {
      const msgs = (await zoGet(`/accounts/${aid}/messages/search`, { searchKey: key, start, limit: 200 })).data || [];
      msgs.forEach(m => { if (!found.has(String(m.messageId))) found.set(String(m.messageId), m); });
      if (msgs.length < 200) break;
    }
  }
  // 取り込み済み（添付あり＝invoices.ext_id、添付なし＝settings.zoho_skip）は飛ばす
  const ids = [...found.keys()];
  const seen = new Set();
  for (let i = 0; i < ids.length; i += 100) {
    const r = await sbSelect('invoices', `select=ext_id&ext_id=in.(${ids.slice(i, i + 100).map(x => `"${x}"`).join(',')})`);
    r.forEach(x => seen.add(x.ext_id));
  }
  const skipRow = (await sbSelect('settings', 'key=eq.zoho_skip&select=value'))[0];
  const skip = new Set((skipRow && skipRow.value) || []);
  const added = [], newSkip = [];
  for (const [mid, m] of found) {
    if (seen.has(mid) || skip.has(mid)) continue;
    const info = await zoGet(`/accounts/${aid}/folders/${m.folderId}/messages/${mid}/attachmentinfo`);
    const atts = ((info.data || {}).attachments) || [];
    const rt = new Date(parseInt(m.receivedTime || m.receivedtime || 0, 10) + 9 * 3600e3);   // 日本時間
    const ymd = rt.toISOString().slice(0, 10), ym = ymd.slice(0, 7);
    const saved = [];
    for (const a of atts) {
      const name = a.attachmentName || 'file';
      const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
      if (!CT[ext]) continue;
      const buf = await zoGet(`/accounts/${aid}/folders/${m.folderId}/messages/${mid}/attachments/${a.attachmentId}`, null, true);
      const path = `pay/${ym}/${crypto.randomUUID()}${ext}`;
      await sbUpload(path, buf, CT[ext]);
      const fname = ymd.replace(/-/g, '') + '_' + safe(m.sender || m.fromAddress) + '_' + safe(name);
      await sbUpsert('files', [{ path, item: 'pay', sub: 'Zohoから自動取り込み', name: fname, size: buf.length, uploaded_at: new Date().toISOString(), status: '未処理' }], 'path');
      saved.push(path);
    }
    if (!saved.length) { newSkip.push(mid); continue; }
    const rec = { date: ymd, source: 'Zoho', vendor: String(m.subject || '').replace(/^.*?】/, '') || m.sender || '', amount: '', regno: '',
      status: '取込済・未照合', journal: '', subject: m.subject || '', files: saved, ext_id: mid };
    await sbInsertIgnore('invoices', [rec], 'ext_id');
    added.push({ date: ymd, sender: m.sender, subject: m.subject, files: saved });
  }
  if (newSkip.length) await sbUpsert('settings', [{ key: 'zoho_skip', value: [...skip, ...newSkip] }], 'key');
  const total = (await selectAll('invoices', 'select=id&source=eq.Zoho')).length;
  await markSync('zoho', { since, new: added.length, total });
  await logActivity('連携', { type: 'Zoho請求書取り込み', since, new: added.length });
  return { new: added };
}

// 期首。決算月（settings の fy_end_month。無ければ2月）の翌月1日
export async function fyEndMonth() {
  const r = (await sbSelect('settings', 'key=eq.fy_end_month&select=value').catch(() => []))[0];
  const e = Number(r && r.value);
  return e >= 1 && e <= 12 ? e : 2;
}
export function fyStart(today, endMonth = 2) {
  const y = parseInt(today.slice(0, 4), 10), m = parseInt(today.slice(5, 7), 10), s = endMonth % 12 + 1;
  return `${m >= s ? y : y - 1}-${String(s).padStart(2, '0')}-01`;
}
export async function zohoSince() {
  const r = (await sbSelect('sync_status', 'kind=eq.zoho&select=at'))[0];
  const base = r && r.at ? new Date(Date.parse(r.at) - 7 * 864e5) : new Date(Date.now() - 31 * 864e5);
  return new Date(base.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
}
