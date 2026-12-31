-- 経理ノート（Cloudflare版）D1 の表。Supabase版（keiri-note/supabase/schema.sql）と同じ列。
-- 権限は Worker で確かめる（閲覧＝登録メンバー、書き込み＝owner、削除はだれにもさせない）。
-- jsonb の列は文字列（JSON）で持ち、Worker が読み書きのときに変換する。
create table if not exists app_users (user_id text primary key, email text not null unique, role text not null default 'viewer' check (role in ('owner','viewer')), created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
create table if not exists settings (key text primary key, value text);
create table if not exists months (ym text primary key, sales integer, ordinary integer, net integer, status text);
create table if not exists entries (id text primary key, date text, ym text, item text, part text, title text not null check (length(title) <= 300), detail text check (length(detail) <= 20000), journals text, status text, decided_by text, decided_at text, from_proposal text);
create table if not exists proposals (id text primary key, date text, ym text, item text, part text, title text not null, detail text, proposal text, journals text, status text not null default '提案', comment text, decided_by text, decided_at text);
create table if not exists issues (id text primary key, item text, title text not null check (length(title) <= 300), detail text check (length(detail) <= 20000), status text not null default '未解決', created_at text, resolved_at text, resolution text);
create table if not exists chats (id integer primary key autoincrement, item text not null, sender text not null, text text not null check (length(text) <= 5000), created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
create table if not exists rules (id integer primary key autoincrement, part text, text text not null);
create table if not exists recon (name text primary key, source text, balance integer, status text, as_of text);
create table if not exists advice (id integer primary key autoincrement, date text, title text, body text);
create table if not exists invoices (id integer primary key autoincrement, date text, source text, vendor text, amount text, regno text, status text, journal text, subject text, files text, ext_id text unique);
create table if not exists files (path text primary key check (instr(path,'..') = 0), item text not null, sub text, name text not null, size integer, uploaded_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), status text not null default '未処理' check (status in ('未処理','処理済')), processed_at text, note text, reading text, orig_path text unique);
create table if not exists sync_status (kind text primary key, at text, info text);
create table if not exists mf_journals (id text primary key, number integer, date text, remarks text, data text);
create table if not exists integration_tokens (name text primary key, value text, updated_at text default (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
create table if not exists activity_log (id integer primary key autoincrement, at text default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), actor text, data text);
create index if not exists mf_journals_date on mf_journals(date);
create index if not exists files_status on files(status);
-- 社員ごとの権限（2026-12-28）：owner＝全部／approver＝処理案の承認／staff＝資料を上げるだけ／viewer＝見るだけ。消さずに active=0 で無効にする。
-- app_users（前からの owner／viewer）は残し、members に無い人は app_users の権限で通す。書き込みは owner だけ（worker.js で強制）。
create table if not exists members (email text primary key check (instr(email,'@') > 1 and length(email) <= 200), role text not null check (role in ('owner','approver','staff','viewer')), name text check (name is null or length(name) <= 40), active integer not null default 1 check (active in (0,1)), created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at text);
-- 会計ソフトに書き出す仕訳の行（決裁済みの記録 entries に1対多でつく）。弥生会計・マネーフォワードの取り込み用CSVはここから作る。
create table if not exists journal_lines (id integer primary key autoincrement, entry_id text not null, slip text not null, line integer not null default 1, date text not null, debit_account text, debit_sub text, debit_tax text, debit_amount integer, debit_tax_amount integer, credit_account text, credit_sub text, credit_tax text, credit_amount integer, credit_tax_amount integer, partner text, memo text check (memo is null or length(memo) <= 200), created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
create index if not exists journal_lines_entry on journal_lines(entry_id);

create table if not exists autobook_runs (at text primary key, info text, plan text, review text, result text);
