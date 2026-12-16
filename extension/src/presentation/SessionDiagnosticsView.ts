import * as vscode from 'vscode';
import { isCliEnabled, isAppEnabled } from '../config.js';
import type { SdkTraceReader } from '../data/SdkTraceReader.js';
import type { SdkTrace } from '../domain/models.js';
import { SessionDiscovery, type DiscoveredSession } from '../data/SessionDiscovery.js';
import { SdkUsageRepository } from '../data/SdkUsageRepository.js';
import { sdkUsageSpans } from '../data/SdkSpanRepository.js';
import type { UsageCall, UsageMetric, UsagePreview } from '../data/usagePreview.js';
import { logger } from '../logger.js';

interface Row {
  label: string;
  id?: string;
  description?: string;
  children?: Row[];
  load?: () => Promise<Row[]>;
}

function formatMetric(metric: UsageMetric, calls: number, credits = false): string {
  if (!metric.reported) return 'unavailable';
  const value = credits
    ? (metric.sum / 1_000_000_000).toFixed(9).replace(/\.?0+$/, '')
    : metric.sum.toLocaleString();
  return `${value}${metric.reported < calls ? ` (reported for ${metric.reported}/${calls} calls)` : ''}`;
}

function usageRow(label: string, usage: UsagePreview, note: string): Row {
  return {
    label, description: `${usage.calls} ${usage.calls === 1 ? 'call' : 'calls'}${note}`,
    children: [
      { label: `Input tokens: ${formatMetric(usage.input, usage.calls)}` },
      { label: `Output tokens: ${formatMetric(usage.output, usage.calls)}` },
      { label: `Cache read tokens: ${formatMetric(usage.cacheRead, usage.calls)}` },
      { label: `Cache write tokens: ${formatMetric(usage.cacheWrite, usage.calls)}` },
      { label: `Reported AI credits: ${formatMetric(usage.nanoAiu, usage.calls, true)}` },
    ],
  };
}

function callRow(call: UsageCall, sessionId: string, trace?: SdkTrace): Row {
  const metric = (value: number | null, credits = false) => formatMetric(
    { sum: value ?? 0, reported: value === null ? 0 : 1 }, 1, credits,
  );
  const time = call.completedAt === null ? 'time unavailable' : new Date(call.completedAt).toLocaleString();
  return {
    label: `${call.model?.slice(0, 120) ?? 'Model unavailable'}${call.compaction ? ' (compaction)' : call.agentId ? ' (subagent)' : ''}`,
    description: `${time} | ${metric(call.nanoAiu, true)} credits`,
    id: `call:${sessionId}:${call.id}`,
    children: [
      { label: `Completed: ${time}` },
      ...(trace ? [
        { label: `OTel trace: ${trace.traceId}` },
        { label: `Span: ${trace.spanId}`, description: `${trace.durationMs} ms` },
        ...(trace.parentSpanId ? [{ label: `Parent span: ${trace.parentSpanId}` }] : []),
      ] : []),
      { label: `Input tokens: ${metric(call.input)}` },
      { label: `Output tokens: ${metric(call.output)}` },
      { label: `Cache read tokens: ${metric(call.cacheRead)}` },
      { label: `Cache write tokens: ${metric(call.cacheWrite)}` },
      { label: `Reported AI credits: ${metric(call.nanoAiu, true)}` },
      { label: `Duration: ${call.durationMs === null ? 'unavailable' : `${call.durationMs.toLocaleString()} ms`}` },
      ...(call.tools ?? []).map(tool => ({
        label: `Tool: ${tool.name.slice(0, 120)}`,
        description: `${tool.success ? 'OK' : 'Error'} | ${tool.end - tool.start} ms`,
      })),
    ],
  };
}

