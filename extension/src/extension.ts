import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { AgentTracesRepository } from './data/AgentTracesRepository.js';
import { CompositeSpanRepository } from './data/CompositeSpanRepository.js';
import { SessionDiscovery } from './data/SessionDiscovery.js';
import { SdkUsageRepository } from './data/SdkUsageRepository.js';
import { SdkTraceReader } from './data/SdkTraceReader.js';
import { SdkSpanRepository } from './data/SdkSpanRepository.js';
import { CompositeTitleResolver, CompositeTurnTextProvider } from './data/CompositeTitleResolver.js';
import { HarnessSessionRepository } from './data/HarnessSessionRepository.js';
import { HarnessTimelineRepository } from './data/HarnessTimelineRepository.js';
import { DebugLogsRepository } from './data/DebugLogsRepository.js';
import { StateRepository } from './data/StateRepository.js';
import { disposeWorker } from './data/sqlite.js';
import { PricingEngine } from './domain/PricingEngine.js';
import { CostCalculator } from './domain/CostCalculator.js';
import { Aggregator } from './domain/Aggregator.js';
import { CostTrackingService } from './services/CostTrackingService.js';
import { CostHistoryService } from './services/CostHistoryService.js';
import { BudgetAlertService } from './services/BudgetAlertService.js';
import { StatusBarController } from './presentation/StatusBarController.js';
import { SidebarWebviewProvider } from './presentation/SidebarWebviewProvider.js';
import { registerSessionDiagnostics } from './presentation/SessionDiagnosticsView.js';
import { DashboardPanel } from './presentation/DashboardPanel.js';
import { VsCodeNotifier } from './presentation/VsCodeNotifier.js';
import { getPollingInterval, getBudgetThresholds, getPricingOverrides, getCostDataSource, getHistoryEnabled, getHistoryRetentionDays, getHistoryScrapeInterval, isAgentHostEnabled, isCliEnabled, isAppEnabled, areHelperSessionsShown, getMissingOtelSettings, AGENT_HOST_OTEL_DB_SPAN_EXPORTER_SETTING, getSdkOtelFile, isSdkDiagnosticsEnabled } from './config.js';
import { createLogger } from './logger.js';

