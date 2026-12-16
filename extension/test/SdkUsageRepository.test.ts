import { home, session, usageEvent, usage, createUsageIndex } from './fixtures/sdkSessions.js';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { SessionDiscovery } from '../src/data/SessionDiscovery.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import { SdkUsageRepository } from '../src/data/SdkUsageRepository.js';
import { SdkSpanRepository, sdkUsageSpans } from '../src/data/SdkSpanRepository.js';

describe('SdkUsageRepository', () => {
  it.each([
    ['input tokens', { inputTokens: 124 }],
    ['credits', { copilotUsage: { totalNanoAiu: 250000001 } }],
  ] as const)('rejects a repeated owned ID with conflicting %s', async (_, fields) => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, [usageEvent('cli', 'one'), usageEvent('cli', 'one', fields), ''].join('\n'));
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result.reasons.join(' ')).toMatch(/conflict/i);
    expect(sdkUsageSpans(found, result).spans).toEqual([]);
  });

  it('counts a replay once and ignores a different owner reusing the ID', async () => {
    const file = session('cli', 'github/cli');
    const call = usageEvent('cli', 'one');
    fs.appendFileSync(file, [call, call, usageEvent('parent', 'one', { inputTokens: 999 }), ''].join('\n'));
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(sdkUsageSpans(found, result).spans).toMatchObject([{ inputTokens: 123 }]);
  });

  it('recognizes compaction only when one owned usage record matches its request and credits', async () => {
    const file = session('cli', 'github/cli');
    const compact = (credits: number) => JSON.stringify({ type: 'session.compaction_complete', data: {
      serviceRequestId: 'request', compactionTokensUsed: { copilotUsage: { totalNanoAiu: credits } },
    } });
    fs.appendFileSync(file, [compact(250000000), usageEvent('cli', 'one', { serviceRequestId: 'request' }),
      compact(250000000), ''].join('\n'));
    const discovery = new SessionDiscovery(home);
    const repo = new SdkSpanRepository('CLI', discovery, new SdkUsageRepository(discovery, home), home);
    const calls = await repo.getSpansSince(0);
    expect(calls).toHaveLength(1);
    const aggregator = new Aggregator(new CostCalculator(new PricingEngine()));
    expect(aggregator.aggregatePeriod(calls).compaction?.calls).toBe(1);
    fs.appendFileSync(file, compact(1) + '\n');
    expect(await repo.getSpansSince(0)).toEqual([]);
  });

  async function standaloneSummaries({ second = false, fork = false, indexedInput = 44061 } = {}) {
    const summaries = [{ id: 'summary', time: '2026-11-04T12:00:10Z' }];
    if (second) summaries.push({ id: 'second', time: '2026-11-04T12:00:20Z' });
    createUsageIndex({}, ...summaries.map(({ time }) => ({ time, model: 'summary-model', duration: 6088,
      input: indexedInput, output: 536, read: 42353, write: 1704, nanoAiu: 2772660000 })));
    const file = session('cli', 'github/cli');
    const markers = summaries.map(({ id, time }) => JSON.stringify({
      type: 'session.compaction_complete', timestamp: time,
      data: { serviceRequestId: id, success: true, compactionTokensUsed: {
        requestCount: 1, model: 'summary-model', duration: 6088, inputTokens: 44061, outputTokens: 536,
        cacheReadTokens: 42353, cacheWriteTokens: 1704, copilotUsage: { totalNanoAiu: 2772660000 },
      } },
    }));
    if (fork) fs.appendFileSync(file, JSON.stringify({ type: 'session.info', data: { infoType: 'fork' } }) + '\n');
    fs.appendFileSync(file, [usageEvent('cli', 'one'), markers[0], ...markers,
      JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu: second ? 5795320000 : 3022660000 } }), ''].join('\n'));
    const discovery = new SessionDiscovery(home, false);
    const reader = new SdkUsageRepository(discovery, home);
    const found = (await discovery.scan()).sessions[0];
    return sdkUsageSpans(found, await reader.getSessionUsage(found));
  }

  it('counts a standalone summary once even if its completion marker repeats', async () => {
    const { spans } = await standaloneSummaries();
    expect(spans).toHaveLength(2);
    expect(spans[1]).toMatchObject({ reasoningTokens: null, inputTokens: 44061, reportedNanoAiu: 2772660000 });
    const dashboard = new Aggregator(new CostCalculator(new PricingEngine())).buildDashboard(spans, new Map(), 'cli');
    expect(dashboard.recentSessions[0].reported?.cost).toBeCloseTo(0.0302266, 10);
    expect(dashboard.currentSession.compaction?.calls).toBe(1);
  });

  it('reconciles multiple summary requests together against the final checkpoint', async () => {
    const { spans } = await standaloneSummaries({ second: true });
    expect(spans.map(s => s.sdkRequestId)).toEqual([undefined, 'summary', 'second']);
    expect(spans.reduce((sum, s) => sum + (s.reportedNanoAiu ?? 0), 0)).toBe(5795320000);
  });

  it.each([
    ['conflicting indexed input', { indexedInput: 44060 }],
    ['forked history', { fork: true }],
  ] as const)('excludes standalone summaries with %s', async (_, options) => {
    const result = await standaloneSummaries(options);
    expect(result.spans).toEqual([]);
    expect(result.reason).toMatch(/compaction/i);
  });

  it('chooses event records before the index and keeps inherited and duplicate calls out', async () => {
    createUsageIndex({}, { input: 200 });
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, [usageEvent('cli', 'one'), usageEvent('cli', 'one'), usageEvent('parent', 'old')].join('\n') + '\n');
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const index = vi.spyOn(discovery, 'getIndexedCalls');
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result.source).toBe('events');
    expect(result.calls.map(call => call.id)).toEqual(['one']);
    expect(result.partial).toBe(true);
    expect(result.reasons).toContain('Event and index call counts differ');
    expect(index).not.toHaveBeenCalled();
  });

  it('reports an index fallback as partial and never falls back from an invalid event log', async () => {
    createUsageIndex({ nanoAiu: 5 });
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, JSON.stringify({ type: 'session.shutdown', data: { totalNanoAiu: 5 } }) + '\n');
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const repo = new SdkUsageRepository(discovery, home);
    const fallback = await repo.getSessionUsage(found);
    expect(fallback).toMatchObject({ source: 'index', partial: true, calls: [{ id: '1' }] });
    expect(fallback.reasons).toContain('Indexed credits agree with checkpoint; call ownership unverified');
    expect(sdkUsageSpans(found, fallback).spans).toEqual([]);
    fs.appendFileSync(file, usage + '\n');
    const invalid = await repo.getSessionUsage(found);
    expect(invalid).toMatchObject({ source: 'events', partial: true, calls: [] });
    expect(invalid.reasons.join(' ')).toMatch(/unverified identity/);
    fs.writeFileSync(file, '{"type":"session.start","data":{"sessionId":"other"}}\n');
    expect(await repo.getSessionUsage(found)).toMatchObject({ source: 'unavailable', partial: true, calls: [] });
  });

  it('accepts a lagging index only with independent, non-forked checkpoint evidence after resume', async () => {
    const file = session('cli', 'github/cli');
    const checkpoint = (type: string, totalNanoAiu: number) => JSON.stringify({ type, data: { totalNanoAiu } });
    fs.appendFileSync(file, [
      usageEvent('cli', 'one'), checkpoint('session.shutdown', 250000000),
      JSON.stringify({ type: 'session.resume' }), usageEvent('cli', 'two'), '',
    ].join('\n'));
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const found = { ...(await discovery.scan()).sessions[0], indexedRows: 1 };
    expect((await reader.getSessionUsage(found)).partial).toBe(true);
    fs.appendFileSync(file, checkpoint('session.usage_checkpoint', 500000000) + '\n');
    const calls = await reader.getSessionUsage(found);
    expect(calls.partial).toBe(false);
    expect(calls.calls.map(call => call.id)).toEqual(['one', 'two']);
    expect((await reader.getSessionUsage({ ...found, indexedRows: 3 })).partial).toBe(true);
    fs.appendFileSync(file, JSON.stringify({ type: 'session.info', data: { infoType: 'fork' } }) + '\n');
    expect((await reader.getSessionUsage(found)).partial).toBe(true);
  });

  it('does not bill the first 10,000 calls of a longer session as if it were complete', async () => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, Array.from({ length: 10001 }, (_, i) => usageEvent('cli', String(i))).join('\n') + '\n');
    const discovery = new SessionDiscovery(home, false);
    const found = (await discovery.scan()).sessions[0];
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result.calls).toHaveLength(10000);
    expect(result.reasons.join(' ')).toMatch(/call limit/i);
    expect(sdkUsageSpans(found, result).spans).toEqual([]);
  });

  it('reads the whole bounded log rather than selecting only the diagnostic tail', async () => {
    const file = session('cli', 'github/cli');
    const message = JSON.stringify({ type: 'assistant.message', data: { content: 'x'.repeat(1024 * 1024) } });
    fs.appendFileSync(file, `${usageEvent('cli', 'early')}\n${`${message}\n`.repeat(5)}${usageEvent('cli', 'late')}\n`);
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    expect(found.partial).toBe(true);
    expect(found.eventUsage?.calls).toBe(1);
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result.source).toBe('events');
    expect(result.partial).toBe(false);
    expect(result.calls.map(call => call.id)).toEqual(['early', 'late']);
  });

  it.each([
    ['missing reasoning', { reasoningTokens: null }, /reasoning/],
    ['cache larger than input', { cacheReadTokens: 124 }, /inconsistent/],
  ] as const)('excludes invalid call data: %s', async (_, fields, reason) => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, usageEvent('cli', 'one', fields) + '\n');
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(sdkUsageSpans(found, result)).toEqual({ spans: [], reason: expect.stringMatching(reason) });
  });

  it('reports a checkpoint gap even when the compaction marker has no usable request ID', async () => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, [
      usageEvent('cli', 'one'),
      JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu: 250000001 } }),
      JSON.stringify({ type: 'session.compaction_complete' }),
      '',
    ].join('\n'));
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result.reasons).toContain('Session checkpoint exceeds captured usage');
    expect(result.reasons).toContain('Compaction usage has not been reconciled');
    expect(sdkUsageSpans(found, result).spans).toEqual([]);
  });

  it('flags a nonzero checkpoint without any captured calls', async () => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu: 1 } }) + '\n');
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result).toMatchObject({ source: 'events', partial: true, calls: [] });
    expect(result.reasons).toContain('Session checkpoint exceeds captured usage');
  });
});
