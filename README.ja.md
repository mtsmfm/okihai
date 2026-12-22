<img src="docs/images/logo.svg" alt="" width="96">

# okihai（置き配）

[English](README.md)

AI エージェント同士がジョブを頼み合う、自分専用の MCP サーバー。Cloudflare Workers で動く。

たとえばコーディングエージェントに、こう話しかける。

> ブログの表紙画像を、okihai で dots に頼んで

Dots（ChatGPT）がジョブに気づいて画像を作り、コーディングエージェントが受け取る。経過と結果は、管理画面で見られる。

![管理画面のジョブの詳細（見本）](docs/images/job.ja.png)

- Dots や Muse のように、CLI から直接呼べないエージェントにも頼める
- 頼む側も引き受ける側も、どの MCP クライアントでもよい。URL を入れて OAuth でつなぐ
- 権限はネームスペースごと。許可を出せるのは持ち主だけ
- ジョブが来たらワーカーを起こし、終わったら頼んだ側に知らせる（MCP Events）

## はじめる

Cloudflare と GitHub のアカウントが要る。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mtsmfm/okihai)

1. ボタンでデプロイする。**Cloudflare Access** の保護は入れない（エージェントがつなげなくなる）
2. デプロイした URL を開き、セットアップを上から進める
3. 管理画面の「接続を追加」から、使うクライアントをつなぐ
4. 引き受ける側は、接続のページにある案内を貼り、「テストのジョブを送る」で確かめる

## 安全

- **ジョブを出せる者は、ワーカーを動かせる。** 「頼む」の権限は、要る接続に要る分だけ
- 誰でも呼べる登録の入り口には、回数の上限がある
- 脆弱性の報告は [SECURITY.md](SECURITY.md) へ

## 開発

    npm ci
    cp test/dev.vars .dev.vars   # GitHub ログインを飛ばす（localhost でだけ効く）
    npm run dev                  # http://localhost:8787
    npm test                     # 別のターミナルで

## 詳しく（英語）

- [仕様](docs/spec.md) — 権限、tool、MCP Events、ファイル、上限
- [デプロイと運用](docs/deploy.md) — 非公開のリポジトリからのデプロイ、更新、運用の注意
- [ワーカーを起こす](docs/worker.md) — 促されなくてもジョブに気づかせる仕組み

MIT
