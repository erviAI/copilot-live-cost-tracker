/**
 * Delegated pointer handling for token story charts: one tooltip, the hover
 * highlight, click a bar to open its prompt, and the fork's parent toggle.
 * Installed once; charts are re-rendered freely underneath it.
 */
import type { SessionTimeline, TimelineCall } from '../../domain/sessionTimeline.js';
import { callIndexAt, storyView } from './layout.js';
import { callTooltip, runTooltip, segmentTooltip } from './render.js';

/** Where a zoom is centred: the plot point (0 = first call, 1 = last) and its x in the chart's viewport. */
export interface ZoomAnchor { fraction: number; viewX: number }

export interface StoryHooks {
  timelineFor(sessionId: string): SessionTimeline | null;
  onCallClick(sessionId: string, call: TimelineCall): void;
  onToggleParent(sessionId: string): void;
  onZoom(sessionId: string, zoom: number, anchor: ZoomAnchor): void;
}

interface Target {
  svg: SVGSVGElement;
  timeline: SessionTimeline;
  showParent: boolean;
}

function targetOf(el: Element | null, hooks: StoryHooks): Target | null {
  const svg = el?.closest('svg.story-svg') as SVGSVGElement | null;
  const sessionId = svg?.dataset.storySession;
  if (!svg || !sessionId) return null;
  const timeline = hooks.timelineFor(sessionId);
  return timeline ? { svg, timeline, showParent: svg.dataset.showParent === '1' } : null;
}

/** Index of the drawn call under the pointer, or -1. */
function callIndex(svg: SVGSVGElement, clientX: number): number {
  const rect = svg.getBoundingClientRect();
  const scale = rect.width > 0 ? svg.viewBox.baseVal.width / rect.width : 1;
  return callIndexAt((clientX - rect.left) * scale, Number(svg.dataset.x0), Number(svg.dataset.bw), Number(svg.dataset.n));
}

/** The anchor under `clientX`, or the middle of the visible chart. */
function zoomAnchor(svg: SVGSVGElement, clientX?: number): ZoomAnchor {
  const view = (svg.closest('.story-chart') ?? svg).getBoundingClientRect();
  const rect = svg.getBoundingClientRect();
  const scale = rect.width > 0 ? svg.viewBox.baseVal.width / rect.width : 1;
  const cx = clientX ?? view.left + view.width / 2;
  const x0 = Number(svg.dataset.x0), pw = Number(svg.dataset.bw) * Number(svg.dataset.n);
  const fraction = pw > 0 ? Math.min(1, Math.max(0, ((cx - rect.left) * scale - x0) / pw)) : 0;
  return { fraction, viewX: (cx - view.left) * scale };
}

const chartOf = (sessionId: string): SVGSVGElement | null =>
  document.querySelector(`svg.story-svg[data-story-session="${CSS.escape(sessionId)}"]`);

