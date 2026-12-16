import * as path from 'path';
import * as fs from 'fs';
import type { ISpanRepository, ITurnLabelProvider, IToolCallProvider, ICompactionSummaryProvider } from './interfaces.js';
import type { Span, SpanSource, ToolCallSpan } from '../domain/models.js';
import { extractAssistantText } from './assistantText.js';
import { openDatabase, type Database } from './sqlite.js';

const AGENT_TRACES_RELATIVE = 'globalStorage/github.copilot-chat/agent-traces.db';

/**
 * Agent Host (Copilot harness) trace DB, relative to VS Code's user-data root
 * (the parent of `User`). Written when `chat.agentHost.otel.dbSpanExporter.enabled` is on.
 */
const AGENT_HOST_TRACES_RELATIVE = 'agent-host/otel/agent-host-traces.db';

/**
 * Session id expression. The Agent Host leaves `chat_session_id` empty and
 * records the SDK session id as `conversation_id`, so it falls back to that.
 */
const SESSION_ID_SQL = 'COALESCE(s.chat_session_id, s.conversation_id)';

/**
 * One harness trace can cover a whole session, so the user prompt
 * (`github.copilot.interaction_id`) is used as the turn key in its place.
 */
const INTERACTION_ID_KEY = 'github.copilot.interaction_id';
const INTERACTION_TRACE_ID_SQL = 'COALESCE(ia.value, s.trace_id)';
const INTERACTION_JOIN_SQL = `
  LEFT JOIN span_attributes ia
    ON ia.span_id = s.span_id
    AND ia.key = '${INTERACTION_ID_KEY}'`;

/** How a source maps columns onto session and turn (trace) ids. */
interface IdColumns {
  sessionId: string;
  traceId: string;
  /** Extra joins the id expressions need. */
  joins: string;
  /** Extra selected columns (leading comma included). */
  extraSelect: string;
}

const CHAT_ID_COLUMNS: IdColumns = { sessionId: 's.chat_session_id', traceId: 's.trace_id', joins: '', extraSelect: '' };
const HARNESS_ID_COLUMNS: IdColumns = {
  sessionId: SESSION_ID_SQL,
  traceId: INTERACTION_TRACE_ID_SQL,
  joins: INTERACTION_JOIN_SQL,
  // Marks spans already keyed by interaction; the rest are keyed by time.
  extraSelect: ',\n    ia.value AS interactionId',
};

/** SELECT clause that aliases snake_case DB columns to camelCase Span fields. */
function spanSelectSql(ids: IdColumns): string {
  return `
  SELECT
    s.span_id AS spanId,
    ${ids.traceId} AS traceId,
    s.parent_span_id AS parentSpanId,
    s.operation_name AS operationName,
    s.agent_name AS agentName,
    s.request_model AS requestModel,
    s.response_model AS responseModel,
    s.input_tokens AS inputTokens,
    s.output_tokens AS outputTokens,
    s.cached_tokens AS cachedTokens,
    CAST(COALESCE(a.value, aw.value) AS INTEGER) AS cacheWriteTokens,
    COALESCE(s.reasoning_tokens, 0) AS reasoningTokens,
    s.start_time_ms AS startTimeMs,
    s.end_time_ms AS endTimeMs,
    s.ttft_ms AS ttftMs,
    ${ids.sessionId} AS chatSessionId,
    s.conversation_id AS conversationId,
    s.turn_index AS turnIndex,
    s.status_code AS statusCode,
    s.status_message AS statusMessage,
    s.tool_name AS toolName,
    CAST(mpt.value AS INTEGER) AS maxPromptTokens,
    CAST(COALESCE(aiu.value, caiu.value) AS INTEGER) AS reportedNanoAiu${ids.extraSelect}
  FROM spans s
  LEFT JOIN span_attributes a
    ON a.span_id = s.span_id
    AND a.key = 'gen_ai.usage.cache_creation.input_tokens'
  LEFT JOIN span_attributes aw
    ON aw.span_id = s.span_id
    AND aw.key = 'gen_ai.usage.cache_write.input_tokens'
  LEFT JOIN span_attributes aiu
    ON aiu.span_id = s.span_id
    AND aiu.key = 'github.copilot.nano_aiu'
  LEFT JOIN span_attributes caiu
    ON caiu.span_id = s.span_id
    AND caiu.key = 'copilot_chat.copilot_usage_nano_aiu'
  LEFT JOIN span_attributes mpt
    ON mpt.span_id = s.span_id
    AND mpt.key = 'copilot_chat.request.max_prompt_tokens'${ids.joins}
`;
}

