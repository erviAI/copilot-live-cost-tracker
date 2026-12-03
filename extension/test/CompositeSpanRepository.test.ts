import { describe, expect, it } from 'vitest';
import { CompositeSpanRepository, type CompositeSource } from '../src/data/CompositeSpanRepository.js';
import type { Span } from '../src/domain/models.js';

function span(spanId: string, startTimeMs: number): Span {
  return {
    spanId, traceId: 't', parentSpanId: null, operationName: 'chat', agentName: null,
    requestModel: null, responseModel: 'm', inputTokens: 1, outputTokens: 1, cachedTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0, startTimeMs, endTimeMs: startTimeMs, ttftMs: null,
    chatSessionId: spanId, conversationId: spanId, turnIndex: null, statusCode: 0,
    statusMessage: null, toolName: null, maxPromptTokens: null,
  };
}

function source(name: string, opts: { spans?: Span[]; available?: boolean; fails?: boolean; enabled?: () => boolean }): CompositeSource {
  const read = async () => {
    if (opts.fails) throw new Error(`${name} broken`);
    return opts.spans ?? [];
  };
  return {
    name,
    enabled: opts.enabled ?? (() => true),
    repo: {
      isAvailable: async () => opts.available ?? true,
      getSpansSince: read,
      getSpansForSession: read,
      getRecentSessionSpans: async () => new Map(),
      getTurnLabels: async () => new Map(),
      getToolSpansForSession: read,
      getToolCallsSince: async () => [],
      getCompactionSummary: async () => null,
      dispose: () => undefined,
    },
  };
}

describe('CompositeSpanRepository', () => {
  it('merges spans from Chat and harness, ordered by start time', async () => {
    const repo = new CompositeSpanRepository([
      source('chat', { spans: [span('chat', 20)] }),
      source('harness', { spans: [span('harness', 10)] }),
    ]);
    expect((await repo.getSpansForSession('x')).map(s => s.spanId)).toEqual(['harness', 'chat']);
  });

  it('skips disabled, missing, and failing sources', async () => {
    let harnessEnabled = false;
    const repo = new CompositeSpanRepository([
      source('chat', { spans: [span('chat', 1)] }),
      source('harness', { spans: [span('harness', 2)], enabled: () => harnessEnabled }),
      source('missing', { spans: [span('missing', 3)], available: false }),
      source('broken', { fails: true }),
    ]);
    expect((await repo.getSpansSince(0)).map(s => s.spanId)).toEqual(['chat']);
    harnessEnabled = true;
    expect((await repo.getSpansSince(0)).map(s => s.spanId)).toEqual(['chat', 'harness']);
  });

  it('rethrows when every available source fails', async () => {
    const repo = new CompositeSpanRepository([source('chat', { fails: true })]);
    await expect(repo.getSpansSince(0)).rejects.toThrow('chat broken');
  });
});
