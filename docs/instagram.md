# Instagram フィード

トップページの「Instagram」欄に、@iida_eye_clinic の最新の投稿 (最大6件) をサムネイルで表示する。

## 仕組み

```
[Instagram Graph API] ←1時間ごと(cron)─ [Worker: src/worker/] ─保存→ [KV: INSTAGRAM_KV]
                                                │
ブラウザ ── GET /api/instagram ─────────────────┘ (KV の内容を返すだけ。5分キャッシュ)
```

- サイト本体は今まで通り `dist/` の静的配信。Worker が動くのは `/api/*` と cron だけ (`wrangler.jsonc` の `run_worker_first` / `triggers`)
- 閲覧者のアクセスが Instagram API に直接届くことはない。トークンもブラウザには渡らない
- プレビュー (main 以外のブランチ) には KV を割り当てない。Worker はメモリで代用し、アクセス時に取得する。cron もプレビューでは動かない
- KV が空のとき (初回・プレビュー) は、`/api/instagram` へのアクセス時にその場で取得する。KV の内容が1時間より古ければ、それを返したうえで裏で取り直す
- 取得できないとき (トークン未設定・API障害・開発サーバー) は、紹介文と「Instagramを見る」ボタンだけの表示になる
- **キャプション (投稿の本文) は表示しない**。サイトに載せた時点で医療広告ガイドラインの対象になりうるため、画像とリンクのみ。過去の投稿で載せたくないものは「投稿を除外する」で外す
- 画像は Instagram の配信サーバー (CDN) から直接読み込む。画像URLには期限があるため、1時間ごとの取得で更新している

## トークン

現在使っているのは、Meta のビジネス設定で作ったシステムユーザー (アプリ「イイダ眼科医院HP連携」) のトークン。

- `EAA…` で始まる、**有効期限なし** のトークン。更新作業は不要
- 必要な権限: `instagram_basic`、`pages_show_list` (`pages_read_engagement` も付与済み)
- システムユーザーに、Instagram アカウントとつながった Facebook ページが「アセット」として割り当てられている必要がある。Worker はトークンから Instagram ビジネスアカウントのIDを自動で調べる (`/me/accounts`)
- 自動で調べられない場合は、`wrangler.jsonc` の `vars` に `INSTAGRAM_USER_ID` (Instagram ビジネスアカウントのID、数字) を追加する

`IGAA…` で始まるトークン (Instagramログイン方式、60日で失効) に切り替えた場合も、そのまま動く。その場合は Worker が7日ごとに自動で延長し、新しいトークンを KV に保存する。

**トークンはリポジトリ・チャット・メールに書かない。** 保存場所は Cloudflare のシークレットだけにする。

## 初回設定 (院長が行う)

### 1. トークンをシークレットに登録する

1. Cloudflare ダッシュボード → **Workers & Pages** → `iida-eye-clinic-web`
2. **Settings** → **Variables and Secrets** → **+ Add**
3. Type: **Secret**、Variable name: `INSTAGRAM_TOKEN`、Value: トークンを貼り付け → **Deploy**

4. 同じ画面の切り替えで **Previews Base** を選び、同じく Secret `INSTAGRAM_TOKEN` を登録する (プレビューは本番のシークレットを引き継がないため。プレビューURLで確認しないなら不要)

注意: 「Build」設定の **Build variables** (SITE_URL などを入れている場所) ではない。ビルド時ではなく、実行時に Worker が読むシークレットに登録する。

手元のターミナルから登録する場合は `pnpm exec wrangler secret put INSTAGRAM_TOKEN` (本番)、`pnpm exec wrangler preview base-config secret put INSTAGRAM_TOKEN` (Previews Base)。入力は画面に表示されない。

### 2. KV (保存領域) を確認する

`wrangler.jsonc` の `kv_namespaces` には id を書いていない。この PR をデプロイすると、wrangler が KV ネームスペースを自動で作成する。

- 確認: Cloudflare ダッシュボード → **Storage & Databases** → **Workers KV** に、`iida-eye-clinic-web` で始まる名前のネームスペースができている
- 自動作成されずにデプロイが失敗した場合: 上の画面で **Create** から名前 `iida-eye-clinic-web-instagram` で作成し、表示された ID を `wrangler.jsonc` に `"kv_namespaces": [{ "binding": "INSTAGRAM_KV", "id": "<ID>" }]` の形で追記する

### 3. 表示を確認する

1. ブラウザで `https://<公開URL>/api/instagram` を開く。`{"items":[{"id":…,"permalink":"https://www.instagram.com/p/…","image":…}], "fetchedAt":…}` が返れば成功
   - `{"items":[],"error":"unavailable"}` (503) の場合は取得に失敗している。下の「ログの見方」で原因を確認する
2. トップページの Instagram 欄に、最新の投稿が6件並ぶ。タップすると Instagram の投稿が開く
3. スマホ幅でも3列で並ぶ

プレビューURL (main 以外のブランチ) で確認する場合: プレビューは作成された時点の「Previews Base」のシークレットを受け取る。Previews Base に登録する **前に** 作られたプレビューにはトークンが入らないため、その場合は `pnpm exec wrangler preview secret put INSTAGRAM_TOKEN --name <ブランチ名>` でそのプレビューに登録する。

## 運用

### 投稿を除外する

載せたくない投稿がある場合、その投稿のURL `https://www.instagram.com/p/XXXX/` の `XXXX` を `wrangler.jsonc` の `INSTAGRAM_EXCLUDE` にカンマ区切りで書いて main に push する。次の取得 (最大1時間後) から表示されなくなる。

```jsonc
"vars": { "INSTAGRAM_EXCLUDE": "DAbc123xyz,DAdef456uvw" },
```

### ログの見方

Cloudflare ダッシュボード → `iida-eye-clinic-web` → **Observability** → Logs で `instagram:` を検索する。

| ログ | 意味・対処 |
| --- | --- |
| `instagram: 6 posts cached` | 正常 (cron の実行ごと) |
| `INSTAGRAM_TOKEN is not set` | シークレット未登録。初回設定の1を行う |
| `media fetch failed: Error validating access token` | トークンが無効化された。再発行して登録し直す |
| `Instagram business account not found` | システムユーザーにページが割り当てられていない。ビジネス設定で割り当てるか `INSTAGRAM_USER_ID` を設定する |
| `token refresh failed` | (IGAA トークンのみ) 延長に失敗。60日以内に解決しないと失効する |

### トークンが漏れた・作り直すとき

1. Meta ビジネス設定 → **ユーザー** → **システムユーザー** → `HP Feed Sync` → トークンを **無効化**
2. 同じ画面で新しいトークンを生成 (アプリ「イイダ眼科医院HP連携」、有効期限「なし」、権限 `instagram_basic` / `pages_show_list`)
3. 初回設定の1と同じ手順で `INSTAGRAM_TOKEN` を上書き登録する。KV に残っている古いトークンより、新しいシークレットが自動で優先される

## 開発・テスト

- `pnpm test` : `src/worker/instagram.ts` の単体テスト (`tests/instagram.test.mjs`)。実際の API には接続しない
- `pnpm dev` では `/api/instagram` がないため、Instagram 欄は紹介文とボタンだけになる (正常)
- Worker ごと手元で動かす場合: `pnpm build` のあと、`.dev.vars` (コミットしない) に `INSTAGRAM_TOKEN=…` を書いて `pnpm exec wrangler dev`。cron は `curl "http://localhost:8787/cdn-cgi/handler/scheduled"` で実行できる

## 未確認

- プライバシーポリシーへの記載 (Instagram の画像を外部から読み込むこと) [要確認]
