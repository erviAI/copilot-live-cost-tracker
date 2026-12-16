import { describe, it, expect, beforeEach } from 'vitest';
import { areBudgetNotificationsEnabled, getBudgetThresholds, getMissingOtelSettings, isCliEnabled, isAppEnabled,
  AGENT_HOST_OTEL_DB_SPAN_EXPORTER_SETTING, OTEL_DB_SPAN_EXPORTER_SETTING } from '../src/config.js';
import { __resetMockConfiguration, __setMockConfiguration } from './mocks/vscode.js';

describe('config', () => {
  beforeEach(() => {
    __resetMockConfiguration();
  });

  it('includes both SDK sources unless independently disabled', () => {
    expect([isCliEnabled(), isAppEnabled()]).toEqual([true, true]);
    __setMockConfiguration({ 'cli.enabled': false });
    expect([isCliEnabled(), isAppEnabled()]).toEqual([false, true]);
    __setMockConfiguration({ 'cli.enabled': true, 'app.enabled': false });
    expect([isCliEnabled(), isAppEnabled()]).toEqual([true, false]);
  });

  describe('getBudgetThresholds', () => {
    it('uses configured budget thresholds when valid', () => {
      __setMockConfiguration({
        'budget.session.warning': 1,
        'budget.session.limit': 2,
        'budget.daily.warning': 3,
        'budget.daily.limit': 4,
        'budget.weekly.warning': 5,
        'budget.weekly.limit': 6,
      });

      expect(getBudgetThresholds()).toEqual({
        session: { warning: 1, limit: 2 },
        daily: { warning: 3, limit: 4 },
        weekly: { warning: 5, limit: 6 },
      });
    });

    it('falls back for negative, non-finite, and inverted threshold values', () => {
      __setMockConfiguration({
        'budget.session.warning': -1,
        'budget.session.limit': 2,
        'budget.daily.warning': 9,
        'budget.daily.limit': 3,
        'budget.weekly.warning': Number.NaN,
        'budget.weekly.limit': 2_000_000,
      });

      expect(getBudgetThresholds()).toEqual({
        session: { warning: 5, limit: 8 },
        daily: { warning: 20, limit: 50 },
        weekly: { warning: 25, limit: 1_000_000 },
      });
    });
  });

  describe('areBudgetNotificationsEnabled', () => {
    it('defaults to disabled when unset', () => {
      expect(areBudgetNotificationsEnabled()).toBe(false);
    });

    it('returns true when the user opts in', () => {
      __setMockConfiguration({ 'budget.notifications.enabled': true });

      expect(areBudgetNotificationsEnabled()).toBe(true);
    });
  });

  describe('getMissingOtelSettings', () => {
    it('asks for the Agent Host exporter only when harness tracking is wanted', () => {
      __setMockConfiguration({ [OTEL_DB_SPAN_EXPORTER_SETTING]: true });

      expect(getMissingOtelSettings(false)).toEqual([]);
      expect(getMissingOtelSettings(true)).toEqual([AGENT_HOST_OTEL_DB_SPAN_EXPORTER_SETTING]);
    });

    it('lists both exporters when neither is on', () => {
      expect(getMissingOtelSettings(true)).toEqual([OTEL_DB_SPAN_EXPORTER_SETTING, AGENT_HOST_OTEL_DB_SPAN_EXPORTER_SETTING]);
    });
  });
});