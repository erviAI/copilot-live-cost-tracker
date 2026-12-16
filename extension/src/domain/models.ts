/**
 * Domain models for Copilot Live Cost & Token Tracker.
 * All types are plain data structures — no behavior.
 */

/**
 * Where a span was recorded. Absent means built-in Copilot Chat
 * (`agent-traces.db`); `harness` is the Copilot harness / VS Code Agent Host.
 * CLI and App records are usage evidence, not OpenTelemetry spans.
 */
export type SpanSource = 'harness' | 'cli' | 'app';

/** Raw span data from agent-traces.db */
export interface Span {
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  operationName: string;
  agentName: string | null;
  requestModel: string | null;
  responseModel: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /**
   * Tokens written to the prompt cache, or null when the provider did not
   * report them at all (some models bill cache writes but omit the field).
   * A reported 0 and an absent value are billed differently — see
   * {@link CostCalculator.resolveCacheWriteTokens}.
   */
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  startTimeMs: number;
  endTimeMs: number;
  ttftMs: number | null;
  chatSessionId: string | null;
  conversationId: string | null;
  turnIndex: number | null;
  statusCode: number;
  statusMessage: string | null;
  toolName: string | null;
  /**
   * The prompt-token budget the request was issued with
   * (`copilot_chat.request.max_prompt_tokens`), or null when the attribute is
   * absent. Reveals which context window the model picker was set to, which
   * distinguishes a default-context request from an extended (long context)
   * one — the model identifier itself is identical for both.
   */
  maxPromptTokens: number | null;
  /** Tool call arguments (JSON), populated only for execute_tool spans. */
  toolArgs?: string | null;
  /** Tool call result/output, populated only for execute_tool spans (capped). */
  toolResult?: string | null;
  /** Recording source; absent for built-in Copilot Chat. */
  source?: SpanSource;
  sdkInteractionId?: string | null;
  sdkRequestId?: string;
  sdkTrace?: SdkTrace;
  sdkAgentId?: string | null;
  sdkTools?: ToolCallSpan[];
  /**
   * AI credits Copilot reported for this call, in nano-AIU
   * (`github.copilot.nano_aiu` / `copilot_chat.copilot_usage_nano_aiu`).
   * Null or absent when the call carried no credit figure.
   */
  reportedNanoAiu?: number | null;
}

/**
 * What Copilot itself reported for a set of calls, as opposed to the cost this
 * extension estimates from token counts and published rates.
 */
export interface ReportedCost {
  /** USD, at GitHub's one US cent per AI credit. */
  cost: number;
  /** True when some priced calls carried no credit figure, so `cost` understates spend. */
  partial: boolean;
}

/** Full user/assistant text for a single turn (from session-store.db). */
export interface TurnText {
  userMessage: string | null;
  assistantResponse: string | null;
}

/** Per-model token and cost aggregate */
export interface ModelCost {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  freshInputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  outputCost: number;
  totalCost: number;
  /** True when costs were derived from estimated (family-inferred) pricing. */
  estimated?: boolean;
  /** True when no pricing could be resolved at all — cost is reported as $0 but is unknown. */
  unpriced?: boolean;
}

/** Aggregated cost data for a time period */
export interface PeriodCost {
  totalCost: number;
  modelTurns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  byModel: ModelCost[];
  byWorkspace: WorkspaceCost[];
  /** Tool-call distribution; absent when agent-traces.db is unavailable. */
  byTool?: ToolUsageStat[];
  /** Conversation-compaction share of this period; absent when there was none. */
  compaction?: CompactionCost;
  /** Cost Copilot reported for these calls; absent when none reported credits. */
  reported?: ReportedCost;
}

/**
 * Cost of the conversation-compaction (`/compact`) calls within a period.
 *
 * The `orphan*` subset covers calls Copilot emits with no chat session id at
 * all. Those cannot appear in the session list, so they are why a period total
 * can exceed the sum of the sessions listed under it.
 */
