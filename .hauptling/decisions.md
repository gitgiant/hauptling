## Decisions and why
- 501 "not a decision model" (35 calls on the host) is a model fact, not a transient error: the model is flagged in kv and kept out of decision picks. An explicit `decision` in models.json overrides the flag. Other 501s (e.g. "no scoring runner") stay `error`, so their text still shows.
- Input logging: opt-out is now the `decisionStateLog` config setting (default on); the env var stays as the fallback default. The state column is bounded per call (8000 chars) and by count (newest 5000 calls keep it).
- busy/timeout (52 calls) not changed: they are queueing behind a worker, and need live data to pick a fix.
- kev-4b `error` (31): cause not known from this clone; the error text is logged. Read it on the host after this lands.
- Tests: decision-state-501 (new); decisions, local, decide-retry, decision-uses, settings, broker-uses, review pass.
