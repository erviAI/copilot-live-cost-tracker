import type { Span, ToolCallSpan, TurnText } from '../domain/models.js';
import type { SessionTimeline } from '../domain/sessionTimeline.js';

/**
 * Interface for accessing token/span data from agent-traces.db.
 * Single Responsibility: only data retrieval, no cost calculation.
 */
export interface ISpanRepository {
  /** Get all LLM spans for a specific session */
  getSpansForSession(sessionId: string): Promise<Span[]>;

  /** Get all LLM spans since a given timestamp */
  getSpansSince(timestampMs: number): Promise<Span[]>;

  /** Get aggregated span data grouped by session, ordered by most recent */
  getRecentSessionSpans(limit: number): Promise<Map<string, Span[]>>;

  /** Check if the database is accessible */
  isAvailable(): Promise<boolean>;

  /** Clean up resources */
  dispose(): void;
}

/**
 * Optional capability for span sources that can resolve per-turn labels.
 * Kept separate from {@link ISpanRepository} so implementations that cannot
 * provide turn labels (e.g. the debug-logs fallback) are not forced to.
 */
export interface ITurnLabelProvider {
  /** Resolve trace-id → human-readable turn label for a session. */
  getTurnLabels(sessionId: string): Promise<Map<string, string>>;
}

/**
 * Optional capability for span sources that can resolve tool/function call
 * spans (operation_name = 'execute_tool') for a session. Kept separate from
 * {@link ISpanRepository} so token-only sources are not forced to implement it.
 */
export interface IToolCallProvider {
  /** Get tool/function call spans for a session. */
  getToolSpansForSession(sessionId: string): Promise<Span[]>;

  /**
   * Get every tool call since a timestamp, with enough detail to attribute the
   * requesting model call's cost across the tools it invoked.
   */
  getToolCallsSince(timestampMs: number): Promise<ToolCallSpan[]>;
}

/** Whether a session has a chat log on disk, i.e. a conversation the user could open. */
export interface ISessionLogProbe {
  hasSessionLog(sessionId: string): Promise<boolean>;
}

/**
 * Optional capability for sources that can resolve full per-turn text
 * (user prompt + assistant response) from session-store.db. Kept separate from
 * {@link ISessionTitleResolver} so title-only sources are not forced to implement it.
 */
export interface ITurnTextProvider {
  /**
   * Resolve turn → full user/assistant text for a session. Keys are the turn
   * index (built-in Chat) or the turn's trace id (Copilot harness interactions).
   */
  getTurnTexts(sessionId: string): Promise<Map<number | string, TurnText>>;
}

/**
 * Optional capability for sources that can resolve the assistant text produced
 * by an individual model call. Copilot's `main.jsonl` debug log records an
 * `agent_response` event per call, keyed to the LLM span that produced it —
 * finer-grained than session-store.db, which only stores one blob per turn.
 */
export interface ISpanResponseProvider {
  /** Resolve LLM span id → assistant text produced by that call. */
  getSpanResponses(sessionId: string): Promise<Map<string, string>>;
}

/**
 * Optional capability for sources that can resolve the summary produced by a
 * conversation-compaction call. Only agent-traces.db carries this: Copilot
 * writes no debug-log record for the `-full` compaction variant.
 */
export interface ICompactionSummaryProvider {
  /** Resolve a compaction span id → the summary text it produced. */
  getCompactionSummary(spanId: string): Promise<string | null>;
}

/**
 * Optional capability for sources that can build a per-call timeline of a
 * session (tokens, prompt cache, cost, mode and model switches) for the
 * session view's token story.
 */
export interface ISessionTimelineProvider {
  /** The session's timeline, or null when it has no readable log or no calls. */
  getSessionTimeline(sessionId: string): Promise<SessionTimeline | null>;
}

/**
 * Interface for resolving session display titles from state.vscdb.
 */
export interface ISessionTitleResolver {
  /** Resolve a session ID to its user-visible title */
  getTitle(sessionId: string): Promise<string | null>;

  /** Get all known session titles */
  getAllTitles(): Promise<Map<string, string>>;

  /** Get workspace name for each session (sessionId → workspace folder name) */
  getAllWorkspaces(): Promise<Map<string, string>>;

  /** Invalidate any cached titles so they are re-fetched on next call */
  invalidateCache(): void;

  /** Check if the database is accessible */
  isAvailable(): Promise<boolean>;

  dispose(): void;
}
