// Cloudflare 料金定数（2026-02 時点の公開料金）
// https://developers.cloudflare.com/workers/platform/pricing/
// https://developers.cloudflare.com/r2/pricing/
// https://developers.cloudflare.com/durable-objects/platform/pricing/
// https://developers.cloudflare.com/containers/pricing/

export const PRICING = {
  workers: {
    freeRequests: 10_000_000,    // 10M req/月
    freeCpuMs: 30_000_000,       // 30M CPU ms/月
    costPerMillionRequests: 0.30,
    costPerMillionCpuMs: 0.02,
  },
  r2: {
    freeStorageGB: 10,
    freeClassAOps: 1_000_000,    // 1M/月 (PUT, POST, LIST, etc.)
    freeClassBOps: 10_000_000,   // 10M/月 (GET, HEAD)
    costPerGBMonth: 0.015,
    costPerMillionClassA: 4.50,
    costPerMillionClassB: 0.36,
  },
  durableObjects: {
    freeRequests: 1_000_000,
    freeDurationGBs: 400_000,
    freeStorageGB: 1,
    costPerMillionRequests: 0.15,
    costPerMillionDurationGBs: 12.50,
    costPerGBMonth: 0.20,
  },
  kv: {
    // https://developers.cloudflare.com/kv/platform/pricing/
    freeReads: 10_000_000,
    freeWrites: 1_000_000,
    freeDeletes: 1_000_000,
    freeLists: 1_000_000,
    freeStorageGB: 1,
    costPerMillionReads: 0.50,
    costPerMillionWrites: 5.00,
    costPerMillionDeletes: 5.00,
    costPerMillionLists: 5.00,
    costPerGBMonth: 0.50,
  },
  containers: {
    costPerVCPUSecond: 0.00002,
    costPerGiBSecond: 0.0000025,
    costPerGBDiskSecond: 0.00000007,
    costPerGBEgress: 0.05,
  },
  queues: {
    // https://developers.cloudflare.com/queues/platform/pricing/
    // operation = 64KB 単位の write / read / delete (1 message ≈ 3 ops)。
    // egress / 保管は無課金。
    freeOperations: 1_000_000,   // 1M ops/月 (Workers Paid)
    costPerMillionOps: 0.40,
  },
  supabase: {
    proBaseCost: 25.00,        // $25/月
    computeCredits: 10.00,     // $10/月（Pro 付属）
    dbIncludedGB: 8,           // 8 GB 含む
    dbOveragePerGB: 0.125,     // $0.125/GB（超過分）
  },
} as const;

export interface ServiceCost {
  service: string;
  usage: Record<string, number>;
  estimatedCost: number;
  withinFree: boolean;
}

export function calculateWorkersCost(totalRequests: number, totalCpuMs: number): ServiceCost {
  const reqOverage = Math.max(0, totalRequests - PRICING.workers.freeRequests);
  const cpuOverage = Math.max(0, totalCpuMs - PRICING.workers.freeCpuMs);
  const cost =
    (reqOverage / 1_000_000) * PRICING.workers.costPerMillionRequests +
    (cpuOverage / 1_000_000) * PRICING.workers.costPerMillionCpuMs;
  return {
    service: "Workers",
    usage: { requests: totalRequests, cpuMs: totalCpuMs },
    estimatedCost: cost,
    withinFree: cost === 0,
  };
}

/** storageDivisor: 保管料 (月額) を日次に按分するときの日数。月額で見るなら 1。 */
export function calculateR2Cost(storageGB: number, classAOps: number, classBOps: number, storageDivisor = 1): ServiceCost {
  const storageOverage = Math.max(0, storageGB - PRICING.r2.freeStorageGB);
  const classAOverage = Math.max(0, classAOps - PRICING.r2.freeClassAOps);
  const classBOverage = Math.max(0, classBOps - PRICING.r2.freeClassBOps);
  const cost =
    (storageOverage * PRICING.r2.costPerGBMonth) / storageDivisor +
    (classAOverage / 1_000_000) * PRICING.r2.costPerMillionClassA +
    (classBOverage / 1_000_000) * PRICING.r2.costPerMillionClassB;
  return {
    service: "R2",
    usage: { storageGB, classAOps, classBOps },
    estimatedCost: cost,
    withinFree: cost === 0,
  };
}

