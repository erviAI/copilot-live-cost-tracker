import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { CostHistoryService } from '../src/services/CostHistoryService.js';
import { bucketSessionsByDay, sessionsToDailyAggregate, sessionInfoToSnapshot } from '../src/domain/dailyAggregation.js';
import type { SessionInfo, ModelCost, DailyAggregate } from '../src/domain/models.js';

/** Build the per-day aggregate map that CostHistoryService.persist() expects. */
function dayMap(sessions: SessionInfo[]): Map<string, DailyAggregate> {
  const result = new Map<string, DailyAggregate>();
  for (const [date, daySessions] of bucketSessionsByDay(sessions)) {
    result.set(date, sessionsToDailyAggregate(date, daySessions));
  }
  return result;
}

function makeSessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  const now = Date.now();
  return {
    sessionId: 'session-1',
    title: 'Test session',
    model: 'claude-sonnet-4',
    agentName: null,
    workspace: 'my-project',
    startedAt: now - 3600_000,
    endedAt: now - 1800_000,
    totalCost: 0.50,
    modelTurns: 10,
    inputTokens: 50_000,
    outputTokens: 20_000,
    cachedTokens: 30_000,
    cacheWriteTokens: 5_000,
    byModel: [makeModelCost()],
    ...overrides,
  };
}

function makeModelCost(overrides: Partial<ModelCost> = {}): ModelCost {
  return {
    model: 'claude-sonnet-4',
    calls: 10,
    inputTokens: 50_000,
    outputTokens: 20_000,
    cachedTokens: 30_000,
    cacheWriteTokens: 5_000,
    freshInputCost: 0.06,
    cacheReadCost: 0.009,
    cacheWriteCost: 0.019,
    outputCost: 0.30,
    totalCost: 0.50,
    ...overrides,
  };
}

