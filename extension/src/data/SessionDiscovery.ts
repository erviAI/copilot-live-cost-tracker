import * as fs from 'fs';
import * as path from 'path';
import { resolveCopilotHome } from './HarnessSessionRepository.js';
import { isSafeSessionId } from './identifiers.js';
import { openDatabase } from './sqlite.js';
import { logger } from '../logger.js';
import { EventUsageAccumulator, INDEX_FIELDS, indexPreview, usageNumber, usageTimestamp, type EventUsagePreview, type UsageCall, type UsagePreview } from './usagePreview.js';

interface AppRow {
  id: string;
  session_type: string;
  execution_location: string;
  updated_at: string | null;
  hasUsage: number;
}

interface IndexRow {
  id: string;
  rows: number;
  latest: string | null;
  nanoAiu: number | null;
}

interface LogSummary {
  latest: number;
  lastEvent: string | null;
  usageRecords: number;
  partial: boolean;
  sessionId: string | null;
  usage: EventUsagePreview;
  calls: UsageCall[];
}

export interface DiscoveredSession {
  id: string;
  source: 'CLI' | 'App';
  latest: number;
  lastEvent: string | null;
  usageRecords: number | null;
  partial: boolean;
  indexedRows: number | null;
  indexedNanoAiu?: number | null;
  hasLifetimeUsage: boolean;
  eventUsage: EventUsagePreview | null;
  indexUsage: UsagePreview | null;
  eventCalls: UsageCall[];
  revision: string;
}

export interface DiscoveryResult {
  sessions: DiscoveredSession[];
  diagnostics: string[];
}

const MAX_LOG_BYTES = 4 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;

function timestamp(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) || 0 : 0;
}

// Only the simple, top-level identifiers written by the SDK are relevant here.
function field(text: string, name: string): string | undefined {
  return new RegExp(`^${name}:[ \\t]*(['"]?)([\\w./-]+)\\1[ \\t]*$`, 'm').exec(text)?.[2];
}

async function optionalFile(file: string): Promise<fs.Stats | undefined> {
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile()) throw new Error('Expected a regular session file');
    return stat;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readLog(file: string, size: number, sessionId: string, preview: boolean): Promise<LogSummary> {
  const usage = new EventUsageAccumulator(sessionId);
  // Production does a separate full accounting read. Avoid parsing a second 4 MiB on every append.
  const limit = preview ? MAX_LOG_BYTES : HEADER_BYTES;
  const summary: LogSummary = { latest: 0, lastEvent: null, usageRecords: 0, partial: size > limit, sessionId: null, usage: usage.preview, calls: usage.recentCalls };
  const handle = await fs.promises.open(file, 'r');
  try {
    // For large logs keep the identity header and the newest complete records only.
    const ranges = size > limit ? [[0, HEADER_BYTES], [size - limit, limit]] : [[0, size]];
    for (const [offset, length] of ranges) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      if (offset) lines.shift();
      if (offset + bytesRead < size) lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let event: unknown;
        try {
          event = JSON.parse(line);
        } catch {
          summary.partial = true;
          continue;
        }
        if (!event || typeof event !== 'object' || !('type' in event)
          || typeof event.type !== 'string' || !/^[\w.-]{1,80}$/.test(event.type)) continue;
        const data = 'data' in event && event.data && typeof event.data === 'object' ? event.data : null;
        if (event.type === 'session.start' && data && 'sessionId' in data && typeof data.sessionId === 'string') {
          summary.sessionId = data.sessionId;
        }
        if (size > limit && offset === 0) continue;
        if ('timestamp' in event) summary.latest = Math.max(summary.latest, timestamp(event.timestamp));
        summary.lastEvent = event.type;
        if (event.type === 'session.usage_record' && data && 'usage' in data && data.usage && typeof data.usage === 'object') {
          summary.usageRecords++;
          usage.push(data.usage, 'timestamp' in event ? event.timestamp : null, 'agentId' in event ? event.agentId : null);
        }
      }
    }
    return summary;
  } finally {
    await handle.close();
  }
}

/** Read-only discovery evidence. Counts are independent observations, not billable calls. */
export class SessionDiscovery {
  private readonly logs = new Map<string, { stamp: string; summary: LogSummary }>();
  private readonly workspaces = new Map<string, { stamp: string; client?: string; last?: string; id?: string }>();
  private scanning: Promise<DiscoveryResult> | null = null;
  private readonly lookups = new Map<string, Promise<DiscoveryResult>>();
  private presentIds: Set<string> | undefined;

  /** Only restore archived usage for vanished sessions, never for rejected live logs. */
  canRestore(id: string): boolean {
    return this.presentIds !== undefined && !this.presentIds.has(id);
  }

  constructor(private readonly home = resolveCopilotHome(), private readonly previewMetrics = true) {}