export function calculateDOCost(requests: number, durationGBs: number, storageGB: number): ServiceCost {
  const reqOverage = Math.max(0, requests - PRICING.durableObjects.freeRequests);
  const durOverage = Math.max(0, durationGBs - PRICING.durableObjects.freeDurationGBs);
  const storageOverage = Math.max(0, storageGB - PRICING.durableObjects.freeStorageGB);
  const cost =
    (reqOverage / 1_000_000) * PRICING.durableObjects.costPerMillionRequests +
    (durOverage / 1_000_000) * PRICING.durableObjects.costPerMillionDurationGBs +
    storageOverage * PRICING.durableObjects.costPerGBMonth;
  return {
    service: "Durable Objects",
    usage: { requests, durationGBs, storageGB },
    estimatedCost: cost,
    withinFree: cost === 0,
  };
}

export function calculateQueuesCost(operations: number): ServiceCost {
  const overage = Math.max(0, operations - PRICING.queues.freeOperations);
  const cost = (overage / 1_000_000) * PRICING.queues.costPerMillionOps;
  return {
    service: "Queues",
    usage: { operations },
    estimatedCost: cost,
    withinFree: cost === 0,
  };
}

/**
 * KV は請求期間の累計で計算する。超過分は 100 万件単位で切り上げて請求される
 * (2026-12-28 の請求書: 一覧の超過 317,317 件 → $5.00、読み取りの超過 3,982,978 件 → $2.00)。
 */
export function calculateKVCost(
  ops: { reads: number; writes: number; deletes: number; lists: number },
  storageGB: number,
): ServiceCost {
  const over = (used: number, free: number) => Math.ceil(Math.max(0, used - free) / 1_000_000);
  const cost =
    over(ops.reads, PRICING.kv.freeReads) * PRICING.kv.costPerMillionReads +
    over(ops.writes, PRICING.kv.freeWrites) * PRICING.kv.costPerMillionWrites +
    over(ops.deletes, PRICING.kv.freeDeletes) * PRICING.kv.costPerMillionDeletes +
    over(ops.lists, PRICING.kv.freeLists) * PRICING.kv.costPerMillionLists +
    Math.max(0, storageGB - PRICING.kv.freeStorageGB) * PRICING.kv.costPerGBMonth;
  return {
    service: "KV",
    usage: { ...ops, storageGB },
    estimatedCost: cost,
    withinFree: cost === 0,
  };
}

/** 無料枠に近づいた / 超えた KV の operation をアラート欄に出す */
export const KV_ALERT_RATIO = 0.8;

export function kvAlerts(ops: { reads: number; writes: number; deletes: number; lists: number }): string[] {
  const items: Array<[string, number, number]> = [
    ["読み取り", ops.reads, PRICING.kv.freeReads],
    ["書き込み", ops.writes, PRICING.kv.freeWrites],
    ["削除", ops.deletes, PRICING.kv.freeDeletes],
    ["一覧", ops.lists, PRICING.kv.freeLists],
  ];
  const alerts: string[] = [];
  for (const [label, used, free] of items) {
    if (used <= free * KV_ALERT_RATIO) continue;
    const state = used > free ? "を超過" : `の ${KV_ALERT_RATIO * 100}% 超`;
    alerts.push(
      `KV ${label}: 請求期間の累計 ${used.toLocaleString("en-US")} 件 (${((used / free) * 100).toFixed(0)}%) が無料枠 ${free.toLocaleString("en-US")} 件${state}`,
    );
  }
  return alerts;
}

export function calculateSupabaseCost(dbSizeGB: number, computeMonthlyCost: number): ServiceCost {
  const dbOverageGB = Math.max(0, dbSizeGB - PRICING.supabase.dbIncludedGB);
  const dbOverageCost = dbOverageGB * PRICING.supabase.dbOveragePerGB;
  const netComputeCost = Math.max(0, computeMonthlyCost - PRICING.supabase.computeCredits);
  const totalMonthlyCost = PRICING.supabase.proBaseCost + dbOverageCost + netComputeCost;
  return {
    service: "Supabase",
    usage: { dbSizeGB, computeMonthlyCost },
    estimatedCost: totalMonthlyCost,
    withinFree: false, // Pro は常に $25
  };
}

export function calculateContainersCost(
  vcpuSeconds: number,
  memoryGiBSeconds: number,
  diskGBSeconds: number,
  egressGB: number,
): ServiceCost {
  const cost =
    vcpuSeconds * PRICING.containers.costPerVCPUSecond +
    memoryGiBSeconds * PRICING.containers.costPerGiBSecond +
    diskGBSeconds * PRICING.containers.costPerGBDiskSecond +
    egressGB * PRICING.containers.costPerGBEgress;
  return {
    service: "Containers",
    usage: { vcpuSeconds, memoryGiBSeconds, diskGBSeconds, egressGB },
    estimatedCost: cost,
    withinFree: false,
  };
}
