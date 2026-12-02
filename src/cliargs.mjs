import { parseArgs } from './util.mjs';

const REPEAT = ['choice', 'artifacts', 'followup', 'question'];
const BOOL = ['approve-plan', 'test-writer', 'allow-tier', 'until-event', 'all', 'gpu', 'force', 'no-host', 'no-login', 'no-mod', 'now', 'print', 'new-token', 'no-gate', 'no-automerge', 'review', 'once', 'top', 'bottom', 'check', 'console', 'fresh', 'deps-ready', 'json', 'no-rules'];
/** Commands where `--host` is a bare switch (`test request --host`, `usage VENDOR --host`); elsewhere it names a host. */
const BARE_HOST = ['test', 'usage'];

/** `goal raise ID […]`: `rest` are the positionals after the ID; a lone one is the budget (as `--budget`). */
export function raiseBudget(rest, budget) {
  if (!rest.length) return budget;
  if (rest.length === 1 && budget === undefined) return rest[0];
  throw new Error(`goal raise: unexpected "${rest.join(' ')}"; goal raise ID [BUDGET | --budget B] [--max N] [--amendments N] [--retries N]`);
}

/** The `hauptling <cmd> …` arguments after the command, parsed. */
export function cliArgs(cmd, argv) {
  return parseArgs(argv, { repeat: REPEAT, bool: BARE_HOST.includes(cmd) ? [...BOOL, 'host'] : BOOL });
}
