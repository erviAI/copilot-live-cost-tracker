import type { ISpanRepository, ITurnLabelProvider, IToolCallProvider, ICompactionSummaryProvider } from './interfaces.js';
import type { Span, ToolCallSpan } from '../domain/models.js';
import { logger } from '../logger.js';

type TraceSource = ISpanRepository & ITurnLabelProvider & IToolCallProvider & ICompactionSummaryProvider;
type SourceRepository = ISpanRepository & Partial<ITurnLabelProvider & IToolCallProvider & ICompactionSummaryProvider>;

/** A trace source plus a live toggle (re-read on every call, so settings apply without reload). */
export interface CompositeSource {
  name: string;
  repo: SourceRepository;
  enabled: () => boolean;
  /** Prompt labels for this source's turns; defaults to the trace repository's own. */
  labels?: ITurnLabelProvider;
}

/**
 * Presents several trace DBs (built-in Copilot Chat, Copilot harness) as one.
 * Sources write disjoint sessions, so results are simply concatenated.
 * A missing or failing source is skipped; an error only propagates when every
 * available source fails, so a broken optional DB never hides the others.
 */
export class CompositeSpanRepository implements TraceSource {
  constructor(private readonly sources: CompositeSource[]) {}

  private async available(): Promise<CompositeSource[]> {
    const enabled = this.sources.filter(s => s.enabled());
    const checks = await Promise.all(enabled.map(s => s.repo.isAvailable().catch(error => {
      logger.warn(`Availability check failed for ${s.name}:`, error);
      return false;
    })));
    return enabled.filter((_, i) => checks[i]);
  }

  private async collect<T>(op: string, read: (repo: SourceRepository, source: CompositeSource) => Promise<T>): Promise<T[]> {
    const sources = await this.available();
    const settled = await Promise.allSettled(sources.map(s => read(s.repo, s)));
    const results: T[] = [];
    let firstError: unknown = null;
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        results.push(r.value);
      } else {
        firstError ??= r.reason;
        logger.warn(`${op} failed for ${sources[i].name} traces (skipping):`, r.reason);
      }
    });
    if (results.length === 0 && firstError !== null) throw firstError;
    return results;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.available()).length > 0;
  }

  async getSpansSince(timestampMs: number): Promise<Span[]> {
    return (await this.collect('getSpansSince', r => r.getSpansSince(timestampMs))).flat();
  }

  async getSpansForSession(sessionId: string): Promise<Span[]> {
    const spans = (await this.collect('getSpansForSession', r => r.getSpansForSession(sessionId))).flat();
    return spans.sort((a, b) => a.startTimeMs - b.startTimeMs);
  }

  async getRecentSessionSpans(limit: number): Promise<Map<string, Span[]>> {
    const maps = await this.collect('getRecentSessionSpans', r => r.getRecentSessionSpans(limit));
    const lastActivity = (spans: Span[]) => Math.max(0, ...spans.map(s => s.startTimeMs));
    const merged = maps.flatMap(m => [...m.entries()])
      .sort((a, b) => lastActivity(b[1]) - lastActivity(a[1]))
      .slice(0, limit);
    return new Map(merged);
  }

  async getTurnLabels(sessionId: string): Promise<Map<string, string>> {
    const maps = await this.collect('getTurnLabels', (repo, source) => {
      return source.labels?.getTurnLabels(sessionId) ?? repo.getTurnLabels?.(sessionId) ?? Promise.resolve(new Map<string, string>());
    });
    return new Map(maps.flatMap(m => [...m.entries()]));
  }

  async getToolSpansForSession(sessionId: string): Promise<Span[]> {
    const spans = (await this.collect('getToolSpansForSession', r =>
      r.getToolSpansForSession?.(sessionId) ?? Promise.resolve([]))).flat();
    return spans.sort((a, b) => a.startTimeMs - b.startTimeMs);
  }

  async getToolCallsSince(timestampMs: number): Promise<ToolCallSpan[]> {
    return (await this.collect('getToolCallsSince', r =>
      r.getToolCallsSince?.(timestampMs) ?? Promise.resolve([]))).flat();
  }

  async getCompactionSummary(spanId: string): Promise<string | null> {
    const summaries = await this.collect('getCompactionSummary', r =>
      r.getCompactionSummary?.(spanId) ?? Promise.resolve(null));
    return summaries.find(s => s !== null) ?? null;
  }

  dispose(): void {
    for (const s of this.sources) s.repo.dispose();
  }
}
