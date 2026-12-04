## Decisions and why
- Preserve the exported build-context list and use it for staging; main's `scripts` path is required by `COPY hauptling/scripts/guard-shell`.
- Add `scripts` to `IMAGE_INPUTS` too, so worker image changes under that Dockerfile COPY path invalidate the golden image hash.
- Focused verification: `node --test test/images.test.mjs` passed after conflict resolution.
