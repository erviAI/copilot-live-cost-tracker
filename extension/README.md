# Copilot Live Cost & Token Tracker

**Know exactly what GitHub Copilot is costing you — every token, every prompt, every tool call — live in your status bar as you work.**

Copilot bills by tokens and credits, but VS Code never shows you *where* it goes. This extension does: a real-time gauge in your status bar, a multi-tab dashboard that breaks spend down by model, by prompt, and by token type, and budget alerts before you blow past your limit. Every figure is computed **100% locally** — no account login, no telemetry, no data ever leaves your machine.

![VS Code](https://img.shields.io/badge/VS%20Code-1.146+-blue) ![License](https://img.shields.io/badge/license-MIT-green) [![CI](https://github.com/erviAI/copilot-live-cost-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/erviAI/copilot-live-cost-tracker/actions/workflows/ci.yml)

## Why you'll want it

- 🔬 **Total token transparency** — fresh input, **cache read**, **cache write**, and output tokens are tracked and priced separately, never lumped into one opaque number.
- 🔍 **Drill all the way down** — from a session, to a single prompt, to the model calls and tool calls inside it.
- 💸 **No more surprise bills** — watch session, daily, and weekly spend update live while you chat.
- 🚦 **Stop before you overspend** — color-coded warnings and notifications at thresholds you set.
- 🔒 **Truly private** — reads only local Copilot data; nothing is uploaded, ever.

## Features

### 🔬 Transparent token & pricing breakdown

Copilot's cost isn't one number — it's different token types billed at very different rates, and this extension keeps them separate:

- **Fresh input**, **cache read**, **cache write**, and **output** tokens are each tracked and priced independently — so you can see how much of your bill is cache-write overhead versus real output.
- All rates are **USD per 1M tokens**, visible and overridable. Nothing is hidden behind a black box, and models we can't price are clearly badged rather than silently dropped.

### 🔍 Drill down from session to tool call

- **Session view** — recent chat sessions, each with its own running cost and turn count.
- **Per-prompt breakdown** — expand a session to see the cost of every individual user prompt.
- **Inside a prompt** — open any prompt to inspect its model calls, **tool calls** (arguments, results, errors), and subagent activity, each with its own token and cost contribution.
- One click on the status bar or a session row jumps straight to the relevant detail.

### 📊 Multi-tab dashboard

A live dashboard in the Activity Bar sidebar (plus a full-window panel), refreshed automatically as you work:

- **Activity tab** — token cards for fresh input / cache read / cache write / output, plus a cost-per-prompt table grouped by session.
- **Cost tab** — KPI cards (Today, This Week, selected range, context weight) and a cost-history **line chart**.
- **Models tab** — a **doughnut chart** and table breaking spend down per model.
- A **7 / 30 / 90-day** range selector drives every card, chart, and table.

### 🧮 Status bar gauge

- Always-visible readout of **session cost**, **today's cost**, and current **context weight**.
- Hover for the full picture: session / daily / weekly spend, model turn counts, today's token split, and optional conversion to your local currency.
- The background turns yellow at your warning threshold and red at your limit.

### 🚦 Budget alerts

- Warning and limit thresholds for **session**, **daily**, and **weekly** spending.
- A VS Code notification fires the moment a threshold is crossed — once per threshold, re-arming only after spend drops back below it.

### 🕑 Session history that survives resets

- Automatically detects your current chat session and summarizes recent ones.
- View the last 7, 30, or 90 days in the dashboard, with daily cost buckets.
- Daily aggregates are saved to disk, so your history survives Copilot database resets — with configurable retention (7–365 days, default 90).

### 🎯 Accurate model pricing

- Built-in pricing for current Claude (Opus, Sonnet, Haiku), the GPT-5 family, Gemini, and more.
- Fuzzy name matching handles version suffixes and brand-new releases automatically, falling back to the closest known sibling. Anything inferred or unknown is badged (see [Reading the dashboard](#reading-the-dashboard)).
- Add your own rates for custom or unlisted models via [pricing overrides](#custom-pricing-overrides).

### 🔒 Private & portable

- Works across VS Code, VS Code Insiders, VSCodium, and portable installs on macOS, Windows, and Linux — the storage location is resolved automatically, with nothing to configure.

## Requirements

- **VS Code 1.146 or later** — including Insiders, VSCodium, and portable installs
- GitHub Copilot Chat for VS Code usage, or local GitHub Copilot CLI / desktop App sessions
- **Node.js 24 on your PATH** — the extension reads `agent-traces.db` through a background worker that runs your host's **system Node.js**, *not* the runtime bundled with VS Code. Node 24 (the version the native SQLite binding is built for) must be installed and on `PATH`.
- **For VS Code Chat and Agents only:** enable OpenTelemetry tracing with **Copilot Live Cost & Token Tracker: Enable OpenTelemetry Tracing**. The command enables Chat tracing and, while `agentHost.enabled` is on, harness tracing. CLI and App usage does not require an exporter.

## Installation

### From the Marketplace

1. Open VS Code
2. Go to the Extensions view (`Ctrl+Shift+X` / `Cmd+Shift+X`)
3. Search for **"Copilot Live Cost & Token Tracker"**
4. Click **Install**

### From VSIX

1. Download the `.vsix` file from [Releases](https://github.com/erviAI/copilot-live-cost-tracker/releases)
2. In VS Code, open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`)
3. Run **Extensions: Install from VSIX…**
4. Select the downloaded file

## How to Use

1. **Install the extension** — it activates automatically when VS Code starts
2. **Open the sidebar** — click the Copilot Cost icon in the Activity Bar (left side)
3. **Use Copilot as normal** — the dashboard updates every 10 seconds (configurable)
4. **Monitor the status bar** — session and daily cost are always visible at the bottom

### Reading the dashboard

Switch between the **Activity**, **Cost**, and **Models** tabs, and use the **7 / 30 / 90-day** selector to set the range for every card, chart, and table.

To drill down, expand a session to see its individual prompts, then open a prompt to inspect its model calls, tool calls (arguments, results, errors), and subagent activity — each with its own token and cost contribution.

Each session is badged with where it ran: **local** for built-in Copilot Chat, **harness** for [Copilot harness sessions](#copilot-harness-sessions), or **CLI** / **App** for enabled local SDK sessions.

Per-model rows may carry a small badge:

- **estimated** (`~est` on the Models tab) — the model wasn't in the built-in pricing table, so its rate was inferred from a related model family or an older version of the same model (e.g. `claude-opus-5-6` priced as `claude-opus-5`). The cost is approximate.
- **unpriced** — no pricing could be resolved at all, so the model's tokens are shown but contribute `$0` to totals. Add a [custom pricing override](#custom-pricing-overrides) to price it.

Next to the estimated cost, the sidebar and dashboard also show **Copilot reported** — the AI credits Copilot recorded on each model call (1 credit = $0.01). It's marked **partial** when some priced calls in the period carried no credit data.

**Tok/s** (per model call and per model in a session) is output tokens divided by the call's duration, so it includes time to first token and reasoning. It is left blank when it can't be measured exactly — when a tool (such as a terminal command) ran during the call, or tool data is unavailable.

### Commands

| Command | Description |
|---------|-------------|
| `Copilot Live Cost & Token Tracker: Refresh Cost Data` | Force an immediate data refresh |
| `Copilot Live Cost & Token Tracker: Refresh CLI & App Diagnostics` | Open or refresh local session diagnostics (only when enabled) |
| `Copilot Live Cost & Token Tracker: Reset Session Tracking` | Reset the current session counter and budget alerts |
| `Copilot Live Cost & Token Tracker: Open Dashboard` | Open the full-window dashboard |
| `Copilot Live Cost & Token Tracker: Open Settings` | Jump to extension settings |
| `Copilot Live Cost & Token Tracker: Enable OpenTelemetry Tracing` | Turn on the Copilot settings that populate the data sources (Chat, and the Copilot harness while `agentHost.enabled` is on) |

### CLI and desktop App sessions

**CLI and App tracking are on by default.** Eligible local usage, including
existing sessions, contributes to live totals, session lists, budget alerts and
range views. Set `copilotLiveCostTracker.cli.enabled` or
`copilotLiveCostTracker.app.enabled` to `false` in User Settings to exclude that
source. These are machine settings: a workspace cannot opt you back in.
The tracker reads the shared local Copilot home, not just the open project.
Sessions outside VS Code can therefore trigger budget alerts.
With history enabled, the tracker saves
daily CLI and App summaries separately from Chat and harness history. Live logs
take precedence, including corrections. Past days can use saved summaries after
logs disappear. Disabling a source hides its history without deleting it.
Today's costs and budget alerts use live records only.

Open a CLI or App session to see model calls grouped by interaction. Prompt and
response text is shown only for matching interaction IDs. Calls without a match
remain visible as usage. The token story appears when its reported cost agrees
with verified usage. The tracker does not save SDK prompts or responses in history.

Completed tools are linked to their requesting call without retaining arguments
or results. A tool's cost is a share of the model call, not an extra charge.
A compaction can label an existing call or be a separate summary request.
Separate requests require a matching index row and consistent session totals.
Missing reasoning counts are shown as unavailable.

For optional trace details, set `copilotLiveCostTracker.sdk.otelFile` to an
absolute local JSONL export path, or let VS Code inherit `COPILOT_OTEL_FILE_EXPORTER_PATH`.
Open a session in **Activity** and expand a matched call or tool to see native
trace IDs, parent spans and duration. The reader starts with the latest 8 MiB,
so older calls may have no matching trace. It keeps only selected metadata in
memory and never enables an exporter or content capture. Trace details do not
change costs, budgets or saved history.

#### Troubleshooting missing sessions

**CLI & App Diagnostics** is off by default. Set
`copilotLiveCostTracker.sdk.diagnostics.enabled` to `true` in User Settings to
show the sidebar view. Opening or refreshing it inspects local metadata and
usage even for disabled sources, without changing totals. Expand a session
for **Tracker readiness**, exclusion reasons and up to 20 recent calls.
**Source evidence** compares the log preview (latest 4 MiB) and raw index.
Never sum them: they can represent the same calls.

Full accounting reads are limited to 32 MiB and 10,000 calls. Incomplete logs,
unresolved compactions and index-only sessions are excluded. The tracker also
excludes conflicting reports for the same usage ID or different complete credit
totals for equal call counts. Missing indexed credits do not count as zero. Even when an
older index total matches the session checkpoint, individual rows may be
inherited. A resumed session can appear before its index catches up when
the verified event total agrees with the checkpoint.

### Configuration

All settings are under `copilotLiveCostTracker.*` in VS Code Settings:

| Setting | Default | Description |
|---------|---------|-------------|
| `pollingInterval` | `10` | Seconds between data refreshes |
| `budget.session.warning` | `$5` | Session cost yellow threshold |
| `budget.session.limit` | `$8` | Session cost red threshold |
| `budget.daily.warning` | `$20` | Daily cost yellow threshold |
| `budget.daily.limit` | `$50` | Daily cost red threshold |
| `budget.weekly.warning` | `$25` | Weekly cost yellow threshold |
| `budget.weekly.limit` | `$50` | Weekly cost red threshold |
| `budget.notifications.enabled` | `false` | Show popup notifications when a threshold is crossed. Off by default — status bar and dashboard indicators still change color either way |
| `pricingOverrides` | `{}` | Custom model pricing (per 1M tokens) — see example below |
| `costDataSource` | `agent-traces-only` | Data source strategy: `agent-traces-only` (recommended) or `with-fallback` (use debug logs when `agent-traces.db` is unavailable; cache-write data is then missing) |
| `agentHost.enabled` | `true` | Include Copilot harness sessions (VS Code Agents view) — see [Copilot harness sessions](#copilot-harness-sessions) |
| `agentHost.showHelperSessions` | `false` | List the Agent Host's background helper conversations as sessions |
| `cli.enabled` | `true` | Include verified local CLI event usage |
| `app.enabled` | `true` | Include verified local App event usage |
| `sdk.otelFile` | Empty | Optional local CLI/App trace export for session details |
| `sdk.diagnostics.enabled` | `false` | Show read-only CLI & App Diagnostics |
| `history.enabled` | `true` | Persist daily aggregates to disk |
| `history.retentionDays` | `90` | Days to keep history files |
| `history.scrapeInterval` | `30` | Poll cycles between history writes (30 cycles ≈ 5 min at the default 10s polling) |
| `displayCurrency.code` | `""` | ISO currency code to show on hover (e.g. `NOK`, `EUR`). Leave empty to disable |
| `displayCurrency.rate` | `1` | Exchange rate: 1 USD = X units of your display currency |

Numeric settings are clamped to safe ranges, so an out-of-range value falls back to a sensible default rather than breaking polling.

### Custom pricing overrides

Use `pricingOverrides` to price new or custom models. Keys are model-name patterns; rates are **USD per 1 million tokens**. Entries that don't match this shape are ignored.

```jsonc
"copilotLiveCostTracker.pricingOverrides": {
  "my-custom-model": {
    "input": 3.0,      // required: fresh input tokens
    "output": 15.0,    // required: output tokens
    "cached": 0.3,     // required: cache-read tokens
    "cacheWrite": 3.75 // optional: cache-write tokens
  }
}
```

## Data Sources

The extension reads from local Copilot files in VS Code's user storage and
`COPILOT_HOME` (default `~/.copilot`). The
location is resolved automatically per product flavour and OS (no path is
hardcoded):

| Source | Data | Notes |
|--------|------|-------|
| `agent-traces.db` | Token counts, model, timing, cache read/write | Primary source (recommended) |
| `agent-host-traces.db` | Same, for Copilot harness sessions | See [Copilot harness sessions](#copilot-harness-sessions) |
| Debug logs (`main.jsonl`) | Token counts, model, timing | Fallback; no cache-write data |
| `session-store.db` | Session metadata and SDK usage index | Names, timestamps, branches and accounting checks |
| `workspace.yaml`, `data.db` | Client and local App metadata | Distinguishes CLI, local App and imported sessions |
| `events.jsonl` | Owned SDK calls, interactions, tool and compaction events | Primary source for CLI/App usage |
| `state.vscdb` | Chat session titles | User-visible conversation names |

### Copilot harness sessions

Sessions run through the Copilot harness (VS Code's **Agents** view / Agent Host)
are recorded separately from built-in Copilot Chat. They are merged into the
same totals, status bar, budgets, and session lists, tagged with a **harness**
badge (built-in Chat sessions show **local**). To capture them, enable VS Code's Agent Host trace exporter:

```jsonc
"chat.agentHost.otel.dbSpanExporter.enabled": true
```

**Enable OpenTelemetry Tracing** sets it for you, and once you have used the
Agents view the extension prompts if it is off. Restart VS Code so the Agent
Host picks the setting up. The extension then reads:

| File | Data |
|------|------|
| `<VS Code user data>/agent-host/otel/agent-host-traces.db` (e.g. `%APPDATA%\Code\agent-host\otel\`) | Model calls, tokens, cache read/write, tool calls |
| `~/.copilot/session-store.db` (or `$COPILOT_HOME`) | Session titles and repository |
| `~/.copilot/session-state/<session-id>/events.jsonl` | Prompt and response text for each per-prompt row, and the [token story](#token-story) |

Set `copilotLiveCostTracker.agentHost.enabled` to `false` to exclude them.

The Agent Host also makes its own short background calls (for example one free
`gpt-4o-mini` call), each recorded as a separate conversation. These are left
out of session lists: a harness session counts as such a helper when it has no
`events.jsonl` and Copilot reported 0 AI credits for every call. Their tokens
still count in totals and the per-model breakdown. Set
`copilotLiveCostTracker.agentHost.showHelperSessions` to `true` to list them.
A harness session's cost is broken down per prompt: model calls are grouped by
the prompt (interaction) that triggered them, and tool calls by the prompt
running when they started.

#### Token story

Opening a harness session also shows a **Token story** chart, read from the
session's `events.jsonl`. It has one bar per model call:

- Each bar is the prompt that was sent, split into cache read, cache write and
  uncached input.
- A line shows the running cost, from the AI credits Copilot reported.
- Markers show prompts, mode and model switches, compactions and cache expiries.
- A lane shows subagent runs.
- A strip shows how long Copilot waited before each call, against the prompt
  cache's lifetime.

Hover a bar for its details, or click it to open the prompt it belongs to.
The chart fits the whole session by default. For long sessions, zoom in with
**+** / **−** or Ctrl+wheel (Cmd+wheel on macOS) and scroll sideways; the axes
stay in place, and **Fit** goes back to the overview.

Below the chart, **Where the money went** splits the total by what was paid
for: cache writes, cache reads, output, uncached input, compaction summaries,
subagents and cost outside the log, with the average agent call underneath.
Beside it, **Why the cache was written** says why each call wrote to
the cache: the context grew, a compaction or a cache expiry forced a rewrite,
the prompt was rebuilt, or the session started. For expiries it estimates how
much more the rewrite cost than reading the cache back. Hover a key for its
token count and rate.

The tiles count agent calls and prompts as the log records them, so they can
differ from the header line, which reads the trace database:

- Messages sent while Copilot was still working on a turn are counted
  separately ("sent while working"), as the header does.
- Compaction summary calls are listed separately from agent calls.
- A compaction that was cancelled is drawn as a faint dotted line. It does not
  count as a compaction, but its cost is still included.

The chart covers everything in the log, including calls the trace database has
already dropped. Its total can therefore be higher than the session's
**Copilot reported** figure. A forked session counts only its own calls; a
button shows the parent's calls greyed out. Built-in Chat sessions have no
`events.jsonl` and show no chart.

## Known Limitations

- Cache-write token data is available from native traces and verified SDK usage, not debug logs
- Pricing for very new or custom models may require manual overrides
- Cost figures are estimates based on public API pricing — actual billing may differ

## Troubleshooting

**The dashboard says no data is available.**
Cost tracking reads `agent-traces.db`, which Copilot Chat only writes when its
OpenTelemetry tracing is enabled. Run **Copilot Live Cost & Token Tracker: Enable
OpenTelemetry Tracing** (or enable
`github.copilot.chat.otel.dbSpanExporter.enabled` yourself, plus
`chat.agentHost.otel.dbSpanExporter.enabled` for Copilot harness sessions), run a Copilot Chat
session, and restart VS Code if the file still isn't created. Until then, you can
set `copilotLiveCostTracker.costDataSource` to `with-fallback` to estimate from
debug logs (cache-write data will be missing).

**A model shows as `unpriced` or `estimated`.**
This is expected for brand-new or custom models. Add a
[pricing override](#custom-pricing-overrides) to price it accurately.

**Nothing updates / errors in the logs.**
The extension reads the SQLite databases through a background worker that uses
your system Node.js. Check the **"Copilot Live Cost & Token Tracker"** output
channel for details, then use **Copilot Live Cost & Token Tracker: Refresh Cost
Data** to retry.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](../CONTRIBUTING.md) for the full
development workflow, build and test scripts, and guidelines.

## License

[MIT](LICENSE) © erviAI
