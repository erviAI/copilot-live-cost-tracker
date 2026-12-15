import { describe, expect, it } from 'vitest';
import type { SessionTimeline, TimelineCall, TimelineMarker } from '../src/domain/sessionTimeline';
import { anchoredScroll, callIndexAt, clampZoom, laneRows, maxZoom, niceMax, placeLabels, planBands, segments, storyView } from '../src/webview/sessionStory/layout';

function call(n: number, over: Partial<TimelineCall> = {}): TimelineCall {
  return {
    n, parent: false, turnId: null, at: n * 1000, end: n * 1000 + 500, mode: 'interactive', model: 'm',
    input: 100, cacheRead: 0, cacheWrite: 0, uncached: 100, output: 10,
    usd: 1, usdBy: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 1 }, subagentUsd: 0, compactionUsd: 0, outsideUsd: 0, cumUsd: n, limit: null,
    durationSec: 0.5, idleSec: 1, intervalSec: 1, ttlSec: null, ttlLeftSec: null, cacheExpired: false,
    ...over,
  };
}

function timeline(calls: TimelineCall[], markers: TimelineMarker[] = [], forkAt?: number): SessionTimeline {
  return {
    sessionId: 's', signature: 'sig', calls, markers, runs: [],
    summary: {} as SessionTimeline['summary'],
    fork: forkAt === undefined ? null : { forkAt, parent: 'p', depth: 1, parentUsd: 0 },
    checkpoint: null, rates: {},
  };
}

describe('storyView', () => {
  const calls = [call(1, { parent: true }), call(2, { parent: true }), call(3), call(4)];
  const markers: TimelineMarker[] = [
    { type: 'prompt', call: 1, at: 0, index: 1, mode: 'interactive' },
    { type: 'fork', call: 3, at: 0, parent: 'p' },
  ];

  it('starts a fork at its first own call', () => {
    const v = storyView(timeline(calls, markers, 2), false);
    expect(v.calls.map(c => c.n)).toEqual([3, 4]);
    expect(v.markers.map(m => m.type)).toEqual(['fork']);
    expect([v.first, v.ownFrom]).toEqual([3, 3]);
  });

  it("draws the parent's calls when asked", () => {
    const v = storyView(timeline(calls, markers, 2), true);
    expect(v.calls).toHaveLength(4);
    expect(v.first).toBe(1);
  });

  it('shows the parent calls when the fork has none of its own yet', () => {
    const v = storyView(timeline(calls.slice(0, 2), [], 2), false);
    expect(v.calls.map(c => c.n)).toEqual([1, 2]);
  });
});

describe('segments', () => {
  it('cuts at structural markers but not at prompts or after-markers', () => {
    const t = timeline([call(1), call(2, { subagentUsd: 0.5 }), call(3, { mode: 'plan' }), call(4)], [
      { type: 'prompt', call: 2, at: 0, index: 2, mode: 'interactive' },
      { type: 'mode', call: 3, at: 0, from: 'interactive', to: 'plan', verdict: null },
      { type: 'compact', call: 4, at: 0, after: true, manual: true, tokensBefore: null, tokensAfter: null, limit: null, ok: true, outcome: 'applied', usd: 0, input: null, cacheRead: null },
    ]);
    const segs = segments(storyView(t, false));
    expect(segs.map(s => [s.from, s.to, s.calls, s.mode])).toEqual([[1, 3, 2, 'interactive'], [3, 5, 2, 'plan']]);
    expect(segs[0].usd).toBe(2.5);
    expect(segs[0].subUsd).toBe(0.5);
  });

  it('does not cut at a cancelled compaction', () => {
    const t = timeline([call(1), call(2), call(3)], [
      { type: 'compact', call: 2, at: 0, manual: false, tokensBefore: 160_000, tokensAfter: null, limit: null, ok: false, outcome: 'cancelled', usd: 0.2, input: null, cacheRead: null },
    ]);
    expect(segments(storyView(t, false)).map(s => [s.from, s.to])).toEqual([[1, 4]]);
  });

  it('always splits parent calls from own calls', () => {
    const t = timeline([call(1, { parent: true }), call(2, { parent: true }), call(3), call(4)], [], 2);
    const segs = segments(storyView(t, true));
    expect(segs.map(s => [s.from, s.to, s.parent])).toEqual([[1, 3, true], [3, 5, false]]);
  });
});

