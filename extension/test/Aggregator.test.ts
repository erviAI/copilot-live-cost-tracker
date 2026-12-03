import { describe, it, expect } from 'vitest';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';
import type { Span } from '../src/domain/models.js';
import { TEST_PRICING } from './mocks/pricing.js';

function makeSpan(overrides: Partial<Span> = {}): Span {
  return {
    spanId: 'span-1',
    traceId: 'trace-1',
    parentSpanId: null,
    operationName: 'chat',
    agentName: null,
    requestModel: null,
    responseModel: 'claude-opus-4-5',
    inputTokens: 10_000,
    outputTokens: 1_000,
    cachedTokens: 5_000,
    cacheWriteTokens: 2_000,
    reasoningTokens: 0,
    startTimeMs: Date.now() - 60_000, // 1 minute ago
    endTimeMs: Date.now() - 55_000,
    ttftMs: 200,
    chatSessionId: 'session-1',
    conversationId: 'session-1',
    turnIndex: 0,
    statusCode: 1,
    statusMessage: null,
    toolName: null,
    maxPromptTokens: null,
    ...overrides,
  };
}

describe('Aggregator', () => {
  const engine = new PricingEngine(TEST_PRICING);
  const calculator = new CostCalculator(engine);
  const aggregator = new Aggregator(calculator);

  describe('aggregatePeriod', () => {
    it('aggregates a single span correctly', () => {
      const span = makeSpan();
      const result = aggregator.aggregatePeriod([span]);

      expect(result.modelTurns).toBe(1);
      expect(result.inputTokens).toBe(10_000);
      expect(result.outputTokens).toBe(1_000);
      expect(result.cachedTokens).toBe(5_000);
      expect(result.totalCost).toBeGreaterThan(0);
      expect(result.byModel).toHaveLength(1);
      expect(result.byModel[0].model).toBe('claude-opus-4-5');
    });

    it('groups multiple models separately', () => {
      const spans = [
        makeSpan({ spanId: 's1', responseModel: 'claude-opus-4-5' }),
        makeSpan({ spanId: 's2', responseModel: 'gpt-4.1' }),
        makeSpan({ spanId: 's3', responseModel: 'claude-opus-4-5' }),
      ];

      const result = aggregator.aggregatePeriod(spans);

      expect(result.modelTurns).toBe(3);
      expect(result.byModel).toHaveLength(2);
      // Should be sorted by cost descending
      const modelNames = result.byModel.map(m => m.model);
      expect(modelNames).toContain('claude-opus-4-5');
      expect(modelNames).toContain('gpt-4.1');

      // Claude model should have 2 calls
      const claude = result.byModel.find(m => m.model === 'claude-opus-4-5')!;
      expect(claude.calls).toBe(2);
    });

    it('returns zero cost for empty spans', () => {
      const result = aggregator.aggregatePeriod([]);
      expect(result.modelTurns).toBe(0);
      expect(result.totalCost).toBe(0);
      expect(result.byModel).toHaveLength(0);
    });

    it('prices each request against the long-context threshold individually', () => {
      const spans = [
        makeSpan({
          spanId: 'a', responseModel: 'test-tiered', maxPromptTokens: 922_000,
          inputTokens: 300_000, cachedTokens: 100_000, outputTokens: 1_000, cacheWriteTokens: 0,
        }),
        makeSpan({
          spanId: 'b', responseModel: 'test-tiered', maxPromptTokens: 922_000,
          inputTokens: 100_000, cachedTokens: 50_000, outputTokens: 1_000, cacheWriteTokens: 0,
        }),
      ];

      const result = aggregator.aggregatePeriod(spans);

      // Folded into a single row for the model.
      expect(result.byModel).toHaveLength(1);
      const model = result.byModel[0];
      expect(model.model).toBe('test-tiered');
      expect(model.calls).toBe(2);
      expect(model.inputTokens).toBe(400_000);

      // $0.855 (long context) + $0.12 (default) = $0.975
      expect(model.totalCost).toBeCloseTo(0.975, 4);
      expect(result.totalCost).toBeCloseTo(0.975, 4);
    });

    it('counts the uncached prompt as cache write when the provider reports none', () => {
      const span = makeSpan({
        responseModel: 'test-tiered',
        inputTokens: 243_200, cachedTokens: 21_400, outputTokens: 577, cacheWriteTokens: null,
      });

      const model = aggregator.aggregatePeriod([span]).byModel[0];

      expect(model.cacheWriteTokens).toBe(221_800);
      expect(model.freshInputCost).toBe(0);
      // 221.8k × $2.50/1M + 21.4k × $0.20/1M + 577 × $10/1M
      expect(model.totalCost).toBeCloseTo(0.56455, 5);
    });

    it('leaves cache write at zero for models that do not bill it', () => {
      const span = makeSpan({ responseModel: 'test-readonly', cacheWriteTokens: null });

      expect(aggregator.aggregatePeriod([span]).byModel[0].cacheWriteTokens).toBe(0);
    });
  });

  describe('buildDashboard', () => {
    it('produces a complete dashboard from spans', () => {
      const now = Date.now();
      const spans = [
        makeSpan({ spanId: 's1', startTimeMs: now - 1000, endTimeMs: now - 500 }),
        makeSpan({ spanId: 's2', startTimeMs: now - 2000, endTimeMs: now - 1500 }),
      ];

      const titles = new Map([['session-1', 'Test Session']]);
      const dashboard = aggregator.buildDashboard(spans, titles, 'session-1');

      expect(dashboard.today.modelTurns).toBe(2);
      expect(dashboard.thisWeek.modelTurns).toBe(2);
      expect(dashboard.currentSession.modelTurns).toBe(2);
      expect(dashboard.currentSession.sessionId).toBe('session-1');
      expect(dashboard.last7Days).toHaveLength(7);
      expect(dashboard.recentSessions).toHaveLength(1);
      expect(dashboard.recentSessions[0].title).toBe('Test Session');
      expect(dashboard.updatedAt).toBeDefined();
    });

    it('filters today vs week correctly', () => {
      const now = Date.now();
      // Use a span from 8 days ago (guaranteed to be outside this week)
      const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;

      const spans = [
        makeSpan({ spanId: 's1', startTimeMs: now - 1000, endTimeMs: now - 500 }),
        makeSpan({ spanId: 's2', startTimeMs: eightDaysAgo, endTimeMs: eightDaysAgo + 500 }),
      ];

      const dashboard = aggregator.buildDashboard(spans, new Map(), null);

      // Today should have 1, this week should also have 1 (8 days ago is outside the week)
      expect(dashboard.today.modelTurns).toBe(1);
      expect(dashboard.thisWeek.modelTurns).toBe(1);
    });

    it('handles null currentSessionId', () => {
      const spans = [makeSpan()];
      const dashboard = aggregator.buildDashboard(spans, new Map(), null);

      expect(dashboard.currentSession.modelTurns).toBe(0);
      expect(dashboard.currentSession.sessionId).toBeNull();
    });

    it('computes context weight from the latest turn of the active session', () => {
      const now = Date.now();
      const spans = [
        // Older turn (trace-old): smaller prompt
        makeSpan({ spanId: 's1', traceId: 'trace-old', startTimeMs: now - 5000, inputTokens: 8_000, cachedTokens: 2_000 }),
        // Latest turn (trace-new): main call + a tool call sharing the trace
        makeSpan({ spanId: 's2', traceId: 'trace-new', startTimeMs: now - 1000, inputTokens: 30_000, cachedTokens: 20_000 }),
        makeSpan({ spanId: 's3', traceId: 'trace-new', startTimeMs: now - 900, inputTokens: 1_000, cachedTokens: 0 }),
      ];

      const dashboard = aggregator.buildDashboard(spans, new Map(), 'session-1');

      // Latest turn's largest prompt = inputTokens alone (already includes the 20k cached) = 30k
      expect(dashboard.currentSession.contextWeightTokens).toBe(30_000);
    });

    it('reports zero context weight when there is no active session', () => {
      const spans = [makeSpan()];
      const dashboard = aggregator.buildDashboard(spans, new Map(), null);
      expect(dashboard.currentSession.contextWeightTokens).toBe(0);
    });

    it('builds 7-day chart with correct structure', () => {
      const spans = [makeSpan()];
      const dashboard = aggregator.buildDashboard(spans, new Map(), null);

      expect(dashboard.last7Days).toHaveLength(7);
      for (const bucket of dashboard.last7Days) {
        expect(bucket.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(bucket.dayLabel).toMatch(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/);
        expect(typeof bucket.totalCost).toBe('number');
        expect(typeof bucket.modelTurns).toBe('number');
      }
    });

    it('merges subagent spans into parent session', () => {
      const now = Date.now();
      const parentSessionId = 'b786a4c9-6af6-454f-94e4-5432f62d021e';
      const toolCallId = 'toolu_bdrk_01P1yrDZPcbHw8mFrDwube52';
      const sharedTraceId = '7276de1aba9403486de97d4a52d9e50b';

      // Parent session spans (chatSessionId = real session, same traceId)
      const parentSpan = makeSpan({
        spanId: 'parent-1',
        traceId: sharedTraceId,
        parentSpanId: 'root-invoke-agent',
        chatSessionId: parentSessionId,
        conversationId: parentSessionId,
        responseModel: 'claude-opus-4-6',
        startTimeMs: now - 5000,
        endTimeMs: now - 4000,
      });

      // Subagent spans (chatSessionId = tool call ID, same traceId as parent)
      const subagentSpan1 = makeSpan({
        spanId: 'sub-1',
        traceId: sharedTraceId,
        parentSpanId: 'invoke-agent-span-id',
        chatSessionId: toolCallId,
        conversationId: 'per-subagent-conv-id',
        responseModel: 'claude-haiku-4-5-20251001',
        agentName: 'tool/runSubagent-Explore',
        startTimeMs: now - 3000,
        endTimeMs: now - 2000,
      });

      const subagentSpan2 = makeSpan({
        spanId: 'sub-2',
        traceId: sharedTraceId,
        parentSpanId: 'invoke-agent-span-id',
        chatSessionId: toolCallId,
        conversationId: 'per-subagent-conv-id',
        responseModel: 'claude-haiku-4-5-20251001',
        agentName: 'tool/runSubagent-Explore',
        startTimeMs: now - 2000,
        endTimeMs: now - 1000,
      });

      const spans = [parentSpan, subagentSpan1, subagentSpan2];
      const titles = new Map([[parentSessionId, 'My Session']]);
      const dashboard = aggregator.buildDashboard(spans, titles, parentSessionId);

      // Should produce ONE session, not two
      expect(dashboard.recentSessions).toHaveLength(1);
      expect(dashboard.recentSessions[0].sessionId).toBe(parentSessionId);
      expect(dashboard.recentSessions[0].title).toBe('My Session');
      // All 3 spans should be in that single session
      expect(dashboard.recentSessions[0].modelTurns).toBe(3);
    });

    it('does not create separate session for subagent tool-call IDs (toolu_ prefix)', () => {
      const now = Date.now();
      const parentSessionId = 'real-session-uuid';
      const toolCallId = 'toolu_bdrk_abc123';
      const sharedTraceId = 'shared-trace-id';

      const spans = [
        // Parent span with real session ID (provides trace_id → session mapping)
        makeSpan({
          spanId: 'parent-1',
          traceId: sharedTraceId,
          parentSpanId: null,
          chatSessionId: parentSessionId,
          conversationId: parentSessionId,
          startTimeMs: now - 2000,
          endTimeMs: now - 1500,
        }),
        // Subagent span sharing same trace_id
        makeSpan({
          spanId: 'sub-only',
          traceId: sharedTraceId,
          parentSpanId: 'some-parent',
          chatSessionId: toolCallId,
          conversationId: 'subagent-conv-id',
          startTimeMs: now - 1000,
          endTimeMs: now - 500,
        }),
      ];

      const dashboard = aggregator.buildDashboard(spans, new Map(), null);

      // Should group under real session, not tool call ID
      expect(dashboard.recentSessions).toHaveLength(1);
      expect(dashboard.recentSessions[0].sessionId).toBe(parentSessionId);
    });

    it('does not create separate session for subagent tool-call IDs (call_ prefix)', () => {
      const now = Date.now();
      const parentSessionId = '3b4fbfad-fc77-42e2-8be7-2de7f7590d75';
      const toolCallId = 'call_BDL2EEZHtuCw1Q6cZJA2mXaF';
      const sharedTraceId = 'shared-trace-id-2';

      const spans = [
        makeSpan({
          spanId: 'parent-1',
          traceId: sharedTraceId,
          parentSpanId: null,
          chatSessionId: parentSessionId,
          conversationId: parentSessionId,
          startTimeMs: now - 3000,
          endTimeMs: now - 2500,
        }),
        makeSpan({
          spanId: 'sub-1',
          traceId: sharedTraceId,
          parentSpanId: 'some-parent',
          chatSessionId: toolCallId,
          conversationId: 'subagent-conv',
          agentName: 'tool/runSubagent-Explore',
          startTimeMs: now - 2000,
          endTimeMs: now - 1500,
        }),
        makeSpan({
          spanId: 'sub-2',
          traceId: sharedTraceId,
          parentSpanId: 'some-parent',
          chatSessionId: toolCallId,
          conversationId: 'subagent-conv',
          agentName: 'tool/runSubagent-Explore',
          startTimeMs: now - 1000,
          endTimeMs: now - 500,
        }),
      ];

      const dashboard = aggregator.buildDashboard(spans, new Map(), null);

      expect(dashboard.recentSessions).toHaveLength(1);
      expect(dashboard.recentSessions[0].sessionId).toBe(parentSessionId);
      expect(dashboard.recentSessions[0].modelTurns).toBe(3);
    });

    it('populates byWorkspace in today and thisWeek when sessionWorkspaces provided', () => {
      const now = Date.now();
      const spans = [
        makeSpan({ spanId: 's1', chatSessionId: 'sess-a', conversationId: 'sess-a', startTimeMs: now - 1000, endTimeMs: now - 500 }),
        makeSpan({ spanId: 's2', chatSessionId: 'sess-a', conversationId: 'sess-a', startTimeMs: now - 2000, endTimeMs: now - 1500 }),
        makeSpan({ spanId: 's3', chatSessionId: 'sess-b', conversationId: 'sess-b', startTimeMs: now - 3000, endTimeMs: now - 2500 }),
      ];

      const workspaces = new Map<string, string | null>([
        ['sess-a', 'my-project'],
        ['sess-b', 'other-project'],
      ]);

      const dashboard = aggregator.buildDashboard(spans, new Map(), null, workspaces);

      expect(dashboard.today.byWorkspace).toHaveLength(2);
      const myProject = dashboard.today.byWorkspace.find(w => w.workspace === 'my-project')!;
      const otherProject = dashboard.today.byWorkspace.find(w => w.workspace === 'other-project')!;
      expect(myProject.modelTurns).toBe(2);
      expect(myProject.sessionCount).toBe(1);
      expect(myProject.totalCost).toBeGreaterThan(0);
      expect(otherProject.modelTurns).toBe(1);
      expect(otherProject.sessionCount).toBe(1);
    });

    it('groups spans with unknown workspace under "Unknown"', () => {
      const now = Date.now();
      const spans = [
        makeSpan({ spanId: 's1', chatSessionId: 'sess-known', startTimeMs: now - 1000, endTimeMs: now - 500 }),
        makeSpan({ spanId: 's2', chatSessionId: 'sess-unknown', startTimeMs: now - 2000, endTimeMs: now - 1500 }),
      ];

      const workspaces = new Map<string, string | null>([
        ['sess-known', 'my-project'],
        // sess-unknown not in map
      ]);

      const dashboard = aggregator.buildDashboard(spans, new Map(), null, workspaces);

      const unknown = dashboard.today.byWorkspace.find(w => w.workspace === 'Unknown');
      expect(unknown).toBeDefined();
      expect(unknown!.modelTurns).toBe(1);
    });

    it('attributes subagent spans to the parent session workspace', () => {
      const now = Date.now();
      const parentSessionId = 'parent-session';
      const toolCallId = 'toolu_bdrk_workspace_child';
      const sharedTraceId = 'workspace-trace';
      const spans = [
        makeSpan({
          spanId: 'parent',
          traceId: sharedTraceId,
          chatSessionId: parentSessionId,
          conversationId: parentSessionId,
          startTimeMs: now - 2000,
          endTimeMs: now - 1500,
        }),
        makeSpan({
          spanId: 'subagent',
          traceId: sharedTraceId,
          chatSessionId: toolCallId,
          conversationId: 'subagent-conversation',
          agentName: 'tool/runSubagent-Explore',
          startTimeMs: now - 1000,
          endTimeMs: now - 500,
        }),
      ];
      const workspaces = new Map<string, string | null>([[parentSessionId, 'parent-workspace']]);

      const dashboard = aggregator.buildDashboard(spans, new Map(), parentSessionId, workspaces);

      expect(dashboard.today.byWorkspace).toHaveLength(1);
      expect(dashboard.today.byWorkspace[0].workspace).toBe('parent-workspace');
      expect(dashboard.today.byWorkspace[0].modelTurns).toBe(2);
      expect(dashboard.today.byWorkspace[0].sessionCount).toBe(1);
      expect(dashboard.today.byWorkspace.find(w => w.workspace === 'Unknown')).toBeUndefined();
    });

    it('returns empty byWorkspace when no sessionWorkspaces provided', () => {
      const now = Date.now();
      const spans = [makeSpan({ startTimeMs: now - 1000, endTimeMs: now - 500 })];
      const dashboard = aggregator.buildDashboard(spans, new Map(), null);

      expect(dashboard.today.byWorkspace).toEqual([]);
      expect(dashboard.thisWeek.byWorkspace).toEqual([]);
    });

    it('includes sub-agent spans in currentSession via traceId resolution', () => {
      const now = Date.now();
      const parentSessionId = 'f58cf158-1234-5678-9abc-def012345678';
      const toolCallId = 'toolu_bdrk_01ABC123XYZ';
      const sharedTraceId = 'trace-turn-1';

      const spans = [
        // Parent span with real session UUID
        makeSpan({
          spanId: 'parent-1',
          traceId: sharedTraceId,
          chatSessionId: parentSessionId,
          conversationId: parentSessionId,
          responseModel: 'claude-opus-4-6',
          startTimeMs: now - 5000,
          endTimeMs: now - 4000,
        }),
        // Sub-agent spans with tool-call chatSessionId but same traceId
        makeSpan({
          spanId: 'sub-1',
          traceId: sharedTraceId,
          chatSessionId: toolCallId,
          conversationId: 'sub-conv',
          responseModel: 'claude-haiku-4-5',
          agentName: 'tool/runSubagent-Explore',
          startTimeMs: now - 3000,
          endTimeMs: now - 2500,
        }),
        makeSpan({
          spanId: 'sub-2',
          traceId: sharedTraceId,
          chatSessionId: toolCallId,
          conversationId: 'sub-conv',
          responseModel: 'claude-haiku-4-5',
          agentName: 'tool/runSubagent-Explore',
          startTimeMs: now - 2000,
          endTimeMs: now - 1500,
        }),
      ];

      const titles = new Map([[parentSessionId, 'Get span id on hover']]);
      const dashboard = aggregator.buildDashboard(spans, titles, parentSessionId);

      // All 3 spans (1 parent + 2 sub-agent) should be in currentSession
      expect(dashboard.currentSession.modelTurns).toBe(3);
      expect(dashboard.currentSession.spanCount).toBe(3);
      expect(dashboard.currentSession.sessionId).toBe(parentSessionId);
      expect(dashboard.currentSession.byModel).toHaveLength(2);
    });
  });

  describe('aggregateSessionDetail tool-call binding', () => {
    it('binds each tool call to the most recent preceding model call in the same agent', () => {
      const t0 = 1_000_000;
      const chatA = makeSpan({ spanId: 'chat-A', traceId: 'tr', parentSpanId: 'agent-1', startTimeMs: t0, endTimeMs: t0 + 100 });
      const chatB = makeSpan({ spanId: 'chat-B', traceId: 'tr', parentSpanId: 'agent-1', startTimeMs: t0 + 1000, endTimeMs: t0 + 1100 });
      const tool1 = makeSpan({ spanId: 'tool-1', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'read_file', startTimeMs: t0 + 200, endTimeMs: t0 + 250 });
      const tool2 = makeSpan({ spanId: 'tool-2', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'grep_search', startTimeMs: t0 + 1200, endTimeMs: t0 + 1250 });

      const detail = aggregator.aggregateSessionDetail('tr', [chatA, chatB], undefined, [tool1, tool2]);

      expect(detail.turns).toHaveLength(1);
      const turn = detail.turns[0];
      const a = turn.spans.find(s => s.spanId === 'chat-A')!;
      const b = turn.spans.find(s => s.spanId === 'chat-B')!;
      expect(a.toolCalls?.map(t => t.toolName)).toEqual(['read_file']);
      expect(b.toolCalls?.map(t => t.toolName)).toEqual(['grep_search']);
      expect(turn.toolCalls).toBeUndefined();
    });

    it('isolates parallel agents so a tool never binds across agents', () => {
      const t0 = 2_000_000;
      // Two agents whose calls interleave in wall-clock time.
      const chatX = makeSpan({ spanId: 'chat-X', traceId: 'tr', parentSpanId: 'agent-X', startTimeMs: t0, endTimeMs: t0 + 50 });
      const chatY = makeSpan({ spanId: 'chat-Y', traceId: 'tr', parentSpanId: 'agent-Y', startTimeMs: t0 + 100, endTimeMs: t0 + 150 });
      // Tool for agent X starts AFTER agent Y's chat, but must still bind to chat-X.
      const toolX = makeSpan({ spanId: 'tool-X', traceId: 'tr', parentSpanId: 'agent-X', operationName: 'execute_tool', toolName: 'read_file', startTimeMs: t0 + 200, endTimeMs: t0 + 220 });

      const detail = aggregator.aggregateSessionDetail('tr', [chatX, chatY], undefined, [toolX]);
      const x = detail.turns[0].spans.find(s => s.spanId === 'chat-X')!;
      const y = detail.turns[0].spans.find(s => s.spanId === 'chat-Y')!;
      expect(x.toolCalls?.map(t => t.toolName)).toEqual(['read_file']);
      expect(y.toolCalls).toBeUndefined();
    });

    it('keeps tool calls with no preceding model call as unbound at the turn level', () => {
      const t0 = 3_000_000;
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', parentSpanId: 'agent-1', startTimeMs: t0 + 1000, endTimeMs: t0 + 1100 });
      // Tool starts before the chat span → cannot be attributed to it.
      const orphan = makeSpan({ spanId: 'tool-orphan', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'manage_todo_list', startTimeMs: t0, endTimeMs: t0 + 10 });

      const detail = aggregator.aggregateSessionDetail('tr', [chat], undefined, [orphan]);
      const turn = detail.turns[0];
      expect(turn.spans[0].toolCalls).toBeUndefined();
      expect(turn.toolCalls?.map(t => t.toolName)).toEqual(['manage_todo_list']);
    });

    it('attaches tool args/result/statusMessage and per-turn prompt/response text', () => {
      const t0 = 4_000_000;
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', parentSpanId: 'agent-1', turnIndex: 0, startTimeMs: t0, endTimeMs: t0 + 100 });
      const tool = makeSpan({
        spanId: 'tool-1', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool',
        toolName: 'read_file', startTimeMs: t0 + 200, endTimeMs: t0 + 250,
        statusCode: 2, statusMessage: 'file not found',
        toolArgs: '{"filePath":"a.ts","startLine":1,"endLine":40}', toolResult: 'contents…',
      });
      const turnTexts = new Map([[0, { userMessage: 'Full prompt text', assistantResponse: 'Full response text' }]]);

      const detail = aggregator.aggregateSessionDetail('tr', [chat], undefined, [tool], turnTexts);
      const turn = detail.turns[0];
      expect(turn.promptText).toBe('Full prompt text');
      expect(turn.responseText).toBe('Full response text');
      const tc = turn.spans[0].toolCalls?.[0];
      expect(tc?.args).toBe('{"filePath":"a.ts","startLine":1,"endLine":40}');
      expect(tc?.result).toBe('contents…');
      expect(tc?.status).toBe('error');
      expect(tc?.statusMessage).toBe('file not found');
    });
  });

  describe('aggregateSessionDetail turn origin', () => {
    const notification =
      '[Terminal 975cde77-c5dd-4ffc-a317-4eec8a3520e8 notification: command completed with exit code 1. ' +
      'Use send_to_terminal to send another command or kill_terminal to stop it.]\nTerminal output:\nPS C:\\repo> npm test';

    it('marks turns typed by the user as user origin', () => {
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', turnIndex: 0, startTimeMs: 6_000_000, endTimeMs: 6_000_100 });
      const turnTexts = new Map([[0, { userMessage: 'Fix the failing test', assistantResponse: 'Done' }]]);

      const turn = aggregator.aggregateSessionDetail('s1', [chat], undefined, undefined, turnTexts).turns[0];
      expect(turn.origin).toBe('user');
      expect(turn.displayLabel).toBeNull();
    });

    it('marks terminal notification turns as auto-terminal with a readable label', () => {
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', turnIndex: 0, startTimeMs: 6_100_000, endTimeMs: 6_100_100 });
      const turnTexts = new Map([[0, { userMessage: notification, assistantResponse: 'Retrying' }]]);

      const turn = aggregator.aggregateSessionDetail('s1', [chat], undefined, undefined, turnTexts).turns[0];
      expect(turn.origin).toBe('auto-terminal');
      expect(turn.displayLabel).toBe('Terminal follow-up · command completed (exit 1)');
    });

    it('falls back to the trace label when no session-store text is available', () => {
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', turnIndex: 0, startTimeMs: 6_200_000, endTimeMs: 6_200_100 });
      const labels = new Map([['tr', notification.slice(0, 50) + '…']]);

      const turn = aggregator.aggregateSessionDetail('s1', [chat], labels).turns[0];
      expect(turn.origin).toBe('auto-terminal');
    });

    it('marks subagent child turns as subagent origin', () => {
      const t0 = 6_300_000;
      const parent = makeSpan({ spanId: 'chat-1', traceId: 'tr', turnIndex: 0, chatSessionId: 's1', startTimeMs: t0, endTimeMs: t0 + 100 });
      const sub = makeSpan({ spanId: 'chat-2', traceId: 'tr', turnIndex: 0, chatSessionId: 'toolu_abc', startTimeMs: t0 + 200, endTimeMs: t0 + 300 });

      const turn = aggregator.aggregateSessionDetail('s1', [parent, sub]).turns[0];
      expect(turn.children?.[0].origin).toBe('subagent');
    });
  });

  describe('reported cost', () => {
    it('sums Copilot-reported credits to USD', () => {
      const result = aggregator.aggregatePeriod([
        makeSpan({ spanId: 's1', reportedNanoAiu: 2_000_000_000 }),
        makeSpan({ spanId: 's2', reportedNanoAiu: 500_000_000 }),
      ]);
      expect(result.reported?.cost).toBeCloseTo(0.025);
      expect(result.reported?.partial).toBe(false);
    });

    it('marks the total partial when a priced call reported no credits', () => {
      const result = aggregator.aggregatePeriod([
        makeSpan({ spanId: 's1', reportedNanoAiu: 1_000_000_000 }),
        makeSpan({ spanId: 's2' }),
      ]);
      expect(result.reported?.partial).toBe(true);
    });

    it('does not mark it partial for unpriced calls without credits', () => {
      const result = aggregator.aggregatePeriod([
        makeSpan({ spanId: 's1', reportedNanoAiu: 1_000_000_000 }),
        makeSpan({ spanId: 's2', responseModel: 'unknown-model-xyz' }),
      ]);
      expect(result.reported?.partial).toBe(false);
    });

    it('omits reported when no call carries credits', () => {
      expect(aggregator.aggregatePeriod([makeSpan()]).reported).toBeUndefined();
    });
  });

  describe('aggregateSessionDetail tokens per second', () => {
    const t0 = 7_000_000;
    const chat = (id: string, model: string, start: number, ms: number, out: number) =>
      makeSpan({ spanId: id, traceId: 'tr', parentSpanId: 'agent-1', responseModel: model, startTimeMs: start, endTimeMs: start + ms, outputTokens: out });

    it('reports output tokens over call duration per call and per model', () => {
      const detail = aggregator.aggregateSessionDetail('tr', [
        chat('c1', 'claude-opus-4-5', t0, 2000, 200),
        chat('c2', 'claude-opus-4-5', t0 + 3000, 1000, 400),
      ], undefined, []);
      expect(detail.turns[0].spans.map(s => s.tokensPerSec)).toEqual([100, 400]);
      expect(detail.byModel[0].rateTokensPerSec).toBe(200);
    });

    it('excludes calls during which a tool ran', () => {
      const tool = makeSpan({ spanId: 't1', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'run_in_terminal', startTimeMs: t0 + 500, endTimeMs: t0 + 60_000 });
      const detail = aggregator.aggregateSessionDetail('tr', [
        chat('c1', 'claude-opus-4-5', t0, 2000, 200),
        chat('c2', 'claude-opus-4-5', t0 + 70_000, 1000, 400),
        chat('c3', 'gpt-4.1', t0 + 1000, 1000, 100),
      ], undefined, [tool]);
      const rates = new Map(detail.turns[0].spans.map(s => [s.spanId, s.tokensPerSec]));
      expect(rates.get('c1')).toBeNull();
      expect(rates.get('c2')).toBe(400);
      expect(rates.get('c3')).toBeNull();
      const byModel = new Map(detail.byModel.map(m => [m.model, m.rateTokensPerSec]));
      expect(byModel.get('claude-opus-4-5')).toBe(400);
      expect(byModel.get('gpt-4.1')).toBeNull();
    });

    it('reports nothing when tool data is unavailable', () => {
      const detail = aggregator.aggregateSessionDetail('tr', [chat('c1', 'claude-opus-4-5', t0, 2000, 200)]);
      expect(detail.turns[0].spans[0].tokensPerSec).toBeNull();
      expect(detail.byModel[0].rateTokensPerSec).toBeNull();
    });
  });

  describe('tool usage distribution', () => {
    it('summarises tool calls per turn and per session, counting bound and unbound calls', () => {
      const t0 = 5_000_000;
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', parentSpanId: 'agent-1', startTimeMs: t0 + 1000, endTimeMs: t0 + 1100 });
      const bound = makeSpan({ spanId: 'tool-1', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'read_file', startTimeMs: t0 + 1200, endTimeMs: t0 + 1250 });
      const boundAgain = makeSpan({ spanId: 'tool-2', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'read_file', startTimeMs: t0 + 1300, endTimeMs: t0 + 1310, statusCode: 2 });
      // Starts before the model call → stays unbound, but must still be counted.
      const unbound = makeSpan({ spanId: 'tool-3', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'grep_search', startTimeMs: t0, endTimeMs: t0 + 20 });

      const detail = aggregator.aggregateSessionDetail('tr', [chat], undefined, [bound, boundAgain, unbound]);
      const turn = detail.turns[0];

      expect(turn.toolCallCount).toBe(3);
      expect(turn.byTool?.map(t => ({ toolName: t.toolName, calls: t.calls, errors: t.errors, totalDurationMs: t.totalDurationMs }))).toEqual([
        { toolName: 'read_file', calls: 2, errors: 1, totalDurationMs: 60 },
        { toolName: 'grep_search', calls: 1, errors: 0, totalDurationMs: 20 },
      ]);
      expect(detail.byTool).toEqual(turn.byTool);
    });

    it('splits a model call cost across the tools it requested and gives unbound tools none', () => {
      const t0 = 6_000_000;
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr', parentSpanId: 'agent-1', startTimeMs: t0, endTimeMs: t0 + 100 });
      const tool1 = makeSpan({ spanId: 'tool-1', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'read_file', startTimeMs: t0 + 200, endTimeMs: t0 + 210 });
      const tool2 = makeSpan({ spanId: 'tool-2', traceId: 'tr', parentSpanId: 'agent-1', operationName: 'execute_tool', toolName: 'grep_search', startTimeMs: t0 + 300, endTimeMs: t0 + 310 });
      const orphan = makeSpan({ spanId: 'tool-3', traceId: 'tr', parentSpanId: 'agent-9', operationName: 'execute_tool', toolName: 'edit', startTimeMs: t0 + 400, endTimeMs: t0 + 410 });

      const detail = aggregator.aggregateSessionDetail('tr', [chat], undefined, [tool1, tool2, orphan]);
      const turn = detail.turns[0];
      const callCost = turn.spans[0].totalCost;

      expect(callCost).toBeGreaterThan(0);
      const byName = new Map(turn.byTool!.map(t => [t.toolName, t.totalCost]));
      expect(byName.get('read_file')).toBeCloseTo(callCost / 2);
      expect(byName.get('grep_search')).toBeCloseTo(callCost / 2);
      expect(byName.get('edit')).toBe(0);
      // The whole model call cost is distributed, never duplicated.
      expect(turn.byTool!.reduce((n, t) => n + t.totalCost, 0)).toBeCloseTo(callCost);
    });

    it('omits tool data when no tool spans are provided', () => {
      const chat = makeSpan({ spanId: 'chat-1', traceId: 'tr' });
      const detail = aggregator.aggregateSessionDetail('tr', [chat]);

      expect(detail.turns[0].toolCallCount).toBe(0);
      expect(detail.turns[0].byTool).toBeUndefined();
      expect(detail.byTool).toEqual([]);
    });

    it('attributes subagent tool calls to the parent session in buildDashboard', () => {
      const now = Date.now();
      const span = makeSpan({ spanId: 'chat-1', traceId: 'tr', parentSpanId: 'agent-1', chatSessionId: 'session-1', startTimeMs: now - 1000, endTimeMs: now - 900 });
      const toolSpans = [
        { spanId: 'tool-1', traceId: 'tr', parentSpanId: 'agent-1', toolName: 'read_file', chatSessionId: 'session-1', conversationId: 'session-1', statusCode: 1, startTimeMs: now - 800, endTimeMs: now - 780 },
        // Subagent tool call: session id is a tool-call id, resolved via trace id.
        { spanId: 'tool-2', traceId: 'tr', parentSpanId: 'agent-1', toolName: 'grep_search', chatSessionId: 'toolu_abc', conversationId: 'toolu_abc', statusCode: 2, startTimeMs: now - 700, endTimeMs: now - 695 },
      ];

      const dashboard = aggregator.buildDashboard([span], new Map(), 'session-1', undefined, toolSpans);

      expect(dashboard.today.byTool?.map(t => t.toolName)).toEqual(['grep_search', 'read_file']);
      expect(dashboard.today.byTool?.find(t => t.toolName === 'grep_search')?.errors).toBe(1);
      expect(dashboard.currentSession.byTool).toEqual(dashboard.today.byTool);
      expect(dashboard.recentSessions[0].byTool).toEqual(dashboard.today.byTool);
      // Both tools were requested by the single model call, so they split its cost.
      const total = dashboard.today.byTool!.reduce((n, t) => n + t.totalCost, 0);
      expect(total).toBeCloseTo(dashboard.today.totalCost);
    });

    it('leaves byTool undefined when no tool spans are supplied', () => {
      const dashboard = aggregator.buildDashboard([makeSpan()], new Map(), 'session-1');

      expect(dashboard.today.byTool).toBeUndefined();
      expect(dashboard.recentSessions[0].byTool).toBeUndefined();
    });
  });

  describe('conversation compaction', () => {
    /** An orphan `/compact` call: Copilot records these with no session id at all. */
    function compactionSpan(overrides: Partial<Span> = {}): Span {
      return makeSpan({
        spanId: 'compact-1',
        traceId: 'compact-trace-1',
        agentName: 'summarizeConversationHistory-full',
        chatSessionId: null,
        conversationId: null,
        turnIndex: null,
        ...overrides,
      });
    }

    it('leaves compaction undefined when the period has no compaction calls', () => {
      const period = aggregator.aggregatePeriod([makeSpan()]);

      expect(period.compaction).toBeUndefined();
    });

    it('sums calls, tokens and cost across compaction spans', () => {
      const period = aggregator.aggregatePeriod([
        makeSpan(),
        compactionSpan(),
        compactionSpan({ spanId: 'compact-2', traceId: 'compact-trace-2' }),
      ]);

      expect(period.compaction?.calls).toBe(2);
      expect(period.compaction?.inputTokens).toBe(20_000);
      expect(period.compaction?.outputTokens).toBe(2_000);
      expect(period.compaction?.cachedTokens).toBe(10_000);
      expect(period.compaction!.totalCost).toBeGreaterThan(0);
      // The compaction share can never exceed the period it is drawn from.
      expect(period.compaction!.totalCost).toBeLessThanOrEqual(period.totalCost);
    });

    it('counts only session-less calls as orphans', () => {
      const period = aggregator.aggregatePeriod([
        compactionSpan(),
        compactionSpan({
          spanId: 'compact-2',
          traceId: 'compact-trace-2',
          agentName: 'summarizeConversationHistory',
          chatSessionId: 'session-1',
          conversationId: 'session-1',
        }),
      ]);

      expect(period.compaction?.calls).toBe(2);
      expect(period.compaction?.orphanCalls).toBe(1);
      expect(period.compaction!.orphanCost).toBeGreaterThan(0);
      expect(period.compaction!.orphanCost).toBeLessThan(period.compaction!.totalCost);
    });

    it('does not produce NaN for an aborted call with no reported tokens', () => {
      // Real aborted spans arrive with null tokens despite the non-null type.
      const aborted = compactionSpan({
        inputTokens: null as unknown as number,
        outputTokens: null as unknown as number,
        cachedTokens: null as unknown as number,
        cacheWriteTokens: null,
        responseModel: null,
        statusCode: 2,
        statusMessage: 'The operation was aborted',
      });

      const period = aggregator.aggregatePeriod([aborted]);

      expect(period.compaction?.calls).toBe(1);
      expect(period.compaction?.inputTokens).toBe(0);
      expect(period.compaction?.outputTokens).toBe(0);
      expect(Number.isNaN(period.compaction!.totalCost)).toBe(false);
    });

    it('lists compaction calls newest first, resolving titles only for attributed ones', () => {
      const calls = aggregator.buildCompactionCalls(
        [
          makeSpan(),
          compactionSpan({ startTimeMs: 1_000 }),
          compactionSpan({
            spanId: 'compact-2',
            traceId: 'compact-trace-2',
            startTimeMs: 2_000,
            chatSessionId: 'session-1',
          }),
        ],
        new Map([['session-1', 'Refactor the parser']])
      );

      expect(calls.map(c => c.spanId)).toEqual(['compact-2', 'compact-1']);
      expect(calls[0].sessionTitle).toBe('Refactor the parser');
      expect(calls[1].sessionId).toBeNull();
      expect(calls[1].sessionTitle).toBeNull();
    });

    it('flags failed calls and exposes them on the dashboard', () => {
      const dashboard = aggregator.buildDashboard(
        [makeSpan(), compactionSpan({ statusCode: 2 })],
        new Map(),
        'session-1'
      );

      expect(dashboard.compactionCalls).toHaveLength(1);
      expect(dashboard.compactionCalls![0].failed).toBe(true);
      // Orphans carry no session id, so they must not reach the session list.
      expect(dashboard.recentSessions.map(s => s.sessionId)).toEqual(['session-1']);
    });

    it('omits compactionCalls entirely when there were none', () => {
      const dashboard = aggregator.buildDashboard([makeSpan()], new Map(), 'session-1');

      expect(dashboard.compactionCalls).toBeUndefined();
    });
  });
});

