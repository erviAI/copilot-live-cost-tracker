/**
 * Renders the token story section of the session modal as an HTML string:
 * chips, legend, the SVG chart (bars, cost ribbon, markers, cost line,
 * subagent lane, interval strip), the subagent table and the facts.
 * Ported from the token story deck. Costs are Copilot's reported credits.
 */
import type {
  CompactionMarker, ModeMarker, SessionTimeline, TimelineCall, TimelineMarker, TimelineRun,
} from '../../domain/sessionTimeline.js';
import { escapeHtml, formatCost } from '../format.js';
import {
  STRUCTURAL_MARKERS, clampZoom, intervalScale, laneRows, maxZoom, niceMax, placeLabels, planBands, segments, storyView, tickStep,
  type Segment, type StoryView,
} from './layout.js';

// --- Formatting ---
export const fmtK = (n: number): string =>
  n >= 1e6 ? (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));
const fmtN = (n: number): string => Math.round(n).toLocaleString('en-US');
const fmtUsd = (n: number): string => '$' + (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
export const fmtUsd2 = (n: number): string => '$' + n.toFixed(2);
const pct = (a: number, b: number): string => b ? Math.round(a / b * 100) + '%' : '–';
const short = (m: string | null): string => (m || '?').replace(/^claude-/, '');
export const modeName = (m: string | null): string => m === 'interactive' ? 'agent' : (m ?? '?');
const time = (ms: number): string =>
  new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const dur = (s: number): string => s >= 86400 ? (s / 86400).toFixed(1) + ' d' : s >= 3600 ? (s / 3600).toFixed(1) + ' h'
  : s >= 60 ? Math.round(s / 60) + ' min' : Math.round(s) + ' s';
const esc = (s: string | null | undefined): string => escapeHtml(String(s ?? ''));
const r1 = (v: number): string => (Math.round(v * 10) / 10).toString();

// --- Subagent colours: one per agent, most expensive first ---
const AGENT_COLS = ['#f472b6', '#38bdf8', '#a3e635', '#fdba74', '#e879f9', '#5eead4', '#94a3b8'];
function agentColour(t: SessionTimeline, agent: string): string {
  const order = t.summary.subagents.map(a => a.agent);
  for (const r of t.runs) if (!order.includes(r.agent)) order.push(r.agent);
  return AGENT_COLS[Math.min(Math.max(0, order.indexOf(agent)), AGENT_COLS.length - 1)];
}
const agentShort = (a: string): string => a.startsWith('vscode-agent-') ? 'custom agent' : a;
const runName = (r: TimelineRun): string =>
  esc(agentShort(r.agent)) + (r.label && r.label !== r.agent ? ` <span class="story-muted">“${esc(r.label)}”</span>` : '');

// --- Geometry ---
const M = { l: 58, r: 72, t: 74, b: 34 };
const CHART_H = 380;
const STRIP_H = 84;
/** Bars narrower than this are drawn as stepped areas instead of one rect each. */
const THIN_BAR = 1.5;

interface Geometry {
  W: number; H: number; pw: number; ph: number; bw: number;
  laneH: number; laneTop: number; stripTop: number; stripH: number;
  x: (n: number) => number; y: (v: number) => number; yc: (v: number) => number;
  yMax: number; cMax: number;
  /** Clamped zoom, its maximum, and whether the chart is wider than the viewport. */
  zoom: number; zoomMax: number; scrolls: boolean;
}

/** Plot width at fit for a viewport `width` pixels wide. */
const fitPlotWidth = (width: number): number => Math.max(520, Math.floor(width)) - M.l - M.r;

function geometry(t: SessionTimeline, view: StoryView, width: number, laneCount: number, zoomIn: number): Geometry {
  const fit = fitPlotWidth(width);
  const zoom = clampZoom(zoomIn, view.calls.length, fit);
  const pw = Math.round(fit * zoom), W = M.l + pw + M.r;
  const laneH = view.runs.length ? 10 + laneCount * 13 : 0;
  const H = CHART_H + laneH + STRIP_H + 18;
  const ph = CHART_H - M.t - M.b;
  const bw = pw / view.calls.length;
  const limitMax = Math.max(0, ...view.calls.map(k => k.limit ?? 0));
  const peak = Math.max(0, ...view.calls.map(k => k.input));
  const yMax = niceMax(Math.max(peak, limitMax) * 1.04);
  const cMax = niceMax(t.summary.usd * 1.08);
  return {
    W, H, pw, ph, bw, laneH, laneTop: CHART_H + 2, stripTop: CHART_H + laneH + 8, stripH: STRIP_H - 14,
    x: n => M.l + (n - view.first) * bw,
    y: v => M.t + ph - v / yMax * ph,
    yc: v => M.t + ph - v / cMax * ph,
    yMax, cMax,
    zoom, zoomMax: maxZoom(view.calls.length, fit), scrolls: zoom > 1,
  };
}

function svgText(x: number, y: number, s: string, cls = '', extra = ''): string {
  return `<text x="${r1(x)}" y="${r1(y)}"${cls ? ` class="${cls}"` : ''}${extra ? ' ' + extra : ''}>${esc(s)}</text>`;
}

/** Bars per call: cache read, cache write, uncached, stacked. */
function barsSvg(calls: TimelineCall[], g: Geometry): string {
  if (calls.length === 0) return '';
  const series: [keyof TimelineCall, string][] = [['cacheRead', 'story-read'], ['cacheWrite', 'story-write'], ['uncached', 'story-unc']];
  const out: string[] = [];
  if (g.bw >= THIN_BAR) {
    const gap = g.bw > 4 ? Math.min(1.5, g.bw * .15) : 0;
    for (const k of calls) {
      let acc = 0;
      for (const [key, cls] of series) {
        const v = k[key] as number;
        if (v > 0) {
          const top = g.y(acc + v);
          out.push(`<rect class="${cls}" x="${r1(g.x(k.n) + gap / 2)}" y="${r1(top)}" width="${r1(Math.max(.6, g.bw - gap))}" height="${r1(g.y(acc) - top)}"/>`);
        }
        acc += v;
      }
    }
    return out.join('');
  }
  // Stepped areas: the top edge of each stack layer, left to right, then the bottom edge back.
  let lower = calls.map(() => 0);
  for (const [key, cls] of series) {
    const upper = calls.map((k, i) => lower[i] + (k[key] as number));
    let d = '';
    calls.forEach((k, i) => { d += `${i ? 'L' : 'M'}${r1(g.x(k.n))},${r1(g.y(upper[i]))}H${r1(g.x(k.n) + g.bw)}`; });
    for (let i = calls.length - 1; i >= 0; i--) d += `L${r1(g.x(calls[i].n) + g.bw)},${r1(g.y(lower[i]))}H${r1(g.x(calls[i].n))}`;
    out.push(`<path class="${cls}" d="${d}Z"/>`);
    lower = upper;
  }
  return out.join('');
}

/** Event label: long text, short text, class. */
function markerLabel(mk: TimelineMarker, rebuilt: boolean): [string, string, string] {
  switch (mk.type) {
    case 'compact': {
      const tokens = `${fmtK(mk.tokensBefore ?? 0)}→${fmtK(mk.tokensAfter ?? 0)}`;
      return [`${mk.manual ? '/compact' : 'auto-compact'} ${tokens}`, mk.manual ? '/compact ' + tokens : tokens, 'story-compact'];
    }
    case 'model': return ['model → ' + short(mk.to), short(mk.to), 'story-model'];
    case 'fork': return ['fork of ' + (mk.parent ?? 'parent'), 'fork', 'story-out'];
    case 'mode': return ['mode → ' + modeName(mk.to) + (rebuilt ? ' (prompt rebuilt)' : ''), modeName(mk.to) + (rebuilt ? ' (rebuilt)' : ''), 'story-planc'];
    default: return ['', '', ''];
  }
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
/** Width of an event label in pixels: measured in the webview, estimated elsewhere. */
function labelWidth(s: string): number {
  if (measureCtx === undefined) {
    measureCtx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (measureCtx) measureCtx.font = `600 11.5px ${getComputedStyle(document.body).fontFamily || 'sans-serif'}`;
  }
  return Math.ceil(measureCtx ? measureCtx.measureText(s).width : s.length * 7.4);
}

/** The whole chart as SVG: one SVG sized to `width` at fit, or a scrolling one with pinned axes when zoomed in. */
export function chartSvg(t: SessionTimeline, view: StoryView, width: number, showParent: boolean, zoom = 1): string {
  const { calls, runs, first } = view;
  const n = calls.length;
  const lane = laneRows(runs);
  const g = geometry(t, view, width, lane.count, zoom);
  const { x, y, yc, bw, ph, pw } = g;
  const own = calls.filter(k => !k.parent);
  const last = calls[n - 1];
  const out: string[] = [];
  // Axis labels; drawn in the chart at fit, pinned beside it when it scrolls.
  const axisL: string[] = [], axisR: string[] = [];

  // Fork band: the parent's calls, greyed.
  if (first < view.ownFrom) {
    out.push(`<rect class="story-parent-band" x="${r1(x(first))}" y="${M.t}" width="${r1(x(view.ownFrom) - x(first))}" height="${r1(ph)}"/>`);
    out.push(svgText(x(first) + 6, M.t + 16, `history copied from ${t.fork?.parent ?? 'the parent'} (not counted)`));
  }
  for (const b of planBands(calls)) {
    out.push(`<rect class="story-plan-band" x="${r1(x(b.from))}" y="${M.t}" width="${r1(x(b.to) - x(b.from))}" height="${r1(ph)}"/>`);
    out.push(svgText(x(b.from) + 4, M.t + ph - 6, 'plan mode', 'story-planc'));
  }

  // Grid and axes.
  for (let i = 0; i <= 5; i++) {
    const yy = y(g.yMax * i / 5);
    out.push(`<line class="story-grid" x1="${M.l}" x2="${r1(M.l + pw)}" y1="${r1(yy)}" y2="${r1(yy)}"/>`);
    axisL.push(svgText(M.l - 8, yy + 4, fmtK(g.yMax * i / 5), '', 'text-anchor="end"'));
    axisR.push(svgText(M.l + pw + 8, yc(g.cMax * i / 5) + 4, fmtUsd(g.cMax * i / 5), 'story-costc'));
  }
  const midY = M.t + ph / 2;
  axisL.push(svgText(14, midY, 'tokens sent per call', '', `text-anchor="middle" transform="rotate(-90 14 ${r1(midY)})"`));
  axisR.push(svgText(g.W - 10, midY, 'cumulative cost (USD)', 'story-costc', `text-anchor="middle" transform="rotate(90 ${g.W - 10} ${r1(midY)})"`));
  const step = tickStep(n);
  for (let i = first; i <= last.n; i++) {
    if (i % step !== 0 && i !== first) continue;
    out.push(svgText(x(i) + bw / 2, M.t + ph + 26, String(i), '', 'text-anchor="middle"'));
  }

  // Cost per phase.
  const segs = segments(view);
  if (segs.length > 1 || segs.some(s => s.subUsd + s.compUsd + s.outsideUsd >= .005)) {
    segs.forEach((s, i) => {
      const sx = x(s.from), sw = x(s.to) - x(s.from), rw = Math.max(0, sw - 2);
      const cls = s.parent ? 'story-seg story-seg-parent' : s.mode === 'plan' ? 'story-seg story-seg-plan' : 'story-seg';
      out.push(`<rect class="${cls}" x="${r1(sx + 1)}" y="${M.t - 22}" width="${r1(rw)}" height="18" rx="3"/>`);
      let ox = sx + 1 + rw * s.mainUsd / (s.usd || 1);
      for (const [v, c] of [[s.subUsd, 'story-seg-sub'], [s.compUsd, 'story-seg-comp'], [s.outsideUsd, 'story-seg-outside']] as [number, string][]) {
        const w = rw * v / (s.usd || 1);
        if (w >= .5) out.push(`<rect class="${c}" x="${r1(ox)}" y="${M.t - 22}" width="${r1(w)}" height="18"/>`);
        ox += w;
      }
      const full = `${fmtUsd(s.usd)} · ${s.calls} calls · ${fmtUsd2(s.usd / s.calls)}/call`;
      const mid = `${fmtUsd(s.usd)} · ${fmtUsd2(s.usd / s.calls)}/call`;
      const lab = full.length * 6.2 < sw - 8 ? full : mid.length * 6.2 < sw - 8 ? mid : fmtUsd(s.usd).length * 7 < sw - 6 ? fmtUsd(s.usd) : '';
      if (lab) out.push(svgText(sx + sw / 2, M.t - 9, lab, 'story-fg', 'text-anchor="middle"'));
      out.push(`<rect class="story-tip-target" data-story-seg="${i}" x="${r1(sx + 1)}" y="${M.t - 22}" width="${r1(rw)}" height="18"/>`);
    });
  }

  // Bars: the parent's greyed, then the session's own.
  out.push(`<g class="story-parent-calls">${barsSvg(calls.filter(k => k.parent), g)}</g>`);
  out.push(barsSvg(own, g));
  for (const k of calls) {
    if (k.cacheExpired) out.push(`<circle class="story-expired-dot${k.parent ? ' story-parent-calls' : ''}" cx="${r1(x(k.n) + bw / 2)}" cy="${r1(y(k.input) - 7)}" r="3.5"/>`);
  }

  // Subagent spawn glyphs above the call whose tool call started the run.
  const spawnAt = new Map<number, TimelineRun[]>();
  for (const r of runs) if (r.spawnCall >= first) spawnAt.set(r.spawnCall, [...(spawnAt.get(r.spawnCall) ?? []), r]);
  const byN = new Map(calls.map(k => [k.n, k]));
  for (const [call, rs] of spawnAt) {
    const k = byN.get(call);
    if (!k) continue;
    const top = rs.reduce((a, r) => r.usd > a.usd ? r : a);
    const col = agentColour(t, top.agent);
    const cx = x(k.n) + bw / 2, cy = y(k.input) - (k.cacheExpired ? 17 : 8);
    out.push(`<path class="story-spawn" d="M${r1(cx)},${r1(cy - 5)}l5,5l-5,5l-5,-5z" style="fill:${col}"/>`);
    if (rs.length > 1) out.push(svgText(cx + 6, cy + 1, '×' + rs.length, 'story-spawn-count', `style="fill:${col}"`));
  }

  // Context limit as a step line.
  let ld = '';
  for (const k of calls) if (k.limit) ld += `${ld ? 'L' : 'M'}${r1(x(k.n))},${r1(y(k.limit))}H${r1(x(k.n) + bw)}`;
  if (ld) {
    out.push(`<path class="story-limit" d="${ld}"/>`);
    const lim = last.limit;
    if (lim) {
      let from = last;
      for (let i = n - 1; i >= 0 && calls[i].limit === lim; i--) from = calls[i];
      out.push(svgText(x(from.n) + 6, y(lim) - 6, 'context limit ' + fmtK(lim), 'story-limit-label'));
    }
  }

  // Prompt ticks under the axis.
  for (const p of view.markers) {
    if (p.type !== 'prompt' || p.after) continue;
    const px = x(p.call) + bw / 2, py = M.t + ph + 3;
    out.push(`<path class="story-prompt${p.mode === 'plan' ? ' story-prompt-plan' : ''}${p.steered ? ' story-prompt-steered' : ''}" d="M${r1(px)},${r1(py)}l-4,8h8z"/>`);
  }

  // Structural events, labels staggered in two rows above the ribbon.
  const groups = new Map<string, TimelineMarker[]>();
  for (const mk of view.markers) {
    const key = mk.after ? 'end' : String(mk.call);
    groups.set(key, [...(groups.get(key) ?? []), mk]);
  }
  const failedCompact = (mk: TimelineMarker): boolean => mk.type === 'compact' && !mk.ok;
  const events = [...groups.entries()]
    .map(([key, mks]) => ({ key, mks, evs: mks.filter(mk => STRUCTURAL_MARKERS.has(mk.type) && !failedCompact(mk)) }))
    .filter(e => e.evs.length > 0 || e.mks.some(failedCompact));
  const dense = events.filter(e => e.evs.length).length > 12;
  const costPoints: TimelineCall[] = [];
  const labelled: { mx: number; parts: [string, string, string][]; cls: string }[] = [];
  for (const { key, evs } of events) {
    const atEnd = key === 'end';
    const call = atEnd ? last.n : Number(key);
    const mx = atEnd ? x(last.n) + bw : x(call);
    // A cancelled compaction changed nothing: a faint line, no label, explained in the call tooltip.
    if (!evs.length) {
      out.push(`<line class="story-event story-compact story-event-failed" x1="${r1(mx)}" x2="${r1(mx)}" y1="${M.t - 24}" y2="${r1(M.t + ph)}"/>`);
      continue;
    }
    const rebuilt = evs.some(mk => mk.type === 'mode' && mk.verdict?.kind === 'rebuilt');
    const parts = evs.map(mk => markerLabel(mk, rebuilt));
    const cls = parts[0][2];
    const auto = evs.every(mk => mk.type === 'compact' && !mk.manual);
    const faint = dense && auto;
    out.push(`<line class="story-event ${cls}${auto ? ' story-event-auto' : ''}${faint ? ' story-event-faint' : ''}" x1="${r1(mx)}" x2="${r1(mx)}" y1="${M.t - 24}" y2="${r1(M.t + ph)}"/>`);
    if (!faint) labelled.push({ mx, parts, cls });
    const prev = atEnd ? last : byN.get(call - 1);
    if (prev && !prev.parent) costPoints.push(prev);
  }
  // Long labels where they fit, short ones where they don't; the rest show on hover.
  const texts = labelled.map(l => [0, 1].map(v => l.parts.map(p => p[v]).join(' · ')));
  const placed = placeLabels(labelled.map((l, i) => ({ mx: l.mx, widths: texts[i].map(labelWidth) })), g.W - 4);
  labelled.forEach((l, i) => {
    const at = placed[i];
    if (!at) return;
    const ly = M.t - 54 + at.row * 16;
    const spans = l.parts.map((p, j) => `<tspan class="${p[2]}">${esc((j ? ' · ' : '') + p[at.variant])}</tspan>`).join('');
    out.push(`<text class="story-event-label" x="${r1(at.anchorEnd ? l.mx - 3 : l.mx + 3)}" y="${ly}"${at.anchorEnd ? ' text-anchor="end"' : ''}>${spans}</text>`);
    out.push(`<line class="story-event-tick ${l.cls}" x1="${r1(l.mx)}" x2="${r1(l.mx)}" y1="${ly + 3}" y2="${M.t - 24}"/>`);
  });
  if (costPoints.length === 0 && own.length > 3) for (const q of [.25, .5, .75]) costPoints.push(own[Math.floor(own.length * q)]);

  // Cumulative cost of the session's own calls, ending on the total.
  if (own.length) {
    const total = t.summary.usd;
    let cd = `M${r1(x(own[0].n))},${r1(yc(0))}`;
    for (const k of own) cd += `L${r1(x(k.n) + bw)},${r1(yc(k.cumUsd))}`;
    const ex = x(last.n) + bw, ey = yc(total);
    if (Math.abs(total - own[own.length - 1].cumUsd) > 1e-9) cd += `L${r1(ex)},${r1(ey)}`;
    out.push(`<path class="story-cost-halo" d="${cd}"/><path class="story-cost" d="${cd}"/>`);
    // Cost outside the log, where a checkpoint first showed it.
    for (const mk of view.markers) {
      if (mk.type !== 'outside') continue;
      const k = mk.after ? last : byN.get(mk.call);
      if (!k || k.parent) continue;
      const cy = mk.after ? ey : yc(k.cumUsd);
      out.push(`<rect class="story-outside" x="${r1(x(k.n) + bw - 4)}" y="${r1(cy - 4)}" width="8" height="8" transform="rotate(45 ${r1(x(k.n) + bw)} ${r1(cy)})"/>`);
    }
    const placed: [number, number][] = [];
    for (const k of costPoints) {
      const cx = x(k.n) + bw, cy = yc(k.cumUsd);
      if (Math.abs(cx - ex) < 120 && Math.abs(cy - ey) < 30) continue;
      if (placed.some(p => Math.abs(p[0] - cx) < 46 && Math.abs(p[1] - cy) < 18)) continue;
      placed.push([cx, cy]);
      out.push(`<circle class="story-cost-dot" cx="${r1(cx)}" cy="${r1(cy)}" r="4"/>`);
      out.push(svgText(cx - 6, cy - 8, fmtUsd(k.cumUsd), 'story-costc story-bold', 'text-anchor="end"'));
    }
    out.push(`<circle class="story-cost-dot" cx="${r1(ex)}" cy="${r1(ey)}" r="5.5"/>`);
    out.push(svgText(ex - 8, ey - 10, 'total ' + fmtUsd2(total), 'story-costc story-total', 'text-anchor="end"'));
  }

  // Interval strip: time since the previous request started (log scale) against the cache TTL.
  const { stripTop: sy0, stripH: sh } = g;
  const ys = intervalScale(calls.map(k => k.intervalSec), sy0, sh);
  out.push(`<rect class="story-strip" x="${M.l}" y="${r1(sy0)}" width="${r1(pw)}" height="${r1(sh)}"/>`);
  for (const [v, l] of [[60, '1 min'], [3600, '1 h'], [86400, '1 d']] as [number, string][]) {
    out.push(`<line class="story-grid" x1="${M.l}" x2="${r1(M.l + pw)}" y1="${r1(ys(v))}" y2="${r1(ys(v))}"/>`);
    axisL.push(svgText(M.l - 8, ys(v) + 4, l, '', 'text-anchor="end"'));
  }
  axisL.push(svgText(14, sy0 + sh / 2, 'gap', '', `text-anchor="middle" transform="rotate(-90 14 ${r1(sy0 + sh / 2)})"`));
  const gap = bw > 4 ? Math.min(1.5, bw * .15) : 0;
  for (const k of calls.slice(1)) {
    if (!k.intervalSec) continue;
    const top = ys(k.intervalSec);
    out.push(`<rect class="${k.cacheExpired ? 'story-gap story-gap-expired' : 'story-gap'}${k.parent ? ' story-parent-calls' : ''}" x="${r1(x(k.n) + gap / 2)}" y="${r1(top)}" width="${r1(Math.max(.6, bw - gap))}" height="${r1(sy0 + sh - top)}"/>`);
  }
  let td = '';
  calls.slice(1).forEach((k, i) => {
    const ttl = calls[i].ttlSec;
    if (ttl) td += `${td ? 'L' : 'M'}${r1(x(k.n))},${r1(ys(ttl))}H${r1(x(k.n) + bw)}`;
  });
  if (td) {
    out.push(`<path class="story-ttl" d="${td}"/>`);
    axisR.push(svgText(M.l + pw + 6, ys(last.ttlSec ?? 300) + 4, 'TTL ' + t.summary.ttlSec.map(dur).join(' / '), 'story-bad'));
  }
  let stripEnd = -Infinity;
  for (const k of calls) {
    if (!k.cacheExpired) continue;
    const lx = x(k.n) + bw / 2, lab = dur(k.intervalSec);
    if (lx < stripEnd + 6) continue;
    stripEnd = lx + lab.length * 6 + 4;
    out.push(svgText(lx + 3, Math.max(sy0 + 10, ys(k.intervalSec) - 3), lab, 'story-bad'));
  }
  const caption = `model call #  (main agent; ▲ = your prompt${runs.length ? '; ◆ = subagent started' : ''}) · lower strip: time since the previous request started, log scale`;
  if (!g.scrolls) out.push(svgText(M.l + pw / 2, g.H - 2, caption, '', 'text-anchor="middle"'));

  // One hover and click target for every call, plus the highlight it moves.
  const hitH = sy0 + sh - M.t;
  out.push(`<rect class="story-hl" x="0" y="${M.t}" width="0" height="${r1(hitH)}"/>`);
  out.push(`<rect class="story-hit" x="${M.l}" y="${M.t}" width="${r1(pw)}" height="${r1(hitH)}"/>`);

  // Subagent lane, last so its bars get their own tooltips.
  if (runs.length) {
    const ly0 = g.laneTop;
    out.push(`<rect class="story-strip" x="${M.l}" y="${r1(ly0)}" width="${r1(pw)}" height="${r1(g.laneH - 4)}"/>`);
    axisL.push(svgText(M.l - 8, ly0 + (g.laneH - 4) / 2 + 4, 'subagents', 'story-subc', 'text-anchor="end"'));
    runs.forEach((r, i) => {
      const x1 = x(Math.max(r.spawnCall, first)) + bw / 2, x2 = x(r.endCall) + bw / 2, w = Math.max(4, x2 - x1);
      const ry = ly0 + 4 + lane.rows[i] * 13;
      const col = agentColour(t, r.agent);
      out.push(`<rect class="story-run${r.parent ? ' story-parent-calls' : ''}" x="${r1(x1)}" y="${r1(ry)}" width="${r1(w)}" height="10" rx="2" style="fill:${col}"/>`);
      const lab = `${agentShort(r.agent)} ${fmtUsd2(r.usd)}`;
      if (lab.length * 5.6 < w - 6) out.push(svgText(x1 + 4, ry + 8.5, lab, 'story-run-label'));
      out.push(`<rect class="story-tip-target" data-story-run="${t.runs.indexOf(r)}" x="${r1(x1)}" y="${r1(ry - 1)}" width="${r1(w)}" height="12"/>`);
    });
  }

  const data = ` data-story-session="${esc(t.sessionId)}" data-x0="${M.l}" data-bw="${bw}" data-first="${first}" data-n="${n}"` +
    ` data-show-parent="${showParent ? 1 : 0}" data-zoom="${g.zoom}" data-zoom-max="${g.zoomMax}"`;
  const H = r1(g.H);
  if (!g.scrolls) {
    return `<svg class="story-svg" width="${g.W}" height="${H}" viewBox="0 0 ${g.W} ${H}" role="img" aria-label="Token story chart"${data}>` +
      out.join('') + axisL.join('') + axisR.join('') + '</svg>';
  }
  // Zoomed in: the chart scrolls sideways, the axes stay pinned left and right over it.
  const rx = g.W - M.r;
  return `<div class="story-scroll" data-story-scroll="${esc(t.sessionId)}"><div class="story-scroll-inner">` +
    `<svg class="story-axis story-axis-l" width="${M.l}" height="${H}" viewBox="0 0 ${M.l} ${H}" style="margin-right:-${M.l}px" aria-hidden="true">${axisL.join('')}</svg>` +
    `<svg class="story-svg" width="${g.W}" height="${H}" viewBox="0 0 ${g.W} ${H}" role="img" aria-label="Token story chart"${data}>${out.join('')}</svg>` +
    `<svg class="story-axis story-axis-r" width="${M.r}" height="${H}" viewBox="${rx} 0 ${M.r} ${H}" style="margin-left:-${M.r}px" aria-hidden="true">${axisR.join('')}</svg>` +
    `</div></div><div class="story-caption">${esc(caption)}</div>`;
}

// --- Tooltips ---
function tipTable(rows: [string, string, string?][]): string {
  return '<table>' + rows.map(([l, v, cls]) => `<tr><td${cls ? ` class="${cls}"` : ''}>${l}</td><td class="story-num${cls ? ' ' + cls : ''}">${v}</td></tr>`).join('') + '</table>';
}

function markerText(mk: TimelineMarker): string {
  switch (mk.type) {
    case 'compact': return mk.ok
      ? `${mk.manual ? '/compact' : 'auto-compaction'} ${fmtN(mk.tokensBefore ?? 0)} → ${fmtN(mk.tokensAfter ?? 0)} (summary ${fmtUsd2(mk.usd)})`
      : `${mk.manual ? '/compact' : 'auto-compaction'} at ${fmtN(mk.tokensBefore ?? 0)} ${esc(mk.outcome ?? 'failed')}, context unchanged (summary ${fmtUsd2(mk.usd)})`;
    case 'mode': return 'mode → ' + modeName(mk.to) + (mk.verdict ? ` (cache ${mk.verdict.kind}, ${pct(mk.verdict.share, 1)} read)` : '');
    case 'model': return 'model ' + esc(short(mk.from)) + ' → ' + esc(short(mk.to));
    case 'rebuild': return 'prompt rebuilt (instruction update)';
    case 'fork': return 'forked from ' + esc(mk.parent ?? 'the parent') + ' here';
    case 'expired': return `cache expired: ${dur(mk.intervalSec)} since the previous request (TTL ${dur(mk.ttlSec ?? 0)}), ≈ ${fmtUsd2(mk.extraUsd)} extra`;
    case 'outside': return `${fmtUsd2(mk.usd)} in Copilot's total with no logged call`;
    default: return '';
  }
}

/** Tooltip for the call at index `i` of the drawn calls. */
export function callTooltip(t: SessionTimeline, showParent: boolean, i: number): string {
  const view = storyView(t, showParent);
  const k = view.calls[i];
  if (!k) return '';
  const mks = view.markers.filter(mk => mk.call === k.n && !mk.after || mk.after && i === view.calls.length - 1);
  const evs = mks.filter(mk => mk.type !== 'prompt').map(mk => (mk.after ? 'after this call: ' : '') + markerText(mk));
  const pr = mks.find(mk => mk.type === 'prompt');
  const spawned = view.runs.filter(r => r.spawnCall === k.n);
  const rows: [string, string, string?][] = [
    ['cache read', fmtN(k.cacheRead), 'story-read-text'],
    ['cache write', fmtN(k.cacheWrite), 'story-write-text'],
    ['uncached', fmtN(k.uncached), 'story-unc-text'],
    ['input total', fmtN(k.input)],
    ['output', fmtN(k.output), 'story-out-text'],
    ['call cost', fmtUsd2(k.usd)],
  ];
  if (k.subagentUsd) rows.push(['+ subagents', fmtUsd2(k.subagentUsd)]);
  if (k.compactionUsd) rows.push(['+ compaction', fmtUsd2(k.compactionUsd)]);
  if (k.outsideUsd) rows.push(['+ outside the log', fmtUsd2(k.outsideUsd)]);
  rows.push([k.parent ? 'parent total' : 'cumulative', fmtUsd2(k.cumUsd), 'story-costc']);
  if (i > 0) rows.push(['since prev. request', dur(k.intervalSec), 'story-muted']);
  rows.push(['call duration', dur(k.durationSec), 'story-muted']);
  return `<b>Call ${k.n}</b> <span class="story-muted">${time(k.at)}</span>` +
    (k.parent ? ' <span class="story-muted">· copied from the parent</span>' : '') +
    `<br><span class="story-muted">${esc(modeName(k.mode))} · ${esc(short(k.model))}${pr && pr.type === 'prompt' ? ' · after prompt ' + pr.index : ''}</span>` +
    (evs.length ? `<div class="story-tip-events">${evs.join('<br>')}</div>` : '') +
    (spawned.length ? '<div class="story-tip-events">' + spawned.map(r =>
      `<span style="color:${agentColour(t, r.agent)}">◆</span> started ${runName(r)} · ${r.calls} calls · ${fmtUsd2(r.usd)}`).join('<br>') + '</div>' : '') +
    tipTable(rows) +
    (k.turnId && !k.parent ? '<div class="story-muted">Click to open this prompt below.</div>' : '');
}

export function segmentTooltip(t: SessionTimeline, showParent: boolean, i: number): string {
  const s: Segment | undefined = segments(storyView(t, showParent))[i];
  if (!s) return '';
  const rows: [string, string, string?][] = [['main agent', fmtUsd2(s.mainUsd)], ['subagents', fmtUsd2(s.subUsd), 'story-subc'], ['compaction', fmtUsd2(s.compUsd)]];
  if (s.outsideUsd) rows.push(['outside the log', fmtUsd2(s.outsideUsd)]);
  rows.push(['phase total', fmtUsd2(s.usd), 'story-costc']);
  return `<b>Calls ${s.from}–${s.to - 1}</b> <span class="story-muted">${esc(modeName(s.mode))} · ${esc(short(s.model))}${s.parent ? ' · copied from the parent' : ''}</span>` + tipTable(rows);
}

export function runTooltip(t: SessionTimeline, i: number): string {
  const r = t.runs[i];
  if (!r) return '';
  const unc = Math.max(0, r.input - r.cacheRead - r.cacheWrite);
  const rows: [string, string, string?][] = [
    ['model calls', String(r.calls)],
    ['cache read', `${fmtN(r.cacheRead)} (${pct(r.cacheRead, r.input)})`, 'story-read-text'],
    ['cache write', fmtN(r.cacheWrite), 'story-write-text'],
    ['uncached', fmtN(unc), 'story-unc-text'],
    ['input total', fmtN(r.input)],
    ['output', fmtN(r.output), 'story-out-text'],
    ['cost', fmtUsd2(r.usd), 'story-costc'],
  ];
  if (r.durationSec !== null) rows.push(['duration', dur(r.durationSec), 'story-muted']);
  return `<b style="color:${agentColour(t, r.agent)}">◆</b> <b>${runName(r)}</b><br>` +
    `<span class="story-muted">${esc(short(r.model))} · ${esc(r.exec)} · started in ${esc(modeName(r.mode))} mode at call ${r.spawnCall}` +
    `${r.status === 'failed' ? ' · <span class="story-bad">failed</span>' : r.status === 'running' ? ' · running' : ''}</span>` +
    tipTable(rows) +
    `<div class="story-muted">Cost added to the cost line at call${r.endCall > r.spawnCall + 1 ? 's up to' : ''} ${r.endCall}.</div>`;
}

// --- Chips, legend, table, facts ---
function chips(t: SessionTimeline): string {
  const s = t.summary;
  const ch = (v: string, l: string, cls = '', sub = '', tip = ''): string =>
    `<div class="story-chip ${cls}"${tip ? ` title="${esc(tip)}"` : ''}><b class="story-num">${esc(v)}</b><span>${esc(l)}</span>` +
    (sub ? `<em>${esc(sub)}</em>` : '') + '</div>';
  const comps = t.markers.filter((m): m is CompactionMarker => m.type === 'compact' && (m.after || m.call > (t.fork?.forkAt ?? 0)));
  const compIn = comps.reduce((a, m) => a + (m.input ?? 0), 0), compRead = comps.reduce((a, m) => a + (m.cacheRead ?? 0), 0);
  const inputShare = s.inputTokens ? s.cacheReadTokens / s.inputTokens : 0;
  const allShare = s.inputTokens + compIn ? (s.cacheReadTokens + compRead) / (s.inputTokens + compIn) : 0;
  return '<div class="story-chips">' +
    ch(formatCost(s.usd), 'Copilot reported', 'story-chip-cost') +
    ch(String(s.calls), 'agent calls', '', s.summaryCalls ? `+${s.summaryCalls} compaction summar${s.summaryCalls > 1 ? 'ies' : 'y'}` : '',
      'Main-agent model calls that reported usage. The line above also counts compaction summaries and calls aborted before they reported usage.') +
    ch(String(s.prompts), 'prompts', '', s.steered ? `+${s.steered} sent while working` : '',
      'Prompts that started a turn. A message sent while the agent was still working joins the running turn.') +
    ch(fmtK(s.inputTokens), 'agent input sent', '', compIn ? `+${fmtK(compIn)} in summaries` : '') +
    ch(Math.round(inputShare * 100) + '%', 'of agent input from cache', '', compIn ? `${Math.round(allShare * 100)}% with summaries` : '') +
    ch(fmtK(s.peakContext), 'peak context') +
    ch(String(s.compactions), 'compactions') +
    (s.subagentUsd >= .01 ? ch(fmtUsd2(s.subagentUsd), 'subagents') : '') +
    ch(String(s.cacheExpiries), 'cache expiries', s.cacheExpiries ? 'story-chip-bad' : '') +
    ch(s.models.map(short).join(' + ') || '–', s.models.length > 1 ? 'models' : 'model') +
    ch(s.modes.map(modeName).join(' → ') || '–', s.modes.length > 1 ? 'modes' : 'mode') +
    '</div>';
}

interface DriverPart { label: string; usd: number; cls: string; detail?: string }

/** A titled stacked bar with one-line keys; parts under half a cent are left out of the bar but not the total. */
function stack(title: string, parts: DriverPart[], total: number, footer: string): string {
  const shown = parts.filter(p => p.usd >= .005);
  const tip = (p: DriverPart): string => esc(`${p.label}: ${fmtUsd2(p.usd)} (${pct(p.usd, total)})${p.detail ? ' · ' + p.detail : ''}`);
  const bar = shown.map(p => `<div class="${p.cls}" style="width:${(p.usd / total * 100).toFixed(2)}%" title="${tip(p)}"></div>`).join('');
  const keys = shown.map(p => `<span title="${tip(p)}"><i class="story-key ${p.cls}"></i>${esc(p.label)} ` +
    `<b class="story-num">${fmtUsd2(p.usd)}</b> <span class="story-muted">${pct(p.usd, total)}</span></span>`).join('');
  return `<div class="story-driver"><div class="story-driver-head"><span>${title}</span><b class="story-num">${fmtUsd2(total)}</b></div>` +
    `<div class="story-stack">${bar}</div><div class="story-stack-keys">${keys}</div>` +
    (footer ? `<div class="story-driver-foot">${footer}</div>` : '') + '</div>';
}

/** What the money was spent on, by token type, and what made the cache writes happen. */
function costDrivers(t: SessionTimeline): string {
  const s = t.summary, c = s.callCost;
  if (s.usd <= 0 || !s.calls) return '';
  const rate = s.models.length === 1 ? t.rates[s.models[0]] ?? {} : {};
  const tok = (n: number, type: string): string => fmtK(n) + ' tokens' + (rate[type] ? ` × ${fmtUsd2(rate[type])}/M` : '');
  const uncached = t.calls.reduce((a, k) => a + (k.parent ? 0 : k.uncached), 0);
  const parts: DriverPart[] = [
    { label: 'cache write', usd: c.cacheWrite, cls: 'story-d-write', detail: tok(s.cacheWriteTokens, 'cache_write') },
    { label: 'cache read', usd: c.cacheRead, cls: 'story-d-read', detail: tok(s.cacheReadTokens, 'cache_read') },
    { label: 'output', usd: c.output, cls: 'story-d-out', detail: tok(s.outputTokens, 'output') },
    { label: 'uncached', usd: c.input, cls: 'story-d-unc', detail: 'uncached input, ' + tok(uncached, 'input') },
    { label: 'other', usd: c.other, cls: 'story-d-other', detail: 'billed but not split by token type' },
    { label: 'summaries', usd: s.compactionUsd, cls: 'story-d-comp', detail: 'compaction summary calls' },
    { label: 'subagents', usd: s.subagentUsd, cls: 'story-d-sub' },
    { label: 'outside log', usd: s.outsideUsd, cls: 'story-d-outside', detail: 'reported by Copilot, not in the log' },
  ];
  const n = s.calls, avg = (x: number): string => fmtK(x / n);
  const perCall = (c.input + c.cacheRead + c.cacheWrite + c.output + c.other) / n;
  const average = `Average agent call <b class="story-num">${fmtUsd2(perCall)}</b>: ` +
    `${avg(s.cacheReadTokens)} read · ${avg(s.cacheWriteTokens)} written · ${avg(s.outputTokens)} output`;

  const w = s.writeCauses;
  const causes: DriverPart[] = [
    { label: 'growth', usd: w.growth, cls: 'story-d-write', detail: 'new turns added to the prompt' },
    { label: 'compaction', usd: w.compaction, cls: 'story-d-comp', detail: 'the summary replaced the history' },
    { label: 'cache expiry', usd: w.expiry, cls: 'story-d-expired', detail: 'idle longer than the cache lifetime' },
    { label: 'rebuilt', usd: w.rebuilt, cls: 'story-d-plan', detail: 'model switch, or mode switch / instruction update' },
    { label: 'start', usd: w.start, cls: 'story-d-other', detail: 'first call of the session' },
  ];
  const expiry = s.expiryExtraUsd >= .005
    ? `<span class="story-expired-text">Cache expiries cost ≈ <b class="story-num">${fmtUsd2(s.expiryExtraUsd)}</b> more than reading the cache back.</span>`
    : '';
  const writes = c.cacheWrite >= .01 ? stack('Why the cache was written', causes, c.cacheWrite, expiry) : '';
  return `<div class="story-drivers">${stack('Where the money went', parts, s.usd, average)}${writes}</div>`;
}

function legend(t: SessionTimeline, view: StoryView): string {
  const has = (type: TimelineMarker['type']): boolean => view.markers.some(m => m.type === type);
  const comps = view.markers.filter((m): m is CompactionMarker => m.type === 'compact');
  const items = [
    '<span><i class="story-key story-read"></i>cache read</span>',
    '<span><i class="story-key story-write"></i>cache write</span>',
    '<span><i class="story-key story-unc"></i>uncached input</span>',
    '<span><i class="story-key story-key-line story-cost-bg"></i>cumulative cost (Copilot reported)</span>',
  ];
  if (view.calls.some(k => k.limit)) items.push('<span><i class="story-key story-key-dash story-limit-border"></i>context limit</span>');
  if (view.calls.some(k => k.mode === 'plan')) items.push('<span><i class="story-key story-plan-band story-key-plan"></i>plan mode</span>');
  if (has('mode')) items.push('<span><i class="story-key story-key-line story-planc-bg"></i>mode switch</span>');
  if (has('model')) items.push('<span><i class="story-key story-key-line story-model-bg"></i>model switch</span>');
  if (comps.some(m => m.manual)) items.push('<span><i class="story-key story-key-line story-compact-bg"></i>/compact</span>');
  if (comps.some(m => !m.manual)) items.push('<span><i class="story-key story-key-dash story-compact-border"></i>auto-compaction</span>');
  if (view.calls.some(k => k.cacheExpired)) items.push('<span><i class="story-key story-key-dot story-expired-bg"></i>cache had expired</span>');
  if (has('outside')) items.push('<span><i class="story-key story-key-diamond story-outside-bg"></i>cost outside the log</span>');
  if (view.runs.length) {
    const agents = [...new Set(view.runs.map(r => r.agent))];
    items.push('<span>◆ subagent started, lane = run:</span>');
    for (const a of agents) items.push(`<span><i class="story-key" style="background:${agentColour(t, a)}"></i>${esc(agentShort(a))}</span>`);
  }
  return `<div class="story-legend">${items.join('')}</div>`;
}

/** Shown only when subagents are a noticeable part of the cost (≥ 5 % and ≥ $0.10). */
function subagentTable(t: SessionTimeline): string {
  const s = t.summary, A = s.subagents;
  if (!A.length || s.subagentUsd < Math.max(.1, .05 * s.usd)) return '';
  const plan = A.reduce((a, x) => a + x.planUsd, 0), max = A[0].usd || 1;
  const rows = A.map(a => `<tr><td class="story-l"><span style="color:${agentColour(t, a.agent)}">◆</span> ${esc(agentShort(a.agent))}</td>
    <td>${a.runs}</td><td>${fmtN(a.calls)}</td><td>${fmtK(a.input)}</td>
    <td class="story-read-text">${pct(a.cacheRead, a.input)}</td><td class="story-out-text">${fmtK(a.output)}</td>
    <td class="story-costc"><b>${fmtUsd2(a.usd)}</b></td>
    <td class="story-share"><div style="width:${(a.usd / max * 100).toFixed(1)}%;background:${agentColour(t, a.agent)}"></div></td>
    <td>${pct(a.usd, s.usd)}</td><td class="story-planc">${a.planUsd >= .005 ? fmtUsd2(a.planUsd) : '–'}</td>
    <td class="story-l">${esc(a.models.map(short).join(' + '))}</td></tr>`).join('');
  return `<div class="story-subhead">Subagents: <span class="story-costc">${fmtUsd2(s.subagentUsd)}</span> of ${fmtUsd2(s.usd)} (${pct(s.subagentUsd, s.usd)})` +
    (plan >= .005 ? `, <span class="story-planc">${fmtUsd2(plan)} started in plan mode</span>` : '') + '</div>' +
    '<table class="story-table"><tr><th class="story-l">agent</th><th>runs</th><th>calls</th><th>input sent</th><th>from cache</th>' +
    `<th>output</th><th>cost</th><th></th><th>of session</th><th>in plan mode</th><th class="story-l">model(s)</th></tr>${rows}</table>`;
}

function facts(t: SessionTimeline, view: StoryView): string {
  const out: string[] = [];
  const byN = new Map(t.calls.map(k => [k.n, k]));
  const own = t.calls.filter(k => !k.parent);
  const ownMarkers = t.markers.filter(m => m.call >= view.ownFrom || m.after);
  const comps = ownMarkers.filter((m): m is CompactionMarker => m.type === 'compact' && m.ok);
  const failed = ownMarkers.filter((m): m is CompactionMarker => m.type === 'compact' && !m.ok);
  const rollup = comps.length > 5;
  const s = t.summary;

  if (t.fork && own.length) {
    const forkMk = t.markers.find(m => m.type === 'fork' && m.call === view.ownFrom);
    const k = byN.get(view.ownFrom);
    out.push(`<b>Fork:</b> calls 1–${t.fork.forkAt} (<span class="story-costc">${fmtUsd2(t.fork.parentUsd)}</span>) are history copied from
      ${esc(t.fork.parent ?? (forkMk?.type === 'fork' ? forkMk.parent : null) ?? 'the parent session')} and are not counted here.
      The fork itself cost <span class="story-costc">${fmtUsd2(s.usd)}</span> over ${s.calls} calls` +
      (k ? `, starting at ${fmtK(k.input)} tokens with ${pct(k.cacheRead, k.input)} from cache.` : '.'));
  }
  for (const mk of ownMarkers) {
    if (mk.after) continue;
    const k = byN.get(mk.call), p = byN.get(mk.call - 1);
    if (!k) continue;
    if (mk.type === 'mode' && p) {
      const v = (mk as ModeMarker).verdict;
      const why = v?.kind === 'expired' ? `. <span class="story-bad">The cache had already expired: ${dur(k.intervalSec)} since the previous request.</span>`
        : v?.kind === 'rebuilt' ? `. <span class="story-bad">The mode notice was injected as an instruction update, which changed the prompt
          part-way; everything after that point was sent again (${fmtK(k.uncached + k.cacheWrite)} written or uncached).</span>`
        : `, ${dur(k.intervalSec)} after the previous request.`;
      out.push(`<b>Call ${p.n}→${k.n}, ${esc(modeName(p.mode))} → ${esc(modeName(mk.to))}:</b> cache read
        <span class="story-read-text">${fmtK(p.cacheRead)}</span> → <span class="story-read-text">${fmtK(k.cacheRead)}</span>
        (${pct(k.cacheRead, p.input)} of the previous prompt)${why} Call cost ${fmtUsd2(p.usd)} → ${fmtUsd2(k.usd)}.`);
    } else if (mk.type === 'model') {
      out.push(`<b>Call ${k.n}, model ${esc(short(mk.from))} → ${esc(short(mk.to))}:</b> a new model has its own cache, so read
        <span class="story-read-text">${fmtK(k.cacheRead)}</span>, write <span class="story-write-text">${fmtK(k.cacheWrite)}</span>.`);
    } else if (mk.type === 'compact' && mk.ok && !rollup) {
      const before = p && !p.parent ? p.cumUsd : 0;
      out.push(`<b>Call ${k.n}, ${mk.manual ? '/compact' : 'auto-compaction'}:</b> ${fmtN(mk.tokensBefore ?? 0)} → ${fmtN(mk.tokensAfter ?? 0)} tokens.
        The summary call cost ${fmtUsd2(mk.usd)}${mk.cacheRead !== null ? ` (it read ${fmtK(mk.cacheRead)} from cache)` : ''}. Cost so far <span class="story-costc">${fmtUsd2(before)}</span>.`);
    }
  }
  if (rollup) {
    const manual = comps.filter(m => m.manual).length;
    const avg = (f: (m: CompactionMarker) => number | null): string => fmtK(comps.reduce((a, m) => a + (f(m) ?? 0), 0) / comps.length);
    out.push(`<b>${comps.length} compactions</b> (${comps.length - manual} automatic, ${manual} /compact): on average ${avg(m => m.tokensBefore)} → ${avg(m => m.tokensAfter)} tokens.
      All summary calls together cost ${fmtUsd2(comps.reduce((a, m) => a + m.usd, 0))}.`);
  }
  if (failed.length) {
    out.push(`<b>${failed.length} compaction${failed.length > 1 ? 's' : ''} did not apply</b>
      (call${failed.length > 1 ? 's' : ''} ${failed.map(m => m.call).join(', ')}; ${esc([...new Set(failed.map(m => m.outcome ?? 'failed'))].join(', '))}):
      the context stayed as it was, but the summary work still cost ${fmtUsd2(failed.reduce((a, m) => a + m.usd, 0))}.`);
  }
  const exps = ownMarkers.filter(m => m.type === 'expired');
  if (exps.length) {
    const worst = [...exps].sort((a, b) => (b.type === 'expired' ? b.extraUsd : 0) - (a.type === 'expired' ? a.extraUsd : 0)).slice(0, 3)
      .map(m => `call ${m.call} after ${m.type === 'expired' ? dur(m.intervalSec) : ''}`).join(', ');
    out.push(`<b class="story-bad">${exps.length} cache expir${exps.length > 1 ? 'ies' : 'y'}:</b> ${fmtK(s.expiryRewritten)} tokens written
      again instead of read, ≈ <span class="story-bad">${fmtUsd2(s.expiryExtraUsd)}</span> extra (estimate: cache write price − cache read price).
      Largest: ${worst}.`);
  }
  out.push(`<b>Totals:</b> ${fmtN(s.inputTokens)} input tokens over ${s.calls} calls,
    <span class="story-read-text">${fmtK(s.cacheReadTokens)}</span> read from cache, <span class="story-write-text">${fmtK(s.cacheWriteTokens)}</span> written.
    <span class="story-costc">${fmtUsd2(s.usd)}</span>${s.calls ? `, ${fmtUsd2(s.usd / s.calls)} per call` : ''}${s.subagentUsd >= .005 ? ` (incl. ${fmtUsd2(s.subagentUsd)} subagents)` : ''}.`);
  const cached = own.filter(k => k.cacheRead > .9 * k.input);
  const med = (ks: TimelineCall[]): number => { const v = ks.map(k => k.usd).sort((a, b) => a - b); return v[Math.floor(v.length / 2)] ?? 0; };
  if (!s.compactions && cached.length > 40) {
    const f = own[0], l = own[own.length - 1];
    out.push(`<b>Growth:</b> call ${f.n} sent ${fmtK(f.input)} tokens; call ${l.n} sent ${fmtK(l.input)}.
      A typical cached call cost ${fmtUsd2(med(cached.slice(0, 10)))} at the start and ${fmtUsd2(med(cached.slice(-10)))} at the end.`);
  }
  if (s.outsideUsd >= .005) {
    out.push(`<b>Cost outside the log:</b> Copilot's running total for this session is ${fmtUsd2(s.outsideUsd)} higher than the calls in its log.
      It is added to the cost line (◇) where a checkpoint first showed it, so the total matches what Copilot reported.`);
  }
  if (t.checkpoint) {
    const c = t.checkpoint;
    const after = c.callsAfter ? `, ${c.callsAfter} call${c.callsAfter > 1 ? 's' : ''} ago` : '';
    out.push(c.driftUsd < -.005
      ? `<b>Checkpoint:</b> Copilot's own total at its last checkpoint (${time(c.at)}${after}) was ${fmtUsd2(c.copilotUsd)}, lower than the
        ${fmtUsd2(c.loggedUsd)} logged before it. The story keeps the logged total.`
      : `<b>Checkpoint:</b> matches Copilot's own running total at its last checkpoint (${fmtUsd2(c.copilotUsd)} at ${time(c.at)}${after}).`);
  }
  return `<ul class="story-facts">${out.map(f => `<li>${f}</li>`).join('')}</ul>`;
}

/** The whole section body. Empty when the timeline has nothing to draw. `zoom` 1 fits the chart to `width`. */
export function renderStory(t: SessionTimeline, width: number, showParent: boolean, zoom = 1): string {
  const view = storyView(t, showParent);
  if (view.calls.length === 0) return '';
  const id = esc(t.sessionId);
  const forkButton = t.fork && t.calls.some(k => !k.parent)
    ? `<button class="story-btn" data-story-parent="${id}">${showParent ? 'Hide' : 'Show'} the parent's ${t.fork.forkAt} calls</button>`
    : '';
  const fit = fitPlotWidth(width), z = clampZoom(zoom, view.calls.length, fit), zMax = maxZoom(view.calls.length, fit);
  const zoomBtn = (action: string, label: string, title: string, disabled: boolean): string =>
    `<button class="story-btn" data-story-zoom="${action}" data-story-session="${id}" title="${title}"${disabled ? ' disabled' : ''}>${label}</button>`;
  const zoomControls = zMax > 1
    ? `<span class="story-zoom" role="group" aria-label="Zoom the chart">` +
      zoomBtn('out', '−', 'Zoom out', z <= 1) + zoomBtn('fit', 'Fit', 'Show the whole session', z <= 1) + zoomBtn('in', '+', 'Zoom in', z >= zMax) +
      `<span class="story-muted">${z > 1 ? '×' + (Math.round(z * 10) / 10) + ' · ' : ''}Ctrl+wheel to zoom</span></span>`
    : '';
  const actions = forkButton || zoomControls ? `<div class="story-actions">${forkButton}${zoomControls}</div>` : '';
  return chips(t) + actions + legend(t, view) +
    `<div class="story-chart">${chartSvg(t, view, width, showParent, z)}</div>` +
    costDrivers(t) + subagentTable(t) + facts(t, view);
}
