import type { Span, ModelCost, PeriodCost, DailyBucket, SessionInfo, DashboardData, SessionDetailData, TurnCost, ModelDetailBreakdown, SpanDetail, WorkspaceCost, ToolCall, TurnText, ToolCallSpan, ToolUsageStat, CompactionCost, CompactionCall } from './models.js';
import { CostCalculator } from './CostCalculator.js';
import { isCompactionAgent, isIgnoredAgent } from './filters.js';
import { isSubagentSessionId } from './sessionIds.js';
import { autoTurnLabel, classifyTurnOrigin } from './turnOrigin.js';
import { attributeToolCosts, bindToolsToModelCalls, groupToolSpansBySession, toolUsageFromCalls, toolUsageFromSpans } from './toolUsage.js';

/** GitHub bills one AI credit at one US cent; spans report credits in nano-AIU. */
export const USD_PER_NANO_AIU = 0.01 / 1e9;

function includeSdkTools(spans: Span[], native?: ToolCallSpan[]): ToolCallSpan[] | undefined {
  const sdk = spans.flatMap(s => s.sdkTools ?? []);
  return sdk.length ? [...native ?? [], ...sdk] : native;
}

/**
 * Duration to use for a call's output-tokens-per-second, or null when the rate
 * can't be stated exactly. Tool execution isn't nested under model calls, so a
 * tool running during the call (e.g. a long terminal command) could share its
 * wall time; such calls, and calls without tool data to check, are excluded.
 */
function measurableDurationMs(span: Span, toolWindows: ReadonlyArray<readonly [number, number]> | undefined): number | null {
  const ms = span.endTimeMs - span.startTimeMs;
  if (!toolWindows || ms <= 0 || span.outputTokens <= 0) return null;
  for (const [start, end] of toolWindows) {
    if (start < span.endTimeMs && end > span.startTimeMs) return null;
  }
  return ms;
}

/**
 * Aggregator groups spans into time-bucketed and model-bucketed cost summaries.
 * Produces the DashboardData DTO consumed by the presentation layer.
 */
export class Aggregator {
  constructor(private readonly calculator: CostCalculator) {}

  /**
   * Build complete dashboard data from raw spans and session info.
   */
  buildDashboard(
    allSpans: Span[],
    sessionTitles: Map<string, string>,
    currentSessionId: string | null,
    sessionWorkspaces?: Map<string, string | null>,
    toolSpans?: ToolCallSpan[],
    /** Sessions left out of `recentSessions`; their costs still count everywhere else. */
    hiddenSessionIds?: ReadonlySet<string>
  ): DashboardData {
    const now = new Date();
    const todayStart = startOfDay(now).getTime();
    const weekStart = startOfWeek(now).getTime();

    const todaySpans = allSpans.filter(s => s.startTimeMs >= todayStart);
    const weekSpans = allSpans.filter(s => s.startTimeMs >= weekStart);

    let sessionSpans: Span[];
    if (!currentSessionId) {
      sessionSpans = [];
    } else {
      // First pass: collect direct matches and traceIds that belong to this session
      const directMatches: Span[] = [];
      const sessionTraceIds = new Set<string>();
      const pendingSubagent: Span[] = [];

      for (const span of allSpans) {
        if (matchesSession(span, currentSessionId)) {
          directMatches.push(span);
          sessionTraceIds.add(span.traceId);
        } else if (span.chatSessionId && isToolCallSessionId(span.chatSessionId)) {
          pendingSubagent.push(span);
        }
      }

      // Second pass: include sub-agent spans whose traceId belongs to this session
      sessionSpans = directMatches;
      for (const span of pendingSubagent) {
        if (sessionTraceIds.has(span.traceId)) {
          sessionSpans.push(span);
        }
      }
    }

    let latestSpanTimeMs: number | null = null;
    let agentName: string | null = null;
    for (const s of sessionSpans) {
      if (latestSpanTimeMs === null || s.startTimeMs > latestSpanTimeMs) {
        latestSpanTimeMs = s.startTimeMs;
        agentName = s.agentName ?? agentName;
      }
    }

    toolSpans = includeSdkTools(allSpans, toolSpans);
    const toolCosts = toolSpans ? this.attributeToolCosts(allSpans, toolSpans) : null;
    const toolSpansBySession = toolSpans
      ? groupToolSpansBySession(toolSpans, buildTraceToSessionMap(allSpans))
      : null;
    const toolUsageSince = (fromMs: number): ToolUsageStat[] | undefined =>
      toolSpans && toolCosts
        ? toolUsageFromSpans(toolSpans.filter(t => t.startTimeMs >= fromMs), toolCosts)
        : undefined;

    const compactionCalls = this.buildCompactionCalls(allSpans, sessionTitles);

    return {
      today: {
        ...this.aggregatePeriod(todaySpans, sessionWorkspaces),
        byTool: toolUsageSince(todayStart),
      },
      thisWeek: {
        ...this.aggregatePeriod(weekSpans, sessionWorkspaces),
        byTool: toolUsageSince(weekStart),
      },
      currentSession: {
        ...this.aggregatePeriod(sessionSpans),
        byTool: toolSpansBySession && toolCosts && currentSessionId
          ? toolUsageFromSpans(toolSpansBySession.get(currentSessionId) ?? [], toolCosts)
          : undefined,
        sessionId: currentSessionId,
        title: currentSessionId ? (sessionTitles.get(currentSessionId) ?? null) : null,
        agentName,
        workspace: currentSessionId ? (sessionWorkspaces?.get(currentSessionId) ?? null) : null,
        latestSpanTimeMs,
        spanCount: sessionSpans.length,
        contextWeightTokens: computeContextWeight(sessionSpans),
      },
      last7Days: this.buildDailyBuckets(allSpans, now),
      recentSessions: this.buildRecentSessions(allSpans, sessionTitles, sessionWorkspaces, 20, toolSpansBySession, toolCosts, hiddenSessionIds),
      compactionCalls: compactionCalls.length > 0 ? compactionCalls : undefined,
      updatedAt: now.toISOString(),
    };
  }

