import { afterEach, beforeEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../src/data/sqlite.js', () => ({
  openDatabase: async (file: string) => {
    const db = new BetterSqlite3(file, { readonly: true });
    return {
      all: async (sql: string, params: unknown[]) => db.prepare(sql).all(...params),
      get: async (sql: string, params: unknown[]) => db.prepare(sql).get(...params),
      close: () => db.close(),
    };
  },
}));

export let home: string;

function withDatabase(file: string, setup: (db: BetterSqlite3.Database) => void): void {
  const db = new BetterSqlite3(path.join(home, file));
  try {
    setup(db);
  } finally {
    db.close();
  }
}

export function database(file: string, sql: string): void {
  withDatabase(file, db => db.exec(sql));
}

interface AppSession {
  id: string;
  type?: 'general_chat' | 'project' | 'cli_session';
  location?: 'local' | 'remote';
  updated?: string;
  nanoAiu?: number;
}

export function createAppStore(...rows: AppSession[]): void {
  withDatabase('data.db', db => {
    db.exec(`PRAGMA user_version = 216;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, session_type TEXT, execution_location TEXT,
        updated_at TEXT, total_nano_aiu INTEGER);`);
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) {
      insert.run(row.id, row.type ?? 'general_chat', row.location ?? 'local', row.updated ?? null, row.nanoAiu ?? 0);
    }
  });
}

interface IndexedCall {
  sessionId?: string;
  time?: string;
  model?: string;
  duration?: number | null;
  input?: number;
  output?: number | null;
  read?: number | null;
  write?: number | null;
  nanoAiu?: number | null;
  agent?: string;
}

export function createUsageIndex(...rows: IndexedCall[]): void {
  withDatabase('session-store.db', db => {
    db.exec(`
      CREATE TABLE schema_version(version INTEGER);
      INSERT INTO schema_version VALUES (11);
      CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, created_at TEXT, model TEXT,
        duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, total_nano_aiu INTEGER, agent_id TEXT);
    `);
    const insert = db.prepare(`INSERT INTO assistant_usage_events VALUES
      (NULL, @sessionId, @time, @model, @duration, @input, @output, @read, @write, @nanoAiu, @agent)`);
    for (const row of rows) {
      insert.run({
        sessionId: 'cli', time: '2026-11-04T12:00:00Z', model: 'test-model', duration: 1234,
        input: 123, output: 5, read: 100, write: 20, nanoAiu: 250000000, agent: null, ...row,
      });
    }
  });
}

export function session(id: string, client: string, extra = ''): string {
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

export const usageWithoutIdentity = JSON.stringify({
  type: 'session.usage_record', timestamp: '2026-11-04T12:00:00Z',
  data: { usage: { inputTokens: 123, outputTokens: 5 } },
});

export function usageEvent(sessionId: string, usageId: string, fields: Record<string, unknown> = {}): string {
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
