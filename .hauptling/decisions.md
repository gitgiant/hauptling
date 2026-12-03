# Decisions and why

## 1. All systemOne failures fall through to chat (not just transient)
The old code returned systemOne's fallback for 'timeout', 'busy', 'paused' without trying chat. This caused ~37% decision failures (141/387 calls failed when they should have succeeded via chat).

**Why all failures, not just transient?** The chat path (`local.call('decide', ...)`) is always the only remaining option when systemOne fails. Even 'off' or 'no model' should try chat because:
- 'off': the decision job is off, but the chat job may still be available
- 'no model': no decision model, but a chat model exists
- 'bad answer': the systemOne response was unparseable, but chat might produce valid output

**The fix:** Changed the condition from `(!r.fallback || ['timeout','busy','paused'].includes(r.fallback))` to simply `!r.fallback` — only return systemOne's result when it's a success (no fallback).

## 2. State logging via DECISION_STATE_LOG env var
Added `state` column to `decision_calls` table to log the first 8000 chars of each decision input for benchmark replay.

**Why bounded?** The full input can be 24000 chars (STATE_MAX). Storing it all would bloat the table. 8000 chars captures enough context for replay while keeping the table manageable.

**Why opt-out?** `DECISION_STATE_LOG=0` allows disabling logging entirely (e.g., for privacy-sensitive environments or to reduce I/O).

## 3. Database schema change
Added `state TEXT` column to `decision_calls` table. SQLite handles schema evolution automatically via `CREATE TABLE IF NOT EXISTS` — the column is added when the app runs against an older database.
