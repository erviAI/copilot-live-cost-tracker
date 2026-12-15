/**
 * Pure layout for the token story chart: which calls are drawn, phase
 * segments, subagent lane rows, label rows and axis scales. No DOM access, so
 * it is unit-tested directly.
 */
import type { SessionTimeline, TimelineCall, TimelineMarker, TimelineRun } from '../../domain/sessionTimeline.js';

/** Marker types that start a new phase in the cost ribbon. */
export const STRUCTURAL_MARKERS: ReadonlySet<TimelineMarker['type']> = new Set(['mode', 'model', 'compact', 'fork']);

/** A compaction that did not apply leaves the context as it was, so it starts no phase. */
function startsPhase(m: TimelineMarker): boolean {
  return STRUCTURAL_MARKERS.has(m.type) && !(m.type === 'compact' && !m.ok);
}

/** Rounds up to 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8 or 10 times a power of ten. */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** The calls, markers and runs drawn for a timeline. */
export interface StoryView {
  calls: TimelineCall[];
  markers: TimelineMarker[];
  runs: TimelineRun[];
  /** `n` of the first drawn call. */
  first: number;
  /** `n` of the first own call; earlier drawn calls are the parent's. */
  ownFrom: number;
}

/**
 * A fork starts at its first own call unless the parent's calls are asked for.
 * A session whose calls are all copies (forked, nothing sent yet) shows the
 * parent's calls so there is something to draw.
 */
export function storyView(t: SessionTimeline, showParent: boolean): StoryView {
  const forkAt = t.fork?.forkAt ?? 0;
  const hasOwn = t.calls.some(c => !c.parent);
  const from = showParent || !hasOwn ? 1 : forkAt + 1;
  const calls = t.calls.filter(c => c.n >= from);
  return {
    calls,
    markers: t.markers.filter(m => m.call >= from),
    runs: t.runs.filter(r => r.endCall >= from),
    first: calls[0]?.n ?? from,
    ownFrom: forkAt + 1,
  };
}

/** A run of calls between two structural events. */
export interface Segment {
  /** First call, inclusive. */
  from: number;
  /** End call, exclusive. */
  to: number;
  calls: number;
  mode: string;
  model: string;
  parent: boolean;
  mainUsd: number;
  subUsd: number;
  compUsd: number;
  outsideUsd: number;
  usd: number;
}

/** Splits the drawn calls at mode, model, compaction and fork markers. */
export function segments(view: StoryView): Segment[] {
  const { calls, first } = view;
  if (calls.length === 0) return [];
  const cuts = [...new Set(view.markers
    .filter(m => !m.after && startsPhase(m) && m.call > first)
    .map(m => m.call))].sort((a, b) => a - b);
  // Where the parent's calls are drawn, the fork boundary always splits them off.
  if (first < view.ownFrom && !cuts.includes(view.ownFrom)) {
    cuts.push(view.ownFrom);
    cuts.sort((a, b) => a - b);
  }
  const bounds = [first, ...cuts, calls[calls.length - 1].n + 1];
  const segs: Segment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const ks = calls.filter(k => k.n >= bounds[i] && k.n < bounds[i + 1]);
    if (ks.length === 0) continue;
    const sum = (f: (k: TimelineCall) => number): number => ks.reduce((a, k) => a + f(k), 0);
    const mainUsd = sum(k => k.usd), subUsd = sum(k => k.subagentUsd);
    const compUsd = sum(k => k.compactionUsd), outsideUsd = sum(k => k.outsideUsd);
    segs.push({
      from: bounds[i], to: bounds[i + 1], calls: ks.length,
      mode: ks[0].mode, model: ks[0].model, parent: ks[0].parent,
      mainUsd, subUsd, compUsd, outsideUsd, usd: mainUsd + subUsd + compUsd + outsideUsd,
    });
  }
  return segs;
}

/**
 * Greedy rows for the subagent lane so overlapping runs stack. At most
 * `maxRows` rows; when all are busy, the row that frees up first is reused.
 */
export function laneRows(runs: readonly Pick<TimelineRun, 'spawnCall' | 'endCall'>[], maxRows = 4): { rows: number[]; count: number } {
  const rowEnd: number[] = [];
  const rows = runs.map(r => {
    let i = rowEnd.findIndex(e => r.spawnCall > e);
    if (i < 0 && rowEnd.length < maxRows) { i = rowEnd.length; rowEnd.push(0); }
    if (i < 0) i = rowEnd.indexOf(Math.min(...rowEnd));
    rowEnd[i] = Math.max(rowEnd[i], r.endCall);
    return i;
  });
  return { rows, count: rowEnd.length };
}

/** Where an event label goes: its row, which text variant fits, and whether it ends at its marker. */
export interface LabelPlacement {
  row: number;
  variant: number;
  anchorEnd: boolean;
}