  /**
   * Attribute model-call cost to the tools each call requested, splitting evenly
   * when one call requested several. Returns tool span id → cost.
   */
  private attributeToolCosts(chatSpans: Span[], toolSpans: ToolCallSpan[]): Map<string, number> {
    return attributeToolCosts(chatSpans, toolSpans, span => {
      const model = span.responseModel ?? span.requestModel ?? 'unknown';
      const cost = this.calculator.calculate(
        model, span.inputTokens, span.outputTokens, span.cachedTokens, this.cacheWriteOf(span, model), span.maxPromptTokens
      );
      return cost?.totalCost ?? 0;
    });
  }

  /** Cache-write tokens for a span, derived when the provider reported none. */
  private cacheWriteOf(span: Span, model: string): number {
    return this.calculator.resolveCacheWriteTokens(
      model, span.inputTokens, span.cachedTokens, span.cacheWriteTokens
    );
  }

  /**
   * Aggregate a set of spans into a PeriodCost with per-model and per-workspace breakdown.
   */
  aggregatePeriod(spans: Span[], sessionWorkspaces?: Map<string, string | null>): PeriodCost {
    type ModelAcc = {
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
      estimated: boolean;
      unpriced: boolean;
    };
    const byModel = new Map<string, ModelAcc>();

    const compaction: CompactionCost = {
      calls: 0, totalCost: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
      cacheWriteTokens: 0, orphanCalls: 0, orphanCost: 0,
    };

    // Workspace accumulator: workspace → { requests, sessionIds, cost }.
    const byWs = new Map<string, { requests: number; sessionIds: Set<string>; totalCost: number }>();
    const traceToSession = buildTraceToSessionMap(spans);
    let reportedNanoAiu = 0;
    let reportingCalls = 0;
    let unreportedPricedCalls = 0;

    for (const span of spans) {
      const model = span.responseModel ?? span.requestModel ?? 'unknown';
      const existing = byModel.get(model) ?? {
        calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0,
        freshInputCost: 0, cacheReadCost: 0, cacheWriteCost: 0, outputCost: 0, totalCost: 0,
        estimated: false, unpriced: false,
      };
      existing.calls++;
      existing.inputTokens += span.inputTokens;
      existing.outputTokens += span.outputTokens;
      existing.cachedTokens += span.cachedTokens;
      const cacheWriteTokens = this.cacheWriteOf(span, model);
      existing.cacheWriteTokens += cacheWriteTokens;

      // Cost is accumulated per span rather than from the summed token totals:
      // the long-context pricing tier is chosen from each individual request's
      // input size, so summing first would erase which requests crossed the
      // threshold and bill everything at one tier.
      const cost = this.calculator.calculate(
        model, span.inputTokens, span.outputTokens, span.cachedTokens, cacheWriteTokens, span.maxPromptTokens
      );
      if (cost) {
        existing.freshInputCost += cost.freshInputCost;
        existing.cacheReadCost += cost.cacheReadCost;
        existing.cacheWriteCost += cost.cacheWriteCost;
        existing.outputCost += cost.outputCost;
        existing.totalCost += cost.totalCost;
        if (cost.estimated) existing.estimated = true;
      } else {
        existing.unpriced = true;
      }
      byModel.set(model, existing);

      if (typeof span.reportedNanoAiu === 'number') {
        reportedNanoAiu += span.reportedNanoAiu;
        reportingCalls++;
      } else if ((cost?.totalCost ?? 0) > 0) {
        // Free calls (e.g. next-edit suggestions) never carry credits; only a
        // missing figure on a call we would bill makes the reported total partial.
        unreportedPricedCalls++;
      }

      if (isCompactionAgent(span)) {
        compaction.calls++;
        compaction.totalCost += cost?.totalCost ?? 0;
        compaction.inputTokens += span.inputTokens ?? 0;
        compaction.outputTokens += span.outputTokens ?? 0;
        compaction.cachedTokens += span.cachedTokens ?? 0;
        compaction.cacheWriteTokens += cacheWriteTokens;
        if (span.chatSessionId === null) {
          compaction.orphanCalls++;
          compaction.orphanCost += cost?.totalCost ?? 0;
        }
      }

      // Accumulate per-workspace cost if mapping provided
      if (sessionWorkspaces) {
        const sessionId = getWorkspaceSessionId(span, traceToSession);
        const ws = (sessionId ? sessionWorkspaces.get(sessionId) : null) ?? 'Unknown';
        const wsEntry = byWs.get(ws) ?? { requests: 0, sessionIds: new Set<string>(), totalCost: 0 };
        wsEntry.requests++;
        if (sessionId) { wsEntry.sessionIds.add(sessionId); }
        wsEntry.totalCost += cost?.totalCost ?? 0;
        byWs.set(ws, wsEntry);
      }
    }

    const modelCosts: ModelCost[] = [];
    let totalCost = 0;
    let totalInput = 0;
    let totalOutput = 0;
    let totalCached = 0;

    for (const [model, data] of byModel) {
      const modelCost: ModelCost = {
        model,
        calls: data.calls,
        inputTokens: data.inputTokens,
        outputTokens: data.outputTokens,
        cachedTokens: data.cachedTokens,
        cacheWriteTokens: data.cacheWriteTokens,
        freshInputCost: data.freshInputCost,
        cacheReadCost: data.cacheReadCost,
        cacheWriteCost: data.cacheWriteCost,
        outputCost: data.outputCost,
        totalCost: data.totalCost,
        estimated: data.estimated,
        unpriced: data.unpriced,
      };

      modelCosts.push(modelCost);
      totalCost += modelCost.totalCost;
      totalInput += data.inputTokens;
      totalOutput += data.outputTokens;
      totalCached += data.cachedTokens;
    }

    // Workspace costs are accumulated from the same per-span figures as the
    // per-model totals above, so both views stay consistent.
    const workspaceCosts: WorkspaceCost[] = [];
    for (const [workspace, data] of byWs) {
      workspaceCosts.push({
        workspace,
        totalCost: data.totalCost,
        modelTurns: data.requests,
        sessionCount: data.sessionIds.size,
      });
    }
    workspaceCosts.sort((a, b) => b.totalCost - a.totalCost);

    return {
      totalCost,
      modelTurns: spans.length,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cachedTokens: totalCached,
      byModel: modelCosts.sort((a, b) => b.totalCost - a.totalCost),
      byWorkspace: workspaceCosts,
      compaction: compaction.calls > 0 ? compaction : undefined,
      ...(reportingCalls > 0 ? {
        reported: { cost: reportedNanoAiu * USD_PER_NANO_AIU, partial: unreportedPricedCalls > 0 },
      } : {}),
    };
  }