/** Max characters of tool result kept to bound the webview payload. */
const MAX_TOOL_RESULT_CHARS = 4000;
/** Max characters of tool arguments kept (args are normally small JSON). */
const MAX_TOOL_ARGS_CHARS = 4000;
/**
 * Max characters of a compaction summary kept. Far larger than the tool caps:
 * the summary is the whole point of the row, it is fetched lazily one at a
 * time, and real ones run to tens of kilobytes.
 */
const MAX_COMPACTION_SUMMARY_CHARS = 100_000;

/**
 * SELECT for tool/function (execute_tool) spans. Extends the base span columns
 * with the captured call arguments and (capped) result from span_attributes.
 */
function toolSpanSelectSql(sessionIdSql: string): string {
  return `
  SELECT
    s.span_id AS spanId,
    s.trace_id AS traceId,
    s.parent_span_id AS parentSpanId,
    s.operation_name AS operationName,
    s.agent_name AS agentName,
    s.request_model AS requestModel,
    s.response_model AS responseModel,
    s.input_tokens AS inputTokens,
    s.output_tokens AS outputTokens,
    s.cached_tokens AS cachedTokens,
    0 AS cacheWriteTokens,
    COALESCE(s.reasoning_tokens, 0) AS reasoningTokens,
    s.start_time_ms AS startTimeMs,
    s.end_time_ms AS endTimeMs,
    s.ttft_ms AS ttftMs,
    ${sessionIdSql} AS chatSessionId,
    s.conversation_id AS conversationId,
    s.turn_index AS turnIndex,
    s.status_code AS statusCode,
    s.status_message AS statusMessage,
    s.tool_name AS toolName,
    NULL AS maxPromptTokens,
    substr(args.value, 1, ${MAX_TOOL_ARGS_CHARS}) AS toolArgs,
    substr(res.value, 1, ${MAX_TOOL_RESULT_CHARS}) AS toolResult
  FROM spans s
  LEFT JOIN span_attributes args
    ON args.span_id = s.span_id
    AND args.key = 'gen_ai.tool.call.arguments'
  LEFT JOIN span_attributes res
    ON res.span_id = s.span_id
    AND res.key = 'gen_ai.tool.call.result'
`;
}

/** Options for reading a trace DB other than the built-in Copilot Chat one. */
export interface AgentTracesRepositoryOptions {
  /** Absolute DB path; defaults to the built-in Copilot Chat `agent-traces.db`. */
  dbPath?: string;
  /** Tag applied to every span read; omitted for built-in Copilot Chat. */
  source?: SpanSource;
}

/** First model call of a user prompt (interaction) in a harness session. */
export interface InteractionStart {
  conversationId: string;
  interactionId: string;
  startTimeMs: number;
}

interface Interactable {
  spanId: string;
  traceId: string;
  conversationId: string | null;
  startTimeMs: number;
}

/** A row as read, possibly carrying its own interaction id (harness chat spans). */
type MaybeKeyed<T> = T & { interactionId?: string | null };

/** Keeps `IN (...)` lists well under SQLite's bound-parameter limit. */
const SQL_PARAM_CHUNK = 500;

/**
 * Set each span's traceId to the latest interaction of its conversation that
 * started at or before it. Spans before any interaction keep their trace id.
 */
export function assignInteractions<T extends Interactable>(spans: T[], starts: InteractionStart[]): T[] {
  const byConversation = new Map<string, InteractionStart[]>();
  for (const start of starts) {
    const list = byConversation.get(start.conversationId) ?? [];
    list.push(start);
    byConversation.set(start.conversationId, list);
  }
  for (const list of byConversation.values()) list.sort((a, b) => a.startTimeMs - b.startTimeMs);

  return spans.map(span => {
    const list = span.conversationId ? byConversation.get(span.conversationId) : undefined;
    if (!list) return span;
    let match: InteractionStart | null = null;
    for (const start of list) {
      if (start.startTimeMs > span.startTimeMs) break;
      match = start;
    }
    return match ? { ...span, traceId: match.interactionId } : span;
  });
}

/**
 * Reads token/span data from agent-traces.db (OpenTelemetry format).
 * Opens the database read-only; handles WAL via native SQLite.
 */
