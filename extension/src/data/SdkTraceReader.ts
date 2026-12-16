import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { object, usageNumber, type UsageCall } from './usagePreview.js';
import type { SdkTrace, Span } from '../domain/models.js';

const WINDOW = 8 * 1024 * 1024;
const MAX_SPANS = 5000;

function milliseconds(value: unknown): number | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const seconds = usageNumber(value[0]);
  const nanos = usageNumber(value[1]);
  return seconds === null || nanos === null || nanos >= 1e9 ? null : seconds * 1000 + nanos / 1e6;
}

function decode(value: unknown) {
  const span = object(value);
  if (span?.type !== 'span' || object(object(span.resource)?.attributes)?.['service.name'] !== 'github-copilot') return;
  const attrs = object(span.attributes);
  if (!attrs) return;
  const operation = attrs['gen_ai.operation.name'];
  if (operation !== 'chat' && operation !== 'execute_tool' && operation !== 'invoke_agent') return;
  const session = attrs['gen_ai.conversation.id'];
  const request = attrs[operation === 'chat' ? 'github.copilot.service_request_id'
    : operation === 'execute_tool' ? 'gen_ai.tool.call.id' : 'gen_ai.agent.id'];
  const name = attrs['gen_ai.tool.name'];
  const toolName = operation === 'execute_tool' && typeof name === 'string' && name.length <= 256 ? name : undefined;
  const { traceId, spanId, parentSpanId } = span;
  const start = milliseconds(span.startTime);
  const end = milliseconds(span.endTime);
  if (typeof session !== 'string' || !session || session.length > 256
    || typeof request !== 'string' || !request || request.length > 256
    || typeof traceId !== 'string' || !/^(?!0+$)[a-f0-9]{32}$/.test(traceId)
    || typeof spanId !== 'string' || !/^(?!0+$)[a-f0-9]{16}$/.test(spanId)
    || start === null || end === null || end < start) return;
  const trace: SdkTrace = { traceId, spanId, durationMs: Math.round(end - start) };
  if (typeof parentSpanId === 'string' && /^[a-f0-9]{16}$/.test(parentSpanId)) trace.parentSpanId = parentSpanId;
  return { session, request, trace, operation, toolName };
}

/** Display metadata only. Never return an export record as a billable call. */
export class SdkTraceReader {
  private identity = '';
  private cursor = 0;
  private lastSize = 0;
  private lastModified = 0;
  private anchor = '';
  private anchorLength = 0;
  private partial = false;
  private readonly spans = new Map<string, NonNullable<ReturnType<typeof decode>> | null>();
  private pending?: Promise<string>;

  constructor(private readonly file: string) {}

  refresh(): Promise<string> {
    return this.pending ??= this.read().finally(() => { this.pending = undefined; });
  }

  match(session: string, calls: readonly Pick<UsageCall, 'id' | 'serviceRequestId'>[]): Map<string, SdkTrace> {
    const owners = new Map<string, string | null>();
    for (const call of calls) {
      const id = call.serviceRequestId;
      if (id) owners.set(id, owners.has(id) ? null : call.id);
    }
    const matches = new Map<string, SdkTrace>();
    for (const span of this.spans.values()) {
      if (span?.session !== session || span.operation !== 'chat') continue;
      const call = owners.get(span.request);
      if (!call) continue;
      if (matches.has(call)) {
        matches.delete(call);
        owners.set(span.request, null);
      } else matches.set(call, span.trace);
    }
    return matches;
  }