  /**
   * List every conversation-compaction call in the window, newest first.
   *
   * Copilot emits most of these with no chat session id, so they never reach
   * {@link buildRecentSessions}; this is the only place they can be inspected.
   */
  buildCompactionCalls(spans: Span[], titles: Map<string, string>): CompactionCall[] {
    const calls: CompactionCall[] = [];
    for (const span of spans) {
      if (!isCompactionAgent(span)) continue;
      const model = span.responseModel ?? span.requestModel ?? 'unknown';
      const cacheWriteTokens = this.cacheWriteOf(span, model);
      const cost = this.calculator.calculate(
        model, span.inputTokens ?? 0, span.outputTokens ?? 0, span.cachedTokens ?? 0,
        cacheWriteTokens, span.maxPromptTokens
      );
      calls.push({
        spanId: span.spanId,
        traceId: span.traceId,
        startTimeMs: span.startTimeMs,
        endTimeMs: span.endTimeMs,
        model,
        inputTokens: span.inputTokens ?? 0,
        outputTokens: span.outputTokens ?? 0,
        cachedTokens: span.cachedTokens ?? 0,
        cacheWriteTokens,
        totalCost: cost?.totalCost ?? 0,
        sessionId: span.chatSessionId,
        sessionTitle: span.chatSessionId ? (titles.get(span.chatSessionId) ?? null) : null,
        failed: span.statusCode === 2,
      });
    }
    return calls.sort((a, b) => b.startTimeMs - a.startTimeMs);
  }

