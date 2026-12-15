import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarnessTimelineRepository } from '../src/data/HarnessTimelineRepository.js';

const SESSION = '11111111-2222-3333-4444-555555555555';
let home: string;
let file: string;

function line(n: number, nano = 1e9): string {
  return JSON.stringify({
    type: 'session.usage_record',
    data: { usage: { accounting: { usageId: `u${n}` }, model: 'm', interactionType: 'conversation-agent', copilotUsage: { totalNanoAiu: nano }, inputTokens: n } },
    timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, n)).toISOString(),
  }) + '\n';
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-'));
  file = path.join(home, 'session-state', SESSION, 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('HarnessTimelineRepository', () => {
  it('returns null for a missing log, an unsafe id or a log without calls', async () => {
    const repo = new HarnessTimelineRepository(home);
    expect(await repo.getSessionTimeline(SESSION)).toBeNull();
    expect(await repo.getSessionTimeline('../secret')).toBeNull();
    fs.writeFileSync(file, '{"type":"hook.start","data":{}}\n');
    expect(await repo.getSessionTimeline(SESSION)).toBeNull();
  });

  it('reads appended records and skips other and invalid lines', async () => {
    const repo = new HarnessTimelineRepository(home);
    fs.writeFileSync(file, line(1) + '{"type":"tool.execution_start","data":{}}\n' + 'not json\n\n');
    expect((await repo.getSessionTimeline(SESSION))!.calls).toHaveLength(1);
    fs.appendFileSync(file, line(2) + line(3));
    const t = (await repo.getSessionTimeline(SESSION))!;
    expect(t.calls.map(c => c.input)).toEqual([1, 2, 3]);
  });

  it('waits for a partial last line, also when a character is split', async () => {
    const repo = new HarnessTimelineRepository(home);
    const second = Buffer.from(line(2).replace('"model":"m"', '"model":"mø"'));
    const cut = second.indexOf(Buffer.from('ø')) + 1;
    fs.writeFileSync(file, Buffer.concat([Buffer.from(line(1)), second.subarray(0, cut)]));
    expect((await repo.getSessionTimeline(SESSION))!.calls).toHaveLength(1);
    fs.appendFileSync(file, second.subarray(cut));
    const t = (await repo.getSessionTimeline(SESSION))!;
    expect(t.calls.map(c => c.model)).toEqual(['m', 'mø']);
  });

  it('counts a complete last line that has no newline yet, once', async () => {
    const repo = new HarnessTimelineRepository(home);
    fs.writeFileSync(file, line(1) + line(2).trimEnd());
    expect((await repo.getSessionTimeline(SESSION))!.calls).toHaveLength(2);
    fs.appendFileSync(file, '\n' + line(3));
    expect((await repo.getSessionTimeline(SESSION))!.calls).toHaveLength(3);
  });

  it('starts over when the log shrinks', async () => {
    const repo = new HarnessTimelineRepository(home);
    fs.writeFileSync(file, line(1) + line(2) + line(3));
    expect((await repo.getSessionTimeline(SESSION))!.calls).toHaveLength(3);
    fs.writeFileSync(file, line(7));
    expect((await repo.getSessionTimeline(SESSION))!.calls.map(c => c.input)).toEqual([7]);
  });

  it('shares one read between concurrent requests', async () => {
    const repo = new HarnessTimelineRepository(home);
    fs.writeFileSync(file, line(1));
    const [a, b] = await Promise.all([repo.getSessionTimeline(SESSION), repo.getSessionTimeline(SESSION)]);
    expect(a).toBe(b);
  });
});
