import { home, database, session, usageEvent, usage, createUsageIndex, createAppStore } from './fixtures/sdkSessions.js';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { SessionDiscovery } from '../src/data/SessionDiscovery.js';
import { AgentTracesRepository } from '../src/data/AgentTracesRepository.js';

describe('SessionDiscovery', () => {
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
    createAppStore(
      { id: 'app', updated: '2026-11-04T12:00:00Z', nanoAiu: 200 },
      { id: 'cli', type: 'cli_session' },
      { id: 'remote', type: 'project', location: 'remote', nanoAiu: 900 },
      { id: 'older', type: 'project', updated: '2026-10-01T12:00:00Z', nanoAiu: 300 },
    );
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
    createUsageIndex({}, { input: 200, output: 0, read: null, write: 0, nanoAiu: null });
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
    createUsageIndex(
      { time: '2026-11-05 12:00:00', model: 'model-a', duration: 500, input: 100, output: 2, read: null, write: 0, nanoAiu: null },
      { time: '2026-11-05T12:01:00Z', model: 'model-b', duration: null, input: 200, output: 3, read: 0, write: 0, nanoAiu: 0, agent: 'agent-1' },
      { sessionId: 'other', input: 999 },
    );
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

  it('distinguishes archived logs from live, conflicting and remote sessions', async () => {
    const file = session('cli', 'github/cli');
    session('conflict', 'github/cli', 'last_client_name: vscode-agent-host\n');
    createAppStore({ id: 'remote', location: 'remote' });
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

  it('does not present malformed token counts or missing credits as zero usage', async () => {
    const malformed = { input: 1.5, output: null, read: 0, write: null, nanoAiu: null };
    createUsageIndex(malformed, malformed);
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
