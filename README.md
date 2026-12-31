# 経理ノート（中小企業向け・無料）

領収書・請求書・通帳などの資料を置き、AIが読み取り、処理案の決裁と記録までをひとつにまとめる経理の道具です。
御社の Cloudflare の中に入れて使います。データは御社の Cloudflare の中だけに置かれます。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/gainerz-ueno/keiri-note-tool)

## 先にご用意いただくもの
- Cloudflare のアカウント（無料）
- GitHub のアカウント（無料。経理ノートのプログラムの写しが御社の GitHub に置かれます）
- 経理ノートで使う AI の鍵（おすすめは Google の Gemini。Claude・ChatGPT の鍵でも動きます）
  - Gemini の鍵は https://aistudio.google.com/apikey で作れます。

## かかる費用
- Cloudflare：画面を見る・入力する・資料を置くだけなら、無料の範囲で使えます。マネーフォワードからの取り込みや資料の読み取りが多い場合は、Cloudflare の有料プラン（Workers Paid）が必要になることがあります。
- AI の鍵：使った分だけ、AI の会社の料金がかかります（チャットの月額プランとは別です）。

## 入れ方
1. 上の「Deploy to Cloudflare」のボタンを押してください。
2. Cloudflare にログインし、GitHub とつないでください。
3. 「Cloudflare Accessで保護」をオンにしてから、「デプロイ」を押してください。データの置き場（D1）と資料の置き場（R2）は自動で作られます。
4. 終わると経理ノートのアドレス（〜.workers.dev）が出ます。

## 自分たちだけが開けるようにする（必ず行ってください）
Cloudflare の画面で、入れた経理ノート（Worker）を開き、Cloudflare Access で守ってください。御社のメールのドメインだけが入れるようにします。手順は Cloudflare の説明をご覧ください：https://developers.cloudflare.com/workers/configuration/cloudflare-access/
- 50人までは無料で使えます。
- 守った後、最初に経理ノートを開いた人が「全部できる人」になります。最初は必ず責任者の方が開いてください。

## はじめの設定
最初に開くと「はじめの設定」が出ます。入れるのは、会社名・決算月・使う AI と鍵・会計ソフトだけです。
過去の仕訳（マネーフォワード クラウド会計はそのまま読み込み、弥生会計・freee 会計などは仕訳帳の CSV）を読み込むと、AI が勘定科目・口座・仕訳の癖を覚えます。

## 社員を足す
経理ノートの「社員と権限」で、メールアドレスと、できること（全部できる／処理案を承認する／資料を上げるだけ／見るだけ）を登録してください。Cloudflare Access の入口でも、その人のメールアドレスを通す設定が必要です。

## 守っていること
- 鍵は御社の Cloudflare の中にだけ保存し、画面には出しません。
- 仕訳の削除や、会計ソフトの今ある仕訳の変更は行いません。
