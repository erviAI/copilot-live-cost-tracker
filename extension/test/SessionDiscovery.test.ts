import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionDiscovery } from '../src/data/SessionDiscovery.js';
import { AgentTracesRepository } from '../src/data/AgentTracesRepository.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import { SdkUsageRepository } from '../src/data/SdkUsageRepository.js';
import { SdkSpanRepository, sdkUsageSpans } from '../src/data/SdkSpanRepository.js';

vi.mock('../src/data/sqlite.js', () => ({
  openDatabase: async (file: string) => {
    const db = new BetterSqlite3(file, { readonly: true });
    return {
      all: async (sql: string, params: unknown[]) => db.prepare(sql).all(...params),
      get: async (sql: string, params: unknown[]) => db.prepare(sql).get(...params),
      close: () => db.close(),
    };
  },
}));

let home: string;

function database(file: string, sql: string): void {
  const db = new BetterSqlite3(path.join(home, file));
  db.exec(sql);
  db.close();
}

function session(id: string, client: string, extra = ''): string {
  const dir = path.join(home, 'session-state', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\nclient_name: ${client}\n${extra}`);
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, [
    { type: 'session.permissions_changed' },
    { type: 'session.start', data: { sessionId: id } },
    { type: 'user.message', data: { content: 'private text' } },
  ].map(event => JSON.stringify(event)).join('\n') + '\n');
  return file;
}

const usage = JSON.stringify({
  type: 'session.usage_record', timestamp: '2026-11-04T12:00:00Z',
  data: { usage: { inputTokens: 123, outputTokens: 5 } },
});

function usageEvent(sessionId: string, usageId: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'session.usage_record', timestamp: '2026-11-04T12:00:00Z',
    data: { usage: {
      accounting: { sourceSessionId: sessionId, usageId }, model: 'test-model', duration: 1234,
      inputTokens: 123, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 20, reasoningTokens: 0,
      copilotUsage: { totalNanoAiu: 250000000 }, ...fields,
    } },
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-discovery-'));
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('SessionDiscovery', () => {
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
    expect(JSON.stringify(spans)).not.toContain('private');
    const aggregator = new Aggregator(new CostCalculator(new PricingEngine()));
    const detail = aggregator.aggregateSessionDetail('cli', spans);
    const firstCost = aggregator.aggregatePeriod([spans[0]]).totalCost;
    expect(firstCost).toBeGreaterThan(0);
    expect(detail.turns[0].spans[0].toolCalls).toMatchObject([{ toolName: 'lookup', status: 'error', durationMs: 3000, cost: firstCost }]);
    expect(detail.turns[0].toolCallCount).toBe(1);
    expect(detail.byTool).toMatchObject([{ calls: 1, errors: 1, totalCost: firstCost }]);
    expect(aggregator.buildSessions(spans, new Map())[0].byTool).toEqual(detail.byTool);
    expect(aggregator.buildDashboard(spans, new Map(), 'cli').currentSession.byTool).toEqual(detail.byTool);
    expect(detail.totalCost).toBe(aggregator.aggregatePeriod(spans.map(s => ({ ...s, sdkTools: undefined }))).totalCost);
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

  it('counts a standalone CLI summary once when its indexed call and the session total agree', async () => {
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, created_at TEXT, model TEXT,
        duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, total_nano_aiu INTEGER, agent_id TEXT);
      INSERT INTO assistant_usage_events VALUES
        (1, 'cli', '2026-11-04T12:00:00Z', 'test-model', 1234, 123, 5, 100, 20, 250000000, NULL),
        (2, 'cli', '2026-11-04T12:00:10Z', 'summary-model', 6088, 44061, 536, 42353, 1704, 2772660000, NULL);
    `);
    const file = session('cli', 'github/cli');
    const summary = JSON.stringify({
      type: 'session.compaction_complete', timestamp: '2026-11-04T12:00:10Z',
      data: { serviceRequestId: 'summary', success: true, compactionTokensUsed: {
        requestCount: 1, model: 'summary-model', duration: 6088, inputTokens: 44061, outputTokens: 536,
        cacheReadTokens: 42353, cacheWriteTokens: 1704, copilotUsage: { totalNanoAiu: 2772660000 },
      } },
    });
    fs.appendFileSync(file, [usageEvent('cli', 'one'), summary, summary,
      JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu: 3022660000 } }), ''].join('\n'));
    const discovery = new SessionDiscovery(home, false);
    const reader = new SdkUsageRepository(discovery, home);
    const found = (await discovery.scan()).sessions[0];
    const result = await reader.getSessionUsage(found);
    expect(result.reasons).toEqual([]);
    const { spans } = sdkUsageSpans(found, result);
    expect(spans).toHaveLength(2);
    expect(spans[1]).toMatchObject({ reasoningTokens: null, inputTokens: 44061, reportedNanoAiu: 2772660000 });
    const dashboard = new Aggregator(new CostCalculator(new PricingEngine())).buildDashboard(spans, new Map(), 'cli');
    expect(dashboard.recentSessions[0].reported?.cost).toBeCloseTo(0.0302266, 10);
    expect(dashboard.currentSession.compaction?.calls).toBe(1);
    database('session-store.db', 'UPDATE assistant_usage_events SET input_tokens = 44060 WHERE id = 2;');
    expect((await reader.getSessionUsage(found)).partial).toBe(true);
    database('session-store.db', 'UPDATE assistant_usage_events SET input_tokens = 44061 WHERE id = 2;');
    database('session-store.db', `INSERT INTO assistant_usage_events VALUES
      (3, 'cli', '2026-11-04T12:00:20Z', 'summary-model', 6088, 44061, 536, 42353, 1704, 2772660000, NULL);`);
    fs.appendFileSync(file, summary.replace('12:00:10', '12:00:20').replace('"summary"', '"second"') + '\n');
    const updated = (await discovery.scan()).sessions[0];
    expect(await reader.getSessionUsage(updated)).toMatchObject({ partial: false, calls: [
      { id: 'one' }, { id: 'compaction:summary' }, { id: 'compaction:second' },
    ] });
    fs.appendFileSync(file, JSON.stringify({ type: 'session.info', data: { infoType: 'fork' } }) + '\n');
    expect((await reader.getSessionUsage(updated)).partial).toBe(true);
  });

  it('reserves Agent Host conversation IDs in the database beside User, not inside it', async () => {
    const hostDir = path.join('agent-host', 'otel');
    fs.mkdirSync(path.join(home, hostDir), { recursive: true });
    database(path.join(hostDir, 'agent-host-traces.db'), `
      CREATE TABLE spans(operation_name TEXT, chat_session_id TEXT, conversation_id TEXT);
      INSERT INTO spans VALUES ('chat', NULL, 'shared'), ('execute_tool', NULL, 'tools');
    `);
    const host = AgentTracesRepository.forAgentHost(path.join(home, 'User'));
    try {
      expect(await host.hasChatSession('shared')).toBe(true);
      expect(await host.hasChatSession('tools')).toBe(false);
    } finally {
      host.dispose();
    }
  });

  it('separates usage evidence, keeps CLI imports under CLI and excludes Host, remote and ambiguous sessions', async () => {
    database('data.db', `
      PRAGMA user_version = 216;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, session_type TEXT, execution_location TEXT, updated_at TEXT, total_nano_aiu INTEGER);
      INSERT INTO sessions VALUES ('app', 'general_chat', 'local', '2026-11-04T12:00:00Z', 200),
        ('cli', 'cli_session', 'local', NULL, 0), ('remote', 'project', 'remote', NULL, 900),
        ('older', 'project', 'local', '2026-10-01T12:00:00Z', 300);
    `);
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(session_id TEXT, created_at TEXT);
      INSERT INTO assistant_usage_events VALUES ('cli', '2026-11-05T12:00:00Z'), ('host', '2026-11-06T12:00:00Z');
    `);
    fs.appendFileSync(session('cli', 'github/cli'), usage + '\n');
    fs.appendFileSync(session('app', 'github/autopilot'), usage + '\n');
    session('remote', 'github/autopilot');
    session('host', 'vscode-agent-host');
    session('sdk', 'sdk');
    session('conflict', 'github/cli', 'last_client_name: vscode-agent-host\n');
    session('unverified', 'github/autopilot');
    fs.writeFileSync(session('wrong', 'github/cli'), '{"type":"session.start","data":{"sessionId":"other"}}\n');

    const result = await new SessionDiscovery(home).scan();
    expect(result.sessions).toMatchObject([
      { id: 'cli', source: 'CLI', usageRecords: 1, indexedRows: 1, latest: Date.parse('2026-11-05T12:00:00Z') },
      { id: 'app', source: 'App', usageRecords: 1, indexedRows: 0 },
      { id: 'older', source: 'App', usageRecords: null, indexedRows: 0, hasLifetimeUsage: true },
    ]);
    expect(JSON.stringify(result)).not.toContain('private text');
  });

  it('picks up a new CLI log and completed lines on refresh even without the optional databases', async () => {
    const discovery = new SessionDiscovery(home);
    expect((await discovery.scan()).sessions).toEqual([]);
    const file = session('live', 'github/cli');
    fs.appendFileSync(file, usage.slice(0, -1));
    expect((await discovery.scan()).sessions[0]).toMatchObject({ usageRecords: 0, indexedRows: null, partial: true });
    fs.appendFileSync(file, '}\n');
    expect((await discovery.scan()).sessions[0]).toMatchObject({ usageRecords: 1, lastEvent: 'session.usage_record', partial: false });
    fs.writeFileSync(file, '{"type":"session.start","data":{"sessionId":"live"}}\n');
    expect((await discovery.scan()).sessions[0].usageRecords).toBe(0);
  });

  it('keeps the identity header but only counts recent usage in oversized logs', async () => {
    const file = session('large', 'github/cli');
    const message = JSON.stringify({ type: 'assistant.message', data: { content: 'x'.repeat(5 * 1024 * 1024) } });
    fs.appendFileSync(file, `${usage}\n${message}\n${usage}\n`);
    const result = await new SessionDiscovery(home).scan();
    expect(result.sessions).toMatchObject([{ id: 'large', partial: true, usageRecords: 1, lastEvent: 'session.usage_record' }]);
  });

  it('reports incompatible stores without hiding readable logs or accepting unverified App sessions', async () => {
    database('session-store.db', 'CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES (99);');
    database('data.db', 'PRAGMA user_version = 216; CREATE TABLE sessions(id TEXT);');
    session('cli', 'github/cli');
    session('app', 'github/autopilot');
    const result = await new SessionDiscovery(home).scan();
    expect(result.sessions.map(s => s.id)).toEqual(['cli']);
    expect(result.diagnostics.join(' ')).toMatch(/99/);
    expect(result.diagnostics.join(' ')).toMatch(/data\.db.*unavailable/i);
  });

  it('previews event and index usage separately while excluding duplicate and inherited event calls', async () => {
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(session_id TEXT, created_at TEXT, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER);
      INSERT INTO assistant_usage_events VALUES
        ('cli', '2026-11-05', 123, 5, 100, 20, 250000000),
        ('cli', '2026-11-05', 200, 0, NULL, 0, NULL);
    `);
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, [
      usageEvent('cli', 'one'),
      usageEvent('cli', 'one'),
      usageEvent('parent', 'inherited'),
      usage,
      usageEvent('cli', 'two', { inputTokens: 200, outputTokens: 0, cacheReadTokens: null, copilotUsage: { totalNanoAiu: 0 } }),
    ].join('\n') + '\n');
    const found = (await new SessionDiscovery(home).scan()).sessions[0];
    expect(found.usageRecords).toBe(5);
    expect(found.eventUsage).toMatchObject({
      calls: 2, duplicates: 1, inherited: 1, skipped: 1,
      input: { sum: 323, reported: 2 }, output: { sum: 5, reported: 2 },
      cacheRead: { sum: 100, reported: 1 }, cacheWrite: { sum: 40, reported: 2 },
      nanoAiu: { sum: 250000000, reported: 2 },
    });
    expect(found.indexUsage).toMatchObject({
      calls: 2, input: { sum: 323, reported: 2 }, cacheRead: { sum: 100, reported: 1 },
      nanoAiu: { sum: 250000000, reported: 1 },
    });
    expect(found.eventCalls).toMatchObject([
      { id: 'one', model: 'test-model', completedAt: Date.parse('2026-11-04T12:00:00Z'), durationMs: 1234, input: 123, nanoAiu: 250000000 },
      { id: 'two', input: 200, output: 0, cacheRead: null, nanoAiu: 0 },
    ]);
  });

  it('reads recent indexed calls without fabricating missing fields', async () => {
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, created_at TEXT, model TEXT,
        duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, total_nano_aiu INTEGER, agent_id TEXT);
      INSERT INTO assistant_usage_events VALUES
        (1, 'cli', '2026-11-05 12:00:00', 'model-a', 500, 100, 2, NULL, 0, NULL, NULL),
        (2, 'cli', '2026-11-05T12:01:00Z', 'model-b', NULL, 200, 3, 0, 0, 0, 'agent-1'),
        (3, 'other', '2026-11-05T12:02:00Z', 'other-model', 500, 999, 2, 0, 0, 0, NULL);
    `);
    session('cli', 'github/cli');
    const discovery = new SessionDiscovery(home);
    const found = (await discovery.scan()).sessions[0];
    expect(found.usageRecords).toBe(0);
    expect(found.indexedRows).toBe(2);
    expect(await discovery.getIndexedCalls(found)).toEqual([
      { id: '2', model: 'model-b', completedAt: Date.parse('2026-11-05T12:01:00Z'), durationMs: null,
        input: 200, output: 3, cacheRead: 0, cacheWrite: 0, nanoAiu: 0, agentId: 'agent-1',
        reasoning: null, maxPromptTokens: null, turnId: null },
      { id: '1', model: 'model-a', completedAt: Date.parse('2026-11-05T12:00:00Z'), durationMs: 500,
        input: 100, output: 2, cacheRead: null, cacheWrite: 0, nanoAiu: null, agentId: null,
        reasoning: null, maxPromptTokens: null, turnId: null },
    ]);
  });

  it('chooses event records before the index and keeps inherited and duplicate calls out', async () => {
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, created_at TEXT, model TEXT,
        duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, total_nano_aiu INTEGER, agent_id TEXT);
      INSERT INTO assistant_usage_events VALUES
        (1, 'cli', '2026-11-05T12:00:00Z', 'model-a', 500, 100, 2, 0, 0, 5, NULL),
        (2, 'cli', '2026-11-05T12:01:00Z', 'model-b', 500, 200, 3, 0, 0, 10, NULL);
    `);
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
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, created_at TEXT, model TEXT,
        duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, total_nano_aiu INTEGER, agent_id TEXT);
      INSERT INTO assistant_usage_events VALUES
        (1, 'cli', '2026-11-05T12:00:00Z', 'model-a', 500, 100, 2, 0, 0, 5, NULL);
    `);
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
    expect(invalid.reasons).toContain('1 usage records have unverified identity');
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
    database('data.db', `
      PRAGMA user_version = 216;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, session_type TEXT, execution_location TEXT, updated_at TEXT, total_nano_aiu INTEGER);
      INSERT INTO sessions VALUES ('app', 'general_chat', 'local', NULL, 0),
        ('remote', 'general_chat', 'remote', NULL, 0);
    `);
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

  it('distinguishes archived logs from live, conflicting and remote sessions', async () => {
    const file = session('cli', 'github/cli');
    session('conflict', 'github/cli', 'last_client_name: vscode-agent-host\n');
    database('data.db', `CREATE TABLE sessions(id TEXT, session_type TEXT, execution_location TEXT, updated_at TEXT, total_nano_aiu INTEGER);
      INSERT INTO sessions VALUES ('remote', 'general_chat', 'remote', NULL, 0);`);
    const discovery = new SessionDiscovery(home);
    expect(discovery.canRestore('cli')).toBe(false);
    await discovery.scan();
    expect(discovery.canRestore('cli')).toBe(false);
    expect(discovery.canRestore('conflict')).toBe(false);
    expect(discovery.canRestore('remote')).toBe(false);
    fs.unlinkSync(file);
    await discovery.scan();
    expect(discovery.canRestore('cli')).toBe(true);
  });

  it('excludes incomplete, inconsistent, checkpoint-mismatched and unreconciled compaction sessions', async () => {
    const file = session('cli', 'github/cli');
    const discovery = new SessionDiscovery(home);
    const reader = new SdkUsageRepository(discovery, home);
    fs.appendFileSync(file, `${usageEvent('cli', 'one', { reasoningTokens: null })}\n`);
    let found = (await discovery.scan()).sessions[0];
    let result = await reader.getSessionUsage(found);
    expect(sdkUsageSpans(found, result).spans).toEqual([]);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session.start', data: { sessionId: 'cli' } }),
      usageEvent('cli', 'one', { cacheReadTokens: 124 }),
      '',
    ].join('\n'));
    found = (await discovery.scan()).sessions[0];
    result = await reader.getSessionUsage(found);
    expect(sdkUsageSpans(found, result).reason).toMatch(/inconsistent/);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session.start', data: { sessionId: 'cli' } }),
      usageEvent('cli', 'one'),
      JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu: 250000001 } }),
      JSON.stringify({ type: 'session.compaction_complete' }),
      '',
    ].join('\n'));
    found = (await discovery.scan()).sessions[0];
    result = await reader.getSessionUsage(found);
    expect(result.reasons).toContain('Session checkpoint exceeds captured usage');
    expect(result.reasons).toContain('Compaction usage has not been reconciled');
    expect(sdkUsageSpans(found, result).spans).toEqual([]);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session.start', data: { sessionId: 'cli' } }),
      JSON.stringify({ type: 'session.usage_checkpoint', data: { totalNanoAiu: 1 } }),
      '',
    ].join('\n'));
    found = (await discovery.scan()).sessions[0];
    result = await reader.getSessionUsage(found);
    expect(result).toMatchObject({ source: 'events', partial: true, calls: [] });
    expect(result.reasons).toContain('Session checkpoint exceeds captured usage');
  });

  it('does not present malformed token counts or missing credits as zero usage', async () => {
    database('session-store.db', `
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(session_id TEXT, created_at TEXT, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER);
      INSERT INTO assistant_usage_events VALUES ('cli', '2026-11-05', 1.5, NULL, 0, NULL, NULL),
        ('cli', '2026-11-05', 1.5, NULL, 0, NULL, NULL);
    `);
    const file = session('cli', 'github/cli');
    fs.appendFileSync(file, usageEvent('cli', 'one', {
      inputTokens: -1, outputTokens: '5', cacheReadTokens: 0,
      cacheWriteTokens: Number.MAX_SAFE_INTEGER + 1, copilotUsage: {},
    }) + '\n');
    const found = (await new SessionDiscovery(home).scan()).sessions[0];
    expect(found.eventUsage).toMatchObject({
      calls: 1, input: { reported: 0 }, output: { reported: 0 },
      cacheRead: { sum: 0, reported: 1 }, cacheWrite: { reported: 0 }, nanoAiu: { reported: 0 },
    });
    expect(found.indexUsage).toMatchObject({
      calls: 2, input: { reported: 0 }, output: { reported: 0 },
      cacheRead: { sum: 0, reported: 2 }, nanoAiu: { reported: 0 },
    });
  });
});
