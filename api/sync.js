// 画面の「取り込む」ボタンから呼ばれる。ログイン中のowner だけ実行できる
import { requireUser, sameOrigin, send, HttpError, todayJST } from './_lib.js';
import { mfSync, mfPastPage, invoiceSync, zohoSync, fyStart, fyEndMonth, zohoSince, configured } from './_sync.js';



export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {           // 接続状況（どのサービスの鍵が登録済みか、だけを返す）
      await requireUser(req, 'member');
      return send(res, 200, await configured());
    }
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    sameOrigin(req);
    await requireUser(req, 'owner');
    const kind = String((req.query || {}).kind || '');
    const today = todayJST(), from = fyStart(today, await fyEndMonth());
    const on = await configured();
    if (!(kind in on)) throw new HttpError(400, '取り込み先が正しくありません');
    if (!on[kind]) throw new HttpError(400, 'このサービスはまだ接続されていません');
    // はじめの設定：period=0（今期）・1（前期）・2（前々期）を、page ごとに読む（AIが勘定科目・口座・仕訳の癖を覚えるため）
    const q = req.query || {};
    if (kind === 'mf' && q.period !== undefined) {
      const n = Math.max(0, Math.min(2, parseInt(q.period, 10) || 0)), page = Math.max(1, parseInt(q.page, 10) || 1);
      const shift = (d, k) => `${Number(d.slice(0, 4)) - k}${d.slice(4)}`;
      const start = shift(from, n), endD = n === 0 ? today : new Date(Date.parse(shift(from, n - 1) + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
      return send(res, 200, { start, end: endD, ...(await mfPastPage(start, endD, page)) });
    }
    if (kind === 'mf') return send(res, 200, await mfSync((req.query || {}).past === '1' ? `${Number(from.slice(0, 4)) - 2}${from.slice(4)}` : from, today));
    if (kind === 'invoice') return send(res, 200, await invoiceSync(from, today));
    if (kind === 'zoho') return send(res, 200, await zohoSync(await zohoSince()));
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : '取り込みに失敗しました：' + String(e.message).slice(0, 200) });
  }
}
