import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import type { ISessionLogProbe, ISessionTitleResolver, ITurnLabelProvider, ITurnTextProvider } from './interfaces.js';
import type { TurnText } from '../domain/models.js';
import { openDatabase, type Database } from './sqlite.js';
import { capTurnText } from './StateRepository.js';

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
export class HarnessSessionRepository implements ISessionTitleResolver, ITurnLabelProvider, ITurnTextProvider, ISessionLogProbe {
  private titles: Map<string, string> | null = null;
  private workspaces: Map<string, string> | null = null;
  /** Per-prompt text per session, reused while the events file is unchanged. */
  private readonly promptCache = new Map<string, { stamp: string; prompts: Map<string, TurnText> }>();
  private readonly dbPath: string;
  private readonly sessionStateDir: string;

  constructor(copilotHome: string = resolveCopilotHome()) {
    this.dbPath = path.join(copilotHome, 'session-store.db');
    this.sessionStateDir = path.join(copilotHome, 'session-state');
  }

  /**
   * Map interaction id → user prompt label. Harness spans use the interaction id
   * as their turn (trace) key, so these label the per-prompt rows.
   */
  async getTurnLabels(sessionId: string): Promise<Map<string, string>> {
    const labels = new Map<string, string>();
    for (const [interactionId, text] of await this.readPrompts(sessionId)) {
      if (text.userMessage) labels.set(interactionId, toLabel(text.userMessage));
    }
    return labels;
  }

  /** Map interaction id → full prompt and final assistant response. */
  async getTurnTexts(sessionId: string): Promise<Map<string, TurnText>> {
    return this.readPrompts(sessionId);
  }

  /**
   * Read user prompts and final answers per interaction from `events.jsonl`.
   * Subagent tasks (user messages with a `source`) and the replies to them are
   * skipped so only what the user typed and saw is kept.
   */
  private async readPrompts(sessionId: string): Promise<Map<string, TurnText>> {
    if (!SAFE_SESSION_ID.test(sessionId)) return new Map();
    const file = path.join(this.sessionStateDir, sessionId, 'events.jsonl');
    let stamp: string;
    try {
      const stat = await fs.promises.stat(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return new Map();
    }
    const cached = this.promptCache.get(sessionId);
    if (cached?.stamp === stamp) return cached.prompts;

    const prompts = new Map<string, TurnText>();
    const agentMessageIds = new Set<string>();
    /** Final answer (no tool requests) and last text seen, per interaction. */
    const answers = new Map<string, { final: string | null; last: string | null }>();
    try {
      const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
      for await (const line of lines) {
        if (line.includes('"user.message"')) {
          const prompt = parseUserPrompt(line);
          if (prompt?.agentMessageId) agentMessageIds.add(prompt.agentMessageId);
          else if (prompt && !prompts.has(prompt.interactionId)) {
            prompts.set(prompt.interactionId, { userMessage: capTurnText(prompt.content), assistantResponse: null });
          }
        } else if (line.includes('"assistant.message"')) {
          const reply = parseAssistantReply(line);
          if (!reply || (reply.originatingMessageId && agentMessageIds.has(reply.originatingMessageId))) continue;
          const answer = answers.get(reply.interactionId) ?? { final: null, last: null };
          answer.last = reply.content;
          if (!reply.requestsTools) answer.final = reply.content;
          answers.set(reply.interactionId, answer);
        }
      }
    } catch {
      return prompts;
    }
    for (const [interactionId, text] of prompts) {
      const answer = answers.get(interactionId);
      text.assistantResponse = capTurnText(answer?.final ?? answer?.last ?? null);
    }
    this.promptCache.set(sessionId, { stamp, prompts });
    return prompts;
  }

  /**
   * Every harness chat writes `session-state/<id>/events.jsonl` from its first
   * event. The Agent Host's own one-call helper conversations write none.
   */
  async hasSessionLog(sessionId: string): Promise<boolean> {
    if (!SAFE_SESSION_ID.test(sessionId)) return false;
    try {
      await fs.promises.access(path.join(this.sessionStateDir, sessionId, 'events.jsonl'));
      return true;
    } catch {
      return false;
    }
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
    this.promptCache.clear();
  }
}

type EventLine = {
  type?: unknown;
  data?: {
    interactionId?: unknown;
    messageId?: unknown;
    originatingMessageId?: unknown;
    content?: unknown;
    source?: unknown;
    toolRequests?: unknown;
  };
};

function parseEvent(line: string, type: string): EventLine['data'] | null {
  try {
    const event = JSON.parse(line) as EventLine;
    return event.type === type && event.data ? event.data : null;
  } catch {
    return null;
  }
}

/**
 * A prompt from an `events.jsonl` `user.message` line. Prompts sent by an agent
 * (subagent tasks carry a `source`) only report their message id, so replies to
 * them can be ignored.
 */
export function parseUserPrompt(line: string): { interactionId: string; content: string; agentMessageId?: string } | null {
  const data = parseEvent(line, 'user.message');
  if (!data || typeof data.interactionId !== 'string' || typeof data.content !== 'string') return null;
  if (data.source) {
    return typeof data.messageId === 'string'
      ? { interactionId: data.interactionId, content: '', agentMessageId: data.messageId }
      : null;
  }
  const content = data.content.trim();
  return content ? { interactionId: data.interactionId, content } : null;
}

/** Assistant text from an `events.jsonl` `assistant.message` line, if it has any. */
function parseAssistantReply(line: string): { interactionId: string; content: string; requestsTools: boolean; originatingMessageId: string | null } | null {
  const data = parseEvent(line, 'assistant.message');
  if (!data || typeof data.interactionId !== 'string' || typeof data.content !== 'string') return null;
  const content = data.content.trim();
  if (!content) return null;
  return {
    interactionId: data.interactionId,
    content,
    requestsTools: Array.isArray(data.toolRequests) && data.toolRequests.length > 0,
    originatingMessageId: typeof data.originatingMessageId === 'string' ? data.originatingMessageId : null,
  };
}

function toLabel(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > MAX_LABEL_CHARS ? flat.slice(0, MAX_LABEL_CHARS) + '…' : flat;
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
