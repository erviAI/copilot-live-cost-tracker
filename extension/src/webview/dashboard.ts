import Chart from 'chart.js/auto';
import type { DashboardData, BudgetState, BudgetThresholds, RangeSummary, RangePreset, RecentPrompt, SpanDetail, ToolCall, ToolUsageStat, SessionInfo, TurnCost, CompactionCall, ReportedCost } from '../domain/models.js';
import { avgDurationMs, sumToolUsage, totalToolCalls, totalToolCost } from '../domain/toolUsage.js';
import { escapeHtml, formatCost, formatTokens, shortModel } from './format.js';
import type { SessionTimeline, TimelineCall } from '../domain/sessionTimeline.js';
import { renderStory } from './sessionStory/render.js';
import { ensureStoryStyles } from './sessionStory/styles.js';
import { installStoryInteractions, type ZoomAnchor } from './sessionStory/interactions.js';
import { anchoredScroll } from './sessionStory/layout.js';

/** Minimal shape of the VS Code webview API we use. */
interface VsCodeApi {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

type DisplayCurrency = { code: string; rate: number } | null;

interface UpdateMessage {
  type: 'update';
  data: DashboardData;
  budgetState: BudgetState | null;
  thresholds: BudgetThresholds;
  displayCurrency: DisplayCurrency;
}
interface RangeMessage {
  type: 'rangeSummary';
  summary: RangeSummary;
}
interface SessionTurnsMessage {
  type: 'sessionTurns';
  sessionId: string;
  turns: RecentPrompt[];
}
interface OpenSessionModalMessage {
  type: 'openSessionModal';
  sessionId: string;
  traceId?: string;
}
interface CompactionSummaryMessage {
  type: 'compactionSummary';
  spanId: string;
  summary: string | null;
}
interface SessionTimelineMessage {
  type: 'sessionTimeline';
  sessionId: string;
  timeline: SessionTimeline | null;
  /** The timeline equals the signature the webview sent; nothing new to draw. */
  unchanged?: boolean;
}
type InboundMessage = UpdateMessage | RangeMessage | SessionTurnsMessage | OpenSessionModalMessage | CompactionSummaryMessage | SessionTimelineMessage;

const vscode = acquireVsCodeApi();

// --- State ---
let data: DashboardData | null = null;
let budgetState: BudgetState | null = null;
let thresholds: BudgetThresholds | null = null;
let displayCurrency: DisplayCurrency = null;
let rangeSummary: RangeSummary | null = null;
/** Per-session lazy cache of prompt detail. 'loading' while a fetch is in flight. */
const sessionTurns: Record<string, RecentPrompt[] | 'loading'> = {};
let selectedRange: RangePreset = '7d';
let activeTab = 'activity';
/** traceId of the prompt currently shown in the detail modal, or null. Used to
 * keep the open modal in sync with the 10s data refresh. */
let openModalTraceId: string | null = null;
/** sessionId of the session currently shown in the session-detail modal, or null. */
let openModalSessionId: string | null = null;
/** sessionId backing an open prompt-detail modal (prompt modals are keyed by traceId). */
let openPromptSessionId: string | null = null;
/** While the modal is open, poll the prompt data at this faster cadence so live
 * tool calls / model calls appear without waiting for the 10s dashboard refresh. */
let modalPollTimer: ReturnType<typeof setInterval> | null = null;
const MODAL_POLL_MS = 1000;

/** When true, the next chart render plays its entrance animation. Set on first
 * render and user interactions (tab/range/section toggle); cleared on the 10s
 * data refresh so re-renders are silent. */
let animateNext = true;
let firstRender = true;
/** Collapsed state per Activity section id (default: expanded). */
const collapsed: Record<string, boolean> = { tools: true, compaction: true };
const subagentCollapsed: Record<string, boolean> = {};
/** Sessions already fetched with per-call response text, so we ask only once. */
const sessionResponsesRequested = new Set<string>();
/** Model-call rows showing their tool calls / response text, keyed by span id. */
const spanDetailExpanded: Record<string, boolean> = {};
/** Tool tables showing their full list instead of the top N, keyed by table id. */
const toolTableExpanded: Record<string, boolean> = {};
/** Expanded per-prompt tool lists inside the session modal, keyed by traceId. */
const sessionModalToolsExpanded: Record<string, boolean> = {};
/** Expanded state per tool-call span id (shows args/result/error). Default collapsed. */
const toolDetailExpanded: Record<string, boolean> = {};
/** Collapsed state per prompt/response text panel (keyed by type#traceId). */
const textPanelCollapsed: Record<string, boolean> = {};
/** Session ids expanded in the Activity table (default: all collapsed). */
const expandedSessions = new Set<string>();
/** Compaction rows showing their generated summary, keyed by span id. */
const compactionExpanded: Record<string, boolean> = {};
/** Lazily fetched compaction summaries. 'loading' while a fetch is in flight,
 * null when the span carried no recoverable text. */
const compactionSummaries: Record<string, string | 'loading' | null> = {};
/** Per-prompt collapse state inside the session modal (keyed by traceId). */
const sessionModalTurnCollapsed: Record<string, boolean> = {};
/** Pending session modal request (from the sidebar) awaiting per-session turn data. */
let pendingSessionModal: { sessionId: string; traceId?: string } | null = null;
/** Token story per session: null when the session has none (not a harness session, no calls). */
const sessionTimelines: Record<string, SessionTimeline | null> = {};
/** Sessions with a timeline request in flight, so the 1 s poll does not pile them up. */
const timelineRequested = new Set<string>();
/** Forked sessions whose story also draws the parent's calls. */
const storyShowParent: Record<string, boolean> = {};
/** Chart zoom per session; absent or 1 fits the whole session to the modal. */
const storyZoom: Record<string, number> = {};
/** Where the next render should centre a zoom that was just applied. */
let storyZoomAnchor: (ZoomAnchor & { sessionId: string }) | null = null;
/** Last rendered story, reused while its timeline, width, zoom and fork toggle are unchanged. */
let storyHtmlCache: { key: string; html: string } | null = null;
/** Last-rendered fingerprints; used to skip redundant re-renders so an open tool
 * args/result panel keeps its scroll position and text selection. */
let lastTableSig = '';
let lastModalSig = '';

const charts: Record<string, Chart> = {};

// --- Formatting helpers ---
function formatAverageTokens(total: number, calls: number): string {
  return calls > 0 ? formatTokens(Math.round(total / calls)) : '—';
}
/** Table cell: total tokens, with the per-LLM-call average in parentheses. */
function tokensWithAverage(total: number, calls: number): string {
  return formatTokens(total) + ' <span class="tokens-avg">(' + formatAverageTokens(total, calls) + ')</span>';
}
function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const RANGE_LABELS: Record<RangePreset, string> = { '7d': '7 Days', '30d': '30 Days', '90d': '90 Days' };
const PALETTE = ['#4e9a06', '#3584e4', '#9141ac', '#e66100', '#c01c28', '#1a8fab', '#e5a50a', '#613583'];

// --- Messaging ---
window.addEventListener('message', (event: MessageEvent<InboundMessage>) => {
  const msg = event.data;
  if (msg.type === 'update') {
    // Animate only the very first render; subsequent polls refresh silently.
    animateNext = firstRender;
    firstRender = false;
    for (const previous of data?.recentSessions ?? []) {
      if (previous.source !== 'cli' && previous.source !== 'app') continue;
      const id = previous.sessionId;
      if (msg.data.recentSessions.some(s => s.sessionId === id && s.source === previous.source)) continue;
      if (openModalSession() === id) closeModal();
      if (pendingSessionModal?.sessionId === id) pendingSessionModal = null;
      expandedSessions.delete(id);
      delete sessionTurns[id];
      delete sessionTimelines[id];
    }
    data = msg.data;
    budgetState = msg.budgetState;
    thresholds = msg.thresholds;
    displayCurrency = msg.displayCurrency;
    requestRange(selectedRange);
    renderTitlesLoading();
    renderActiveTab();
    // Re-fetch detail for on-screen sessions so live tool/model calls appear.
    refreshOpenSessionData();
  } else if (msg.type === 'rangeSummary') {
    rangeSummary = msg.summary;
    renderActiveTab();
  } else if (msg.type === 'sessionTurns') {
    sessionTurns[msg.sessionId] = msg.turns;
    onSessionTurnsLoaded(msg.sessionId);
  } else if (msg.type === 'openSessionModal') {
    openSessionModal(msg.sessionId, msg.traceId);
  } else if (msg.type === 'compactionSummary') {
    compactionSummaries[msg.spanId] = msg.summary;
    if (activeTab === 'activity') renderActiveTab();
  } else if (msg.type === 'sessionTimeline') {
    timelineRequested.delete(msg.sessionId);
    if (msg.unchanged) return;
    sessionTimelines[msg.sessionId] = msg.timeline;
    maybeRefreshOpenModal();
  }
});

/**
 * Ask for a token story only for sessions backed by SDK event logs.
 */
function requestSessionTimeline(sessionId: string): void {
  if (timelineRequested.has(sessionId)) return;
  const info = sessionInfoFor(sessionId);
  if (!info?.source) return;
  timelineRequested.add(sessionId);
  vscode.postMessage({ command: 'sessionTimeline', sessionId, known: sessionTimelines[sessionId]?.signature ?? null });
}

function requestCompactionSummary(spanId: string): void {
  if (compactionSummaries[spanId] !== undefined) return;
  compactionSummaries[spanId] = 'loading';
  vscode.postMessage({ command: 'compactionSummary', spanId });
}

function requestRange(preset: RangePreset): void {
  selectedRange = preset;
  vscode.postMessage({ command: 'rangeSummary', preset });
}

// --- Tab + control wiring ---
function setupChrome(): void {
  document.querySelectorAll<HTMLElement>('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      activeTab = tab.dataset.tab ?? 'activity';
      animateNext = true;
      document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
      renderActiveTab();
    });
  });

  document.querySelectorAll<HTMLElement>('.range-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.range as RangePreset | undefined;
      if (!preset || preset === selectedRange) return;
      rangeSummary = null;
      animateNext = true;
      document.querySelectorAll('.range-btn').forEach(b =>
        b.classList.toggle('active', b === btn));
      requestRange(preset);
      renderActiveTab();
    });
  });

  document.getElementById('btn-refresh')?.addEventListener('click', () =>
    vscode.postMessage({ command: 'refresh' }));
  document.getElementById('btn-settings')?.addEventListener('click', () =>
    vscode.postMessage({ command: 'openSettings' }));

  // Delegated handling for dynamically rendered content inside #panel.
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;

    // KPI info badge -> toggle explainer popover.
    const badge = target.closest('.info-badge') as HTMLElement | null;
    if (badge) {
      e.stopPropagation();
      toggleInfoPopover(badge);
      return;
    }
    // Any other click closes an open popover.
    closeInfoPopover();

    // Modal: close button or backdrop.
    if (target.closest('#modal-close') || target.classList.contains('modal-overlay')) {
      closeModal();
      return;
    }
    // Collapsible section header.
    const head = target.closest('.section-head') as HTMLElement | null;
    if (head?.dataset.section) {
      toggleSection(head.dataset.section);
      return;
    }
    // Collapsible subagent node.
    const sub = target.closest('.detail-child-head') as HTMLElement | null;
    if (sub?.dataset.subagent) {
      toggleSubagent(sub.dataset.subagent);
      return;
    }
    // Tool-call row -> expand its arguments / result / error detail.
    const toolRow = target.closest('.tool-row') as HTMLElement | null;
    if (toolRow?.dataset.toolSpanId) {
      toggleToolDetail(toolRow.dataset.toolSpanId);
      return;
    }
    // Compaction row -> expand its generated summary, fetching it on first open.
    const compactionRow = target.closest('.compaction-row') as HTMLElement | null;
    if (compactionRow?.dataset.compactionSpanId) {
      const spanId = compactionRow.dataset.compactionSpanId;
      compactionExpanded[spanId] = !compactionExpanded[spanId];
      if (compactionExpanded[spanId]) requestCompactionSummary(spanId);
      renderActiveTab();
      return;
    }
    // Tool table footer -> show the full tool list / collapse back to the top N.
    const toolMore = target.closest('.tool-more') as HTMLElement | null;
    if (toolMore?.dataset.toolkey) {
      toggleToolTable(toolMore.dataset.toolkey);
      return;
    }
    // Session modal: a prompt's own (collapsed) tool list.
    const promptTools = target.closest('.session-prompt-tools-head') as HTMLElement | null;
    if (promptTools?.dataset.prompttools) {
      togglePromptTools(promptTools.dataset.prompttools);
      return;
    }
    // Prompt / Response text panel header -> expand/collapse full text.
    const textHead = target.closest('.text-panel-head') as HTMLElement | null;
    if (textHead?.dataset.textpanel) {
      toggleTextPanel(textHead.dataset.textpanel);
      return;
    }
    // Model-call row -> expand its tool/function calls.
    const spanRow = target.closest('.span-row') as HTMLElement | null;
    if (spanRow?.dataset.spanId) {
      toggleSpanTools(spanRow.dataset.spanId);
      return;
    }
    // Session modal: prompt entry header -> expand/collapse its detail.
    const sessionTurn = target.closest('.session-prompt-head') as HTMLElement | null;
    if (sessionTurn?.dataset.sessionTurn) {
      toggleSessionModalTurn(sessionTurn.dataset.sessionTurn);
      return;
    }
    // Session header row: clicking the Session column opens the detail modal;
    // clicking any other column expands/collapses the prompt sub-rows inline.
    const sessionRow = target.closest('.session-row') as HTMLElement | null;
    if (sessionRow?.dataset.sessionId) {
      if (target.closest('.session-cell')) openSessionModal(sessionRow.dataset.sessionId);
      else toggleSessionExpand(sessionRow.dataset.sessionId);
      return;
    }
    // Prompt row -> open the detail modal.
    const row = target.closest('.prompt-row') as HTMLElement | null;
    if (row?.dataset.traceId && row.dataset.sessionId) {
      openModal(row.dataset.sessionId, row.dataset.traceId);
      return;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeModal(); closeInfoPopover(); }
  });
}