  /**
   * Build daily cost buckets for the last 7 days.
   */
  private buildDailyBuckets(spans: Span[], now: Date): DailyBucket[] {
    const buckets: DailyBucket[] = [];
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    for (let i = 6; i >= 0; i--) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      const dayStart = startOfDay(date).getTime();
      const dayEnd = dayStart + 24 * 60 * 60 * 1000;

      const daySpans = spans.filter(s => s.startTimeMs >= dayStart && s.startTimeMs < dayEnd);
      const period = this.aggregatePeriod(daySpans);

      buckets.push({
        date: formatDate(date),
        dayLabel: dayNames[date.getDay()],
        totalCost: period.totalCost,
        modelTurns: period.modelTurns,
      });
    }

    return buckets;
  }

  /**
   * Build session summaries from spans (uncapped). Used by the history layer to
   * persist every session in the window, not just the most recent ones.
   */
  buildSessions(
    spans: Span[],
    titles: Map<string, string>,
    workspaces?: Map<string, string | null>,
    toolSpans?: ToolCallSpan[]
  ): SessionInfo[] {
    toolSpans = includeSdkTools(spans, toolSpans);
    const bySession = toolSpans
      ? groupToolSpansBySession(toolSpans, buildTraceToSessionMap(spans))
      : null;
    const costs = toolSpans ? this.attributeToolCosts(spans, toolSpans) : null;
    return this.buildRecentSessions(spans, titles, workspaces, Infinity, bySession, costs);
  }

  /**
   * Build recent session summaries from spans.
   * @param limit Maximum number of (most recent) sessions to return.
   */
  private buildRecentSessions(
    spans: Span[],
    titles: Map<string, string>,
    workspaces?: Map<string, string | null>,
    limit = 20,
    toolSpansBySession?: Map<string, ToolCallSpan[]> | null,
    toolCosts?: Map<string, number> | null,
    hiddenSessionIds?: ReadonlySet<string>
  ): SessionInfo[] {
    // Only include spans that belong to a real chat session (have chat_session_id).
    // Spans with only conversation_id are background/inline completions, not user sessions.
    // Also exclude spans from ignored utility agents (e.g. copilotLanguageModelWrapper).
    const chatSpans = spans.filter(s => s.chatSessionId !== null && !isIgnoredAgent(s));
    const conversationToChat = buildConversationToChatMap(chatSpans);

    // Build trace_id → real session ID map for resolving subagent spans.
    // All spans in a turn share trace_id; parent spans have a real UUID chatSessionId.
    const traceToSession = buildTraceToSessionMap(chatSpans);

    // Group spans by session
    const sessions = new Map<string, Span[]>();
    for (const span of chatSpans) {
      const id = getCanonicalSessionId(span, conversationToChat, traceToSession);
      const existing = sessions.get(id) ?? [];
      existing.push(span);
      sessions.set(id, existing);
    }

    // Build session info sorted by most recent
    const sessionInfos: SessionInfo[] = [];
    for (const [sessionId, sessionSpans] of sessions) {
      if (hiddenSessionIds?.has(sessionId)) continue;
      const period = this.aggregatePeriod(sessionSpans);
      const startedAt = Math.min(...sessionSpans.map(s => s.startTimeMs));
      const endedAt = Math.max(...sessionSpans.map(s => s.endTimeMs));
      const primaryModel = period.byModel[0]?.model ?? null;
      const source = sessionSpans.find(s => s.source)?.source;

      sessionInfos.push({
        sessionId,
        title: titles.get(sessionId) ?? `Session ${sessionId.slice(0, 8)}`,
        model: primaryModel,
        agentName: null, // Enriched later by service layer
        workspace: workspaces?.get(sessionId) ?? null,
        startedAt,
        endedAt,
        totalCost: period.totalCost,
        modelTurns: period.modelTurns,
        inputTokens: period.inputTokens,
        outputTokens: period.outputTokens,
        cachedTokens: period.cachedTokens,
        cacheWriteTokens: period.byModel.reduce((sum, m) => sum + m.cacheWriteTokens, 0),
        byModel: period.byModel,
        byTool: toolSpansBySession && toolCosts && ((source !== 'cli' && source !== 'app') || toolSpansBySession.has(sessionId))
          ? toolUsageFromSpans(toolSpansBySession.get(sessionId) ?? [], toolCosts)
          : undefined,
        ...(source ? { source } : {}),
        ...(period.reported ? { reported: period.reported } : {}),
      });
    }

    return sessionInfos.sort((a, b) => b.endedAt - a.endedAt).slice(0, limit);
  }

  /**
   * Aggregate session detail: per-turn costs and per-model breakdown with rate.
   * @param turnLabels Map of traceId → user prompt label (from agent-traces.db)
   */
  /**
   * Bind tool/function calls to the model (chat) call that requested them.
   * Grouping by parentSpanId (owning agent) keeps parallel subagents isolated;
   * within an agent a tool is attributed to the most recent preceding chat call.
   * Mutates the matched SpanDetail.toolCalls and returns any unbound tool calls.
   */
  private bindToolCallsToSpans(
    chatSpans: Span[],
    toolCalls: ToolCall[],
    detailById: Map<string, SpanDetail>
  ): ToolCall[] {
    const { bound, unbound } = bindToolsToModelCalls(chatSpans, toolCalls);
    for (const [spanId, tools] of bound) {
      const detail = detailById.get(spanId);
      if (!detail) {
        unbound.push(...tools);
        continue;
      }
      // One model call can request several tools; split its cost evenly across them.
      const share = detail.totalCost / tools.length;
      for (const tool of tools) tool.cost = share;
      (detail.toolCalls ??= []).push(...tools);
    }
    for (const d of detailById.values()) d.toolCalls?.sort((a, b) => a.startTimeMs - b.startTimeMs);
    return unbound;
  }

  aggregateSessionDetail(sessionId: string, spans: Span[], turnLabels?: Map<string, string>, toolSpans?: Span[], turnTexts?: Map<number | string, TurnText>, spanResponses?: Map<string, string>): SessionDetailData {
    const toolWindows = toolSpans?.map(s => [s.startTimeMs, s.endTimeMs] as const);
    const rateOf = (s: Span): number | null => {
      const ms = measurableDurationMs(s, toolWindows);
      return ms === null ? null : Math.round((s.outputTokens * 1000) / ms);
    };

    // --- Tool/function calls grouped by trace (turn) ---
    const toolCallsByTrace = new Map<string, ToolCall[]>();
    for (const span of spans) {
      for (const tool of span.sdkTools ?? []) {
        const calls = toolCallsByTrace.get(tool.traceId) ?? [];
        calls.push({
          spanId: tool.spanId, traceId: tool.traceId, parentSpanId: tool.parentSpanId,
          requestedBySpanId: tool.requestedBySpanId, toolName: tool.toolName,
          sdkTrace: tool.sdkTrace,
          operationName: 'execute_tool', agentName: span.agentName,
          startTimeMs: tool.startTimeMs, durationMs: tool.endTimeMs - tool.startTimeMs,
          status: tool.statusCode === 2 ? 'error' : 'ok',
        });
        toolCallsByTrace.set(tool.traceId, calls);
      }
    }
    for (const s of toolSpans ?? []) {
      if (!s.toolName) continue;
      const arr = toolCallsByTrace.get(s.traceId) ?? [];
      arr.push({
        spanId: s.spanId,
        traceId: s.traceId,
        parentSpanId: s.parentSpanId,
        toolName: s.toolName,
        operationName: s.operationName,
        agentName: s.agentName,
        startTimeMs: s.startTimeMs,
        durationMs: Math.max(0, s.endTimeMs - s.startTimeMs),
        status: s.statusCode === 2 ? 'error' : 'ok',
        args: s.toolArgs ?? null,
        result: s.toolResult ?? null,
        statusMessage: s.statusMessage ?? null,
      });
      toolCallsByTrace.set(s.traceId, arr);
    }
    for (const arr of toolCallsByTrace.values()) arr.sort((a, b) => a.startTimeMs - b.startTimeMs);

    // --- Per-turn breakdown ---
    // Prefer turnIndex for grouping; fall back to traceId when turnIndex is unavailable
    const hasTurnIndex = spans.some(s => s.turnIndex != null && s.turnIndex >= 0);

    const turnMap = new Map<string, Span[]>();
    for (const span of spans) {
      const key = hasTurnIndex
        ? String(span.turnIndex ?? -1)
        : (span.traceId ?? 'unknown');
      const arr = turnMap.get(key) ?? [];
      arr.push(span);
      turnMap.set(key, arr);
    }

    const turns: TurnCost[] = [];
    let turnCounter = 0;
    // Sort by earliest span start time within each group
    const sortedGroups = [...turnMap.entries()].sort((a, b) => {
      const aStart = Math.min(...a[1].map(s => s.startTimeMs));
      const bStart = Math.min(...b[1].map(s => s.startTimeMs));
      return aStart - bStart;
    });

    for (const [key, turnSpans] of sortedGroups) {
      const turnIndex = hasTurnIndex ? Number(key) : turnCounter++;
      const traceId = hasTurnIndex ? (turnSpans[0]?.traceId ?? key) : key;

      // Split spans into parent and subagent groups
      const parentSpans: Span[] = [];
      const subagentGroups = new Map<string, Span[]>();
      for (const span of turnSpans) {
        if (span.chatSessionId && isToolCallSessionId(span.chatSessionId)) {
          const arr = subagentGroups.get(span.chatSessionId) ?? [];
          arr.push(span);
          subagentGroups.set(span.chatSessionId, arr);
        } else {
          parentSpans.push(span);
        }
      }

      // Build child turns for each subagent group
      const children: TurnCost[] = [];
      const allSubDetails: SpanDetail[] = [];
      for (const [_subSessionId, subSpans] of subagentGroups) {
        const subPeriod = this.aggregatePeriod(subSpans);
        const subDuration = subSpans.reduce((sum, s) => sum + (s.endTimeMs - s.startTimeMs), 0);
        const subSpanDetails: SpanDetail[] = subSpans.map(s => {
          const model = s.responseModel ?? s.requestModel ?? 'unknown';
          const cacheWriteTokens = this.cacheWriteOf(s, model);
          const cost = this.calculator.calculate(model, s.inputTokens, s.outputTokens, s.cachedTokens, cacheWriteTokens, s.maxPromptTokens);
          return {
            spanId: s.spanId, traceId: s.traceId, agentName: s.agentName, model,
            inputTokens: s.inputTokens, outputTokens: s.outputTokens,
            cachedTokens: s.cachedTokens, cacheWriteTokens,
            reasoningTokens: s.reasoningTokens,
            totalCost: cost?.totalCost ?? 0, durationMs: s.endTimeMs - s.startTimeMs,
            tokensPerSec: rateOf(s),
            startTimeMs: s.startTimeMs, operationName: s.operationName, toolName: s.toolName,
            responseText: spanResponses?.get(s.spanId) ?? null,
          };
        });
        allSubDetails.push(...subSpanDetails);
        children.push({
          turnIndex,
          traceId,
          label: null,
          origin: 'subagent',
          agentName: subSpans[0]?.agentName ?? null,
          model: subSpans[0]?.responseModel ?? subSpans[0]?.requestModel ?? null,
          startTimeMs: Math.min(...subSpans.map(s => s.startTimeMs)),
          llmCalls: subPeriod.modelTurns,
          inputTokens: subPeriod.inputTokens,
          outputTokens: subPeriod.outputTokens,
          cachedTokens: subPeriod.cachedTokens,
          cacheWriteTokens: subPeriod.byModel.reduce((s, m) => s + m.cacheWriteTokens, 0),
          totalCost: subPeriod.totalCost,
          durationMs: subDuration,
          spans: subSpanDetails,
          ...(subPeriod.reported ? { reported: subPeriod.reported } : {}),
        });
      }
      // Sort children by start time
      children.sort((a, b) => a.startTimeMs - b.startTimeMs);

      // Use all spans for the parent turn totals (includes subagent costs)
      const period = this.aggregatePeriod(turnSpans);
      const durationMs = turnSpans.reduce((sum, s) => sum + (s.endTimeMs - s.startTimeMs), 0);

      const spanDetails: SpanDetail[] = parentSpans.map(s => {
        const model = s.responseModel ?? s.requestModel ?? 'unknown';
        const cacheWriteTokens = this.cacheWriteOf(s, model);
        const cost = this.calculator.calculate(model, s.inputTokens, s.outputTokens, s.cachedTokens, cacheWriteTokens, s.maxPromptTokens);
        return {
          spanId: s.spanId, traceId: s.traceId, agentName: s.agentName, model, sdkTrace: s.sdkTrace,
          inputTokens: s.inputTokens, outputTokens: s.outputTokens,
          cachedTokens: s.cachedTokens, cacheWriteTokens,
          reasoningTokens: s.reasoningTokens,
          totalCost: cost?.totalCost ?? 0, durationMs: s.endTimeMs - s.startTimeMs,
          tokensPerSec: rateOf(s),
          startTimeMs: s.startTimeMs, operationName: s.operationName, toolName: s.toolName,
          responseText: spanResponses?.get(s.spanId) ?? null,
        };
      });

      // Resolve turn label from user prompt (keyed by traceId)
      const label = turnLabels?.get(traceId) ?? null;
      // Resolve full prompt/response text, keyed by turnIndex or, for sources
      // whose turns are traces (Copilot harness interactions), by traceId.
      const text = turnTexts?.get(turnIndex) ?? turnTexts?.get(traceId);
      const sdk = turnSpans[0].source === 'cli' || turnSpans[0].source === 'app';
      const origin = classifyTurnOrigin({ label, promptText: text?.userMessage, isSubagent: !!turnSpans[0].sdkAgentId });

      // Bind each tool/function call to the model call that requested it.
      // Scope by parentSpanId (the owning agent) so parallel subagents never
      // cross-attribute; within an agent, a tool belongs to the most recent
      // preceding chat call. Tools with no matching model call stay at turn level.
      const detailById = new Map<string, SpanDetail>();
      for (const d of spanDetails) detailById.set(d.spanId, d);
      for (const d of allSubDetails) detailById.set(d.spanId, d);
      const turnToolCalls = toolCallsByTrace.get(traceId) ?? [];
      const unboundTools = this.bindToolCallsToSpans(turnSpans, turnToolCalls, detailById);

      turns.push({
        turnIndex,
        traceId,
        label,
        origin,
        displayLabel: autoTurnLabel(origin, label ?? text?.userMessage) ?? (sdk
          ? text?.userMessage?.slice(0, 60) || (isCompactionAgent(turnSpans[0]) ? 'Compaction'
            : origin === 'subagent' ? 'Subagent usage' : 'Model usage')
          : null),
        agentName: parentSpans[0]?.agentName ?? turnSpans[0]?.agentName ?? null,
        model: parentSpans[0]?.responseModel ?? parentSpans[0]?.requestModel ?? turnSpans[0]?.responseModel ?? turnSpans[0]?.requestModel ?? null,
        startTimeMs: Math.min(...turnSpans.map(s => s.startTimeMs)),
        llmCalls: period.modelTurns,
        inputTokens: period.inputTokens,
        outputTokens: period.outputTokens,
        cachedTokens: period.cachedTokens,
        cacheWriteTokens: period.byModel.reduce((s, m) => s + m.cacheWriteTokens, 0),
        totalCost: period.totalCost,
        durationMs,
        spans: spanDetails,
        children: children.length > 0 ? children : undefined,
        toolCalls: unboundTools.length > 0 ? unboundTools : undefined,
        toolCallCount: sdk && !turnToolCalls.length ? undefined : turnToolCalls.length,
        byTool: turnToolCalls.length > 0 ? toolUsageFromCalls([turnToolCalls]) : undefined,
        promptText: text?.userMessage ?? null,
        responseText: text?.assistantResponse ?? null,
        ...(period.reported ? { reported: period.reported } : {}),
      });
    }

    // --- Per-model breakdown with rate ---
    const period = this.aggregatePeriod(spans);
    const modelDurations = new Map<string, number>();
    const measured = new Map<string, { outputTokens: number; ms: number }>();
    for (const span of spans) {
      const model = span.responseModel ?? span.requestModel ?? 'unknown';
      modelDurations.set(model, (modelDurations.get(model) ?? 0) + (span.endTimeMs - span.startTimeMs));
      const ms = measurableDurationMs(span, toolWindows);
      if (ms === null) continue;
      const m = measured.get(model) ?? { outputTokens: 0, ms: 0 };
      m.outputTokens += span.outputTokens;
      m.ms += ms;
      measured.set(model, m);
    }

    const byModel: ModelDetailBreakdown[] = period.byModel.map(mc => {
      const totalDurMs = modelDurations.get(mc.model) ?? 0;
      const m = measured.get(mc.model);
      const rateTokensPerSec = m && m.ms > 0 ? Math.round((m.outputTokens * 1000) / m.ms) : null;
      const cacheHitPct = mc.inputTokens > 0 ? Math.round(100 * mc.cachedTokens / mc.inputTokens) : 0;
      return {
        ...mc,
        avgDurationMs: mc.calls > 0 ? Math.round(totalDurMs / mc.calls) : 0,
        rateTokensPerSec,
        cacheHitPct,
      };
    });

    return {
      sessionId,
      turns,
      byModel,
      byTool: toolUsageFromCalls([...toolCallsByTrace.values()]),
      totalCost: period.totalCost,
      totalLlmCalls: period.modelTurns,
      ...(period.reported ? { reported: period.reported } : {}),
    };
  }
}

