// 領収書・請求書の読み取り（Gemini）。アップした資料1件ごとに画面から呼ばれる。ログイン中のownerだけ。
// 読み取った値は files.reading に入れ、確認ページで人が見比べて「確認済み」にする。仕訳は作らない（読むだけ）。
import { requireUser, sameOrigin, send, HttpError, http, sbSelect, sbPatch, sbGetFile, getToken, logActivity } from './_lib.js';
import { rdKey, rdFlags } from './_rdflags.js';



const PATH_RE = /^[a-z]+\/[0-9]{4}-[0-9]{2}\/[0-9a-f-]{36}\.[a-z0-9]{1,5}$/;
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', heic: 'image/heic', gif: 'image/gif' };
const MODEL = 'gemini-3.5-flash-lite';
const CHECK_MODEL = 'claude-sonnet-5-5';   // 確かめ役。入力2ドル・出力10ドル／100万トークン（Anthropic API）
const CHECK_MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };   // 2.5 Flash は新規利用不可（2026-12 確認）。入力0.3ドル・出力2.5ドル／100万トークン、1枚約0.1円

const PROMPT0 = `この画像は日本の会社（{{COMPANY}}）が受け取った領収書・請求書・レシート・利用明細のどれかです。
書かれている内容だけを読み取り、次のJSONだけを返してください。推測で埋めず、読めない項目は null にしてください。
{"kind":"領収書|請求書|レシート|明細|その他","date":"YYYY-MM-DD（発行日・利用日・支払日のうち支払いの日に近いもの）","due":"YYYY-MM-DD 支払期日（あれば）","amount":税込合計の整数（円。外貨のときは円換算額が書かれていればそれ、無ければ null）,"currency":"JPY|USD など","amount_foreign":外貨の合計（数値、外貨でなければ null）,"tax":消費税額の整数,"partner":"発行元（お店・会社の名前）","regno":"登録番号（T+13桁）","title":"品名・内容を短く","payment":"支払い方法（カード末尾など、書かれていれば）","unsure":["amount","tax","regno","date" のうち、はっきり読めなかった欄だけ]}
"unsure" には、金額・消費税・登録番号・日付のうち、文字がかすれている・欠けている・手書きで読みにくい・合計らしい数字が複数あってどれか迷った、という欄だけを入れてください。ふつうに読めた欄は入れず、迷いがなければ空の配列 [] にしてください。`;

