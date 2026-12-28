// Cloudflare の請求書に載る使用量の項目を、課金の有無に関係なく全部並べる。
//
// 請求書の数量欄は多くの行で「無料枠を超えた分」しか出ないので、0 と書いてあっても
// 未使用とは限らない。ここでは無料枠内の使用量も含めた累計を出す。
//
// 値の取り元 (上から順に使う):
//   1. Billable Usage API v1 (請求の元データ。1 日ほど遅れる)
//   2. GraphQL Analytics
// どちらからも取れない項目は 0 とは書かず「取得不可」にする。

import type { UsageRecord } from "./observability";
import { queryGraphQL, type KVOps } from "./graphql";

type Unit = "件" | "GB" | "GB-月" | "GB-秒" | "GiB-秒" | "ms" | "秒" | "分" | "時間" | "行" | "次元" | "次元-月" | "通" | "台" | "個" | "ニューロン" | "トークン";

interface InvoiceItem {
  group: string;
  /** 請求書の項目名 (括弧書きの「First … included」は除く) */
  name: string;
  label: string;
  unit: Unit;
  /** 請求期間ごとの無料枠。無いものは null */
  free: number | null;
  /** GraphQL から取った値の key。無い項目は Billable Usage API の行だけが頼り */
  gql?: string;
}

const M = 1_000_000;