describe('laneRows', () => {
  it('stacks overlapping runs and reuses a freed row', () => {
    const { rows, count } = laneRows([
      { spawnCall: 1, endCall: 5 },
      { spawnCall: 2, endCall: 3 },
      { spawnCall: 4, endCall: 6 },
      { spawnCall: 6, endCall: 7 },
    ]);
    expect(rows).toEqual([0, 1, 1, 0]);
    expect(count).toBe(2);
  });

  it('caps rows and reuses the one that frees up first', () => {
    const { rows, count } = laneRows([
      { spawnCall: 1, endCall: 9 },
      { spawnCall: 1, endCall: 4 },
      { spawnCall: 2, endCall: 5 },
    ], 2);
    expect(rows).toEqual([0, 1, 1]);
    expect(count).toBe(2);
  });
});

describe('placeLabels', () => {
  it('keeps long labels where they fit', () => {
    expect(placeLabels([{ mx: 0, widths: [100, 40] }, { mx: 300, widths: [100, 40] }], 1000)).toEqual([
      { row: 0, variant: 0, anchorEnd: false },
      { row: 0, variant: 0, anchorEnd: false },
    ]);
  });

  it('switches a crowded cluster to its short labels', () => {
    // Three compactions a few calls apart: the long labels need three rows, the short ones fit in two.
    expect(placeLabels([{ mx: 0, widths: [150, 60] }, { mx: 23, widths: [150, 60] }, { mx: 78, widths: [150, 60] }], 1000)).toEqual([
      { row: 0, variant: 1, anchorEnd: false },
      { row: 1, variant: 1, anchorEnd: false },
      { row: 0, variant: 1, anchorEnd: false },
    ]);
  });

  it('drops a label that fits nowhere instead of overlapping', () => {
    const placed = placeLabels([{ mx: 0, widths: [150, 60] }, { mx: 10, widths: [150, 60] }, { mx: 20, widths: [150, 60] }], 1000);
    expect(placed.map(p => p?.row ?? null)).toEqual([0, 1, null]);
  });

  it('ends a label at its marker near the right edge and keeps it clear of the label before', () => {
    // The second label would cross 500, so it spans 297..397 and collides with 200..300 in row 0.
    expect(placeLabels([{ mx: 197, widths: [100] }, { mx: 400, widths: [100] }], 500)).toEqual([
      { row: 0, variant: 0, anchorEnd: false },
      { row: 1, variant: 0, anchorEnd: true },
    ]);
  });
});

describe('planBands', () => {
  it('returns half-open plan ranges, including one that runs to the end', () => {
    const calls = ['plan', 'plan', 'interactive', 'plan'].map((mode, i) => ({ n: i + 1, mode }));
    expect(planBands(calls)).toEqual([{ from: 1, to: 3 }, { from: 4, to: 5 }]);
  });
});

describe('scales', () => {
  it('rounds axis maxima up to nice values', () => {
    expect([niceMax(0), niceMax(1_000), niceMax(1_040_000), niceMax(0.24)]).toEqual([1, 1_000, 1_500_000, 0.25]);
  });

  it('maps an x position to the call under it', () => {
    expect([callIndexAt(57, 58, 4, 10), callIndexAt(58, 58, 4, 10), callIndexAt(97.9, 58, 4, 10), callIndexAt(98, 58, 4, 10)])
      .toEqual([-1, 0, 9, -1]);
  });
});

describe('zoom', () => {
  it('caps zoom at 24px per call or a 40,000px plot, and never below fit', () => {
    expect(maxZoom(100, 1000)).toBe(2.4);
    expect(maxZoom(3000, 1000)).toBe(40);
    expect(maxZoom(20, 1000)).toBe(1);
    expect([clampZoom(0.5, 100, 1000), clampZoom(9, 100, 1000), clampZoom(NaN, 100, 1000)]).toEqual([1, 2.4, 1]);
  });

  it('snaps a zoom within 5% of fit to fit', () => {
    expect([clampZoom(1.04, 3000, 1000), clampZoom(1.06, 3000, 1000)]).toEqual([1, 1.06]);
  });

  it('keeps the anchored plot point under the same viewport x', () => {
    // Plot 4000px wide starting at x 58: the middle call sits at 2058; to show it at viewport x 500, scroll 1558.
    expect(anchoredScroll(58, 4000, 0.5, 500)).toBe(1558);
    expect(anchoredScroll(58, 4000, 0, 500)).toBe(0);
  });
});