// --- KPI glossary (info-badge explainers) ---
const GLOSSARY: Record<string, { title: string; text: string }> = {
  today: { title: 'Today', text: 'Total estimated Copilot cost for requests made since local midnight. When Copilot records AI credits for the calls, the amount it reported is shown alongside for comparison.' },
  thisWeek: { title: 'This Week', text: 'Total estimated cost over the last 7 calendar days, including today. When Copilot records AI credits for the calls, the amount it reported is shown alongside for comparison.' },
  range: { title: 'Selected Range', text: 'Total estimated cost across the selected date window (7, 30, or 90 days).' },
  contextWeight: { title: 'Context Weight', text: 'Approximate size of the prompt sent to the model on the most recent turn (total input tokens, including any cached tokens). Indicates how heavy the conversation context currently is.' },
  inputFresh: { title: 'Input (fresh)', text: 'Newly sent prompt tokens that were not served from cache — billed at the full input rate.' },
  cacheRead: { title: 'Cache Read', text: "Input tokens served from the model's prompt cache. Cheaper than fresh input." },
  cacheWrite: { title: 'Cache Write', text: 'Tokens written into the prompt cache on this request. Billed once, then reused as Cache Read on later turns. Some models bill cache writes without reporting them — for those, the uncached part of the prompt is counted as the cache write.' },
  output: { title: 'Output', text: 'Tokens generated by the model in its responses.' },
  costHistory: { title: 'Cost History', text: 'Estimated cost per day across the selected date range.' },
  tokens: { title: 'Tokens', text: 'Token usage split into fresh input, cache read, cache write, and output for the selected range.' },
  costPerPrompt: { title: 'Cost per User Prompt', text: 'Cost broken down by each user message, summing all LLM calls and tool/subagent activity triggered by that prompt. Click a row to see every interaction.' },
  toolUsage: { title: 'Tool Usage', text: 'How often each tool (file edits, searches, terminal commands, subagents…) was invoked in the selected range, including calls made by subagents. Tools consume no tokens themselves — the cost shows up as the extra model calls they trigger.' },
  toolErrors: { title: 'Tool Errors', text: 'Calls that ended with an error status. A high error rate usually means wasted model calls, since the agent has to retry.' },
  toolCost: { title: 'Tool Cost', text: 'Tools are not billed directly. This is the cost of the model call that requested the tool, split evenly when one call requested several tools. Calls that cannot be tied to a model call count as $0.' },
  reqs: { title: 'Reqs', text: 'Number of model (LLM) calls made while handling this prompt.' },
  hitPct: { title: 'Hit %', text: 'Share of input tokens served from cache (Cache Read ÷ total input). Higher is cheaper.' },
  compaction: { title: 'Context Compaction', text: 'Model calls Copilot makes to summarise a conversation that has outgrown the context window — what /compact triggers manually. They are billed like any other call and are counted in the period totals. Copilot emits most of them without a chat session id, so they cannot appear in the prompt table above; that is why a period total can exceed the sum of its sessions. Click a row to read the summary that was produced.' },
  tokenStory: { title: 'Token Story', text: "Every model call of this Copilot harness session, read from its events.jsonl log. Each bar is the prompt sent on one call, split into cache read, cache write and uncached input; the line is the running cost. Mode and model switches, compactions, subagents and cache expiries are marked, and the lower strip shows the gap since the previous request against the prompt cache's lifetime. \"Where the money went\" (below the chart) splits the cost by token type, and \"Why the cache was written\" says why each call wrote to the cache. Agent calls exclude compaction summaries, and prompts exclude messages sent while a turn was running; both are shown separately. Costs are the AI credits Copilot reported, at $0.01 per credit, so the total can be higher than \"Copilot reported\" above when the trace database has already dropped the session's early calls. A forked session counts only its own calls. Click a bar to open its prompt." },
};

function infoBadge(key: string): string {
  const g = GLOSSARY[key];
  if (!g) return '';
  return `<span class="info-badge" data-info="${key}" role="button" tabindex="0" aria-label="${escapeHtml(g.title)} explainer" title="${escapeHtml(g.title)}">i</span>`;
}

// --- Rendering ---
function renderTitlesLoading(): void {
  document.getElementById('titles-loading')?.classList.toggle('hidden', !data?.titlesPending);
}

function renderActiveTab(): void {
  const panel = document.getElementById('panel');
  if (!panel) return;

  if (!data) {
    destroyAllCharts();
    panel.innerHTML = '<div class="empty">Loading Copilot usage…</div>';
    return;
  }
  if (data.today.modelTurns === 0 && data.thisWeek.modelTurns === 0) {
    destroyAllCharts();
    panel.innerHTML = '<div class="empty">No Copilot usage data found yet.</div>';
    return;
  }

  switch (activeTab) {
    case 'activity': renderActivity(panel); break;
    case 'cost': renderCost(panel); break;
    case 'models': renderModels(panel); break;
    case 'tools': renderTools(panel); break;
    default: renderActivity(panel); break;
  }

  const updated = document.getElementById('updated-at');
  if (updated && data) updated.textContent = 'Updated: ' + new Date(data.updatedAt).toLocaleTimeString();
}

function statCard(label: string, value: string, sub?: string, infoKey?: string): string {
  return `<div class="card"><div class="card-label">${label}${infoKey ? infoBadge(infoKey) : ''}</div>` +
    `<div class="card-value">${value}</div>` +
    (sub ? `<div class="card-sub">${sub}</div>` : '') + '</div>';
}

