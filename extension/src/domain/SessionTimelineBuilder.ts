import { USD_PER_NANO_AIU } from './Aggregator.js';
import type {
  CacheWriteCauses,
  ExpiredMarker,
  ModeMarker,
  SessionTimeline,
  TimelineAgentTotal,
  TimelineCall,
  TimelineCheckpoint,
  TimelineMarker,
  TimelineRun,
  TimelineSummary,
  TokenCost,
} from './sessionTimeline.js';

/** `events.jsonl` event types the builder reads; every other line can be skipped unparsed. */
export const TIMELINE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'assistant.turn_start',
  'session.mode_changed',
  'session.model_change',
  'user.message',
  'session.compaction_start',
  'session.compaction_complete',
  'instruction.update_delivery',
  'instruction.update',
  'session.info',
  'subagent.started',
  'subagent.completed',
  'subagent.failed',
  'session.usage_checkpoint',
  'session.usage_record',
]);

const FORK_PARENT = /\(([0-9a-f]{8})-[0-9a-f-]{27}\)/;

/** `tokenDetails` token types and their slot in {@link CallState.byNano}. */
const TOKEN_SLOTS: Record<string, 0 | 1 | 2 | 3> = { input: 0, cache_read: 1, cache_write: 2, output: 3 };

type Obj = Record<string, unknown>;
type PendingMarker = DistributiveOmit<TimelineMarker, 'call'>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface CallState extends Omit<TimelineCall, 'usd' | 'usdBy' | 'subagentUsd' | 'compactionUsd' | 'outsideUsd' | 'cumUsd'> {
  nano: number;
  /** Cost by token type in nano AIU: input, cache read, cache write, output. */
  byNano: [number, number, number, number];
  subNano: number;
  compNano: number;
  outsideNano: number;
  cacheExpiresAt: number | null;
}

interface RunTotals {
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  nano: number;
}

interface RunState {
  agent: string;
  label: string | null;
  model: string | null;
  exec: string;
  mode: string;
  spawnCall: number;
  endCall: number | null;
  durationSec: number | null;
  status: TimelineRun['status'];
  total: RunTotals;
  pend: RunTotals;
}

interface OpenCompaction {
  manual: boolean;
  before: number | null;
  limit: number | null;
  at: number;
}

interface CheckpointState {
  at: number;
  ownNano: number;
  loggedNano: number;
  callsAt: number;
}

/**
 * Builds a {@link SessionTimeline} from a Copilot harness `events.jsonl`, one
 * event at a time, so a growing log can be read incrementally.
 *
 * Rules (see the Token story section of ARCHITECTURE.md):
 * - One call per main-agent usage record, deduplicated on `accounting.usageId`.
 * - Subagent and compaction cost lands on the next main call; cost after the
 *   last main call is pending and still counted in the total.
 * - Calls before the last `Forked from` event are the parent's and are left out
 *   of every total.
 * - Copilot's running total (`session.usage_checkpoint`) above the logged
 *   calls is added as cost outside the log, so the total follows Copilot's.
 */
export class SessionTimelineBuilder {
  private mode = 'interactive';
  private modeEvents = 0;
  private prompts = 0;
  private promptInteraction: string | null = null;
  private turnId: string | null = null;
  private readonly seen = new Set<string>();
  private readonly calls: CallState[] = [];
  private readonly markers: TimelineMarker[] = [];
  private pending: PendingMarker[] = [];
  private pendingSubNano = 0;
  private pendingCompNano = 0;
  private pendingOutsideNano = 0;
  private readonly openCompactions: OpenCompaction[] = [];
  private readonly runs = new Map<string, RunState>();
  private runsOpen: string[] = [];
  private readonly rates: Record<string, Record<string, number>> = {};