// 2026-12-28 の請求書 (IN-97297335) の使用量の行すべて。月額の固定費の行は含まない。
export const INVOICE_ITEMS: InvoiceItem[] = [
  { group: "Workers", name: "Workers Standard Requests", label: "リクエスト", unit: "件", free: 10 * M, gql: "wkStandardReq" },
  { group: "Workers", name: "Workers CPU ms", label: "CPU 時間", unit: "ms", free: 30 * M, gql: "wkCpuMs" },
  { group: "Workers", name: "Workers Bundled Requests", label: "リクエスト (旧 Bundled)", unit: "件", free: 10 * M, gql: "wkBundledReq" },
  { group: "Workers", name: "Workers Unbound Requests", label: "リクエスト (旧 Unbound)", unit: "件", free: 1 * M, gql: "wkUnboundReq" },
  { group: "Workers", name: "Workers Unbound Duration", label: "稼働時間 (旧 Unbound)", unit: "GB-秒", free: 400_000, gql: "wkUnboundDuration" },
  { group: "Workers", name: "Worker Build Minutes", label: "ビルド時間", unit: "分", free: 6_000, gql: "buildMinutes" },
  { group: "Workers", name: "Logpush Enabled Workers Requests", label: "Logpush 対象リクエスト", unit: "件", free: 10 * M, gql: "logpushZero" },
  { group: "Workers", name: "Dynamic Workers", label: "Dynamic Workers", unit: "個", free: 1_000, gql: "dynamicWorkers" },
  { group: "Workers", name: "Dynamic Hyperdrive Namespaces (hyperdrive_daily_active_config)", label: "Hyperdrive 動的構成", unit: "個", free: null },

  { group: "KV", name: "KV Read Operations", label: "読み取り", unit: "件", free: 10 * M, gql: "kvRead" },
  { group: "KV", name: "KV Write Operations", label: "書き込み", unit: "件", free: 1 * M, gql: "kvWrite" },
  { group: "KV", name: "KV Delete Operations", label: "削除", unit: "件", free: 1 * M, gql: "kvDelete" },
  { group: "KV", name: "KV List Operations", label: "一覧", unit: "件", free: 1 * M, gql: "kvList" },
  { group: "KV", name: "KV Storage", label: "保存容量", unit: "GB-月", free: 1, gql: "kvStorage" },

  { group: "D1", name: "D1 - Rows Read", label: "読み取り行", unit: "行", free: 25_000 * M, gql: "d1Read" },
  { group: "D1", name: "D1 - Rows Written", label: "書き込み行", unit: "行", free: 50 * M, gql: "d1Written" },
  { group: "D1", name: "D1 - Storage GB-mo", label: "保存容量", unit: "GB-月", free: 5, gql: "d1Storage" },

  { group: "Durable Objects", name: "Durable Objects Compute Requests", label: "リクエスト", unit: "件", free: 1 * M, gql: "doRequests" },
  { group: "Durable Objects", name: "Durable Objects Compute Duration", label: "稼働時間", unit: "GB-秒", free: 400_000, gql: "doDuration" },
  { group: "Durable Objects", name: "Durable Objects Storage Rows Read", label: "SQL 読み取り行", unit: "行", free: 25_000 * M, gql: "doRowsRead" },
  { group: "Durable Objects", name: "Durable Objects Storage Rows Written", label: "SQL 書き込み行", unit: "行", free: 50 * M, gql: "doRowsWritten" },
  { group: "Durable Objects", name: "Durable Objects SQL Storage", label: "SQL 保存容量", unit: "GB-月", free: 5, gql: "doSqlStorage" },
  { group: "Durable Objects", name: "Durable Objects Storage Reads", label: "ストレージ読み取り", unit: "件", free: 1 * M, gql: "doStorageReads" },
  { group: "Durable Objects", name: "Durable Objects Storage Writes", label: "ストレージ書き込み", unit: "件", free: 1 * M, gql: "doStorageWrites" },
  { group: "Durable Objects", name: "Durable Objects Storage Deletes", label: "ストレージ削除", unit: "件", free: 1 * M, gql: "doStorageDeletes" },
  { group: "Durable Objects", name: "Durable Objects Storage", label: "ストレージ保存容量", unit: "GB-月", free: 1, gql: "doStorage" },

  { group: "R2", name: "R2 Data Storage", label: "保存容量", unit: "GB-月", free: 10, gql: "r2Storage" },
  { group: "R2", name: "R2 Storage Class A Operations", label: "Class A", unit: "件", free: 1 * M, gql: "r2ClassA" },
  { group: "R2", name: "R2 Storage Class B Operations", label: "Class B", unit: "件", free: 10 * M, gql: "r2ClassB" },
  { group: "R2", name: "R2 Infrequent Access - Storage", label: "低頻度 保存容量", unit: "GB-月", free: null, gql: "r2IaStorage" },
  { group: "R2", name: "R2 Infrequent Access - Class A Operations", label: "低頻度 Class A", unit: "件", free: null, gql: "r2IaClassA" },
  { group: "R2", name: "R2 Infrequent Access - Class B Operations", label: "低頻度 Class B", unit: "件", free: null, gql: "r2IaClassB" },
  { group: "R2", name: "R2 Infrequent Access - Data Retrieval", label: "低頻度 取り出し", unit: "GB", free: null, gql: "r2IaRetrieval" },
  { group: "R2", name: "R2 Data Catalog - Operations", label: "Data Catalog 操作", unit: "件", free: 1 * M, gql: "r2CatalogOps" },
  { group: "R2", name: "R2 Data Catalog - Objects Processed", label: "Data Catalog 処理数", unit: "個", free: 1 * M, gql: "r2CatalogObjects" },
  { group: "R2", name: "R2 Data Catalog - GB Processed", label: "Data Catalog 処理量", unit: "GB", free: 10, gql: "r2CatalogGB" },
  { group: "R2", name: "R2 SQL - Bytes Scanned", label: "R2 SQL 読み取り量", unit: "GB", free: null, gql: "r2SqlGB" },

  { group: "Queues", name: "Queues - Standard operations", label: "操作数", unit: "件", free: 1 * M, gql: "queueOps" },

  { group: "Observability", name: "Observability Ingestion", label: "取り込み", unit: "GB", free: 50 },
  { group: "Observability", name: "Observability Storage", label: "保存", unit: "GB-月", free: 10 },
  { group: "Observability", name: "Observability - Logs", label: "ログ件数 (旧課金、11/30 まで)", unit: "件", free: 20 * M },

  { group: "Browser Run", name: "Browser Run - Browser Hours", label: "ブラウザ時間", unit: "時間", free: 10, gql: "browserHours" },
  { group: "Browser Run", name: "Browser Run - Average Concurrent Browsers", label: "平均同時起動数", unit: "台", free: 10, gql: "browserConcurrent" },

  { group: "Email / Artifacts", name: "Email Service - Emails Sent", label: "メール送信 (確認済み宛先を除く)", unit: "通", free: 3_000, gql: "emailsSent" },
  { group: "Email / Artifacts", name: "Artifacts Operations", label: "Artifacts 操作数", unit: "件", free: 10_000, gql: "artifactsOps" },
  { group: "Email / Artifacts", name: "Artifacts Storage", label: "Artifacts 保存容量", unit: "GB-月", free: 1, gql: "artifactsStorage" },

  { group: "Containers", name: "Container vCPU", label: "vCPU", unit: "秒", free: 22_500, gql: "containerCpu" },
  { group: "Containers", name: "Container Memory, per GiB-Second (per GB-seconds)", label: "メモリ", unit: "GiB-秒", free: 90_000, gql: "containerMemory" },
  { group: "Containers", name: "Container Disk, per GB second", label: "ディスク", unit: "GB-秒", free: 720_000, gql: "containerDisk" },
  { group: "Containers", name: "Container Egress, North America + Europe, per GB", label: "転送量 (北米・欧州)", unit: "GB", free: 1_000, gql: "containerEgressZero" },
  { group: "Containers", name: "Container Egress, Oceania, Taiwan, and Korea, per GB", label: "転送量 (オセアニア・台湾・韓国)", unit: "GB", free: 500, gql: "containerEgressZero" },
  { group: "Containers", name: "Container Egress, Everywhere Else, per GB", label: "転送量 (その他)", unit: "GB", free: 500, gql: "containerEgressZero" },

  { group: "Workflows / Pipelines", name: "Workflow Steps", label: "Workflows ステップ", unit: "件", free: 500_000, gql: "workflowSteps" },
  { group: "Workflows / Pipelines", name: "Workflow Storage", label: "Workflows 保存容量", unit: "GB-月", free: 1, gql: "workflowZero" },
  { group: "Workflows / Pipelines", name: "Pipelines SQL - GB Processed", label: "Pipelines SQL 処理量", unit: "GB", free: 50, gql: "pipelinesSqlGB" },
  { group: "Workflows / Pipelines", name: "Pipelines Parquet/Iceberg - GB Written", label: "Pipelines 書き込み (Parquet/Iceberg)", unit: "GB", free: 50, gql: "pipelinesWrittenZero" },
  { group: "Workflows / Pipelines", name: "Pipelines JSON - GB Written", label: "Pipelines 書き込み (JSON)", unit: "GB", free: 50, gql: "pipelinesWrittenZero" },

  { group: "AI / Vectorize", name: "Regular Twitch Neurons (RTN)", label: "Workers AI (RTN)", unit: "ニューロン", free: null, gql: "neuronsZero" },
  { group: "AI / Vectorize", name: "Fast Twitch Neurons (FTN)", label: "Workers AI (FTN)", unit: "ニューロン", free: null, gql: "neuronsZero" },
  { group: "AI / Vectorize", name: "Vectorize - Queried Dimensions", label: "Vectorize 照会", unit: "次元", free: 50 * M, gql: "vectorizeQueried" },
  { group: "AI / Vectorize", name: "Vectorize - Stored Dimensions", label: "Vectorize 保存", unit: "次元-月", free: 10 * M, gql: "vectorizeStored" },
  { group: "AI / Vectorize", name: "AI Search Basic Ingestion", label: "AI Search 取り込み", unit: "トークン", free: 5 * M, gql: "aiSearchIngestion" },
  { group: "AI / Vectorize", name: "AI Search Image Processing", label: "AI Search 画像処理", unit: "トークン", free: null, gql: "aiSearchImage" },
  { group: "AI / Vectorize", name: "AI Search Storage", label: "AI Search 保存容量", unit: "GB-月", free: 10, gql: "aiSearchStorage" },
  { group: "AI / Vectorize", name: "AI Search Semantic Query", label: "AI Search 意味検索", unit: "件", free: 1_000, gql: "aiSearchSemantic" },
  { group: "AI / Vectorize", name: "AI Search Full-text Query", label: "AI Search 全文検索", unit: "件", free: 1_000, gql: "aiSearchFulltext" },

  { group: "Images / Zaraz", name: "Images Transformed", label: "Images 変換", unit: "件", free: 5_000, gql: "imagesTransformed" },
  { group: "Images / Zaraz", name: "Images Basic Delivered", label: "Images 配信", unit: "件", free: null, gql: "imagesDelivered" },
  { group: "Images / Zaraz", name: "Zaraz Loads", label: "Zaraz 読み込み", unit: "件", free: null },

  { group: "Realtime", name: "Realtime - Bandwidth in Real-Time GBs", label: "帯域 (SFU / TURN)", unit: "GB", free: 1_000, gql: "realtimeGB" },
  { group: "Realtime", name: "Audio/Video Participant", label: "映像つき参加", unit: "分", free: 10_000, gql: "rtkMedia" },
  { group: "Realtime", name: "Audio-Only Participant", label: "音声のみ参加", unit: "分", free: 10_000, gql: "rtkAudio" },
  { group: "Realtime", name: "Export (recording, RTMP or HLS streaming)", label: "書き出し", unit: "分", free: 100, gql: "rtkExport" },
  { group: "Realtime", name: "Export (recording, RTMP or HLS streaming, audio only)", label: "書き出し (音声のみ)", unit: "分", free: 100, gql: "rtkExportAudio" },
  { group: "Realtime", name: "Export (Raw RTP) into R2", label: "RTP を R2 へ書き出し", unit: "分", free: 100 },
];