function convert(cost: number): string {
  return displayCurrency ? ` (~${(cost * displayCurrency.rate).toFixed(2)} ${displayCurrency.code})` : '';
}

/** Collapsible section wrapper. */
function section(id: string, title: string, infoKey: string | null, body: string): string {
  const isCol = collapsed[id];
  return '<div class="section">' +
    `<div class="section-head" data-section="${id}">` +
      `<span class="section-chevron">${isCol ? '▸' : '▾'}</span>` +
      `<span class="section-title">${title}</span>` +
      (infoKey ? infoBadge(infoKey) : '') +
    '</div>' +
    `<div class="section-body${isCol ? ' hidden' : ''}" id="sec-${id}">${body}</div>` +
  '</div>';
}

/** Today's cache-write tokens, summed across models (PeriodCost has no top-level field). */
function todayCacheWrite(): number {
  return data ? data.today.byModel.reduce((sum, m) => sum + m.cacheWriteTokens, 0) : 0;
}

/** Trailing note for a period card, naming the compaction share of its total. */
function compactionNote(period: { compaction?: { totalCost: number } }): string {
  return period.compaction ? ' · incl. ' + formatCost(period.compaction.totalCost) + ' /compact' : '';
}

/** Trailing note with the cost Copilot itself reported, when it reported any. */
function reportedNote(reported: ReportedCost | undefined): string {
  if (!reported) return '';
  return ' · <span title="' + escapeHtml(reportedTitle(reported)) + '">' + escapeHtml(reportedLabel(reported)) + '</span>';
}

function reportedLabel(reported: ReportedCost): string {
  return 'Copilot reported ' + formatCost(reported.cost) + (reported.partial ? ' (partial)' : '');
}

function reportedTitle(reported: ReportedCost): string {
  return 'AI credits Copilot recorded for these calls, at $0.01 per credit.' +
    (reported.partial ? ' Some calls carried no credit figure, so this understates the actual charge.' : '');
}

/** Models whose cost came from rates inferred from a related model. */
function estimatedModels(): Set<string> {
  const models = new Set<string>();
  for (const m of [...(data?.today.byModel ?? []), ...(data?.thisWeek.byModel ?? [])]) {
    if (m.estimated) models.add(m.model);
  }
  return models;
}

function renderCost(panel: HTMLElement): void {
  if (!data) return;
  const d = data;
  const r = rangeSummary;
  const rangeCost = r ? formatCost(r.totalCost) : '…';

  const costCards =
    '<div class="cards">' +
      statCard('Today', formatCost(d.today.totalCost), d.today.modelTurns + ' turns' + convert(d.today.totalCost) + compactionNote(d.today) + reportedNote(d.today.reported), 'today') +
      statCard('This Week', formatCost(d.thisWeek.totalCost), d.thisWeek.modelTurns + ' turns' + compactionNote(d.thisWeek) + reportedNote(d.thisWeek.reported), 'thisWeek') +
      statCard(RANGE_LABELS[selectedRange], rangeCost, r ? r.modelTurns + ' turns' : '', 'range') +
      statCard('Context Weight', formatTokens(d.currentSession.contextWeightTokens), 'latest turn', 'contextWeight') +
    '</div>';

  const historyBody = '<div class="chart-wrap"><canvas id="c-cost"></canvas></div>';

  panel.innerHTML =
    section('cost', 'Cost Summary', null, costCards) +
    section('history', 'Cost History', 'costHistory', historyBody);

  if (!collapsed['history']) drawDailyCostChart('c-cost');
}

function renderActivity(panel: HTMLElement): void {
  if (!data) return;
  const d = data;
  const r = rangeSummary;

  const input = r ? r.inputTokens : d.today.inputTokens;
  const output = r ? r.outputTokens : d.today.outputTokens;
  const cacheRead = r ? r.cachedTokens : d.today.cachedTokens;
  const cacheWrite = r ? r.cacheWriteTokens : todayCacheWrite();
  const tokenCards =
    '<div class="cards">' +
      statCard('Input (fresh)', formatTokens(input), '', 'inputFresh') +
      statCard('Cache Read', formatTokens(cacheRead), '', 'cacheRead') +
      statCard('Cache Write', formatTokens(cacheWrite), '', 'cacheWrite') +
      statCard('Output', formatTokens(output), '', 'output') +
    '</div>';

  const promptsBody = '<div id="recent-turns">' + renderRecentTurnsBody() + '</div>';
  const compactionCalls = d.compactionCalls ?? [];

  panel.innerHTML =
    section('tokens', 'Tokens', 'tokens', tokenCards) +
    section('tools', 'Tool Usage', 'toolUsage', renderToolUsageTable(rangeToolUsage(), 'activity')) +
    section('prompts', 'Cost per User Prompt', 'costPerPrompt', promptsBody) +
    (compactionCalls.length > 0
      ? section('compaction', 'Context Compaction', 'compaction', renderCompactionTable(compactionCalls))
      : '');

  lastTableSig = tableSig();
  ensureExpandedLoaded();
}

/** Toggle a collapsible section, lazily (re)drawing the cost chart on expand. */
function toggleSection(id: string): void {
  collapsed[id] = !collapsed[id];
  const body = document.getElementById('sec-' + id);
  const head = document.querySelector(`.section-head[data-section="${id}"]`);
  if (body) body.classList.toggle('hidden', collapsed[id]);
  if (head) {
    const chevron = head.querySelector('.section-chevron');
    if (chevron) chevron.textContent = collapsed[id] ? '▸' : '▾';
  }
  if (id === 'story') {
    renderOpenModal();
    return;
  }
  if (id === 'history') {
    if (collapsed[id]) {
      destroyChart('c-cost');
    } else {
      animateNext = true;
      drawDailyCostChart('c-cost');
    }
  }
}

// --- KPI explainer popover ---
function closeInfoPopover(): void {
  document.getElementById('info-pop')?.remove();
}

function toggleInfoPopover(badge: HTMLElement): void {
  const existing = document.getElementById('info-pop');
  const key = badge.dataset.info ?? '';
  if (existing) {
    const wasSame = existing.dataset.for === key;
    existing.remove();
    if (wasSame) return; // toggle off when clicking the same badge
  }
  const g = GLOSSARY[key];
  if (!g) return;
  const pop = document.createElement('div');
  pop.id = 'info-pop';
  pop.className = 'info-pop';
  pop.dataset.for = key;
  pop.innerHTML = `<div class="info-pop-title">${escapeHtml(g.title)}</div>` +
    `<div class="info-pop-text">${escapeHtml(g.text)}</div>`;
  document.body.appendChild(pop);
  const rect = badge.getBoundingClientRect();
  const top = rect.bottom + window.scrollY + 6;
  const left = Math.max(8, Math.min(rect.left + window.scrollX, window.innerWidth - pop.offsetWidth - 12));
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}

function cacheHitPct(inputTokens: number, cachedTokens: number): string {
  if (inputTokens <= 0) return '0%';
  return Math.round((100 * cachedTokens) / inputTokens) + '%';
}

interface SessionGroup {
  sessionId: string;
  title: string;
  info: SessionInfo | null;
  /** Prompts in this session, paired with their index within the loaded turn list. */
  items: { turn: RecentPrompt; idx: number }[];
}

/** SessionInfo for a session id from the latest dashboard data. */
function sessionInfoFor(sessionId: string): SessionInfo | null {
  return data?.recentSessions.find(s => s.sessionId === sessionId) ?? null;
}

/** Build a SessionGroup from a session's aggregate info + lazily-loaded turns. */
function sessionGroupFor(info: SessionInfo): SessionGroup {
  const loaded = sessionTurns[info.sessionId];
  const items = Array.isArray(loaded) ? loaded.map((turn, idx) => ({ turn, idx })) : [];
  return { sessionId: info.sessionId, title: info.title, info, items };
}

function sessionGroupById(sessionId: string): SessionGroup | null {
  const info = sessionInfoFor(sessionId);
  return info ? sessionGroupFor(info) : null;
}

/** True when a session's per-prompt detail has finished loading. */
function sessionLoaded(sessionId: string): boolean {
  return Array.isArray(sessionTurns[sessionId]);
}

/** Lazily request one session's per-prompt detail. `force` re-fetches loaded data
 * (used by live refreshes) without flipping the row back to a loading state.
 * `withResponses` additionally pulls per-call assistant text — only the detail
 * modals need it, and it costs a debug-log read, so the inline table skips it. */
function requestSessionTurns(sessionId: string, force = false, withResponses = false): void {
  const state = sessionTurns[sessionId];
  // Cached data fetched for the inline table has no response text; a modal
  // opening over it must re-fetch even though the session is already loaded.
  const upgrading = withResponses && !sessionResponsesRequested.has(sessionId);
  if (!force && !upgrading && state !== undefined) return; // already loading or loaded
  if (state === undefined) sessionTurns[sessionId] = 'loading';
  if (withResponses) sessionResponsesRequested.add(sessionId);
  vscode.postMessage({ command: 'sessionTurns', sessionId, withResponses });
}

/** Kick off lazy loads for any expanded-but-unloaded sessions after a tab render. */
function ensureExpandedLoaded(): void {
  for (const id of expandedSessions) if (sessionTurns[id] === undefined) requestSessionTurns(id);
}

/** Session id backing whichever modal is open (prompt or session), or null. */
function openModalSession(): string | null {
  return openModalSessionId ?? openPromptSessionId;
}

/** Re-fetch detail for sessions whose detail is on screen (open modal + expanded
 * rows) so live tool/model calls appear without reloading everything. */
function refreshOpenSessionData(): void {
  const ids = new Set<string>();
  const ms = openModalSession();
  if (ms) ids.add(ms);
  for (const id of expandedSessions) ids.add(id);
  for (const id of ids) requestSessionTurns(id, true, id === ms);
  if (openModalSessionId) requestSessionTimeline(openModalSessionId);
}

