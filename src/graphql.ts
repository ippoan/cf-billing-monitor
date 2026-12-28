// Cloudflare GraphQL Analytics API クエリ

export interface WorkerMetrics {
  scriptName: string;
  requests: number;
  errors: number;
  subrequests: number;
  cpuTimeP50: number;     // P50 (マイクロ秒)
  cpuTimeP75: number;     // P75 (マイクロ秒)
  cpuTimeP99: number;     // P99 (マイクロ秒)
  estCpuTimeMs: number;   // 推定合計 CPU 時間 (ミリ秒) — パーセンタイル加重平均
}

export interface R2Metrics {
  classAOps: number;
  classBOps: number;
  storageBytes: number;
}

export interface DOMetrics {
  /** 課金換算の requests (WebSocket の受信メッセージ = type `hibernation` は 20 件で 1 件)。 */
  requests: number;
  /** Analytics の生の件数 (ダッシュボードの Metrics と同じ)。 */
  rawRequests: number;
  /** 課金の稼働時間 (GB-s)。`durableObjectsPeriodicGroups` の `duration` (メモリ上限で重み付け済み)。 */
  durationGBs: number;
  storageBytes: number;
}

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";

export async function queryGraphQL(token: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
  const resp = await fetch(GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!resp.ok) {
    throw new Error(`GraphQL API error: ${resp.status} ${await resp.text()}`);
  }
  return resp.json();
}

export async function fetchWorkersMetrics(
  token: string,
  accountId: string,
  startDate: string,
  endDate: string,
): Promise<WorkerMetrics[]> {
  const query = `
    query WorkersMetrics($accountTag: string!, $startDate: Time!, $endDate: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(
            limit: 100
            filter: {
              datetime_geq: $startDate
              datetime_leq: $endDate
            }
          ) {
            sum {
              requests
              errors
              subrequests
            }
            quantiles {
              cpuTimeP25
              cpuTimeP50
              cpuTimeP75
              cpuTimeP90
              cpuTimeP99
            }
            dimensions {
              scriptName
            }
          }
        }
      }
    }
  `;

  const data = (await queryGraphQL(token, query, {
    accountTag: accountId,
    startDate,
    endDate,
  })) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          workersInvocationsAdaptive?: Array<{
            sum: { requests: number; errors: number; subrequests: number };
            quantiles: { cpuTimeP25: number; cpuTimeP50: number; cpuTimeP75: number; cpuTimeP90: number; cpuTimeP99: number };
            dimensions: { scriptName: string };
          }>;
        }>;
      };
    };
  };

  const invocations = data?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
  return invocations.map((inv) => {
    const q = inv.quantiles;
    // GraphQL API は sum.cpuTime を提供しない（quantiles のみ）
    // パーセンタイル加重平均で推定（ダッシュボードの値とは多少ズレる）
    const estAvgUs =
      q.cpuTimeP25 * 0.25 +
      ((q.cpuTimeP25 + q.cpuTimeP50) / 2) * 0.25 +
      ((q.cpuTimeP50 + q.cpuTimeP75) / 2) * 0.25 +
      ((q.cpuTimeP75 + q.cpuTimeP90) / 2) * 0.15 +
      ((q.cpuTimeP90 + q.cpuTimeP99) / 2) * 0.09 +
      q.cpuTimeP99 * 0.01;
    const cpuTimeMs = (estAvgUs * inv.sum.requests) / 1000;
    return {
      scriptName: inv.dimensions.scriptName,
      requests: inv.sum.requests,
      errors: inv.sum.errors,
      subrequests: inv.sum.subrequests,
      cpuTimeP50: q.cpuTimeP50,
      cpuTimeP75: q.cpuTimeP75,
      cpuTimeP99: q.cpuTimeP99,
      estCpuTimeMs: cpuTimeMs,
    };
  });
}