// 読み取りに使えるAI。おすすめは Gemini。Claude・ChatGPT の鍵でも動く（鍵は integration_tokens に書き込み専用で置く）
const OPENAI_MODEL = 'gpt-6.2-sol';
const AI = {
  gemini: { label: 'Gemini', token: 'gemini', env: 'GEMINI_API_KEY', async read(key, ext, buf, prompt) {
    const g = await http('POST', `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      headers: { 'x-goog-api-key': key }, timeout: 100000,
      json: { contents: [{ role: 'user', parts: [{ inline_data: { mime_type: MIME[ext], data: buf.toString('base64') } }, { text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0 } },
    });
    return { model: MODEL, text: (((g.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '',
      usage: g.usageMetadata ? { in: g.usageMetadata.promptTokenCount, out: g.usageMetadata.candidatesTokenCount } : null };
  } },
  claude: { label: 'Claude', token: 'anthropic', env: 'ANTHROPIC_API_KEY', async read(key, ext, buf, prompt) {
    const media = CHECK_MIME[ext]; if (!media) throw new HttpError(400, 'この種類のファイルは Claude で読めません');
    const src = { type: 'base64', media_type: media, data: buf.toString('base64') };
    const a = await http('POST', 'https://api.anthropic.com/v1/messages', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, timeout: 100000,
      json: { model: CHECK_MODEL, max_tokens: 800, messages: [{ role: 'user', content: [media === 'application/pdf' ? { type: 'document', source: src } : { type: 'image', source: src }, { type: 'text', text: prompt + '\nJSONだけを返し、前後に文章を書かないでください。' }] }] },
    });
    return { model: CHECK_MODEL, text: (a.content || []).map(c => c.text || '').join(''), usage: a.usage ? { in: a.usage.input_tokens, out: a.usage.output_tokens } : null };
  } },
  // ChatGPT（OpenAI）：PDF は Responses API の input_file、写真は input_image（data URL）で渡す
  openai: { label: 'ChatGPT（OpenAI）', token: 'openai', env: 'OPENAI_API_KEY', async read(key, ext, buf, prompt, name) {
    const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
    if (ext !== 'pdf' && !IMG[ext]) throw new HttpError(400, 'この種類のファイルは ChatGPT で読めません（PDF か、JPEG・PNG の写真にしてください）');
    const part = ext === 'pdf'
      ? { type: 'input_file', filename: String(name || 'document.pdf').slice(0, 100), file_data: 'data:application/pdf;base64,' + buf.toString('base64') }
      : { type: 'input_image', image_url: `data:${IMG[ext]};base64,` + buf.toString('base64') };
    const r = await http('POST', 'https://api.openai.com/v1/responses', {
      headers: { Authorization: 'Bearer ' + key }, timeout: 100000,
      json: { model: OPENAI_MODEL, text: { format: { type: 'json_object' } },
        input: [{ role: 'user', content: [part, { type: 'input_text', text: prompt + '\nJSONだけを返してください。' }] }] },
    });
    const text = typeof r.output_text === 'string' ? r.output_text : (r.output || []).flatMap(o => o.content || []).filter(c => c.type === 'output_text' || c.type === 'text').map(c => c.text).join('');
    return { model: OPENAI_MODEL, text, usage: r.usage ? { in: r.usage.input_tokens, out: r.usage.output_tokens } : null };
  } },
};

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    sameOrigin(req);
    const me = await requireUser(req, 'member');
    if (!['owner', 'approver', 'staff'].includes(me.role)) throw new HttpError(403, '権限がありません');   // 資料を上げた人（staff 含む）が読み取りを始められる。見るだけの人は不可
    const path = String((req.body || {}).path || '');
    if (!PATH_RE.test(path)) throw new HttpError(400, 'bad path');
    const ext = path.split('.').pop();
    if (!MIME[ext]) throw new HttpError(400, 'この種類のファイルは読み取りません');
    const rows = await sbSelect('files', `path=eq.${encodeURIComponent(path)}&select=path,name,reading,uploaded_at`);
    if (!rows.length) throw new HttpError(404, 'not found');
    const recheck = (req.body || {}).recheck === true;   // 「さらにスキャン」：Gemini で読んだものを Claude でも読む
    if (recheck && !rows[0].reading) throw new HttpError(400, 'まだ読み取っていません');
    // 読み取りに使うAI（はじめの設定で選ぶ。無ければ前からの Gemini）
    const ai = (await sbSelect('settings', 'key=eq.ai_provider&select=value').catch(() => []))[0];
    const provider = AI[ai && ai.value] ? ai.value : 'gemini';
    const key = recheck ? 'skip' : await getToken(AI[provider].token, AI[provider].env);
    if (!key) throw new HttpError(400, `${AI[provider].label} の鍵がまだ登録されていません`);

    const buf = await sbGetFile(path);
    if (!buf) throw new HttpError(404, 'ファイルが見つかりません');
    if (buf.length > 14 * 1024 * 1024) throw new HttpError(400, 'ファイルが大きすぎて読み取れません（14MBまで）');

    if (recheck) {
      const reading = { ...rows[0].reading };
      if (!CHECK_MIME[ext]) throw new HttpError(400, 'この種類のファイルは Claude で読めません');
      reading.check = await claudeCheck(ext, buf, reading);
      if (!reading.check || reading.check.error) throw new HttpError(502, 'Claude で読めませんでした' + (reading.check && reading.check.error ? '：' + reading.check.error : ''));
      reading.check.manual = true;
      await sbPatch('files', `path=eq.${encodeURIComponent(path)}`, { reading });
      await logActivity('読み取り', { type: 'Claudeでさらにスキャン', path });
      return send(res, 200, { path, reading });
    }
    // 読み取りの進め方（オート／セルフ）と、取引先ごとの読み違いメモ
    const st = await sbSelect('settings', 'key=in.(read_mode,read_hints,company,company_alias)&select=key,value').catch(() => []);
    const sv = k => (st.find(x => x.key === k) || {}).value;
    const company = String(sv('company') || '').slice(0, 80) || '自社';   // 会社名（初回設定）
    const PROMPT = PROMPT0.replace('{{COMPANY}}', company.replace(/[`$\\]/g, ''));
    const selfNames = [company, ...(Array.isArray(sv('company_alias')) ? sv('company_alias') : [])].map(x => String(x || '').replace(/株式会社|有限会社|合同会社|（株）|\(株\)/g, '').trim()).filter(x => x.length >= 2);
    const selfRe = selfNames.length ? new RegExp(selfNames.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i') : null;
    const mode = ((st.find(x => x.key === 'read_mode') || {}).value || {}).mode === 'self' ? 'self' : 'auto';
    const hints = (st.find(x => x.key === 'read_hints') || {}).value || {};
    const nameKey = rdKey(rows[0].name);
    const preHint = Object.keys(hints).filter(k => k.length >= 3 && nameKey.includes(k));
    const hintText = preHint.flatMap(k => (hints[k].items || []).slice(-5).map(x => `・${hints[k].name || k}：${x.label || x.field}を「${x.wrong ?? '読めず'}」と読んだが、正しくは「${x.right ?? 'なし'}」${x.note ? '（' + x.note + '）' : ''}`));
    const prompt = hintText.length ? PROMPT + `\n\nこの取引先の資料で、前にあった読み違いです。同じ間違いをしないでください。\n${hintText.join('\n')}` : PROMPT;
    const { text, usage, model } = await AI[provider].read(key, ext, buf, prompt, rows[0].name);
    let v; try { v = JSON.parse((String(text).match(/[\[{][\s\S]*[\]}]/) || [text])[0]); if (Array.isArray(v)) v = v[0] || {}; } catch { throw new HttpError(502, '読み取り結果を解釈できませんでした'); }
    const clean = s => (s == null ? null : String(s).slice(0, 200));
    const num = n => (n == null || n === '' || isNaN(Number(String(n).replace(/[,円¥\s]/g, ''))) ? null : Math.round(Number(String(n).replace(/[,円¥\s]/g, ''))));
    const date = d => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : null);
    const reading = {
      kind: clean(v.kind), date: date(v.date), due: date(v.due), amount: num(v.amount), currency: clean(v.currency) || 'JPY',
      amount_foreign: v.amount_foreign == null ? null : Number(v.amount_foreign) || null, tax: num(v.tax),
      partner: clean(v.partner), regno: clean(v.regno), title: clean(v.title), payment: clean(v.payment),
      model, read_at: new Date().toISOString(), usage,
      unsure: Array.isArray(v.unsure) ? v.unsure.filter(k => ['amount', 'tax', 'regno', 'date'].includes(k)) : [],
      hinted: preHint.length ? preHint : undefined,
      checked: false,
    };
    // 怪しい所の知らせ（金額・消費税・登録番号・日付だけ）
    const pk = rdKey(reading.partner);
    let hist = [];
    if (pk) {
      const all = await sbSelect('files', 'reading=not.is.null&select=path,p:reading->>partner,a:reading->>amount,c:reading->>currency,f:reading->>amount_foreign').catch(() => []);
      hist = all.filter(x => x.path !== path && rdKey(x.p) === pk && (x.c || 'JPY') === 'JPY' && x.f == null).map(x => Number(x.a));
    }
    const hint = pk && hints[pk] && !preHint.includes(pk) ? (hints[pk].items || []) : [];
    reading.flags = rdFlags(reading, { selfRe, hist, hint, upAt: Date.parse(rows[0].uploaded_at || '') || Date.now(), name: rows[0].name });
    // Claude の確認：オートのときだけ。Gemini が金額・日付・取引先を読めなかった／外貨／10万円以上／怪しい所があるとき
    const needCheck = !(Number(reading.amount) > 0) || !reading.date || !reading.partner
      || (reading.currency && reading.currency !== 'JPY') || reading.amount_foreign != null
      || Number(reading.amount) >= 100000 || reading.flags.length > 0;
    reading.mode = mode;
    reading.check = mode === 'auto' && needCheck && provider !== 'claude' ? await claudeCheck(ext, buf, reading) : null;   // Claude で読んだものを Claude で確かめ直さない
    await sbPatch('files', `path=eq.${encodeURIComponent(path)}`, { reading });
    await logActivity('読み取り', { type: '資料を読み取り', path });
    send(res, 200, { path, reading });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : '読み取りに失敗しました：' + String(e.message).replace(/key=[^&\s]+/g, '').slice(0, 200) });
  }
}