export class AgentTracesRepository implements ISpanRepository, ITurnLabelProvider, IToolCallProvider, ICompactionSummaryProvider {
  private db: Database | null = null;
  private readonly dbPath: string;
  private readonly source: SpanSource | undefined;
  private readonly ids: IdColumns;
  private readonly spanSelect: string;
  private readonly toolSpanSelect: string;

  /**
   * @param userDir Absolute path to VS Code's `User` directory
   *   (e.g. `%APPDATA%/Code/User`). Passing the resolved directory rather than
   *   assuming the `Code` product folder keeps Insiders/VSCodium working.
   */
  constructor(userDir: string, options: AgentTracesRepositoryOptions = {}) {
    this.dbPath = options.dbPath ?? path.join(userDir, AGENT_TRACES_RELATIVE);
    this.source = options.source;
    // Built-in Chat spans without a chat_session_id are background/inline
    // completions and must stay unattributed; only the harness falls back.
    this.ids = this.source === 'harness' ? HARNESS_ID_COLUMNS : CHAT_ID_COLUMNS;
    this.spanSelect = spanSelectSql(this.ids);
    this.toolSpanSelect = toolSpanSelectSql(this.ids.sessionId);
  }

  /** Repository for the Copilot harness (VS Code Agent Host) trace DB. */
  static forAgentHost(userDir: string): AgentTracesRepository {
    return new AgentTracesRepository(userDir, {
      dbPath: path.join(path.dirname(userDir), AGENT_HOST_TRACES_RELATIVE),
      source: 'harness',
    });
  }

  private tag(row: Span): Span {
    return this.source ? { ...row, source: this.source } : row;
  }

  /**
   * Key harness spans by the user prompt they ran under. Model calls normally
   * carry `github.copilot.interaction_id`; tool calls and compaction calls do
   * not. A session's prompts run one after another, so those belong to the
   * latest prompt started at or before them.
   */
  private async keyByInteraction<T extends Interactable>(db: Database, rows: MaybeKeyed<T>[]): Promise<T[]> {
    if (this.source !== 'harness') return rows;
    const unkeyed = rows.filter(r => !r.interactionId);
    const conversations = [...new Set(unkeyed.map(r => r.conversationId).filter((c): c is string => !!c))];
    const starts: InteractionStart[] = [];
    for (let i = 0; i < conversations.length; i += SQL_PARAM_CHUNK) {
      const chunk = conversations.slice(i, i + SQL_PARAM_CHUNK);
      starts.push(...await db.all<InteractionStart>(`
        SELECT s.conversation_id AS conversationId, ia.value AS interactionId, MIN(s.start_time_ms) AS startTimeMs
        FROM spans s
        JOIN span_attributes ia ON ia.span_id = s.span_id AND ia.key = '${INTERACTION_ID_KEY}'
        WHERE s.operation_name = 'chat'
          AND s.conversation_id IN (${chunk.map(() => '?').join(',')})
        GROUP BY s.conversation_id, ia.value
      `, chunk));
    }
    const rekeyed = new Map(assignInteractions(unkeyed, starts).map(r => [r.spanId, r]));
    return rows.map(row => {
      const { interactionId: _interactionId, ...span } = rekeyed.get(row.spanId) ?? row;
      return span as unknown as T;
    });
  }

  private async getDb(): Promise<Database> {
    if (!this.db) {
      this.db = await openDatabase(this.dbPath);
    }
    return this.db;
  }

