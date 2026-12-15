/**
 * Per-call timeline of one Copilot harness session, built from its
 * `events.jsonl`. Plain data only (no Node APIs) so the webview can import the
 * types. It carries no prompt, response, summary or subagent task text.
 *
 * Costs are Copilot's reported credits in USD. Times are epoch milliseconds.
 */

/** Cost in USD split by token type, from the `tokenDetails` Copilot reported with each call. */
export interface TokenCost {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Part of the reported total that the token details do not explain (normally 0). */
  other: number;
}

/** Cache write cost of the session's own calls, by what made the call write. */
export interface CacheWriteCauses {
  /** First call of the session or fork: nothing to read yet. */
  start: number;
  /** New content each turn adds to the end of the prompt. */
  growth: number;
  /** First call after an applied compaction: the summary replaced the history. */
  compaction: number;
  /** First call after the previous call's cache expired. */
  expiry: number;
  /** First call after a model switch, or a mode switch or instruction update that rebuilt the prompt. */
  rebuilt: number;
}

/** One main-agent model call (one `session.usage_record` from the conversation agent). */
export interface TimelineCall {
  /** 1-based position in the log, parent calls of a fork included. */
  n: number;
  /** Copied from the parent session before the last fork; left out of every total. */
  parent: boolean;
  /** Interaction id of the prompt this call answers (the prompt row's key), when known. */
  turnId: string | null;
  /** Request start: the record's timestamp minus its duration. */
  at: number;
  end: number;
  /** `interactive`, `plan` or `autopilot`. */
  mode: string;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Input neither read from nor written to the cache. */
  uncached: number;
  output: number;
  /** This call's own cost. */
  usd: number;
  /** This call's own cost by token type. */
  usdBy: TokenCost;
  /** Subagent calls that finished since the previous main call. */
  subagentUsd: number;
  /** Compaction summaries that finished since the previous main call. */
  compactionUsd: number;
  /** Cost in Copilot's running total that no logged call accounts for, first seen since the previous main call. */
  outsideUsd: number;
  /** Running total through this call: from the first own call, or from the first call for parent calls. */
  cumUsd: number;
  /** Context limit (`maxPromptTokens`), when reported. */
  limit: number | null;
  durationSec: number;
  /** Seconds since the previous main call ended. */
  idleSec: number;
  /** Seconds since the previous main call started. */
  intervalSec: number;
  /** Prompt-cache lifetime the provider gave this call. */
  ttlSec: number | null;
  /** Seconds left on the previous call's cache when this call started (negative once expired). */
  ttlLeftSec: number | null;
  /** The previous main call's cache had expired before this call started. */
  cacheExpired: boolean;
}

/** How a mode switch affected the prompt cache, judged on the first call after it. */
export interface ModeSwitchVerdict {
  kind: 'kept' | 'rebuilt' | 'expired';
  /** Cache read of the first call after the switch over the previous call's input. */
  share: number;
}

interface MarkerBase {
  /** The call the marker is drawn at: the first main call after the event. */
  call: number;
  /** Happened after the last main call; drawn at the end of the chart. */
  after?: boolean;
  at: number;
}

export interface PromptMarker extends MarkerBase {
  type: 'prompt';
  /** Prompt number, counted from the start of the session or from the last fork. */
  index: number;
  mode: string;
  /** Sent while the agent was still working; it joined the running turn (same interaction id). */
  steered?: boolean;
}

export interface ModeMarker extends MarkerBase {
  type: 'mode';
  from: string | null;
  to: string;
  verdict: ModeSwitchVerdict | null;
}

export interface ModelMarker extends MarkerBase {
  type: 'model';
  from: string;
  to: string;
}

export interface CompactionMarker extends MarkerBase {
  type: 'compact';
  /** `/compact` typed by the user (the start event has no trigger). */
  manual: boolean;
  tokensBefore: number | null;
  tokensAfter: number | null;
  limit: number | null;
  /** Applied. A cancelled or failed attempt left the context as it was. */
  ok: boolean;
  /** Copilot's outcome, such as `applied` or `cancelled`. */
  outcome: string | null;
  usd: number;
  input: number | null;
  cacheRead: number | null;
}