/** Handle freshly-loaded session detail: open a pending modal, then refresh the
 * table and any open modal — each guarded so unchanged data triggers no re-render. */
function onSessionTurnsLoaded(sessionId: string): void {
  if (pendingSessionModal && pendingSessionModal.sessionId === sessionId) {
    const req = pendingSessionModal;
    pendingSessionModal = null;
    openSessionModal(req.sessionId, req.traceId);
  }
  maybeRenderTable();
  maybeRefreshOpenModal();
}

/** A compact fingerprint of a turn's cost-bearing data; changes only when the
 * displayed numbers/content actually change. */
function turnSig(t: RecentPrompt): string {
  const traces = t.spans?.map(s => s.sdkTrace
    ? [s.sdkTrace, s.toolCalls?.map(tool => tool.sdkTrace)] : null);
  return [t.traceId, t.totalCost, t.llmCalls, countTurnTools(t), t.inputTokens, t.outputTokens,
    t.spans?.length ?? 0, t.children?.length ?? 0, t.sdkTraceStatus, JSON.stringify(traces),
    (t.promptText ?? '').length, (t.responseText ?? '').length].join('|');
}

/** Fingerprint of the whole Activity table (sessions, aggregates, expansion, detail). */
function tableSig(): string {
  return (data?.recentSessions ?? []).map(s => {
    const exp = expandedSessions.has(s.sessionId) ? 'E' : 'c';
    const loaded = sessionTurns[s.sessionId];
    const detail = Array.isArray(loaded) ? loaded.map(turnSig).join(',') : String(loaded ?? 'none');
    return [s.sessionId, s.source, exp, s.totalCost, s.modelTurns, s.inputTokens, s.outputTokens,
      totalToolCalls(s.byTool), detail].join(':');
  }).join('|');
}

/** Rebuild the Activity prompts table only when its data fingerprint changed. */
function maybeRenderTable(): void {
  const el = document.getElementById('recent-turns');
  if (!el) return;
  const sig = tableSig();
  if (sig === lastTableSig) return;
  lastTableSig = sig;
  el.innerHTML = renderRecentTurnsBody();
}

function isModalOpen(): boolean {
  return openModalTraceId !== null || openModalSessionId !== null;
}

/** Fingerprint of the data shown in the open modal. */
function modalSig(): string {
  if (openModalTraceId && openPromptSessionId) {
    const turns = sessionTurns[openPromptSessionId];
    if (!Array.isArray(turns)) return 'loading';
    const t = turns.find(x => x.traceId === openModalTraceId);
    return t ? turnSig(t) : 'none';
  }
  if (openModalSessionId) {
    const turns = sessionTurns[openModalSessionId];
    if (!Array.isArray(turns)) return 'loading';
    const story = sessionTimelines[openModalSessionId];
    const info = sessionInfoFor(openModalSessionId);
    const totals = info ? [info.source, info.totalCost, info.modelTurns, info.inputTokens, info.outputTokens, info.cachedTokens].join('|') : '';
    return turns.map(turnSig).join(';') + '#' + totals + '#' + (story ? story.signature + (storyShowParent[openModalSessionId] ? 'P' : '') : String(story));
  }
  return '';
}

/** True for turns Copilot generated itself (terminal follow-ups, subagents). */
function isAutoTurn(t: TurnCost): boolean {
  return t.origin === 'auto-terminal' || t.origin === 'subagent';
}

const AUTO_BADGE = '<span class="origin-badge" title="Generated by Copilot, not typed by you">auto</span> ';
const HARNESS_BADGE = '<span class="origin-badge" title="Copilot harness session (VS Code Agents view)">harness</span> ';
const LOCAL_BADGE = '<span class="origin-badge" title="Local Copilot Chat session (VS Code chat panel)">local</span> ';
const CLI_BADGE = '<span class="origin-badge" title="Copilot CLI usage records">CLI</span> ';
const APP_BADGE = '<span class="origin-badge" title="Copilot App usage records">App</span> ';

/** Prompt label cell content: badge + readable label, or the muted placeholder. */
function promptLabelHtml(t: TurnCost): string {
  const text = t.displayLabel || t.label;
  if (!text) return '<span class="prompts-muted">(no prompt text)</span>';
  return (isAutoTurn(t) ? AUTO_BADGE : '') + escapeHtml(text);
}

/** Raw prompt text for the row tooltip, so the original message stays reachable. */
function promptTooltip(t: TurnCost): string {
  return t.label || t.displayLabel || '';
}

function promptCountLabel(count: number, autoCount: number): string {
  const base = count + ' prompt' + (count === 1 ? '' : 's');
  return autoCount > 0 ? base + ' · ' + autoCount + ' auto' : base;
}

/** Render the open modal (prompt or session) unconditionally. */
function renderOpenModal(): void {
  if (openModalTraceId && openPromptSessionId) {
    const turns = sessionTurns[openPromptSessionId];
    if (Array.isArray(turns)) {
      const turn = turns.find(t => t.traceId === openModalTraceId);
      if (turn) renderModalBody(turn);
    }
  } else if (openModalSessionId) {
    const group = sessionGroupById(openModalSessionId);
    if (group && sessionLoaded(openModalSessionId)) renderSessionModalBody(group);
  }
  lastModalSig = modalSig();
}

/** Re-render the open modal only when its underlying data changed (live refresh). */
function maybeRefreshOpenModal(): void {
  if (!isModalOpen()) return;
  if (modalSig() === lastModalSig) return;
  renderOpenModal();
}

/** Exact session totals from SessionInfo when available, else summed from the
 * visible prompts. Prompt `count` always reflects the rows actually shown. */
function sessionAggregate(g: SessionGroup): { count: number; autoCount: number; reqs: number; cost: number; input: number; output: number; cached: number } {
  const autoCount = g.items.filter(({ turn }) => isAutoTurn(turn)).length;
  const count = g.items.length - autoCount;
  if (g.info) {
    return { count, autoCount, reqs: g.info.modelTurns, cost: g.info.totalCost, input: g.info.inputTokens, output: g.info.outputTokens, cached: g.info.cachedTokens };
  }
  const sum = g.items.reduce((a, { turn }) => ({
    reqs: a.reqs + turn.llmCalls,
    cost: a.cost + turn.totalCost,
    input: a.input + turn.inputTokens,
    output: a.output + turn.outputTokens,
    cached: a.cached + turn.cachedTokens,
  }), { reqs: 0, cost: 0, input: 0, output: 0, cached: 0 });
  return { count, autoCount, ...sum };
}

/** Session tool-call total: exact per-session stats when present, else summed from loaded prompts. */
function sessionToolCalls(g: SessionGroup): number {
  const fromInfo = totalToolCalls(g.info?.byTool);
  if (fromInfo > 0) return fromInfo;
  return g.items.reduce((n, { turn }) => n + countTurnTools(turn), 0);
}

/** One prompt sub-row inside an expanded session. */
function renderPromptRow(t: RecentPrompt, sessionId: string): string {
  return '<tr class="prompt-row prompt-subrow" data-session-id="' + escapeHtml(sessionId) + '" data-trace-id="' + escapeHtml(t.traceId) + '" title="Click to see all interactions">' +
    '<td class="prompts-session"></td>' +
    '<td class="prompts-label prompt-indent" title="' + escapeHtml(promptTooltip(t)) + '">' + promptLabelHtml(t) + '</td>' +
    '<td class="num">' + formatCost(t.totalCost) + '</td>' +
    '<td class="num">' + t.llmCalls + '</td>' +
    '<td class="num">' + (t.toolCallCount === undefined ? '—' : countTurnTools(t)) + '</td>' +
    '<td class="num">' + tokensWithAverage(t.inputTokens, t.llmCalls) + '</td>' +
    '<td class="num">' + tokensWithAverage(t.outputTokens, t.llmCalls) + '</td>' +
    '<td class="num">' + cacheHitPct(t.inputTokens, t.cachedTokens) + '</td>' +
    '</tr>';
}

/** Session header row plus its prompt sub-rows when expanded. */
function renderSessionGroup(g: SessionGroup): string {
  const expanded = expandedSessions.has(g.sessionId);
  const sdk = g.info?.source === 'cli' || g.info?.source === 'app';
  const agg = sessionAggregate(g);
  const loaded = sessionLoaded(g.sessionId);
  const chevron = expanded ? '▾' : '▸';
  const countLabel = loaded && !sdk
    ? '<span class="prompts-muted">' + promptCountLabel(agg.count, agg.autoCount) + '</span>'
    : '';
  let html = '<tr class="session-row" data-session-id="' + escapeHtml(g.sessionId) + '" title="Click to ' + (expanded ? 'collapse' : 'expand') + '">' +
    '<td class="prompts-session session-cell" title="Open session detail">' +
      (g.info?.source === 'harness' ? HARNESS_BADGE : g.info?.source === 'cli' ? CLI_BADGE : g.info?.source === 'app' ? APP_BADGE : LOCAL_BADGE) +
      '<span class="session-name">' + escapeHtml(g.title) + '</span>' +
    '</td>' +
    '<td class="prompts-label session-expand-cell">' +
      '<span class="section-chevron">' + chevron + '</span>' +
      countLabel + '</td>' +
    '<td class="num"' + (g.info?.reported ? ' title="' + escapeHtml(reportedLabel(g.info.reported)) + '"' : '') + '>' + formatCost(agg.cost) + '</td>' +
    '<td class="num">' + agg.reqs + '</td>' +
    '<td class="num">' + (sdk && !g.info?.byTool ? '—' : sessionToolCalls(g)) + '</td>' +
    '<td class="num">' + tokensWithAverage(agg.input, agg.reqs) + '</td>' +
    '<td class="num">' + tokensWithAverage(agg.output, agg.reqs) + '</td>' +
    '<td class="num">' + cacheHitPct(agg.input, agg.cached) + '</td>' +
    '</tr>';
  if (expanded) {
    if (loaded) {
      html += g.items.length
        ? g.items.map(({ turn }) => renderPromptRow(turn, g.sessionId)).join('')
        : '<tr class="prompt-subrow"><td class="prompts-session"></td><td class="prompts-label prompt-indent prompts-muted" colspan="7">' +
          (sdk ? 'Prompt and trace details are unavailable for usage-only sessions.' : 'No prompts recorded.') + '</td></tr>';
    } else {
      html += '<tr class="prompt-subrow"><td class="prompts-session"></td><td class="prompts-label prompt-indent prompts-muted" colspan="7">Loading…</td></tr>';
    }
  }
  return html;
}

