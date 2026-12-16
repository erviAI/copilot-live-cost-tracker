import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { resolveCopilotHome } from './HarnessSessionRepository.js';
import { isSafeSessionId } from './identifiers.js';
import type { DiscoveredSession, SessionDiscovery } from './SessionDiscovery.js';
import { EventUsageAccumulator, object, usageMetrics, usageTimestamp, type UsageCall } from './usagePreview.js';
import { SdkToolEvents } from './SdkToolEvents.js';

export interface SessionUsage {
  source: 'events' | 'index' | 'unavailable';
  calls: UsageCall[];
  partial: boolean;
  reasons: string[];
}

const MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_CALLS = 10000;

function compactionKey(call: UsageCall): string {
  return JSON.stringify([call.completedAt, call.model, call.durationMs, call.input, call.output,
    call.cacheRead, call.cacheWrite, call.nanoAiu]);
}

// The CLI sometimes emits a separate summary request with no ordinary usage record.
// The index corroborates it; indexed rows never become additional spend.
function confirmsSummaries(index: UsageCall[], calls: UsageCall[], summaries: UsageCall[]): boolean {
  if (index.length !== calls.length + summaries.length) return false;
  const keys = new Map<string, number>();
  let indexed = 0;
  for (const row of index) {
    if (row.nanoAiu === null) return false;
    indexed += row.nanoAiu;
    const key = compactionKey(row);
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  const ordinary = new Set(calls.map(compactionKey));
  for (const summary of summaries) {
    const key = compactionKey(summary);
    if (ordinary.has(key) || keys.get(key) !== 1) return false;
    keys.delete(key);
  }
  return Number.isSafeInteger(indexed) &&
    indexed === [...calls, ...summaries].reduce((sum, call) => sum + (call.nanoAiu ?? 0), 0);
}

/** On-demand accounting evidence. Never combines the log and index for one session. */
export class SdkUsageRepository {
  constructor(
    private readonly discovery: SessionDiscovery,
    private readonly home = resolveCopilotHome(),
  ) {}

  async getSessionUsage(session: DiscoveredSession): Promise<SessionUsage> {
    if (!isSafeSessionId(session.id)) throw new Error('Invalid session ID');
    const file = path.join(this.home, 'session-state', session.id, 'events.jsonl');
    let stat: fs.Stats | null = null;
    try {
      stat = await fs.promises.lstat(file);
      if (!stat.isFile()) throw new Error('Session log is not a regular file');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    const reasons: string[] = [];
    const calls: UsageCall[] = [];
    const usage = new EventUsageAccumulator(session.id);
    let usageEvents = 0;
    let malformed = 0;
    let sessionStart: string | null = null;
    let turnId: string | null = null;
    let checkpoint: number | null = null;
    const tools = new SdkToolEvents();
    const compactions = new Map<string, UsageCall>();
    let fork = false;
    let unmatchedCompaction = false;
    if (stat && stat.size > 0) {
      if (stat.size > MAX_LOG_BYTES) reasons.push('Log exceeds the read limit');
      const stream = fs.createReadStream(file, { start: 0, end: Math.min(stat.size, MAX_LOG_BYTES) - 1 });
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
            malformed++;
            continue;
          }
          let record: unknown;
          try {
            record = JSON.parse(line);
          } catch {
            malformed++;
            continue;
          }
          if (!record || typeof record !== 'object' || !('type' in record)) continue;
          if (record.type === 'assistant.message' || record.type === 'tool.execution_start'
            || record.type === 'tool.execution_complete') {
            const data = object('data' in record ? record.data : null);
            if (data) tools.push(record.type, data, 'timestamp' in record ? record.timestamp : null);
            continue;
          }
          if (record.type === 'session.start') {
            const data = 'data' in record && record.data && typeof record.data === 'object' ? record.data : null;
            if (data && 'sessionId' in data && typeof data.sessionId === 'string') sessionStart = data.sessionId;
            continue;
          }
          if (record.type === 'assistant.turn_start' && !('agentId' in record && record.agentId)) {
            const data = 'data' in record && record.data && typeof record.data === 'object' ? record.data : null;
            turnId = data && 'interactionId' in data && typeof data.interactionId === 'string' ? data.interactionId : null;
            continue;
          }
          if (record.type === 'session.info' && object('data' in record ? record.data : null)?.infoType === 'fork') {
            fork = true;
            continue;
          }
          if (record.type === 'session.usage_checkpoint' || record.type === 'session.shutdown') {
            const data = 'data' in record && record.data && typeof record.data === 'object' ? record.data : null;
            if (data && 'totalNanoAiu' in data && typeof data.totalNanoAiu === 'number'
              && Number.isSafeInteger(data.totalNanoAiu) && data.totalNanoAiu >= 0) checkpoint = data.totalNanoAiu;
            continue;
          }
          if (record.type === 'session.compaction_complete') {
            const data = object('data' in record ? record.data : null);
            const used = object(data?.compactionTokensUsed);
            const id = data?.serviceRequestId;
            const metrics = usageMetrics(used);
            if (typeof id !== 'string' || !id || metrics.nanoAiu === null) {
              unmatchedCompaction = true;
              continue;
            }
            const summary: UsageCall = {
              ...metrics, id: `compaction:${id}`, serviceRequestId: id, compaction: true,
              agentId: null, turnId: null, completedAt: usageTimestamp('timestamp' in record ? record.timestamp : null),
            };
            const prior = compactions.get(id);
            if ((prior && compactionKey(prior) !== compactionKey(summary))
              || (used?.requestCount !== undefined && used.requestCount !== 1)
              || ('agentId' in record && record.agentId)) unmatchedCompaction = true;
            compactions.set(id, summary);
            continue;
          }
          if (record.type !== 'session.usage_record') continue;
          usageEvents++;
          const data = 'data' in record && record.data && typeof record.data === 'object' ? record.data : null;
          const call = usage.push(data && 'usage' in data ? data.usage : null,
            'timestamp' in record ? record.timestamp : null, 'agentId' in record ? record.agentId : null,
            'agentId' in record && record.agentId ? null : turnId);
          if (call) {
            if (calls.length < MAX_CALLS) calls.push(call);
            else if (!reasons.includes('Call limit reached')) reasons.push('Call limit reached');
          }
        }
      } finally {
        lines.close();
        stream.destroy();
      }
    }
    if (stat && sessionStart !== session.id) {
      return { source: 'unavailable', calls: [], partial: true, reasons: ['Session log identity could not be verified'] };
    }
    if (malformed) reasons.push(`${malformed} malformed or oversized log records`);
    if (usage.preview.skipped) reasons.push(`${usage.preview.skipped} usage records have unverified identity`);
    if (usage.conflicting) reasons.push('Conflicting metrics for the same usage ID');
    tools.attach(calls);
    if (compactions.size) {
      const owners = new Map<string, UsageCall | null>();
      for (const call of calls) {
        const id = call.serviceRequestId;
        if (id) owners.set(id, owners.has(id) ? null : call);
      }
      const standalone: UsageCall[] = [];
      for (const [id, summary] of compactions) {
        const owner = owners.get(id);
        if (owner === undefined) standalone.push(summary);
        else if (!owner || owner.nanoAiu !== summary.nanoAiu) unmatchedCompaction = true;
        else {
          owner.compaction = true;
          owner.turnId = null;
        }
      }
      if (standalone.length) {
        const count = calls.length + standalone.length;
        if (!unmatchedCompaction && !fork && !usage.preview.inherited && calls.length && !reasons.length
          && count <= MAX_CALLS && session.indexedRows === count
          && confirmsSummaries(await this.discovery.getIndexedCalls(session, count + 1), calls, standalone)) {
          calls.push(...standalone);
          calls.sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
        } else unmatchedCompaction = true;
      }
    }
    const captured = calls.reduce((sum, call) => sum + (call.nanoAiu ?? 0), 0);
    if ((usageEvents || unmatchedCompaction || !session.indexedRows) && checkpoint !== null && calls.every(call => call.nanoAiu !== null)
      && checkpoint > captured) {
      reasons.push('Session checkpoint exceeds captured usage');
    }
    if (unmatchedCompaction) reasons.push('Compaction usage has not been reconciled');
    if (usageEvents || reasons.length) {
      if (calls.some(call => call.model === null || call.completedAt === null || call.durationMs === null
        || call.input === null || call.output === null || call.cacheRead === null || call.cacheWrite === null
        || (!call.compaction && call.reasoning === null) || call.nanoAiu === null)) {
        reasons.push('Some calls lack model, time, token, cache, reasoning, or credit data');
      }
      // A trailing index can lag a resumed session. Only trust a complete, independently
      // checkpointed event total; a leading index can mean missing calls.
      const lag = session.indexedRows !== null && session.indexedRows < calls.length
        && !fork && !usage.preview.inherited && checkpoint === captured && captured > 0;
      if (!lag && session.indexedRows !== null && session.indexedRows > 0 && session.indexedRows !== calls.length) {
        reasons.push('Event and index call counts differ');
      }
      if (session.indexedRows === calls.length && session.indexedNanoAiu != null
        && calls.every(call => call.nanoAiu !== null) && session.indexedNanoAiu !== captured) {
        reasons.push('Event and index credit totals differ');
      }
      return { source: 'events', calls, partial: reasons.length > 0, reasons };
    }
    if (!session.indexedRows) {
      return { source: 'unavailable', calls: [], partial: true,
        reasons: [session.indexedRows === null ? 'Usage index unavailable' : 'No per-call usage recorded'] };
    }
    const indexed = await this.discovery.getIndexedCalls(session, MAX_CALLS + 1);
    if (indexed.length > MAX_CALLS) indexed.pop();
    const complete = indexed.length === session.indexedRows && indexed.every(row => row.nanoAiu !== null);
    const total = indexed.reduce((sum, row) => sum + (row.nanoAiu ?? 0), 0);
    return {
      source: 'index', calls: indexed, partial: true,
      reasons: ['Indexed rows may include inherited or duplicated usage',
        ...(complete && checkpoint !== null && Number.isSafeInteger(total)
          ? [checkpoint === total ? 'Indexed credits agree with checkpoint; call ownership unverified'
            : 'Indexed credits differ from checkpoint'] : []),
        ...(session.indexedRows > MAX_CALLS ? ['Call limit reached'] : [])],
    };
  }
}