let _trackingService: CostTrackingService | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const log = createLogger();
  context.subscriptions.push(log);

  // Derive VS Code's `User` directory from this extension's global storage path
  // (`<User>/globalStorage/<ext-id>`). This works regardless of product flavour
  // (Stable/Insiders/VSCodium) and portable installs, rather than assuming `Code`.
  const userDir = path.dirname(path.dirname(context.globalStorageUri.fsPath));

  // --- Data Layer ---
  const chatSpanRepo = new AgentTracesRepository(userDir);
  const harnessSpanRepo = AgentTracesRepository.forAgentHost(userDir);
  // Built-in Copilot Chat and Copilot harness traces, read as one source.
  const harnessSessions = new HarnessSessionRepository();
  // Per-call token story of harness sessions, read from the same events.jsonl logs.
  const harnessTimelines = new HarnessTimelineRepository();
  const sdkDiscovery = new SessionDiscovery(undefined, false);
  const sdkUsage = new SdkUsageRepository(sdkDiscovery);
  const hasNativeTrace = async (id: string): Promise<boolean> =>
    await chatSpanRepo.hasChatSession(id) || await harnessSpanRepo.hasChatSession(id);
  const cliSpanRepo = new SdkSpanRepository('CLI', sdkDiscovery, sdkUsage, undefined, hasNativeTrace);
  const appSpanRepo = new SdkSpanRepository('App', sdkDiscovery, sdkUsage, undefined, hasNativeTrace);
  const sdkSources = [
    { name: 'Copilot CLI', repo: cliSpanRepo, enabled: isCliEnabled },
    { name: 'Copilot App', repo: appSpanRepo, enabled: isAppEnabled },
  ];
  const sdkSpanRepo = new CompositeSpanRepository(sdkSources);
  const spanRepo = new CompositeSpanRepository([
    { name: 'Copilot Chat', repo: chatSpanRepo, enabled: () => true },
    { name: 'Copilot harness', repo: harnessSpanRepo, enabled: isAgentHostEnabled, labels: harnessSessions },
    ...sdkSources,
  ]);
  const debugLogsRepo = new DebugLogsRepository(userDir);
  // Resolve title sources from the same User directory as the other Copilot DBs.
  const workspaceStorageRoot = path.join(userDir, 'workspaceStorage');
  const stateRepo = new StateRepository(workspaceStorageRoot, userDir);
  const titleResolver = new CompositeTitleResolver([
    { resolver: stateRepo, enabled: () => true },
    { resolver: harnessSessions, enabled: () => isAgentHostEnabled() || isCliEnabled() || isAppEnabled() },
  ]);
  const turnTexts = new CompositeTurnTextProvider([
    { provider: stateRepo, enabled: () => true },
    { provider: harnessSessions, enabled: isAgentHostEnabled },
  ]);

  // --- Domain Layer ---
  const pricingEngine = new PricingEngine(getPricingOverrides());
  const costCalculator = new CostCalculator(pricingEngine);
  const aggregator = new Aggregator(costCalculator);

  // --- Services ---
  const trackingService = new CostTrackingService(
    spanRepo,
    titleResolver,
    aggregator,
    getPollingInterval,
    debugLogsRepo,
    getCostDataSource,
    spanRepo, // Trace repositories also provide per-turn labels
    spanRepo, // ...and tool/function call spans
    turnTexts, // ...and full per-turn prompt/response text (session-store.db, harness events.jsonl)
    // Per-call assistant text. Independent of `costDataSource` — this is display
    // text, not cost data, so the agent-traces-only setting must not suppress it.
    debugLogsRepo,
    spanRepo // ...and compaction summaries, which only trace DBs record
  );
  _trackingService = trackingService;
  let traces = new SdkTraceReader(getSdkOtelFile());
  trackingService.setSdkSpanRepository(sdkSpanRepo, harnessSessions, () => traces);
  trackingService.setHelperSessionFilter(harnessSessions, areHelperSessionsShown);

  const budgetService = new BudgetAlertService(getBudgetThresholds, new VsCodeNotifier());

  // --- Cost History (file-based persistence) ---
  if (getHistoryEnabled()) {
    const historyService = new CostHistoryService(
      context.globalStorageUri.fsPath,
      getHistoryRetentionDays,
      source => source === 'cli' ? isCliEnabled() : isAppEnabled(),
      async id => sdkDiscovery.canRestore(id) && !await hasNativeTrace(id)
    );
    trackingService.setHistoryService(historyService, getHistoryScrapeInterval(), getHistoryRetentionDays);
    // Check if a day rollover happened while extension was inactive
    historyService.checkRollup();
    // Prune old history files on activation
    historyService.prune();
    // Durable backfill from the agent-traces.db window still on disk runs inside
    // start(), once the first poll has painted.
  }

  // --- Presentation ---
  const statusBar = new StatusBarController();
  let diagnostics: vscode.Disposable | undefined;
  function updateDiagnostics(): void {
    diagnostics?.dispose();
    diagnostics = isSdkDiagnosticsEnabled() ? registerSessionDiagnostics(hasNativeTrace, traces) : undefined;
  }
  updateDiagnostics();
  context.subscriptions.push({ dispose: () => diagnostics?.dispose() });
  const sidebarProvider = new SidebarWebviewProvider(context.extensionUri);
  sidebarProvider.setSessionDetailHandler((sessionId) => trackingService.getSessionDetail(sessionId));
  sidebarProvider.setRangeSummaryHandler((preset) => trackingService.getRangeSummary(preset));

  // Register the webview provider
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SidebarWebviewProvider.viewType,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );

  // --- Wiring: tracking → budget → UI updates ---
  trackingService.onDidUpdate((data) => {
    const budgetState = budgetService.evaluate(data);
    statusBar.update(data, budgetState);
    sidebarProvider.updateData(data, budgetState);
    DashboardPanel.updateIfOpen(data, budgetState);
  });

  // --- Commands ---
  context.subscriptions.push(
    vscode.commands.registerCommand('copilotLiveCostTracker.refresh', () => {
      trackingService.refresh();
    }),
    vscode.commands.registerCommand('copilotLiveCostTracker.resetSession', () => {
      trackingService.resetSession();
      budgetService.resetAlerts();
    }),
    vscode.commands.registerCommand('copilotLiveCostTracker.openDashboard', (args?: unknown) => {
      const panel = DashboardPanel.createOrShow(context.extensionUri);
      panel.setRangeSummaryHandler((preset) => trackingService.getRangeSummary(preset));
      panel.setSessionTurnsHandler((sessionId, withResponses) => trackingService.getSessionTurns(sessionId, withResponses));
      panel.setCompactionSummaryHandler((spanId) => trackingService.getCompactionSummary(spanId));
      panel.setSessionTimelineHandler(sessionId => trackingService.getSessionTimeline(sessionId, harnessTimelines));
      const data = trackingService.getLastData();
      if (data) {
        panel.update(data, budgetService.evaluate(data));
      }
      const sessionId = (args as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        const traceId = (args as { traceId?: unknown }).traceId;
        panel.revealSessionModal(sessionId, typeof traceId === 'string' ? traceId : undefined);
      }
    }),
    vscode.commands.registerCommand('copilotLiveCostTracker.openSettings', () => {
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'copilotLiveCostTracker'
      );
    }),
    vscode.commands.registerCommand('copilotLiveCostTracker.enableOtel', () => {
      void enableOtelDbSpanExporter();
    })
  );

  // --- OpenTelemetry prerequisite check ---
  // The trace DBs are only written when Copilot's OTel DB span exporters are
  // enabled. Without them there is no data source, so prompt the user once.
  void ensureOtelDbSpanExporterEnabled(userDir);

  // --- Configuration change listener ---
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('copilotLiveCostTracker.sdk')) {
        traces = new SdkTraceReader(getSdkOtelFile());
        updateDiagnostics();
      }
      if (e.affectsConfiguration('copilotLiveCostTracker')) {
        pricingEngine.setOverrides(getPricingOverrides());
        trackingService.setScrapeInterval(getHistoryScrapeInterval());
        trackingService.onConfigurationChanged();
      }
      // Re-arm the alert debounce when notifications are toggled, so enabling
      // them mid-session still surfaces an already-breached threshold instead of
      // it being swallowed as "already fired" while popups were suppressed.
      if (e.affectsConfiguration('copilotLiveCostTracker.budget.notifications.enabled')) {
        budgetService.resetAlerts();
      }
    })
  );

  // --- Start polling ---
  trackingService.start();

  // --- Disposables ---
  context.subscriptions.push(
    trackingService,
    budgetService,
    statusBar,
    sidebarProvider,
    spanRepo,
    debugLogsRepo,
    titleResolver
  );
}

