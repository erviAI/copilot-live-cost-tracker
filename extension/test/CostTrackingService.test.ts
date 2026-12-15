import { describe, expect, it, vi } from 'vitest';
import { CostTrackingService } from '../src/services/CostTrackingService.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import type { ISessionTitleResolver, ISpanRepository } from '../src/data/interfaces.js';
import type { Span } from '../src/domain/models.js';

const span: Span = {
  spanId: 's1', traceId: 't1', parentSpanId: null, operationName: 'chat', agentName: null,
  requestModel: null, responseModel: 'claude-opus-4-5', inputTokens: 100, outputTokens: 10,
  cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, startTimeMs: 1, endTimeMs: 2,
  ttftMs: null, chatSessionId: 'session', conversationId: 'session', turnIndex: 0,
  statusCode: 0, statusMessage: null, toolName: null, maxPromptTokens: null,
};

describe('CostTrackingService.getSessionTurns', () => {
  it('shares one detail load between overlapping requests for a session', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const getSpansForSession = vi.fn(async () => { await gate; return [span]; });
    const spanRepo = { getSpansForSession } as unknown as ISpanRepository;
    const service = new CostTrackingService(
      spanRepo, {} as ISessionTitleResolver, new Aggregator(new CostCalculator(new PricingEngine())), () => 10);

    const first = service.getSessionTurns('session', true);
    const second = service.getSessionTurns('session', true);
    release();

    expect((await first).length).toBe(1);
    expect((await second).length).toBe(1);
    expect(getSpansForSession).toHaveBeenCalledTimes(1);

    await service.getSessionTurns('session', true);
    expect(getSpansForSession).toHaveBeenCalledTimes(2);
    service.dispose();
  });
});

describe('CostTrackingService helper sessions', () => {
  const now = Date.now();
  const harness = (id: string, nano: number, model: string): Span => ({
    ...span, spanId: id, traceId: id, chatSessionId: id, conversationId: id, responseModel: model,
    startTimeMs: now - 1000, endTimeMs: now - 500, source: 'harness', reportedNanoAiu: nano,
  });
  const spans = [harness('real', 5_000_000, 'claude-opus-4-5'), harness('helper', 0, 'gpt-4o-mini')];

  async function poll(show: boolean) {
    const spanRepo = { isAvailable: async () => true, getSpansSince: async () => spans } as unknown as ISpanRepository;
    const titles = { invalidateCache: () => {}, getAllTitles: async () => new Map(), getAllWorkspaces: async () => new Map() };
    const service = new CostTrackingService(
      spanRepo, titles as unknown as ISessionTitleResolver, new Aggregator(new CostCalculator(new PricingEngine())), () => 10);
    service.setHelperSessionFilter({ hasSessionLog: async id => id === 'real' }, () => show);
    await service.refresh();
    const data = service.getLastData()!;
    service.dispose();
    return data;
  }

  it('leaves free harness sessions without a chat log out of session lists, not totals', async () => {
    const data = await poll(false);
    expect(data.recentSessions.map(s => s.sessionId)).toEqual(['real']);
    expect(data.currentSession.sessionId).toBe('real');
    expect(data.today.byModel.map(m => m.model)).toContain('gpt-4o-mini');
  });

  it('lists them when the setting asks to', async () => {
    const data = await poll(true);
    expect(data.recentSessions.map(s => s.sessionId).sort()).toEqual(['helper', 'real']);
  });
});
