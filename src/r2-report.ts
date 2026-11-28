// R2 ストレージ日次レポート — バケット別に「どこで・どれだけ」保管しているかを
// 別メールで出す。
//
// 課金の単位は GB-month = 請求期間 (30 日) の「日ごとのピーク保管量」の平均
// (https://developers.cloudflare.com/r2/pricing/)。無料枠 10 GB-month を超えた分が
// $0.015/GB-month。GraphQL の r2StorageAdaptiveGroups を日 × バケットで取り、
// 日ごとの max を足して 30 で割る。期間内に作られたバケットは作成前の日が 0 扱い。
import { createMimeMessage } from "mimetext";
import { PRICING } from "./pricing";

const GIB = 1024 ** 3;
export const R2_PERIOD_DAYS = 30;

export interface R2StorageRow {
  date: string;        // YYYY-MM-DD
  bucketName: string;
  bytes: number;       // payloadSize + metadataSize (その日の max)
  objectCount: number;
}

export interface R2BucketSummary {
  bucketName: string;
  latestBytes: number;
  latestObjects: number;
  /** 7 日前 (データが無ければ null = 期間中に新設) */
  weekAgoBytes: number | null;
  gbMonth: number;
}

export interface R2StorageSummary {
  periodStart: string;
  periodEnd: string;
  latestDate: string | null;
  totalLatestBytes: number;
  totalGbMonth: number;
  /** データの無い残り日数も今の量のまま続いたときの GB-month 見込み */
  projectedGbMonth: number;
  projectedCost: number;
  buckets: R2BucketSummary[];  // latestBytes 降順
  daily: Array<{ date: string; totalBytes: number; topBytes: number }>;
  topBucket: string | null;
}

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";

export async function fetchR2StorageRows(
  token: string,
  accountId: string,
  startDate: string, // YYYY-MM-DD
  endDate: string,
): Promise<R2StorageRow[]> {
  const query = `
    query R2StorageByBucket($accountTag: string!, $startDate: Date!, $endDate: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          r2StorageAdaptiveGroups(
            limit: 10000
            filter: { date_geq: $startDate, date_leq: $endDate }
          ) {
            max { payloadSize metadataSize objectCount }
            dimensions { date bucketName }
          }
        }
      }
    }
  `;
  const resp = await fetch(GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { accountTag: accountId, startDate, endDate } }),
  });
  if (!resp.ok) throw new Error(`GraphQL API error: ${resp.status} ${await resp.text()}`);
  const data = (await resp.json()) as {
    errors?: Array<{ message: string }> | null;
    data?: {
      viewer?: {
        accounts?: Array<{
          r2StorageAdaptiveGroups?: Array<{
            max: { payloadSize: number; metadataSize: number; objectCount: number };
            dimensions: { date: string; bucketName: string };
          }>;
        }>;
      };
    };
  };
  if (data.errors?.length) throw new Error(`GraphQL errors: ${data.errors.map((e) => e.message).join("; ")}`);
  const groups = data.data?.viewer?.accounts?.[0]?.r2StorageAdaptiveGroups;
  if (!groups) throw new Error("GraphQL: r2StorageAdaptiveGroups が返らない (権限 / account を確認)");
  return groups.map((g) => ({
    date: g.dimensions.date,
    bucketName: g.dimensions.bucketName,
    bytes: (g.max.payloadSize ?? 0) + (g.max.metadataSize ?? 0),
    objectCount: g.max.objectCount ?? 0,
  }));
}

export function addDays(date: string, n: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().split("T")[0];
}

function storageCost(gbMonth: number): number {
  return Math.max(0, gbMonth - PRICING.r2.freeStorageGB) * PRICING.r2.costPerGBMonth;
}