// --- Helpers ---

function matchesSession(span: Span, sessionId: string): boolean {
  return span.chatSessionId === sessionId || span.conversationId === sessionId;
}

function getCanonicalSessionId(span: Span, _conversationToChat: Map<string, string>, traceToSession: Map<string, string>): string {
  // Subagent spans have chatSessionId set to a tool-call ID (e.g. "toolu_bdrk_...").
  // Use trace_id to resolve back to the real parent session, since all spans in a
  // turn share the same trace_id.
  if (span.chatSessionId && isToolCallSessionId(span.chatSessionId)) {
    const parentSession = traceToSession.get(span.traceId);
    if (parentSession) return parentSession;
    // Fallback: if no parent found via trace, use conversationId or chatSessionId
    return span.conversationId ?? span.chatSessionId;
  }
  if (span.chatSessionId) return span.chatSessionId;
  if (span.conversationId) return _conversationToChat.get(span.conversationId) ?? span.conversationId;
  return 'unknown';
}

function getWorkspaceSessionId(span: Span, traceToSession: Map<string, string>): string | null {
  if (span.chatSessionId && isToolCallSessionId(span.chatSessionId)) {
    return traceToSession.get(span.traceId) ?? span.conversationId ?? span.chatSessionId;
  }
  return span.chatSessionId ?? span.conversationId;
}

