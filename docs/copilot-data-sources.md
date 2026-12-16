# Copilot Data Sources

This repo studies how GitHub Copilot persists per-session telemetry and conversation state. Copilot writes to **multiple stores in parallel**; understanding which one holds what is the key to extracting accurate usage data.
> **Note on paths:** the file locations below are shown for Windows + VS Code
> Stable (`%APPDATA%\Code\User\...`) for readability. The extension does **not**
> hardcode this — it derives VS Code's `User` directory from its own global
> storage path, so the same logic resolves the correct location on macOS/Linux
> and for Insiders, VSCodium, and portable installs. Substitute your product's
> user-data directory for `Code\User` accordingly.
## TL;DR — which file to use for what

| Need | Use |
|------|-----|
| Token counts, cache, model, TTFT, per-tool calls (VS Code Chat) | **`agent-traces.db`** |
| User & assistant text, tracked files, checkpoints (VS Code Chat) | **`session-store.db`** |
| Session titles (VS Code-generated names) | **`state.vscdb`** → `chat.ChatSessionStore.index` |
| Token counts for a debug-enabled VS Code Chat session (no cache write) | **`main.jsonl`** (matches `agent-traces.db` except cache_creation) |
| Session name fallback (first user message) | **`main.jsonl`** → `user_message` events |
| Copilot CLI and desktop App discovery, activity and usage availability | **`workspace.yaml`**, **`events.jsonl`**, SDK **`session-store.db`** and App **`data.db`** |

---

## 1. `agent-traces.db`  *(structured telemetry — cost source of truth)*

**Location**

```
%APPDATA%\Code\User\globalStorage\github.copilot-chat\agent-traces.db
```

**Format:** SQLite (WAL journaling). The active `*.db-wal` file may contain MBs of un-checkpointed writes — reading the main file with `sql.js` will miss those until VS Code flushes (or you run `PRAGMA wal_checkpoint(TRUNCATE)` from a real sqlite client).

**Shape:** OpenTelemetry-style spans.

### Tables

#### `spans`  (one row per operation)

| Column | Type | Notes |
|---|---|---|
| `span_id` | TEXT PK | |
| `trace_id` | TEXT | |
| `parent_span_id` | TEXT | |
| `name` | TEXT | |
| `start_time_ms`, `end_time_ms` | INTEGER | epoch ms |
| `status_code` | INTEGER | OTel: `1`=OK, `2`=ERROR, `0`=UNSET |
| `status_message` | TEXT | error text when status=2 |
| `operation_name` | TEXT | `chat`, `execute_tool`, `invoke_agent`, … |
| `provider_name` | TEXT | e.g. `anthropic` |
| `agent_name` | TEXT | e.g. `GitHub Copilot Chat` |
| `conversation_id` | TEXT | sometimes equals `chat_session_id` |
| `request_model`, `response_model` | TEXT | |
| `input_tokens`, `output_tokens`, `cached_tokens`, `reasoning_tokens` | INTEGER | `cached_tokens` = cache **read** only. Cache **writes** live in `span_attributes` (`gen_ai.usage.cache_creation.input_tokens`). |
| `tool_name`, `tool_call_id`, `tool_type` | TEXT | for `execute_tool` spans |
| `chat_session_id` | TEXT | matches the session id surfaced everywhere else |
| `turn_index` | INTEGER | |
| `ttft_ms` | REAL | time to first token |

Indexes: `idx_spans_chat_session`, `idx_spans_conversation`, `idx_spans_operation`, `idx_spans_start_time`, `idx_spans_trace`.

#### `span_attributes`

Key/value extras per span. PK `(span_id, key)`, FK → `spans` (ON DELETE CASCADE).

#### `span_events`

Timestamped sub-events within a span: `id`, `span_id` (FK), `name`, `timestamp_ms`, `attributes` (TEXT/JSON).

#### `schema_version`

Single int.

### View: `sessions`

Pre-aggregated per `COALESCE(conversation_id, chat_session_id)`:
- `agent_name`, `model` (= `response_model`)
- `started_at`, `ended_at`, `duration_ms`
- `span_count`, `llm_calls`, `tool_calls`
- `total_input_tokens`, `total_output_tokens`, `total_cached_tokens`