export function summarizeR2Storage(rows: R2StorageRow[], periodEnd: string): R2StorageSummary {
  const periodStart = addDays(periodEnd, -(R2_PERIOD_DAYS - 1));
  const inPeriod = rows.filter((r) => r.date >= periodStart && r.date <= periodEnd);

  // bucket → date → row (同じ日 × バケットが複数来ても max を採る)
  const byBucket = new Map<string, Map<string, R2StorageRow>>();
  for (const r of inPeriod) {
    let m = byBucket.get(r.bucketName);
    if (!m) byBucket.set(r.bucketName, (m = new Map()));
    const prev = m.get(r.date);
    if (!prev || r.bytes > prev.bytes) m.set(r.date, r);
  }
  const dates = [...new Set(inPeriod.map((r) => r.date))].sort();
  const latestDate = dates.at(-1) ?? null;
  const weekAgo = latestDate ? addDays(latestDate, -7) : null;
  const daysCovered = latestDate
    ? Math.round((Date.parse(latestDate) - Date.parse(periodStart)) / 86_400_000) + 1
    : 0;

  const buckets: R2BucketSummary[] = [];
  for (const [bucketName, m] of byBucket) {
    let sumBytes = 0;
    for (const r of m.values()) sumBytes += r.bytes;
    const latest = latestDate ? m.get(latestDate) : undefined;
    const wa = weekAgo ? m.get(weekAgo) : undefined;
    buckets.push({
      bucketName,
      latestBytes: latest?.bytes ?? 0,
      latestObjects: latest?.objectCount ?? 0,
      weekAgoBytes: wa ? wa.bytes : null,
      gbMonth: sumBytes / GIB / R2_PERIOD_DAYS,
    });
  }
  buckets.sort((a, b) => b.latestBytes - a.latestBytes || b.gbMonth - a.gbMonth);

  const totalLatestBytes = buckets.reduce((s, b) => s + b.latestBytes, 0);
  const totalGbMonth = buckets.reduce((s, b) => s + b.gbMonth, 0);
  // データ遅延等で埋まっていない日を現在量で埋めた見込み
  const remainingDays = Math.max(0, R2_PERIOD_DAYS - daysCovered);
  const projectedGbMonth = totalGbMonth + (totalLatestBytes / GIB) * (remainingDays / R2_PERIOD_DAYS);
  const topBucket = buckets[0]?.bucketName ?? null;

  const daily = dates.map((date) => {
    let totalBytes = 0;
    for (const m of byBucket.values()) totalBytes += m.get(date)?.bytes ?? 0;
    const topBytes = topBucket ? byBucket.get(topBucket)?.get(date)?.bytes ?? 0 : 0;
    return { date, totalBytes, topBytes };
  });

  return {
    periodStart,
    periodEnd,
    latestDate,
    totalLatestBytes,
    totalGbMonth,
    projectedGbMonth,
    projectedCost: storageCost(projectedGbMonth),
    buckets,
    daily,
    topBucket,
  };
}

// ---------------- メール ----------------

function esc(s: string): string {
  return s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c] as string);
}

