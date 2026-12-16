# Architecture

This document gives contributors a map of the codebase. The extension lives in
[`extension/`](extension); the rest of the repo holds developer tooling
(`tools/`) and research notes (`docs/`).

## Layered design

The code follows a layered architecture with a strict **dependency rule**:
dependencies point inward, and the `domain` layer never imports the `vscode`
API. The `vscode` runtime is injected from the composition root so the core
logic stays unit-testable in plain Node.

```mermaid
flowchart TD
  EXT[extension.ts<br/>composition root] --> PRES[presentation]
  EXT --> SVC[services]
  EXT --> DATA[data]
  PRES --> DOMAIN[domain]
  SVC --> DOMAIN
  DATA -.implements ports.-> DOMAIN
  SVC -.depends on ports.-> DATA
```

| Layer          | Folder                  | Responsibility                                                        | May import `vscode`? |
| -------------- | ----------------------- | -------------------------------------------------------------------- | -------------------- |
| `domain`       | `src/domain`            | Pure types and logic: pricing, cost math, aggregation, filters       | No                   |
| `data`         | `src/data`              | Read SQLite / JSON sources behind interfaces (ports)                  | No (filesystem only) |
| `services`     | `src/services`          | Orchestration: polling lifecycle, history persistence, budget alerts | Only via interfaces  |
| `presentation` | `src/presentation`      | VS Code surfaces: sidebar webview, status bar, notifications         | Yes                  |
| composition    | `src/extension.ts`      | Resolve paths, construct, wire, and dispose everything               | Yes                  |

## Key abstractions (Dependency Inversion)

Services depend on interfaces, not concrete classes. The implementations are
chosen and injected in `extension.ts`:

- `ISpanRepository` (`data/interfaces.ts`) — fetch cost spans.
  Implemented by `AgentTracesRepository` (primary) and `DebugLogsRepository` (fallback).
- `ITurnLabelProvider` (`data/interfaces.ts`) — resolve per-turn labels.
  Implemented by `AgentTracesRepository` only; injected separately so the
  debug-logs fallback is never forced to provide it.
- `ISessionTitleResolver` (`data/interfaces.ts`) — resolve chat session titles
  and workspaces. Implemented by `StateRepository`.
- `INotifier` (`services/INotifier.ts`) — user-facing warnings/errors.
  Implemented by `VsCodeNotifier` in the presentation layer, so
  `BudgetAlertService` never touches the `vscode` API directly.

Adding a new model's pricing is an Open/Closed change: edit
`domain/pricing-data.ts`, not the resolution logic in `domain/PricingEngine.ts`.

## Data flow (one poll cycle)

1. `CostTrackingService.poll()` runs on a timer (re-entrancy guarded).
2. It reads spans from `AgentTracesRepository`; if `costDataSource` is
   `with-fallback` and traces are unavailable, it backfills from
   `DebugLogsRepository`.
3. `Aggregator` turns spans into a `DashboardData` snapshot, pricing each model
   via `CostCalculator` + `PricingEngine` (unknown models are flagged
   `estimated`/`unpriced`).
4. The service fires `onDidUpdate`, which fans out to:
   - `BudgetAlertService.evaluate()` → threshold notifications + budget state,
   - `StatusBarController.update()`,
   - `SidebarWebviewProvider.updateData()`.
5. Periodically, `CostHistoryService` scrapes the snapshot to disk so data
   survives `agent-traces.db` resets.

The independently switchable CLI and desktop App sources default on and share `SessionDiscovery` and
`SdkUsageRepository`. `SdkSpanRepository` adapts complete, owned event calls to
the aggregator, rejecting native trace overlaps. The SDK index corroborates
usage but is never a second ledger. Detail reads target one session and
share in-flight accounting reads by revision. SDK snapshots are stored in `cost-history/sdk.json` separately
from the monotonic Chat/harness files. Range reads combine disjoint daily
totals, preferring live SDK data over archived sessions and respecting toggles.
`SdkTraceReader` runs only on demand for eligible CLI/App details and opt-in
diagnostics. Its bounded JSONL cursor supplies trace metadata by session and request ID,
never spans to the accounting pipeline or payloads to history.
`SdkToolEvents` joins execution metadata to the requesting usage record by
tool and API call IDs. Explicit ownership takes precedence over time-based
tool attribution; no tool payloads are retained.

## Reading native SQLite

`better-sqlite3` is a native module compiled against Node's ABI, which differs
from the Electron ABI used by VS Code. To avoid ABI mismatches, the databases
are read in a **child process** (`data/db-worker.js`) launched with the system
Node.js. `data/sqlite.ts` owns that process: it spawns the worker, waits for a
readiness handshake (with a startup timeout), and exchanges requests over an
NDJSON protocol on stdin/stdout.

## Path resolution

No storage path is hardcoded. `extension.ts` derives VS Code's `User` directory
from `context.globalStorageUri` (`<User>/globalStorage/<ext-id>`), so the
correct location is found across OSes and product flavours (Stable, Insiders,
VSCodium, portable). Session ids that flow into filesystem paths are validated
by `data/identifiers.ts` to prevent path traversal.

## Token story

Harness, CLI and App session modals can show a per-call chart built from
`events.jsonl`, separate from the span pipeline above. CLI and App stories
are shown only when their logged and total cost match verified usage.

- `domain/SessionTimelineBuilder.ts` turns log events into a `SessionTimeline`
  (`domain/sessionTimeline.ts`). It takes one event at a time and has no I/O.
- `data/HarnessTimelineRepository.ts` keeps a builder per session (a small
  LRU) and reads only the bytes appended since the last request.
- `presentation/DashboardPanel.ts` answers the webview's `sessionTimeline`
  request. It replies `unchanged` when the webview already has the current
  signature.
- `webview/sessionStory/`:
  - `layout.ts` holds the pure geometry and is unit-tested.
  - `render.ts` draws the SVG and its tooltips as strings.
  - `interactions.ts` is one delegated hover and click handler.

Accounting rules, all in integer nano-AIU (USD = nano × 1e‑11):

- **Calls.** One call per main-agent `session.usage_record`, deduplicated on
  `accounting.usageId`. Records whose event carries an `agentId` are subagent calls.
  Their cost, like a compaction's, is added to the next main call; cost after
  the last main call is *pending* and still counted in the total.
- **Forks.** Calls before the last `session.info` "Forked from…" event are
  copies of the parent's. They are drawn on request and left out of every total.
- **Outside cost.** When Copilot's running total (`session.usage_checkpoint`)
  is above the logged calls, the difference is counted as *cost outside the
  log*. The total then follows Copilot's own figure.
- **Cache expiry.** A call starts after the previous call's
  `cacheExpiresAt`. Its extra cost is estimated from the prefix written again.
- **Mode switch verdict.** Judged on the first call after the switch:
  - *expired* when the cache had expired;
  - *rebuilt* when Copilot rebuilt the prompt at the switch
    (`instruction.update_delivery` `fullRebuild`, or `instruction.update`
    `mode-state`) and under 80 % of the previous input was read from cache;
  - *kept* otherwise.

## Testing

Unit tests use [Vitest](https://vitest.dev). `vitest.config.ts` aliases the
`vscode` import to `test/mocks/vscode.ts`, so domain and service code can be
tested without the extension host. Run `npm test` (or `npm run test:coverage`)
from `extension/`.

SDK tests share synthetic session logs and temporary SQLite databases via
`test/fixtures/sdkSessions.ts`. Discovery tests cover client ownership, usage
tests cover reconciliation, and span tests cover eligibility and the adapter.