export interface ItemUsage {
  group: string;
  label: string;
  unit: string;
  free: number | null;
  /** null = 取得不可 */
  value: number | null;
  source: "billing" | "graphql" | null;
  /** Billable Usage API が付けた料金 (USD、税抜き) */
  cost: number;
}

export interface InvoiceUsage {
  items: ItemUsage[];
  /** Billable Usage API にはあるが INVOICE_ITEMS に無い行 (Cloudflare が増やした項目) */
  unknown: Array<{ name: string; unit: string; quantity: number; cost: number }>;
  /** Billable Usage API の行のうち最新の日 */
  billingLastDay: string | null;
  /** 取れなかった GraphQL の問い合わせ (確認用) */
  errors: string[];
}

/** 「(First … included)」「— 10,000 included」を落とし、英数字だけにして比べる */
export function normalizeName(name: string): string {
  return name
    .replace(/\([^()]*\b(first|included)\b[^()]*\)/gi, "")
    .replace(/[—–]\s*[\d,.]+\s*\w*\s*included.*$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** "Millions of requests" のような単位を 1 件あたりに直す倍率 */
export function unitMultiplier(unit: string): number {
  const u = unit.toLowerCase();
  if (/billion/.test(u)) return 1e9;
  if (/million/.test(u)) return 1e6;
  if (/hundred[- ]thousand|100,?000/.test(u)) return 1e5;
  if (/thousand|1,?000\b/.test(u)) return 1e3;
  return 1;
}

export interface GqlRange {
  start: string;
  end: string;
}

type Row = {
  count?: number;
  sum?: Record<string, number>;
  max?: Record<string, number>;
  uniq?: Record<string, number>;
  dimensions?: Record<string, string | number>;
};

interface GqlSource {
  /** アカウント直下の dataset 名 */
  dataset: string;
  limit: number;
  fields: string;
  /** 行 0 件は「使用なし」。values はそのとき 0 を返すこと */
  values: (rows: Row[], daysElapsed: number) => Record<string, number | null>;
}

const total = (rows: Row[], f: string) => rows.reduce((s, r) => s + (r.sum?.[f] ?? 0), 0);
const totalCount = (rows: Row[]) => rows.reduce((s, r) => s + (r.count ?? 0), 0);
/** 日ごとの最大量 (bytes) の合計 → GB-月 (1 か月 = 30 日) */
const gbMonth = (rows: Row[], ...fields: string[]) =>
  rows.reduce((s, r) => s + fields.reduce((a, f) => a + (r.max?.[f] ?? 0), 0), 0) / 1e9 / 30;
/** 内訳や単位が請求書と合わない dataset 用。使用が 0 のときだけ 0 と言い切り、あれば null */
const zeroOnly = (n: number) => (n === 0 ? 0 : null);

const R2_FREE_ACTIONS = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);
const R2_CLASS_B = /^(Head|Get|UsageSummary|ReportUsageSummary)/;

const GQL_SOURCES: GqlSource[] = [
  {
    dataset: "workersInvocationsAdaptive", limit: 100, fields: "sum{requests cpuTimeUs duration} dimensions{usageModel}",
    values: (rows) => {
      const by = (m: string) => rows.filter((r) => r.dimensions?.usageModel === m);
      return {
        wkStandardReq: total(by("standard"), "requests"),
        wkCpuMs: total(by("standard"), "cpuTimeUs") / 1000,
        wkBundledReq: total(by("bundled"), "requests"),
        wkUnboundReq: total(by("unbound"), "requests"),
        wkUnboundDuration: total(by("unbound"), "duration"),
      };
    },
  },
  { dataset: "workersBuildsBuildMinutesAdaptiveGroups", limit: 1, fields: "sum{buildMinutes}", values: (r) => ({ buildMinutes: total(r, "buildMinutes") }) },
  { dataset: "logpushHealthAdaptiveGroups", limit: 1, fields: "sum{records}", values: (r) => ({ logpushZero: zeroOnly(total(r, "records")) }) },
  {
    dataset: "workersInvocationsByOwnerAndScriptGroups", limit: 100, fields: "uniq{distinctDynamicWorkerCount} dimensions{date}",
    values: (rows) => ({ dynamicWorkers: rows.reduce((s, r) => s + (r.uniq?.distinctDynamicWorkerCount ?? 0), 0) }),
  },
  {
    dataset: "kvOperationsAdaptiveGroups", limit: 100, fields: "sum{requests} dimensions{actionType}",
    values: (rows) => {
      const by = (t: string) => total(rows.filter((r) => r.dimensions?.actionType === t), "requests");
      return { kvRead: by("read"), kvWrite: by("write"), kvDelete: by("delete"), kvList: by("list") };
    },
  },
  { dataset: "kvStorageAdaptiveGroups", limit: 10000, fields: "max{byteCount} dimensions{date namespaceId}", values: (r) => ({ kvStorage: gbMonth(r, "byteCount") }) },
  { dataset: "d1AnalyticsAdaptiveGroups", limit: 1, fields: "sum{rowsRead rowsWritten}", values: (r) => ({ d1Read: total(r, "rowsRead"), d1Written: total(r, "rowsWritten") }) },
  { dataset: "d1StorageAdaptiveGroups", limit: 10000, fields: "max{databaseSizeBytes} dimensions{date databaseId}", values: (r) => ({ d1Storage: gbMonth(r, "databaseSizeBytes") }) },
  {
    dataset: "durableObjectsInvocationsAdaptiveGroups", limit: 100, fields: "sum{requests} dimensions{type}",
    values: (rows) => {
      // WebSocket の受信メッセージは 20 件で 1 件 (graphql.ts の billableDORequests と同じ)
      const ws = total(rows.filter((r) => r.dimensions?.type === "hibernation"), "requests");
      return { doRequests: total(rows, "requests") - ws + Math.ceil(ws / 20) };
    },
  },
  {
    dataset: "durableObjectsPeriodicGroups", limit: 1, fields: "sum{duration rowsRead rowsWritten storageReadUnits storageWriteUnits storageDeletes}",
    values: (r) => ({
      doDuration: total(r, "duration"),
      doRowsRead: total(r, "rowsRead"),
      doRowsWritten: total(r, "rowsWritten"),
      doStorageReads: total(r, "storageReadUnits"),
      doStorageWrites: total(r, "storageWriteUnits"),
      doStorageDeletes: total(r, "storageDeletes"),
    }),
  },
  { dataset: "durableObjectsSqlStorageGroups", limit: 10000, fields: "max{storedBytes} dimensions{date namespaceId}", values: (r) => ({ doSqlStorage: gbMonth(r, "storedBytes") }) },
  { dataset: "durableObjectsStorageGroups", limit: 10000, fields: "max{storedBytes} dimensions{date}", values: (r) => ({ doStorage: gbMonth(r, "storedBytes") }) },
  {
    dataset: "r2OperationsAdaptiveGroups", limit: 1000, fields: "sum{requests responseObjectSize} dimensions{actionType storageClass}",
    values: (rows) => {
      const ops = (ia: boolean, b: boolean) =>
        total(rows.filter((r) => {
          const action = String(r.dimensions?.actionType);
          return (r.dimensions?.storageClass === "InfrequentAccess") === ia && !R2_FREE_ACTIONS.has(action) && R2_CLASS_B.test(action) === b;
        }), "requests");
      const iaGets = rows.filter((r) => r.dimensions?.storageClass === "InfrequentAccess" && r.dimensions?.actionType === "GetObject");
      return {
        r2ClassA: ops(false, false), r2ClassB: ops(false, true),
        r2IaClassA: ops(true, false), r2IaClassB: ops(true, true),
        r2IaRetrieval: total(iaGets, "responseObjectSize") / 1e9,
      };
    },
  },
  {
    dataset: "r2StorageAdaptiveGroups", limit: 10000, fields: "max{payloadSize metadataSize} dimensions{date bucketName storageClass}",
    values: (rows) => {
      const by = (ia: boolean) => gbMonth(rows.filter((r) => (r.dimensions?.storageClass === "InfrequentAccess") === ia), "payloadSize", "metadataSize");
      return { r2Storage: by(false), r2IaStorage: by(true) };
    },
  },
  { dataset: "r2CatalogDataOperationsAdaptiveGroups", limit: 1, fields: "count", values: (r) => ({ r2CatalogOps: totalCount(r) }) },
  { dataset: "r2CatalogTableMaintenanceAdaptiveGroups", limit: 1, fields: "sum{filesProcessed inputBytes}", values: (r) => ({ r2CatalogObjects: total(r, "filesProcessed"), r2CatalogGB: total(r, "inputBytes") / 1e9 }) },
  { dataset: "r2sqlOperationsAdaptiveGroups", limit: 1, fields: "sum{r2BytesRead}", values: (r) => ({ r2SqlGB: total(r, "r2BytesRead") / 1e9 }) },
  { dataset: "queueMessageOperationsAdaptiveGroups", limit: 1, fields: "sum{billableOperations}", values: (r) => ({ queueOps: total(r, "billableOperations") }) },
  { dataset: "browserRenderingBrowserTimeUsageAdaptiveGroups", limit: 1, fields: "sum{totalSessionDurationMs}", values: (r) => ({ browserHours: total(r, "totalSessionDurationMs") / 3_600_000 }) },
  {
    // 課金は「1 日の最大同時数」の期間平均
    dataset: "browserRenderingBindingSessionsAdaptiveGroups", limit: 100, fields: "max{maxConcurrentSessions} dimensions{date}",
    values: (rows, days) => ({ browserConcurrent: rows.reduce((s, r) => s + (r.max?.maxConcurrentSessions ?? 0), 0) / days }),
  },
  {
    // 確認済みの宛先 (Email Routing の destination) へのメールは課金の数に入らない
    dataset: "emailSendingAdaptiveGroups", limit: 100, fields: "count dimensions{isVerifiedRecipient}",
    values: (rows) => ({ emailsSent: totalCount(rows.filter((r) => Number(r.dimensions?.isVerifiedRecipient) === 0)) }),
  },
  { dataset: "artifactsEventsAdaptiveGroups", limit: 1, fields: "count", values: (r) => ({ artifactsOps: totalCount(r) }) },
  { dataset: "artifactsStorageAdaptiveGroups", limit: 10000, fields: "max{repositorySizeBytes} dimensions{date repositoryNamespace repositoryName}", values: (r) => ({ artifactsStorage: gbMonth(r, "repositorySizeBytes") }) },
  {
    dataset: "containersUsageAdaptiveGroups", limit: 1, fields: "sum{cpuTimeSec allocatedMemory allocatedDisk txBytes}",
    values: (r) => ({
      containerCpu: total(r, "cpuTimeSec"),
      containerMemory: total(r, "allocatedMemory") / 1024 ** 3,
      containerDisk: total(r, "allocatedDisk") / 1e9,
      containerEgressZero: zeroOnly(total(r, "txBytes")),
    }),
  },
  { dataset: "workflowsAdaptiveGroups", limit: 1, fields: "count sum{stepCount}", values: (r) => ({ workflowSteps: total(r, "stepCount"), workflowZero: zeroOnly(totalCount(r)) }) },
  { dataset: "pipelinesOperatorAdaptiveGroups", limit: 1, fields: "sum{bytesIn}", values: (r) => ({ pipelinesSqlGB: total(r, "bytesIn") / 1e9 }) },
  { dataset: "pipelinesSinkAdaptiveGroups", limit: 1, fields: "sum{bytesWritten}", values: (r) => ({ pipelinesWrittenZero: zeroOnly(total(r, "bytesWritten")) }) },
  { dataset: "aiInferenceAdaptiveGroups", limit: 1, fields: "sum{totalNeurons}", values: (r) => ({ neuronsZero: zeroOnly(total(r, "totalNeurons")) }) },
  { dataset: "vectorizeV2QueriesAdaptiveGroups", limit: 1, fields: "sum{queriedVectorDimensions}", values: (r) => ({ vectorizeQueried: total(r, "queriedVectorDimensions") }) },
  {
    dataset: "vectorizeV2StorageAdaptiveGroups", limit: 10000, fields: "max{storedVectorDimensions} dimensions{date indexName}",
    values: (rows) => ({ vectorizeStored: rows.reduce((s, r) => s + (r.max?.storedVectorDimensions ?? 0), 0) / 30 }),
  },
  { dataset: "aiSearchIngestionTokensAdaptiveGroups", limit: 1, fields: "sum{tokens}", values: (r) => ({ aiSearchIngestion: total(r, "tokens") }) },
  { dataset: "aiSearchImageProcessingTokensAdaptiveGroups", limit: 1, fields: "sum{tokens}", values: (r) => ({ aiSearchImage: total(r, "tokens") }) },
  { dataset: "aiSearchStorageAdaptiveGroups", limit: 10000, fields: "max{bytes} dimensions{date instanceId}", values: (r) => ({ aiSearchStorage: gbMonth(r, "bytes") }) },
  { dataset: "aiSearchSemanticQueriesAdaptiveGroups", limit: 1, fields: "count", values: (r) => ({ aiSearchSemantic: totalCount(r) }) },
  { dataset: "aiSearchFulltextQueriesAdaptiveGroups", limit: 1, fields: "count", values: (r) => ({ aiSearchFulltext: totalCount(r) }) },
  { dataset: "imagesTransformationsAdaptiveGroups", limit: 1, fields: "sum{billableEventCount}", values: (r) => ({ imagesTransformed: total(r, "billableEventCount") }) },
  { dataset: "imagesHostedRequestsAdaptiveGroups", limit: 1, fields: "count", values: (r) => ({ imagesDelivered: totalCount(r) }) },
  { dataset: "callsUsageAdaptiveGroups", limit: 1, fields: "sum{egressBytes}", values: (r) => ({ sfuGB: total(r, "egressBytes") / 1e9 }) },
  { dataset: "callsTurnUsageAdaptiveGroups", limit: 1, fields: "sum{egressBytes}", values: (r) => ({ turnGB: total(r, "egressBytes") / 1e9 }) },
  {
    dataset: "realtimeKitUsageAdaptiveGroups", limit: 1, fields: "sum{mediaMinutes audioMinutes exportMinutes exportAudioMinutes}",
    values: (r) => ({ rtkMedia: total(r, "mediaMinutes"), rtkAudio: total(r, "audioMinutes"), rtkExport: total(r, "exportMinutes"), rtkExportAudio: total(r, "exportAudioMinutes") }),
  },
];

function addDaysIso(date: string, n: number): string {
  return new Date(Date.parse(date + "T00:00:00Z") + n * 86_400_000).toISOString().split("T")[0];
}

async function fetchGqlValues(token: string, accountId: string, range: GqlRange): Promise<{ values: Record<string, number | null>; errors: string[] }> {
  const values: Record<string, number | null> = {};
  const errors: string[] = [];
  const days = (Date.parse(range.end) - Date.parse(range.start)) / 86_400_000 + 1;

  // 1 つの失敗で全部を落とさないように、dataset ごとに分けて問い合わせる
  // Images だけは今から約 30 日より前を指定すると全体がエラーになる
  const imagesStart = [range.start, addDaysIso(new Date().toISOString().split("T")[0], -29)].sort()[1];
  const run = async (s: GqlSource) => {
    try {
      const data = (await queryGraphQL(
        token,
        `query($a:string!,$s:Date!,$e:Date!){viewer{accounts(filter:{accountTag:$a}){rows:${s.dataset}(limit:${s.limit},filter:{date_geq:$s,date_leq:$e}){${s.fields}}}}}`,
        { a: accountId, s: s.dataset === "imagesHostedRequestsAdaptiveGroups" ? imagesStart : range.start, e: range.end },
      )) as { errors?: Array<{ message: string }> | null; data?: { viewer?: { accounts?: Array<{ rows: Row[] }> } } };
      if (data.errors?.length) throw new Error(data.errors[0].message);
      const rows = data.data?.viewer?.accounts?.[0]?.rows;
      if (!rows) throw new Error("応答に行がありません");
      if (s.limit > 1 && rows.length >= s.limit) throw new Error(`行が ${s.limit} 件で打ち切られました`);
      Object.assign(values, s.values(rows, days));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`invoice item query failed: ${s.dataset}: ${msg}`);
      errors.push(`${s.dataset}: ${msg.slice(0, 120)}`);
    }
  };
  for (let i = 0; i < GQL_SOURCES.length; i += 6) {
    await Promise.all(GQL_SOURCES.slice(i, i + 6).map(run));
  }
  // 帯域は SFU と TURN の合算で請求される。片方でも取れなければ出さない
  if (values.sfuGB != null && values.turnGB != null) values.realtimeGB = values.sfuGB + values.turnGB;
  return { values, errors };
}