  async hasChatSession(id: string): Promise<boolean> {
    if (!fs.existsSync(this.dbPath)) return false;
    const db = await this.getDb();
    return !!await db.get(`SELECT 1 FROM spans WHERE operation_name = 'chat'
      AND (chat_session_id = ? OR conversation_id = ?) LIMIT 1`, [id, id]);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const db = await this.getDb();
      return db !== null;
    } catch {
      return false;
    }
  }

  async getSpansForSession(sessionId: string): Promise<Span[]> {
    const db = await this.getDb();
    // Also include subagent spans that share a trace_id with the session's spans
    // but have a tool-call ID (toolu_/call_) as their chat_session_id.
    const sql = this.spanSelect + `
      WHERE s.operation_name = 'chat'
        AND (
          s.chat_session_id = ? OR s.conversation_id = ?
          OR (
            (s.chat_session_id LIKE 'toolu_%' OR s.chat_session_id LIKE 'call_%')
            AND s.trace_id IN (
              SELECT s2.trace_id FROM spans s2
              WHERE s2.operation_name = 'chat'
                AND (s2.chat_session_id = ? OR s2.conversation_id = ?)
            )
          )
        )
      ORDER BY s.start_time_ms ASC
    `;
    const rows = await db.all<MaybeKeyed<Span>>(sql, [sessionId, sessionId, sessionId, sessionId]);
    return (await this.keyByInteraction(db, rows)).map(normalizeTimestamps).filter(shouldIncludeChatSpan).map(s => this.tag(s));
  }

  /**
   * Get tool/function call spans (operation_name = 'execute_tool') for a
   * session, including those made by subagents that share the session's traces.
   */
  async getToolSpansForSession(sessionId: string): Promise<Span[]> {
    const db = await this.getDb();
    const sql = this.toolSpanSelect + `
      WHERE s.operation_name = 'execute_tool'
        AND (
          s.chat_session_id = ? OR s.conversation_id = ?
          OR s.trace_id IN (
            SELECT s2.trace_id FROM spans s2
            WHERE s2.operation_name = 'chat'
              AND (s2.chat_session_id = ? OR s2.conversation_id = ?)
          )
        )
      ORDER BY s.start_time_ms ASC
    `;
    const rows = await db.all<Span>(sql, [sessionId, sessionId, sessionId, sessionId]);
    return (await this.keyByInteraction(db, rows)).map(normalizeTimestamps).map(s => this.tag(s));
  }

  /**
   * Get every tool call since a timestamp, with just enough columns to bind each
   * one back to the model call that requested it (for cost attribution).
   */
  async getToolCallsSince(timestampMs: number): Promise<ToolCallSpan[]> {
    const db = await this.getDb();
    const sql = `
      SELECT
        s.span_id AS spanId,
        s.trace_id AS traceId,
        s.parent_span_id AS parentSpanId,
        s.tool_name AS toolName,
        ${this.ids.sessionId} AS chatSessionId,
        s.conversation_id AS conversationId,
        s.status_code AS statusCode,
        s.start_time_ms AS startTimeMs,
        s.end_time_ms AS endTimeMs
      FROM spans s
      WHERE s.operation_name = 'execute_tool'
        AND s.tool_name IS NOT NULL
        AND s.start_time_ms >= ?
      ORDER BY s.start_time_ms ASC
    `;
    // Wide lower bound so microsecond-based DBs still match; normalized below.
    const rawBound = Math.min(timestampMs, Math.floor(timestampMs / 1000));
    const rows = await db.all<ToolCallSpan>(sql, [rawBound]);
    return (await this.keyByInteraction(db, rows)).map(normalizeToolSpan).filter(t => t.startTimeMs >= timestampMs);
  }

  /**
   * Get user prompt labels for turns in a session.
   * Extracts the text from `copilot_chat.user_request` attribute on spans containing user prompts.
   * Returns a map of traceId → user prompt (first 50 chars). Turns Copilot started
   * itself after a terminal command finished are labelled with their raw
   * notification text so the domain layer can recognise them.
   */
  async getTurnLabels(sessionId: string): Promise<Map<string, string>> {
    const db = await this.getDb();
    const sql = `
      SELECT s.trace_id, a.value
      FROM spans s
      JOIN span_attributes a ON a.span_id = s.span_id AND a.key = 'copilot_chat.user_request'
      WHERE s.operation_name = 'chat'
        AND (s.chat_session_id = ? OR s.conversation_id = ?)
        AND s.chat_session_id NOT LIKE 'toolu_%'
        AND s.chat_session_id NOT LIKE 'call_%'
        AND (a.value LIKE '%<userRequest>%' OR a.value LIKE '%[Terminal %notification:%')
      ORDER BY s.start_time_ms ASC
    `;
    const rows = await db.all<{ trace_id: string; value: string }>(sql, [sessionId, sessionId]);
    const map = new Map<string, string>();
    for (const row of rows) {
      if (map.has(row.trace_id)) continue; // only first per trace
      const label = extractUserText(row.value);
      if (label) map.set(row.trace_id, label);
    }
    return map;
  }

  async getSpansSince(timestampMs: number): Promise<Span[]> {
    const db = await this.getDb();
    const sql = this.spanSelect + `
      WHERE s.operation_name = 'chat'
        AND s.start_time_ms >= ?
      ORDER BY s.start_time_ms ASC
    `;
    // Query with a wide lower bound so we still match rows even if the DB
    // stores microseconds. Normalization happens in JS below.
    const rawBound = Math.min(timestampMs, Math.floor(timestampMs / 1000));
    const rows = await db.all<MaybeKeyed<Span>>(sql, [rawBound]);
    const normalized = (await this.keyByInteraction(db, rows)).map(normalizeTimestamps).filter(shouldIncludeChatSpan).map(s => this.tag(s));
    // Final filter in ms-space after normalization.
    return normalized.filter(s => s.startTimeMs >= timestampMs);
  }

  async getRecentSessionSpans(limit: number): Promise<Map<string, Span[]>> {
    const db = await this.getDb();

    // First get the most recent session IDs.
    // Resolve subagent spans (chat_session_id LIKE 'toolu_%') to their parent session
    // via trace_id: all spans in a turn share trace_id, and the parent session's spans
    // have the real UUID as chat_session_id.
    const sessionsSql = `
      SELECT DISTINCT
        COALESCE(
          (SELECT s2.chat_session_id FROM spans s2
           WHERE s2.trace_id = s.trace_id
             AND s2.chat_session_id NOT LIKE 'toolu_%'
             AND s2.chat_session_id NOT LIKE 'call_%'
             AND s2.operation_name = 'chat'
           LIMIT 1),
          s.chat_session_id,
          s.conversation_id
        ) AS session_id,
        MAX(s.start_time_ms) AS last_activity
      FROM spans s
      WHERE s.operation_name = 'chat'
      GROUP BY session_id
      HAVING session_id IS NOT NULL
      ORDER BY last_activity DESC
      LIMIT ?
    `;
    const sessions = await db.all<{ session_id: string; last_activity: number }>(
      sessionsSql,
      [limit]
    );

    const result = new Map<string, Span[]>();
    for (const { session_id } of sessions) {
      const spans = await this.getSpansForSession(session_id);
      result.set(session_id, spans);
    }
    return result;
  }

  dispose(): void {
    this.db?.close();
    this.db = null;
  }
  /**
   * Get the summary text a conversation-compaction call produced.
   * Read on demand rather than with the span: these run to tens of kilobytes.
   */
  async getCompactionSummary(spanId: string): Promise<string | null> {
    const db = await this.getDb();
    // Selected whole: truncating the attribute would break the JSON it holds,
    // so the cap is applied to the extracted text instead.
    const sql = `
      SELECT a.value AS value
      FROM span_attributes a
      WHERE a.span_id = ?
        AND a.key = 'gen_ai.output.messages'
      LIMIT 1
    `;
    const row = await db.get<{ value: string }>(sql, [spanId]);
    if (!row?.value) return null;
    const text = extractAssistantText(row.value);
    if (text.length === 0) return null;
    return text.length > MAX_COMPACTION_SUMMARY_CHARS
      ? text.slice(0, MAX_COMPACTION_SUMMARY_CHARS) + '…'
      : text;
  }

  /**
   * Get repository URL for each session from span_attributes.
   * Queries the 'github.copilot.git.repository' attribute and groups by chat_session_id.
   * Returns a Map of sessionId → repository short name (e.g. "erviAI/cost-research").
   */
  async getSessionRepositories(): Promise<Map<string, string>> {
    const db = await this.getDb();
    const sql = `
      SELECT
        COALESCE(sa_sess.value, s.chat_session_id) AS session_id,
        sa_repo.value AS repo_url
      FROM span_attributes sa_repo
      JOIN spans s ON s.span_id = sa_repo.span_id
      LEFT JOIN span_attributes sa_sess
        ON sa_sess.span_id = s.span_id
        AND sa_sess.key = 'copilot_chat.chat_session_id'
      WHERE sa_repo.key = 'github.copilot.git.repository'
        AND s.operation_name = 'chat'
      GROUP BY session_id
    `;
    const rows = await db.all<{ session_id: string; repo_url: string }>(sql, []);
    const map = new Map<string, string>();
    for (const row of rows) {
      if (!row.session_id || !row.repo_url) continue;
      map.set(row.session_id, repoUrlToShortName(row.repo_url));
    }
    return map;
  }
}

