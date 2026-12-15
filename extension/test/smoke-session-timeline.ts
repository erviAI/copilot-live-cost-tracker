/**
 * Local check, not part of `npm test`: builds timelines from the real
 * `~/.copilot/session-state` logs and prints their totals, to compare with the
 * reference numbers (`story_checks.py sessions`) and the token-story deck.
 *
 *   npx esbuild test/smoke-session-timeline.ts --bundle --platform=node --alias:vscode=./test/mocks/vscode.ts --outfile=<temp>/smoke-timeline.cjs
 *   node <temp>/smoke-timeline.cjs <session id prefix>... [--json <cases.json>]
 *
 * Prints no prompt text.
 */
import * as fs from 'fs';
import * as path from 'path';
import { HarnessTimelineRepository } from '../src/data/HarnessTimelineRepository.js';
import { resolveCopilotHome } from '../src/data/HarnessSessionRepository.js';
import type { SessionTimeline } from '../src/domain/sessionTimeline.js';

const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const casesPath = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const stateDir = path.join(resolveCopilotHome(), 'session-state');
const ids = fs.readdirSync(stateDir);
const usd = (x: number): string => x.toFixed(4);

async function main(): Promise<void> {
  const repo = new HarnessTimelineRepository();
  const rows: Record<string, unknown>[] = [];
  const timelines = new Map<string, SessionTimeline>();
  for (const prefix of args) {
    const matches = ids.filter(id => id.startsWith(prefix));
    if (matches.length !== 1) {
      console.log(`${prefix}: ${matches.length} matches`);
      continue;
    }
    const started = Date.now();
    const t = await repo.getSessionTimeline(matches[0]);
    const ms = Date.now() - started;
    if (!t) {
      console.log(`${prefix}: no timeline`);
      continue;
    }
    timelines.set(prefix, t);
    const s = t.summary;
    const last = t.calls[t.calls.length - 1];
    rows.push({
      session: prefix,
      ms,
      parentCalls: t.fork?.forkAt ?? 0,
      parentUsd: t.fork ? usd(t.fork.parentUsd) : '',
      own: s.calls,
      sub: s.subagents.reduce((a, x) => a + x.calls, 0),
      comps: s.compactions,
      logged: usd(s.loggedUsd),
      outside: usd(s.outsideUsd),
      story: usd(s.usd),
      lineEnd: usd(last.parent ? 0 : last.cumUsd),
      pending: usd(s.pendingUsd),
      chkCopilot: t.checkpoint ? usd(t.checkpoint.copilotUsd) : '',
      chkDrift: t.checkpoint ? usd(t.checkpoint.driftUsd) : '',
      prompts: s.prompts,
      expiries: s.cacheExpiries,
      peak: s.peakContext,
      subUsd: usd(s.subagentUsd),
    });
  }
  console.table(rows);

  if (casesPath) compareWithDeck(casesPath, timelines);
}

/** Compare with full-session variants of the deck's cases.json (no window). Forks: own plus parent. */
function compareWithDeck(file: string, timelines: Map<string, SessionTimeline>): void {
  const cases = JSON.parse(fs.readFileSync(file, 'utf8')) as { cases: { variants: DeckVariant[] }[] };
  const out: Record<string, unknown>[] = [];
  for (const c of cases.cases) {
    for (const v of c.variants) {
      if (v.window[0] !== 1 || v.window[1] < v.totalCalls) continue;
      const t = timelines.get(v.session.slice(0, 8));
      if (!t) continue;
      const own = t.calls;
      const sum = (f: (x: SessionTimeline['calls'][number]) => number): number => own.reduce((a, x) => a + f(x), 0);
      const tsUsd = sum(x => x.usd + x.subagentUsd + x.compactionUsd);
      const deckUsd = v.summary.usd;
      const expired = t.markers.filter(m => m.type === 'expired').length;
      out.push({
        session: v.session.slice(0, 8),
        calls: `${own.length} / ${v.totalCalls}`,
        usd: `${usd(tsUsd)} / ${usd(deckUsd)}`,
        peak: `${Math.max(...own.map(x => x.input))} / ${v.summary.peakContext}`,
        comps: `${t.markers.filter(m => m.type === 'compact').length} / ${v.markers.filter(m => m.type === 'compact').length}`,
        expired: `${expired} / ${v.markers.filter(m => m.type === 'expired').length}`,
        subUsd: `${usd(sum(x => x.subagentUsd))} / ${usd(v.summary.subagentUsd)}`,
        prompts: `${t.markers.filter(m => m.type === 'prompt' && !m.after).length} / ${v.markers.filter(m => m.type === 'prompt').length}`,
        ok: own.length === v.totalCalls && Math.abs(tsUsd - deckUsd) < 1e-6 ? 'yes' : 'CHECK',
      });
    }
  }
  console.table(out);
}

interface DeckVariant {
  session: string;
  window: [number, number];
  totalCalls: number;
  markers: { type: string }[];
  summary: { usd: number; peakContext: number; subagentUsd: number };
}

void main();