/**
 * Places event labels in `rows` rows above the chart without overlap. Each
 * label has text variants, longest first, and starts just right of its marker,
 * or ends just left of it when it would cross `right`. Labels whose longest
 * texts would collide form a cluster; a cluster uses the first variant that
 * places all of its labels, else the one that places most. A label that fits
 * nowhere gets null and is not drawn.
 */
export function placeLabels(
  items: readonly { mx: number; widths: readonly number[] }[], right: number, rows = 2, pad = 8, gap = 3,
): (LabelPlacement | null)[] {
  const span = (i: number, variant: number): { from: number; anchorEnd: boolean; w: number } => {
    const { mx, widths } = items[i];
    const w = widths[Math.min(variant, widths.length - 1)];
    const anchorEnd = mx + gap + w > right;
    return { from: anchorEnd ? mx - gap - w : mx + gap, anchorEnd, w };
  };
  const order = items.map((_, i) => i).sort((a, b) => items[a].mx - items[b].mx);
  const clusters: number[][] = [];
  let reach = -Infinity;
  for (const i of order) {
    const s = span(i, 0);
    if (clusters.length === 0 || s.from > reach + pad) clusters.push([]);
    clusters[clusters.length - 1].push(i);
    reach = Math.max(reach, s.from + s.w);
  }

  const out: (LabelPlacement | null)[] = items.map(() => null);
  let end = new Array<number>(rows).fill(-Infinity);
  const variants = Math.max(1, ...items.map(it => it.widths.length));
  for (const cluster of clusters) {
    let best: { end: number[]; placed: [number, LabelPlacement][] } | null = null;
    for (let variant = 0; variant < variants; variant++) {
      const e = [...end];
      const placed: [number, LabelPlacement][] = [];
      for (const i of cluster) {
        const s = span(i, variant);
        const row = e.findIndex(x => s.from > x + pad);
        if (row < 0) continue;
        e[row] = s.from + s.w;
        placed.push([i, { row, variant: Math.min(variant, items[i].widths.length - 1), anchorEnd: s.anchorEnd }]);
      }
      if (!best || placed.length > best.placed.length) best = { end: e, placed };
      if (placed.length === cluster.length) break;
    }
    if (!best) continue;
    end = best.end;
    for (const [i, p] of best.placed) out[i] = p;
  }
  return out;
}

/** Spaced call-number ticks: about 14 across the axis, on multiples of 5. */
export function tickStep(count: number): number {
  return Math.max(1, Math.ceil(count / 14 / 5) * 5);
}

/** Plan-mode stretches as [from, to) call ranges. */
export function planBands(calls: readonly Pick<TimelineCall, 'n' | 'mode'>[]): { from: number; to: number }[] {
  const bands: { from: number; to: number }[] = [];
  let start: number | null = null;
  calls.forEach((k, i) => {
    const plan = k.mode === 'plan';
    if (plan && start === null) start = k.n;
    if (start !== null && (!plan || i === calls.length - 1)) {
      bands.push({ from: start, to: plan ? k.n + 1 : k.n });
      start = null;
    }
  });
  return bands;
}

/** Log scale for the interval strip: 1 s at the bottom, at least 3 days at the top. */
export function intervalScale(intervals: readonly number[], top: number, height: number): (sec: number) => number {
  const max = Math.log10(Math.max(3 * 86400, ...intervals));
  return sec => top + height - (Math.log10(Math.max(1, sec)) / max) * height;
}

/** Index of the call under an x position, or -1 outside the bars. */
export function callIndexAt(x: number, x0: number, barWidth: number, count: number): number {
  if (barWidth <= 0) return -1;
  const i = Math.floor((x - x0) / barWidth);
  return i >= 0 && i < count ? i : -1;
}

/** Zooming stops when a call's bar reaches this width, or the plot this width. */
const MAX_BAR = 24, MAX_PLOT = 40000;

/** Largest zoom for `calls` bars on a plot `fitWidth` pixels wide at fit; 1 when the bars are already wide. */
export function maxZoom(calls: number, fitWidth: number): number {
  if (calls <= 0 || fitWidth <= 0) return 1;
  return Math.max(1, Math.min(MAX_BAR * calls, MAX_PLOT) / fitWidth);
}

/** Zoom within [1, maxZoom]; anything within 5% of fit snaps to fit. */
export function clampZoom(zoom: number, calls: number, fitWidth: number): number {
  const z = Math.min(Number.isFinite(zoom) ? zoom : 1, maxZoom(calls, fitWidth));
  return z < 1.05 ? 1 : z;
}

/** scrollLeft that puts the plot point at `fraction` (0 = first call, 1 = last) under `viewX` in the viewport. */
export function anchoredScroll(x0: number, plotWidth: number, fraction: number, viewX: number): number {
  return Math.max(0, x0 + fraction * plotWidth - viewX);
}