describe('CostHistoryService', () => {
  let tmpDir: string;
  let service: CostHistoryService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cost-history-test-'));
    service = new CostHistoryService(tmpDir, () => 90);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('persist', () => {
    it('replaces all prior days of a corrected SDK session and strips private labels after restart', async () => {
      const open = () => new CostHistoryService(tmpDir, () => 90, () => true, async () => true);
      const store = open();
      const yesterday = new Date().setHours(12, 0, 0, 0) - 86400000;
      const row = sessionInfoToSnapshot(makeSessionInfo({ source: 'cli', startedAt: yesterday }));
      const earlier = { ...row, startedAt: yesterday - 86400000 };
      await store.persistSdk([earlier, row]);
      const original = await store.archivedSdk(0, new Set());
      expect(original.map(s => s.startedAt).sort((a, b) => a - b)).toEqual([earlier.startedAt, yesterday]);
      const corrected = { ...row, totalCost: 0.1, byModel: [{ ...row.byModel[0], totalCost: 0.1 }] };
      await store.persistSdk([corrected]);
      const reopened = open();
      expect(await reopened.archivedSdk(0, new Set())).toEqual([{ ...corrected, title: null, workspace: null }]);
      const saved = await fs.readFile(path.join(tmpDir, 'cost-history', 'sdk.json'), 'utf8');
      expect(saved).not.toContain('Test session');
      expect(saved).not.toContain('my-project');
      expect(await reopened.getHistory()).toEqual([]);
      expect(await reopened.getCurrentDay()).toBeNull();
    });

    it('restores only missing, enabled, non-conflicting SDK sessions without deleting disabled history', async () => {
      const enabled = { cli: true, app: true };
      const store = new CostHistoryService(tmpDir, () => 90, source => enabled[source], async id => id !== 'blocked');
      const cli = sessionInfoToSnapshot(makeSessionInfo({ source: 'cli', sessionId: 'cli' }));
      const app = { ...cli, source: 'app' as const, sessionId: 'app' };
      await store.persistSdk([cli, app, { ...app, sessionId: 'blocked' }, { ...cli, sessionId: 'live' }]);
      const restored = async () => (await store.archivedSdk(0, new Set(['live']))).map(s => s.sessionId).sort();
      enabled.cli = false;
      expect(await restored()).toEqual(['app']);
      enabled.app = false;
      expect(await restored()).toEqual([]);
      enabled.cli = true;
      expect(await restored()).toEqual(['cli']);
      enabled.app = true;
      expect(await restored()).toEqual(['app', 'cli']);
    });

    it('does not overwrite a saved session when its source is disabled before a queued write runs', async () => {
      let enabled = true;
      const store = new CostHistoryService(tmpDir, () => 90, () => enabled, async () => true);
      const row = sessionInfoToSnapshot(makeSessionInfo({ source: 'cli' }));
      await store.persistSdk([row]);
      const pending = store.persistSdk([{ ...row, totalCost: 99 }]);
      enabled = false;
      await pending;
      enabled = true;
      expect(await store.archivedSdk(0, new Set())).toMatchObject([{ totalCost: row.totalCost }]);
    });

    it('creates current.json with today\'s sessions', async () => {
      const session = makeSessionInfo();
      await service.persist(dayMap([session]));

      const currentPath = path.join(tmpDir, 'cost-history', 'current.json');
      const content = JSON.parse(await fs.readFile(currentPath, 'utf-8'));

      expect(content.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(content.sessions).toHaveLength(1);
      expect(content.sessions[0].sessionId).toBe('session-1');
      expect(content.sessions[0].workspace).toBe('my-project');
      expect(content.sessions[0].totalCost).toBe(0.50);
      expect(content.sessions[0].byModel).toHaveLength(1);
      expect(content.sessions[0].byModel[0].model).toBe('claude-sonnet-4');
    });

    it('writes past days into daily files with retained sessions', async () => {
      const twoDaysAgo = Date.now() - 2 * 24 * 3600_000;
      const past = makeSessionInfo({ sessionId: 'past-1', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1800_000 });
      await service.persist(dayMap([past]));

      const date = formatDate(new Date(twoDaysAgo));
      const dailyPath = path.join(tmpDir, 'cost-history', 'daily', `${date}.json`);
      const daily = JSON.parse(await fs.readFile(dailyPath, 'utf-8'));
      expect(daily.date).toBe(date);
      expect(daily.sessionCount).toBe(1);
      expect(daily.sessions).toHaveLength(1);
      expect(daily.sessions[0].sessionId).toBe('past-1');
    });

    it('unions sessions across subsequent same-day persists', async () => {
      const s1 = makeSessionInfo({ sessionId: 's1', totalCost: 0.10, byModel: [makeModelCost({ totalCost: 0.10 })] });
      await service.persist(dayMap([s1]));
      const s2 = makeSessionInfo({ sessionId: 's2', totalCost: 0.20, byModel: [makeModelCost({ totalCost: 0.20 })] });
      await service.persist(dayMap([s1, s2]));

      const currentPath = path.join(tmpDir, 'cost-history', 'current.json');
      const content = JSON.parse(await fs.readFile(currentPath, 'utf-8'));
      expect(content.sessions).toHaveLength(2);
    });
  });

  describe('monotonic max-merge', () => {
    const twoDaysAgo = Date.now() - 2 * 24 * 3600_000;
    const date = () => formatDate(new Date(twoDaysAgo));
    const readDaily = async () =>
      JSON.parse(await fs.readFile(path.join(tmpDir, 'cost-history', 'daily', `${date()}.json`), 'utf-8'));

    it('never lowers a persisted daily total when the DB shrinks', async () => {
      const full = makeSessionInfo({ sessionId: 'p1', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1, totalCost: 1.0, byModel: [makeModelCost({ totalCost: 1.0 })] });
      await service.persist(dayMap([full]));
      const shrunk = makeSessionInfo({ sessionId: 'p1', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1, totalCost: 0.25, byModel: [makeModelCost({ totalCost: 0.25 })] });
      await service.persist(dayMap([shrunk]));

      expect((await readDaily()).totalCost).toBeCloseTo(1.0);
    });

    it('keeps sessions that disappear from a later, smaller DB read', async () => {
      const a = makeSessionInfo({ sessionId: 'a', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1, totalCost: 0.4, byModel: [makeModelCost({ totalCost: 0.4 })] });
      const b = makeSessionInfo({ sessionId: 'b', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1, totalCost: 0.6, byModel: [makeModelCost({ totalCost: 0.6 })] });
      await service.persist(dayMap([a, b]));
      await service.persist(dayMap([b]));

      const daily = await readDaily();
      expect(daily.sessionCount).toBe(2);
      expect(daily.totalCost).toBeCloseTo(1.0);
    });

    it('raises a persisted total when the session grows', async () => {
      const small = makeSessionInfo({ sessionId: 'g', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1, totalCost: 0.2, byModel: [makeModelCost({ totalCost: 0.2 })] });
      await service.persist(dayMap([small]));
      const grown = makeSessionInfo({ sessionId: 'g', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1, totalCost: 0.9, byModel: [makeModelCost({ totalCost: 0.9 })] });
      await service.persist(dayMap([grown]));

      expect((await readDaily()).totalCost).toBeCloseTo(0.9);
    });
  });

  describe('getSessionSnapshot', () => {
    it('finds a session in current.json', async () => {
      await service.persist(dayMap([makeSessionInfo({ sessionId: 'cur-1' })]));
      const snap = await service.getSessionSnapshot('cur-1');
      expect(snap?.sessionId).toBe('cur-1');
      expect(snap?.byModel[0].model).toBe('claude-sonnet-4');
    });

    it('finds a session in a daily file', async () => {
      const twoDaysAgo = Date.now() - 2 * 24 * 3600_000;
      await service.persist(dayMap([makeSessionInfo({ sessionId: 'old-1', startedAt: twoDaysAgo, endedAt: twoDaysAgo + 1 })]));
      const snap = await service.getSessionSnapshot('old-1');
      expect(snap?.sessionId).toBe('old-1');
    });

    it('returns null when not found', async () => {
      expect(await service.getSessionSnapshot('nope')).toBeNull();
    });
  });

  describe('rollup', () => {
    it('rolls up current day into daily file on day change', async () => {
      // Manually create a current.json for yesterday
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = formatDate(yesterday);

      const historyDir = path.join(tmpDir, 'cost-history');
      const dailyDir = path.join(historyDir, 'daily');
      await fs.mkdir(dailyDir, { recursive: true });

      const oldCurrent = {
        date: yesterdayStr,
        lastUpdatedAt: yesterday.toISOString(),
        sessions: [
          {
            sessionId: 's1',
            title: 'Yesterday session',
            workspace: 'project-a',
            totalCost: 1.00,
            modelTurns: 20,
            inputTokens: 100_000,
            outputTokens: 40_000,
            cachedTokens: 60_000,
            cacheWriteTokens: 10_000,
            byModel: [{ model: 'claude-sonnet-4', calls: 20, inputTokens: 100_000, outputTokens: 40_000, cachedTokens: 60_000, cacheWriteTokens: 10_000, totalCost: 1.00 }],
            startedAt: yesterday.getTime(),
            endedAt: yesterday.getTime() + 3600_000,
          },
          {
            sessionId: 's2',
            title: 'Yesterday session 2',
            workspace: 'project-b',
            totalCost: 0.50,
            modelTurns: 5,
            inputTokens: 20_000,
            outputTokens: 10_000,
            cachedTokens: 15_000,
            cacheWriteTokens: 3_000,
            byModel: [{ model: 'gpt-4.1', calls: 5, inputTokens: 20_000, outputTokens: 10_000, cachedTokens: 15_000, cacheWriteTokens: 3_000, totalCost: 0.50 }],
            startedAt: yesterday.getTime() + 1800_000,
            endedAt: yesterday.getTime() + 3600_000,
          },
        ],
      };
      await fs.writeFile(path.join(historyDir, 'current.json'), JSON.stringify(oldCurrent));

      // Persisting today's data triggers rollup because current.json date != today
      const todaySession = makeSessionInfo({ sessionId: 'today-1' });
      await service.persist(dayMap([todaySession]));

      // Verify daily file was created
      const dailyPath = path.join(dailyDir, `${yesterdayStr}.json`);
      const daily = JSON.parse(await fs.readFile(dailyPath, 'utf-8'));

      expect(daily.date).toBe(yesterdayStr);
      expect(daily.totalCost).toBeCloseTo(1.50);
      expect(daily.modelTurns).toBe(25);
      expect(daily.sessionCount).toBe(2);
      expect(daily.byModel).toHaveLength(2);
      expect(daily.byWorkspace).toHaveLength(2);
      expect(daily.byWorkspace.find((w: any) => w.workspace === 'project-a').totalCost).toBe(1.00);
      expect(daily.byWorkspace.find((w: any) => w.workspace === 'project-b').totalCost).toBe(0.50);

      // Verify current.json was reset to today
      const current = JSON.parse(await fs.readFile(path.join(historyDir, 'current.json'), 'utf-8'));
      expect(current.date).toBe(formatDate(new Date()));
    });
  });

  describe('prune', () => {
    it('deletes files older than retention period', async () => {
      const shortRetentionService = new CostHistoryService(tmpDir, () => 7);
      const dailyDir = path.join(tmpDir, 'cost-history', 'daily');
      await fs.mkdir(dailyDir, { recursive: true });

      // Create files: one recent, one old
      const recent = new Date();
      recent.setDate(recent.getDate() - 3);
      const old = new Date();
      old.setDate(old.getDate() - 30);

      await fs.writeFile(path.join(dailyDir, `${formatDate(recent)}.json`), '{}');
      await fs.writeFile(path.join(dailyDir, `${formatDate(old)}.json`), '{}');

      await shortRetentionService.prune();

      const entries = await fs.readdir(dailyDir);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toBe(`${formatDate(recent)}.json`);
    });
  });

  describe('getHistory', () => {
    it('returns daily aggregates sorted by date', async () => {
      const dailyDir = path.join(tmpDir, 'cost-history', 'daily');
      await fs.mkdir(dailyDir, { recursive: true });

      // Use dates within the requested window (relative to today) so the test
      // is not tied to a fixed calendar date — getHistory filters by recency.
      const d1 = new Date();
      d1.setDate(d1.getDate() - 2);
      const d2 = new Date();
      d2.setDate(d2.getDate() - 1);
      const date1 = formatDate(d1);
      const date2 = formatDate(d2);

      const day1 = { date: date1, totalCost: 1.0, modelTurns: 10, inputTokens: 50000, outputTokens: 20000, cachedTokens: 30000, cacheWriteTokens: 5000, byModel: [], byWorkspace: [], sessionCount: 2 };
      const day2 = { date: date2, totalCost: 2.0, modelTurns: 20, inputTokens: 100000, outputTokens: 40000, cachedTokens: 60000, cacheWriteTokens: 10000, byModel: [], byWorkspace: [], sessionCount: 4 };

      await fs.writeFile(path.join(dailyDir, `${date1}.json`), JSON.stringify(day1));
      await fs.writeFile(path.join(dailyDir, `${date2}.json`), JSON.stringify(day2));

      const history = await service.getHistory(7);
      expect(history).toHaveLength(2);
      expect(history[0].date).toBe(date1);
      expect(history[1].date).toBe(date2);
      expect(history[1].totalCost).toBe(2.0);
    });
  });

  describe('checkRollup', () => {
    it('does nothing when current.json is from today', async () => {
      const historyDir = path.join(tmpDir, 'cost-history');
      const dailyDir = path.join(historyDir, 'daily');
      await fs.mkdir(dailyDir, { recursive: true });

      const today = formatDate(new Date());
      const current = { date: today, lastUpdatedAt: new Date().toISOString(), sessions: [] };
      await fs.writeFile(path.join(historyDir, 'current.json'), JSON.stringify(current));

      await service.checkRollup();

      // No daily file created
      const entries = await fs.readdir(dailyDir);
      expect(entries).toHaveLength(0);
    });

    it('does nothing when no current.json exists', async () => {
      // Should not throw
      await service.checkRollup();
    });
  });
});

function formatDate(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
