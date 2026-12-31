// 連携口座・カードの未仕訳の明細を、過去の仕訳を手本にしてマネーフォワード会計に仕訳として登録する。
// 手本：これまで明細から作った仕訳（mf_journals の transaction_id があるもの）。明細の「口座・入出金の向き・内容」が同じものを集める。
// 自動で登録するのは、同じ手本が2件以上あり、科目・補助科目・税区分がすべて同じものだけ。迷うもの（手本が無い・割れている・複数行）は登録せず「要確認」に残す。
// 登録は POST /transactions/journalize（口座・カード側の科目は明細から自動で決まり、明細は「仕訳済み」になる）。削除・既存の仕訳の変更はしない。
// AUTOBOOK=on で登録、それ以外（既定）は試し（何を登録するかを記録するだけ）。
import { http, sbSelect, sbUpsert, getToken, markSync, logActivity } from './_lib.js';

const MF_EXCHANGE = 'https://api.biz.moneyforward.com/auth/exchange';
const MF_API = 'https://api-accounting.moneyforward.com/api/v3';
const MIN_SAMPLES = 2;
const MAX_PER_RUN = 200;

let tok = null;
async function mf(method, path, params = {}, json) {
  const key = await getToken('mf_api_key', 'MF_API_KEY'), office = await getToken('mf_office_code', 'MF_OFFICE_CODE');
  if (!key || !office) throw new Error('マネーフォワードの鍵がまだ登録されていません');
  if (!tok) tok = (await http('POST', MF_EXCHANGE, { headers: { Authorization: 'Bearer ' + key } })).access_token;
  const p = new URLSearchParams({ ...params, office_code: office });
  return http(method, `${MF_API}${path}?${p}`, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/json' }, json });
}

// 内容の文字をそろえる（全角半角・大文字小文字・空白と記号・数字を無視）
export const norm = s => String(s || '').normalize('NFKC').toUpperCase().replace(/[\s\-_.,、。・()（）\[\]「」/\\*＊#:：;'"]+/g, '').replace(/[0-9]+/g, '');

async function transactions(from, to, status) {
  const out = [];
  for (let page = 1; page <= 40; page++) {
    const q = { start_date: from, end_date: to, order: 'asc', page, per_page: 500 };
    if (status) q.journalizing_statuses = status;
    const r = await mf('GET', '/transactions', q);
    out.push(...(r.transactions || []));
    if (page >= ((r.metadata || {}).total_pages || 1)) break;
  }
  return out;
}

// 手本の仕訳から、口座側ではないほうの行（相手の科目）を取り出す。1行の仕訳だけを使う
function counterSide(j, tx) {
  const b = j.branches || [];
  if (b.length !== 1) return null;
  const side = tx.side === 'INCOME' ? 'creditor' : 'debitor';   // 入金なら相手は貸方、出金なら借方
  const d = b[0][side];
  if (!d || !d.account_id) return null;
  return { account_id: d.account_id, account_name: d.account_name, sub_account_id: d.sub_account_id || null, sub_account_name: d.sub_account_name || null,
    tax_id: d.tax_id || null, tax_name: d.tax_name || null, invoice_kind: d.invoice_kind || null };
}

export async function autobook(today) {
  const live = String(process.env.AUTOBOOK || '').toLowerCase() === 'on';
  const to = today, from = new Date(Date.parse(today) - 364 * 864e5).toISOString().slice(0, 10);
  // 1) 手本：明細から作った過去の仕訳
  // 全件を読む（1回の読み出しは5000件までなので、ページを送って最後まで）
  const js = [];
  for (let off = 0; ; off += 5000) { const r = await sbSelect('mf_journals', `select=id,data&order=id&limit=5000&offset=${off}`); js.push(...r); if (r.length < 5000) break; }
  const byTx = new Map();
  for (const r of js) { const d = typeof r.data === 'string' ? JSON.parse(r.data) : r.data; if (d && d.transaction_id) byTx.set(String(d.transaction_id), d); }
  const past = await transactions(from, to, null);
  const book = new Map();   // key -> [{...counter}]
  for (const tx of past) {
    const j = byTx.get(String(tx.id)) || byTx.get(decodeURIComponent(String(tx.id)));
    if (!j) continue;
    const c = counterSide(j, tx); if (!c) continue;
    const k = `${tx.connected_account_id}|${tx.connected_sub_account_id || ''}|${tx.side}|${norm(tx.content)}`;
    if (!norm(tx.content)) continue;
    (book.get(k) || book.set(k, []).get(k)).push(c);
  }
  // 請求書（クラウド請求書の売掛金）の入金かもしれない入金は、売上の二重計上を避けるため自動で登録しない
  const billed = new Set();
  for (const r of js) { const d = typeof r.data === 'string' ? JSON.parse(r.data) : r.data; if (d && d.entered_by === 'JOURNAL_TYPE_BILLING') for (const b of d.branches || []) { if (b.debitor && b.debitor.account_name === '売掛金') billed.add(b.debitor.value); } }
  // 2) 未仕訳の明細を判定する
  const todo = (await transactions(from, to, 'none')).slice(0, MAX_PER_RUN);
  const plan = [], review = [];
  for (const tx of todo) {
    const k = `${tx.connected_account_id}|${tx.connected_sub_account_id || ''}|${tx.side}|${norm(tx.content)}`;
    const s = book.get(k) || [];
    const same = s.length >= MIN_SAMPLES && s.every(c => c.account_id === s[0].account_id && c.sub_account_id === s[0].sub_account_id && c.tax_id === s[0].tax_id);
    const row = { id: tx.id, date: tx.date, side: tx.side, value: tx.value, content: tx.content || '', samples: s.length };
    const maybeBill = tx.side === 'INCOME' && billed.has(tx.value);
    if (same && !maybeBill) plan.push({ ...row, to: s[0] }); else review.push({ ...row, why: maybeBill && same ? '請求書の入金の可能性' : !s.length ? '手本なし' : s.length < MIN_SAMPLES ? '手本が1件だけ' : '手本の科目が割れている' });
  }
  // 3) 登録（試しのときは登録しない）
  const done = [], failed = [];
  if (live) {
    for (const p of plan) {
      const body = { transaction_id: p.id, account_id: p.to.account_id, remark: String(p.content).slice(0, 200) };
      if (p.to.sub_account_id) body.sub_account_id = p.to.sub_account_id;
      if (p.to.tax_id) body.tax_id = p.to.tax_id;
      if (p.to.invoice_kind) body.invoice_kind = p.to.invoice_kind;
      try { const r = await mf('POST', '/transactions/journalize', {}, body); done.push({ id: p.id, journal: r && r.journal && r.journal.id }); }
      catch (e) { failed.push({ id: p.id, error: String(e.message || e).replace(/Bearer\s+\S+/g, '').slice(0, 200) }); if (failed.length >= 3 && !done.length) break; }
    }
  }
  const info = { live, from, to, rules: book.size, unbooked: todo.length, auto: plan.length, registered: done.length, failed: failed.length, review: review.length };
  await sbUpsert('autobook_runs', [{ at: new Date().toISOString(), info: JSON.stringify(info),
    plan: JSON.stringify(plan.map(p => ({ id: p.id, date: p.date, side: p.side, value: p.value, content: p.content, samples: p.samples, account: p.to.account_name, sub: p.to.sub_account_name, tax: p.to.tax_name }))),
    review: JSON.stringify(review), result: JSON.stringify({ done, failed }) }], 'at');
  await markSync('autobook', info);
  await logActivity('自動仕訳', { type: live ? '登録' : '試し', ...info, firstError: failed[0] ? failed[0].error : undefined });
  return info;
}