  /** Every usage record and compaction so far, a fork's parent copies included. */
  private loggedNano = 0;
  private forkDepth = 0;
  private forkAt = 0;
  private forkParent: string | null = null;
  private forkBaseNano = 0;
  /** Parent cost that arrived before any parent call (no bar to carry it). */
  private parentDroppedNano = 0;
  private drift = 0;
  private driftAtFork = 0;
  private appliedOutsideNano = 0;
  private checkpoint: CheckpointState | null = null;

  private version = 0;
  private cached: SessionTimeline | null = null;

  constructor(readonly sessionId: string) {}

  /** Number of main calls so far, parent calls included. */
  get callCount(): number {
    return this.calls.length;
  }

  push(event: unknown): void {
    if (!isObj(event) || typeof event.type !== 'string' || !TIMELINE_EVENT_TYPES.has(event.type)) return;
    const d = isObj(event.data) ? event.data : {};
    const at = parseTime(event.timestamp) ?? this.calls[this.calls.length - 1]?.end ?? 0;
    const agentId = typeof event.agentId === 'string' ? event.agentId : null;
    this.version++;

    switch (event.type) {
      case 'assistant.turn_start':
        // turn_start.agentMode lags behind exit_plan_mode switches; once mode_changed events appear, trust only them.
        if (typeof d.agentMode === 'string' && d.agentMode && !this.modeEvents) this.mode = d.agentMode;
        if (!agentId && typeof d.interactionId === 'string') this.turnId = d.interactionId;
        break;
      case 'session.mode_changed':
        if (typeof d.newMode !== 'string') break;
        this.modeEvents++;
        this.mode = d.newMode;
        this.pending.push({ type: 'mode', from: str(d.previousMode), to: d.newMode, verdict: null, at });
        break;
      case 'session.model_change':
        if (typeof d.previousModel === 'string' && d.previousModel && typeof d.newModel === 'string' && d.previousModel !== d.newModel) {
          this.pending.push({ type: 'model', from: d.previousModel, to: d.newModel, at });
        }
        break;
      case 'user.message':
        if (!d.source) {
          // A message sent while the agent works joins the running turn and keeps its interaction id.
          const iid = str(d.interactionId);
          const steered = iid !== null && iid === this.promptInteraction && this.prompts > 0;
          if (!steered) this.prompts++;
          this.promptInteraction = iid;
          this.pending.push({ type: 'prompt', index: this.prompts, mode: this.mode, at, ...(steered ? { steered } : {}) });
        }
        break;
      case 'session.compaction_start':
        this.openCompactions.push({ manual: d.trigger == null, before: numOrNull(d.currentTokens), limit: numOrNull(d.tokenLimit), at });
        break;
      case 'session.compaction_complete':
        this.compactionComplete(d, at);
        break;
      case 'instruction.update_delivery':
      case 'instruction.update':
        if ((event.type === 'instruction.update_delivery' && d.outcome === 'fullRebuild') ||
            (event.type === 'instruction.update' && d.name === 'mode-state')) {
          if (!this.pending.some(m => m.type === 'rebuild')) {
            this.pending.push({ type: 'rebuild', reason: str(d.reason) ?? str(d.fallback), at });
          }
        }
        break;
      case 'session.info':
        if (d.infoType === 'fork' && typeof d.message === 'string' && d.message.startsWith('Forked from')) this.fork(d.message, at);
        break;
      case 'subagent.started':
        if (agentId) this.startRun(agentId, d);
        break;
      case 'subagent.completed':
      case 'subagent.failed': {
        const run = agentId ? this.runs.get(agentId) : undefined;
        if (!run) break;
        run.status = event.type === 'subagent.failed' ? 'failed' : 'done';
        if (typeof d.durationMs === 'number') run.durationSec = round1(d.durationMs / 1000);
        break;
      }
      case 'session.usage_checkpoint':
        if (typeof d.totalNanoAiu === 'number' && Number.isFinite(d.totalNanoAiu)) this.usageCheckpoint(d.totalNanoAiu, at);
        break;
      case 'session.usage_record':
        if (isObj(d.usage)) this.usageRecord(d.usage, agentId, at);
        break;
    }
  }