// Gemini の読み取りを、Claude にもう一度別に読ませて突き合わせる。鍵が無い・読めない形式のときは null（Gemini の結果だけで進む）
const normName = x => String(x || '').replace(/株式会社|有限会社|合同会社|\(株\)|（株）|[\s　・,.、。]/g, '').toLowerCase();
async function claudeCheck(ext, buf, g) {
  try {
    if (!CHECK_MIME[ext]) return null;
    const key = await getToken('anthropic', 'ANTHROPIC_API_KEY');
    if (!key) return null;
    const cs = await sbSelect('settings', 'key=eq.company&select=value').catch(() => []);
    const PROMPT = PROMPT0.replace('{{COMPANY}}', (String((cs[0] || {}).value || '').slice(0, 80) || '自社').replace(/[`$\\]/g, ''));
    const media = CHECK_MIME[ext];
    const src = { type: 'base64', media_type: media, data: buf.toString('base64') };
    const part = media === 'application/pdf' ? { type: 'document', source: src } : { type: 'image', source: src };
    const a = await http('POST', 'https://api.anthropic.com/v1/messages', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, timeout: 90000,
      json: { model: CHECK_MODEL, max_tokens: 600,
        messages: [{ role: 'user', content: [part, { type: 'text', text: PROMPT + '\nJSONだけを返し、前後に文章を書かないでください。' }] }] },
    });
    const text = (a.content || []).map(c => c.text || '').join('');
    const m = text.match(/\{[\s\S]*\}/); if (!m) return { model: CHECK_MODEL, error: '結果を解釈できませんでした' };
    const v = JSON.parse(m[0]);
    const num = n => (n == null || n === '' || isNaN(Number(String(n).replace(/[,円¥\s]/g, ''))) ? null : Math.round(Number(String(n).replace(/[,円¥\s]/g, ''))));
    const date = d => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : null);
    const c = { date: date(v.date), amount: num(v.amount), tax: num(v.tax), partner: v.partner == null ? null : String(v.partner).slice(0, 200), regno: v.regno == null ? null : String(v.regno).replace(/\s/g, '').slice(0, 20) };
    const diff = [];
    if (c.date !== g.date) diff.push('date');
    if (c.amount !== g.amount) diff.push('amount');
    if (c.tax !== g.tax) diff.push('tax');
    if ((c.regno || '') !== String(g.regno || '').replace(/\s/g, '')) diff.push('regno');
    const a1 = normName(c.partner), a2 = normName(g.partner);
    if (a1 !== a2 && !(a1 && a2 && (a1.includes(a2) || a2.includes(a1)))) diff.push('partner');
    return { model: CHECK_MODEL, values: c, diff, usage: a.usage ? { in: a.usage.input_tokens, out: a.usage.output_tokens } : null, at: new Date().toISOString() };
  } catch (e) {
    return { model: CHECK_MODEL, error: String(e.message || e).replace(/sk-ant-[\w-]+/g, '').slice(0, 160) };
  }
}
