// 毎朝6時（日本時間）に自動で取り込む。Cloudflare の決まった時刻の呼び出し（worker.js の scheduled）から動く
import { autobook } from './_autobook.js';
import { todayJST, logActivity } from './_lib.js';
import { mfSync, invoiceSync, zohoSync, fyStart, fyEndMonth, zohoSince, configured } from './_sync.js';

export async function runCron() {
  const today = todayJST(), from = fyStart(today, await fyEndMonth()), on = await configured(), out = {};
  // 順番が大事：先に仕訳を取り込んでから請求書の入金照合をする
  for (const [k, fn] of [['mf', () => mfSync(from, today)], ['invoice', () => invoiceSync(from, today)], ['zoho', async () => zohoSync(await zohoSince())]]) {
    if (!on[k]) { out[k] = 'skip'; continue; }
    try { const r = await fn(); out[k] = k === 'zoho' ? { new: r.new.length } : k === 'invoice' ? { count: r.count, unbooked: r.unbooked.length } : r; }
    catch (e) { out[k] = { error: String(e.message).slice(0, 200) }; await logActivity('自動取り込み', { type: '失敗', kind: k, error: String(e.message).slice(0, 300) }); }
  }
  // 未仕訳の明細を過去の仕訳を手本に登録する（マネーフォワードの取り込みのあと）
  if (on.mf) {
    try { out.autobook = await autobook(today); }
    catch (e) { out.autobook = { error: String(e.message).slice(0, 200) }; await logActivity('自動取り込み', { type: '失敗', kind: 'autobook', error: String(e.message).slice(0, 300) }); }
  }
  return out;
}
