// KV 履歴保存・前日比較

export interface DailyUsage {
  date: string;
  workers: { totalRequests: number; totalErrors: number; totalCpuMs: number };
  r2: { storageGB: number; classAOps: number; classBOps: number };
  // requests は課金換算 (WebSocket の受信メッセージは 20 件で 1 件)。2026-12-16 より前の KV entry は
  // 生の件数のまま (rawRequests が無い)。rawRequests は Analytics の生の件数。
  durableObjects: { requests: number; rawRequests?: number; durationGBs: number; storageGB: number };
  containers: { vcpuSeconds: number; memoryGiBSeconds: number; diskGBSeconds: number; egressGB: number };
  // Queues は 2026-06 追加 (Refs #10)。過去の KV entry には無いので optional。
  queues?: { operations: number; writeOps: number; readOps: number; deleteOps: number };
  // KV は 2026-12 追加。取得に失敗した日は入らない。
  kv?: { reads: number; writes: number; deletes: number; lists: number; storageGB: number };
  supabase?: { dbSizeMB: number };
  estimatedCosts: {
    workers: number;
    r2: number;
    durableObjects: number;
    containers: number;
    queues?: number;
    supabase?: number;
    total: number;
  };
}

export interface Comparison {
  current: DailyUsage;
  previous: DailyUsage | null;
  changes: Record<string, { value: number; prevValue: number; changePercent: number | null }>;
  alerts: string[];
}

// 請求期間 (最長 31 日) を KV の日次から合計するので 30 日より少し長く持つ
const TTL_DAYS = 35 * 24 * 60 * 60;

export async function saveDaily(kv: KVNamespace, usage: DailyUsage): Promise<void> {
  await kv.put(`usage:${usage.date}`, JSON.stringify(usage), {
    expirationTtl: TTL_DAYS,
  });
}

export async function getPrevious(kv: KVNamespace, date: string): Promise<DailyUsage | null> {
  const prev = new Date(date + "T00:00:00Z");
  prev.setUTCDate(prev.getUTCDate() - 1);
  const prevDate = prev.toISOString().split("T")[0];
  const data = await kv.get(`usage:${prevDate}`, "text");
  return data ? (JSON.parse(data) as DailyUsage) : null;
}

function changePercent(current: number, previous: number): number | null {
  if (previous === 0) return current > 0 ? null : null;
  return ((current - previous) / previous) * 100;
}

export function compare(current: DailyUsage, previous: DailyUsage | null): Comparison {
  const alerts: string[] = [];
  const changes: Comparison["changes"] = {};

  if (previous) {
    const metrics = [
      { key: "Workers Requests", curr: current.workers.totalRequests, prev: previous.workers.totalRequests },
      { key: "Workers Errors", curr: current.workers.totalErrors, prev: previous.workers.totalErrors },
      { key: "R2 Class A Ops", curr: current.r2.classAOps, prev: previous.r2.classAOps },
      { key: "R2 Class B Ops", curr: current.r2.classBOps, prev: previous.r2.classBOps },
      { key: "DO Requests", curr: current.durableObjects.requests, prev: previous.durableObjects.requests },
      { key: "Containers vCPU", curr: current.containers.vcpuSeconds, prev: previous.containers.vcpuSeconds },
    ];

    if (current.queues && previous.queues) {
      metrics.push({ key: "Queues Ops", curr: current.queues.operations, prev: previous.queues.operations });
    }

    if (current.supabase && previous.supabase) {
      metrics.push({ key: "Supabase DB Size", curr: current.supabase.dbSizeMB, prev: previous.supabase.dbSizeMB });
    }

    for (const m of metrics) {
      const pct = changePercent(m.curr, m.prev);
      changes[m.key] = { value: m.curr, prevValue: m.prev, changePercent: pct };
      if (pct !== null && pct > 200) {
        alerts.push(`${m.key}: 前日比 ${pct.toFixed(0)}% 増 (${m.prev.toLocaleString()} → ${m.curr.toLocaleString()})`);
      }
    }
  }

  // 月推定コスト $10 超のアラート
  const daysInMonth = new Date(
    new Date(current.date).getFullYear(),
    new Date(current.date).getMonth() + 1,
    0,
  ).getDate();
  const dayOfMonth = new Date(current.date).getDate();
  const projectedMonthly = (current.estimatedCosts.total / dayOfMonth) * daysInMonth;
  if (projectedMonthly > 10) {
    alerts.push(`月間推定コスト: $${projectedMonthly.toFixed(2)} (> $10 閾値超過)`);
  }

  return { current, previous, changes, alerts };
}