/**
 * Defensive timestamp normalization.
 *
 * Copilot's agent-traces.db column is documented as epoch-ms, but some
 * builds emit microseconds. Detect by magnitude: anything more than ~100x
 * current epoch-ms is treated as microseconds and divided by 1000.
 */
function normalizeTimestamps(span: Span): Span {
  const nowMs = Date.now();
  const threshold = nowMs * 100;
  if (span.startTimeMs > threshold || span.endTimeMs > threshold) {
    return {
      ...span,
      startTimeMs: Math.floor(span.startTimeMs / 1000),
      endTimeMs: Math.floor(span.endTimeMs / 1000),
    };
  }
  return span;
}

/** Same microsecond normalization as {@link normalizeTimestamps}, for tool spans. */
function normalizeToolSpan(span: ToolCallSpan): ToolCallSpan {
  const threshold = Date.now() * 100;
  if (span.startTimeMs > threshold || span.endTimeMs > threshold) {
    return {
      ...span,
      startTimeMs: Math.floor(span.startTimeMs / 1000),
      endTimeMs: Math.floor(span.endTimeMs / 1000),
    };
  }
  return span;
}

/**
 * Copilot may emit a terminal canceled `chat` span after a request aborts.
 * Those rows have no response model and no token usage, but would otherwise
 * inflate the UI with a zero-cost phantom call for the request model.
 */