  private compactionComplete(d: Obj, at: number): void {
    // Starts can overlap (two starts, then two completes); pair them in order so no cost is lost.
    const start = this.openCompactions.shift() ?? { manual: false, before: null, limit: numOrNull(d.tokenLimit), at };
    const used = isObj(d.compactionTokensUsed) ? d.compactionTokensUsed : {};
    const nano = num(isObj(used.copilotUsage) ? used.copilotUsage.totalNanoAiu : 0);
    this.loggedNano += nano;
    this.pendingCompNano += nano;
    this.pending.push({
      type: 'compact',
      manual: start.manual,
      tokensBefore: start.before,
      tokensAfter: numOrNull(d.postCompactionTokens),
      limit: start.limit,
      ok: Boolean(d.success),
      outcome: str(d.outcome),
      usd: nano * USD_PER_NANO_AIU,
      input: numOrNull(used.inputTokens),
      cacheRead: numOrNull(used.cacheReadTokens),
      at: start.at,
    });
  }

  /**
   * Everything so far is the parent's history. Its pending cost and markers go
   * onto the last parent call; the session's own totals start from here.
   */
  private fork(message: string, at: number): void {
    const last = this.calls[this.calls.length - 1];
    if (last) {
      last.subNano += this.pendingSubNano;
      last.compNano += this.pendingCompNano;
      last.outsideNano += this.pendingOutsideNano;
      this.attachRuns(last.n);
      for (const m of this.pending) this.markers.push({ ...m, call: last.n, after: true } as TimelineMarker);
    } else {
      this.parentDroppedNano += this.pendingSubNano + this.pendingCompNano + this.pendingOutsideNano;
      for (const id of this.runsOpen) this.runs.get(id)!.pend = emptyTotals();
      this.runsOpen = [];
    }
    for (const c of this.calls) c.parent = true;
    this.pending = [];
    this.pendingSubNano = this.pendingCompNano = this.pendingOutsideNano = 0;

    this.forkDepth++;
    this.forkAt = this.calls.length;
    this.forkParent = FORK_PARENT.exec(message)?.[1] ?? null;
    this.forkBaseNano = this.loggedNano;
    this.driftAtFork = this.drift;
    this.appliedOutsideNano = 0;
    this.checkpoint = null;
    this.prompts = 0;
    this.promptInteraction = null;
    this.pending.push({ type: 'fork', parent: this.forkParent, at });
  }

  /**
   * A checkpoint is Copilot's running total for the session, a fork's parent
   * history included. Its excess over the logged calls is cost outside the log.
   */
  private usageCheckpoint(totalNano: number, at: number): void {
    this.drift = totalNano - this.loggedNano;
    const target = Math.max(0, this.drift - this.driftAtFork);
    const delta = target - this.appliedOutsideNano;
    if (delta !== 0) {
      this.pendingOutsideNano += delta;
      this.appliedOutsideNano = target;
      if (delta > 0) {
        const open = this.pending.find(m => m.type === 'outside');
        if (open && open.type === 'outside') open.usd += delta * USD_PER_NANO_AIU;
        else this.pending.push({ type: 'outside', usd: delta * USD_PER_NANO_AIU, at });
      }
    }
    this.checkpoint = {
      at,
      ownNano: totalNano - this.forkBaseNano - this.driftAtFork,
      loggedNano: this.loggedNano - this.forkBaseNano,
      callsAt: this.calls.length,
    };
  }

  private startRun(agentId: string, d: Obj): void {
    const existing = this.runs.get(agentId);
    if (existing) {
      existing.status = 'running';
      return;
    }
    this.runs.set(agentId, this.newRun(d, Math.max(1, this.calls.length)));
  }

