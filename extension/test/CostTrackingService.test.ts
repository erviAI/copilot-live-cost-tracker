import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { localDateString } from '../src/domain/dailyAggregation.js';
import { CostTrackingService } from '../src/services/CostTrackingService.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import type { ISessionTitleResolver, ISpanRepository } from '../src/data/interfaces.js';
import type { Span } from '../src/domain/models.js';
import { CompositeSpanRepository, type CompositeSource } from '../src/data/CompositeSpanRepository.js';
import { periodCostToDailyAggregate } from '../src/domain/rangeSummary.js';
import type { CostHistoryService } from '../src/services/CostHistoryService.js';
import { BudgetAlertService } from '../src/services/BudgetAlertService.js';
import { SessionTimelineBuilder } from '../src/domain/SessionTimelineBuilder.js';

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

describe('CostTrackingService SDK sources', () => {
    const calculator = new CostCalculator(new PricingEngine());
    const aggregator = new Aggregator(calculator);
    const titles: ISessionTitleResolver = {
      getTitle: async () => null, getAllTitles: async () => new Map(),
      getAllWorkspaces: async () => new Map(), invalidateCache: () => undefined,
      isAvailable: async () => true, dispose: () => undefined,
    };
    const now = new Date(2026, 10, 4, 12);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
    });
    afterEach(() => { vi.useRealTimers(); });
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const makeSpan = (id: string, source: Span['source'], time: number, input: number): Span => ({
      ...span, spanId: id, traceId: id, chatSessionId: id, conversationId: id,
      startTimeMs: time, endTimeMs: time + 1, inputTokens: input, source,
      reportedNanoAiu: 100000000,
    });
    const todayCli = makeSpan('cli', 'cli', now.getTime() - 1000, 100);
    const todayApp = makeSpan('app', 'app', now.getTime() - 2000, 200);
    const oldCli = makeSpan('old-cli', 'cli', yesterday.getTime(), 300);
    const oldChat = makeSpan('old-chat', undefined, yesterday.getTime(), 400);
    const todayChat = makeSpan('chat', undefined, now.getTime() - 3000, 500);

    function source(name: string, spans: Span[], enabled: () => boolean): CompositeSource {
      return {
        name, enabled,
        repo: {
          isAvailable: async () => true,
          getSpansSince: async since => spans.filter(s => s.startTimeMs >= since),
          getSpansForSession: async id => spans.filter(s => s.chatSessionId === id),
          getRecentSessionSpans: async () => new Map(),
          dispose: () => undefined,
        },
      };
    }

    function tracker(cliCalls = [todayCli, oldCli]) {
      const enabled = { cli: true, app: true };
      const cli = source('CLI', cliCalls, () => enabled.cli);
      const app = source('App', [todayApp], () => enabled.app);
      const sdk = new CompositeSpanRepository([cli, app]);
      const repo = new CompositeSpanRepository([source('Chat', [todayChat], () => true), cli, app]);
      const service = new CostTrackingService(repo, titles, aggregator, () => 10);
      onTestFinished(() => service.dispose());
      service.setSdkSpanRepository(sdk);
      const historic = periodCostToDailyAggregate(aggregator.aggregatePeriod([oldChat]), localDateString(yesterday.getTime()));
      const persist = vi.fn<CostHistoryService['persist']>(async () => undefined);
      const persistSdk = vi.fn<CostHistoryService['persistSdk']>(async () => undefined);
      const history = { getHistory: async () => [historic], persist, persistSdk, archivedSdk: async () => [], getSessionSnapshot: async () => null };
      service.setHistoryService(history, 1);
      return { service, enabled, persist, persistSdk };
    }

    it('combines native and SDK activity and selects the most recent eligible session', async () => {
      const { service } = tracker();
      await service.refresh();
      expect(service.getLastData()?.today.inputTokens).toBe(800);
      expect(service.getLastData()?.today.reported?.cost).toBeCloseTo(0.003);
      expect(service.getLastData()?.today.reported?.partial).toBe(false);
      expect(service.getLastData()?.currentSession.sessionId).toBe('cli');
      expect(service.getLastData()?.recentSessions.map(s => s.source)).toEqual(['cli', 'app', undefined, 'cli']);
      expect(await service.getSessionDetail('cli')).toMatchObject({
        usageOnly: true, turns: [{ displayLabel: 'Model usage', promptText: null }], totalLlmCalls: 1,
      });
    });

    it('persists a multi-day session by local call start day and keeps SDK usage out of legacy history', async () => {
      const midnight = new Date(2026, 10, 4).getTime();
      const before = { ...todayCli, spanId: 'before', startTimeMs: midnight - 1, endTimeMs: midnight + 1 };
      const after = { ...todayCli, spanId: 'after', startTimeMs: midnight + 2, endTimeMs: midnight + 3, inputTokens: 300 };
      const { service, persist, persistSdk } = tracker([before, after]);
      await service.refresh();
      await vi.waitFor(() => expect(persistSdk).toHaveBeenCalledTimes(1));
      const snapshots = persistSdk.mock.calls.flatMap(([rows]) => rows);
      expect(snapshots).toHaveLength(3);
      expect(snapshots).toEqual(expect.arrayContaining([
        expect.objectContaining({ sessionId: 'cli', source: 'cli', startedAt: midnight - 1, inputTokens: 100 }),
        expect.objectContaining({ sessionId: 'cli', source: 'cli', startedAt: midnight + 2, inputTokens: 300 }),
        expect.objectContaining({ sessionId: 'app', source: 'app', inputTokens: 200 }),
      ]));
      const legacy = persist.mock.calls.flatMap(([days]) => [...days.values()].flatMap(day => day.sessions ?? []));
      expect(legacy.map(s => s.sessionId)).toEqual(['chat']);
    });

    it.each([
      [true, true, 1500], [true, false, 1300], [false, true, 1100], [false, false, 900],
    ] as const)('merges history once with CLI=%s and App=%s', async (cli, app, expected) => {
      const { service, enabled } = tracker();
      enabled.cli = cli;
      enabled.app = app;
      await service.refresh();
      expect((await service.getRangeSummary('7d')).inputTokens).toBe(expected);
    });

    it('debounces budget warnings and recalculates spend when SDK sources are disabled', async () => {
      const { service, enabled } = tracker();
      await service.refresh();
      const warnings: string[] = [];
      const baseline = aggregator.aggregatePeriod([todayChat]).totalCost;
      const total = service.getLastData()!.today.totalCost;
      const budget = new BudgetAlertService(() => ({
        session: { warning: 100, limit: 200 }, weekly: { warning: 100, limit: 200 },
        daily: { warning: (baseline + total) / 2, limit: 100 },
      }), { warn: message => warnings.push(message), error: () => undefined });
      onTestFinished(() => budget.dispose());
      expect(budget.evaluate(service.getLastData()!).dailyLevel).toBe('warning');
      budget.evaluate(service.getLastData()!);
      expect(warnings).toHaveLength(1);
      enabled.cli = false;
      service.onConfigurationChanged();
      await vi.waitFor(() => expect(service.getLastData()?.today.inputTokens).toBe(700));
      enabled.app = false;
      service.onConfigurationChanged();
      await vi.waitFor(() => expect(service.getLastData()?.today.inputTokens).toBe(500));
      expect(budget.evaluate(service.getLastData()!).dailyLevel).toBe('ok');
    });

    it('links verified interactions to the token story and rejects a mismatched story', async () => {
      const call = { ...todayCli, sdkInteractionId: 'interaction', turnIndex: null };
      const repo = new CompositeSpanRepository([source('CLI', [call], () => true)]);
      const service = new CostTrackingService(repo, titles, aggregator, () => 10);
      service.setSdkSpanRepository(repo, { getTurnTexts: async () => new Map([
        ['interaction', { userMessage: 'Matched', assistantResponse: 'Answer' }],
        ['other', { userMessage: 'Unrelated', assistantResponse: null }],
      ]) });
      const builder = new SessionTimelineBuilder('cli');
      builder.push({ type: 'assistant.turn_start', data: { interactionId: 'interaction' } });
      builder.push({ type: 'session.usage_record', timestamp: now.toISOString(), data: { usage: {
        interactionType: 'conversation-agent', accounting: { usageId: 'usage', sourceSessionId: 'cli' },
        inputTokens: 100, outputTokens: 10, duration: 1, copilotUsage: { totalNanoAiu: 100000000 },
      } } });
      const story = builder.snapshot();
      const provider = { getSessionTimeline: async () => story };
      await service.refresh();
      const detail = await service.getSessionDetail('cli');
      expect(detail?.turns).toMatchObject([{ promptText: 'Matched', responseText: 'Answer', toolCallCount: undefined }]);
      expect((await service.getSessionTimeline('cli', provider))?.calls[0].turnId).toBe(detail?.turns[0].traceId);
      story.summary.usd += 1;
      expect(await service.getSessionTimeline('cli', provider)).toBeNull();
      service.dispose();
    });

    it('supports SDK-only operation and fences a poll when a source is disabled', async () => {
      let enabled = true;
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const sdkSource = source('CLI', [todayCli], () => enabled);
      const original = sdkSource.repo.getSpansSince;
      let first = true;
      sdkSource.repo.getSpansSince = async since => {
        const snapshot = await original(since);
        if (first) { first = false; entered(); await gate; }
        return snapshot;
      };
      const repo = new CompositeSpanRepository([sdkSource]);
      const service = new CostTrackingService(repo, titles, aggregator, () => 10);
      const updates: number[] = [];
      service.onDidUpdate(data => updates.push(data.today.inputTokens));
      const pending = service.refresh();
      await started;
      enabled = false;
      service.onConfigurationChanged();
      release();
      await pending;
      await vi.waitFor(() => expect(service.getLastData()?.today.inputTokens).toBe(0));
      expect(updates).not.toContain(100);
      enabled = true;
      service.onConfigurationChanged();
      await vi.waitFor(() => expect(service.getLastData()?.today.inputTokens).toBe(100));
      expect(service.getLastData()?.dataSourceStatus?.source).toBe('sdk');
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