export function shouldIncludeChatSpan(span: Span): boolean {
  const statusMessage = span.statusMessage?.trim().toLowerCase() ?? '';
  const isCanceled = statusMessage.startsWith('cancel');
  const hasResponseModel = Boolean(span.responseModel);
  const hasUsage =
    span.inputTokens > 0 ||
    span.outputTokens > 0 ||
    span.cachedTokens > 0 ||
    (span.cacheWriteTokens ?? 0) > 0;

  return !isCanceled || hasResponseModel || hasUsage;
}

const MAX_LABEL_LENGTH = 50;

/**
 * Terminal notifications keep a longer label: the status sentence ("command
 * completed with exit code 1") sits behind a 36-char terminal id and would be
 * cut off at the normal label length.
 */
const MAX_NOTIFICATION_LABEL_LENGTH = 120;

/** Head of the synthetic message Copilot sends itself when a terminal command finishes. */
const TERMINAL_NOTIFICATION_HEAD = /^\s*\[Terminal\s+[\w-]{6,}\s+notification:/;

/**
 * Extract user-visible text from `copilot_chat.user_request` JSON value.
 * Format is a JSON array of content blocks: [{"type":"text","text":"..."}]
 * The user's actual message is wrapped in <userRequest>...</userRequest> tags.
 * Automatic terminal follow-ups carry no such wrapper; they are the trailing
 * text block instead.
 */
export function extractUserText(raw: string): string | null {
  try {
    const blocks = JSON.parse(raw);
    if (!Array.isArray(blocks)) return null;
    let notification: string | null = null;
    for (const block of blocks) {
      if (!block.text || typeof block.text !== 'string') continue;
      // Skip tool_result blocks
      if (block.type === 'tool_result') continue;
      // Extract text from <userRequest> tags
      const match = block.text.match(/<userRequest>\s*([\s\S]*?)\s*<\/userRequest>/);
      if (match) {
        const text = match[1].trim();
        if (text.length === 0) continue;
        return text.length > MAX_LABEL_LENGTH ? text.slice(0, MAX_LABEL_LENGTH) + '…' : text;
      }
      // Earlier turns are replayed as history, so keep the last notification seen.
      if (TERMINAL_NOTIFICATION_HEAD.test(block.text)) {
        notification = block.text.slice(0, MAX_NOTIFICATION_LABEL_LENGTH);
      }
    }
    return notification;
  } catch { /* invalid JSON, skip */ }
  return null;
}

/**
 * Convert a git remote URL to a short "owner/repo" name.
 * Handles: https://github.com/owner/repo.git, git@github.com:owner/repo.git
 */
function repoUrlToShortName(url: string): string {
  // Strip trailing .git
  const cleaned = url.replace(/\.git$/, '');
  // HTTPS: https://github.com/owner/repo
  const httpsMatch = cleaned.match(/github\.com\/([^/]+\/[^/]+)$/);
  if (httpsMatch) return httpsMatch[1];
  // SSH: git@github.com:owner/repo
  const sshMatch = cleaned.match(/github\.com:([^/]+\/[^/]+)$/);
  if (sshMatch) return sshMatch[1];
  // Fallback: last two path segments
  const parts = cleaned.split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : cleaned;
}