  private newRun(d: Obj, spawnCall: number): RunState {
    return {
      agent: str(d.agentName) || 'subagent',
      label: str(d.agentDisplayName),
      model: str(d.model),
      exec: str(d.executionMode) || 'sync',
      mode: this.mode,
      spawnCall,
      endCall: null,
      durationSec: null,
      status: 'running',
      total: emptyTotals(),
      pend: emptyTotals(),
    };
  }

  private attachRuns(n: number): void {
    for (const id of this.runsOpen) {
      const run = this.runs.get(id)!;
      addTotals(run.total, run.pend);
      run.pend = emptyTotals();
      run.endCall = n;
    }
    this.runsOpen = [];
  }

  private usageRecord(u: Obj, agentId: string | null, at: number): void {
    const accounting = isObj(u.accounting) ? u.accounting : {};
    const uid = typeof accounting.usageId === 'string' ? accounting.usageId : null;
    if (uid !== null) {
      if (this.seen.has(uid)) return;
      this.seen.add(uid);
    }
    const model = str(u.model) ?? '?';
    const usage = isObj(u.copilotUsage) ? u.copilotUsage : {};
    const byNano: CallState['byNano'] = [0, 0, 0, 0];
    if (Array.isArray(usage.tokenDetails)) {
      for (const td of usage.tokenDetails) {
        if (!isObj(td) || typeof td.tokenType !== 'string') continue;
        const batch = num(td.batchSize);
        if (!batch) continue;
        (this.rates[str(td.model) ?? model] ??= {})[td.tokenType] = num(td.costPerBatch) * USD_PER_NANO_AIU * 1e6 / batch;
        const slot = TOKEN_SLOTS[td.tokenType];
        if (slot !== undefined) byNano[slot] += num(td.tokenCount) * num(td.costPerBatch) / batch;
      }
    }
    const nano = num(usage.totalNanoAiu);
    this.loggedNano += nano;
    const input = num(u.inputTokens), cacheRead = num(u.cacheReadTokens), cacheWrite = num(u.cacheWriteTokens), output = num(u.outputTokens);

    if (u.interactionType !== 'conversation-agent') {
      this.pendingSubNano += nano;
      const id = agentId ?? uid ?? 'subagent';
      let run = this.runs.get(id);
      if (!run) {
        run = this.newRun({ model: u.model }, Math.max(1, this.calls.length));
        this.runs.set(id, run);
      }
      addTotals(run.pend, { calls: 1, input, cacheRead, cacheWrite, output, nano });
      if (!this.runsOpen.includes(id)) this.runsOpen.push(id);
      return;
    }

    // The record is written when the call ends; cacheExpiresAt = request start + provider TTL.
    const durationMs = num(u.duration);
    const start = at - durationMs;
    const expiresAt = parseTime(u.cacheExpiresAt);
    const prev = this.calls[this.calls.length - 1];
    const prevExpiresAt = prev?.cacheExpiresAt ?? null;
    const expired = prevExpiresAt !== null && start > prevExpiresAt;
    const idleMs = prev ? Math.max(0, start - prev.end) : 0;
    const call: CallState = {
      n: this.calls.length + 1,
      parent: false,
      turnId: this.turnId,
      at: start,
      end: at,
      mode: this.mode,
      model,
      input,
      cacheRead,
      cacheWrite,
      uncached: Math.max(0, input - cacheRead - cacheWrite),
      output,
      nano,
      byNano,
      subNano: this.pendingSubNano,
      compNano: this.pendingCompNano,
      outsideNano: this.pendingOutsideNano,
      limit: numOrNull(u.maxPromptTokens),
      durationSec: round1(durationMs / 1000),
      idleSec: Math.round(idleMs / 1000),
      intervalSec: prev ? Math.round((start - prev.at) / 1000) : 0,
      ttlSec: expiresAt !== null ? Math.round((expiresAt - start) / 1000) : null,
      ttlLeftSec: prevExpiresAt !== null ? Math.round((prevExpiresAt - start) / 1000) : null,
      cacheExpired: expired,
      cacheExpiresAt: expiresAt,
    };
    this.pendingSubNano = this.pendingCompNano = this.pendingOutsideNano = 0;
    this.attachRuns(call.n);
    for (const m of this.pending) this.markers.push({ ...m, call: call.n } as TimelineMarker);
    this.pending = [];
    if (expired && prev) {
      this.markers.push({
        type: 'expired',
        call: call.n,
        at: start,
        idleSec: call.idleSec,
        intervalSec: call.intervalSec,
        prevDurationSec: prev.durationSec,
        ttlSec: prev.ttlSec,
        rewritten: 0,
        extraUsd: 0,
      });
    }
    this.calls.push(call);
  }

