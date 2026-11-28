// Delegators on the dashboard (PRD "Delegators on the dashboard"): the delegator's CLI in Hauptling's host tmux,
// its terminal in the detail pane, and the "New delegator" form. `h` (app.js) is passed in and nothing here touches
// the DOM, so node:test covers it (test/delegator-sessions.test.mjs).

/** A detail-pane selection of a delegator: `dlg:<delegator id>` or, before it pairs, `dlg:<session>`. */
export const DLG = 'dlg:';
export const isDelegatorSel = (sel) => typeof sel === 'string' && sel.startsWith(DLG);

/**
 * What a delegator selection shows, from the board; null once it is gone. `state`: 'running', 'ended' (its CLI
 * exited; Restart or Close) or 'outside' (started in a plain terminal: no session to show). A session selected
 * before it paired follows its delegator once `delegator start` ran in it.
 */
export function delegatorView(board, sel) {
  if (!board || !isDelegatorSel(sel)) return null;
  const key = sel.slice(DLG.length);
  const of = (d) => ({ key, d, session: d.session || null, repo: d.repo, cli: d.cli, state: !d.session ? 'outside' : d.session.alive ? 'running' : 'ended' });
  const d = board.delegators.find(x => x.id === key) || board.delegators.find(x => x.session?.sid === key);
  if (d) return of(d);
  const s = (board.sessions || []).find(x => x.sid === key);
  return s ? { key, d: null, session: s, repo: s.repo, cli: s.cli, state: s.alive ? 'running' : 'ended' } : null;
}

/** Changes when the terminal must be reopened: another session, or its CLI exited or came back. */
export const terminalKey = (v) => (v ? `${v.session?.sid || ''}|${v.state}` : '');

/** The command line that starts a delegator for this repo under Hauptling. */
export const runLine = (repo, cli) => `hauptling delegator run${repo ? ` --repo ${repo}` : ''}${cli && cli !== 'claude' ? ` --cli ${cli}` : ''}`;

/** The detail pane's head for a delegator view. */
export function delegatorHead(h, v, { onRestart, onClose } = {}) {
  const s = v.session;
  const what = v.state === 'running' ? `${v.cli || 'CLI'} running${s.attached ? ' · a terminal is attached' : ''}` : v.state === 'ended' ? `${v.cli || 'CLI'} exited` : 'not under Hauptling';
  return [
    h('h2', { text: `${v.d ? `Delegator ${v.d.id}` : 'Delegator starting'} · ${v.repo || 'no repo'}` }),
    h('div', { class: 'meta' },
      h('span', { text: what }),
      s ? h('span', { class: 'mono', text: s.sid }) : null,
      s?.created ? h('span', { text: `started ${new Date(s.created).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}` }) : null,
      v.d ? null : h('span', { text: 'waiting for `hauptling delegator start` or `resume` in it' })),
    v.state === 'outside'
      ? h('p', { class: 'empty', text: `Not running under Hauptling: start it with \`${runLine(v.repo, v.cli)}\`` })
      : h('div', { class: 'actions' },
        v.state === 'ended' ? h('button', { class: 'primary', type: 'button', onclick: onRestart }, 'Restart') : null,
        v.state === 'ended' ? h('button', { type: 'button', onclick: onClose }, 'Close') : null,
        h('span', { class: 'mono empty', text: `hauptling delegator attach ${v.d?.id || s.sid}` })),
  ];
}

/** The board's terminal button on a delegator group heading. */
export function terminalButton(h, d, { selected, onclick }) {
  const s = d.session;
  const title = !s ? 'Terminal: not running under Hauptling' : s.alive ? 'Terminal: the delegator\'s CLI' : 'Terminal: its CLI exited (Restart or Close)';
  return h('button', { type: 'button', class: `gterm${selected ? ' selected' : ''}${!s ? ' outside' : s.alive ? '' : ' ended'}`, title, 'aria-label': title, onclick, text: '>_' });
}

/** Repo suggestions for the form: recent delegators' repos first, then the user's GitHub repos, each once. */
export function repoSuggestions(opts) {
  return [...new Set([...(opts?.recent || []), ...(opts?.github || [])])];
}

/**
 * The "New delegator" form. `opts`: `/dash/delegators/options`, or null while loading. Only signed-in CLIs are
 * offered. `onSubmit({ repo, cli })`.
 */
export function newDelegatorForm(h, opts, { onSubmit, onCancel }) {
  const clis = (opts?.clis || []).filter(c => c.ok);
  const list = h('datalist', { id: 'dlg-repos' }, repoSuggestions(opts).map(r => h('option', { value: r })));
  const form = h('form', { class: 'newdlg-form', onsubmit: (e) => {
    e.preventDefault();
    const repo = e.target.repo.value.trim();
    if (repo) onSubmit({ repo, cli: e.target.cli.value });
  } },
  h('label', {}, 'Repo ', h('input', { name: 'repo', list: 'dlg-repos', required: true, autocomplete: 'off', spellcheck: 'false', placeholder: 'owner/name or /path/to/checkout', 'aria-label': 'Repo: owner/name or a local path' })),
  list,
  h('label', {}, 'CLI ', h('select', { name: 'cli', 'aria-label': 'CLI', disabled: !clis.length }, clis.map(c => h('option', { value: c.cli, text: c.cli })))),
  h('button', { class: 'primary', type: 'submit', disabled: !clis.length }, 'Start'),
  h('button', { type: 'button', onclick: onCancel }, 'Cancel'));
  const off = (opts?.clis || []).filter(c => !c.ok);
  return [
    h('h2', { text: 'New delegator' }),
    h('p', { class: 'empty', text: 'Runs the CLI with /delegator in Hauptling\'s tmux on this host, in the repo\'s directory: an owner/name is cloned (or synced) into ~/.hauptling/repos. You type into it here.' }),
    form,
    !opts ? h('p', { class: 'empty', text: 'Loading repos and CLIs…' }) : null,
    opts && !clis.length ? h('p', { class: 'empty', text: 'No CLI is signed in on this host.' }) : null,
    off.length ? h('p', { class: 'empty', text: `Not offered: ${off.map(c => c.why).join('; ')}.` }) : null,
  ];
}

/** A launch's steps (`/dash/delegators/launch/<id>`), like a worker's start steps. */
export function launchSteps(h, p, spinner) {
  return h('ol', { class: 'launch-steps' },
    p.steps.map(s => h('li', { class: s.note ? 'note' : 'ok' }, h('span', { 'aria-hidden': 'true', text: s.note ? '! ' : '✓ ' }), s.text)),
    p.error ? h('li', { class: 'err', text: `✕ ${p.error}` }) : null,
    p.done ? null : h('li', { class: 'busy' }, spinner(h), ' working…'));
}
