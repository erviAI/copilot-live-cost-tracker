import { describe, expect, it } from 'vitest';
import { SessionTimelineBuilder } from '../src/domain/SessionTimelineBuilder.js';
import type { SessionTimeline, TimelineMarker } from '../src/domain/sessionTimeline.js';

/** 1 cent in nano-AIU. */
const CENT = 1e9;
const T0 = Date.parse('2026-01-01T10:00:00Z');

let clock = 0;
let ids = 0;
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();
const tick = (): string => at(++clock);

function ev(type: string, data: object, extra: object = {}): object {
  return { type, data, timestamp: tick(), ...extra };
}

interface RecordOpts {
  id?: string | null;
  nano?: number;
  input?: number;
  read?: number;
  write?: number;
  model?: string;
  sub?: boolean;
  agentId?: string;
  ttlSec?: number;
  durationMs?: number;
  ts?: string;
}

function record(o: RecordOpts = {}): object {
  const ts = o.ts ?? tick();
  const durationMs = o.durationMs ?? 1000;
  const start = Date.parse(ts) - durationMs;
  return {
    type: 'session.usage_record',
    timestamp: ts,
    ...(o.agentId ? { agentId: o.agentId } : {}),
    data: {
      usage: {
        accounting: o.id === null ? {} : { usageId: o.id ?? `u${++ids}` },
        model: o.model ?? 'claude-x',
        interactionType: o.sub ? 'conversation-subagent' : 'conversation-agent',
        copilotUsage: {
          totalNanoAiu: o.nano ?? CENT,
          tokenDetails: [
            { tokenType: 'cache_read', costPerBatch: 1e10, batchSize: 1e6 },
            { tokenType: 'cache_write', costPerBatch: 1.25e11, batchSize: 1e6 },
          ],
        },
        duration: durationMs,
        inputTokens: o.input ?? 1000,
        cacheReadTokens: o.read ?? 0,
        cacheWriteTokens: o.write ?? 0,
        outputTokens: 10,
        maxPromptTokens: 200000,
        ...(o.ttlSec ? { cacheExpiresAt: new Date(start + o.ttlSec * 1000).toISOString() } : {}),
      },
    },
  };
}

const prompt = (): object => ev('user.message', { interactionId: `i${clock}`, content: 'text' });
const turn = (interactionId: string, extra: object = {}): object => ev('assistant.turn_start', { interactionId, turnId: '0' }, extra);
const checkpoint = (nano: number): object => ev('session.usage_checkpoint', { totalNanoAiu: nano });
const fork = (): object => ev('session.info', { infoType: 'fork', message: 'Forked from "x" (0123abcd-1111-2222-3333-444455556666)' });

function build(events: object[]): SessionTimeline {
  clock = 0;
  const b = new SessionTimelineBuilder('s');
  for (const e of events) b.push(e);
  return b.snapshot();
}

const ofType = <T extends TimelineMarker['type']>(t: SessionTimeline, type: T): Extract<TimelineMarker, { type: T }>[] =>
  t.markers.filter((m): m is Extract<TimelineMarker, { type: T }> => m.type === type);

