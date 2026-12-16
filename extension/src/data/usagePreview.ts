export interface UsageMetric {
  sum: number;
  reported: number;
}

export interface UsagePreview {
  calls: number;
  input: UsageMetric;
  output: UsageMetric;
  cacheRead: UsageMetric;
  cacheWrite: UsageMetric;
  nanoAiu: UsageMetric;
}

export interface EventUsagePreview extends UsagePreview {
  skipped: number;
  duplicates: number;
  inherited: number;
}

/** A usage record, not an OpenTelemetry span. Missing fields remain null. */
export interface UsageCall {
  apiCallId?: string;
  serviceRequestId?: string;
  compaction?: boolean;
  tools?: SdkTool[];
  id: string;
  model: string | null;
  completedAt: number | null;
  durationMs: number | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  nanoAiu: number | null;
  agentId: string | null;
  reasoning: number | null;
  maxPromptTokens: number | null;
  turnId: string | null;
}

export interface SdkTool {
  id: string;
  name: string;
  start: number;
  end: number;
  success: boolean;
}

export function usageNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function usageTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const sqliteUtc = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
    ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = Date.parse(sqliteUtc);
  return Number.isFinite(parsed) ? parsed : null;
}

type UsageField = 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'nanoAiu';

export const INDEX_FIELDS: ReadonlyArray<[UsageField, string]> = [
  ['input', 'input_tokens'],
  ['output', 'output_tokens'],
  ['cacheRead', 'cache_read_tokens'],
  ['cacheWrite', 'cache_write_tokens'],
  ['nanoAiu', 'total_nano_aiu'],
];

export function emptyUsagePreview(): UsagePreview {
  return {
    calls: 0,
    input: { sum: 0, reported: 0 },
    output: { sum: 0, reported: 0 },
    cacheRead: { sum: 0, reported: 0 },
    cacheWrite: { sum: 0, reported: 0 },
    nanoAiu: { sum: 0, reported: 0 },
  };
}

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function add(metric: UsageMetric, value: unknown): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0
    || !Number.isSafeInteger(metric.sum + value)) return;
  metric.sum += value;
  metric.reported++;
}

export function usageMetrics(usage: Record<string, unknown> | null) {
  return {
    model: typeof usage?.model === 'string' && usage.model ? usage.model : null,
    durationMs: usageNumber(usage?.duration),
    input: usageNumber(usage?.inputTokens),
    output: usageNumber(usage?.outputTokens),
    cacheRead: usageNumber(usage?.cacheReadTokens),
    cacheWrite: usageNumber(usage?.cacheWriteTokens),
    nanoAiu: usageNumber(object(usage?.copilotUsage)?.totalNanoAiu),
    reasoning: usageNumber(usage?.reasoningTokens),
    maxPromptTokens: usageNumber(usage?.maxPromptTokens),
  };
}

/** Counts only distinct, positively attributed usage records; copied parent calls are not new spend. */
export class EventUsageAccumulator {
  readonly preview: EventUsagePreview = { ...emptyUsagePreview(), skipped: 0, duplicates: 0, inherited: 0 };
  readonly recentCalls: UsageCall[] = [];
  private readonly seen = new Map<string, ReturnType<typeof usageMetrics>>();
  conflicting = false;

  constructor(private readonly sessionId: string) {}

  push(value: unknown, timestamp?: unknown, agentId?: unknown, turnId?: unknown): UsageCall | null {
    const usage = object(value);
    const accounting = object(usage?.accounting);
    if (typeof accounting?.sourceSessionId === 'string' && accounting.sourceSessionId !== this.sessionId) {
      this.preview.inherited++;
      return null;
    }
    if (accounting?.sourceSessionId !== this.sessionId || typeof accounting.usageId !== 'string' || !accounting.usageId) {
      this.preview.skipped++;
      return null;
    }
    const metrics = usageMetrics(usage);
    const prior = this.seen.get(accounting.usageId);
    if (prior) {
      this.preview.duplicates++;
      for (const key of ['model', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'nanoAiu'] as const) {
        if (prior[key] !== null && metrics[key] !== null && prior[key] !== metrics[key]) this.conflicting = true;
      }
      return null;
    }
    this.seen.set(accounting.usageId, metrics);
    this.preview.calls++;
    add(this.preview.input, usage?.inputTokens);
    add(this.preview.output, usage?.outputTokens);
    add(this.preview.cacheRead, usage?.cacheReadTokens);
    add(this.preview.cacheWrite, usage?.cacheWriteTokens);
    add(this.preview.nanoAiu, object(usage?.copilotUsage)?.totalNanoAiu);
    const call: UsageCall = {
      apiCallId: typeof usage?.apiCallId === 'string' ? usage.apiCallId : undefined,
      serviceRequestId: typeof usage?.serviceRequestId === 'string' ? usage.serviceRequestId : undefined,
      id: accounting.usageId,
      ...metrics,
      completedAt: usageTimestamp(timestamp),
      agentId: typeof agentId === 'string' && agentId ? agentId : null,
      turnId: typeof turnId === 'string' && turnId ? turnId : null,
    };
    this.recentCalls.push(call);
    if (this.recentCalls.length > 20) this.recentCalls.shift();
    return call;
  }
}

export function indexPreview(row: Record<string, unknown>): UsagePreview {
  const preview = emptyUsagePreview();
  preview.calls = typeof row.rows === 'number' && Number.isSafeInteger(row.rows) && row.rows >= 0 ? row.rows : 0;
  for (const [field] of INDEX_FIELDS) {
    const sum = row[`${field}Sum`];
    const reported = row[`${field}Reported`];
    if (typeof sum === 'number' && Number.isSafeInteger(sum) && sum >= 0
      && typeof reported === 'number' && Number.isSafeInteger(reported) && reported >= 0 && reported <= preview.calls) {
      preview[field] = { sum, reported };
    }
  }
  return preview;
}