  /** Unreconciled index rows, used only when no usage events were observed. */
  async getIndexedCalls(session: DiscoveredSession, limit = 20): Promise<UsageCall[]> {
    if (!isSafeSessionId(session.id)) throw new Error('Invalid session ID');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10001) throw new RangeError('Invalid indexed call limit');
    const db = await openDatabase(path.join(this.home, 'session-store.db'));
    try {
      const rows = await db.all<Record<string, unknown>>(`
        SELECT id, model, created_at, duration_ms, input_tokens, output_tokens, cache_read_tokens,
          cache_write_tokens, total_nano_aiu, agent_id
        FROM assistant_usage_events WHERE session_id = ? ORDER BY id DESC LIMIT ?`, [session.id, limit]);
      return rows.map(row => {
        const id = usageNumber(row.id);
        if (id === null || id === 0) throw new Error('Invalid indexed usage ID');
        return {
          id: String(id),
          model: typeof row.model === 'string' && row.model ? row.model : null,
          completedAt: usageTimestamp(row.created_at),
          durationMs: usageNumber(row.duration_ms),
          input: usageNumber(row.input_tokens), output: usageNumber(row.output_tokens),
          cacheRead: usageNumber(row.cache_read_tokens), cacheWrite: usageNumber(row.cache_write_tokens),
          nanoAiu: usageNumber(row.total_nano_aiu),
          agentId: typeof row.agent_id === 'string' && row.agent_id ? row.agent_id : null,
          reasoning: null, maxPromptTokens: null, turnId: null,
        };
      });
    } finally {
      db.close();
    }
  }

  private async rows<T>(name: string, sql: string | ((hasCredits: boolean) => string), diagnostics: string[], label = name, id?: string): Promise<T[] | null> {
    const file = path.join(this.home, name);
    if (!fs.existsSync(file)) {
      diagnostics.push(`${label}: not found`);
      return null;
    }
    let schema: number | undefined;
    try {
      const db = await openDatabase(file);
      try {
        let hasCredits = false;
        if (name === 'data.db') {
          schema = (await db.get<{ user_version: number }>('PRAGMA user_version', []))?.user_version;
        } else {
          const info = await db.get<{ version: number; credits: number }>(`
            SELECT version, EXISTS(SELECT 1 FROM pragma_table_info('assistant_usage_events')
              WHERE name = 'total_nano_aiu') AS credits FROM schema_version`, []);
          schema = info?.version;
          hasCredits = info?.credits === 1;
        }
        const rows = await db.all<T>(typeof sql === 'string' ? sql : sql(hasCredits), id ? [id] : []);
        diagnostics.push(`${label}: schema ${schema}, ${rows.length} sessions`);
        return rows;
      } finally {
        db.close();
      }
    } catch (error) {
      logger.warn(`Session diagnostics: ${name} unavailable`, error);
      diagnostics.push(`${label}: unavailable (schema ${schema ?? 'unknown'}, check tracker output)`);
      return null;
    }
  }

  scan(): Promise<DiscoveryResult> {
    if (!this.scanning) {
      this.scanning = this.scanAll().finally(() => { this.scanning = null; });
    }
    return this.scanning;
  }

  async find(id: string): Promise<DiscoveredSession | undefined> {
    if (!isSafeSessionId(id)) return undefined;
    let scan = this.scanning ?? this.lookups.get(id);
    if (!scan) {
      scan = this.scanAll(id).finally(() => this.lookups.delete(id));
      this.lookups.set(id, scan);
    }
    return (await scan).sessions.find(session => session.id === id);
  }

  private async scanAll(target?: string): Promise<DiscoveryResult> {
    const diagnostics: string[] = [];
    const sessions: DiscoveredSession[] = [];
    const appRows = await this.rows<AppRow>('data.db', `
      SELECT id, session_type, execution_location, updated_at, total_nano_aiu > 0 AS hasUsage FROM sessions
      ${target ? 'WHERE id = ?' : ''}`, diagnostics, 'data.db', target);
    const indexRows = await this.rows<IndexRow>('session-store.db', hasCredits => `
      SELECT session_id AS id, COUNT(*) AS rows, MAX(created_at) AS latest,
        ${hasCredits ? `CASE WHEN MIN(typeof(total_nano_aiu) = 'integer' AND total_nano_aiu >= 0)
          THEN TOTAL(total_nano_aiu) END` : 'NULL'} AS nanoAiu
      FROM assistant_usage_events ${target ? 'WHERE session_id = ?' : ''} GROUP BY session_id`, diagnostics, 'session-store.db', target);
    const indexMetrics = INDEX_FIELDS.map(([key, column]) => `
      SUM(CASE WHEN typeof(${column}) = 'integer' AND ${column} >= 0
        THEN CAST(${column} AS REAL) ELSE 0 END) AS ${key}Sum,
      COUNT(CASE WHEN typeof(${column}) = 'integer' AND ${column} >= 0
        THEN 1 END) AS ${key}Reported`).join(',');
    const indexUsageRows = this.previewMetrics && !target ? await this.rows<Record<string, unknown> & { id: string }>('session-store.db', `
      SELECT session_id AS id, COUNT(*) AS rows, ${indexMetrics}
      FROM assistant_usage_events GROUP BY session_id`, diagnostics, 'session-store.db usage preview') : null;
    const apps = new Map(appRows?.map(row => [row.id, row]));
    const index = new Map(indexRows?.map(row => [row.id, row]));
    const indexUsage = new Map(indexUsageRows?.map(row => [row.id, indexPreview(row)]));
    const root = path.join(this.home, 'session-state');
    const ids = new Set<string>();
    let listed = false;
    try {
      if (target) {
        if ((await fs.promises.lstat(path.join(root, target))).isDirectory()) ids.add(target);
      } else {
        for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
          if (entry.isDirectory() && isSafeSessionId(entry.name)) ids.add(entry.name);
        }
      }
      listed = true;
    } catch (error) {
      if (target && error instanceof Error && 'code' in error && error.code === 'ENOENT') return { sessions, diagnostics };
      logger.warn('Session diagnostics: session-state unavailable', error);
      diagnostics.push('session-state: missing or unreadable');
    }
    if (!target) {
      for (const id of this.logs.keys()) if (!ids.has(id)) this.logs.delete(id);
      for (const id of this.workspaces.keys()) if (!ids.has(id)) this.workspaces.delete(id);
    }
    const present = new Set(ids);
    const candidates = new Set(ids);
    for (const row of apps.values()) {
      if (row.execution_location === 'local' && isSafeSessionId(row.id)) candidates.add(row.id);
    }

    let unverified = 0;
    let unreadable = 0;
    const inspect = async (id: string) => {
      const app = apps.get(id);
      if (app && app.execution_location !== 'local') return;
      const appChat = app?.session_type === 'project' || app?.session_type === 'general_chat';
      const dir = path.join(root, id);
      const workspace = path.join(dir, 'workspace.yaml');
      const file = path.join(dir, 'events.jsonl');
      try {
        let client: string | undefined;
        const stat = ids.has(id) ? await optionalFile(workspace) : undefined;
        if (stat) {
          const stamp = `${stat.mtimeMs}:${stat.size}`;
          let meta = this.workspaces.get(id);
          if (meta?.stamp !== stamp) {
            if (stat.size > HEADER_BYTES) { unreadable++; return; }
            const text = await fs.promises.readFile(workspace, 'utf8');
            meta = { stamp, id: field(text, 'id'), client: field(text, 'client_name'), last: field(text, 'last_client_name') };
            this.workspaces.set(id, meta);
          }
          client = meta.client;
          if (client === 'vscode-agent-host') return;
          if (meta.id !== id || (meta.last && meta.last !== client)) { unverified++; return; }
        }
        const cli = client === 'github/cli' && (!app || app.session_type === 'cli_session');
        if (!this.previewMetrics && !cli && !appChat) return;
        const logStat = ids.has(id) ? await optionalFile(file) : undefined;
        if (!logStat && (cli || (appChat && client === 'github/autopilot'))) present.delete(id);
        if (!cli && !(appChat && (!client || client === 'github/autopilot'))) {
          if (logStat) unverified++;
          return;
        }
        let log: LogSummary | undefined;
        let logRevision = 'missing';
        if (logStat) {
          if (!client) { unverified++; return; }
          const stamp = `${logStat.ino}:${logStat.ctimeMs}:${logStat.mtimeMs}:${logStat.size}`;
          logRevision = stamp;
          const cached = this.logs.get(id);
          log = cached?.stamp === stamp ? cached.summary : await readLog(file, logStat.size, id, this.previewMetrics);
          this.logs.set(id, { stamp, summary: log });
          if (log.sessionId !== id) { unverified++; return; }
        } else if (!appChat) {
          return;
        }
        const indexed = index.get(id);
        const indexedNanoAiu = usageNumber(indexed?.nanoAiu);
        sessions.push({
          id, source: cli ? 'CLI' : 'App',
          latest: Math.max(log?.latest ?? 0, timestamp(indexed?.latest), timestamp(app?.updated_at)),
          lastEvent: log?.lastEvent ?? null, usageRecords: log?.usageRecords ?? null,
          partial: log?.partial ?? false, indexedRows: indexRows ? indexed?.rows ?? 0 : null,
          indexedNanoAiu,
          hasLifetimeUsage: appChat && app?.hasUsage === 1,
          eventUsage: log?.usage ?? null, indexUsage: indexUsage.get(id) ?? null, eventCalls: log?.calls ?? [],
          revision: `${logRevision}:${indexed?.rows ?? 'none'}:${indexed?.latest ?? 'none'}:${indexedNanoAiu}`,
        });
      } catch (error) {
        unreadable++;
        logger.warn('Session diagnostics: could not read session metadata or events', error);
      }
    };
    const list = [...candidates];
    for (let i = 0; i < list.length; i += 16) {
      await Promise.all(list.slice(i, i + 16).map(inspect));
    }
    diagnostics.push(`${unverified} unverified or other clients skipped`, `${unreadable} unreadable sessions`);
    if (appRows) diagnostics.push(`${appRows.filter(row => row.execution_location !== 'local').length} non-local App rows skipped`);
    if (!target) this.presentIds = listed ? new Set([...present, ...[...apps.values()]
      .filter(row => row.execution_location !== 'local').map(row => row.id)]) : undefined;
    return { sessions: sessions.sort((a, b) => b.latest - a.latest), diagnostics };
  }
}