export async function fetchR2Metrics(
  token: string,
  accountId: string,
  startDate: string,
  endDate: string,
): Promise<R2Metrics> {
  const opsQuery = `
    query R2Operations($accountTag: string!, $startDate: Date!, $endDate: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          r2OperationsAdaptiveGroups(
            limit: 10
            filter: {
              date_geq: $startDate
              date_leq: $endDate
            }
          ) {
            sum {
              requests
            }
            dimensions {
              actionType
            }
          }
          r2StorageAdaptiveGroups(
            limit: 10000
            filter: {
              date_geq: $startDate
              date_leq: $endDate
            }
          ) {
            max {
              payloadSize
              metadataSize
            }
            dimensions {
              bucketName
            }
          }
        }
      }
    }
  `;

  const dateStart = startDate.split("T")[0];
  const dateEnd = endDate.split("T")[0];

  const data = (await queryGraphQL(token, opsQuery, {
    accountTag: accountId,
    startDate: dateStart,
    endDate: dateEnd,
  })) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          r2OperationsAdaptiveGroups?: Array<{
            sum: { requests: number };
            dimensions: { actionType: string };
          }>;
          r2StorageAdaptiveGroups?: Array<{
            max: { payloadSize: number; metadataSize: number };
            dimensions: { bucketName: string };
          }>;
        }>;
      };
    };
  };

  const account = data?.data?.viewer?.accounts?.[0];
  const ops = account?.r2OperationsAdaptiveGroups ?? [];
  const storage = account?.r2StorageAdaptiveGroups ?? [];

  // Class A: PutObject, PostObject, CopyObject, ListBucket, ListObject
  // Class B: GetObject, HeadObject
  const classAActions = new Set(["PutObject", "PostObject", "CopyObject", "ListBucket", "ListObject", "CreateMultipartUpload", "UploadPart", "CompleteMultipartUpload"]);
  let classAOps = 0;
  let classBOps = 0;
  for (const op of ops) {
    if (classAActions.has(op.dimensions.actionType)) {
      classAOps += op.sum.requests;
    } else {
      classBOps += op.sum.requests;
    }
  }

  return {
    classAOps,
    classBOps,
    // バケットごとの max を合計する。以前は limit:1 + dimension 無しで「最大の
    // バケット 1 つ」の値しか取れていなかった (37.6 GB 中 28.5 GB だけ表示)。
    storageBytes: storage.reduce((s, g) => s + (g.max.payloadSize ?? 0) + (g.max.metadataSize ?? 0), 0),
  };
}

export interface ContainersMetrics {
  cpuSeconds: number;
  memoryGiBSeconds: number;
  diskGBSeconds: number;
  egressGB: number;
}

export async function fetchContainersMetrics(
  token: string,
  accountId: string,
  startDate: string,
  endDate: string,
): Promise<ContainersMetrics> {
  // active 別に集計: active=1（稼働中）のみが課金対象
  const query = `
    query ContainersMetrics($accountTag: string!, $startDate: Date!, $endDate: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          containersMetricsAdaptiveGroups(
            limit: 10
            filter: {
              date_geq: $startDate
              date_leq: $endDate
            }
          ) {
            sum {
              cpuTimeSec
              allocatedMemory
              allocatedDisk
              txBytes
            }
            dimensions {
              active
            }
          }
        }
      }
    }
  `;

  const dateStart = startDate.split("T")[0];
  const dateEnd = endDate.split("T")[0];

  const data = (await queryGraphQL(token, query, {
    accountTag: accountId,
    startDate: dateStart,
    endDate: dateEnd,
  })) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          containersMetricsAdaptiveGroups?: Array<{
            sum: { cpuTimeSec: number; allocatedMemory: number; allocatedDisk: number; txBytes: number };
            dimensions: { active: number };
          }>;
        }>;
      };
    };
  };

  const groups = data?.data?.viewer?.accounts?.[0]?.containersMetricsAdaptiveGroups ?? [];

  // active=1 のデータのみ使用（課金対象）、なければ 0
  const activeGroup = groups.find((g) => g.dimensions.active === 1);
  if (!activeGroup) {
    return { cpuSeconds: 0, memoryGiBSeconds: 0, diskGBSeconds: 0, egressGB: 0 };
  }

  const s = activeGroup.sum;
  return {
    cpuSeconds: s.cpuTimeSec,
    memoryGiBSeconds: s.allocatedMemory / (1024 ** 3),  // byte-seconds → GiB-seconds
    diskGBSeconds: s.allocatedDisk / (10 ** 9),          // byte-seconds → GB-seconds
    egressGB: s.txBytes / (10 ** 9),                     // bytes → GB
  };
}