function renderRecentTurnsBody(): string {
  const sessions = data?.recentSessions ?? [];
  if (sessions.length === 0) return '<div class="prompts-msg">No prompts yet.</div>';
  const rows = sessions.map(info => renderSessionGroup(sessionGroupFor(info))).join('');
  return '<table class="prompts-table">' +
    '<thead><tr><th>Session</th><th>Prompt</th><th class="num">Cost</th>' +
    '<th class="num">Reqs' + infoBadge('reqs') + '</th>' +
    '<th class="num">Tools' + infoBadge('toolUsage') + '</th>' +
    '<th class="num" title="Input tokens (average per LLM call)">In</th>' +
    '<th class="num" title="Output tokens (average per LLM call)">Out</th>' +
    '<th class="num">Hit%' + infoBadge('hitPct') + '</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
}

/** Spans + subagent breakdown shown inside the detail modal. */
function renderTurnDetailBody(turn: RecentPrompt): string {
  let html = renderTurnTextSections(turn);
  if (turn.spans && turn.spans.length > 0) {
    html += '<div class="detail-section-title">Model calls</div>' + renderSpansTable(turn.spans);
  }
  if (turn.children && turn.children.length > 0) {
    html += '<div class="detail-section-title">Subagents</div>';
    turn.children.forEach((child, i) => {
      const key = turn.traceId + '#' + i;
      const isCol = subagentCollapsed[key];
      const toolCount = countNestedTools(child.spans);
      html += '<div class="detail-child">' +
        '<div class="detail-child-head" data-subagent="' + escapeHtml(key) + '">' +
          '<span class="section-chevron">' + (isCol ? '▸' : '▾') + '</span>' +
          '<span class="detail-child-name">' + escapeHtml(child.agentName || 'subagent') + '</span>' +
          '<span class="detail-child-totals">' + formatCost(child.totalCost) + ' · ' +
            child.llmCalls + ' call(s) · ' + toolCount + ' tool(s) · ' +
            formatTokens(child.inputTokens) + ' in / ' + formatTokens(child.outputTokens) + ' out · ' +
            'Avg / call: ' + formatAverageTokens(child.inputTokens, child.llmCalls) + ' in / ' +
            formatAverageTokens(child.outputTokens, child.llmCalls) + ' out</span>' +
        '</div>' +
        '<div class="detail-child-body' + (isCol ? ' hidden' : '') + '">';
      if (child.spans && child.spans.length > 0) html += renderSpansTable(child.spans);
      if (child.toolCalls && child.toolCalls.length > 0) {
        html += '<div class="detail-subtitle">Unlinked tool calls</div>' + renderToolCallsTable(child.toolCalls);
      }
      html += '</div></div>';
    });
  }
  if (turn.toolCalls && turn.toolCalls.length > 0) {
    html += '<div class="detail-section-title">Unlinked tool calls (' + turn.toolCalls.length + ')</div>' +
      renderToolCallsTable(turn.toolCalls);
  }
  if ((!turn.spans || turn.spans.length === 0) &&
      (!turn.toolCalls || turn.toolCalls.length === 0) &&
      (!turn.children || turn.children.length === 0) &&
      !turn.promptText && !turn.responseText) {
    html += '<div class="prompts-msg">No detailed interactions recorded for this prompt.</div>';
  }
  return html;
}

function renderSdkTrace(trace: SpanDetail['sdkTrace']): string {
  if (!trace) return '';
  const lines = [`Trace: ${trace.traceId}`, `Span: ${trace.spanId} (${trace.durationMs} ms)`];
  if (trace.agentSpanId) lines.push(`${trace.subagent ? 'Subagent' : 'Agent'} span: ${trace.agentSpanId}`);
  else if (trace.parentSpanId) lines.push(`Parent span: ${trace.parentSpanId}`);
  return '<div class="tool-detail-block"><div class="tool-detail-label">OpenTelemetry</div>' +
    '<pre class="tool-detail-pre">' + escapeHtml(lines.join('\n')) + '</pre></div>';
}

function renderToolCallsTable(calls: ToolCall[]): string {
  const rows = calls.map(c => {
    const op = c.operationName ? escapeHtml(c.operationName) : '—';
    const isErr = c.status === 'error';
    const hasDetail = !!(c.sdkTrace || c.args || c.result || (isErr && c.statusMessage));
    const expanded = hasDetail && !!toolDetailExpanded[c.spanId];
    const nameHover = c.args ? compactArgs(c.args) : c.toolName;
    const nameCell = (hasDetail ? '<span class="section-chevron">' + (expanded ? '▾' : '▸') + '</span> ' : '') +
      escapeHtml(c.toolName);
    let row = '<tr' + (hasDetail ? ' class="tool-row clickable" data-tool-span-id="' + escapeHtml(c.spanId) + '" title="Click for tool details"' : '') + '>' +
      '<td title="' + escapeHtml(new Date(c.startTimeMs).toLocaleString()) + '">' + formatClock(c.startTimeMs) + '</td>' +
      '<td class="detail-op" title="' + escapeHtml(nameHover) + '">' + nameCell + '</td>' +
      '<td class="detail-op" title="' + op + '">' + op + '</td>' +
      '<td class="num">' + Math.round(c.durationMs) + 'ms</td>' +
      '<td class="' + (isErr ? 'tool-err' : 'tool-ok') + '">' + (isErr ? 'error' : 'ok') + '</td>' +
      '</tr>';
    if (expanded) {
      row += '<tr class="tool-detail-row"><td colspan="5"><div class="tool-detail-wrap">' +
        (c.sdkTrace ? renderSdkTrace(c.sdkTrace) : renderToolDetail(c)) + '</div></td></tr>';
    }
    return row;
  }).join('');
  return '<table class="detail-table">' +
    '<thead><tr><th>Time</th><th>Tool</th><th>Operation</th>' +
    '<th class="num">Dur</th><th>Status</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
}

