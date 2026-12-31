# 経理ノート（中小企業向け）

領収書・請求書・通帳などの資料を置き、AIが読み取り、処理案の決裁と記録までをひとつにまとめる経理の道具です。
御社の Cloudflare の中に入れて使います。データは御社の Cloudflare の中だけに置かれます。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/gainerz-ueno/keiri-note-tool)

## 先にご用意いただくもの
- Cloudflare のアカウント
- GitHub のアカウント（無料。経理ノートのプログラムの写しが御社の GitHub に置かれます）
- 経理ノートで使う AI の鍵（おすすめは Google の Gemini。Claude・ChatGPT の鍵でも動きます）
  - Gemini の鍵は https://aistudio.google.com/apikey で作れます。

## 入れる前に Cloudflare で済ませること（必ず行ってください）
済ませずに入れると、途中で止まります。
1. Cloudflare に支払い方法（クレジットカードなど）を登録してください。
2. Workers の有料プラン（Workers Paid、月5ドル）に切り替えてください。無料プランは1回の処理の計算時間が10ミリ秒までです。マネーフォワードからの毎朝の自動取り込みは、実際の会社のデータで1回あたり最大で約0.6秒かかっており、無料プランでは止まります。
   https://developers.cloudflare.com/workers/platform/pricing/
3. R2（資料の置き場）を有効にしてください。月10GBまでは料金がかかりません。
   https://developers.cloudflare.com/r2/get-started/
4. Zero Trust（ログインの入口 Access）を始めてください。50人までは無料のプランで使えます。
   https://developers.cloudflare.com/cloudflare-one/setup/

## かかる費用
- Cloudflare：Workers の有料プラン 月5ドル（毎月1,000万回の呼び出しまで含まれます）。R2 は月10GBまで、Access は50人まで料金がかかりません。経理ノート自体の利用料はかかりません。
- AI の鍵：使った分だけ、AI の会社の料金がかかります（チャットの月額プランとは別です）。

## 入れ方
1. 上の「Deploy to Cloudflare」のボタンを押してください。
2. Cloudflare にログインし、GitHub とつないでください。
3. 「OWNER_EMAIL」の欄に、経理ノートの責任者（全部できる人）のメールアドレスを入れてください。最初はこの人だけがログインできます。
4. 「Cloudflare Accessで保護」をオンにしてから、「デプロイ」を押してください。データの置き場（D1）と資料の置き場（R2）は自動で作られます。
5. 終わると経理ノートのアドレス（〜.workers.dev）が出ます。

OWNER_EMAIL を入れ忘れたときは、Cloudflare の画面で経理ノート（Worker）を開き、「設定」の「ランタイム変数とシークレット」で「変数を追加する」から OWNER_EMAIL を足してください。

## 自分たちだけが開けるようにする（必ず行ってください）
「Cloudflare Accessで保護」をオンにしただけでは、試し用のアドレス（プレビュー）しか守られません。本番のアドレスも守るため、次を行ってください。
1. Cloudflare の画面で、入れた経理ノート（Worker）を開き、上の「セキュリティ」を押してください。
2. 「アクセスを有効化」（すでに有効なら「Worker ポリシーを管理する」）を押してください。
3. 「スコープ」で「すべての Traffic」を選んでください。
4. 「認証ポリシー」で「Cloudflare アカウント」（Cloudflare のアカウントの人だけ）か、「メールドメイン」（御社のメールの人だけ）を選び、「Access を適用」を押してください。
5. 経理ノートのアドレスを開き、Cloudflare Access のログイン画面が出れば守られています。
- 守った後、OWNER_EMAIL に入れた責任者の方が最初に開いてください。その方が「全部できる人」になります。

## はじめの設定
最初に開くと「はじめの設定」が出ます。入れるのは、会社名・決算月・使う AI と鍵・会計ソフトだけです。
過去の仕訳（マネーフォワード クラウド会計はそのまま読み込み、弥生会計・freee 会計などは仕訳帳の CSV）を読み込むと、AI が勘定科目・口座・仕訳の癖を覚えます。

## 社員を足す
経理ノートの「社員と権限」で、メールアドレスと、できること（全部できる／処理案を承認する／資料を上げるだけ／見るだけ）を登録してください。Cloudflare Access の入口でも、その人のメールアドレスを通す設定が必要です。

## 守っていること
- 鍵は御社の Cloudflare の中にだけ保存し、画面には出しません。
- 仕訳の削除や、会計ソフトの今ある仕訳の変更は行いません。