export async function fetchDOMetrics(
  token: string,
  accountId: string,
  startDate: string,
  endDate: string,
): Promise<DOMetrics> {
  const query = `
    query DOMetrics($accountTag: string!, $startDate: Time!, $endDate: Time!, $dateStart: Date!, $dateEnd: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          durableObjectsInvocationsAdaptiveGroups(
            limit: 100
            filter: {
              datetime_geq: $startDate
              datetime_leq: $endDate
            }
          ) {
            sum {
              requests
            }
            dimensions {
              type
            }
          }
          durableObjectsPeriodicGroups(
            limit: 1
            filter: {
              datetime_geq: $startDate
              datetime_leq: $endDate
            }
          ) {
            sum {
              duration
            }
          }
          durableObjectsStorageGroups(
            limit: 1
            filter: {
              date_geq: $dateStart
              date_leq: $dateEnd
            }
          ) {
            max {
              storedBytes
            }
          }
        }
      }
    }
  `;

  const dateStart = startDate.split("T")[0];
  const dateEnd = endDate.split("T")[0];

  const data = (await queryGraphQL(token, query, {
    accountTag: accountId,
    startDate,
    endDate,
    dateStart,
    dateEnd,
  })) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          durableObjectsInvocationsAdaptiveGroups?: Array<{
            sum: { requests: number };
            dimensions?: { type?: string };
          }>;
          durableObjectsPeriodicGroups?: Array<{
            sum: { duration: number };
          }>;
          durableObjectsStorageGroups?: Array<{
            max: { storedBytes: number };
          }>;
        }>;
      };
    };
  };

  const account = data?.data?.viewer?.accounts?.[0];
  const invocations = account?.durableObjectsInvocationsAdaptiveGroups ?? [];
  const storage = account?.durableObjectsStorageGroups ?? [];

  let rawRequests = 0;
  let wsMessages = 0;
  for (const inv of invocations) {
    rawRequests += inv.sum.requests;
    if (inv.dimensions?.type === "hibernation") wsMessages += inv.sum.requests;
  }

  return {
    requests: billableDORequests(rawRequests, wsMessages),
    rawRequests,
    durationGBs: (account?.durableObjectsPeriodicGroups ?? []).reduce((a, p) => a + p.sum.duration, 0),
    storageBytes: storage[0]?.max?.storedBytes ?? 0,
  };
}

/**
 * DO の課金上の requests。WebSocket の受信メッセージは 20 件で 1 request と数える
 * (https://developers.cloudflare.com/durable-objects/platform/pricing/ 。Analytics の件数には効かない)。
 * Analytics の type `hibernation` が Hibernation API の受信メッセージ。
 */
export function billableDORequests(rawRequests: number, wsMessages: number): number {
  return rawRequests - wsMessages + Math.ceil(wsMessages / 20);
}

export interface QueuesMetrics {
  /** billable operations (write + read + delete、64KB 単位)。課金の元数字。 */
  operations: number;
  writeOps: number;
  readOps: number;
  deleteOps: number;
}

// Queues の operation 数 (Refs #10)。queueMessageOperationsAdaptiveGroups の
// sum.billableOperations が課金単位 (writes/reads/deletes、64KB chunk ごと)。
// actionType 別に取り、内訳もメールに出す。
export async function fetchQueuesMetrics(
  token: string,
  accountId: string,
  startDate: string,
  endDate: string,
): Promise<QueuesMetrics> {
  const query = `
    query QueuesMetrics($accountTag: string!, $startDate: Date!, $endDate: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          queueMessageOperationsAdaptiveGroups(
            limit: 10
            filter: {
              date_geq: $startDate
              date_leq: $endDate
            }
          ) {
            sum {
              billableOperations
            }
            dimensions {
              actionType
            }
          }
        }
      }
    }
  `;

  const dateStart = startDate.split("T")[0];
  const dateEnd = endDate.split("T")[0];

  const data = (await queryGraphQL(token, query, {
    accountTag: accountId,
    startDate: dateStart,
    endDate: dateEnd,
  })) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          queueMessageOperationsAdaptiveGroups?: Array<{
            sum: { billableOperations: number };
            dimensions: { actionType: string };
          }>;
        }>;
      };
    };
  };

  const groups = data?.data?.viewer?.accounts?.[0]?.queueMessageOperationsAdaptiveGroups ?? [];
  let writeOps = 0;
  let readOps = 0;
  let deleteOps = 0;
  for (const g of groups) {
    const ops = g.sum.billableOperations;
    if (g.dimensions.actionType === "WriteMessage") writeOps += ops;
    else if (g.dimensions.actionType === "ReadMessage") readOps += ops;
    else if (g.dimensions.actionType === "DeleteMessage") deleteOps += ops;
  }
  return { operations: writeOps + readOps + deleteOps, writeOps, readOps, deleteOps };
}