> ⚠️ **Caveat:** when a session has spans where `conversation_id` and `chat_session_id` differ, the view splits one logical session into multiple rows. Prefer querying `spans` directly with `(chat_session_id = ? OR conversation_id = ?)` for accurate per-session totals.

### Useful queries

```sql
-- 5 latest sessions by start time
SELECT chat_session_id,
       MIN(start_time_ms) AS started,
       MAX(end_time_ms)   AS ended,
       SUM(operation_name='chat')         AS llm_calls,
       SUM(operation_name='execute_tool') AS tool_calls,
       SUM(CASE WHEN operation_name='chat' THEN input_tokens  ELSE 0 END) AS input_tokens,
       SUM(CASE WHEN operation_name='chat' THEN output_tokens ELSE 0 END) AS output_tokens,
       SUM(CASE WHEN operation_name='chat' THEN cached_tokens ELSE 0 END) AS cached_tokens
FROM spans
WHERE chat_session_id IS NOT NULL
GROUP BY chat_session_id
ORDER BY started DESC
LIMIT 5;

-- Per-model breakdown for one session (incl. cache write via span_attributes)
SELECT s.response_model,
       COUNT(*)              AS calls,
       SUM(s.input_tokens)   AS input,
       SUM(s.output_tokens)  AS output,
       SUM(s.cached_tokens)  AS cache_read,
       SUM(CAST(COALESCE(a.value,'0') AS INTEGER)) AS cache_write,
       ROUND(AVG(s.ttft_ms)) AS avg_ttft_ms
FROM spans s
LEFT JOIN span_attributes a
  ON a.span_id = s.span_id
 AND a.key = 'gen_ai.usage.cache_creation.input_tokens'
WHERE s.operation_name = 'chat'
  AND (s.chat_session_id = ? OR s.conversation_id = ?)
GROUP BY s.response_model;

-- Tool calls + errors for one session
SELECT tool_name,
       COUNT(*)                                       AS calls,
       SUM(CASE WHEN status_code = 2 THEN 1 ELSE 0 END) AS errors
FROM spans
WHERE operation_name = 'execute_tool'
  AND (chat_session_id = ? OR conversation_id = ?)
GROUP BY tool_name
ORDER BY calls DESC;
```

---

## 2. `session-store.db`  *(conversation persistence)*

**Location**

```
%APPDATA%\Code\User\globalStorage\github.copilot-chat\session-store.db
```

**Format:** SQLite (WAL). Small (~tens of KB main + WAL).

This is the database queried by VS Code's built-in `session_store_sql` tool. **Does not include token counts** — it's about *what was said and touched*, not how much it cost.

### Tables

| Table | Columns | Purpose |
|-------|---------|---------|
| `sessions` | `id` PK, `cwd`, `repository`, `host_type`, `branch`, `summary`, `agent_name`, `agent_description`, `created_at`, `updated_at` | One row per session |
| `turns` | `id` PK, `session_id` FK, `turn_index`, `user_message`, `assistant_response`, `timestamp` | Per-turn text. UNIQUE `(session_id, turn_index)` |
| `session_files` | `id` PK, `session_id` FK, `file_path`, `tool_name`, `turn_index`, `first_seen_at` | Files referenced or modified |
| `session_refs` | `id` PK, `session_id` FK, `ref_type`, `ref_value`, `turn_index`, `created_at` | Other refs (urls, symbols, …) |
| `checkpoints` | `id` PK, `session_id` FK, `checkpoint_number`, `title`, `overview`, `history`, `work_done`, `technical_details`, `important_files`, `next_steps`, `created_at` | Progress snapshots |
| `search_index` (FTS5 virtual) + shadow tables | `content`, `session_id`, `source_type`, `source_id` | Full-text search via `MATCH` |
| `schema_version`, `sqlite_sequence` | — | bookkeeping |

### Linking to `agent-traces.db`

`sessions.id` ↔ `spans.chat_session_id`.

---

## 3. `state.vscdb`  *(VS Code workspace state — session titles)*

**Location**

```
%APPDATA%\Code\User\workspaceStorage\<workspace-hash>\state.vscdb
```

**Format:** SQLite. Each workspace has its own `state.vscdb` storing VS Code extension state.

**Session titles:** Stored in the `ItemTable` table under key `chat.ChatSessionStore.index`:

