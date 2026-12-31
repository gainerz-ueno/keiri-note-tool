// 経理ノート（Cloudflare 版）：画面の supabase 呼び出しを、そのまま Cloudflare（/api/db・/api/file）に送る取り次ぎ。
// 画面の作りを変えずに移すため、使っている形（from/select/insert/upsert/update/eq/gte/lte/in/order/range/single/maybeSingle、storage、auth）だけ用意する。
(function () {
  const post = async (body) => {
    const r = await fetch('/api/db', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
    let j = {}; try { j = await r.json(); } catch (e) { /* 空 */ }
    if (!r.ok) return { data: null, error: { message: j.error || ('通信できませんでした（' + r.status + '）') } };
    return { data: j.data, count: j.count, error: null };
  };

  class Q {
    constructor(table) { this.q = { table, op: 'select', filters: [] }; this._single = null; }
    select(cols, opts) {
      if (this.q.op === 'insert') { this.q.returning = String(cols || '').split(',')[0].trim() || null; return this; }
      this.q.cols = cols || '*'; if (opts && opts.count) { this.q.count = true; this.q.head = !!opts.head; } return this;
    }
    insert(rows) { this.q.op = 'insert'; this.q.rows = rows; return this; }
    upsert(rows, opts) { this.q.op = 'upsert'; this.q.rows = rows; this.q.onConflict = opts && opts.onConflict; this.q.ignore = !!(opts && opts.ignoreDuplicates); return this; }
    update(values) { this.q.op = 'update'; this.q.values = values; return this; }
    eq(c, v) { this.q.filters.push([c, 'eq', v]); return this; }
    neq(c, v) { this.q.filters.push([c, 'neq', v]); return this; }
    gte(c, v) { this.q.filters.push([c, 'gte', v]); return this; }
    lte(c, v) { this.q.filters.push([c, 'lte', v]); return this; }
    gt(c, v) { this.q.filters.push([c, 'gt', v]); return this; }
    lt(c, v) { this.q.filters.push([c, 'lt', v]); return this; }
    in(c, v) { this.q.filters.push([c, 'in', v]); return this; }
    is(c, v) { this.q.filters.push([c, v === null ? 'is' : 'notis']); return this; }
    order(c, o) { (this.q.order = this.q.order || []).push({ col: c, asc: !(o && o.ascending === false) }); return this; }
    range(a, b) { this.q.offset = a; this.q.limit = b - a + 1; return this; }
    limit(n) { this.q.limit = n; return this; }
    single() { this._single = 'one'; return this; }
    maybeSingle() { this._single = 'maybe'; return this; }
    async run() {
      if (this.q.op === 'select' && this._single) this.q.limit = 2;
      const r = await post(this.q);
      if (r.error) return r;
      let data = r.data;
      if (this._single) {
        const a = Array.isArray(data) ? data : (data == null ? [] : [data]);
        if (this._single === 'one' && a.length !== 1) return { data: null, error: { message: '1件だけのはずが ' + a.length + ' 件でした' } };
        data = a[0] || null;
      }
      return { data, count: r.count, error: null };
    }
    then(ok, ng) { return this.run().then(ok, ng); }
  }

  let meCache = null;
  const me = async () => {
    if (meCache) return meCache;
    const r = await fetch('/api/me', { credentials: 'same-origin' });
    if (!r.ok) return null;
    meCache = await r.json(); return meCache;
  };

  window.supabase = {
    createClient() {
      return {
        from: (t) => new Q(t),
        storage: {
          from: () => ({
            async createSignedUrl(path) { return { data: { signedUrl: '/api/file?path=' + encodeURIComponent(path) }, error: null }; },
            async upload(path, file, opts) {
              const r = await fetch('/api/file?path=' + encodeURIComponent(path), { method: 'POST', headers: { 'Content-Type': (opts && opts.contentType) || 'application/octet-stream' }, body: file, credentials: 'same-origin' });
              if (r.ok) return { data: { path }, error: null };
              let j = {}; try { j = await r.json(); } catch (e) { /* 空 */ }
              return { data: null, error: { message: j.error || ('アップロードできませんでした（' + r.status + '）') } };
            },
          }),
        },
        auth: {
          // ログインは Cloudflare Access（Google）が入口で済ませている
          async getSession() { const m = await me(); return { data: { session: m ? { user: { id: m.email, email: m.email }, access_token: 'cf-access' } : null }, error: null }; },
          async signOut() { meCache = null; location.href = '/cdn-cgi/access/logout'; return { error: null }; },
          async signInWithOAuth() { location.reload(); return { error: null }; },
          async signInWithOtp() { location.reload(); return { error: null }; },
          onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
        },
      };
    },
  };
})();
