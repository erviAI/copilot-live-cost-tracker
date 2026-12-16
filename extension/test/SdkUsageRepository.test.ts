import { home, session, usageEvent, usageWithoutIdentity, createUsageIndex } from './fixtures/sdkSessions.js';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { SessionDiscovery } from '../src/data/SessionDiscovery.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import { SdkUsageRepository } from '../src/data/SdkUsageRepository.js';
import { sdkUsageSpans } from '../src/data/SdkSpanRepository.js';

async function readCliUsage(events: string[]) {
  fs.appendFileSync(session('cli', 'github/cli'), events.join('\n') + '\n');
  const discovery = new SessionDiscovery(home, false);
  const [found] = (await discovery.scan()).sessions;
  const usage = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
  return { usage, ...sdkUsageSpans(found, usage) };
}

function checkpoint(totalNanoAiu: number) {
  return JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu } });
}

describe('SdkUsageRepository', () => {
  it.each([
    ['input tokens', { inputTokens: 124 }],
    ['credits', { copilotUsage: { totalNanoAiu: 250000001 } }],
  ] as const)('rejects a repeated owned ID with conflicting %s', async (_, fields) => {
    const { usage, spans } = await readCliUsage([usageEvent('cli', 'one'), usageEvent('cli', 'one', fields)]);
    expect(usage.reasons).toContainEqual(expect.stringMatching(/conflict/i));
    expect(spans).toEqual([]);
  });

  it('counts a replay once and ignores a different owner reusing the ID', async () => {
    const call = usageEvent('cli', 'one');
    const { spans } = await readCliUsage([call, call, usageEvent('parent', 'one', { inputTokens: 999 })]);
    expect(spans).toMatchObject([{ inputTokens: 123 }]);
  });

  it('recognizes compaction only when one owned usage record matches its request and credits', async () => {
    const compact = (credits: number) => JSON.stringify({ type: 'session.compaction_complete', data: {
      serviceRequestId: 'request', compactionTokensUsed: { copilotUsage: { totalNanoAiu: credits } },
    } });
    const events = [compact(250000000), usageEvent('cli', 'one', { serviceRequestId: 'request' }), compact(250000000)];
    const { spans } = await readCliUsage(events);
    expect(spans).toHaveLength(1);
    const aggregator = new Aggregator(new CostCalculator(new PricingEngine()));
    expect(aggregator.aggregatePeriod(spans).compaction?.calls).toBe(1);
    const conflict = await readCliUsage([...events, compact(1)]);
    expect(conflict.spans).toEqual([]);
  });

  async function standaloneSummaries({ second = false, fork = false, indexedInput = 44061 } = {}) {
    const summaries = [{ id: 'summary', time: '2026-11-04T12:00:10Z' }];
    if (second) summaries.push({ id: 'second', time: '2026-11-04T12:00:20Z' });
    createUsageIndex({}, ...summaries.map(({ time }) => ({ time, model: 'summary-model', duration: 6088,
      input: indexedInput, output: 536, read: 42353, write: 1704, nanoAiu: 2772660000 })));
    const markers = summaries.map(({ id, time }) => JSON.stringify({
      type: 'session.compaction_complete', timestamp: time,
      data: { serviceRequestId: id, success: true, compactionTokensUsed: {
        requestCount: 1, model: 'summary-model', duration: 6088, inputTokens: 44061, outputTokens: 536,
        cacheReadTokens: 42353, cacheWriteTokens: 1704, copilotUsage: { totalNanoAiu: 2772660000 },
      } },
    }));
    const events = [usageEvent('cli', 'one'), markers[0], ...markers, checkpoint(second ? 5795320000 : 3022660000)];
    if (fork) events.unshift(JSON.stringify({ type: 'session.info', data: { infoType: 'fork' } }));
    return readCliUsage(events);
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

  it('does not bill an event log behind the index even when its checkpoint matches', async () => {
    createUsageIndex({}, { input: 200 });
    const { usage, spans } = await readCliUsage([usageEvent('cli', 'one'), checkpoint(250000000)]);
    expect(usage).toMatchObject({ source: 'events', partial: true, calls: [{ id: 'one' }] });
    expect(usage.reasons).toContain('Event and index call counts differ');
    expect(spans).toEqual([]);
  });

  it('keeps index-only usage diagnostic even when credits agree with the checkpoint', async () => {
    createUsageIndex({ nanoAiu: 5 });
    const { usage, spans } = await readCliUsage([checkpoint(5)]);
    expect(usage).toMatchObject({ source: 'index', partial: true, calls: [{ id: '1' }] });
    expect(usage.reasons).toContain('Indexed credits agree with checkpoint; call ownership unverified');
    expect(spans).toEqual([]);
  });

  it('never falls back to the index for unowned events or a mismatched log', async () => {
    createUsageIndex({ nanoAiu: 5 });
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, usageWithoutIdentity + '\n');
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    const repo = new SdkUsageRepository(discovery, home);
    const invalid = await repo.getSessionUsage(found);
    expect(invalid).toMatchObject({ source: 'events', partial: true, calls: [] });
    expect(invalid.reasons.join(' ')).toMatch(/unverified identity/);
    fs.writeFileSync(file, '{"type":"session.start","data":{"sessionId":"other"}}\n');
    expect(await repo.getSessionUsage(found)).toMatchObject({ source: 'unavailable', partial: true, calls: [] });
  });

  it('accepts a lagging index only with independent, non-forked checkpoint evidence after resume', async () => {
    createUsageIndex({});
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, [
      usageEvent('cli', 'one'), JSON.stringify({ type: 'session.shutdown', data: { totalNanoAiu: 250000000 } }),
      JSON.stringify({ type: 'session.resume' }), usageEvent('cli', 'two'), '',
    ].join('\n'));
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const [found] = (await discovery.scan()).sessions;
    const billable = async () => sdkUsageSpans(found, await reader.getSessionUsage(found)).spans;
    expect(await billable()).toEqual([]);
    fs.appendFileSync(file, checkpoint(500000000) + '\n');
    expect(await billable()).toHaveLength(2);
    fs.appendFileSync(file, JSON.stringify({ type: 'session.info', data: { infoType: 'fork' } }) + '\n');
    expect(await billable()).toEqual([]);
  });

  it('bills 10,000 complete calls but rejects the whole session at 10,001', async () => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, Array.from({ length: 10000 }, (_, i) => usageEvent('cli', String(i))).join('\n') + '\n');
    const discovery = new SessionDiscovery(home, false);
    const reader = new SdkUsageRepository(discovery, home);
    const [found] = (await discovery.scan()).sessions;
    expect(sdkUsageSpans(found, await reader.getSessionUsage(found)).spans).toHaveLength(10000);
    fs.appendFileSync(file, usageEvent('cli', 'overflow') + '\n');
    const result = await reader.getSessionUsage(found);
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
    expect(found).toMatchObject({
      partial: true, usageRecords: 1, lastEvent: 'session.usage_record', eventUsage: { calls: 1 }, eventCalls: [{ id: 'late' }],
    });
    const result = await new SdkUsageRepository(discovery, home).getSessionUsage(found);
    expect(result.source).toBe('events');
    expect(result.partial).toBe(false);
    expect(result.calls.map(call => call.id)).toEqual(['early', 'late']);
  });

  it.each([
    ['missing reasoning', { reasoningTokens: null }, /reasoning/],
    ['cache larger than input', { cacheReadTokens: 124 }, /inconsistent/],
  ] as const)('excludes the entire session if one call has %s', async (_, fields, reason) => {
    const result = await readCliUsage([usageEvent('cli', 'valid'), usageEvent('cli', 'invalid', fields)]);
    expect(result.spans).toEqual([]);
    expect(result.reason).toMatch(reason);
  });

  it('reports a checkpoint gap even when the compaction marker has no usable request ID', async () => {
    const { usage, spans } = await readCliUsage([
      usageEvent('cli', 'one'), checkpoint(250000001), JSON.stringify({ type: 'session.compaction_complete' }),
    ]);
    expect(usage.reasons).toContain('Session checkpoint exceeds captured usage');
    expect(usage.reasons).toContain('Compaction usage has not been reconciled');
    expect(spans).toEqual([]);
  });

  it('flags a nonzero checkpoint without any captured calls', async () => {
    const { usage } = await readCliUsage([checkpoint(1)]);
    expect(usage).toMatchObject({ source: 'events', partial: true, calls: [] });
    expect(usage.reasons).toContain('Session checkpoint exceeds captured usage');
  });
});