export function buildInvoiceUsage(
  records: UsageRecord[],
  gql: { values: Record<string, number | null>; errors: string[] },
  range: GqlRange,
): InvoiceUsage {
  const byName = new Map<string, { name: string; unit: string; quantity: number; raw: number; cost: number }>();
  let billingLastDay: string | null = null;
  for (const r of records) {
    const day = r.ChargePeriodStart?.split("T")[0];
    if (!day || day < range.start || day > range.end) continue;
    if (!billingLastDay || day > billingLastDay) billingLastDay = day;
    const name = r.ServiceName ?? "";
    const unit = r.ConsumedUnit ?? "";
    const key = normalizeName(name);
    const e = byName.get(key) ?? { name, unit, quantity: 0, raw: 0, cost: 0 };
    e.quantity += (r.ConsumedQuantity ?? 0) * unitMultiplier(unit);
    e.raw += r.ConsumedQuantity ?? 0;
    e.cost += r.ContractedCost ?? 0;
    byName.set(key, e);
  }

  const items = INVOICE_ITEMS.map((it): ItemUsage => {
    const base = { group: it.group, label: it.label, unit: it.unit, free: it.free };
    const key = normalizeName(it.name);
    const b = byName.get(key);
    if (b) {
      byName.delete(key);
      return { ...base, value: b.quantity, source: "billing", cost: b.cost };
    }
    const g = it.gql ? gql.values[it.gql] : undefined;
    return g == null ? { ...base, value: null, source: null, cost: 0 } : { ...base, value: g, source: "graphql", cost: 0 };
  });

  return {
    items,
    unknown: [...byName.values()].map((e) => ({ name: e.name, unit: e.unit, quantity: e.raw, cost: e.cost })),
    billingLastDay,
    errors: gql.errors,
  };
}