```sql
SELECT value FROM ItemTable WHERE key = 'chat.ChatSessionStore.index'
```

The value is JSON:

```json
{
  "version": 1,
  "entries": {
    "<session-id>": {
      "sessionId": "...",
      "title": "Session title here",
      "lastMessageDate": 1779707719031,
      "timing": { "created": ..., "lastRequestStarted": ..., "lastRequestEnded": ... },
      "isEmpty": false,
      ...
    }
  }
}
```

**Usage:** Primary source for session names in `inspect-session`. Scans all workspace folders to find titles for requested session IDs.

---

## 4. `main.jsonl`  *(debug log — VS Code Chat)*

**Location**

```
%APPDATA%\Code\User\workspaceStorage\<wsHash>\GitHub.copilot-chat\debug-logs\<sessionId>\main.jsonl
```

**Format:** One JSON object per line. Captured when the Copilot Chat debug log is enabled. Mirrors `agent-traces.db` content for that session — the numeric totals match exactly.

Used by the existing `summarize-session` skill in this repo. Useful when you want a fast, per-session, file-based view without touching the SQLite WAL.

---

## 5. CLI `events.jsonl`  *(Copilot CLI and harness sessions)*

**Location**

```
%USERPROFILE%\.copilot\session-state\<sessionId>\events.jsonl
```

**Producer:** `copilot-agent`: the standalone CLI, desktop App and Copilot harness (Agent Host).

Records structural events:

- `session.start`, `session.model_change`, `session.mode_changed`, `session.task_complete`, `session.context_changed`
- `user.message`
- `assistant.turn_start`, `assistant.message`, `assistant.turn_end`
- `tool.execution_start`, `tool.execution_complete`

Newer logs also carry usage. The tracker's token story reads these events:

- `session.usage_record`: one model call with tokens, the AI credits charged (`accounting`), `cacheExpiresAt` and `maxPromptTokens`. Subagent calls have an `agentId` on the event.
- `session.usage_checkpoint`: Copilot's running total for the session.
- `session.compaction_start` and `session.compaction_complete`
- `subagent.started`, `subagent.completed` and `subagent.failed`
- `instruction.update_delivery` (`fullRebuild`) and `instruction.update` (`mode-state`)
- `session.info` (`Forked from…`)

Used by the `summarize-cli-session` skill and the tracker's token story (`extension/src/domain/SessionTimelineBuilder.ts`).

---

## How the stores relate

```mermaid
flowchart LR
  subgraph VSCodeChat[VS Code Chat session]
    A[main.jsonl<br/>per-session debug log]
    B[(agent-traces.db<br/>spans + tokens)]
    C[(session-store.db<br/>turns + files)]
  end
  CLI[Copilot CLI session]
  CLI --> D[events.jsonl]
  A -. same numbers .-> B
  B <-- chat_session_id --> C
```

- Every VS Code Chat turn produces spans in `agent-traces.db` and a turn row in `session-store.db`; if debug logging is on, the same data also lands in `main.jsonl`.
- The CLI, App and Agent Host share an SDK home (`COPILOT_HOME`, default `~/.copilot`).
  Its `session-store.db` is **not** the VS Code Chat database above. Compare
  `assistant_usage_events.session_id` with `session-state/<id>/events.jsonl`;
  either can contain usage without the other. Never add the two counts.
