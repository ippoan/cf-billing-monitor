// メール組み立て・送信（HTML テーブル版）
import { createMimeMessage } from "mimetext";
import type { Comparison } from "./storage";
import type { KVMetrics, WorkerMetrics } from "./graphql";
import type { InvoiceUsage, ItemUsage } from "./invoice-items";
import type { BillingEntry } from "./billing";
import type { SupabaseUsage } from "./supabase";
import { OBS_EST_EVENT_KB, OBS_FREE_EVENTS_MILLIONS, OBS_FREE_INGEST_GB, OBS_FREE_STORAGE_GB_MONTH, type ObservabilityUsage, type V2Probe, type DebugRow } from "./observability";

interface EmailData {
  date: string;
  workerMetrics: WorkerMetrics[];
  comparison: Comparison;
  monthToDate: { workers: number; r2: number; durableObjects: number; containers: number; queues: number; supabase: number; total: number };
  /** 請求期間の開始日 (YYYY-MM-DD) */
  periodStart: string;
  billingHistory: BillingEntry[];
  supabaseUsage: SupabaseUsage | null;
  observabilityUsage: ObservabilityUsage;
  observabilityV2: V2Probe;
  kvMetrics: KVMetrics;
  /** 請求期間の累計から出した KV の推定コスト (USD、税抜き) */
  kvPeriodCost: number;
  invoiceUsage: InvoiceUsage;
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function fmtCost(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtChange(pct: number | null): string {
  if (pct === null) return "-";
  const sign = pct >= 0 ? "+" : "";
  return `${sign}${pct.toFixed(0)}%`;
}

function changeColor(pct: number | null): string {
  if (pct === null) return "#666";
  if (pct > 50) return "#d32f2f";
  if (pct > 0) return "#f57c00";
  if (pct < -20) return "#388e3c";
  return "#666";
}

function freeTag(): string {
  return '<span style="background:#e8f5e9;color:#2e7d32;padding:1px 6px;border-radius:3px;font-size:11px">無料枠内</span>';
}

function costCell(cost: number): string {
  if (cost === 0) return freeTag();
  return `<span style="color:#d32f2f;font-weight:600">${fmtCost(cost)}</span>`;
}

const S = {
  table: 'style="width:100%;border-collapse:collapse;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:13px"',
  th: 'style="text-align:left;padding:6px 10px;background:#f5f5f5;border-bottom:2px solid #ddd;font-weight:600;white-space:nowrap"',
  thR: 'style="text-align:right;padding:6px 10px;background:#f5f5f5;border-bottom:2px solid #ddd;font-weight:600;white-space:nowrap"',
  td: 'style="padding:5px 10px;border-bottom:1px solid #eee;white-space:nowrap"',
  tdR: 'style="text-align:right;padding:5px 10px;border-bottom:1px solid #eee;font-variant-numeric:tabular-nums;white-space:nowrap"',
  section: 'style="margin:16px 0 8px;font-size:15px;font-weight:700;color:#333;border-left:4px solid #f6821f;padding-left:8px"',
  summary: 'style="background:#fff8e1;border:1px solid #ffe082;border-radius:6px;padding:12px 16px;margin:12px 0"',
  alert: 'style="background:#fce4ec;border:1px solid #ef9a9a;border-radius:6px;padding:12px 16px;margin:12px 0;color:#c62828"',
  ok: 'style="background:#e8f5e9;border:1px solid #a5d6a7;border-radius:6px;padding:12px 16px;margin:12px 0;color:#2e7d32"',
};

function fmtCompact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toString();
}

function progressBar(used: number, free: number, label: string, valueStr: string): string {
  // 数字は 100% を超えてもそのまま出す (超過したことが分かるように)。棒の幅だけ 100% で止める。
  const pct = free > 0 ? (used / free) * 100 : 0;
  const pctStr = pct.toFixed(1);
  const barWidth = Math.min(pct, 100).toFixed(1);
  const barColor = pct > 80 ? "#d32f2f" : pct > 50 ? "#f57c00" : "#43a047";
  return `<tr>
  <td style="padding:4px 10px;width:120px;white-space:nowrap">${label}</td>
  <td style="padding:4px 10px;width:100%">
    <div style="background:#e0e0e0;border-radius:4px;height:18px;position:relative;overflow:hidden">
      <div style="background:${barColor};height:100%;width:${barWidth}%;border-radius:4px;min-width:${pct > 0 ? '2px' : '0'}"></div>
    </div>
  </td>
  <td style="padding:4px 10px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;font-size:12px">${valueStr}</td>
  <td style="padding:4px 6px;text-align:right;white-space:nowrap;font-weight:600;font-size:13px;color:${barColor}">${pctStr}%</td>
</tr>`;
}

function buildObservabilitySection(u: ObservabilityUsage): string {
  let html = `<div ${S.section}>Observability（ログ・トレース、請求期間）</div>`;
  if (!u.found) {
    const reason = u.error
      ? `取得失敗: ${u.error}`
      : "Billable Usage API に Observability の行がまだありません（2026-12-01 の GB 課金開始以降に出る見込み）";
    return html + `<p style="margin:4px 0 0 10px;font-size:12px;color:#999">${reason}。ダッシュボードの Observability &gt; Usage で確認してください。</p>` + buildObservabilityDebug(u);
  }
  const est = u.source === "events";
  const ingestLabel = est ? "取り込み(推定)" : "取り込み";
  html += `<table style="width:100%;border-collapse:collapse;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:13px">
${progressBar(u.ingestedGB, OBS_FREE_INGEST_GB, ingestLabel, `${u.ingestedGB.toFixed(2)} GB / ${OBS_FREE_INGEST_GB} GB`)}
${est
    ? progressBar(u.eventsMillions, OBS_FREE_EVENTS_MILLIONS, "イベント数", `${u.eventsMillions.toFixed(2)}M / ${OBS_FREE_EVENTS_MILLIONS}M`)
    : progressBar(u.storedGBMonth, OBS_FREE_STORAGE_GB_MONTH, "保存", `${u.storedGBMonth.toFixed(2)} GB-mo / ${OBS_FREE_STORAGE_GB_MONTH} GB-mo`)}
</table>
<p style="margin:4px 0 0 10px;font-size:12px;color:#666">直近日 (${u.lastDay ?? "-"}) の取り込み: <strong>${u.lastDayIngestedGB.toFixed(2)} GB${est ? `（推定、${(u.lastDayEventsMillions * 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })} 件）` : ""}</strong> | 推定コスト: ${costCell(u.cost)}</p>`;
  if (est) {
    html += `<p style="margin:2px 0 0 10px;font-size:11px;color:#999">API はまだ旧課金（イベント数）の行のみ。GB はイベント数 × ${OBS_EST_EVENT_KB} KB の推定。保存量 (GB-month) は API 未提供のため非表示（12/1 の GB 課金開始後に実測値へ自動で切り替え）。</p>`;
  }
  return html + buildObservabilityDebug(u);
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// 判定調整用 (一時): Observability らしい行だけを束ねて出す。12/1 以降の
// GB 課金の行の ServiceName / 単位が確定したら消す。
function buildObservabilityDebug(u: ObservabilityUsage): string {
  if (u.debugRows.length === 0) return "";
  return `<div style="margin:8px 0 0 10px;font-size:11px;color:#888">Billable Usage API (v1) の Observability 関連行（判定確認用・一時表示）${debugTable(u.debugRows)}</div>`;
}

function debugTable(rows: DebugRow[]): string {
  const td = 'style="padding:2px 6px;border-bottom:1px solid #f0f0f0;white-space:nowrap"';
  const tdR = 'style="padding:2px 6px;border-bottom:1px solid #f0f0f0;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums"';
  let html = `<table style="border-collapse:collapse;font-size:11px;color:#666;margin-top:2px">
<tr><th ${td}>判定</th><th ${td}>ServiceName</th><th ${td}>ChargeDescription</th><th ${td}>単位</th><th ${tdR}>合計量</th><th ${tdR}>日数</th><th ${td}>期間</th></tr>`;
  for (const r of rows) {
    html += `<tr><td ${td}>${r.kind}</td><td ${td}>${esc(r.service)}</td><td ${td}>${esc(r.description)}</td><td ${td}>${esc(r.unit)}</td><td ${tdR}>${r.quantity.toPrecision(4)}</td><td ${tdR}>${r.days}</td><td ${td}>${r.firstDay}〜${r.lastDay}</td></tr>`;
  }
  return html + `</table>`;
}

// v2 (/billable/usage) の確認用 (一時)。GB / GB-month 行が v2 にあるかを見る。
function buildV2ProbeSection(p: V2Probe): string {
  let html = `<div style="margin:8px 0 0 10px;font-size:11px;color:#888">Billable Usage API v2 (/billable/usage) 確認: HTTP ${esc(String(p.status))} / 全 ${p.totalRows} 行 / Observability 関連 ${p.debugRows.length} 行`;
  if (p.errorBody) html += `<br><code style="font-size:10px">${esc(p.errorBody)}</code>`;
  if (p.debugRows.length > 0) html += debugTable(p.debugRows);
  return html + `</div>`;
}

function fmtQuantity(n: number): string {
  if (n === 0) return "0";
  if (n < 0.01) return "0.01 未満";
  if (n >= 1000) return fmt(Math.round(n));
  return Number.isInteger(n) ? fmt(n) : n.toFixed(2);
}

/** 無料枠用の短い表記 (10,000,000 → 10M) */
function fmtFree(n: number): string {
  const [div, suffix] = n >= 1e9 ? [1e9, "B"] : n >= 1e6 ? [1e6, "M"] : n >= 1e3 ? [1e3, "k"] : [1, ""];
  return `${+(n / div).toFixed(2)}${suffix}`;
}

/**
 * 請求書の全項目を、消費率の棒つきで並べる。課金の有無や 0 かどうかに関係なく出す。
 *
 * 棒を描けない項目は、棒の欄に理由 (無料枠なし / 取得不可) を書く。
 * 75 行あるのでセルの style は最小限にする (Gmail は HTML が約 102 KB を超えると後ろを隠し、
 * 末尾のアラート欄が見えなくなる)。
 */
function buildUsageBars(u: InvoiceUsage, startDate: string, date: string, supabase: SupabaseUsage | null): string {
  const md = (d: string) => d.slice(5).replace("-", "/");
  const note = (text: string, color: string) => `<span style="color:${color};white-space:nowrap">${text}</span>`;
  const bar = (pct: number): string => {
    const color = pct > 80 ? "#d32f2f" : pct > 50 ? "#f57c00" : "#43a047";
    const fill = pct > 0 ? `<div style="background:${color};height:12px;width:${Math.max(Math.min(pct, 100), 0.5).toFixed(1)}%"></div>` : "";
    return `<td width="100%"><div style="background:#e0e0e0;height:12px;min-width:80px">${fill}</div></td><td align="right" nowrap><b style="color:${pct === 0 ? "#999" : color}">${pct.toFixed(1)}%</b></td>`;
  };
  const line = (label: string, amount: string, tail: string) => `<tr><td nowrap>${label}</td><td align="right" nowrap>${amount}</td>${tail}</tr>`;
  const row = (i: ItemUsage): string => {
    const free = i.free === null ? "" : ` / ${fmtFree(i.free)}`;
    if (i.value === null) return line(i.label, `-${free} ${i.unit}`, `<td>${note("取得不可", "#f57c00")}</td><td align="right">-</td>`);
    // 分析データの値は課金の数え方と少し違うので「約」を付ける
    const amount = `${i.source === "graphql" && i.value > 0 ? "約 " : ""}${fmtQuantity(i.value)}${free} ${i.unit}${i.cost > 0 ? ` <b style="color:#d32f2f">${fmtCost(i.cost)}</b>` : ""}`;
    return line(i.label, amount, i.free ? bar((i.value / i.free) * 100) : `<td>${note("無料枠なし", "#999")}</td><td align="right">-</td>`);
  };
  const head = (name: string) => `<tr bgcolor="#f5f5f5"><td colspan="4"><b>${name}</b></td></tr>`;

  const out: string[] = [];
  let group = "";
  for (const i of u.items) {
    if (i.group !== group) out.push(head((group = i.group)));
    out.push(row(i));
  }
  if (u.unknown.length > 0) {
    out.push(head("新しい項目"));
    for (const x of u.unknown) {
      out.push(line(esc(x.name), `${fmtQuantity(x.quantity)} ${esc(x.unit)}${x.cost > 0 ? ` ${fmtCost(x.cost)}` : ""}`, `<td>${note("無料枠は未登録", "#999")}</td><td align="right">-</td>`));
    }
  }
  if (supabase) {
    out.push(head("Supabase"));
    out.push(line("DB 容量", `${supabase.dbSizeMB.toFixed(0)} MB / ${(supabase.dbLimitMB / 1024).toFixed(0)} GB`, bar((supabase.dbSizeMB / supabase.dbLimitMB) * 100)));
  }

  let html = `<div ${S.section}>無料枠消費率・請求書の全項目（請求期間 ${md(startDate)}〜${md(date)}）</div>
<table cellpadding="3" cellspacing="0" style="width:100%;font-size:12px">
${out.join("\n")}
</table>
<p style="margin:4px 0 0 10px;font-size:11px;color:#999">数字は請求の元データ（${u.billingLastDay ? `${md(u.billingLastDay)} まで` : "この期間の分はまだ届いていません"}）。「約」は元データに行が無く、分析データで補った値。赤字の金額は超過分の料金（税抜き）。</p>`;
  const missing = u.items.filter((i) => i.value === null).length;
  if (missing > 0) {
    html += `<p style="margin:2px 0 0 10px;font-size:11px;color:#999">取得不可の ${missing} 件は、${u.billingLastDay ? "どちらのデータにも数字が無い項目です（使用なしとは言い切れません）" : "請求の元データにしか出ない項目です"}。</p>`;
  }
  if (u.errors.length > 0) {
    html += `<p style="margin:2px 0 0 10px;font-size:11px;color:#d32f2f">分析データの取得エラー: ${u.errors.map(esc).join(" / ")}</p>`;
  }
  return html;
}

function buildHtmlBody(data: EmailData): string {
  const { date, workerMetrics, comparison, monthToDate, periodStart, billingHistory, supabaseUsage, observabilityUsage, observabilityV2, kvMetrics, kvPeriodCost, invoiceUsage } = data;
  const { current, changes, alerts } = comparison;

  const sorted = [...workerMetrics].sort((a, b) => b.requests - a.requests);

  let html = `
<div style="max-width:700px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,sans-serif;color:#333">
<h2 style="color:#333;margin-bottom:4px">Cloudflare 使用量レポート</h2>
<p style="color:#666;margin-top:0">${date}</p>
`;

  // --- 無料枠消費率 (請求書の全項目) ---
  html += buildUsageBars(invoiceUsage, periodStart, date, supabaseUsage);

  // --- Observability (Workers Logs / Traces、2026-12-01 から GB 課金) ---
  html += buildObservabilitySection(observabilityUsage);
  html += buildV2ProbeSection(observabilityV2);

  // --- Workers テーブル ---
  html += `<div ${S.section}>Workers</div>
<table ${S.table}>
<tr>
  <th ${S.th}>Worker</th>
  <th ${S.thR}>Requests</th>
  <th ${S.thR}>CPU Time</th>
  <th ${S.thR}>CPU P50</th>
  <th ${S.thR}>Errors</th>
</tr>`;
  let totalCpuTimeMs = 0;
  for (const w of sorted) {
    const cpuTotalMs = w.estCpuTimeMs;
    totalCpuTimeMs += cpuTotalMs;
    const cpuTotalStr = cpuTotalMs < 1000 ? `${cpuTotalMs.toFixed(0)}ms` : `${(cpuTotalMs / 1000).toFixed(1)}s`;
    const cpuP50Ms = (w.cpuTimeP50 / 1000).toFixed(1);
    const errStyle = w.errors > 0 ? 'color:#d32f2f;font-weight:600' : 'color:#999';
    html += `<tr>
  <td ${S.td}>${w.scriptName}</td>
  <td ${S.tdR}>${fmt(w.requests)}</td>
  <td ${S.tdR}>${cpuTotalStr}</td>
  <td ${S.tdR}>${cpuP50Ms}ms</td>
  <td ${S.tdR}><span style="${errStyle}">${w.errors}</span></td>
</tr>`;
  }
  const totalCpuStr = totalCpuTimeMs < 1000 ? `${totalCpuTimeMs.toFixed(0)}ms` : `${(totalCpuTimeMs / 1000).toFixed(1)}s`;
  html += `<tr style="background:#f5f5f5;font-weight:600">
  <td ${S.td}>合計</td>
  <td ${S.tdR}>${fmt(current.workers.totalRequests)}</td>
  <td ${S.tdR}>${totalCpuStr}</td>
  <td ${S.tdR}>-</td>
  <td ${S.tdR}>${fmt(current.workers.totalErrors)}</td>
</tr>`;
  html += `</table>
<p style="margin:4px 0 0 10px;font-size:12px;color:#666">推定コスト: ${costCell(current.estimatedCosts.workers)}`;
  if (changes["Workers Requests"]) {
    const c = changes["Workers Requests"];
    html += ` | 前日比: <span style="color:${changeColor(c.changePercent)};font-weight:600">${fmtChange(c.changePercent)}</span>`;
  }
  html += `</p>`;

  // --- サービス別サマリテーブル ---
  html += `<div ${S.section}>サービス別サマリ</div>
<table ${S.table}>
<tr>
  <th ${S.th}>サービス</th>
  <th ${S.thR}>使用量</th>
  <th ${S.thR}>推定コスト</th>
</tr>
<tr>
  <td ${S.td}>Containers</td>
  <td ${S.tdR}>CPU: ${current.containers.vcpuSeconds.toFixed(1)}s / Mem: ${fmtCompact(current.containers.memoryGiBSeconds)} GiB-s / Disk: ${fmtCompact(current.containers.diskGBSeconds ?? 0)} GB-s / Egress: ${(current.containers.egressGB ?? 0).toFixed(3)} GB</td>
  <td ${S.tdR}>${costCell(current.estimatedCosts.containers)}</td>
</tr>
<tr>
  <td ${S.td}>R2</td>
  <td ${S.tdR}>${current.r2.storageGB.toFixed(2)} GB / A: ${fmt(current.r2.classAOps)} / B: ${fmt(current.r2.classBOps)}</td>
  <td ${S.tdR}>${costCell(current.estimatedCosts.r2)}</td>
</tr>
<tr>
  <td ${S.td}>Durable Objects</td>
  <td ${S.tdR}>${fmt(current.durableObjects.requests)} req${current.durableObjects.rawRequests !== undefined ? ` (実数 ${fmt(current.durableObjects.rawRequests)})` : ""} / ${current.durableObjects.durationGBs.toFixed(1)} GB-s / ${current.durableObjects.storageGB.toFixed(3)} GB</td>
  <td ${S.tdR}>${costCell(current.estimatedCosts.durableObjects)}</td>
</tr>
${current.queues ? `<tr>
  <td ${S.td}>Queues</td>
  <td ${S.tdR}>${fmt(current.queues.operations)} ops (W: ${fmt(current.queues.writeOps)} / R: ${fmt(current.queues.readOps)} / D: ${fmt(current.queues.deleteOps)})</td>
  <td ${S.tdR}>${costCell(current.estimatedCosts.queues ?? 0)}</td>
</tr>` : ""}
<tr>
  <td ${S.td}>KV</td>
  ${kvMetrics.error
    ? `<td ${S.tdR}><span style="color:#d32f2f">取得失敗</span></td>
  <td ${S.tdR}>-</td>`
    : `<td ${S.tdR}>読み取り: ${fmt(kvMetrics.day.reads)} / 書き込み: ${fmt(kvMetrics.day.writes)} / 削除: ${fmt(kvMetrics.day.deletes)} / 一覧: ${fmt(kvMetrics.day.lists)} / ${(kvMetrics.storageBytes / 1e9).toFixed(3)} GB</td>
  <td ${S.tdR}>${costCell(kvPeriodCost)}${kvPeriodCost > 0 ? '<span style="font-size:11px;color:#666"> (請求期間累計)</span>' : ""}</td>`}
</tr>
${supabaseUsage ? `<tr>
  <td ${S.td}>Supabase (Pro)</td>
  <td ${S.tdR}>DB: ${supabaseUsage.dbSizeMB.toFixed(0)} MB / ${(supabaseUsage.dbLimitMB / 1024).toFixed(0)} GB | Compute: Micro</td>
  <td ${S.tdR}><span style="font-weight:600">$${supabaseUsage.planCost.toFixed(2)}/月</span></td>
</tr>` : ""}
</table>`;

  // --- 月間累計 ---
  html += `<div ${S.summary}>
<div style="font-weight:700;margin-bottom:6px">月間累計推定コスト</div>
<table style="width:100%;font-size:13px">
<tr>
  <td>Workers</td><td style="text-align:right;font-weight:600">${fmtCost(monthToDate.workers)}</td>
  <td style="padding-left:16px">Containers</td><td style="text-align:right;font-weight:600">${fmtCost(monthToDate.containers)}</td>
</tr>
<tr>
  <td>R2</td><td style="text-align:right;font-weight:600">${fmtCost(monthToDate.r2)}</td>
  <td style="padding-left:16px">DO</td><td style="text-align:right;font-weight:600">${fmtCost(monthToDate.durableObjects)}</td>
</tr>
<tr>
  <td>Supabase</td><td style="text-align:right;font-weight:600">${fmtCost(monthToDate.supabase)}</td>
  <td style="padding-left:16px">Queues</td><td style="text-align:right;font-weight:600">${fmtCost(monthToDate.queues)}</td>
</tr>
<tr>
  <td>KV(請求期間)</td><td style="text-align:right;font-weight:600">${kvMetrics.error ? "取得失敗" : fmtCost(kvPeriodCost)}</td>
  <td></td><td></td>
</tr>
<tr style="border-top:1px solid #ffe082">
  <td colspan="3" style="font-weight:700;padding-top:4px">合計</td>
  <td style="text-align:right;font-weight:700;padding-top:4px;font-size:15px">${fmtCost(monthToDate.total + kvPeriodCost)}</td>
</tr>
</table>
</div>`;

  // --- 直近の請求 ---
  if (billingHistory.length > 0) {
    html += `<div ${S.section}>直近の請求</div>
<table ${S.table}>
<tr>
  <th ${S.th}>日付</th>
  <th ${S.th}>Invoice</th>
  <th ${S.thR}>金額</th>
  <th ${S.th}>状態</th>
</tr>`;
    for (const entry of billingHistory.slice(0, 3)) {
      html += `<tr>
  <td ${S.td}>${entry.occurred_at?.split("T")[0] ?? "?"}</td>
  <td ${S.td}>${entry.receipt_id}</td>
  <td ${S.tdR}>$${entry.amount}</td>
  <td ${S.td}>${entry.status}</td>
</tr>`;
    }
    html += `</table>`;
  }

  // --- アラート ---
  if (alerts.length > 0) {
    html += `<div ${S.alert}><strong>&#9888; アラート</strong><ul style="margin:6px 0 0;padding-left:20px">`;
    for (const a of alerts) {
      html += `<li>${a}</li>`;
    }
    html += `</ul></div>`;
  } else {
    html += `<div ${S.ok}>&#10003; アラート: なし</div>`;
  }

  html += `<p style="font-size:11px;color:#999;margin-top:20px">cf-billing-monitor | 毎日 06:00 JST 自動送信</p>`;
  html += `</div>`;

  return html;
}

export function buildEmail(data: EmailData): { subject: string; raw: string } {
  const subject = `[CF Billing] ${data.date} 使用量レポート${data.comparison.alerts.length > 0 ? " ⚠️" : ""}`;

  const msg = createMimeMessage();
  msg.setSender({ name: "CF Billing Monitor", addr: "billing@mtamaramu.com" });
  msg.setRecipient("m.tama.ramu@gmail.com");
  msg.setSubject(subject);
  msg.addMessage({
    contentType: "text/html",
    data: buildHtmlBody(data),
  });

  return { subject, raw: msg.asRaw() };
}
