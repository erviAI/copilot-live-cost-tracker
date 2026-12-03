import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ISessionTitleResolver } from './interfaces.js';
import { openDatabase, type Database } from './sqlite.js';

const MAX_TITLE_CHARS = 60;

/**
 * Copilot home that holds the harness `session-store.db`: `COPILOT_HOME` when
 * set, else `~/.copilot` (the Copilot SDK/CLI default).
 */
export function resolveCopilotHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.COPILOT_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.copilot');
}

/**
 * Resolves titles and workspaces for Copilot harness (Agent Host) sessions from
 * the Copilot SDK's `session-store.db`. Session ids there equal the trace DB's
 * `conversation_id`. Best-effort: an absent or unreadable DB yields empty maps.
 */
export class HarnessSessionRepository implements ISessionTitleResolver {
  private titles: Map<string, string> | null = null;
  private workspaces: Map<string, string> | null = null;
  private readonly dbPath: string;

  constructor(copilotHome: string = resolveCopilotHome()) {
    this.dbPath = path.join(copilotHome, 'session-store.db');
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
  }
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