  /** The timeline so far. Cached until the next event changes it. */
  snapshot(): SessionTimeline {
    if (this.cached && this.cached.signature === this.signature()) return this.cached;

    const calls = this.snapshotCalls();
    const byN = (n: number): TimelineCall | undefined => calls[n - 1];
    const last = calls[calls.length - 1];
    const markers: TimelineMarker[] = this.markers.map(m => ({ ...m }));
    if (last) for (const m of this.pending) markers.push({ ...m, call: last.n, after: true } as TimelineMarker);

    for (const m of markers) {
      if (m.type === 'mode') m.verdict = m.after ? null : this.verdict(m, markers, byN);
      else if (m.type === 'expired') this.expiryCost(m, byN);
    }

    const runs = this.snapshotRuns(last?.n ?? 0);
    const timeline: SessionTimeline = {
      sessionId: this.sessionId,
      signature: this.signature(),
      calls,
      markers,
      runs,
      summary: this.summary(calls, markers, runs),
      fork: this.forkDepth
        ? { forkAt: this.forkAt, parent: this.forkParent, depth: this.forkDepth, parentUsd: this.parentUsd(calls) }
        : null,
      checkpoint: this.snapshotCheckpoint(),
      rates: structuredClone(this.rates),
    };
    this.cached = timeline;
    return timeline;
  }

  private signature(): string {
    return `${this.calls.length}.${this.loggedNano}.${this.version}`;
  }

  private snapshotCalls(): TimelineCall[] {
    let parentCum = 0, ownCum = 0;
    return this.calls.map(c => {
      const total = c.nano + c.subNano + c.compNano + c.outsideNano;
      const cum = c.parent ? (parentCum += total) : (ownCum += total);
      const { nano, byNano, subNano, compNano, outsideNano, cacheExpiresAt: _expires, ...rest } = c;
      const [bi, br, bw, bo] = byNano;
      return {
        ...rest,
        usd: nano * USD_PER_NANO_AIU,
        usdBy: {
          input: bi * USD_PER_NANO_AIU,
          cacheRead: br * USD_PER_NANO_AIU,
          cacheWrite: bw * USD_PER_NANO_AIU,
          output: bo * USD_PER_NANO_AIU,
          other: (nano - bi - br - bw - bo) * USD_PER_NANO_AIU,
        },
        subagentUsd: subNano * USD_PER_NANO_AIU,
        compactionUsd: compNano * USD_PER_NANO_AIU,
        outsideUsd: outsideNano * USD_PER_NANO_AIU,
        cumUsd: cum * USD_PER_NANO_AIU,
      };
    });
  }

  /** Expired, rebuilt (prompt rebuilt and under 80 % read back) or kept, from the first call after the switch. */
  private verdict(m: ModeMarker, markers: TimelineMarker[], byN: (n: number) => TimelineCall | undefined): ModeMarker['verdict'] {
    const k = byN(m.call), p = byN(m.call - 1);
    if (!k || !p) return null;
    const share = p.input ? k.cacheRead / p.input : 0;
    if (k.cacheExpired) return { kind: 'expired', share };
    const rebuilt = markers.some(o => o.type === 'rebuild' && o.call === m.call && !o.after) && k.cacheRead < 0.8 * p.input;
    return { kind: rebuilt ? 'rebuilt' : 'kept', share };
  }

