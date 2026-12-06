import { createHash } from 'node:crypto';
import { claudeReset } from './usage-refresh.mjs';

/*
 * What a worker's screen says about it (PRD "No stuck agents, part 2"): known prompts and notices at the bottom of a
 * vendor TUI, and the marker for work left running in the background. Wording is from the CLIs' binaries only
 * (claude 2.1.332, codex 0.172.0, agy 1.5.19, read 2026-11-28); an empty row means the text is unknown.
 * Sign-in loss and out-of-credit have their own tables in usage.mjs (they trigger recovery, not a block).
 */

/** Lines from the bottom of the screen a prompt must sit in. */
export const BOTTOM_LINES = 15;

/** What each kind of prompt is called in `blocked: <what>` and the `[stuck]` event. */
export const PROMPT_NAMES = {
  resize: 'terminal too small', // first: it hides the prompt it comes with
  trust: 'trust-this-folder dialog',
  login: 'login prompt',
  limit: 'usage-limit notice',
  permission: 'permission prompt',
};

// The older generic prompt words (any vendor): a fallback for permission prompts whose real wording is unknown.
const GENERIC_PERMISSION = /(Run this command\?|Allow this|Do you want to|Requesting permission|\(y\/n\)|Approve|Press enter to continue)/i;

/** Per vendor: prompt kind → patterns, and `background` → patterns for the "work still running" marker. */
export const SCREENS = {
  claude: {
    permission: [/Do you want to proceed\?/],
    trust: [/Quick safety check: Is this a project you created or one you trust\?/i, /Yes, I trust this folder/, /To trust this folder, first make the window taller/],
    login: [/Select login method:/],
    limit: [/You['’]ve hit your (?:usage )?limit/i, /You['’]re out of extra usage/, /Usage is paused for your organization/],
    resize: [/This terminal is too (?:short|narrow|small)\b/],
    // The footer pill: "1 shell", "2 shells", "1 monitor", "1 background agent".
    background: [/\b\d+ (?:shells?|monitors?|background agents?)\b/],
    apiError: [],
  },
  codex: {
    permission: [/Would you like to run the following command\?/, /Would you like to make the following edits\?/, /Would you like to grant these permissions\?/],
    trust: [], // prepare marks the clone trusted; the dialog's wording is unknown
    login: [/Follow these steps to sign in with ChatGPT/, /^[\s>›❯*\d.]*Sign in with ChatGPT\s*$/m],
    limit: [/You['’]ve hit your usage limit/],
    resize: [],
    // "2 background terminals running · /ps to view · /stop to close"
    background: [/\b\d+ background terminals? running\b/],
    apiError: [],
  },
  agy: {
    permission: [/Yes, grant permission for /],
    trust: [/Do you trust the contents of this project\?/, /Yes, I trust this folder/],
    login: [],
    limit: [/\b(?:(?:third[- ]party|gemini)\s+)?quota\s+(?:reached|exceeded)\b/i],
    resize: [],
    background: [],
    apiError: [/^[\s│┃]*⚠\s+[A-Z][A-Z0-9_]*\s+\(code\s+\d{3}\):/m],
  },
};

/**
 * Notices Escape dismisses with nothing lost, per vendor (PRD "Claude's \"Teach auto mode\" screen never blocks a
 * worker"; wording from claude 2.1.337). `footer` must end the screen: text quoted in a transcript has the input box
 * under it, and an Escape there would interrupt the turn.
 */
export const DISMISSABLE = {
  claude: [
    { what: 'auto mode offer', footer: /Enter to confirm\s*·\s*Esc to cancel$/, has: [/Teach auto mode about your environment\?/, /Don['’]t show again/] },
    { what: 'auto mode setup', footer: /Space to toggle\s*·\s*Esc to cancel$/, has: [/Claude Code reads this project/] },
  ],
};

function notice(vendor, screen) {
  const lines = String(screen || '').split('\n').map(l => l.replace(/[│┃╭╮╰╯─━]/g, ' ').trim()).filter(Boolean);
  const end = lines.slice(-2).join(' '); // a narrow terminal wraps the footer
  const all = lines.slice(-25).join(' ').replace(/\s+/g, ' ');
  return (DISMISSABLE[vendor] || []).find(n => n.footer.test(end) && n.has.every(re => re.test(all)))?.what || null;
}

/** The last `n` non-empty lines of a screen, joined. */
export function bottom(screen, n = BOTTOM_LINES) {
  return String(screen || '').split('\n').filter(l => l.trim()).slice(-n).join('\n');
}

/**
 * What the bottom of a screen shows, including whether Codex is waiting at its empty input box.
 * Kinds are checked in PROMPT_NAMES order; the generic permission words count only when no vendor pattern or API error matched.
 * `dismiss`: a notice to press Escape on at once; it is never a prompt that blocks.
 */
export function readScreen(vendor, screen, at = Date.now()) {
  const dismiss = notice(vendor, screen);
  if (dismiss) return { prompt: null, what: null, apiError: false, background: false, idle: false, resetsAt: null, dismiss };
  const tail = bottom(screen);
  const table = SCREENS[vendor] || {};
  let prompt = Object.keys(PROMPT_NAMES).find(k => (table[k] || []).some(re => re.test(tail))) || null;
  const apiError = !prompt && (table.apiError || []).some(re => re.test(tail));
  if (!prompt && !apiError && GENERIC_PERMISSION.test(tail)) prompt = 'permission';
  const background = (table.background || []).some(re => re.test(tail));
  const idle = vendor === 'codex' && !prompt && /^\s*› Ask Codex to do anything\s*$/m.test(bottom(screen, 3))
    && !/esc to interrupt/i.test(bottom(screen, 6));
  return { prompt, what: prompt ? PROMPT_NAMES[prompt] : null, apiError, background, idle, resetsAt: prompt === 'limit' ? quotaReset(vendor, tail, at) : null, dismiss: null };
}

/** The reset shown in a quota notice. Worker containers use UTC when the notice gives only a clock time. */
function quotaReset(vendor, screen, at) {
  const relative = /\bresets\s+in\s+(?=\d)(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s\b)?/i.exec(screen);
  if (relative) {
    const [, days = 0, hours = 0, minutes = 0, seconds = 0] = relative;
    const reset = at + (+days * 86400 + +hours * 3600 + +minutes * 60 + +seconds) * 1000;
    if (reset > at && reset <= 8.64e15) return new Date(reset).toISOString();
  }
  const absolute = vendor === 'claude' ? /\bresets ([^\n]+\(UTC\))/i.exec(screen)
    : vendor === 'codex' ? /\btry again at (\d{1,2}(?::\d{2})?\s*[ap]m)\b/i.exec(screen) : null;
  if (!absolute) return null;
  const reset = claudeReset(vendor === 'codex' ? `${absolute[1]} (UTC)` : absolute[1], at, 0);
  return Date.parse(reset) > at ? reset : null;
}

/** A short hash of a screen, for "unchanged since". */
export const screenHash = (screen) => createHash('sha1').update(String(screen || '')).digest('hex').slice(0, 16);

/**
 * Minutes a working agent may go without a heartbeat before it counts as stuck, by what its screen shows
 * (`stallMinutes`/`idleMinutes` in createCore cover the unchanged-screen and idle cases).
 */
export const QUIET_BUDGETS = {
  prompt: 2, // a known prompt on an unchanged screen
  busy: 45, // the screen still changes: a long foreground command
  background: 60, // a background-work marker on screen (idle or not)
};