/**
 * Prompt for any trace exporter that is off: Copilot Chat's always, the Agent
 * Host's only once the harness has been used (its registry exists), so Chat-only
 * users are not nagged about a feature they do not use.
 */
async function ensureOtelDbSpanExporterEnabled(userDir: string): Promise<void> {
  const harnessUsed = fs.existsSync(path.join(userDir, 'globalStorage', 'agent-host.db'));
  const missing = getMissingOtelSettings(isAgentHostEnabled() && harnessUsed);
  if (missing.length === 0) return;

  const enable = 'Enable';
  const openSetting = 'Open Setting';
  const settings = missing.map(s => `"${s}"`).join(' and ');
  const choice = await vscode.window.showWarningMessage(
    'Tracking VS Code Chat and Agents requires OpenTelemetry tracing. CLI and App tracking does not. ' +
      `Enable ${settings} so Copilot writes its trace database${missing.length > 1 ? 's' : ''}.`,
    enable,
    openSetting
  );

  if (choice === enable) {
    await enableOtelDbSpanExporter();
  } else if (choice === openSetting) {
    void vscode.commands.executeCommand('workbench.action.openSettings', missing[0]);
  }
}

/**
 * Enable the trace exporters globally (the Agent Host's too while harness
 * tracking is on) and confirm to the user.
 */
async function enableOtelDbSpanExporter(): Promise<void> {
  const missing = getMissingOtelSettings(isAgentHostEnabled());
  const config = vscode.workspace.getConfiguration();
  for (const setting of missing) {
    await config.update(setting, true, vscode.ConfigurationTarget.Global);
  }
  const harnessNote = missing.includes(AGENT_HOST_OTEL_DB_SPAN_EXPORTER_SETTING)
    ? ' Restart VS Code so Copilot harness (Agents view) sessions are captured too.'
    : '';
  void vscode.window.showInformationMessage(
    'OpenTelemetry tracing enabled. Run a Copilot Chat session to start capturing token usage.' + harnessNote
  );
}

export async function deactivate(): Promise<void> {
  // Flush history before shutdown
  if (_trackingService) {
    await _trackingService.flushHistory();
  }
  disposeWorker();
}