export interface RebuildMarker extends MarkerBase {
  type: 'rebuild';
  reason: string | null;
}

export interface ForkMarker extends MarkerBase {
  type: 'fork';
  /** First 8 characters of the parent session id, when the message names it. */
  parent: string | null;
}

export interface ExpiredMarker extends MarkerBase {
  type: 'expired';
  idleSec: number;
  intervalSec: number;
  prevDurationSec: number;
  /** TTL of the previous call's cache. */
  ttlSec: number | null;
  /** Prefix written again that would have been read had the cache lived (same model only). */
  rewritten: number;
  /** Estimate: rewritten tokens × (cache write price − cache read price). */
  extraUsd: number;
}

export interface OutsideMarker extends MarkerBase {
  type: 'outside';
  usd: number;
}

export type TimelineMarker =
  | PromptMarker
  | ModeMarker
  | ModelMarker
  | CompactionMarker
  | RebuildMarker
  | ForkMarker
  | ExpiredMarker
  | OutsideMarker;

/** One subagent run: the calls of one `agentId`. */
export interface TimelineRun {
  agent: string;
  label: string | null;
  model: string | null;
  /** `sync` or `background`. */
  exec: string;
  /** Mode when the run started. */
  mode: string;
  /** Main call whose tool call spawned the run. */
  spawnCall: number;
  /** Last main call that received this run's cost. */
  endCall: number;
  durationSec: number | null;
  status: 'running' | 'done' | 'failed';
  parent: boolean;
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  usd: number;
}

/** Subagent runs grouped by agent name (own runs only). */
export interface TimelineAgentTotal {
  agent: string;
  runs: number;
  calls: number;
  input: number;
  cacheRead: number;
  output: number;
  usd: number;
  /** Cost of runs started in plan mode. */
  planUsd: number;
  models: string[];
}

/** Totals over the session's own calls (a fork's parent calls are left out). */
export interface TimelineSummary {
  calls: number;
  /** Turns: prompts that started one. */
  prompts: number;
  /** Prompts sent while the agent was working, which joined a running turn. */
  steered: number;
  /** Compaction summary calls that reported token usage. */
  summaryCalls: number;
  models: string[];
  /** Modes in the order they were used. */
  modes: string[];
  /** Everything Copilot charged for this session, as far as the log shows. */
  usd: number;
  /** Logged usage records and compactions. */
  loggedUsd: number;
  subagentUsd: number;
  compactionUsd: number;
  outsideUsd: number;
  /** Cost after the last main call (subagents still running, a compaction that just finished). */
  pendingUsd: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Cost of the main-agent calls by token type (subagents and compactions are separate). */
  callCost: TokenCost;
  writeCauses: CacheWriteCauses;
  peakContext: number;
  compactions: number;
  cacheExpiries: number;
  expiryRewritten: number;
  expiryExtraUsd: number;
  /** Distinct cache TTLs seen, in seconds. */
  ttlSec: number[];
  subagents: TimelineAgentTotal[];
}

export interface TimelineFork {
  /** Number of parent calls: calls 1..forkAt are copies. */
  forkAt: number;
  parent: string | null;
  /** How many `Forked from` events the log has (a fork of a fork has more). */
  depth: number;
  parentUsd: number;
}

/** The last checkpoint of Copilot's running total after the fork, against the logged calls. */
export interface TimelineCheckpoint {
  at: number;
  /** Copilot's own total for this session at the checkpoint. */
  copilotUsd: number;
  /** Own logged calls and compactions before the checkpoint. */
  loggedUsd: number;
  /** `copilotUsd − loggedUsd`; positive values are counted as cost outside the log. */
  driftUsd: number;
  /** Own main calls after the checkpoint. */
  callsAfter: number;
}

export interface SessionTimeline {
  sessionId: string;
  /** Changes whenever the timeline does; cheap to compare. */
  signature: string;
  calls: TimelineCall[];
  markers: TimelineMarker[];
  runs: TimelineRun[];
  summary: TimelineSummary;
  fork: TimelineFork | null;
  checkpoint: TimelineCheckpoint | null;
  /** USD per 1M tokens, per model and token type (`input`, `cache_read`, …), as reported by Copilot. */
  rates: Record<string, Record<string, number>>;
}