  /** Re-writing a prefix that would have been a cache read had the cache not expired. */
  private expiryCost(m: ExpiredMarker, byN: (n: number) => TimelineCall | undefined): void {
    const k = byN(m.call), p = byN(m.call - 1);
    if (!k || !p) return;
    const rate = this.rates[k.model] ?? {};
    m.rewritten = p.model === k.model ? Math.min(k.cacheWrite, p.input) : 0;
    m.extraUsd = m.rewritten * ((rate.cache_write ?? 0) - (rate.cache_read ?? 0)) / 1e6;
  }

  private snapshotRuns(lastCall: number): TimelineRun[] {
    const runs: TimelineRun[] = [];
    for (const [id, run] of this.runs) {
      const t = { ...run.total };
      let endCall = run.endCall;
      if (this.runsOpen.includes(id)) {
        // Cost after the last main call: shown up to the last call, as the deck does.
        addTotals(t, run.pend);
        endCall = lastCall || null;
      }
      if (!t.calls || endCall === null) continue;
      runs.push({
        agent: run.agent,
        label: run.label,
        model: run.model,
        exec: run.exec,
        mode: run.mode,
        spawnCall: run.spawnCall,
        endCall,
        durationSec: run.durationSec,
        status: run.status,
        parent: endCall <= this.forkAt,
        calls: t.calls,
        input: t.input,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
        output: t.output,
        usd: t.nano * USD_PER_NANO_AIU,
      });
    }
    return runs.sort((a, b) => a.spawnCall - b.spawnCall || a.endCall - b.endCall);
  }

  private summary(calls: TimelineCall[], markers: TimelineMarker[], runs: TimelineRun[]): TimelineSummary {
    const own = calls.filter(c => !c.parent);
    // Markers still pending (after the attached ones) always belong to the session itself.
    const ownMarkers = markers.filter((m, i) => i >= this.markers.length || m.call > this.forkAt);
    const sum = (f: (c: TimelineCall) => number): number => own.reduce((a, c) => a + f(c), 0);
    const modes: string[] = [];
    for (const c of own) if (modes[modes.length - 1] !== c.mode) modes.push(c.mode);
    const expiries = ownMarkers.filter((m): m is ExpiredMarker => m.type === 'expired');
    const inputTokens = sum(c => c.input);

    const byAgent = new Map<string, TimelineAgentTotal>();
    for (const r of runs) {
      if (r.parent) continue;
      const a = byAgent.get(r.agent) ?? { agent: r.agent, runs: 0, calls: 0, input: 0, cacheRead: 0, output: 0, usd: 0, planUsd: 0, models: [] };
      a.runs++;
      a.calls += r.calls;
      a.input += r.input;
      a.cacheRead += r.cacheRead;
      a.output += r.output;
      a.usd += r.usd;
      if (r.mode === 'plan') a.planUsd += r.usd;
      if (r.model && !a.models.includes(r.model)) a.models.push(r.model);
      byAgent.set(r.agent, a);
    }

    const ownLoggedNano = this.loggedNano - this.forkBaseNano;
    const callCost: TokenCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 };
    for (const c of own) for (const k of Object.keys(callCost) as (keyof TokenCost)[]) callCost[k] += c.usdBy[k];
    return {
      calls: own.length,
      prompts: ownMarkers.filter(m => m.type === 'prompt' && !m.steered).length,
      steered: ownMarkers.filter(m => m.type === 'prompt' && m.steered).length,
      summaryCalls: ownMarkers.filter(m => m.type === 'compact' && m.input !== null && m.input > 0).length,
      models: [...new Set(own.map(c => c.model))].sort(),
      modes,
      usd: (ownLoggedNano + this.appliedOutsideNano) * USD_PER_NANO_AIU,
      loggedUsd: ownLoggedNano * USD_PER_NANO_AIU,
      subagentUsd: sum(c => c.subagentUsd) + this.pendingSubNano * USD_PER_NANO_AIU,
      compactionUsd: sum(c => c.compactionUsd) + this.pendingCompNano * USD_PER_NANO_AIU,
      outsideUsd: this.appliedOutsideNano * USD_PER_NANO_AIU,
      pendingUsd: (this.pendingSubNano + this.pendingCompNano + this.pendingOutsideNano) * USD_PER_NANO_AIU,
      inputTokens,
      cacheReadTokens: sum(c => c.cacheRead),
      cacheWriteTokens: sum(c => c.cacheWrite),
      outputTokens: sum(c => c.output),
      callCost,
      writeCauses: writeCauses(own, ownMarkers),
      peakContext: own.reduce((a, c) => Math.max(a, c.input), 0),
      compactions: ownMarkers.filter(m => m.type === 'compact' && m.ok).length,
      cacheExpiries: expiries.length,
      expiryRewritten: expiries.reduce((a, m) => a + m.rewritten, 0),
      expiryExtraUsd: expiries.reduce((a, m) => a + m.extraUsd, 0),
      ttlSec: [...new Set(own.map(c => c.ttlSec).filter((t): t is number => t !== null && t > 0))].sort((a, b) => a - b),
      subagents: [...byAgent.values()].sort((a, b) => b.usd - a.usd),
    };
  }

  private parentUsd(calls: TimelineCall[]): number {
    const lastParent = this.forkAt ? calls[this.forkAt - 1] : undefined;
    return (lastParent?.cumUsd ?? 0) + this.parentDroppedNano * USD_PER_NANO_AIU;
  }

  private snapshotCheckpoint(): TimelineCheckpoint | null {
    const c = this.checkpoint;
    if (!c) return null;
    return {
      at: c.at,
      copilotUsd: c.ownNano * USD_PER_NANO_AIU,
      loggedUsd: c.loggedNano * USD_PER_NANO_AIU,
      driftUsd: (c.ownNano - c.loggedNano) * USD_PER_NANO_AIU,
      callsAfter: this.calls.length - c.callsAt,
    };
  }
}

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function num(x: unknown): number {
  return typeof x === 'number' && Number.isFinite(x) ? x : 0;
}