export interface CompactionCost {
  calls: number;
  totalCost: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  orphanCalls: number;
  orphanCost: number;
}

/** A single conversation-compaction model call, for the dashboard's list view. */
export interface CompactionCall {
  spanId: string;
  traceId: string;
  startTimeMs: number;
  endTimeMs: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalCost: number;
  /** Null when Copilot emitted the call without a chat session id. */
  sessionId: string | null;
  sessionTitle: string | null;
  /** True when the request errored or was aborted (OTel status_code = 2). */
  failed: boolean;
}

/** Aggregated usage of a single tool over some scope (range, session, turn). */
export interface ToolUsageStat {
  toolName: string;
  calls: number;
  /** Calls that ended with OTel status_code = 2. */
  errors: number;
  totalDurationMs: number;
  /**
   * Cost attributed to this tool: the cost of the model call that requested it,
   * split evenly when a single call requested several tools. Tool calls that
   * cannot be tied to a model call contribute 0.
   */
  totalCost: number;
}

/**
 * Lightweight `execute_tool` span used for range-wide aggregation. Carries just
 * enough to bind a tool back to the model call that requested it.
 */
export interface ToolCallSpan {
  sdkToolId?: string;
  sdkTrace?: SdkTrace;
  requestedBySpanId?: string;
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  toolName: string;
  chatSessionId: string | null;
  conversationId: string | null;
  statusCode: number;
  startTimeMs: number;
  endTimeMs: number;
}

/** Session summary for the recent sessions list */
export interface SessionInfo {
  sessionId: string;
  title: string;
  model: string | null;
  agentName: string | null;
  workspace: string | null;
  startedAt: number;
  endedAt: number;
  totalCost: number;
  modelTurns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  byModel: ModelCost[];
  /** Tool-call distribution for this session; absent when tool data is unavailable. */
  byTool?: ToolUsageStat[];
  /** Recording source; absent for built-in Copilot Chat. */
  source?: SpanSource;
  /** Cost Copilot reported for this session; absent when none reported credits. */
  reported?: ReportedCost;
}

/** Daily bucket for the 7-day chart */
export interface DailyBucket {
  date: string; // YYYY-MM-DD
  dayLabel: string; // e.g. "Mon", "Tue"
  totalCost: number;
  modelTurns: number;
}

/** Status of the cost data source */
export interface DataSourceStatus {
  source: 'agent-traces' | 'debug-logs' | 'sdk' | 'none';
  agentTracesAvailable: boolean;
  message?: string;
}

/** Complete dashboard state sent to the webview */
export interface DashboardData {
  today: PeriodCost;
  thisWeek: PeriodCost;
  currentSession: PeriodCost & {
    sessionId: string | null;
    title: string | null;
    agentName: string | null;
    workspace: string | null;
    latestSpanTimeMs: number | null;
    spanCount: number;
    /**
     * Live context weight: the total prompt size (input tokens, which already
     * include any cached tokens) of the most recent turn in the active session.
     * Approximates how many tokens are currently being sent to the model on
     * each turn. 0 when no active session.
     */
    contextWeightTokens: number;
  };
  last7Days: DailyBucket[];
  recentSessions: SessionInfo[];
  /** Conversation-compaction calls in the poll window; absent when there were none. */
  compactionCalls?: CompactionCall[];
  updatedAt: string; // ISO timestamp
  dataSourceStatus?: DataSourceStatus;
  /**
   * True while session titles are still being resolved from disk. Sessions are
   * shown with fallback names until the follow-up update arrives.
   */
  titlesPending?: boolean;
}

/** Budget threshold configuration */
export interface BudgetThresholds {
  session: { warning: number; limit: number };
  daily: { warning: number; limit: number };
  weekly: { warning: number; limit: number };
}

/** Budget alert state */
export interface BudgetState {
  sessionLevel: 'ok' | 'warning' | 'limit';
  dailyLevel: 'ok' | 'warning' | 'limit';
  weeklyLevel: 'ok' | 'warning' | 'limit';
}