  /** Only annotate already-owned calls and tools, leaving cached accounting spans untouched. */
  enrich(session: string, calls: Span[]): Span[] {
    const matches = this.match(session, calls.map(s => ({ id: s.spanId, serviceRequestId: s.sdkRequestId })));
    if (!matches.size) return calls;
    const tools = new Map<string, SdkTrace | null>();
    for (const span of this.spans.values()) {
      if (span?.session !== session || span.operation !== 'execute_tool' || !span.toolName) continue;
      const key = JSON.stringify([span.trace.traceId, span.request, span.toolName]);
      tools.set(key, tools.has(key) ? null : span.trace);
    }
    return calls.map(call => {
      const trace = matches.get(call.spanId);
      if (!trace) return call;
      const sdkTrace = { ...trace };
      const parent = this.spans.get(`${trace.traceId}:${trace.parentSpanId}`);
      if (parent?.session === session && parent.operation === 'invoke_agent'
        && (!call.sdkAgentId || call.sdkAgentId === parent.request)) {
        sdkTrace.agentSpanId = parent.trace.spanId;
        sdkTrace.subagent = !!call.sdkAgentId;
      }
      const sdkTools = call.sdkTools?.map(tool => {
        const native = tools.get(JSON.stringify([trace.traceId, tool.sdkToolId, tool.toolName]));
        return native ? { ...tool, sdkTrace: native } : tool;
      });
      return { ...call, sdkTrace, sdkTools };
    });
  }

  private async read(): Promise<string> {
    if (!this.file) return 'Not configured';
    if (!path.isAbsolute(this.file) || /^[\\/]{2}/.test(this.file)) return 'Expected an absolute local file path';
    try {
      const stat = await fs.stat(this.file);
      if (!stat.isFile()) {
        this.spans.clear();
        this.identity = '';
        return 'Not a regular file';
      }
      const handle = await fs.open(this.file, 'r');
      try {
        const { dev, ino, birthtimeMs, size, mtimeMs } = await handle.stat();
        const identity = `${dev}:${ino}:${birthtimeMs}`;
        // Check the previous boundary too: copy-truncate can regrow between refreshes.
        const probe = Buffer.alloc(this.anchorLength);
        let reset = identity !== this.identity || size < this.lastSize
          || (size === this.lastSize && mtimeMs !== this.lastModified);
        this.lastSize = size;
        this.lastModified = mtimeMs;
        if (!reset && probe.length) {
          await handle.read(probe, 0, probe.length, this.cursor - probe.length);
          reset = createHash('sha256').update(probe).digest('hex') !== this.anchor;
        }
        if (reset) {
          this.identity = identity;
          this.cursor = 0;
          this.anchorLength = 0;
          this.spans.clear();
          this.partial = false;
        }
        const start = Math.max(this.cursor, size - WINDOW);
        if (start > this.cursor) this.partial = true;
        const data = Buffer.alloc(size - start);
        const { bytesRead } = await handle.read(data, 0, data.length, start);
        const buffer = data.subarray(0, bytesRead);
        let offset = 0;
        if (start > this.cursor) {
          const previous = Buffer.alloc(1);
          await handle.read(previous, 0, 1, start - 1);
          if (previous[0] !== 10) {
            offset = buffer.indexOf(10) + 1;
            if (!offset) return 'Partial: no complete lines in last 8 MiB';
          }
        }
        for (let end = buffer.indexOf(10, offset); end >= 0; end = buffer.indexOf(10, offset)) {
          const line = buffer.toString('utf8', offset, end).trim();
          offset = end + 1;
          if (!line) continue;
          let value: unknown;
          try { value = JSON.parse(line); } catch { this.partial = true; continue; }
          const span = decode(value);
          if (!span) continue;
          const key = `${span.trace.traceId}:${span.trace.spanId}`;
          const prior = this.spans.get(key);
          if (prior === undefined) this.spans.set(key, span);
          else if (prior && (prior.session !== span.session || prior.request !== span.request
            || prior.operation !== span.operation || prior.toolName !== span.toolName
            || prior.trace.parentSpanId !== span.trace.parentSpanId)) this.spans.set(key, null);
          if (this.spans.size > MAX_SPANS) {
            const oldest = this.spans.keys().next().value;
            if (oldest) this.spans.delete(oldest);
            this.partial = true;
          }
        }
        // Leave an unfinished UTF-8 line on disk until its newline arrives.
        if (offset) {
          this.cursor = start + offset;
          this.anchorLength = Math.min(64, offset);
          this.anchor = createHash('sha256').update(buffer.subarray(offset - this.anchorLength, offset)).digest('hex');
        }
        return this.partial ? 'Partial coverage (bounded tail or skipped records)' : 'Reading local export';
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.spans.clear();
      this.identity = '';
      return `Export unavailable (${(error as NodeJS.ErrnoException).code ?? 'read error'})`;
    }
  }
}