function sessionRow(session: DiscoveredSession, usageReader: SdkUsageRepository, hasNativeTrace: (id: string) => Promise<boolean>,
  traces: SdkTraceReader): Row {
  const { id, source, latest, usageRecords, indexedRows, lastEvent, partial } = session;
  const activity = latest ? new Date(latest).toLocaleString() : 'Unknown time';
  const events = usageRecords === null ? 'No log' : `${usageRecords} usage records${partial ? ' (partial)' : ''}`;
  const index = indexedRows === null ? 'Index unavailable' : `${indexedRows} indexed rows`;
  const evidence: Row[] = [
    { label: `Session: ${id}` },
    { label: `Latest activity: ${activity}` },
    { label: `Last event: ${lastEvent ?? 'unavailable'}` },
    { label: events },
    { label: index },
  ];
  if (session.eventUsage) {
    const usage = session.eventUsage;
    const notes = [
      ...(partial ? ['partial log'] : []),
      ...(usage.skipped ? [`${usage.skipped} unverified`] : []),
      ...(usage.inherited ? [`${usage.inherited} inherited`] : []),
      ...(usage.duplicates ? [`${usage.duplicates} duplicate`] : []),
    ];
    evidence.push(usageRow('Event usage (verified records)', usage, notes.length ? `; ${notes.join(', ')} excluded or partial` : ''));
  }
  if (session.indexUsage) evidence.push(usageRow('Indexed usage (raw rows)', session.indexUsage, '; may include inherited or duplicate usage'));
  if (session.hasLifetimeUsage) evidence.push({ label: 'App reports lifetime usage' });
  return {
    id: `session:${id}`, label: `${source} ${id.slice(0, 8)}`,
    description: `${activity} | ${partial ? 'partial preview' : !usageRecords && indexedRows ? 'index only' : events}`,
    load: async () => {
      try {
        const usage = await usageReader.getSessionUsage(session);
        const eligibility = sdkUsageSpans(session, usage);
        const conflict = !eligibility.reason && await hasNativeTrace(id);
        const enabled = source === 'CLI' ? isCliEnabled() : isAppEnabled();
        const calls = usage.source === 'events' ? [...usage.calls].reverse() : usage.calls;
        const eligible = enabled && !eligibility.reason && !conflict;
        const status = eligible ? await traces.refresh() : undefined;
        const matches = eligible ? traces.match(id, calls) : undefined;
        return [
          { label: eligibility.reason ? `Tracker readiness: excluded — ${eligibility.reason}`
            : conflict ? 'Tracker readiness: excluded — overlaps native traces'
              : `Tracker readiness: eligible (source ${enabled ? 'enabled' : 'disabled'})` },
          ...usage.reasons.map(reason => ({ label: reason })),
          { label: 'Source evidence', description: `${usage.source}${usage.partial ? ' (partial)' : ''}`, children: evidence },
          ...(matches ? [{ label: `OTel: ${status}`, description: `${matches.size}/${calls.length} calls matched` }] : []),
          ...(calls.length ? [{
            label: 'Latest calls',
            description: `${Math.min(20, calls.length)} of ${calls.length}`,
            children: calls.slice(0, 20).map(call => callRow(call, id, matches?.get(call.id))),
          }] : []),
        ];
      } catch (error) {
        logger.warn('Session diagnostics: call accounting unavailable', error);
        return [{ label: 'Call accounting unavailable; check tracker output' }];
      }
    },
  };
}

export function registerSessionDiagnostics(hasNativeTrace: (id: string) => Promise<boolean>, traces: SdkTraceReader): vscode.Disposable {
  const discovery = new SessionDiscovery();
  const usageReader = new SdkUsageRepository(discovery);
  const changed = new vscode.EventEmitter<void>();
  let rows: Row[] = [];
  const view = vscode.window.createTreeView<Row>('copilotLiveCostTracker.sessionDiagnostics', {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getChildren: row => row ? row.load ? row.load() : row.children : rows,
      getTreeItem: row => ({
        id: row.id, label: row.label, description: row.description,
        tooltip: row.children?.map(child => child.label).join('\n') ?? row.label,
        collapsibleState: row.children || row.load ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      }),
    },
  });

  let running = false;
  let disposed = false;
  async function refresh(): Promise<void> {
    if (disposed || running || !view.visible) return;
    running = true;
    try {
      const { sessions, diagnostics } = await discovery.scan();
      if (disposed) return;
      const cli = sessions.filter(s => s.source === 'CLI').length;
      view.description = `${cli} CLI, ${sessions.length - cli} App`;
      view.message = 'Read-only. Only enabled sources with eligible event records contribute to totals.';
      rows = sessions.map(session => sessionRow(session, usageReader, hasNativeTrace, traces));
      if (!rows.length) rows.push({ label: 'No verified local CLI or App sessions found' });
      rows.push({
        id: 'coverage', label: 'Source diagnostics', description: new Date().toLocaleTimeString(),
        children: diagnostics.map(label => ({ label })),
      });
      changed.fire();
    } catch (error) {
      logger.error('CLI & App discovery failed', error);
      if (!disposed) view.message = 'Discovery failed. Check the tracker output and refresh.';
    } finally {
      running = false;
    }
  }

  void refresh();
  return vscode.Disposable.from(
    view, changed,
    view.onDidChangeVisibility(() => void refresh()),
    vscode.commands.registerCommand('copilotLiveCostTracker.refreshSessionDiagnostics', async () => {
      if (!view.visible) await vscode.commands.executeCommand('copilotLiveCostTracker.sessionDiagnostics.focus');
      await refresh();
    }),
    { dispose() { disposed = true; } },
  );
}
