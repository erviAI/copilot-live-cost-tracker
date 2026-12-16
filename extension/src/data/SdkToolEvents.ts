import { object, usageTimestamp, type UsageCall } from './usagePreview.js';

interface Execution {
  apiCallId?: string;
  name?: string;
  start?: number;
  end?: number;
  success?: boolean;
  ambiguous?: boolean;
}

/** Join requests to executions by tool ID, then to owned usage by API call ID. */
export class SdkToolEvents {
  private readonly executions = new Map<string, Execution>();

  private update(id: unknown, fields: Execution): void {
    if (typeof id !== 'string' || !id) return;
    const entry = this.executions.get(id) ?? {};
    if ((fields.apiCallId && entry.apiCallId && fields.apiCallId !== entry.apiCallId)
      || (fields.name && entry.name && fields.name !== entry.name)
      || (fields.start !== undefined && entry.start !== undefined && fields.start !== entry.start)
      || (fields.end !== undefined && entry.end !== undefined && fields.end !== entry.end)
      || (fields.success !== undefined && entry.success !== undefined && fields.success !== entry.success)) {
      entry.ambiguous = true;
    }
    this.executions.set(id, Object.assign(entry, fields));
  }

  push(type: string, data: Record<string, unknown>, timestamp: unknown): void {
    if (type === 'assistant.message') {
      if (typeof data.apiCallId !== 'string' || !data.apiCallId || !Array.isArray(data.toolRequests)) return;
      for (const request of data.toolRequests) {
        const tool = object(request);
        if (tool && typeof tool.name === 'string' && tool.name) {
          this.update(tool.toolCallId, { apiCallId: data.apiCallId, name: tool.name });
        }
      }
      return;
    }
    const time = usageTimestamp(timestamp);
    if (time === null) return;
    if (type === 'tool.execution_start' && typeof data.toolName === 'string' && data.toolName) {
      this.update(data.toolCallId, { start: time, name: data.toolName });
    } else if (type === 'tool.execution_complete' && typeof data.success === 'boolean') {
      this.update(data.toolCallId, { end: time, success: data.success });
    }
  }

  attach(calls: UsageCall[]): void {
    const owners = new Map<string, UsageCall | null>();
    for (const call of calls) {
      if (call.apiCallId) owners.set(call.apiCallId, owners.has(call.apiCallId) ? null : call);
    }
    for (const [id, { apiCallId, name, start, end, success, ambiguous }] of this.executions) {
      if (ambiguous || !apiCallId || !name || start === undefined || end === undefined || end < start
        || success === undefined) continue;
      const owner = owners.get(apiCallId);
      if (owner) (owner.tools ??= []).push({ id, name, start, end, success });
    }
  }
}