- The read-only diagnostics view checks `workspace.yaml` for `client_name`
  (`github/cli` or `github/autopilot`), matching session IDs and conflicting
  `last_client_name` values. App sessions require local project or general chat
  metadata in `data.db` (`sessions.id`); `cli_session` imports remain CLI.
  App lifetime usage is separate from per-call evidence. The preview shows
  tokens and reported credits separately for validated event records and raw
  indexed rows; those views can overlap and should never be summed together.
  Optional OTel dashboard details and opt-in diagnostics match `github-copilot` chat spans by both
  `gen_ai.conversation.id` and `github.copilot.service_request_id`. Ambiguous
  matches are omitted. The reader retains up to 5,000 span identities, skips
  incomplete lines until terminated, and reads at most 8 MiB of records per refresh.
  A native tool must also match the session, trace, tool call ID and name.
  An `invoke_agent` parent is identified by trace and parent span ID; a subagent
  must also match the usage agent ID. No exporter charge is used.
  Missing values and partial logs are explicitly marked. The per-call preview
  also reports accounting readiness: only complete, consistent event calls are
  eligible, and sessions with unreconciled compaction or a checkpoint exceeding captured usage
  are excluded, as are sessions overlapping native Chat or Agent Host traces.
  Eligible CLI and App event calls enter live totals and range summaries only
  when their respective settings are enabled (both default on). The tracker checks native
  session IDs even when harness tracking is disabled. The Agent Host database
  is relative to the **parent** of the VS Code `User` folder.
  A positive trailing index count is tolerated only for non-forked, non-inherited
  usage with a matching positive checkpoint total. A leading count remains
  partial. An index-only match never establishes per-call ownership.
  When counts agree and both sides report valid credits for every call, the
  totals must agree in integer nano-AIU. A corrected index total invalidates
  cached eligibility even if no calls were added. Identical owned usage IDs
  count once; contradictory reported model, token or credit values for the
  same ID exclude the session. Inherited records are filtered before comparison.
- Live SDK calls are grouped by `assistant.turn_start.data.interactionId` when
  available, otherwise by usage ID. These grouping keys are not OTel trace IDs.
  Prompt/response text is resolved on demand using exact interaction matches.
  The token story is display-only and must agree with verified reported credits.
- `assistant.message.apiCallId` links tool requests to owned usage. `toolCallId`
  joins the request to execution start and completion events. Ambiguous or
  incomplete matches are omitted. Tool costs split an existing model call, never
  increase totals, and require no argument or result capture. A compaction marker
  labels an existing owned call on a unique `serviceRequestId` and matching
  nano-AIU. A separate `compactionTokensUsed` request in a non-forked session
  requires a unique indexed match by completion time, model, duration, tokens,
  cache and credits, plus agreement on total call count and nano-AIU. Only the
  event contributes spend. Missing summary reasoning tokens remain unknown.
- With history enabled, `cost-history/sdk.json` stores source-tagged per-session
  summaries by local call start day, without titles, workspaces or message text.
  A new verified session replaces its previous days rather than max-merging.
  Saved summaries are only a fallback for past days when the log has disappeared,
  not an extra ledger to add to live calls or a fallback for rejected live logs.

## Operational notes

- **WAL freshness.** `agent-traces.db` uses WAL; pure-WASM readers (`sql.js`) cannot apply WAL frames. Either close VS Code Chat before reading, install native sqlite, or use `better-sqlite3` (which respects WAL).
- **Two id columns on spans.** Always filter with both `chat_session_id` and `conversation_id` (they sometimes diverge). The pre-built `sessions` view splits a session if they do.
- **Status codes.** `status_code = 1` = OK; `= 2` = ERROR; treat `<> 1` as error only after checking that `status_code != 0` (`0` = UNSET).
- **Cache writes.** The `spans.cached_tokens` column holds cache *reads* only. Cache *writes* (Anthropic `cache_creation_input_tokens`) are stored as a `span_attributes` row with key `gen_ai.usage.cache_creation.input_tokens` — join `span_attributes` to surface them. `main.jsonl` does **not** carry this field: its `llm_request.attrs` only exposes `inputTokens` / `outputTokens` / `cachedTokens`. For cache-write totals, use `agent-traces.db`.
- **Missing cache writes.** Copilot only writes that attribute when the response carries `usage.prompt_tokens_details.cache_creation_input_tokens`. Some models are billed for cache writes (`cache_write_price` in `models.json`) yet never report the field — e.g. the `gpt-5.6-*` family. An **absent** row is not the same as a reported `0`: `COALESCE(a.value, '0')` hides the difference and bills the whole cached-but-unread prefix as fresh input.

## Tooling in this repo

- [`tools/agent-traces/inspect.js`](../tools/agent-traces/inspect.js) — schema dumper / ad-hoc SQL runner over `agent-traces.db` using `sql.js`.
- [`.github/skills/summarize-session`](../.github/skills/summarize-session) — VS Code Chat summary from `main.jsonl`.
- [`.github/skills/summarize-cli-session`](../.github/skills/summarize-cli-session) — Copilot CLI summary from `events.jsonl`.
- [`.github/skills/inspect-session`](../.github/skills/inspect-session) — detailed session report combining `agent-traces.db` + `session-store.db`.
