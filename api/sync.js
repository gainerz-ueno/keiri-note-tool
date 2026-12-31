// 画面の「取り込む」ボタンから呼ばれる。ログイン中のowner だけ実行できる
import { requireUser, sameOrigin, send, HttpError, todayJST } from './_lib.js';
import { mfSync, invoiceSync, zohoSync, fyStart, fyEndMonth, zohoSince, configured } from './_sync.js';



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
    // past=1：はじめの設定で、過去3期分の仕訳を読み込む（AIが勘定科目・口座・仕訳の癖を覚えるため）
    if (kind === 'mf') return send(res, 200, await mfSync((req.query || {}).past === '1' ? `${Number(from.slice(0, 4)) - 2}${from.slice(4)}` : from, today));
    if (kind === 'invoice') return send(res, 200, await invoiceSync(from, today));
    if (kind === 'zoho') return send(res, 200, await zohoSync(await zohoSince()));
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : '取り込みに失敗しました：' + String(e.message).slice(0, 200) });
  }
}