/** Optional native metadata; never replaces the interaction or accounting IDs. */
export interface SdkTrace {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  durationMs: number;
  agentSpanId?: string;
  subagent?: boolean;
}

/** Individual span detail within a turn */
export interface SpanDetail {
  sdkTrace?: SdkTrace;
  spanId: string;
  traceId: string;
  agentName: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number | null;
  totalCost: number;
  durationMs: number;
  /**
   * Output tokens per second of call duration. Null when it can't be measured
   * exactly: no output, no duration, tool data unavailable, or a tool ran
   * during the call.
   */
  tokensPerSec?: number | null;
  startTimeMs: number;
  operationName: string | null;
  toolName: string | null;
  /** Tool / function calls this model call requested (bound by agent + time order). */
  toolCalls?: ToolCall[];
  /** Assistant text this call produced, from the debug log's `agent_response` record. */
  responseText?: string | null;
}

/**
 * Where a turn came from. `auto-terminal` turns are injected by Copilot when a
 * background terminal command finishes — they cost money but nobody typed them.
 */
export type TurnOrigin = 'user' | 'auto-terminal' | 'subagent' | 'unknown';

/** Per-turn cost breakdown for session detail view */
export interface TurnCost {
  turnIndex: number;
  traceId: string;
  label: string | null;
  /** Absent for turns aggregated before origin classification existed. */
  origin?: TurnOrigin;
  /** Readable stand-in for `label` when the raw prompt text is machine-generated. */
  displayLabel?: string | null;
  agentName: string | null;
  model: string | null;
  startTimeMs: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalCost: number;
  durationMs: number;
  spans: SpanDetail[];
  /** Cost Copilot reported for this turn; absent when none reported credits. */
  reported?: ReportedCost;
  /** Subagent calls nested within this turn */
  children?: TurnCost[];
  /** Tool / function calls made while handling this turn */
  toolCalls?: ToolCall[];
  /** Total tool calls in this turn, including those bound to model calls and subagents. */
  toolCallCount?: number;
  /** Tool-call distribution for this turn. */
  byTool?: ToolUsageStat[];
  /** Full user prompt text for this turn (from session-store.db), if available. */
  promptText?: string | null;
  /** Final assistant response text for this turn (from session-store.db), if available. */
  responseText?: string | null;
}

/** A tool / function invocation within a turn (operation_name = 'execute_tool'). */
export interface ToolCall {
  sdkTrace?: SdkTrace;
  requestedBySpanId?: string;
  spanId: string;
  traceId: string;
  /** Span id of the owning agent (invoke_agent); used to bind tools to model calls. */
  parentSpanId: string | null;
  toolName: string;
  operationName: string;
  agentName: string | null;
  startTimeMs: number;
  durationMs: number;
  status: 'ok' | 'error';
  /**
   * Share of the requesting model call's cost attributed to this tool call.
   * Absent when the call could not be bound to a model call.
   */
  cost?: number;
  /** Tool call arguments (JSON string) as captured by Copilot, if available. */
  args?: string | null;
  /** Tool call result/output (capped), if available. */
  result?: string | null;
  /** Error/status message when the tool call failed (status === 'error'). */
  statusMessage?: string | null;
}

/** Per-model breakdown with rate and cache hit stats */
export interface ModelDetailBreakdown extends ModelCost {
  avgDurationMs: number;
  /** Output tokens per second over measurable calls only (see SpanDetail.tokensPerSec); null when none. */
  rateTokensPerSec: number | null;
  cacheHitPct: number;
}

/** Full session detail data returned on expand */
export interface SessionDetailData {
  sdkTraceStatus?: string;
  sessionId: string;
  turns: TurnCost[];
  byModel: ModelDetailBreakdown[];
  /** Tool-call distribution across the whole session. */
  byTool?: ToolUsageStat[];
  totalCost: number;
  totalLlmCalls: number;
  /** Cost Copilot reported for this session; absent when none reported credits. */
  reported?: ReportedCost;
  /**
   * True when this detail was reconstructed from persisted history because the
   * live per-turn spans are no longer in agent-traces.db (the DB was cleaned).
   * In that case `turns` is empty and only the per-model breakdown is available.
   */
  historic?: boolean;
  /** SDK usage records are not OpenTelemetry traces. */
  usageOnly?: boolean;
}