describe('SessionTimelineBuilder', () => {
  it('deduplicates records on usageId only when the id exists', () => {
    const t = build([record({ id: 'a' }), record({ id: 'a' }), record({ id: null }), record({ id: null })]);
    expect(t.calls).toHaveLength(3);
    expect(t.summary.usd).toBeCloseTo(0.03, 10);
  });

  it('takes the mode from turn starts until the first mode_changed event', () => {
    const t = build([
      ev('assistant.turn_start', { interactionId: 'i1', agentMode: 'plan' }),
      record(),
      ev('session.mode_changed', { previousMode: 'plan', newMode: 'interactive' }),
      ev('assistant.turn_start', { interactionId: 'i2', agentMode: 'plan' }),
      record(),
    ]);
    expect(t.calls.map(c => c.mode)).toEqual(['plan', 'interactive']);
    expect(t.summary.modes).toEqual(['plan', 'interactive']);
  });

  it('marks a model switch only when the previous model exists and differs', () => {
    const t = build([
      record(),
      ev('session.model_change', { newModel: 'a' }),
      ev('session.model_change', { previousModel: 'a', newModel: 'a' }),
      ev('session.model_change', { previousModel: 'a', newModel: 'b' }),
      record({ model: 'b' }),
    ]);
    expect(ofType(t, 'model')).toMatchObject([{ from: 'a', to: 'b', call: 2 }]);
  });

  it('pairs overlapping compactions in order and counts a complete without a start', () => {
    const complete = (nano: number, after: number): object =>
      ev('session.compaction_complete', { success: true, postCompactionTokens: after, compactionTokensUsed: { copilotUsage: { totalNanoAiu: nano } } });
    const t = build([
      record(),
      ev('session.compaction_start', { currentTokens: 100, trigger: 'auto' }),
      ev('session.compaction_start', { currentTokens: 200 }),
      complete(CENT, 10),
      complete(2 * CENT, 20),
      complete(3 * CENT, 30),
      record(),
    ]);
    expect(ofType(t, 'compact')).toMatchObject([
      { manual: false, tokensBefore: 100, tokensAfter: 10, call: 2 },
      { manual: true, tokensBefore: 200, tokensAfter: 20, call: 2 },
      { manual: false, tokensBefore: null, tokensAfter: 30, call: 2 },
    ]);
    expect(t.calls[1].compactionUsd).toBeCloseTo(0.06, 10);
    expect(t.summary.compactions).toBe(3);
    expect(t.summary.usd).toBeCloseTo(0.08, 10);
  });

  it('keeps the cost of a cancelled compaction but does not count it as one', () => {
    const t = build([
      record(),
      ev('session.compaction_start', { currentTokens: 160_000, trigger: 'threshold' }),
      ev('session.compaction_complete', { success: false, outcome: 'cancelled', compactionTokensUsed: { copilotUsage: { totalNanoAiu: CENT } } }),
      record(),
    ]);
    expect(ofType(t, 'compact')).toMatchObject([{ ok: false, outcome: 'cancelled', tokensBefore: 160_000, tokensAfter: null }]);
    expect(t.summary.compactions).toBe(0);
    expect(t.calls[1].compactionUsd).toBeCloseTo(0.01, 10);
  });

  it('flags a call whose previous cache expired and estimates the rewrite cost', () => {
    const t = build([
      record({ ts: at(10), input: 5000, write: 5000, ttlSec: 300 }),
      record({ ts: at(20), input: 6000, read: 5000, write: 1000, ttlSec: 300 }),
      record({ ts: at(1000), input: 7000, write: 7000, ttlSec: 300 }),
    ]);
    expect(t.calls.map(c => c.cacheExpired)).toEqual([false, false, true]);
    const [m] = ofType(t, 'expired');
    expect(m).toMatchObject({ call: 3, rewritten: 6000, ttlSec: 300 });
    // (1.25 − 0.1) USD per 1M tokens × 6000 tokens.
    expect(m.extraUsd).toBeCloseTo(0.0069, 10);
    expect(t.summary.cacheExpiries).toBe(1);
  });

  it('puts subagent cost on the next main call and keeps cost after the last call in the total', () => {
    const t = build([
      record(),
      ev('subagent.started', { agentName: 'explore', model: 'haiku' }, { agentId: 'A' }),
      record({ sub: true, agentId: 'A', nano: 2 * CENT }),
      record({ sub: true, agentId: 'A', nano: 3 * CENT }),
      ev('subagent.completed', { durationMs: 4000 }, { agentId: 'A' }),
      record(),
      record({ sub: true, agentId: 'B', nano: 4 * CENT }),
    ]);
    expect(t.calls[1].subagentUsd).toBeCloseTo(0.05, 10);
    expect(t.calls[1].cumUsd).toBeCloseTo(0.07, 10);
    expect(t.summary.pendingUsd).toBeCloseTo(0.04, 10);
    expect(t.summary.usd).toBeCloseTo(0.11, 10);
    expect(t.summary.subagentUsd).toBeCloseTo(0.09, 10);
    expect(t.runs).toMatchObject([
      { agent: 'explore', spawnCall: 1, endCall: 2, calls: 2, status: 'done', durationSec: 4 },
      { agent: 'subagent', spawnCall: 2, endCall: 2, calls: 1, status: 'running' },
    ]);
  });

  it('links each call to the latest main-agent turn start', () => {
    const t = build([turn('i1'), record(), turn('sub', { agentId: 'A' }), record(), turn('i2'), record()]);
    expect(t.calls.map(c => c.turnId)).toEqual(['i1', 'i1', 'i2']);
  });

  it('judges a mode switch as kept, rebuilt or expired', () => {
    const switchTo = (mode: string): object => ev('session.mode_changed', { previousMode: 'plan', newMode: mode });
    const rebuild = ev('instruction.update', { name: 'mode-state' });
    const t = build([
      record({ ts: at(10), input: 1000, ttlSec: 300 }),
      switchTo('interactive'),
      record({ ts: at(20), input: 1100, read: 900, ttlSec: 300 }),
      switchTo('plan'),
      rebuild,
      record({ ts: at(30), input: 1200, read: 500, ttlSec: 300 }),
      switchTo('interactive'),
      record({ ts: at(2000), input: 1300, ttlSec: 300 }),
    ]);
    expect(ofType(t, 'mode').map(m => m.verdict?.kind)).toEqual(['kept', 'rebuilt', 'expired']);
    expect(ofType(t, 'mode')[0].verdict?.share).toBeCloseTo(0.9, 10);
  });

  it('counts only calls after the last fork and numbers prompts from it', () => {
    const t = build([
      prompt(),
      record({ nano: 10 * CENT }),
      fork(),
      record({ nano: 20 * CENT }),
      fork(),
      prompt(),
      record({ nano: CENT }),
      prompt(),
      record({ nano: 2 * CENT }),
    ]);
    expect(t.calls.map(c => c.parent)).toEqual([true, true, false, false]);
    expect(t.fork).toMatchObject({ forkAt: 2, parent: '0123abcd', depth: 2 });
    expect(t.fork!.parentUsd).toBeCloseTo(0.3, 10);
    expect(t.summary.calls).toBe(2);
    expect(t.summary.usd).toBeCloseTo(0.03, 10);
    expect(t.calls[3].cumUsd).toBeCloseTo(0.03, 10);
    expect(ofType(t, 'fork').map(m => m.call)).toEqual([2, 3]);
    expect(ofType(t, 'prompt').filter(m => m.call > 2).map(m => m.index)).toEqual([1, 2]);
    expect(t.summary.prompts).toBe(2);
  });

  it('counts a message sent while the agent works as part of the running turn', () => {
    const msg = (interactionId: string): object => ev('user.message', { interactionId, content: 'text' });
    const t = build([msg('a'), record(), msg('a'), record(), msg('b'), record()]);
    expect(t.summary.prompts).toBe(2);
    expect(t.summary.steered).toBe(1);
    expect(ofType(t, 'prompt').map(m => [m.index, m.steered ?? false])).toEqual([[1, false], [1, true], [2, false]]);
  });

  it('splits call cost by token type and cache write cost by cause', () => {
    // Prices in nano AIU per 1M tokens: input 400, cache read 20, cache write 500, output 2000 (×1e9).
    const priced = (input: number, read: number, write: number, model = 'claude-x'): object => {
      const r = record({ input, read, write, model }) as { data: { usage: { outputTokens: number; copilotUsage: { totalNanoAiu: number; tokenDetails: object[] } } } };
      const u = r.data.usage;
      const rows: [string, number, number][] = [['input', input - read - write, 4e11], ['cache_read', read, 2e10], ['cache_write', write, 5e11], ['output', u.outputTokens, 2e12]];
      u.copilotUsage.tokenDetails = rows.map(([tokenType, tokenCount, costPerBatch]) => ({ tokenType, tokenCount, costPerBatch, batchSize: 1e6, model }));
      u.copilotUsage.totalNanoAiu = rows.reduce((a, [, n, p]) => a + n * p / 1e6, 0);
      return r;
    };
    const t = build([
      priced(10_000, 0, 10_000),
      priced(12_000, 10_000, 2_000),
      ev('session.compaction_start', { currentTokens: 12_000, trigger: 'threshold' }),
      ev('session.compaction_complete', { success: true, postCompactionTokens: 3_000 }),
      priced(3_000, 0, 3_000),
      ev('session.model_change', { previousModel: 'claude-x', newModel: 'claude-y' }),
      priced(3_500, 0, 3_500, 'claude-y'),
    ]);
    const usd = (tokens: number, nanoPerM: number): number => tokens * nanoPerM / 1e6 * 1e-11;
    const c = t.summary.callCost;
    expect(c.cacheWrite).toBeCloseTo(usd(18_500, 5e11), 12);
    expect(c.cacheRead).toBeCloseTo(usd(10_000, 2e10), 12);
    expect(c.output).toBeCloseTo(usd(40, 2e12), 12);
    expect(c.other).toBeCloseTo(0, 12);
    const w = t.summary.writeCauses;
    expect(w.start).toBeCloseTo(usd(10_000, 5e11), 12);
    expect(w.growth).toBeCloseTo(usd(2_000, 5e11), 12);
    expect(w.compaction).toBeCloseTo(usd(3_000, 5e11), 12);
    expect(w.rebuilt).toBeCloseTo(usd(3_500, 5e11), 12);
    expect(w.expiry).toBe(0);
  });

  it('adds cost outside the log at the checkpoint that shows it', () => {
    const t = build([
      record({ nano: CENT }),
      checkpoint(CENT),
      record({ nano: CENT }),
      checkpoint(5 * CENT),
      record({ nano: CENT }),
      record({ nano: CENT }),
    ]);
    expect(t.calls.map(c => Math.round(c.outsideUsd * 100))).toEqual([0, 0, 3, 0]);
    expect(ofType(t, 'outside')).toMatchObject([{ call: 3 }]);
    expect(t.summary.outsideUsd).toBeCloseTo(0.03, 10);
    // Calls after the last checkpoint are not a difference.
    expect(t.summary.usd).toBeCloseTo(0.07, 10);
    expect(t.checkpoint).toMatchObject({ callsAfter: 2 });
    expect(t.checkpoint!.driftUsd).toBeCloseTo(0.03, 10);
  });

  it('keeps a negative difference out of the total but reports it', () => {
    const t = build([record({ nano: 3 * CENT }), checkpoint(2 * CENT)]);
    expect(t.summary.usd).toBeCloseTo(0.03, 10);
    expect(t.summary.outsideUsd).toBe(0);
    expect(t.checkpoint!.driftUsd).toBeCloseTo(-0.01, 10);
  });

  it("subtracts the parent's difference in a fork", () => {
    const t = build([
      record({ nano: CENT }),
      checkpoint(3 * CENT),
      fork(),
      record({ nano: CENT }),
      checkpoint(5 * CENT),
      record({ nano: CENT }),
    ]);
    // The parent: one logged cent plus two outside the log.
    expect(t.fork!.parentUsd).toBeCloseTo(0.03, 10);
    expect(t.summary.outsideUsd).toBeCloseTo(0.01, 10);
    expect(t.summary.usd).toBeCloseTo(0.03, 10);
    expect(t.checkpoint!.copilotUsd).toBeCloseTo(0.02, 10);
  });

  it('ignores unknown and malformed events', () => {
    const b = new SessionTimelineBuilder('s');
    for (const e of [null, 42, 'x', { type: 'hook.start' }, { type: 'session.usage_record' }, { type: 'session.usage_record', data: { usage: 7 } }]) {
      b.push(e);
    }
    expect(b.callCount).toBe(0);
    expect(b.snapshot().calls).toEqual([]);
  });

  it('keeps the same snapshot until an event changes it', () => {
    const b = new SessionTimelineBuilder('s');
    b.push(record());
    const first = b.snapshot();
    expect(b.snapshot()).toBe(first);
    b.push(record());
    expect(b.snapshot().signature).not.toBe(first.signature);
  });
});