/** throw しない (取れない項目は value=null で返る) */
export async function fetchInvoiceUsage(token: string, accountId: string, records: UsageRecord[], range: GqlRange): Promise<InvoiceUsage> {
  return buildInvoiceUsage(records, await fetchGqlValues(token, accountId, range), range);
}

/** KV の件数を一覧の値 (請求の元データを優先) に置き換える。取れていない項目は fallback のまま */
export function billedKVOps(items: ItemUsage[], fallback: KVOps): KVOps {
  const v = (label: string, f: number) => items.find((i) => i.group === "KV" && i.label === label)?.value ?? f;
  return {
    reads: v("読み取り", fallback.reads),
    writes: v("書き込み", fallback.writes),
    deletes: v("削除", fallback.deletes),
    lists: v("一覧", fallback.lists),
  };
}

export const INVOICE_ALERT_RATIO = 0.8;

/**
 * 無料枠の 80% を超えた項目。KV と Observability は専用の警告があり、R2 の保存容量は別メールで
 * 毎日出しているので除く。
 */
export function invoiceAlerts(items: ItemUsage[]): string[] {
  return items
    .filter((i) => i.free !== null && i.value !== null && i.value > i.free * INVOICE_ALERT_RATIO)
    .filter((i) => i.group !== "KV" && i.group !== "Observability" && !(i.group === "R2" && i.label === "保存容量"))
    .map((i) => {
      const pct = ((i.value! / i.free!) * 100).toFixed(0);
      return `${i.group} ${i.label}: 請求期間の累計が無料枠の ${pct}%${i.value! > i.free! ? " (超過)" : ""}`;
    });
}