/** Pretty-print a JSON string; fall back to the raw text when not valid JSON. */
function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** Collapse whitespace and truncate for an inline hover tooltip. */
function compactArgs(raw: string): string {
  const s = raw.replace(/\s+/g, ' ').trim();
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

/** Expanded args / result / error detail for a single tool call. */
function renderToolDetail(c: ToolCall): string {
  let html = '';
  if (c.args) {
    html += '<div class="tool-detail-block"><div class="tool-detail-label">Arguments</div>' +
      '<pre class="tool-detail-pre">' + escapeHtml(prettyJson(c.args)) + '</pre></div>';
  }
  if (c.status === 'error' && c.statusMessage) {
    html += '<div class="tool-detail-block"><div class="tool-detail-label">Error</div>' +
      '<pre class="tool-detail-pre tool-detail-err">' + escapeHtml(c.statusMessage) + '</pre></div>';
  }
  if (c.result) {
    html += '<div class="tool-detail-block"><div class="tool-detail-label">Result</div>' +
      '<pre class="tool-detail-pre">' + escapeHtml(prettyJson(c.result)) + '</pre></div>';
  }
  return html || '<div class="prompts-muted">No details captured.</div>';
}

/** The assistant text a single model call produced. */
function renderResponseDetail(text: string): string {
  return '<div class="tool-detail-block"><div class="tool-detail-label">Response</div>' +
    '<pre class="tool-detail-pre">' + escapeHtml(text) + '</pre></div>';
}

/** The summary a compaction call produced, or its pending/empty placeholder. */
function renderCompactionDetail(spanId: string): string {
  const summary = compactionSummaries[spanId];
  if (summary === 'loading' || summary === undefined) {
    return '<div class="prompts-muted">Loading summary…</div>';
  }
  if (summary === null) return '<div class="prompts-muted">No summary text captured for this call.</div>';
  return '<div class="tool-detail-block"><div class="tool-detail-label">Summary</div>' +
    '<pre class="tool-detail-pre">' + escapeHtml(summary) + '</pre></div>';
}

/** One row per conversation-compaction call, expandable to show its summary. */
function renderCompactionTable(calls: CompactionCall[]): string {
  const rows = calls.map(c => {
    const when = new Date(c.startTimeMs).toLocaleString();
    const sessionCell = c.sessionId
      ? escapeHtml(c.sessionTitle ?? c.sessionId.slice(0, 8))
      : '<span class="origin-badge" title="Copilot emitted this call without a chat session id, so it cannot be attributed to a session">unattributed</span>';
    const failed = c.failed ? '<span class="origin-badge" title="The request errored or was aborted">failed</span> ' : '';
    let row =
      '<tr class="compaction-row clickable" data-compaction-span-id="' + escapeHtml(c.spanId) + '" title="Click to read the generated summary">' +
        '<td>' + escapeHtml(when) + '</td>' +
        '<td>' + failed + sessionCell + '</td>' +
        '<td>' + escapeHtml(shortModel(c.model)) + '</td>' +
        '<td class="num">' + formatTokens(c.inputTokens) + '</td>' +
        '<td class="num">' + formatTokens(c.cachedTokens) + '</td>' +
        '<td class="num">' + formatTokens(c.outputTokens) + '</td>' +
        '<td class="num">' + formatCost(c.totalCost) + '</td>' +
      '</tr>';
    if (compactionExpanded[c.spanId]) {
      row += '<tr class="span-tools-row"><td colspan="7"><div class="span-tools-wrap">' +
        renderCompactionDetail(c.spanId) + '</div></td></tr>';
    }
    return row;
  }).join('');
  return '<table class="detail-table">' +
    '<thead><tr>' +
    '<th title="Local start time of the compaction call">Time</th>' +
    '<th title="The chat session the compaction belonged to, when Copilot recorded one">Session</th>' +
    '<th>Model</th>' +
    '<th class="num">In</th>' +
    '<th class="num" title="Cached tokens read from the prompt cache">Cache Read</th>' +
    '<th class="num">Out</th>' +
    '<th class="num">Cost</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
}

/** Collapsible Prompt / Response panels for a turn (full text from session-store.db). */
function renderTurnTextSections(turn: TurnCost): string {
  let html = '';
  if (turn.promptText) html += renderTextPanel('Prompt', turn.promptText, 'prompt#' + turn.traceId, false);
  // The response is shown on the model call that produced it; fall back to the
  // turn-level blob only when no call carries text (e.g. no debug log).
  const onRows = (turn.spans ?? []).some(s => s.responseText);
  if (turn.responseText && !onRows) {
    html += renderTextPanel('Response', turn.responseText, 'response#' + turn.traceId, true);
  }
  return html;
}

/** A single collapsible text panel; long content is shown on expand. */
function renderTextPanel(title: string, text: string, key: string, defaultCollapsed: boolean): string {
  const collapsedNow = textPanelCollapsed[key] ?? defaultCollapsed;
  const chevron = collapsedNow ? '▸' : '▾';
  const preview = text.replace(/\s+/g, ' ').trim();
  const previewShort = preview.length > 120 ? preview.slice(0, 120) + '…' : preview;
  return '<div class="text-panel">' +
    '<div class="text-panel-head" data-textpanel="' + escapeHtml(key) + '">' +
      '<span class="section-chevron">' + chevron + '</span>' +
      '<span class="text-panel-title">' + escapeHtml(title) + '</span>' +
      (collapsedNow ? '<span class="text-panel-preview">' + escapeHtml(previewShort) + '</span>' : '') +
    '</div>' +
    (collapsedNow ? '' : '<pre class="text-panel-pre">' + escapeHtml(text) + '</pre>') +
    '</div>';
}

function tokensPerSec(rate: number | null | undefined): string {
  return rate == null ? '—' : rate + '/s';
}

/** Total tool/function calls nested under a list of model calls. */
function countNestedTools(spans?: SpanDetail[]): number {
  return (spans ?? []).reduce((n, s) => n + (s.toolCalls?.length ?? 0), 0);
}

/** Total tool/function calls in a turn: model-call tools + unlinked + subagents. */
function countTurnTools(turn: TurnCost): number {
  let n = countNestedTools(turn.spans) + (turn.toolCalls?.length ?? 0);
  for (const child of turn.children ?? []) n += countTurnTools(child);
  return n;
}

function formatClock(ms: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString([], { hour12: false });
}

function renderSpansTable(spans: SpanDetail[]): string {
  const rows = spans.map(sp => {
    const op = sp.operationName ? escapeHtml(sp.operationName) : '—';
    const tools = sp.toolCalls ?? [];
    const hasTools = tools.length > 0;
    const hasResponse = !!sp.responseText;
    const clickable = hasTools || hasResponse || !!sp.sdkTrace;
    const expanded = clickable && spanDetailExpanded[sp.spanId];
    const toolLabel = tools.length === 1 ? escapeHtml(tools[0].toolName) : String(tools.length) + ' Calls';
    const chevron = '<span class="section-chevron">' + (expanded ? '▾' : '▸') + '</span> ';
    let toolCell = '—';
    if (hasTools) toolCell = chevron + toolLabel;
    else if (hasResponse) toolCell = chevron + 'Response';
    else if (sp.sdkTrace) toolCell = chevron + 'Trace';
    let row = '<tr' + (clickable ? ' class="span-row clickable" data-span-id="' + escapeHtml(sp.spanId) + '"' : '') + '>' +
      '<td title="' + escapeHtml(new Date(sp.startTimeMs).toLocaleString()) + '">' + formatClock(sp.startTimeMs) + '</td>' +
      '<td title="' + escapeHtml(sp.model) + '">' + escapeHtml(shortModel(sp.model)) + '</td>' +
      '<td class="detail-op" title="' + op + '">' + op + '</td>' +
      '<td class="detail-tools">' + toolCell + '</td>' +
      '<td class="num">' + formatTokens(sp.inputTokens) + '</td>' +
      '<td class="num">' + formatTokens(sp.cachedTokens) + '</td>' +
      '<td class="num">' + formatTokens(sp.cacheWriteTokens) + '</td>' +
      '<td class="num">' + (sp.reasoningTokens === null ? '—' : formatTokens(sp.reasoningTokens)) + '</td>' +
      '<td class="num">' + formatTokens(sp.outputTokens) + '</td>' +
      '<td class="num">' + tokensPerSec(sp.tokensPerSec) + '</td>' +
      '<td class="num">' + formatCost(sp.totalCost) + '</td>' +
      '<td class="num">' + Math.round(sp.durationMs) + 'ms</td>' +
      '</tr>';
    if (expanded) {
      row += '<tr class="span-tools-row"><td colspan="12"><div class="span-tools-wrap">' +
        renderSdkTrace(sp.sdkTrace) +
        (hasTools ? renderToolCallsTable(tools) : '') +
        (hasResponse ? renderResponseDetail(sp.responseText as string) : '') +
        '</div></td></tr>';
    }
    return row;
  }).join('');
  return '<table class="detail-table">' +
    '<thead><tr>' +
    '<th title="Local start time of the call">Time</th>' +
    '<th>Model</th>' +
    '<th title="The trace operation (e.g. chat, embeddings)">Operation</th>' +
    '<th title="Tools, response or native trace — click a row to expand">Details</th>' +
    '<th class="num">In</th>' +
    '<th class="num" title="Cached tokens read from the prompt cache">Cache Read</th>' +
    '<th class="num" title="Tokens written to the prompt cache">Cache Write</th>' +
    '<th class="num" title="Reasoning tokens generated (reasoning models)">Reasoning</th>' +
    '<th class="num">Out</th>' +
    '<th class="num" title="Output tokens per second of call duration (includes time to first token and reasoning). Blank when a tool ran during the call.">Tok/s</th>' +
    '<th class="num">Cost</th>' +
    '<th class="num" title="Call duration">Dur</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
}

// --- Prompt detail modal ---
function renderModalBody(turn: RecentPrompt): void {
  const body = document.getElementById('modal-body');
  const title = document.getElementById('modal-title');
  if (!body) return;
  if (title) title.textContent = turn.displayLabel || turn.label || turn.sessionTitle || 'Prompt detail';
  // Preserve scroll position across live refreshes.
  const scroll = body.scrollTop;
  body.innerHTML =
    '<div class="detail-summary">' + turn.llmCalls + ' LLM call(s) · ' +
      (turn.toolCallCount === undefined ? 'Usage only · ' : countTurnTools(turn) + ' tool call(s) · ') +
      formatCost(turn.totalCost) + reportedNote(turn.reported) + ' · ' +
      formatTokens(turn.inputTokens) + ' in / ' + formatTokens(turn.outputTokens) + ' out · ' +
      cacheHitPct(turn.inputTokens, turn.cachedTokens) + ' cache hit</div>' +
    renderToolUsageSection(turn.byTool, 'Tool usage', 'prompt:' + turn.traceId) +
    renderTurnDetailBody(turn);
  body.scrollTop = scroll;
}

/** Aggregate summary + per-prompt (collapsible) entries for the session modal. */
function renderSessionModalBody(group: SessionGroup): void {
  const body = document.getElementById('modal-body');
  const title = document.getElementById('modal-title');
  if (!body) return;
  if (title) title.textContent = group.title || 'Session detail';
  const agg = sessionAggregate(group);
  const sdk = group.info?.source === 'cli' || group.info?.source === 'app';
  // Preserve scroll position across live refreshes.
  const scroll = body.scrollTop;
  const sessionTools = group.items.reduce((n, { turn }) => n + countTurnTools(turn), 0);
  const traced = sdk ? group.items.reduce((n, { turn }) => n + turn.spans.filter(s => s.sdkTrace).length, 0) : 0;
  const traceStatus = group.items[0]?.turn.sdkTraceStatus;
  let html = '<div class="detail-summary">' + (sdk ? '' : promptCountLabel(agg.count, agg.autoCount) + ' · ') +
    agg.reqs + ' LLM call(s) · ' + (sdk && !sessionTools ? '' : sessionTools + ' tool call(s) · ') + formatCost(agg.cost) + reportedNote(group.info?.reported) + ' · ' +
    formatTokens(agg.input) + ' in / ' + formatTokens(agg.output) + ' out · ' +
    'Avg / call: ' + formatAverageTokens(agg.input, agg.reqs) + ' in / ' + formatAverageTokens(agg.output, agg.reqs) + ' out · ' +
    cacheHitPct(agg.input, agg.cached) + ' cache hit</div>' +
    (sdk ? '<div class="prompts-msg">Usage grouped by interaction. Only matched, completed tools are shown; no tool arguments or results. ' +
      (traceStatus && traceStatus !== 'Not configured'
        ? `OpenTelemetry: ${traced}/${agg.reqs} calls matched. ${traced ? 'Expand a call for trace details.' : ''} ` +
          (traced < agg.reqs ? escapeHtml(traceStatus) : '') : '') + '</div>' : '') +
    renderStorySection(group.sessionId, body) +
    renderToolUsageSection(sumToolUsage(group.items.map(({ turn }) => turn.byTool)), 'Tool usage', 'session:' + group.sessionId) +
    '<div class="session-prompts">';
  for (const { turn } of group.items) {
    const isCol = sessionModalTurnCollapsed[turn.traceId] !== false; // default collapsed
    html += '<div class="session-prompt">' +
      '<div class="session-prompt-head" data-session-turn="' + escapeHtml(turn.traceId) + '">' +
        '<span class="section-chevron">' + (isCol ? '▸' : '▾') + '</span>' +
        '<span class="session-prompt-label" title="' + escapeHtml(promptTooltip(turn)) + '">' + promptLabelHtml(turn) + '</span>' +
        '<span class="session-prompt-totals">' + formatCost(turn.totalCost) + ' · ' + turn.llmCalls + ' call(s) · ' +
          (turn.toolCallCount === undefined ? '' : countTurnTools(turn) + ' tool call(s) · ') +
          formatTokens(turn.inputTokens) + ' in / ' + formatTokens(turn.outputTokens) + ' out · ' +
          'Avg / call: ' + formatAverageTokens(turn.inputTokens, turn.llmCalls) + ' in / ' +
          formatAverageTokens(turn.outputTokens, turn.llmCalls) + ' out · ' +
          cacheHitPct(turn.inputTokens, turn.cachedTokens) + ' hit</span>' +
      '</div>' +
      renderPromptToolList(turn) +
      '<div class="session-prompt-body' + (isCol ? ' hidden' : '') + '">' +
        (isCol ? '' : renderTurnDetailBody(turn)) +
      '</div>' +
    '</div>';
  }
  html += '</div>';
  const storyScroll = captureStoryScroll(body);
  body.innerHTML = html;
  body.scrollTop = scroll;
  restoreStoryScroll(body, group.sessionId, storyScroll);
}

interface StoryScroll { sessionId: string; left: number; atEnd: boolean }

function captureStoryScroll(body: HTMLElement): StoryScroll | null {
  const el = body.querySelector<HTMLElement>('.story-scroll');
  if (!el?.dataset.storyScroll) return null;
  return { sessionId: el.dataset.storyScroll, left: el.scrollLeft, atEnd: el.scrollLeft + el.clientWidth >= el.scrollWidth - 2 };
}

/**
 * A zoomed chart keeps its place across re-renders: a fresh zoom centres on its
 * anchor, a refresh keeps the scroll offset, and a chart that was at the end
 * (or newly opened) stays at the newest calls.
 */
function restoreStoryScroll(body: HTMLElement, sessionId: string, prev: StoryScroll | null): void {
  const anchor = storyZoomAnchor?.sessionId === sessionId ? storyZoomAnchor : null;
  storyZoomAnchor = null;
  const el = body.querySelector<HTMLElement>('.story-scroll');
  const svg = el?.querySelector<SVGSVGElement>('svg.story-svg');
  if (!el || !svg) return;
  if (anchor) {
    el.scrollLeft = anchoredScroll(Number(svg.dataset.x0), Number(svg.dataset.bw) * Number(svg.dataset.n), anchor.fraction, anchor.viewX);
  } else if (prev?.sessionId === sessionId && !prev.atEnd) {
    el.scrollLeft = prev.left;
  } else {
    el.scrollLeft = el.scrollWidth;
  }
}

/**
 * The collapsible "Token story" section for a session, or nothing when the
 * session has no timeline. The chart is drawn at the modal's pixel width.
 */
function renderStorySection(sessionId: string, body: HTMLElement): string {
  const t = sessionTimelines[sessionId];
  if (!t) return '';
  let inner = '';
  if (!collapsed.story) {
    const width = Math.max(520, body.clientWidth - 34);
    const showParent = !!storyShowParent[sessionId];
    const zoom = storyZoom[sessionId] ?? 1;
    const key = t.signature + '|' + width + '|' + showParent + '|' + zoom;
    if (storyHtmlCache?.key !== key) storyHtmlCache = { key, html: renderStory(t, width, showParent, zoom) };
    inner = storyHtmlCache.html;
  }
  return section('story', 'Token story', 'tokenStory', '<div class="story">' + inner + '</div>');
}

/** Clicked bar: expand the prompt it answers and scroll to it. */
function jumpToStoryCall(sessionId: string, call: TimelineCall): void {
  if (openModalSessionId !== sessionId || !call.turnId) return;
  sessionModalTurnCollapsed[call.turnId] = false;
  renderOpenModal();
  const head = document.querySelector(`.session-prompt-head[data-session-turn="${CSS.escape(call.turnId)}"]`);
  const row = head?.parentElement;
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'start' });
  row.classList.add('story-flash');
  setTimeout(() => row.classList.remove('story-flash'), 1600);
}

