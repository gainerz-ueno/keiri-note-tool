// 読み取りの「怪しい知らせ」。見るのは金額・消費税・登録番号・日付だけ（社名の書き方などの小さな違いは知らせない）。
// サーバー（api/_rdflags.js）と画面（index.html）で同じものを使う。
const RDF_LABEL = { amount: '金額', tax: '消費税', regno: '登録番号', date: '日付' };
function rdKey(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/\([^)]*\)/g, '')
    .replace(/株式会社|（株）|\(株\)|有限会社|合同会社|一般社団法人|inc\.?|llc|ltd\.?|pbc|co\.,?|corporation|[\s,.・　]/g, '');
}
// r：読み取り結果 ctx：{ hist:[同じ取引先のほかの資料の円の金額], hint:[この取引先の読み違いメモ], upAt:アップした日時(ms), name:ファイル名 }
function rdFlags(r, ctx) {
  const F = []; if (!r) return F; ctx = ctx || {};
  const jpy = (r.currency || 'JPY') === 'JPY' && r.amount_foreign == null;
  const a = Number(r.amount), t = r.tax == null ? null : Number(r.tax);
  // Gemini 自身が「はっきり読めなかった」と答えた欄（大事な4つだけ）
  (Array.isArray(r.unsure) ? r.unsure : []).filter(k => RDF_LABEL[k]).forEach(k =>
    F.push({ k, msg: `Gemini が「${RDF_LABEL[k]}」をはっきり読めなかったと答えています` }));
  const self = (ctx.selfRe || /^$/).test(String(r.partner || ''));   // 自社が出した精算書などは見ない（ctx.selfRe＝設定の会社名から作った判定）
  // 消費税が合計金額より明らかに多い（源泉徴収のある請求書でも合計の約10%まで。11%を超えるのは読み違い）
  if (jpy && !self && a > 0 && t != null && t > a * 0.11)
    F.push({ k: 'tax', msg: `消費税 ${t.toLocaleString()}円が、合計 ${a.toLocaleString()}円に対して多すぎます（10%分は約${Math.round(a * 10 / 110).toLocaleString()}円）` });
  // 登録番号の形（T＋13桁）
  if (r.regno && !/^T\d{13}$/.test(String(r.regno).replace(/[\s-]/g, '')))
    F.push({ k: 'regno', msg: `登録番号「${r.regno}」が T＋13桁 の形になっていません` });
  // 日付：アップした日より先、またはファイル名に書いてある資料の日付（例：_260430_）と1か月以上ずれている（年の読み違いなど）
  if (r.date) {
    const d = Date.parse(r.date + 'T00:00:00+09:00');
    if (ctx.upAt && (d - ctx.upAt) / 864e5 > 7) F.push({ k: 'date', msg: `日付 ${r.date} が、アップした日より先の日付です` });
    const m = String(ctx.name || '').match(/_(\d{2})(\d{2})(\d{2})(?=[_.\[（(])/);
    if (m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31) {
      const fd = `20${m[1]}-${m[2]}-${m[3]}`;
      if (Math.abs(d - Date.parse(fd + 'T00:00:00+09:00')) / 864e5 > 31) F.push({ k: 'date', msg: `日付 ${r.date} が、ファイル名の日付（${fd}）と違います` });
    }
  }
  // 同じ取引先のこれまでの金額の10倍を超える・10分の1より少ない（ケタの読み違い）。3件以上あるときだけ
  const h = (ctx.hist || []).filter(x => x > 0);
  if (jpy && !self && a > 0 && h.length >= 3) {
    const mx = Math.max(...h), mn = Math.min(...h);
    if (a > mx * 10) F.push({ k: 'amount', msg: `この取引先のこれまでの最高額（${mx.toLocaleString()}円）の10倍を超えています。ケタの読み違いがないか見てください` });
    else if (a < mn / 10) F.push({ k: 'amount', msg: `この取引先のこれまでの最低額（${mn.toLocaleString()}円）の10分の1より少ないです。ケタの読み違いがないか見てください` });
  }
  // この取引先は前に読み違いがあった
  const hint = ctx.hint || [];
  if (hint.length) {
    const ks = [...new Set(hint.map(x => x.field).filter(k => RDF_LABEL[k]))];
    if (ks.length) F.push({ k: ks[0], msg: `この取引先は前に「${ks.map(k => RDF_LABEL[k]).join('・')}」の読み違いがありました` });
  }
  // 同じ欄の知らせは1つにまとめる
  const seen = new Set(); return F.filter(x => !seen.has(x.k + x.msg) && seen.add(x.k + x.msg));
}

export { RDF_LABEL, rdKey, rdFlags };