/** A single user prompt across recent sessions, with its session context. */
export interface RecentPrompt extends TurnCost {
  sdkTraceStatus?: string;
  sessionId: string;
  sessionTitle: string;
}

/** Pricing rates for a model (all per 1M tokens) */
export interface ModelPricing {
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number;
  /**
   * Overflow rates for models GitHub prices in two tiers. Requests whose input
   * exceeds `thresholdTokens` bill entirely at these rates instead of the
   * default ones. Absent for models with flat pricing (all Anthropic models,
   * and any model listed as "Not applicable" in the published table).
   */
  longContext?: LongContextPricing;
  /**
   * True when these rates were inferred from a related model family rather than
   * matched exactly (e.g. a newly launched version not yet in the pricing table).
   * Costs derived from estimated pricing should be surfaced as tentative.
   */
  estimated?: boolean;
}

/** Overflow ("Long context") tier rates and the input-token threshold that activates them. */
export interface LongContextPricing {
  /** Requests with more input tokens than this bill at the rates below. */
  thresholdTokens: number;
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number;
}

// --- Cost History Persistence Types ---

/** Per-model subset stored in history files */
export interface ModelCostSnapshot {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalCost: number;
}

/** Per-workspace breakdown in daily aggregate */
export interface WorkspaceCost {
  workspace: string;
  totalCost: number;
  modelTurns: number;
  sessionCount: number;
}

/** Per-session snapshot stored in current.json (today's sessions) */
export interface SessionSnapshot {
  source?: SpanSource;
  sessionId: string;
  title: string | null;
  workspace: string | null;
  totalCost: number;
  modelTurns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  byModel: ModelCostSnapshot[];
  /** Optional for back-compat with history files written before tool tracking. */
  byTool?: ToolUsageStat[];
  startedAt: number;
  endedAt: number;
}

/** The current day's data (current.json) */
export interface CurrentDayData {
  date: string; // YYYY-MM-DD
  lastUpdatedAt: string; // ISO timestamp
  sessions: SessionSnapshot[];
}

/** Rolled-up daily aggregate (daily/YYYY-MM-DD.json) */
export interface DailyAggregate {
  date: string; // YYYY-MM-DD
  totalCost: number;
  modelTurns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  byModel: ModelCostSnapshot[];
  byWorkspace: WorkspaceCost[];
  /** Optional for back-compat with history files written before tool tracking. */
  byTool?: ToolUsageStat[];
  sessionCount: number;
  /**
   * Per-session snapshots for this day. Retained so historic sessions can still
   * show a per-model breakdown after their spans are purged from agent-traces.db.
   * Optional for backward-compatibility with daily files written before this field.
   */
  sessions?: SessionSnapshot[];
}

/** Preset windows for the global date-range filter. */
export type RangePreset = '7d' | '30d' | '90d';

/** A single day's cost/turns within a range summary. */
export interface RangeDailyPoint {
  date: string; // YYYY-MM-DD
  totalCost: number;
  modelTurns: number;
}

/**
 * Aggregated cost over a selected date range, combining persisted daily history
 * with today's live snapshot. Token breakdown is summed across the window.
 */
export interface RangeSummary {
  preset: RangePreset;
  days: number;
  startDate: string; // YYYY-MM-DD (inclusive)
  endDate: string; // YYYY-MM-DD (inclusive, = today)
  totalCost: number;
  modelTurns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  byModel: ModelCostSnapshot[];
  /** Tool-call distribution summed across the window. */
  byTool: ToolUsageStat[];
  daily: RangeDailyPoint[];
  /** Number of days in the window that actually had recorded data. */
  daysWithData: number;
}
