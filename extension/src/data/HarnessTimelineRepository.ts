import * as fs from 'fs';
import * as path from 'path';
import type { ISessionTimelineProvider } from './interfaces.js';
import { resolveCopilotHome } from './HarnessSessionRepository.js';
import { isSafeSessionId } from './identifiers.js';
import { SessionTimelineBuilder, TIMELINE_EVENT_TYPES } from '../domain/SessionTimelineBuilder.js';
import type { SessionTimeline } from '../domain/sessionTimeline.js';

const CHUNK_BYTES = 1 << 20;
const NEWLINE = 0x0a;
/** Event lines start with their type: `{"type":"session.usage_record",…`. */
const LEADING_TYPE = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/;

interface ReadState {
  builder: SessionTimelineBuilder;
  /** Bytes of the file consumed so far, the unfinished last line included. */
  offset: number;
  /** Unfinished last line, kept as bytes so a character split across reads stays intact. */
  rest: Buffer;
}

/**
 * Builds session timelines from Copilot harness `session-state/<id>/events.jsonl`.
 * A session's builder is kept between requests, so a growing log is read only
 * from where the last read stopped. Best-effort: a missing or unreadable log
 * yields null.
 */
export class HarnessTimelineRepository implements ISessionTimelineProvider {
  private readonly states = new Map<string, ReadState>();
  private readonly inflight = new Map<string, Promise<SessionTimeline | null>>();
  private readonly sessionStateDir: string;

  constructor(copilotHome: string = resolveCopilotHome(), private readonly maxSessions = 4) {
    this.sessionStateDir = path.join(copilotHome, 'session-state');
  }

  getSessionTimeline(sessionId: string): Promise<SessionTimeline | null> {
    if (!isSafeSessionId(sessionId)) return Promise.resolve(null);
    const running = this.inflight.get(sessionId);
    if (running) return running;
    const read = this.read(sessionId).finally(() => this.inflight.delete(sessionId));
    this.inflight.set(sessionId, read);
    return read;
  }

  private async read(sessionId: string): Promise<SessionTimeline | null> {
    const file = path.join(this.sessionStateDir, sessionId, 'events.jsonl');
    let size: number;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch {
      this.states.delete(sessionId);
      return null;
    }

    let state = this.states.get(sessionId);
    if (!state || size < state.offset) {
      // New session, or the log was rewritten: start over.
      state = { builder: new SessionTimelineBuilder(sessionId), offset: 0, rest: Buffer.alloc(0) };
    }
    this.states.delete(sessionId);
    this.states.set(sessionId, state);
    while (this.states.size > this.maxSessions) this.states.delete(this.states.keys().next().value!);

    if (size > state.offset) {
      try {
        await this.readFrom(file, state, size);
      } catch {
        this.states.delete(sessionId);
        return null;
      }
    }
    return state.builder.callCount ? state.builder.snapshot() : null;
  }

  private async readFrom(file: string, state: ReadState, size: number): Promise<void> {
    const handle = await fs.promises.open(file, 'r');
    try {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      while (state.offset < size) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK_BYTES, size - state.offset), state.offset);
        if (!bytesRead) break;
        state.offset += bytesRead;
        let data = chunk.subarray(0, bytesRead);
        if (state.rest.length) data = Buffer.concat([state.rest, data]);
        let start = 0;
        for (let nl = data.indexOf(NEWLINE); nl !== -1; nl = data.indexOf(NEWLINE, start)) {
          pushLine(state.builder, data.toString('utf8', start, nl));
          start = nl + 1;
        }
        state.rest = Buffer.from(data.subarray(start));
      }
    } finally {
      await handle.close();
    }
    // A last line without a newline counts once it is complete JSON; a line still
    // being written is not (its closing brace is missing), so it waits.
    if (state.rest.length && pushLine(state.builder, state.rest.toString('utf8'), true)) state.rest = Buffer.alloc(0);
  }

  dispose(): void {
    this.states.clear();
    this.inflight.clear();
  }
}

/** Parse one log line and feed it to the builder. Returns false when the line is not valid JSON. */
function pushLine(builder: SessionTimelineBuilder, line: string, unfinished = false): boolean {
  if (!unfinished) {
    const type = LEADING_TYPE.exec(line)?.[1];
    if (type !== undefined && !TIMELINE_EVENT_TYPES.has(type)) return true;
    if (!line.trim()) return true;
  }
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }
  builder.push(event);
  return true;
}