function toggleStoryParent(sessionId: string): void {
  storyShowParent[sessionId] = !storyShowParent[sessionId];
  renderOpenModal();
}

function zoomStory(sessionId: string, zoom: number, anchor: ZoomAnchor): void {
  if (openModalSessionId !== sessionId) return;
  storyZoom[sessionId] = zoom;
  storyZoomAnchor = { sessionId, ...anchor };
  renderOpenModal();
}

/** A prompt's own tool breakdown inside the session modal; collapsed by default. */
function renderPromptToolList(turn: RecentPrompt): string {
  if (!turn.byTool || turn.byTool.length === 0) return '';
  const open = !!sessionModalToolsExpanded[turn.traceId];
  return '<div class="session-prompt-tools">' +
    '<div class="session-prompt-tools-head" data-prompttools="' + escapeHtml(turn.traceId) + '">' +
      '<span class="section-chevron">' + (open ? '▾' : '▸') + '</span>' +
      '<span>Tool calls (' + totalToolCalls(turn.byTool) + ' · ' + formatCost(totalToolCost(turn.byTool)) + ')</span>' +
    '</div>' +
    (open ? renderToolUsageTable(turn.byTool, 'sessionprompt:' + turn.traceId) : '') +
  '</div>';
}

/** Toggle a prompt's tool list inside the session modal. */
function togglePromptTools(traceId: string): void {
  sessionModalToolsExpanded[traceId] = !sessionModalToolsExpanded[traceId];
  renderOpenModal();
}

/** Toggle a subagent node, re-rendering the open modal so totals stay visible. */
function toggleSubagent(key: string): void {
  subagentCollapsed[key] = !subagentCollapsed[key];
  renderOpenModal();
}

/** Toggle the nested tool calls / response text under a model-call row. */
function toggleSpanTools(spanId: string): void {
  spanDetailExpanded[spanId] = !spanDetailExpanded[spanId];
  renderOpenModal();
}

/** Toggle the args/result/error detail under a tool-call row. */
function toggleToolDetail(spanId: string): void {
  toolDetailExpanded[spanId] = !toolDetailExpanded[spanId];
  renderOpenModal();
}

/** Toggle a Prompt / Response full-text panel. */
function toggleTextPanel(key: string): void {
  const defaultCollapsed = key.startsWith('response#');
  const collapsedNow = textPanelCollapsed[key] ?? defaultCollapsed;
  textPanelCollapsed[key] = !collapsedNow;
  renderOpenModal();
}

/** Toggle a prompt entry inside the session modal. */
function toggleSessionModalTurn(traceId: string): void {
  const collapsedNow = sessionModalTurnCollapsed[traceId] !== false;
  sessionModalTurnCollapsed[traceId] = !collapsedNow;
  renderOpenModal();
}

/** Expand/collapse a session's prompt sub-rows in the Activity table (lazy-loads). */
function toggleSessionExpand(sessionId: string): void {
  if (expandedSessions.has(sessionId)) expandedSessions.delete(sessionId);
  else { expandedSessions.add(sessionId); requestSessionTurns(sessionId); }
  maybeRenderTable();
}

function startModalPolling(): void {
  stopModalPolling();
  modalPollTimer = setInterval(() => {
    const id = openModalSession();
    if (id) requestSessionTurns(id, true, true);
    if (openModalSessionId) requestSessionTimeline(openModalSessionId);
  }, MODAL_POLL_MS);
}

function stopModalPolling(): void {
  if (modalPollTimer !== null) { clearInterval(modalPollTimer); modalPollTimer = null; }
}

function openModal(sessionId: string, traceId: string): void {
  const turns = sessionTurns[sessionId];
  if (!Array.isArray(turns)) return;
  const turn = turns.find(t => t.traceId === traceId);
  if (!turn) return;
  const overlay = document.getElementById('modal-overlay');
  if (!overlay) return;
  openModalSessionId = null;
  openPromptSessionId = sessionId;
  openModalTraceId = traceId;
  renderModalBody(turn);
  requestSessionTurns(sessionId, false, true);
  lastModalSig = modalSig();
  overlay.classList.remove('hidden');
  startModalPolling();
}

/** Open the session-detail modal: aggregate summary + per-prompt entries.
 * When `expandTraceId` is given, that prompt is auto-expanded. Detail is
 * lazy-loaded; a Loading… placeholder shows until it arrives. */
function openSessionModal(sessionId: string, expandTraceId?: string): void {
  const overlay = document.getElementById('modal-overlay');
  if (!overlay) return;
  openModalTraceId = null;
  openPromptSessionId = null;
  openModalSessionId = sessionId;
  if (expandTraceId) sessionModalTurnCollapsed[expandTraceId] = false;
  requestSessionTimeline(sessionId);
  if (sessionLoaded(sessionId)) {
    const group = sessionGroupById(sessionId);
    if (group) renderSessionModalBody(group);
    requestSessionTurns(sessionId, false, true);
  } else {
    pendingSessionModal = { sessionId, traceId: expandTraceId };
    requestSessionTurns(sessionId, false, true);
    const body = document.getElementById('modal-body');
    const title = document.getElementById('modal-title');
    if (title) title.textContent = sessionInfoFor(sessionId)?.title || 'Session detail';
    if (body) body.innerHTML = '<div class="prompts-msg">Loading…</div>';
  }
  lastModalSig = modalSig();
  overlay.classList.remove('hidden');
  startModalPolling();
}

