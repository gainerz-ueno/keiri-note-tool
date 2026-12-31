// 連携の鍵を画面から登録する（ownerだけ・書き込み専用。登録済みかどうかだけ返し、鍵の中身は返さない）
import { requireUser, sameOrigin, send, HttpError, getToken, setToken, logActivity } from './_lib.js';

const ALLOW = { anthropic: /^sk-ant-[A-Za-z0-9_-]{20,250}$/, gemini: /^[A-Za-z0-9._-]{30,200}$/, mf_api_key: /^[A-Za-z0-9._~+\/=-]{20,600}$/, mf_office_code: /^[A-Za-z0-9_-]{1,64}$/, openai: /^sk-[A-Za-z0-9_-]{20,250}$/ };
const HINT = { anthropic: 'sk-ant- で始まる文字列を貼ってください', gemini: 'Google AI Studio で作った鍵をそのまま貼ってください', mf_api_key: 'マネーフォワードのアプリポータルで発行した APIキーをそのまま貼ってください', mf_office_code: '事業者コードをそのまま貼ってください', openai: 'sk- で始まる OpenAI の APIキーを貼ってください' };

export default async function handler(req, res) {
  try {
    sameOrigin(req);
    await requireUser(req, 'owner');
    const name = String((req.method === 'GET' ? req.query.name : (req.body || {}).name) || '');
    if (!ALLOW[name]) throw new HttpError(400, 'この鍵は登録できません');
    if (req.method === 'GET') return send(res, 200, { name, set: !!(await getToken(name)) });
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    const value = String((req.body || {}).value || '').trim();
    if (!ALLOW[name].test(value)) throw new HttpError(400, `鍵の形が正しくありません（${HINT[name]}）`);
    await setToken(name, value);
    await logActivity('鍵の登録', { type: '鍵を登録', name });
    send(res, 200, { name, set: true });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : '登録できませんでした' });
  }
}
