import { home, database, session, usageEvent, createUsageIndex, createAppStore } from './fixtures/sdkSessions.js';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { SessionDiscovery } from '../src/data/SessionDiscovery.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import { SdkUsageRepository } from '../src/data/SdkUsageRepository.js';
import { SdkSpanRepository } from '../src/data/SdkSpanRepository.js';

describe('SdkSpanRepository', () => {
  it('rechecks corrected index credits even when the count, timestamp and log are unchanged', async () => {
    createUsageIndex({ nanoAiu: 250000001 });
    fs.appendFileSync(session('cli', 'github/cli'), usageEvent('cli', 'one') + '\n');
    const discovery = new SessionDiscovery(home, false);
    const repo = new SdkSpanRepository('CLI', discovery, new SdkUsageRepository(discovery, home), home);
    expect(await repo.getSpansSince(0)).toEqual([]);
    database('session-store.db', 'UPDATE assistant_usage_events SET total_nano_aiu = 250000000');
    expect(await repo.getSpansForSession('cli')).toMatchObject([{ reportedNanoAiu: 250000000 }]);
    database('session-store.db', 'UPDATE assistant_usage_events SET total_nano_aiu = 0');
    expect(await repo.getSpansSince(0)).toEqual([]);
    database('session-store.db', 'UPDATE assistant_usage_events SET total_nano_aiu = NULL');
    expect(await repo.getSpansSince(0)).toHaveLength(1);
  });

  it('retries a failed shared read without waiting for the session revision to change', async () => {
    fs.appendFileSync(session('cli', 'github/cli'), usageEvent('cli', 'one') + '\n');
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const repo = new SdkSpanRepository('CLI', discovery, reader, home);
    const read = vi.spyOn(reader, 'getSessionUsage').mockRejectedValueOnce(new Error('busy'));
    const failed = await Promise.allSettled([repo.getSpansForSession('cli'), repo.getSpansForSession('cli')]);
    expect(failed.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await repo.getSpansForSession('cli')).toHaveLength(1);
  });

  it('attributes completed tools once by request ID without collecting payloads or increasing spend', async () => {
    const file = session('cli', 'github/cli');
    const event = (type: string, data: object, seconds: number) => JSON.stringify({
      type, data, timestamp: `2026-11-04T12:00:0${seconds}Z`,
    });
    const request = { toolCallId: 'tool', name: 'lookup', arguments: 'private arguments' };
    const complete = event('tool.execution_complete', { toolCallId: 'tool', success: false, result: 'private result' }, 4);
    fs.appendFileSync(file, [
      event('assistant.turn_start', { interactionId: 'turn' }, 0),
      event('assistant.message', { apiCallId: 'api', toolRequests: [request, { ...request, toolCallId: 'pending' }] }, 0),
      usageEvent('cli', 'one', { apiCallId: 'api', model: 'claude-opus-4-5' }),
      usageEvent('cli', 'two', { apiCallId: 'another', model: 'claude-opus-4-5', inputTokens: 10000 }),
      event('tool.execution_start', { toolCallId: 'tool', toolName: 'lookup' }, 1),
      event('tool.execution_start', { toolCallId: 'pending', toolName: 'lookup' }, 1),
      complete, complete,
      event('tool.execution_start', { toolCallId: 'orphan', toolName: 'unknown' }, 1),
      event('tool.execution_complete', { toolCallId: 'orphan', success: true }, 2),
    ].join('\n') + '\n');
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const spans = await new SdkSpanRepository('CLI', discovery, reader, home).getSpansSince(0);
    expect(spans.flatMap(s => s.sdkTools ?? []).map(t => t.sdkToolId)).toEqual(['tool']);
    const aggregator = new Aggregator(new CostCalculator(new PricingEngine()));
    const detail = aggregator.aggregateSessionDetail('cli', spans);
    expect(JSON.stringify([spans, detail])).not.toContain('private');
    const firstCost = aggregator.aggregatePeriod([spans[0]]).totalCost;
    expect(firstCost).toBeGreaterThan(0);
    expect(detail.turns[0].spans[0].toolCalls).toMatchObject([{ toolName: 'lookup', status: 'error', durationMs: 3000, cost: firstCost }]);
    expect(detail.turns[0].toolCallCount).toBe(1);
    expect(detail.byTool).toMatchObject([{ calls: 1, errors: 1, totalCost: firstCost }]);
    expect(aggregator.buildSessions(spans, new Map())[0].byTool).toEqual(detail.byTool);
    expect(aggregator.buildDashboard(spans, new Map(), 'cli').currentSession.byTool).toEqual(detail.byTool);
    expect(detail.totalCost).toBe(aggregator.aggregatePeriod(spans.map(s => ({ ...s, sdkTools: undefined }))).totalCost);
  });

  it.each([
    ['end before start', 'lookup', 0],
    ['conflicting tool name', 'different', 2],
  ] as const)('omits a tool with %s but retains its model call', async (_, toolName, end) => {
    const file = session('cli', 'github/cli');
    const toolCallId = 'tool';
    fs.appendFileSync(file, [
      usageEvent('cli', 'one', { apiCallId: 'api' }),
      JSON.stringify({ type: 'assistant.message', data: { apiCallId: 'api', toolRequests: [{ toolCallId, name: 'lookup' }] } }),
      JSON.stringify({ type: 'tool.execution_start', timestamp: '2026-11-04T12:00:01Z', data: { toolCallId, toolName } }),
      JSON.stringify({ type: 'tool.execution_complete', timestamp: `2026-11-04T12:00:0${end}Z`, data: { toolCallId, success: true } }),
      '',
    ].join('\n'));
    const discovery = new SessionDiscovery(home);
    const repo = new SdkSpanRepository('CLI', discovery, new SdkUsageRepository(discovery, home), home);
    const spans = await repo.getSpansSince(0);
    expect(spans).toHaveLength(1);
    expect(spans.flatMap(s => s.sdkTools ?? [])).toEqual([]);
  });

  it('shares concurrent detail reads and keeps archive ownership intact without enumerating other sessions', async () => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, usageEvent('cli', 'first') + '\n' + JSON.stringify({ type: 'other', data: 'x'.repeat(150000) }) + '\n');
    session('other', 'github/cli');
    const discovery = new SessionDiscovery(home, false);
    await discovery.scan();
    const reader = new SdkUsageRepository(discovery, home);
    const repo = new SdkSpanRepository('CLI', discovery, reader, home);
    const reads = vi.spyOn(reader, 'getSessionUsage');
    const listing = vi.spyOn(fs.promises, 'readdir');
    try {
      const results = await Promise.all([repo.getSpansForSession('cli'), repo.getSpansForSession('cli')]);
      expect(results.map(calls => calls.length)).toEqual([1, 1]);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(listing).not.toHaveBeenCalled();
      expect(discovery.canRestore('other')).toBe(false);
      fs.appendFileSync(path.join(path.dirname(file), 'workspace.yaml'), 'last_client_name: vscode-agent-host\n');
      expect(await repo.getSpansForSession('cli')).toEqual([]);
    } finally {
      listing.mockRestore();
    }
  });

  it('adapts verified CLI calls, caches unchanged sessions, and refreshes after appends', async () => {
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, `${JSON.stringify({ type: 'assistant.turn_start', data: { interactionId: 'turn-1' } })}\n${usageEvent('cli', 'one')}\n`);
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const read = vi.spyOn(reader, 'getSessionUsage');
    const cli = new SdkSpanRepository('CLI', discovery, reader, home);
    const app = new SdkSpanRepository('App', discovery, reader, home);
    const spans = await cli.getSpansSince(0);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      chatSessionId: 'cli', source: 'cli', requestModel: 'test-model', inputTokens: 123,
      outputTokens: 5, cachedTokens: 100, cacheWriteTokens: 20, reasoningTokens: 0,
      reportedNanoAiu: 250000000, startTimeMs: Date.parse('2026-11-04T12:00:00Z') - 1234,
      traceId: JSON.stringify(['sdk', 'cli', 'turn-1']),
    });
    expect(await cli.getSpansForSession('cli')).toEqual(spans);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await app.getSpansSince(0)).toEqual([]);
    expect(await cli.getSpansSince(Date.parse('2026-11-05T00:00:00Z'))).toEqual([]);
    fs.appendFileSync(file, `${usageEvent('cli', 'two')}\n`);
    expect(await cli.getSpansForSession('cli')).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps App usage separate from CLI and Agent Host sessions', async () => {
    createAppStore({ id: 'app' }, { id: 'remote', location: 'remote' });
    fs.appendFileSync(session('cli', 'github/cli'), `${usageEvent('cli', 'cli-call')}\n`);
    fs.appendFileSync(session('app', 'github/autopilot'), `${usageEvent('app', 'app-call')}\n`);
    fs.appendFileSync(session('remote', 'github/autopilot'), `${usageEvent('remote', 'remote-call')}\n`);
    fs.appendFileSync(session('host', 'vscode-agent-host'), `${usageEvent('host', 'host-call')}\n`);
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const cli = new SdkSpanRepository('CLI', discovery, reader, home);
    const app = new SdkSpanRepository('App', discovery, reader, home);
    expect((await cli.getSpansSince(0)).map(span => [span.chatSessionId, span.source])).toEqual([['cli', 'cli']]);
    expect((await app.getSpansSince(0)).map(span => [span.chatSessionId, span.source])).toEqual([['app', 'app']]);
    expect(await app.getSpansForSession('host')).toEqual([]);
  });

  it('requires local App evidence again after a temporary metadata outage', async () => {
    createAppStore({ id: 'app' });
    fs.appendFileSync(session('app', 'github/autopilot'), usageEvent('app', 'one') + '\n');
    const discovery = new SessionDiscovery(home, false);
    const app = new SdkSpanRepository('App', discovery, new SdkUsageRepository(discovery, home), home);
    const file = path.join(home, 'data.db');
    expect(await app.getSpansForSession('app')).toHaveLength(1);
    fs.renameSync(file, file + '.offline');
    expect(await app.getSpansForSession('app')).toEqual([]);
    fs.renameSync(file + '.offline', file);
    expect(await app.getSpansForSession('app')).toHaveLength(1);
  });

  it('excludes sessions overlapping native traces even when cached', async () => {
    fs.appendFileSync(session('cli', 'github/cli'), `${usageEvent('cli', 'one')}\n`);
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    const read = vi.spyOn(reader, 'getSessionUsage');
    let overlaps = true;
    const repo = new SdkSpanRepository('CLI', discovery, reader, home, async () => overlaps);
    expect(await repo.getSpansSince(0)).toEqual([]);
    overlaps = false;
    expect(await repo.getSpansSince(0)).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(1);
    overlaps = true;
    expect(await repo.getSpansForSession('cli')).toEqual([]);
  });
});
