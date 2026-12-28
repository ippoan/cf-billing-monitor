# cf-billing-monitor

毎朝 06:00 JST (cron `0 21 * * *` UTC) に日次レポートをメール配信する Cloudflare Worker。
配信は CF **Email Routing** の `send_email` binding (credential 不要) で
`m.tama.ramu@gmail.com` 宛、`mtamaramu.com` ゾーン発。

## 配信レポート (毎朝 2 通)

| 件名 | 内容 | ソース |
|---|---|---|
| `[CF Billing] YYYY-MM-DD 使用量レポート` | Workers / R2 / DO / KV / Containers / Supabase の使用量・概算コスト・前日比・月累計、Observability (ログ・トレース) の取り込み GB / 保存 GB-month、請求書の全項目の消費率グラフ | CF GraphQL Analytics + Billing API + Billable Usage API + Supabase API |
| `[Flickr] YYYY-MM-DD …` | カメラ→Flickr パイプラインの撮影日別 (20 日窓) 登録/アップロードと残数・消化位置 | [ippoan/cf-flickr-cam-worker](https://github.com/ippoan/cf-flickr-cam-worker) `ReportEntrypoint.dailyStats()` RPC (Refs #18) |

2 通は独立の try/catch で送る — 片方の失敗で他方を巻き込まない。flickr 側は
**集計の取得に失敗しても `[Flickr] … 取得失敗 ⚠️` を 1 通送る** (握り潰して無音で
止まると気付けない、Refs #18)。

供給元は 2026-07-08 まで `ippoan/rust-flickr` (Cloud Run) の `GET /stats` だったが、
パイプラインが cf-flickr-cam-worker へ移行し Cloud Run が廃止されたため RPC に
付け替えた。新パイプラインには verify 相当の工程が無いため、旧レポートにあった
**「検証済」列と「未検証残」は無い**。

## 手動実行

billing は公開 HTTP パスから手動実行できる:

```sh
curl https://cf-billing-monitor.m-tama-ramu.workers.dev/trigger          # billing
```

flickr レポートは**外部公開していない**。手動トリガーは service binding 経由の
RPC method `triggerFlickrReport()` に集約してあり、外部 HTTP からはメール送信を
発火できない (cron による日次配信は従来どおり)。binding を持つ別 Worker から:

```ts
await env.CF_BILLING_MONITOR.triggerFlickrReport();
```

## 構成

| path | 役割 |
|---|---|
| `src/index.ts` | scheduled / fetch handler、billing レポート本体 (`runReport`) |
| `src/flickr-report.ts` | flickr レポート (cam worker RPC → HTML → mimetext、失敗時メールも) |
| `src/email.ts` | billing メールの HTML 組み立て |
| `src/graphql.ts` / `src/billing.ts` / `src/supabase.ts` | 各種メトリクス取得 |
| `src/observability.ts` | Observability 使用量 (Billable Usage API、2026-12-01 からの GB 課金に対応。無料枠 50 GB / 10 GB-month、1 GB/日 超でアラート) |
| `src/invoice-items.ts` | 請求書の全項目 (一番上のグラフ)。Billable Usage API の行を優先し、無ければ GraphQL。どちらも無ければ「取得不可」。無料枠の 80% 超でアラート |
| `src/pricing.ts` / `src/storage.ts` | 料金計算・KV の無料枠アラート (各 operation が無料枠の 80% 超で警告) / KV 履歴 (前日比・月累計)、請求期間の開始日 |

## bindings / vars (wrangler.toml)

- `EMAIL` — `send_email` (destination は Email Routing で verify 済みであること)
- `CF_API_TOKEN` / `SUPABASE_PAT` — CF Secrets Store
- `BILLING_HISTORY` — KV (日次スナップショット)
- `CF_ACCOUNT_ID` — plain vars
- `FLICKR_CAM` — service binding (`cf-flickr-cam-worker`, entrypoint `ReportEntrypoint`)

## デプロイ

PR merge で CI (`frontend-ci.yml`) が `npx wrangler deploy` を実行する (single-env)。
手動 deploy は不要。
