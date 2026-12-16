import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SdkTraceReader } from '../src/data/SdkTraceReader.js';
import { sdkUsageSpans } from '../src/data/SdkSpanRepository.js';
import { Aggregator } from '../src/domain/Aggregator.js';
import { CostCalculator } from '../src/domain/CostCalculator.js';
import { PricingEngine } from '../src/domain/PricingEngine.js';

let file: string;
let reader: SdkTraceReader;
const calls = [{ id: 'owned', serviceRequestId: 'request', nanoAiu: 123 }];
const span = {
  type: 'span', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentSpanId: 'c'.repeat(16),
  startTime: [100, 500000000], endTime: [101, 200000000],
  resource: { attributes: { 'service.name': 'github-copilot' } },
  attributes: {
    'gen_ai.operation.name': 'chat', 'gen_ai.conversation.id': 'cli',
    'github.copilot.service_request_id': 'request', 'github.copilot.nano_aiu': 999,
  },
};
const line = JSON.stringify(span) + '\n';
const appLine = JSON.stringify({ ...span, attributes: { ...span.attributes, 'gen_ai.conversation.id': 'app' } }) + '\n';

beforeEach(() => {
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-trace-')), 'export.jsonl');
  reader = new SdkTraceReader(file);
});

afterEach(() => {
  fs.rmSync(file, { force: true });
  fs.rmdirSync(path.dirname(file));
});

it('ignores unrelated records and replayed spans without copying trace charges', async () => {
  const unrelated = [
    { type: 'metric' }, { resource: { attributes: { 'service.name': 'copilot-chat' } } },
    { attributes: { ...span.attributes, 'gen_ai.operation.name': 'invoke_agent' } },
    { attributes: { ...span.attributes, 'gen_ai.conversation.id': 'other' } },
    { attributes: { ...span.attributes, 'github.copilot.service_request_id': 'other' } },
  ].map((fields, i) => JSON.stringify({ ...span, spanId: String(i + 1).repeat(16), ...fields }));
  fs.writeFileSync(file, unrelated.join('\n') + '\n' + line + line);
  await reader.refresh();
  await reader.refresh();
  expect(reader.match('cli', calls).get('owned')).toEqual({
    traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId, durationMs: 700,
  });
  expect(calls[0].nanoAiu).toBe(123);
});

it('rejects ambiguous matches on either side of a service request', async () => {
  fs.writeFileSync(file, line);
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(1);
  expect(reader.match('cli', [...calls, { ...calls[0], id: 'second' }]).size).toBe(0);
  fs.appendFileSync(file, JSON.stringify({ ...span, spanId: 'd'.repeat(16) }) + '\n');
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(0);
});

it('reads only the last 8 MiB, including a record starting exactly at the boundary', async () => {
  const padding = 8 * 1024 * 1024 - Buffer.byteLength(appLine);
  fs.writeFileSync(file, line + appLine + ' '.repeat(padding - 1) + '\n');
  expect(await reader.refresh()).toContain('Partial');
  expect(reader.match('cli', calls).size).toBe(0);
  expect(reader.match('app', calls).size).toBe(1);
});

it('waits for a complete record across incremental reads', async () => {
  fs.writeFileSync(file, line.slice(0, 80));
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(0);
  fs.appendFileSync(file, line.slice(80));
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(1);
});

it('drops old matches on rewrite and removal while recovering after malformed lines', async () => {
  fs.writeFileSync(file, line);
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(1);
  fs.writeFileSync(file, 'invalid\n' + appLine);
  expect(await reader.refresh()).toContain('Partial');
  expect(reader.match('cli', calls).size).toBe(0);
  expect(reader.match('app', calls).size).toBe(1);
  fs.unlinkSync(file);
  expect(await reader.refresh()).toContain('unavailable');
  expect(reader.match('app', calls).size).toBe(0);
});

it.each([
  ['missing end time', null],
  ['missing nanoseconds', [101]],
  ['nanoseconds out of range', [101, 1e9]],
  ['end before start', [99, 0]],
] as const)('ignores a span with %s', async (_, endTime) => {
  fs.writeFileSync(file, JSON.stringify({ ...span, endTime }) + '\n');
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(0);
});

it('clears stale matches when a larger file replaces the exporter', async () => {
  fs.writeFileSync(file, line);
  await reader.refresh();
  expect(reader.match('cli', calls).size).toBe(1);
  fs.renameSync(file, file + '.old');
  try {
    fs.writeFileSync(file, appLine + ' '.repeat(4096));
    await reader.refresh();
    expect(reader.match('cli', calls).size).toBe(0);
    expect(reader.match('app', calls).size).toBe(1);
  } finally {
    fs.unlinkSync(file + '.old');
  }
});

it('links only verified tool and subagent spans without changing charges, grouping or cached calls', async () => {
  const agent = { ...span, spanId: span.parentSpanId, attributes: {
    'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'cli', 'gen_ai.agent.id': 'child',
  } };
  const tool = { ...span, spanId: 'd'.repeat(16), attributes: {
    'gen_ai.operation.name': 'execute_tool', 'gen_ai.conversation.id': 'cli', 'gen_ai.tool.call.id': 'tool',
    'gen_ai.tool.name': 'lookup', 'gen_ai.tool.call.arguments': 'private',
  } };
  fs.writeFileSync(file, line + [agent, tool, { ...tool, traceId: 'e'.repeat(32) }].map(s => JSON.stringify(s)).join('\n') + '\n');
  const { spans } = sdkUsageSpans({ id: 'cli', source: 'CLI', latest: 0, lastEvent: null, usageRecords: 1,
    partial: false, indexedRows: null, hasLifetimeUsage: false, eventUsage: null, indexUsage: null, eventCalls: [], revision: '1' },
  { source: 'events', partial: false, reasons: [], calls: [{
    ...calls[0], agentId: 'child', turnId: null, model: 'claude-opus-4-5', completedAt: 1000, durationMs: 100,
    input: 100, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, maxPromptTokens: null,
    tools: [{ id: 'tool', name: 'lookup', start: 1001, end: 1010, success: true }],
  }] });
  await reader.refresh();
  const aggregator = new Aggregator(new CostCalculator(new PricingEngine()));
  const before = aggregator.aggregateSessionDetail('cli', spans);
  const after = aggregator.aggregateSessionDetail('cli', reader.enrich('cli', spans));
  expect(after.turns[0].spans[0]).toMatchObject({
    sdkTrace: { agentSpanId: agent.spanId, subagent: true, spanId: span.spanId },
    toolCalls: [{ sdkTrace: { spanId: tool.spanId, traceId: span.traceId } }],
  });
  expect(after.turns[0].traceId).toBe(before.turns[0].traceId);
  expect(after.turns[0].reported).toEqual(before.turns[0].reported);
  expect(after.totalCost).toBe(before.totalCost);
  expect(after.byTool).toEqual(before.byTool);
  expect(JSON.stringify(after)).not.toContain('private');
  expect(spans[0].sdkTrace).toBeUndefined();
  expect(spans[0].sdkTools?.[0].sdkTrace).toBeUndefined();
  const [unrelated] = reader.enrich('cli', [{ ...spans[0], sdkAgentId: 'different' }]);
  expect(unrelated.sdkTrace?.agentSpanId).toBeUndefined();
});