export function fmtBytes(n: number): string {
  if (n >= GIB) return `${(n / GIB).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function fmtCost(n: number): string {
  return n === 0 ? "$0" : `$${n.toFixed(2)}`;
}

const FONT = "font-family:-apple-system,BlinkMacSystemFont,sans-serif";
const S = {
  table: `style="width:100%;border-collapse:collapse;${FONT};font-size:13px"`,
  th: 'style="text-align:left;padding:6px 8px;background:#f5f5f5;border-bottom:2px solid #ddd;font-weight:600;white-space:nowrap"',
  thR: 'style="text-align:right;padding:6px 8px;background:#f5f5f5;border-bottom:2px solid #ddd;font-weight:600;white-space:nowrap"',
  td: 'style="padding:4px 8px;border-bottom:1px solid #eee;white-space:nowrap"',
  tdR: 'style="text-align:right;padding:4px 8px;border-bottom:1px solid #eee;font-variant-numeric:tabular-nums;white-space:nowrap"',
  section: 'style="margin:18px 0 8px;font-size:15px;font-weight:700;color:#333;border-left:4px solid #f6821f;padding-left:8px"',
  summary: `style="background:#fff8e1;border:1px solid #ffe082;border-radius:6px;padding:12px 16px;margin:12px 0;${FONT};font-size:13px"`,
  alert: `style="background:#ffebee;border:1px solid #ef9a9a;border-radius:6px;padding:12px 16px;margin:12px 0;${FONT};font-size:13px"`,
};
const TOP_COLOR = "#f6821f";
const OTHER_COLOR = "#90a4ae";

function shareBar(pct: number, color: string): string {
  const w = Math.max(0, Math.min(100, pct));
  return `<div style="display:inline-block;vertical-align:middle;background:#eee;border-radius:3px;height:12px;width:140px;overflow:hidden"><div style="background:${color};height:100%;width:${w.toFixed(1)}%;min-width:${w > 0 ? "2px" : "0"}"></div></div>`;
}

function weekChange(b: R2BucketSummary): string {
  if (b.weekAgoBytes === null) return b.latestBytes > 0 ? '<span style="color:#d32f2f">新規</span>' : "-";
  const d = b.latestBytes - b.weekAgoBytes;
  if (Math.abs(d) < 1024 ** 2) return '<span style="color:#999">±0</span>';
  const color = d > 0 ? "#d32f2f" : "#388e3c";
  return `<span style="color:${color}">${d > 0 ? "+" : "−"}${fmtBytes(Math.abs(d))}</span>`;
}

/** 日別の保管量 (縦棒、最大バケット = 橙 / その他 = 灰)。メールなので table で描く。 */
function dailyChart(s: R2StorageSummary): string {
  if (s.daily.length === 0) return "";
  const H = 120;
  const max = Math.max(...s.daily.map((d) => d.totalBytes), 1);
  const cols = s.daily
    .map((d) => {
      const topH = Math.round((d.topBytes / max) * H);
      const otherH = Math.round(((d.totalBytes - d.topBytes) / max) * H);
      return `<td style="vertical-align:bottom;padding:0 1px" title="${d.date}: ${fmtBytes(d.totalBytes)}"><div style="background:${OTHER_COLOR};height:${otherH}px;font-size:0;line-height:0"></div><div style="background:${TOP_COLOR};height:${topH}px;font-size:0;line-height:0"></div></td>`;
    })
    .join("");
  return `<table style="width:100%;border-collapse:collapse;table-layout:fixed;height:${H}px;border-bottom:1px solid #999"><tr>${cols}</tr></table>
<table style="width:100%;${FONT};font-size:11px;color:#888"><tr><td>${s.daily[0].date}</td><td style="text-align:center">縦軸最大 ${fmtBytes(max)}</td><td style="text-align:right">${s.daily.at(-1)!.date}</td></tr></table>
<p style="${FONT};font-size:11px;color:#888;margin:2px 0"><span style="color:${TOP_COLOR}">■</span> ${esc(s.topBucket ?? "")}　<span style="color:${OTHER_COLOR}">■</span> その他</p>`;
}

export function buildR2HtmlBody(s: R2StorageSummary): string {
  const freeGB = PRICING.r2.freeStorageGB;
  const over = s.projectedGbMonth > freeGB;
  const top = s.buckets[0];
  const topShare = top && s.totalLatestBytes > 0 ? (top.latestBytes / s.totalLatestBytes) * 100 : 0;

  let html = `<div style="max-width:760px;margin:0 auto;${FONT};color:#333">
<h2 style="margin-bottom:4px">R2 ストレージ レポート</h2>
<p style="color:#666;margin-top:0">期間 ${s.periodStart} 〜 ${s.periodEnd}（直近 30 日 ≒ 請求期間）/ 最新データ ${s.latestDate ?? "-"}</p>
<div ${over ? S.alert : S.summary}>
  現在の保管量: <b>${fmtBytes(s.totalLatestBytes)}</b>（バケット ${s.buckets.filter((b) => b.latestBytes > 0).length} 個）<br>
  期間の課金量: <b>${s.projectedGbMonth.toFixed(2)} GB-month</b> / 無料枠 ${freeGB} GB-month<br>
  保管料の見込み: <b>${fmtCost(s.projectedCost)}</b>（超過分 × $${PRICING.r2.costPerGBMonth}/GB-month）${top ? `<br>最大: <b>${esc(top.bucketName)}</b> ${fmtBytes(top.latestBytes)}（全体の ${topShare.toFixed(0)}%）` : ""}
</div>
<div ${S.section}>日別の保管量</div>
${dailyChart(s)}
<div ${S.section}>バケット別（現在の保管量順）</div>
<table ${S.table}>
<tr><th ${S.th}>バケット</th><th ${S.thR}>現在</th><th ${S.th}>割合</th><th ${S.thR}>7日前比</th><th ${S.thR}>オブジェクト</th><th ${S.thR}>GB-month</th><th ${S.thR}>保管料按分</th></tr>`;

  const shown = s.buckets.filter((b) => b.latestBytes > 0 || b.gbMonth > 0);
  for (const b of shown) {
    const pct = s.totalLatestBytes > 0 ? (b.latestBytes / s.totalLatestBytes) * 100 : 0;
    // 無料枠は全体で共有なので、保管料は GB-month 比で按分して見せる
    const share = s.totalGbMonth > 0 ? (b.gbMonth / s.totalGbMonth) * s.projectedCost : 0;
    html += `<tr><td ${S.td}>${esc(b.bucketName)}</td><td ${S.tdR}>${fmtBytes(b.latestBytes)}</td><td ${S.td}>${shareBar(pct, b === top ? TOP_COLOR : OTHER_COLOR)}<span style="font-size:11px;color:#666"> ${pct.toFixed(1)}%</span></td><td ${S.tdR}>${weekChange(b)}</td><td ${S.tdR}>${b.latestObjects.toLocaleString("en-US")}</td><td ${S.tdR}>${b.gbMonth.toFixed(2)}</td><td ${S.tdR}>${share >= 0.005 ? fmtCost(share) : "-"}</td></tr>`;
  }
  html += `<tr><td ${S.td}><b>合計</b></td><td ${S.tdR}><b>${fmtBytes(s.totalLatestBytes)}</b></td><td ${S.td}></td><td ${S.tdR}></td><td ${S.tdR}>${s.buckets.reduce((n, b) => n + b.latestObjects, 0).toLocaleString("en-US")}</td><td ${S.tdR}><b>${s.totalGbMonth.toFixed(2)}</b></td><td ${S.tdR}><b>${fmtCost(s.projectedCost)}</b></td></tr></table>`;
  const empty = s.buckets.length - shown.length;
  if (empty > 0) html += `<p style="font-size:11px;color:#999">空のバケット ${empty} 個は省略。</p>`;
  html += `<p style="font-size:11px;color:#999;margin-top:12px">GB = 2^30 bytes。GB-month = 日ごとのピーク保管量の 30 日平均。Class A/B 操作は日次の使用量レポート側。<br>cf-billing-monitor | 毎日 06:00 JST 自動送信</p></div>`;
  return html;
}

function r2Mail(subject: string, html: string): { subject: string; raw: string } {
  const msg = createMimeMessage();
  msg.setSender({ name: "CF R2 Storage", addr: "billing@mtamaramu.com" });
  msg.setRecipient("m.tama.ramu@gmail.com");
  msg.setSubject(subject);
  msg.addMessage({ contentType: "text/html", data: html });
  return { subject, raw: msg.asRaw() };
}

export function buildR2Email(s: R2StorageSummary, dateStr: string): { subject: string; raw: string } {
  const over = s.projectedGbMonth > PRICING.r2.freeStorageGB;
  const top = s.buckets[0];
  const subject =
    `[CF R2] ${dateStr} ${fmtBytes(s.totalLatestBytes)} / ${s.projectedGbMonth.toFixed(1)} GB-month` +
    (top ? ` (最大 ${top.bucketName})` : "") +
    (over ? ` ${fmtCost(s.projectedCost)} ⚠️` : "");
  return r2Mail(subject, buildR2HtmlBody(s));
}

/** 取得に失敗しても無音で止めない (flickr レポートと同じ方針、Refs #18)。 */
export function buildR2FailureEmail(dateStr: string, error: unknown): { subject: string; raw: string } {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return r2Mail(
    `[CF R2] ${dateStr} 取得失敗 ⚠️`,
    `<div ${S.alert}>R2 のバケット別保管量を GraphQL (r2StorageAdaptiveGroups) から取得できませんでした。<br><br><code>${esc(detail)}</code></div>`,
  );
}
