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
