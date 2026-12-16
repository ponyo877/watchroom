# watchroom Worker

`watchroom.ponyo877.com` を Cloudflare Workers で動かすための実装。以前の Go の API サーバ + Redis + nginx（VM 1 台）を置き換える。

| 以前 | 現在 |
|---|---|
| nginx の静的配信、SPA の fallback、`/en/` | Workers static assets（`../web/dist`）と `src/index.ts` |
| Go の API（`cmd/api-server`） | `src/api.ts` |
| Redis | `Store` Durable Object 内蔵の SQLite（`src/store.ts`） |
| 1 分ごとの部屋の掃除 | `Store` の alarm。対象になりうる部屋があるあいだだけ動く |
| YouTube API のメモリキャッシュ | `Store` の `cache` テーブル（検索 1 時間、動画 24 時間） |
| R2 への署名つき URL | `src/upload.ts`（aws4fetch） |

動画の同期とチャットの配信は、以前と同じくブラウザ間の SkyWay で行う。Worker はトークンの発行と、履歴や人数の保存だけをする。

## 開発とデプロイ

```sh
npm install
npm run build:web     # フロントエンド（API クライアントの生成を含む）
npm run check         # 型チェック
npm run dev           # .dev.vars に秘密値が要る（wrangler.jsonc の secrets.required）
npm run deploy
```

新しい環境に初めてデプロイするときは、`npx wrangler deploy --secrets-file <file>` で秘密値を渡す。

## 互換性の確認

```sh
ADMIN=user:password node test/scenario.mjs <base-url-1> mt1 > a.json
ADMIN=user:password node test/scenario.mjs <base-url-2> mt1 > b.json
diff a.json b.json
```

部屋の掃除を待つので 1 分あまりかかる。処理済みの通報が 1 件残るため、本番ではなく `npx wrangler deploy --name watchroom-staging` で作った検証用の Worker に流す。

## 切り替えと切り戻し

`watchroom.ponyo877.com` の DNS（A レコード）は変えず、`wrangler.jsonc` の `routes` で Worker を前段に置いている。
`routes` を消してデプロイすると、A レコードが指すサーバに戻る。
