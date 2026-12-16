import * as fs from 'fs';
import * as path from 'path';
import type { ISpanRepository } from './interfaces.js';
import type { Span } from '../domain/models.js';
import { resolveCopilotHome } from './HarnessSessionRepository.js';
import { SessionDiscovery, type DiscoveredSession } from './SessionDiscovery.js';
import { SdkUsageRepository, type SessionUsage } from './SdkUsageRepository.js';
import { logger } from '../logger.js';
import { COMPACTION_AGENT_MARKER } from '../domain/filters.js';

/**
 * Adapt verified usage records to the existing cost aggregator.
 * The generated identifiers group usage; they are not OpenTelemetry trace IDs.
 */
export function sdkUsageSpans(session: DiscoveredSession, usage: SessionUsage): { spans: Span[]; reason: string | null } {
  if (usage.source !== 'events' || usage.partial || usage.calls.length === 0) {
    return { spans: [], reason: usage.reasons.join('; ') || 'No verified event calls' };
  }
  const spans: Span[] = [];
  let credits = 0;
  let inputSum = 0;
  let outputSum = 0;
  for (const call of usage.calls) {
    const { completedAt, durationMs, model, input, output, cacheRead, cacheWrite, nanoAiu, reasoning } = call;
    if (completedAt === null || durationMs === null || durationMs > completedAt || model === null
      || input === null || output === null || cacheRead === null || cacheWrite === null
      || (reasoning === null && !call.compaction) || nanoAiu === null
      || cacheRead + cacheWrite > input || (reasoning !== null && reasoning > output)) {
      return { spans: [], reason: 'Call data is incomplete or inconsistent' };
    }
    credits += nanoAiu;
    inputSum += input;
    outputSum += output;
    if (!Number.isSafeInteger(credits) || !Number.isSafeInteger(inputSum) || !Number.isSafeInteger(outputSum)) {
      return { spans: [], reason: 'Session usage exceeds the safe numeric limit' };
    }
    const spanId = JSON.stringify(['sdk', session.id, call.id]);
    const traceId = JSON.stringify(call.turnId ? ['sdk', session.id, call.turnId] : ['sdk-call', session.id, call.id]);
    const parentSpanId = JSON.stringify(['sdk-agent', session.id, call.agentId]);
    spans.push({
      spanId, traceId, parentSpanId,
      operationName: 'usage',
      agentName: call.compaction ? COMPACTION_AGENT_MARKER : call.agentId ? 'Subagent' : null,
      sdkTools: call.tools?.map(tool => ({
        sdkToolId: tool.id,
        spanId: JSON.stringify(['sdk-tool', session.id, tool.id]),
        requestedBySpanId: spanId, traceId, parentSpanId,
        chatSessionId: session.id, conversationId: session.id,
        toolName: tool.name, startTimeMs: tool.start, endTimeMs: tool.end, statusCode: tool.success ? 1 : 2,
      })),
      sdkAgentId: call.agentId,
      sdkRequestId: call.serviceRequestId,
      sdkInteractionId: call.turnId,
      requestModel: model,
      responseModel: model,
      inputTokens: input,
      outputTokens: output,
      cachedTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: reasoning,
      startTimeMs: completedAt - durationMs,
      endTimeMs: completedAt,
      ttftMs: null,
      chatSessionId: session.id,
      conversationId: session.id,
      turnIndex: null,
      statusCode: 0,
      statusMessage: null,
      toolName: null,
      maxPromptTokens: call.maxPromptTokens,
      reportedNanoAiu: nanoAiu,
      source: session.source === 'CLI' ? 'cli' : 'app',
    });
  }
  return { spans, reason: null };
}

/** Separate CLI and App instances keep source selection independent. */
export class SdkSpanRepository implements ISpanRepository {
  private readonly cache = new Map<string, { revision: string; spans: Promise<Span[]> }>();

  constructor(
    private readonly source: 'CLI' | 'App',
    private readonly discovery: SessionDiscovery,
    private readonly usage: SdkUsageRepository,
    private readonly home = resolveCopilotHome(),
    private readonly hasNativeTrace: (sessionId: string) => Promise<boolean> = async () => false,
  ) {}

  async isAvailable(): Promise<boolean> {
    return fs.existsSync(path.join(this.home, 'session-state'));
  }

  private async read(session: DiscoveredSession, since?: number): Promise<Span[]> {
    // Only diagnostics use the index fallback. A complete empty preview needs no second read.
    if (!session.partial && !session.usageRecords) return [];
    let cached = this.cache.get(session.id);
    if (cached?.revision !== session.revision) {
      const spans = this.usage.getSessionUsage(session).then(usage => {
        const result = sdkUsageSpans(session, usage);
        if (result.reason) logger.warn(`SDK ${this.source} usage excluded: ${result.reason}`);
        return result.spans;
      });
      cached = { revision: session.revision, spans };
      this.cache.set(session.id, cached);
    }
    let spans: Span[];
    try {
      spans = await cached.spans;
    } catch (error) {
      if (this.cache.get(session.id) === cached) this.cache.delete(session.id);
      throw error;
    }
    if (since !== undefined) spans = spans.filter(span => span.startTimeMs >= since);
    if (spans.length && await this.hasNativeTrace(session.id)) {
      logger.warn(`SDK ${this.source} usage excluded: session overlaps native traces`);
      return [];
    }
    return spans;
  }

  private async sessions(): Promise<DiscoveredSession[]> {
    return (await this.discovery.scan()).sessions.filter(session => session.source === this.source);
  }

  async getSpansSince(timestampMs: number): Promise<Span[]> {
    const sessions = await this.sessions();
    const current = new Set(sessions.map(session => session.id));
    for (const id of this.cache.keys()) if (!current.has(id)) this.cache.delete(id);
    const result: Span[] = [];
    for (let i = 0; i < sessions.length; i += 4) {
      const groups = await Promise.all(sessions.slice(i, i + 4).map(async session => {
        try {
          return await this.read(session, timestampMs);
        } catch (error) {
          logger.warn(`SDK ${this.source} usage could not be read`, error);
          return [];
        }
      }));
      result.push(...groups.flat());
    }
    return result;
  }

  async getSpansForSession(sessionId: string): Promise<Span[]> {
    const session = await this.discovery.find(sessionId);
    return session?.source === this.source ? this.read(session) : [];
  }

  async getRecentSessionSpans(limit: number): Promise<Map<string, Span[]>> {
    const sessions = await this.sessions();
    const result = new Map<string, Span[]>();
    for (const session of sessions) {
      if (result.size >= limit) break;
      const spans = await this.read(session);
      if (spans.length) result.set(session.id, spans);
    }
    return result;
  }

  dispose(): void {
    this.cache.clear();
  }
}