export function installStoryInteractions(hooks: StoryHooks): void {
  const tip = document.createElement('div');
  tip.className = 'story story-tip';
  document.body.appendChild(tip);
  let tipKey = '';
  let lastHl: SVGRectElement | null = null;

  const hide = (): void => {
    tip.style.display = 'none';
    tipKey = '';
    if (lastHl) lastHl.setAttribute('width', '0');
    lastHl = null;
  };
  const show = (ev: MouseEvent, key: string, html: () => string): void => {
    if (key !== tipKey) {
      tip.innerHTML = html();
      tipKey = key;
    }
    tip.style.display = 'block';
    const r = tip.getBoundingClientRect();
    let x = ev.clientX + 16, y = ev.clientY + 16;
    if (x + r.width > window.innerWidth - 8) x = ev.clientX - r.width - 16;
    if (y + r.height > window.innerHeight - 8) y = Math.max(8, ev.clientY - r.height - 16);
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  };

  document.addEventListener('mousemove', (ev) => {
    const el = ev.target as Element | null;
    const target = targetOf(el, hooks);
    if (!target) { if (tipKey) hide(); return; }
    const { svg, timeline, showParent } = target;
    const base = timeline.signature + ':' + (showParent ? 1 : 0) + ':';
    const seg = el?.getAttribute('data-story-seg');
    const run = el?.getAttribute('data-story-run');
    const hl = svg.querySelector('rect.story-hl') as SVGRectElement | null;
    if (seg !== null && seg !== undefined) {
      if (hl) hl.setAttribute('width', '0');
      show(ev, base + 's' + seg, () => segmentTooltip(timeline, showParent, Number(seg)));
      return;
    }
    if (run !== null && run !== undefined) {
      if (hl) hl.setAttribute('width', '0');
      show(ev, base + 'r' + run, () => runTooltip(timeline, Number(run)));
      return;
    }
    if (!el?.classList.contains('story-hit')) { if (tipKey) hide(); return; }
    const i = callIndex(svg, ev.clientX);
    if (i < 0) { hide(); return; }
    const bw = Number(svg.dataset.bw), x0 = Number(svg.dataset.x0);
    if (hl) {
      hl.setAttribute('x', String(x0 + i * bw));
      hl.setAttribute('width', String(Math.max(bw, 1)));
      lastHl = hl;
    }
    const call = storyView(timeline, showParent).calls[i];
    el.classList.toggle('story-clickable', !!call?.turnId && !call.parent);
    show(ev, base + 'c' + i, () => callTooltip(timeline, showParent, i));
  });

  document.addEventListener('click', (ev) => {
    const el = ev.target as Element | null;
    const toggle = el?.closest('[data-story-parent]') as HTMLElement | null;
    if (toggle?.dataset.storyParent) {
      hooks.onToggleParent(toggle.dataset.storyParent);
      return;
    }
    const zoomBtn = el?.closest('[data-story-zoom]') as HTMLButtonElement | null;
    if (zoomBtn?.dataset.storySession) {
      const svg = chartOf(zoomBtn.dataset.storySession);
      if (!svg || zoomBtn.disabled) return;
      const z = Number(svg.dataset.zoom) || 1, max = Number(svg.dataset.zoomMax) || 1;
      const next = zoomBtn.dataset.storyZoom === 'in' ? z * 2 : zoomBtn.dataset.storyZoom === 'out' ? z / 2 : 1;
      hooks.onZoom(zoomBtn.dataset.storySession, Math.min(max, Math.max(1, next)), zoomAnchor(svg));
      return;
    }
    if (!el?.classList.contains('story-hit')) return;
    const target = targetOf(el, hooks);
    if (!target) return;
    const call = storyView(target.timeline, target.showParent).calls[callIndex(target.svg, ev.clientX)];
    if (call?.turnId && !call.parent) {
      hide();
      hooks.onCallClick(target.timeline.sessionId, call);
    }
  });

  document.addEventListener('scroll', hide, true);

  // Ctrl/Cmd+wheel zooms around the pointer; events are coalesced into one re-render per frame.
  let pending: { sessionId: string; zoom: number; anchor: ZoomAnchor } | null = null;
  document.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    const chart = (ev.target as Element | null)?.closest('.story-chart');
    const svg = chart?.querySelector('svg.story-svg') as SVGSVGElement | null;
    const sessionId = svg?.dataset.storySession;
    if (!svg || !sessionId) return;
    ev.preventDefault();
    const max = Number(svg.dataset.zoomMax) || 1;
    if (max <= 1) return;
    const from = pending?.sessionId === sessionId ? pending.zoom : Number(svg.dataset.zoom) || 1;
    const zoom = Math.min(max, Math.max(1, from * Math.exp(-ev.deltaY * 0.002)));
    if (zoom === from) return;
    const first = !pending;
    pending = { sessionId, zoom, anchor: pending?.sessionId === sessionId ? pending.anchor : zoomAnchor(svg, ev.clientX) };
    if (first) {
      requestAnimationFrame(() => {
        const p = pending;
        pending = null;
        if (p) hooks.onZoom(p.sessionId, p.zoom, p.anchor);
      });
    }
  }, { passive: false });
}