function closeModal(): void {
  openModalTraceId = null;
  openModalSessionId = null;
  openPromptSessionId = null;
  stopModalPolling();
  document.getElementById('modal-overlay')?.classList.add('hidden');
}

function renderModels(panel: HTMLElement): void {
  const source = rangeSummary ? rangeSummary.byModel : (data ? data.today.byModel : []);
  if (!source || source.length === 0) {
    destroyAllCharts();
    panel.innerHTML = '<div class="empty">No model usage in this range yet.</div>';
    return;
  }
  const estimated = estimatedModels();
  const rows = source.map((m, i) =>
    `<div class="model-row"><span class="dot" style="background:${PALETTE[i % PALETTE.length]}"></span>` +
    `<span class="model-name">${shortModel(m.model)}` +
    (estimated.has(m.model) ? ' <span class="origin-badge" title="Estimated pricing: rates borrowed from a related model until official pricing is known">~est</span>' : '') +
    '</span>' +
    `<span class="model-cost">${formatCost(m.totalCost)}</span></div>`).join('');
  panel.innerHTML =
    '<div class="chart-wrap small"><canvas id="c-models"></canvas></div>' +
    '<div class="model-table">' + rows + '</div>';
  drawModelDoughnut('c-models', source);
}

// --- Tool usage ---
/** Tools shown before the "show more" expander kicks in. */
const TOOL_TABLE_LIMIT = 6;

/**
 * Tool distribution for the selected range. Falls back to the live week when the
 * range summary carries no tool data (history written before tool tracking).
 */
function rangeToolUsage(): ToolUsageStat[] {
  const fromRange = rangeSummary?.byTool ?? [];
  if (fromRange.length > 0) return fromRange;
  return data?.thisWeek.byTool ?? [];
}

function formatDuration(ms: number): string {
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60_000) return (ms / 1000).toFixed(1) + 's';
  return Math.round(ms / 60_000) + 'm';
}

function toolShare(stat: ToolUsageStat, total: number): number {
  return total > 0 ? (100 * stat.calls) / total : 0;
}

const NO_TOOL_DATA = '<div class="prompts-msg">No tool calls recorded in this range. ' +
  'Tools require VS Code traces or matched CLI/App execution events.</div>';

/**
 * Per-tool table with share, cost, error rate and timing. When `key` is given the
 * list is capped at {@link TOOL_TABLE_LIMIT} with an expander; pass null to always
 * show every tool.
 */
function renderToolUsageTable(stats: ToolUsageStat[], key: string | null): string {
  if (stats.length === 0) return NO_TOOL_DATA;
  const total = totalToolCalls(stats);
  const expanded = key ? !!toolTableExpanded[key] : true;
  const shown = expanded ? stats : stats.slice(0, TOOL_TABLE_LIMIT);
  const rows = shown.map((s, i) => {
    const errPct = s.calls > 0 ? Math.round((100 * s.errors) / s.calls) : 0;
    return '<tr>' +
      '<td><span class="dot" style="background:' + PALETTE[i % PALETTE.length] + '"></span> ' +
        escapeHtml(s.toolName) + '</td>' +
      '<td class="num">' + s.calls + '</td>' +
      '<td class="num">' + toolShare(s, total).toFixed(0) + '%</td>' +
      '<td class="num">' + formatCost(s.totalCost) + '</td>' +
      '<td class="num' + (s.errors > 0 ? ' tool-err' : '') + '">' + s.errors + '</td>' +
      '<td class="num">' + errPct + '%</td>' +
      '<td class="num">' + formatDuration(s.totalDurationMs) + '</td>' +
      '<td class="num">' + formatDuration(avgDurationMs(s)) + '</td>' +
      '</tr>';
  }).join('');
  const hidden = stats.length - shown.length;
  let footer = '';
  if (key && (hidden > 0 || expanded)) {
    const label = expanded ? '▾ Show fewer' : '▸ Show ' + hidden + ' more';
    footer = '<tr class="tool-more clickable" data-toolkey="' + escapeHtml(key) + '">' +
      '<td colspan="8" class="tool-more-cell">' + label + '</td></tr>';
  }
  return '<table class="detail-table">' +
    '<thead><tr><th>Tool</th><th class="num">Calls</th><th class="num">Share</th>' +
    '<th class="num">Cost' + infoBadge('toolCost') + '</th>' +
    '<th class="num">Errors' + infoBadge('toolErrors') + '</th><th class="num">Err%</th>' +
    '<th class="num" title="Total wall-clock time spent in this tool">Total</th>' +
    '<th class="num" title="Average duration per call">Avg</th></tr></thead>' +
    '<tbody>' + rows + footer + '</tbody></table>';
}

function renderTools(panel: HTMLElement): void {
  const stats = rangeToolUsage();
  if (stats.length === 0) {
    destroyAllCharts();
    panel.innerHTML = '<div class="empty">No tool calls recorded in this range.</div>';
    return;
  }
  const total = totalToolCalls(stats);
  const errors = stats.reduce((n, s) => n + s.errors, 0);
  const duration = stats.reduce((n, s) => n + s.totalDurationMs, 0);
  panel.innerHTML =
    '<div class="cards">' +
      statCard('Tool Calls', String(total), RANGE_LABELS[selectedRange], 'toolUsage') +
      statCard('Distinct Tools', String(stats.length)) +
      statCard('Attributed Cost', formatCost(totalToolCost(stats)), 'of model calls', 'toolCost') +
      statCard('Errors', String(errors), total > 0 ? Math.round((100 * errors) / total) + '% of calls' : '', 'toolErrors') +
      statCard('Time in Tools', formatDuration(duration)) +
    '</div>' +
    '<div class="chart-wrap small"><canvas id="c-tools"></canvas></div>' +
    renderToolUsageTable(stats, null);
  drawToolDoughnut('c-tools', stats);
}

/** Tool distribution block for a detail modal; empty string when there are none. */
function renderToolUsageSection(stats: ToolUsageStat[] | undefined, title: string, key: string): string {
  if (!stats || stats.length === 0) return '';
  return '<div class="detail-section-title">' + title + infoBadge('toolUsage') + '</div>' +
    renderToolUsageTable(stats, key);
}

/** Toggle a capped tool table between its top-N view and the full list. */
function toggleToolTable(key: string): void {
  toolTableExpanded[key] = !toolTableExpanded[key];
  if (key.startsWith('activity')) renderActiveTab();
  else renderOpenModal();
}

// --- Charts ---
function destroyChart(id: string): void {
  if (charts[id]) { charts[id].destroy(); delete charts[id]; }
}
function destroyAllCharts(): void {
  for (const id of Object.keys(charts)) destroyChart(id);
}

function chartGrid(): string { return cssVar('--card-border') || 'rgba(127,127,127,0.2)'; }
function chartText(): string { return cssVar('--text-secondary') || '#888'; }

function drawDailyCostChart(canvasId: string): void {
  destroyChart(canvasId);
  const points = rangeSummary && rangeSummary.preset === selectedRange
    ? rangeSummary.daily.map(p => ({ label: p.date.slice(5), value: p.totalCost }))
    : (data ? data.last7Days.map(b => ({ label: b.dayLabel, value: b.totalCost })) : []);
  const ctx = document.getElementById(canvasId) as HTMLCanvasElement | null;
  if (!ctx) return;
  charts[canvasId] = new Chart(ctx, {
    type: 'line',
    data: {
      labels: points.map(p => p.label),
      datasets: [{
        label: 'Cost (USD)',
        data: points.map(p => p.value),
        borderColor: cssVar('--accent') || '#3584e4',
        backgroundColor: 'rgba(53,132,228,0.15)',
        fill: true,
        tension: 0.3,
        pointRadius: 2,
      }],
    },
    options: baseChartOptions('$'),
  });
}

function drawModelDoughnut(canvasId: string, models: { model: string; totalCost: number }[]): void {
  destroyChart(canvasId);
  const ctx = document.getElementById(canvasId) as HTMLCanvasElement | null;
  if (!ctx) return;
  charts[canvasId] = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: models.map(m => shortModel(m.model)),
      datasets: [{
        data: models.map(m => m.totalCost),
        backgroundColor: models.map((_, i) => PALETTE[i % PALETTE.length]),
        borderWidth: 0,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: animateNext ? undefined : false,
      plugins: { legend: { display: false } },
    },
  });
}

function drawToolDoughnut(canvasId: string, stats: ToolUsageStat[]): void {
  destroyChart(canvasId);
  const ctx = document.getElementById(canvasId) as HTMLCanvasElement | null;
  if (!ctx) return;
  charts[canvasId] = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: stats.map(s => s.toolName),
      datasets: [{
        data: stats.map(s => s.calls),
        backgroundColor: stats.map((_, i) => PALETTE[i % PALETTE.length]),
        borderWidth: 0,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: animateNext ? undefined : false,
      plugins: { legend: { display: false } },
    },
  });
}

function baseChartOptions(prefix: string): Chart['options'] {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: animateNext ? undefined : false,
    plugins: { legend: { display: false } },
    scales: {
      x: { grid: { color: chartGrid() }, ticks: { color: chartText() } },
      y: {
        grid: { color: chartGrid() },
        ticks: {
          color: chartText(),
          callback: (v) => prefix + v,
        },
        beginAtZero: true,
      },
    },
  };
}

// --- Boot ---
setupChrome();
ensureStoryStyles();
installStoryInteractions({
  timelineFor: (id) => sessionTimelines[id] ?? null,
  onCallClick: jumpToStoryCall,
  onToggleParent: toggleStoryParent,
  onZoom: zoomStory,
});
let storyResizeTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => {
  clearTimeout(storyResizeTimer);
  storyResizeTimer = setTimeout(() => {
    if (openModalSessionId && sessionTimelines[openModalSessionId] && !collapsed.story) renderOpenModal();
  }, 150);
});
vscode.postMessage({ command: 'ready' });