// 期間内 (startDate〜endDate、両端含む、YYYY-MM-DD) の累計使用量
export interface PeriodUsage {
  startDate: string;
  totalRequests: number;
  totalCpuMs: number;
  r2ClassAOps: number;
  r2ClassBOps: number;
  doRequests: number;
  queuesOps: number;
  daysCollected: number;
}

export async function getPeriodUsage(kv: KVNamespace, startDate: string, endDate: string): Promise<PeriodUsage> {
  const u: PeriodUsage = { startDate, totalRequests: 0, totalCpuMs: 0, r2ClassAOps: 0, r2ClassBOps: 0, doRequests: 0, queuesOps: 0, daysCollected: 0 };
  const end = new Date(endDate + "T00:00:00Z");
  for (let d = new Date(startDate + "T00:00:00Z"); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const data = await kv.get(`usage:${d.toISOString().split("T")[0]}`, "text");
    if (!data) continue;
    const usage = JSON.parse(data) as DailyUsage;
    u.totalRequests += usage.workers.totalRequests;
    u.totalCpuMs += usage.workers.totalCpuMs;
    u.r2ClassAOps += usage.r2.classAOps;
    u.r2ClassBOps += usage.r2.classBOps;
    u.doRequests += usage.durableObjects.requests;
    u.queuesOps += usage.queues?.operations ?? 0;
    u.daysCollected++;
  }
  return u;
}

/** 請求期間が始まる日 (毎月 28 日〜翌月 27 日、請求書の期間表記より)。28 日なのでどの月にもある。 */
const BILLING_CYCLE_DAY = 28;

/** currentDate を含む請求期間の開始日を暦から求める */
export function billingCycleStart(currentDate: string): string {
  const [y, m, d] = currentDate.split("-").map(Number);
  return new Date(Date.UTC(y, d >= BILLING_CYCLE_DAY ? m - 1 : m - 2, BILLING_CYCLE_DAY)).toISOString().split("T")[0];
}

/**
 * 無料枠バーの集計起点。Billable Usage API の請求期間開始日が妥当 (31 日以内・未来でない) ならそれ、
 * 取れなければ暦から求める。API は 1 日ほど遅れるため、期間が切り替わった直後は新しい期間の行が
 * まだ無い。以前は月初にしていたので、その日だけ前の期間の分まで足していた。
 */
export function billingPeriodStart(apiPeriodStart: string | null, currentDate: string): string {
  if (!apiPeriodStart || apiPeriodStart > currentDate) return billingCycleStart(currentDate);
  const days = (Date.parse(currentDate) - Date.parse(apiPeriodStart)) / 86_400_000;
  return days <= 31 ? apiPeriodStart : billingCycleStart(currentDate);
}

// 月初から今日までの累計推定コスト
export async function getMonthToDateCosts(kv: KVNamespace, currentDate: string): Promise<{
  workers: number;
  r2: number;
  durableObjects: number;
  containers: number;
  queues: number;
  supabase: number;
  total: number;
}> {
  const date = new Date(currentDate + "T00:00:00Z");
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();

  let workers = 0, r2 = 0, durableObjects = 0, containers = 0, queues = 0, supabase = 0;

  for (let day = 1; day <= date.getUTCDate(); day++) {
    const d = new Date(Date.UTC(year, month, day));
    const key = `usage:${d.toISOString().split("T")[0]}`;
    const data = await kv.get(key, "text");
    if (data) {
      const usage = JSON.parse(data) as DailyUsage;
      workers += usage.estimatedCosts.workers;
      r2 += usage.estimatedCosts.r2;
      durableObjects += usage.estimatedCosts.durableObjects;
      containers += usage.estimatedCosts.containers;
      queues += usage.estimatedCosts.queues ?? 0;
      supabase += usage.estimatedCosts.supabase ?? 0;
    }
  }

  return { workers, r2, durableObjects, containers, queues, supabase, total: workers + r2 + durableObjects + containers + queues + supabase };
}