function buildTraceToSessionMap(spans: Span[]): Map<string, string> {
  const traceToSession = new Map<string, string>();
  for (const span of spans) {
    if (span.chatSessionId && !isToolCallSessionId(span.chatSessionId) && !traceToSession.has(span.traceId)) {
      traceToSession.set(span.traceId, span.chatSessionId);
    }
  }
  return traceToSession;
}

/** Returns true if the session ID looks like a tool-call ID (subagent invocation). */
function isToolCallSessionId(id: string): boolean {
  return isSubagentSessionId(id);
}

/**
 * Compute the live context weight for a session: the total prompt size (input
 * tokens, which already include any cached tokens per gen_ai usage semantics)
 * of the most recent turn. All spans in a turn share a traceId; we take the
 * largest prompt among the latest turn's spans, which corresponds to the main
 * model call carrying the full conversation context.
 */
function computeContextWeight(sessionSpans: Span[]): number {
  if (sessionSpans.length === 0) return 0;

  let latestTraceId = sessionSpans[0].traceId;
  let latestTimeMs = sessionSpans[0].startTimeMs;
  for (const s of sessionSpans) {
    if (s.startTimeMs > latestTimeMs) {
      latestTimeMs = s.startTimeMs;
      latestTraceId = s.traceId;
    }
  }

  let weight = 0;
  for (const s of sessionSpans) {
    if (s.traceId === latestTraceId) {
      const prompt = s.inputTokens;
      if (prompt > weight) weight = prompt;
    }
  }
  return weight;
}

function buildConversationToChatMap(spans: Span[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const span of spans) {
    if (span.conversationId && span.chatSessionId && !map.has(span.conversationId)) {
      map.set(span.conversationId, span.chatSessionId);
    }
  }
  return map;
}

function startOfDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfWeek(date: Date): Date {
  const d = startOfDay(date);
  const day = d.getDay();
  // Week starts on Monday
  const diff = day === 0 ? 6 : day - 1;
  d.setDate(d.getDate() - diff);
  return d;
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
