import { parseArgs } from './util.mjs';

const REPEAT = ['choice', 'artifacts', 'followup', 'open', 'question', 'check'];
const BOOL = ['approve-plan', 'approve-amendments', 'test-writer', 'allow-tier', 'until-event', 'all', 'gpu', 'force', 'force-vendor', 'no-host', 'no-login', 'no-mod', 'now', 'still', 'print', 'new-token', 'no-gate', 'no-automerge', 'review', 'once', 'top', 'bottom', 'check', 'console', 'fresh', 'deps-ready', 'json', 'no-rules', 'help'];
/** Commands where `--host` is a bare switch (`test request --host`, `usage VENDOR --host`); elsewhere it names a host. */
const BARE_HOST = ['test', 'usage'];

/** `goal raise ID […]`: `rest` are the positionals after the ID; a lone one is the budget (as `--budget`). */
export function raiseBudget(rest, budget) {
  if (!rest.length) return budget;
  if (rest.length === 1 && budget === undefined) return rest[0];
  throw new Error(`goal raise: unexpected "${rest.join(' ')}"; goal raise ID [BUDGET | --budget B] [--max N] [--amendments N] [--retries N]`);
}

/** `goal set ID --approve-amendments on|off`: the value as a boolean. */
export function onOff(value, flag = 'approve-amendments') {
  if (value === 'on' || value === 'off') return value === 'on';
  throw new Error(`--${flag} takes on or off${value === undefined ? '' : `, not "${value}"`}`);
}

/** The `hauptling <cmd> …` arguments after the command, parsed. */
export function cliArgs(cmd, argv) {
  let bool = BARE_HOST.includes(cmd) ? [...BOOL, 'host'] : BOOL;
  if (cmd === 'spawn') bool = bool.filter(k => k !== 'check');
  if (cmd === 'models') bool = [...bool, 'clear'];
  if (cmd === 'test-exec') bool = [...bool, 'repo-check'];
  // `goal set ID --approve-amendments on|off` takes a value; on `goal start` it is a switch.
  if (cmd === 'goal' && argv.find(a => !a.startsWith('--')) === 'set') bool = bool.filter(k => k !== 'approve-amendments');
  return parseArgs(argv, { repeat: REPEAT, bool });
}