export interface KVOps {
  reads: number;
  writes: number;
  deletes: number;
  lists: number;
}

export interface KVMetrics {
  /** 請求期間の累計 (UTC の日付で集計。請求書の数字と同じ区切り) */
  period: KVOps;
  /** 対象日 (JST) 1 日分 */
  day: KVOps;
  storageBytes: number;
  /** 取得失敗の理由。このとき数字は 0 のままなので、メールでは使用量として出さない */
  error?: string;
}

interface KVOpsGroup {
  sum: { requests: number };
  dimensions: { actionType: string };
}

export function sumKVOps(groups: KVOpsGroup[]): KVOps {
  const ops: KVOps = { reads: 0, writes: 0, deletes: 0, lists: 0 };
  for (const g of groups) {
    const n = g.sum.requests;
    if (g.dimensions.actionType === "read") ops.reads += n;
    else if (g.dimensions.actionType === "write") ops.writes += n;
    else if (g.dimensions.actionType === "delete") ops.deletes += n;
    else if (g.dimensions.actionType === "list") ops.lists += n;
  }
  return ops;
}

/**
 * Workers KV の operation 数と保管量。
 *
 * 請求期間の累計は日次記録の足し算ではなく毎回まとめて取り直す。導入前の日や、
 * 06:00 JST の時点でまだ終わっていない UTC の日の分も抜けないようにするため。
 * 1 回の問い合わせで取れるのは約 32 日まで (請求期間は最長 31 日)。
 *
 * throw しない。GraphQL は権限や期間の誤りも HTTP 200 + errors で返すので、
 * それも error にする (黙って 0 件と出すと、増えたことに気付けない)。
 */
export async function fetchKVMetrics(
  token: string,
  accountId: string,
  range: { periodStart: string; date: string; dayStart: string; dayEnd: string },
): Promise<KVMetrics> {
  const query = `
    query KVMetrics($accountTag: string!, $periodStart: Date!, $date: Date!, $dayStart: Time!, $dayEnd: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          period: kvOperationsAdaptiveGroups(
            limit: 100
            filter: { date_geq: $periodStart, date_leq: $date }
          ) {
            sum { requests }
            dimensions { actionType }
          }
          day: kvOperationsAdaptiveGroups(
            limit: 100
            filter: { datetime_geq: $dayStart, datetime_leq: $dayEnd }
          ) {
            sum { requests }
            dimensions { actionType }
          }
          storage: kvStorageAdaptiveGroups(
            limit: 1000
            filter: { date_geq: $date, date_leq: $date }
          ) {
            max { byteCount }
            dimensions { namespaceId }
          }
        }
      }
    }
  `;

  try {
    const data = (await queryGraphQL(token, query, { accountTag: accountId, ...range })) as {
      errors?: Array<{ message: string }> | null;
      data?: {
        viewer?: {
          accounts?: Array<{
            period: KVOpsGroup[];
            day: KVOpsGroup[];
            storage: Array<{ max: { byteCount: number } }>;
          }>;
        };
      };
    };
    if (data.errors?.length) throw new Error(data.errors[0].message);
    const account = data.data?.viewer?.accounts?.[0];
    if (!account) throw new Error("GraphQL の応答にアカウントがありません");
    return {
      period: sumKVOps(account.period),
      day: sumKVOps(account.day),
      storageBytes: account.storage.reduce((s, g) => s + (g.max.byteCount ?? 0), 0),
    };
  } catch (err) {
    console.error("KV metrics fetch failed:", err);
    return {
      period: sumKVOps([]),
      day: sumKVOps([]),
      storageBytes: 0,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    };
  }
}
