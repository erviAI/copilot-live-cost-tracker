import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Run real SQL in-process instead of through the system-Node worker.
vi.mock('../src/data/sqlite.js', () => ({
  openDatabase: async (dbPath: string) => {
    if (!fs.existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    return {
      all: async (sql: string, params: unknown[]) => db.prepare(sql).all(...params),
      get: async (sql: string, params: unknown[]) => db.prepare(sql).get(...params),
      close: () => db.close(),
    };
  },
}));

import { AgentTracesRepository } from '../src/data/AgentTracesRepository.js';
import { HarnessSessionRepository } from '../src/data/HarnessSessionRepository.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';

const TRACE_SCHEMA = `
  CREATE TABLE spans (
    span_id TEXT PRIMARY KEY, trace_id TEXT, parent_span_id TEXT, name TEXT,
    start_time_ms INTEGER, end_time_ms INTEGER, status_code INTEGER, status_message TEXT,
    operation_name TEXT, provider_name TEXT, agent_name TEXT, conversation_id TEXT,
    request_model TEXT, response_model TEXT, input_tokens INTEGER, output_tokens INTEGER,
    cached_tokens INTEGER, reasoning_tokens INTEGER, tool_name TEXT, tool_call_id TEXT,
    tool_type TEXT, chat_session_id TEXT, turn_index INTEGER, ttft_ms INTEGER);
  CREATE TABLE span_attributes (span_id TEXT, key TEXT, value TEXT);
  CREATE TABLE span_events (span_id TEXT, name TEXT, attributes TEXT);
`;

let root: string;
let userDir: string;

/** Lay out `<root>/User` plus the Agent Host trace DB as VS Code does. */
function writeHarnessTraces(rows: (db: BetterSqlite3.Database) => void): void {
  const dbPath = path.join(root, 'agent-host', 'otel', 'agent-host-traces.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new BetterSqlite3(dbPath);
  db.exec(TRACE_SCHEMA);
  rows(db);
  db.close();
}

function insertChat(db: BetterSqlite3.Database, spanId: string, conversationId: string, startMs: number, interactionId: string | null = 'interaction-1'): void {
  db.prepare(`INSERT INTO spans (span_id, trace_id, operation_name, conversation_id, chat_session_id,
      request_model, response_model, input_tokens, output_tokens, cached_tokens, reasoning_tokens,
      start_time_ms, end_time_ms, status_code, status_message)
    VALUES (?, 'trace-1', 'chat', ?, NULL, 'claude-opus-5.5', 'claude-opus-5-5', 10000, 500, 4000, 0, ?, ?, 0, '')`)
    .run(spanId, conversationId, startMs, startMs + 1000);
  db.prepare(`INSERT INTO span_attributes VALUES (?, 'gen_ai.usage.cache_write.input_tokens', '3000')`).run(spanId);
  if (interactionId) {
    db.prepare(`INSERT INTO span_attributes VALUES (?, 'github.copilot.interaction_id', ?)`).run(spanId, interactionId);
  }
}

function insertTool(db: BetterSqlite3.Database, spanId: string, conversationId: string, startMs: number): void {
  db.prepare(`INSERT INTO spans (span_id, trace_id, operation_name, conversation_id, tool_name,
      start_time_ms, end_time_ms, status_code)
    VALUES (?, 'trace-1', 'execute_tool', ?, 'view', ?, ?, 0)`)
    .run(spanId, conversationId, startMs, startMs + 100);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-'));
  userDir = path.join(root, 'User');
  fs.mkdirSync(userDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('AgentTracesRepository.forAgentHost', () => {
  it('attributes harness spans to their conversation id and reads cache-write tokens', async () => {
    const now = Date.now();
    writeHarnessTraces(db => {
      insertChat(db, 'span-1', 'sdk-session', now - 5000);
      db.prepare(`INSERT INTO span_attributes VALUES ('span-1', 'github.copilot.nano_aiu', '2500000000')`).run();
      insertChat(db, 'span-2', 'sdk-session', now - 4000);
      db.prepare(`INSERT INTO span_attributes VALUES ('span-2', 'copilot_chat.copilot_usage_nano_aiu', '0')`).run();
      insertChat(db, 'span-3', 'sdk-session', now - 3000);
    });
    const repo = AgentTracesRepository.forAgentHost(userDir);

    const spans = await repo.getSpansSince(now - 60_000);
    repo.dispose();

    expect(spans).toHaveLength(3);
    expect(spans[0]).toMatchObject({
      chatSessionId: 'sdk-session',
      traceId: 'interaction-1',
      cacheWriteTokens: 3000,
      source: 'harness',
    });
    expect(spans.map(s => s.reportedNanoAiu)).toEqual([2_500_000_000, 0, null]);
  });

  it('splits a session-wide trace into one priced turn per prompt, with its text', async () => {
    const t = Date.now() - 60_000;
    writeHarnessTraces(db => {
      insertChat(db, 'chat-1', 'sdk-session', t, 'prompt-a');
      insertTool(db, 'tool-1', 'sdk-session', t + 2000);
      insertChat(db, 'chat-2', 'sdk-session', t + 10_000, 'prompt-b');
      insertTool(db, 'tool-2', 'sdk-session', t + 12_000);
      // Compaction calls carry no interaction id; they belong to the running prompt.
      insertChat(db, 'compaction', 'sdk-session', t + 14_000, null);
    });
    const home = path.join(root, 'copilot');
    const events = path.join(home, 'session-state', 'sdk-session', 'events.jsonl');
    fs.mkdirSync(path.dirname(events), { recursive: true });
    fs.writeFileSync(events, [
      { type: 'user.message', data: { interactionId: 'prompt-a', messageId: 'u1', content: 'Fix the build' } },
      { type: 'user.message', data: { interactionId: 'prompt-a', messageId: 'u2', content: 'subagent task', source: 'agent-x' } },
      { type: 'assistant.message', data: { interactionId: 'prompt-a', originatingMessageId: 'u1', content: 'Looking', toolRequests: [{}] } },
      { type: 'assistant.message', data: { interactionId: 'prompt-a', originatingMessageId: 'u2', content: 'subagent report', toolRequests: [] } },
      { type: 'assistant.message', data: { interactionId: 'prompt-a', originatingMessageId: 'u1', content: 'Build fixed.', toolRequests: [] } },
      { type: 'user.message', data: { interactionId: 'prompt-b', messageId: 'u3', content: 'Now   add tests' } },
    ].map(e => JSON.stringify(e)).join('\n'));

    const repo = AgentTracesRepository.forAgentHost(userDir);
    const spans = await repo.getSpansForSession('sdk-session');
    const tools = await repo.getToolSpansForSession('sdk-session');
    repo.dispose();
    const sessions = new HarnessSessionRepository(home);
    const labels = await sessions.getTurnLabels('sdk-session');
    const texts = await sessions.getTurnTexts('sdk-session');

    const aggregator = new Aggregator(new CostCalculator(new PricingEngine({
      'claude-opus-5.5': { input: 5, output: 25, cached: 0.5, cacheWrite: 6.25 },
    })));
    const detail = aggregator.aggregateSessionDetail('sdk-session', spans, labels, tools, texts);

    expect(detail.turns.map(turn => [turn.traceId, turn.label, turn.llmCalls, turn.toolCallCount, turn.promptText, turn.responseText])).toEqual([
      ['prompt-a', 'Fix the build', 1, 1, 'Fix the build', 'Build fixed.'],
      ['prompt-b', 'Now add tests', 2, 1, 'Now   add tests', null],
    ]);
    expect(spans.some(s => 'interactionId' in s)).toBe(false);
    expect(detail.turns.every(turn => turn.totalCost > 0)).toBe(true);
  });

  it('is unavailable when the Agent Host trace DB does not exist', async () => {
    expect(await AgentTracesRepository.forAgentHost(userDir).isAvailable()).toBe(false);
  });

  it('produces a priced harness session in the dashboard', async () => {
    const now = Date.now();
    writeHarnessTraces(db => insertChat(db, 'span-1', 'sdk-session', now - 5000));
    const repo = AgentTracesRepository.forAgentHost(userDir);
    const spans = await repo.getSpansSince(now - 60_000);
    repo.dispose();

    const aggregator = new Aggregator(new CostCalculator(new PricingEngine({
      'claude-opus-5.5': { input: 5, output: 25, cached: 0.5, cacheWrite: 6.25 },
    })));
    const [session] = aggregator.buildDashboard(spans, new Map([['sdk-session', 'Harness task']]), null).recentSessions;

    expect(session).toMatchObject({ sessionId: 'sdk-session', title: 'Harness task', source: 'harness' });
    expect(session.totalCost).toBeGreaterThan(0);
  });
});

describe('HarnessSessionRepository', () => {
  it('resolves titles and workspaces from the Copilot session store', async () => {
    const db = new BetterSqlite3(path.join(root, 'session-store.db'));
    db.exec(`CREATE TABLE sessions (id TEXT, cwd TEXT, repository TEXT, summary TEXT);
      CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT);`);
    db.prepare(`INSERT INTO sessions VALUES ('a', 'C:\\\\src\\\\other', 'owner/cost-tracker', 'Fix the build')`).run();
    db.prepare(`INSERT INTO sessions VALUES ('b', '/home/me/scratch', NULL, NULL)`).run();
    db.prepare(`INSERT INTO turns VALUES ('b', 0, 'first   prompt')`).run();
    db.close();

    const repo = new HarnessSessionRepository(root);

    expect(Object.fromEntries(await repo.getAllTitles())).toEqual({ a: 'Fix the build', b: 'first prompt' });
    expect(Object.fromEntries(await repo.getAllWorkspaces())).toEqual({ a: 'cost-tracker', b: 'scratch' });
  });
});