function numOrNull(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function str(x: unknown): string | null {
  return typeof x === 'string' && x ? x : null;
}

function parseTime(x: unknown): number | null {
  if (typeof x !== 'string') return null;
  const t = Date.parse(x);
  return Number.isNaN(t) ? null : t;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/**
 * Splits the cache write cost of the session's own calls by what made each call
 * write. A call counts once, under the first cause that applies.
 */
function writeCauses(own: TimelineCall[], markers: TimelineMarker[]): CacheWriteCauses {
  const out: CacheWriteCauses = { start: 0, growth: 0, compaction: 0, expiry: 0, rebuilt: 0 };
  const at = new Map<number, TimelineMarker[]>();
  for (const m of markers) if (!m.after) at.set(m.call, [...(at.get(m.call) ?? []), m]);
  own.forEach((k, i) => {
    const ms = at.get(k.n) ?? [];
    const prev = own[i - 1];
    const cause: keyof CacheWriteCauses =
      !prev ? 'start'
      : k.cacheExpired ? 'expiry'
      : ms.some(m => m.type === 'compact' && m.ok) ? 'compaction'
      : ms.some(m => m.type === 'model'
          || (m.type === 'mode' && m.verdict?.kind === 'rebuilt')
          || (m.type === 'rebuild' && k.cacheRead < 0.8 * prev.input)) ? 'rebuilt'
      : 'growth';
    out[cause] += k.usdBy.cacheWrite;
  });
  return out;
}

function emptyTotals(): RunTotals {
  return { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, nano: 0 };
}

function addTotals(into: RunTotals, add: RunTotals): void {
  into.calls += add.calls;
  into.input += add.input;
  into.cacheRead += add.cacheRead;
  into.cacheWrite += add.cacheWrite;
  into.output += add.output;
  into.nano += add.nano;
}
