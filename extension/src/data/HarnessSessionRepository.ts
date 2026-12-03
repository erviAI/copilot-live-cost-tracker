import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import type { ISessionTitleResolver, ITurnLabelProvider } from './interfaces.js';
import { openDatabase, type Database } from './sqlite.js';

const MAX_TITLE_CHARS = 60;
/** Matches the built-in Chat prompt label length. */
const MAX_LABEL_CHARS = 50;
/** Session ids become a path segment; anything else is rejected. */
const SAFE_SESSION_ID = /^[\w-]+$/;

/**
 * Copilot home that holds the harness `session-store.db`: `COPILOT_HOME` when
 * set, else `~/.copilot` (the Copilot SDK/CLI default).
 */
export function resolveCopilotHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.COPILOT_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.copilot');
}

/**
 * Resolves titles, workspaces and prompt labels for Copilot harness (Agent Host)
 * sessions from the Copilot SDK's `session-store.db` and per-session
 * `session-state/<id>/events.jsonl`. Session ids there equal the trace DB's
 * `conversation_id`. Best-effort: absent or unreadable files yield empty maps.
 */
export class HarnessSessionRepository implements ISessionTitleResolver, ITurnLabelProvider {
  private titles: Map<string, string> | null = null;
  private workspaces: Map<string, string> | null = null;
  /** Prompt labels per session, reused while the events file is unchanged. */
  private readonly labelCache = new Map<string, { stamp: string; labels: Map<string, string> }>();
  private readonly dbPath: string;
  private readonly sessionStateDir: string;

  constructor(copilotHome: string = resolveCopilotHome()) {
    this.dbPath = path.join(copilotHome, 'session-store.db');
    this.sessionStateDir = path.join(copilotHome, 'session-state');
  }

  /**
   * Map interaction id → user prompt label. Harness spans use the interaction id
   * as their turn (trace) key, so these label the per-prompt rows. Prompts sent
   * by agents (subagent tasks) carry a `source` and are skipped.
   */
  async getTurnLabels(sessionId: string): Promise<Map<string, string>> {
    if (!SAFE_SESSION_ID.test(sessionId)) return new Map();
    const file = path.join(this.sessionStateDir, sessionId, 'events.jsonl');
    let stamp: string;
    try {
      const stat = await fs.promises.stat(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return new Map();
    }
    const cached = this.labelCache.get(sessionId);
    if (cached?.stamp === stamp) return cached.labels;

    const labels = new Map<string, string>();
    try {
      const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line.includes('"user.message"')) continue;
        const prompt = parseUserPrompt(line);
        if (prompt && !labels.has(prompt.interactionId)) {
          labels.set(prompt.interactionId, toLabel(prompt.content));
        }
      }
    } catch {
      return labels;
    }
    this.labelCache.set(sessionId, { stamp, labels });
    return labels;
  }

  async isAvailable(): Promise<boolean> {
    return fs.existsSync(this.dbPath);
  }

  async getTitle(sessionId: string): Promise<string | null> {
    return (await this.getAllTitles()).get(sessionId) ?? null;
  }

  async getAllTitles(): Promise<Map<string, string>> {
    if (!this.titles) await this.load();
    return this.titles ?? new Map();
  }

  async getAllWorkspaces(): Promise<Map<string, string>> {
    if (!this.workspaces) await this.load();
    return this.workspaces ?? new Map();
  }

  private async load(): Promise<void> {
    const titles = new Map<string, string>();
    const workspaces = new Map<string, string>();
    if (fs.existsSync(this.dbPath)) {
      let db: Database | null = null;
      try {
        db = await openDatabase(this.dbPath);
        const rows = await db.all<{
          id: string;
          summary: string | null;
          repository: string | null;
          cwd: string | null;
          first_message: string | null;
        }>(
          `SELECT s.id, s.summary, s.repository, s.cwd,
             (SELECT t.user_message FROM turns t
              WHERE t.session_id = s.id AND t.turn_index = 0) AS first_message
           FROM sessions s`,
          []
        );
        for (const row of rows) {
          const title = toTitle(row.summary) ?? toTitle(row.first_message);
          if (title) titles.set(row.id, title);
          const workspace = toWorkspace(row.repository, row.cwd);
          if (workspace) workspaces.set(row.id, workspace);
        }
      } catch {
        // Titles are cosmetic; sessions fall back to their id.
      } finally {
        db?.close();
      }
    }
    this.titles = titles;
    this.workspaces = workspaces;
  }

  invalidateCache(): void {
    this.titles = null;
    this.workspaces = null;
  }

  dispose(): void {
    this.invalidateCache();
    this.labelCache.clear();
  }
}

/** A user-typed prompt from an `events.jsonl` line, or null for anything else. */
export function parseUserPrompt(line: string): { interactionId: string; content: string } | null {
  let event: { type?: unknown; data?: { interactionId?: unknown; content?: unknown; source?: unknown } };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return null;
  }
  const data = event.data;
  if (event.type !== 'user.message' || !data || data.source) return null;
  if (typeof data.interactionId !== 'string' || typeof data.content !== 'string') return null;
  const content = data.content.replace(/\s+/g, ' ').trim();
  return content ? { interactionId: data.interactionId, content } : null;
}

function toLabel(text: string): string {
  return text.length > MAX_LABEL_CHARS ? text.slice(0, MAX_LABEL_CHARS) + '…' : text;
}

function toTitle(text: string | null): string | null {
  const clean = text?.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > MAX_TITLE_CHARS ? clean.slice(0, MAX_TITLE_CHARS - 3) + '...' : clean;
}

/**
 * Repository name (`owner/repo` → `repo`) so harness sessions group with
 * built-in Chat sessions of the same workspace; else the cwd folder name.
 */
function toWorkspace(repository: string | null, cwd: string | null): string | null {
  const repo = repository?.trim();
  if (repo) return repo.split('/').filter(Boolean).pop() ?? repo;
  const dir = cwd?.trim().replace(/[\\/]+$/, '');
  return dir ? dir.split(/[\\/]/).pop() || null : null;
}
