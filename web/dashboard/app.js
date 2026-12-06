// Hauptling dashboard (phase 4). Vanilla ES module; all data comes from the broker's /dash routes.
import { ansiFragment } from './ansi.js';
import { vendorBadge, signinText } from './vendors.js';
import { windowLabel, sortWindows, countdown, nextResetAt, waitHeading } from './windows.js';
import { gauges, facts, repoRows, containerRows, dockerDisk, logLines, secs } from './hostinfo.js';
import { openReport, shouldOpenReport, terminalInputFocused } from './report.js';
import { keyFor, TOUCH_KEYS } from './termkeys.js';
import { createEndpoints } from './endpoints.js';
import { testProgress } from './progress.js';
import { updateView, afterHello } from './update.js';
import { ROLE_PINS, HOST_METRICS, roleLabel, roleClass, pinButtons, pctText, tempText, historyPoints, hostGauges, switcherRows, versionLabel } from './hostmenu.js';
import { movable, canDrop, dropSide, keyMove, selectionAllowsCardOpen } from './queue.js';
import { starting, spinner, wheel, startFailure, tickWheels } from './wheel.js';
import { newStuck, stuckLines } from './stuck.js';
import { dotState, byDelegator, stripGroup } from './strip.js';
import { goalPanel, endedGoals } from './goals.js';
import { mapBlock } from './maps.js';
import { planPanel, endedPlans } from './plans.js';
import { tickTaskGraph } from './taskgraph.js';
import { inbox, stateCounts, improveWorkers, waitingCount, workerRow, proposalDetail, countLabel, trendsView, triageView } from './improve.js';
import { isDelegatorSel, delegatorView, terminalKey, delegatorHead, terminalButton, newDelegatorForm, launchSteps, DLG } from './delegators.js';
import { shortId, canMergeAgent, modelEffort, branchLabel, billingLabel, costLine, kfmt, money as fmtMoney } from './facts.js';
import { STACKED_QUERY, HANDLE_PX, DRAG_IGNORE, STRIP_PX, STRIP_CLASS, clampRatio, defaultRatio, splitKey, keyRatio, dragSplit, keySplit, readSplit, writeSplit, hiddenAfter, collapseAfterDrag, HEADER_STEPS, stepClasses, pickStep, handleKey, themeToggle } from './layout.js';
// Text from the store is always set with textContent (h() below), never parsed as HTML.

const $ = (sel) => document.querySelector(sel);
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

/** replaceChildren that skips null/false and flattens arrays, like h(). */
const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter(k => k != null && k !== false));

const api = {
  async get(path) {
    const r = await fetch(path, { credentials: 'same-origin' });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || r.statusText);
    return body;
  },
  async post(path, data = {}) {
    const r = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-hauptling': '1' }, body: JSON.stringify(data) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || r.statusText);
    return body;
  },
};

function toast(msg, err = false, ms = err ? 6000 : 2500) {
  const t = h('div', { class: `toast${err ? ' err' : ''}`, role: 'status' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}
async function act(name, args, done) {
  try {
    const r = (await api.post(`/dash/do/${name}`, args))?.result;
    // An agent on a satellite that is offline: the hub stored it as a command (PRD "Several hosts").
    toast(r?.queued ? `Queued: will run when ${r.host} reconnects` : typeof done === 'function' ? done(r) : done);
  } catch (e) { toast(`${name}: ${e.message}`, true); }
}

const ago = (iso, minutes = 'm') => {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}${minutes}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}${minutes}`;
  return `${Math.floor(s / 86400)}d`;
};
const clock = (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function cdSpan(resetsAt) {
  return h('span', { class: 'cd', 'data-countdown': resetsAt, text: countdown(resetsAt) });
}
function tickCountdowns(root = document) {
  for (const el of root.querySelectorAll('[data-countdown]')) {
    el.textContent = countdown(el.dataset.countdown);
  }
}
/** Buttons for a queued agent's reset scheduling overrides ("Start now on <v>" and "Wait for reset"). */
function resetWaitButtons(a) {
  const rw = a.reset_wait;
  if (!rw) return [];
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  if (rw.waiting) {
    const startBtn = rw.start_now
      ? h('button', { type: 'button', onclick: stop(() => act('start.now', { agent: a.id }, r => `${r.id} starting on ${r.vendor}`)) }, `Start now on ${rw.start_now.vendor}`)
      : h('button', { type: 'button', disabled: true, title: 'No eligible vendor has headroom above its reserve (start-now never spends a reserve)' }, 'Start now');
    const waitBtn = h('button', {
      type: 'button',
      disabled: Boolean(rw.manual),
      title: rw.manual ? 'Held for reset' : `Hold for ${rw.vendor} ${rw.window_label || windowLabel(rw.window, rw.vendor)} reset`,
      onclick: stop(() => act('wait.reset', { agent: a.id }, `${a.id} held for reset`)),
    }, 'Wait for reset');
    return [startBtn, waitBtn];
  }
  if (rw.can_wait) {
    return [h('button', {
      type: 'button',
      title: `Hold for ${rw.vendor} ${rw.window_label || windowLabel(rw.window, rw.vendor)} reset`,
      onclick: stop(() => act('wait.reset', { agent: a.id }, `${a.id} held for reset`)),
    }, 'Wait for reset')];
  }
  return [];
}
/** Strip/card sub-row showing reset wait reason and override buttons. */
function resetWaitBlock(a) {
  const rw = a.reset_wait;
  if (!rw || (!rw.waiting && !rw.can_wait)) return null;
  const btns = resetWaitButtons(a);
  if (!rw.reason && !btns.length) return null;
  return h('div', { class: 'reset-wait' },
    rw.reason ? h('span', { class: 'reset-reason', text: rw.reason }) : null,
    btns.length ? h('span', { class: 'reset-btns' }, btns) : null);
}
/** Small vendor badge for before an agent id. */
function vbadge(vendor) {
  const b = vendorBadge(vendor);
  return h('span', { class: `vbadge v-${b.key}`, role: 'img', title: b.label, 'aria-label': b.label, text: b.glyph });
}
// ---------- theme: dark by default, light on request, remembered per browser ----------
/** The ⋯ popover's theme and report buttons: one element each, kept across the popover's re-renders. */
const themeButton = h('button', { id: 'theme', type: 'button', onclick: () => { closeMore(); setTheme(themeToggle(document.documentElement.dataset.theme).next); } });
const reportButton = h('button', { id: 'report', type: 'button', title: 'Report issue (F2): file a Hauptling issue on GitHub', onclick: () => { closeMore(); report(); } }, '⚑ Report issue (F2)');
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('hl-theme', t);
  put(themeButton, themeToggle(t).text);
}
setTheme(localStorage.getItem('hl-theme') === 'light' ? 'light' : 'dark');
$('#usagebar').addEventListener('click', () => show(state.view === 'usage' ? 'board' : 'usage'));

// ---------- header: one row while it fits, degrading step by step (layout.js HEADER_STEPS) ----------
const top = $('header.top');
let headerStep = 0;
/** Tries the steps on the live header (synchronously, so nothing paints in between) and keeps the first that fits. */
function fitHeader() {
  const apply = (s) => {
    for (const [i, name] of HEADER_STEPS.entries()) if (i) top.classList.toggle(`h-${name}`, stepClasses(s).includes(`h-${name}`));
  };
  const slack = (s) => { // its one-row width at max-content vs the window
    apply(s);
    top.classList.add('measuring');
    const w = top.offsetWidth;
    top.classList.remove('measuring');
    return document.documentElement.clientWidth - w;
  };
  headerStep = pickStep(slack, headerStep);
  apply(headerStep);
  top.dataset.step = HEADER_STEPS[headerStep];
}
let fitQueued = false;
const queueFit = () => { if (!fitQueued) { fitQueued = true; requestAnimationFrame(() => { fitQueued = false; fitHeader(); }); } };
addEventListener('resize', queueFit);
new MutationObserver(queueFit).observe(top, { childList: true, subtree: true, characterData: true }); // chips, CPU, GPU re-render
document.fonts?.ready.then(queueFit);
fitHeader();

// The ⋯ popover: the views, tests and GPU status (with the queue controls), theme and report, the update section.
function closeMore() { $('#gpu').classList.remove('open'); $('#gpu .more-btn')?.setAttribute('aria-expanded', 'false'); }
document.addEventListener('click', (e) => {
  const g = $('#gpu');
  if (e.target.closest('#gpu .more-btn')) { const open = !g.classList.contains('open'); g.classList.toggle('open', open); e.target.closest('button').setAttribute('aria-expanded', String(open)); return; }
  // The path at dispatch time: a button that re-rendered its own section is still inside the popover.
  if (g.classList.contains('open') && !e.composedPath().some(n => n.matches?.('#gpu .pop'))) closeMore();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMore();
});

// ---------- header handle: a horizontal splitter along its bottom edge; drag, click or keys hide and show it ----------
const handle = $('#top-handle');
const phoneLayout = matchMedia(STACKED_QUERY);
let topFull = top.offsetHeight + (phoneLayout.matches ? 0 : HANDLE_PX);
let topCollapsed = localStorage.getItem('hl-top') === 'collapsed';
let topDragging = false;
/** --header-h is the header's visible height plus the handle; the layout (body padding, split view heights, handle position) follows it. */
const setHeaderH = (px) => document.documentElement.style.setProperty('--header-h', `${Math.round(px)}px`);
function applyTop() {
  const collapsed = topCollapsed && !phoneLayout.matches;
  top.classList.toggle('collapsed', collapsed);
  top.inert = collapsed;
  handle.setAttribute('aria-valuenow', collapsed ? '0' : '100');
  handle.setAttribute('aria-valuetext', collapsed ? 'header hidden' : 'header shown');
  handle.setAttribute('aria-label', collapsed ? 'Show the header' : 'Hide the header');
  handle.title = `${collapsed ? 'Show' : 'Hide'} the header: click, drag ${collapsed ? 'down' : 'up'}, or Enter`;
  setHeaderH(collapsed ? HANDLE_PX : topFull);
}
function setCollapsed(c) {
  topCollapsed = c;
  localStorage.setItem('hl-top', c ? 'collapsed' : 'open');
  applyTop();
}
new ResizeObserver(() => { topFull = top.offsetHeight + (phoneLayout.matches ? 0 : HANDLE_PX); if (!topDragging) applyTop(); }).observe(top);
phoneLayout.addEventListener('change', () => { topFull = top.offsetHeight + (phoneLayout.matches ? 0 : HANDLE_PX); if (!topDragging) applyTop(); });
applyTop();

let dragged = false; // the click that ends a drag must not also toggle
handle.addEventListener('click', (e) => {
  if (dragged) { dragged = false; return; }
  if (e.detail > 1) return; // a double-click toggles once, like a click
  setCollapsed(!topCollapsed);
});
handle.addEventListener('keydown', (e) => {
  const c = handleKey(e.key, topCollapsed);
  if (c == null) return;
  e.preventDefault();
  if (c !== topCollapsed) setCollapsed(c);
});

/** Vertical drag on the handle (either state) or on the open header's background: follows the pointer, then snaps. */
function dragHeader(e) {
  const el = e.currentTarget;
  if (e.button !== 0 || (el === top && (topCollapsed || e.target.closest(DRAG_IGNORE)))) return;
  if (el === handle) e.preventDefault(); // no text selection, like the pane splitters
  const from = topCollapsed, y0 = e.clientY;
  let lastY = y0, lastT = e.timeStamp, vy = 0, moved = false;
  dragged = false;
  el.setPointerCapture(e.pointerId);
  const height = topFull - HANDLE_PX;
  const offset = (dy) => Math.max(-height, Math.min(0, (from ? -height : 0) + dy));
  const move = (ev) => {
    const dy = ev.clientY - y0;
    if (!moved && Math.abs(dy) < 4) return;
    if (!moved) { moved = true; topDragging = true; top.classList.add('dragging'); handle.classList.add('dragging'); document.body.classList.add('dragging-top'); }
    const dt = ev.timeStamp - lastT;
    if (dt > 0) { vy = 0.7 * ((ev.clientY - lastY) / dt) + 0.3 * vy; lastY = ev.clientY; lastT = ev.timeStamp; }
    const off = offset(dy);
    top.style.transform = `translateY(${off}px)`;
    setHeaderH(topFull + off);
  };
  const end = (ev) => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', end);
    el.removeEventListener('pointercancel', end);
    if (!moved) return; // a click: the handle's click listener toggles
    dragged = el === handle;
    topDragging = false;
    top.style.transform = '';
    top.classList.remove('dragging');
    handle.classList.remove('dragging');
    document.body.classList.remove('dragging-top');
    if (ev.type === 'pointercancel') { applyTop(); return; } // e.g. the browser took over a sideways scroll
    if (ev.timeStamp - lastT > 120) vy = 0; // held still before letting go: no flick
    const c = collapseAfterDrag({ collapsed: from, dy: ev.clientY - y0, vy, height });
    if (c !== topCollapsed) setCollapsed(c); else applyTop();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}
top.addEventListener('pointerdown', dragHeader);
handle.addEventListener('pointerdown', dragHeader);

// ---------- splitters between the panes of each split view ----------
const stacked = phoneLayout;
/** Defaults and minimum px of [first, second] pane, side by side and stacked; `strip`: collapses to a strip. */
const SPLITS = {
  board: { def: [0.4, 0.45], min: [[180, 320], [96, 140]], strip: true },
  history: { def: [0.4, 0.45], min: [[180, 320], [96, 140]], strip: true },
  db: { def: [{ px: 208 }, 0.3], min: [[128, 320], [64, 140]] },
};
/** Wires one splitter; returns `expand()`, which restores a collapsed first pane. */
function initSplitter(sp) {
  const id = sp.dataset.split, cfg = SPLITS[id], view = sp.parentElement, first = sp.previousElementSibling;
  Object.assign(sp, { tabIndex: 0 });
  sp.setAttribute('role', 'separator');
  sp.setAttribute('aria-controls', first.id);
  sp.setAttribute('aria-valuemin', '0');
  sp.setAttribute('aria-valuemax', '100');
  sp.title = `Drag or use the arrow keys to resize; double-click to ${cfg.strip ? 'collapse or expand' : 'reset'}`;
  let ratio = 0.4, strip = false;
  const geo = () => {
    const st = stacked.matches, cs = getComputedStyle(view), r = view.getBoundingClientRect();
    const [a, b] = st ? [parseFloat(cs.paddingTop), parseFloat(cs.paddingBottom)] : [parseFloat(cs.paddingLeft), parseFloat(cs.paddingRight)];
    const total = (st ? r.height : r.width) - a - b - (st ? sp.offsetHeight : sp.offsetWidth);
    return { st, total, start: (st ? r.top : r.left) + a, min: cfg.min[st ? 1 : 0] };
  };
  /** Applies a state; `ratio` is ignored while collapsed. `minA`: 0 while dragging a collapsible split. */
  const set = (want, save, minA) => {
    const g = geo();
    strip = !!want.strip;
    if (!strip) ratio = clampRatio(want.ratio, g.total, minA ?? g.min[0], g.min[1]);
    view.classList.toggle(STRIP_CLASS, strip);
    view.style.setProperty('--split', ratio.toFixed(4));
    sp.setAttribute('aria-orientation', g.st ? 'horizontal' : 'vertical');
    sp.setAttribute('aria-valuenow', String(Math.round((strip ? STRIP_PX / g.total : ratio) * 100)));
    if (save) writeSplit(localStorage, id, g.st, { strip, ratio });
  };
  const load = () => {
    const g = geo();
    if (g.total <= 0) return; // hidden view
    const s = readSplit(localStorage, id, g.st);
    ratio = clampRatio(s.ratio ?? defaultRatio(cfg.def[g.st ? 1 : 0], g.total), g.total, ...g.min);
    set({ strip: cfg.strip && s.strip, ratio }, false);
  };
  /** Collapses or restores the last stored width. */
  const collapse = (on) => { writeSplit(localStorage, id, stacked.matches, { strip: on }); load(); };
  new ResizeObserver(load).observe(view); // also fires when a hidden view is shown and when orientation flips
  sp.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('dragging');
    document.body.classList.add('resizing');
    const g = geo();
    const pos = (ev) => (g.st ? ev.clientY : ev.clientX) - g.start;
    const p0 = pos(e), grab = p0 - (strip ? STRIP_PX : ratio * g.total); // keep the handle where it was grabbed
    let moved = false;
    const move = (ev) => {
      if (!moved && Math.abs(pos(ev) - p0) < 3) return; // a click, or half of a double-click
      moved = true;
      const px = pos(ev) - grab;
      if (cfg.strip) set(dragSplit(px, g.total, g.min[1]), false, 0);
      else set({ ratio: px / g.total }, false);
    };
    const end = () => {
      sp.removeEventListener('pointermove', move);
      sp.removeEventListener('pointerup', end);
      sp.removeEventListener('pointercancel', end);
      sp.classList.remove('dragging');
      document.body.classList.remove('resizing');
      if (!moved) return;
      set({ strip, ratio }, !strip);
      if (strip) collapse(true); // keeps the width stored before this drag
    };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', end);
    sp.addEventListener('pointercancel', end);
  });
  sp.addEventListener('keydown', (e) => {
    const g = geo();
    const next = cfg.strip
      ? keySplit(e.key, e.shiftKey, { strip, ratio }, g.total, ...g.min)
      : { ratio: keyRatio(e.key, e.shiftKey, ratio, g.total, ...g.min) };
    if (!next || next.ratio === null) return;
    e.preventDefault();
    if (next.strip) collapse(true);
    else if (next.ratio === undefined) collapse(false);
    else set(next, true);
  });
  sp.addEventListener('dblclick', () => {
    if (cfg.strip) return collapse(!strip);
    localStorage.removeItem(splitKey(id, stacked.matches));
    load();
  });
  return { expand: () => collapse(false) };
}
const splitters = Object.fromEntries([...document.querySelectorAll('.splitter[data-split]')].map(sp => [sp.dataset.split, initSplitter(sp)]));
$('#history-expand').addEventListener('click', () => { splitters.history.expand(); $('#history-q').focus(); });

// ---------- state ----------
/** [stuck] texts on the last board, so each is toasted once (PRD "Standing checks"). */
const stuckSeen = { primed: false, texts: new Set() };
const state = { board: null, selected: null, sub: 'terminal', view: 'board', histSelected: null, hello: null, update: null };
const detailContent = $('#detail-content');

function syncPhoneBoard() {
  $('#view-board').classList.toggle('phone-detail', phoneLayout.matches && Boolean(state.selected));
}
phoneLayout.addEventListener('change', syncPhoneBoard);
window.addEventListener('popstate', () => {
  const hash = location.hash.slice(1);
  if (hash.startsWith('agent=')) {
    const [id, sub] = decodeURIComponent(hash.slice(6)).split('/');
    state.view = 'board';
    state.selected = id;
    state.sub = ['terminal', 'diff', 'events'].includes(sub) ? sub : 'terminal';
    showBoardFromHistory();
  } else if (!hash || ['usage', 'history', 'db', 'improve'].includes(hash)) {
    state.selected = null;
    state.view = hash || 'board';
    show(state.view);
  }
});
function showBoardFromHistory() {
  for (const v of ['board', 'usage', 'history', 'db', 'improve']) $(`#view-${v}`).hidden = v !== 'board';
  $('#usagebar').setAttribute('aria-pressed', 'false');
  syncPhoneBoard();
  if (!state.board || !state.selected) return;
  if (isDelegatorSel(state.selected)) selectDelegatorFromHistory(state.selected);
  else selectFromHistory(state.selected);
}
$('#detail-back').addEventListener('click', () => {
  if (phoneLayout.matches && state.selected) {
    if (location.hash.startsWith('#agent=')) history.back();
    else { state.selected = null; history.replaceState({}, '', location.pathname + location.search); syncPhoneBoard(); }
  }
  else { state.selected = null; location.hash = ''; syncPhoneBoard(); }
});

// ---------- views ----------
$('#home').addEventListener('click', (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return; // open in a new tab or window
  e.preventDefault();
  show('board');
});
function show(view) {
  state.view = view;
  for (const b of document.querySelectorAll('#home, .pop button[data-view]')) markCurrent(b);
  $('#usagebar').setAttribute('aria-pressed', String(view === 'usage'));
  for (const v of ['board', 'usage', 'history', 'db', 'improve']) $(`#view-${v}`).hidden = v !== view;
  if (view !== 'board') closeTerm();
  syncPhoneBoard();
  if (view === 'history') loadHistory();
  if (view === 'usage') loadUsage();
  if (view === 'db') loadTables();
  if (view === 'improve') { renderImproveWorkers(); loadImprove(); }
  const next = view === 'board' ? (state.selected ? `agent=${state.selected}` : '') : view;
  if (location.hash !== (next ? `#${next}` : '')) history.pushState({}, '', next ? `#${next}` : location.pathname + location.search);
}

// ---------- live board ----------
function connect() {
  const es = new EventSource('/dash/stream');
  es.addEventListener('hello', (e) => {
    const hello = JSON.parse(e.data);
    const next = afterHello(state.hello, hello, state.update);
    state.hello ||= hello;
    if (next.reload) return location.reload();
    if (next.update !== state.update) { state.update = next.update; renderUpdate(); toast(`Updated to ${next.update.to}`); }
  });
  es.addEventListener('update', (e) => {
    const progress = JSON.parse(e.data);
    if (progress.error) toast(`Update: ${progress.error}`, true);
    state.update = progress;
    renderUpdate();
  });
  es.addEventListener('board', (e) => {
    state.board = JSON.parse(e.data);
    render();
    for (const text of newStuck(stuckSeen, state.board)) toast(text, true, 12000);
    if (state.pending) { const id = state.pending; state.pending = null; select(id); }
  });
  es.addEventListener('host', (e) => { state.host = JSON.parse(e.data); renderSys(); });
  es.onopen = () => { $('#conn').className = 'conn live'; put($('#conn'), h('span', { class: 'long', text: 'live' })); $('#conn').title = 'Live updates: connected'; };
  es.onerror = () => {
    $('#conn').className = 'conn down'; put($('#conn'), h('span', { class: 'long', text: 'reconnecting…' })); $('#conn').title = 'Live updates: reconnecting…';
    // An error status (a proxy's 502 while the broker restarts) ends an EventSource for good: open another.
    if (es.readyState === 2) setTimeout(connect, 3000);
  };
}

// ---------- update (PRD "Update from the dashboard") ----------
/** The popover's update section: one element, kept across the popover's re-renders. */
const updateBox = document.createElement('div');
updateBox.className = 'update';
function renderUpdate() {
  const v = updateView(state.update);
  put(updateBox,
    h('button', { type: 'button', disabled: v.busy, onclick: checkUpdate }, 'Check for update'),
    v.text ? h('span', { class: v.error ? 'err' : '', role: 'status', text: v.text }) : null,
    v.commits.length ? h('ul', {}, v.commits.map(c => h('li', { text: c }))) : null,
    v.apply ? h('button', { type: 'button', onclick: applyUpdate }, 'Update and restart') : null);
}
async function checkUpdate() {
  state.update = { checking: true };
  renderUpdate();
  try { state.update = { report: await api.post('/dash/update/check') }; } catch (e) { state.update = { error: e.message }; }
  renderUpdate();
}
async function applyUpdate() {
  const { report } = state.update;
  if (!confirm(`Update to ${report.latest} and restart the broker? Running workers and test jobs keep going.`)) return;
  state.update = { phase: 'pulling', to: report.latest };
  renderUpdate();
  try {
    const r = await api.post('/dash/update/apply');
    if (r.upToDate) state.update = { report: { ...report, behind: 0, current: r.current } };
  } catch (e) { state.update = { error: e.message }; }
  renderUpdate();
}

function render() {
  const b = state.board;
  document.title = b.blocked ? `(${b.blocked}) Hauptling` : 'Hauptling';
  renderGpu(b.gpu, b.tests);
  renderSys();
  renderLocalDown(b.localDown);
  renderBoard(b);
  syncPhoneBoard();
  if (state.view === 'improve') renderImproveWorkers();
  if (isDelegatorSel(state.selected)) renderDelegator();
  else if (state.selected && renamedTo(state.selected)) select(state.selected);
  else if (state.selected) {
    const a = b.agents.find(x => x.id === state.selected);
    if (a) {
      const detail = detailContent;
      renderDetailHead(a, detail);
      if (state.sub === 'terminal') {
        // A starting agent shows the wheel where the terminal will be; swap it when the step changes or the start ends.
        const waiting = detail.querySelector('.body > .wheel');
        if (starting(a)) { if (waiting) waiting.replaceWith(wheel(h, a, { centred: true })); else renderSub(detail, a); }
        else if (waiting || (a.is.active && (!state.term || state.term.ended))) renderSub(detail, a);
      }
    }
  }
}

/** A 0–100 % history as a small line graph; null samples break the line. */
function spark(values, label, { W = 60, H = 16, n = 120, cls = 'spark' } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', cls); svg.setAttribute('width', W); svg.setAttribute('height', H); svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label);
  const x = (i) => ((i + n - values.length) / (n - 1)) * W;
  const y = (v) => H - 1 - (Math.min(100, Math.max(0, v)) / 100) * (H - 2);
  let d = '';
  values.forEach((v, i) => { if (v == null) return; d += `${d && values[i - 1] != null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function metric(name, v, values, title) {
  const mins = Math.round(((state.host?.every_s || 5) * 120) / 60);
  return h('span', { class: `metric${name ? ` m-${name.toLowerCase()}` : ''}`, title: `${title}; graph: last ${mins} min` }, name ? `${name} ` : null, h('b', { text: v == null ? '?' : `${v}%` }), spark(values, `${name} over the last ${mins} minutes`));
}

const hostMenuOpener = () => ({ type: 'button', class: 'sysbtn', 'aria-haspopup': 'dialog', 'aria-label': 'Hosts: load and role of each host; opens the host switcher', onclick: () => openHostMenu() });
const sysButton = h('button', hostMenuOpener());
function renderSys() {
  const l = state.host;
  if (!l) return;
  // The load figures are one chip: it opens the host switcher. The button stays, so it keeps keyboard focus.
  if (!sysButton.isConnected) put($('#sys'), sysButton);
  put(sysButton, l.name ? h('span', { class: 'hostname', title: `Host: ${l.name}`, text: l.name }) : null, metric('CPU', l.cpu, l.hist.cpu, 'Host CPU in use, all cores'), metric('Mem', l.mem, l.hist.mem, 'Host memory in use'));
  renderGpuUtil();
}
/** The popover's GPU utilization: it opens the host info panel too. */
function renderGpuUtil() {
  const l = state.host, g = $('#gpu .gpu-util');
  if (l && g) put(g, h('button', { ...hostMenuOpener(), 'aria-label': 'Host info: load, disks, GPU and what work costs per repo', onclick: () => openHostInfo('hub') }, metric('', l.gpu, l.hist.gpu, 'GPU utilization')));
}

// ---------- host info panel ----------
let hostInfoTimer = null;
function closeHostInfo() {
  clearTimeout(hostInfoTimer);
  hostInfoTimer = null;
  $('#hostinfo')?.remove();
}
/** Host info (PRD "Where it shows"): the hub's full panel, or a satellite's gauges, graphs and role. `host` is `hub` or a satellite's name. */
async function openHostInfo(host = 'hub') {
  if ($('#hostinfo')) return closeHostInfo();
  const name = host || 'hub', q = encodeURIComponent(name);
  const body = h('div', { class: 'hi-body' }, h('p', { class: 'empty', text: 'Loading…' }));
  const close = h('button', { type: 'button', onclick: closeHostInfo }, 'Close');
  const box = h('div', { class: 'rp-box hi-box' }, h('div', { class: 'panelhead' }, h('h2', { id: 'hi-h', text: name === 'hub' ? 'Host info' : `Host info: ${name}` }), close), body);
  const back = h('div', { id: 'hostinfo', class: 'rp-back', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'hi-h' }, box);
  back.addEventListener('click', (e) => { if (e.target === back) closeHostInfo(); });
  back.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeHostInfo(); });
  document.body.append(back);
  close.focus();
  const load = async () => {
    if (!$('#hostinfo')) return;
    let next = 5000;
    try {
      const hub = name === 'hub';
      const [i, live, day] = await Promise.all([
        hub ? api.get('/dash/hostinfo') : null,
        api.get(`/dash/host-stats?host=${q}&res=5s&limit=720`),
        api.get(`/dash/host-stats?host=${q}&res=1m&limit=1440`),
      ]);
      if (!$('#hostinfo')) return;
      if (i?.pending) next = 1000;
      const role = live.roles?.[name] ?? null;
      const row = state.board?.hosts?.find(x => x.name === name) ?? null;
      const graphs = h('div', { class: 'hi-graphs' }, trendGraph('Last hour', live.history), trendGraph('Last 24 hours', day.history));
      const roles = rolePanel(name, role, row);
      if (hub) {
        const rows = repoRows(i);
        const table = (heads, lines) => h('table', { class: 'grid' },
          h('thead', {}, h('tr', {}, heads.map(t => h('th', { text: t })))),
          h('tbody', {}, lines.map(r => h('tr', {}, r.map(c => h('td', { title: c, text: c }))))));
        const boxes = containerRows(i), disk = dockerDisk(i), log = logLines(i);
        const logBox = log.length ? h('pre', { class: 'hi-log', tabindex: '0', 'aria-label': 'Broker log, last lines' }, log.map(l => h('span', { class: l.bad ? 'bad' : '', text: `${l.text}\n` }))) : null;
        const was = $('.hi-log'), logAt = was ? [was.scrollLeft, was.scrollTop] : null;
        put(body,
          h('div', { class: 'hi-gauges' }, gauges(i).map(g => h('div', { class: 'acct' },
            h('div', { class: `meter wide ${g.level}`, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(g.pct ?? 0)), 'aria-label': g.label },
              h('span', { text: g.label }), h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${Math.min(100, g.pct ?? 0)}%` })), h('span', { class: 'val', text: g.text })),
            h('span', { class: 'resets', text: g.detail })))),
          graphs, roles,
          h('dl', { class: 'hi-facts' }, facts(i).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
          h('h3', { text: 'What work costs, per repo' }),
          h('p', { class: 'empty', text: 'Medians of recent runs. Tests: run time, peak RAM, cores (what the queue counts a job as). Implementation: spawn to first report. Start: each step of bringing a worker up.' }),
          rows.length ? h('table', { class: 'grid' },
            h('thead', {}, h('tr', {}, ['Repo', 'Tests', 'GPU tests', 'Implementation', 'Start'].map(t => h('th', { text: t })))),
            h('tbody', {}, rows.map(r => h('tr', {}, r.map(c => h('td', { title: c, text: c }))))))
            : h('p', { class: 'empty', text: 'Nothing measured yet.' }),
          i.containers ? [h('h3', { text: 'Containers' }), boxes.length ? table(['Container', 'What', 'CPU now', 'Memory now'], boxes) : h('p', { class: 'empty', text: 'No Hauptling container is running.' })] : null,
          disk.rows.length ? [h('h3', { text: 'Docker disk' }), table(['Kind', 'Count', 'Size', 'Reclaimable'], disk.rows), disk.hint ? h('p', { class: 'empty', text: disk.hint }) : null] : null,
          logBox ? [h('h3', { text: 'Broker log' }), logBox] : null);
        if (logBox) [logBox.scrollLeft, logBox.scrollTop] = logAt || [0, logBox.scrollHeight]; // opens at the newest line
      } else {
        const l = live.latest;
        const facts = [['Role', roleLabel(role)], ['Uptime', l?.uptimeSec != null ? secs(l.uptimeSec) : '–'], ['Last wake', l?.lastWakeAt ? clock(l.lastWakeAt) : '–'], ['Model', l?.llm?.model ?? '–']];
        put(body,
          h('div', { class: 'hi-gauges' }, hostGauges(live.summary).map(g => h('div', { class: 'acct' },
            h('div', { class: `meter wide ${g.level}`, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(g.pct ?? 0)), 'aria-label': g.label },
              h('span', { text: g.label }), h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${Math.min(100, g.pct ?? 0)}%` })), h('span', { class: 'val', text: g.text }))))),
          graphs, roles,
          h('dl', { class: 'hi-facts' }, facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])));
      }
    } catch (e) { put(body, h('p', { class: 'no', text: e.message })); }
    if ($('#hostinfo')) hostInfoTimer = setTimeout(load, next);
  };
  load();
}

/** One window of host history: a wide line per metric (the Host info graphs). */
function trendGraph(title, history) {
  const n = history?.length ?? 0;
  return h('div', { class: 'hi-graph' }, h('h3', { text: title }), n
    ? HOST_METRICS.map(m => h('div', { class: 'hi-trend' }, h('span', { text: m.label }),
      spark(historyPoints(history, m.key), `${m.label}, ${title.toLowerCase()}`, { W: 600, H: 48, n: Math.max(n, 2), cls: 'spark big' })))
    : h('p', { class: 'empty', text: 'No samples yet.' }));
}

/** A host's role and, for a satellite, its pin buttons (`satellite role`); the hub's role is shown, not pinned. */
function rolePanel(name, role, row) {
  const badge = h('span', { class: `hm-role ${roleClass(role)}`, text: `Role: ${roleLabel(role)}${row?.pin ? ` (pinned ${row.pin})` : ''}` });
  if (name === 'hub') return h('div', { class: 'hi-roles' }, badge, h('span', { class: 'empty', text: 'The hub takes its own work; its role is shown, not pinned.' }));
  return h('div', { class: 'hi-roles' }, badge, h('span', { class: 'hm-pins', role: 'group', 'aria-label': `Role pin for ${name}` }, pinButtons(row?.pin ?? null).map(p => h('button', {
    type: 'button', 'aria-pressed': String(p.current), class: p.current ? 'on' : '', title: `hauptling satellite role ${name} ${p.pin}`,
    onclick: () => act('satellite.role', { host: name, role: p.pin }, `${name} role ${p.pin}`).then(loadUsage),
  }, p.label))));
}

// ---------- host switcher ----------
let hostMenuTimer = null;
function closeHostMenu() {
  clearTimeout(hostMenuTimer);
  hostMenuTimer = null;
  $('#hostmenu')?.remove();
}
/** One compact row per host: name, role, CPU/GPU/Mem/VRAM % with sparklines, and the hottest temperature. */
function hostRow(x) {
  const s = x.summary || {};
  return h('div', { class: 'hm-row' },
    h('button', { type: 'button', class: 'hm-name', 'aria-label': `Host info: ${x.name}`, onclick: () => { closeHostMenu(); openHostInfo(x.name); } }, h('span', { class: 'mono', text: x.name })),
    h('span', { class: `hm-role ${roleClass(x.role)}`, text: roleLabel(x.role) }),
    h('span', { class: 'hm-metrics' }, HOST_METRICS.map(m => h('span', { class: `metric m-${m.key}`, title: `${m.label} now: ${pctText(s[m.key])}` },
      `${m.label} `, h('b', { text: pctText(s[m.key]) }), spark(historyPoints(x.history, m.key), `${m.label} over the last 5 minutes`)))),
    h('span', { class: 'hm-temp', title: 'Hottest temperature now', text: tempText(s.temp) }));
}
/** The host switcher (PRD "Where it shows"): opened from the header chip; polls the stats every 5 s while open. */
async function openHostMenu() {
  if ($('#hostmenu')) return closeHostMenu();
  const body = h('div', { class: 'hm-rows' }, h('p', { class: 'empty', text: 'Loading…' }));
  const close = h('button', { type: 'button', onclick: closeHostMenu }, 'Close');
  const box = h('div', { class: 'rp-box hm-box' }, h('div', { class: 'panelhead' }, h('h2', { id: 'hm-h', text: 'Hosts' }), close), body);
  const back = h('div', { id: 'hostmenu', class: 'rp-back', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'hm-h' }, box);
  back.addEventListener('click', (e) => { if (e.target === back) closeHostMenu(); });
  back.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeHostMenu(); });
  document.body.append(back);
  close.focus();
  const load = async () => {
    if (!$('#hostmenu')) return;
    try {
      const rows = switcherRows(await api.get('/dash/host-stats?res=5s&limit=60'));
      if (!$('#hostmenu')) return;
      put(body, rows.length ? rows.map(hostRow) : h('p', { class: 'empty', text: 'No host has reported stats yet.' }));
    } catch (e) { put(body, h('p', { class: 'no', text: e.message })); }
    if ($('#hostmenu')) hostMenuTimer = setTimeout(load, 5000);
  };
  load();
}

/** CPU test jobs, for the tooltips: the limit, what runs and what retries. */
const testsTip = (q) => `CPU test jobs${q.auto ? `: as many as the host's free RAM and cores fit (at most ${q.limit}), sized by each repo's measured runs` : `, up to ${q.limit} at once, one per repo`}${[...q.running, ...(q.retrying || [])].length ? `\n${[
  ...q.running.map(r => `${r.id} ${r.purpose}${r.agent ? ` · ${r.agent}` : ''} · ${r.repo} · ${ago(r.claimed_at)}${r.retry ? ` · ${r.retry}` : ''}`),
  ...(q.retrying || []).map(r => `${r.id} ${r.purpose}${r.agent ? ` · ${r.agent}` : ''} · ${r.repo} · ${r.retry}`)].join('\n')}` : ''}`;
function testDetails(q) {
  return [q.running.map(r => h('span', { class: 'mono' }, `▶ ${r.agent || r.id} ${r.repo.split('/').pop()}${r.retry ? ` ${r.retry}` : ''} `, progressBar(r))),
    (q.retrying || []).map(r => h('span', { class: 'mono', text: `↻ ${r.agent || r.id} ${r.retry}` })),
    q.queued ? h('span', { text: `· ${q.queued} queued` }) : null];
}

/** A running job's progress: a bar (time against the typical run; sliding when there is none yet) and "1:23 / ~3:10 · 4 done". */
function progressBar(t) {
  const p = testProgress(t);
  return h('span', { class: `tprog${p.over ? ' over' : ''}`, title: p.tip },
    h('span', { class: `track${p.pct == null ? ' busy' : ''}` }, h('span', { class: 'fill', style: p.pct == null ? '' : `width:${Math.round(p.pct * 100)}%` })),
    h('span', { class: 'val', text: p.label }));
}

/** "Run now" for a queued CPU test job: starts it past the concurrency limit. */
function runNow(t) {
  if (t?.state !== 'queued' || t.gpu || t.host) return null;
  return h('button', { title: `Start ${t.id} now, past the test concurrency limit`, onclick: (e) => { e.stopPropagation(); act('test.run', { id: t.id }, `${t.id} started`); } }, 'Run now');
}

/**
 * The ⋯ button and its popover, which holds the CPU test jobs and the GPU: state, utilization, free VRAM,
 * jobs and queue controls. `g` and `tq` are unset until the first board arrives.
 */
function renderGpu(g, tq) {
  const el = $('#gpu');
  const open = el.classList.contains('open');
  const tests = tq ? h('div', { class: 'cputests', title: testsTip(tq) }, h('b', { text: tq.auto ? `Tests ${tq.running.length} running` : `Tests ${tq.running.length}/${tq.limit}` }), testDetails(tq)) : null;
  if (!g?.available) {
    put(el, moreMenu(open, 'Views, status, theme and report', tests, h('div', {}, h('b', { text: g ? 'GPU: none' : 'GPU: ?' }))));
    return;
  }
  const running = g.running[0];
  const gpuState = g.paused ? 'paused' : running ? 'busy' : 'idle';
  const gpu = h('div', {}, h('b', { text: `GPU ${gpuState}` }), h('span', { class: 'gpu-util' }),
    h('span', { title: 'Free VRAM / what a job waits for', text: `${g.freeMB ?? '?'} MiB free` }),
    running ? h('span', { class: 'mono' }, `▶ ${running.id}${running.agent ? ` (${running.agent})` : ''} `, progressBar(running)) : null,
    g.queued.length ? h('span', { text: `${g.queued.length} queued${g.queued.some(q => q.waiting_since) ? ' · waiting for VRAM' : ''}` }) : null,
    g.paused
      ? h('button', { onclick: () => act('gpu.resume', {}, 'GPU queue resumed') }, 'Resume')
      : [h('button', { onclick: () => act('gpu.pause', {}, 'GPU queue paused; the running job finishes') }, 'Pause'),
        running ? h('button', { class: 'danger', onclick: () => confirm(`Kill ${running.id} and requeue it?`) && act('gpu.pause', { now: true }, `Paused; ${running.id} requeued`) }, 'Pause now') : null]);
  const tip = [tq ? testsTip(tq) : null, `GPU ${g.paused ? 'paused' : running ? `busy: ${running.id}${running.agent ? ` (${running.agent})` : ''}` : 'idle'} · ${g.freeMB ?? '?'} MiB free${g.queued.length ? ` · ${g.queued.length} queued` : ''}`].filter(Boolean).join('\n');
  put(el, moreMenu(open, `${tip}\n(click for views, details and queue controls)`, tests, gpu));
  renderGpuUtil();
}

/** The ⋯ button and its popover: the view links, the status sections, theme and report, the update section. */
function moreMenu(open, title, ...status) {
  const link = (view, text) => {
    const b = h('button', { type: 'button', 'data-view': view, onclick: () => { closeMore(); show(view); } }, text);
    markCurrent(b);
    return b;
  };
  const label = 'Views, tests and GPU, theme and report';
  const usageLink = link('usage', 'Usage');
  usageLink.className = 'phone-view';
  const news = state.board?.update;
  const waiting = waitingCount(state.board);
  const note = [news ? `${news.behind} new commit${news.behind === 1 ? '' : 's'} on main` : null, waiting ? `${waiting} Improve worker${waiting === 1 ? ' needs' : 's need'} you` : null].filter(Boolean).join(', ') || null;
  return [h('button', { class: `more-btn${note ? ' has-update' : ''}`, type: 'button', title: note ? `${title}\n${note}` : title, 'aria-label': note ? `${label} (${note})` : label, 'aria-expanded': String(open) }, '⋯'),
    h('div', { class: 'pop', role: 'group', 'aria-label': label },
      h('div', { class: 'views' }, link('board', 'Board'), usageLink, link('history', 'History'), link('db', 'Database'), link('improve', waiting ? `Improve (${waiting})` : 'Improve')),
      h('div', { class: 'status' }, h('button', { class: 'phone-host-link', type: 'button', onclick: openHostMenu }, 'Host load and GPU details'), status),
      h('div', { class: 'actions' }, themeButton, reportButton),
      updateBox)];
}
/** Marks the title (it leads to the board) or a popover view link when its view is shown. */
function markCurrent(b) {
  if ((b.dataset.view || 'board') === state.view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
}

/** With satellites joined (the board has `hosts`): a small muted chip naming the agent's host; none otherwise. */
function hostChip(a) {
  if (!state.board?.hosts) return null;
  const info = state.board.hosts.find(x => x.name === a.host);
  const paused = Boolean(info?.paused);
  const title = a.host_state
    ? `host ${a.host_state}${paused ? ' (paused)' : ''}`
    : paused ? `${a.host} is paused: no new placements` : `runs on ${a.host}`;
  return h('span', { class: `chip host${paused ? ' paused' : ''}`, title, text: paused ? `${a.host} · paused` : a.host });
}
function copyIdButton(id) {
  return h('button', {
    type: 'button',
    class: 'copy-id',
    title: `Copy full id: ${id}`,
    'aria-label': `Copy full id ${id}`,
    onclick: () => {
      if (!navigator.clipboard?.writeText) return toast('Copy failed: no clipboard access', true);
      navigator.clipboard.writeText(id).then(() => toast('Copied id'), () => toast('Copy failed', true));
    },
  }, 'Copy id');
}
function card(a) {
  const me = modelEffort(a), br = branchLabel(a), bill = billingLabel(a);
  const meta = [
    h('span', { class: 'aid', title: a.id }, vbadge(a.vendor), h('span', { class: 'mono', text: shortId(a.id) })),
    me ? h('span', { text: me }) : null,
    bill ? h('span', { class: 'chip', title: 'Billed via API key', text: bill }) : null,
    br ? h('span', { class: 'mono', text: br }) : null,
    hostChip(a),
    a.pr_url ? h('a', { href: a.pr_url, target: '_blank', rel: 'noopener', onclick: (e) => e.stopPropagation(), text: `PR #${a.pr_number}` }) : null,
    a.gate ? h('span', { text: `gate: ${a.gate}` }) : null,
    // A plan task (PRD "Software Factory" part 2): its plan and task name, and what it still waits on or merges after.
    a.plan ? h('span', { class: 'chip', title: `Plan ${a.plan}, task ${a.task}${a.waits_on?.length ? `; waits on ${a.waits_on.join(', ')}` : ''}`, text: `plan ${a.plan} · ${a.task}${a.waits_on?.length ? ` · waits on ${a.waits_on.join(', ')}` : ''}` }) : null,
    a.ci_note ? h('span', { class: 'chip fail', text: `CI failed ${a.ci_note.slice(0, 7)}` }) : null,
    testChip(a.test),
    testChip(a.host_test),
    ...[a.test, a.host_test].filter(t => t?.blocked).map(t => h('span', { class: 'chip fail', text: `${testLabel(t)} ${t.blocked}` })),
    a.ended || a.is.paused || a.is.restarting ? null : runNow(a.test),
    usageChips(a.usage),
  ];
  const wh = waitHeading(a.reset_wait);
  const titleEl = wh
    ? h('span', { class: 'title', title: a.headline || a.title }, wh.prefix, wh.resets_at ? cdSpan(wh.resets_at) : null)
    : h('span', { class: 'title', title: a.headline || a.title, text: a.headline || a.title });
  const el = h('div', { class: `card ${dotState(a)}${state.selected === a.id ? ' selected' : ''}`, 'data-id': a.id, role: 'button', tabindex: '0', onclick: (e) => {
    if (selectionAllowsCardOpen(window.getSelection(), el)) select(a.id);
  }, onkeydown: (e) => e.key === 'Enter' && select(a.id) },
    h('span', { class: `dot ${dotState(a)}`, title: a.host_state ? `host ${a.host_state}` : a.shown }),
    titleEl,
    h('span', { class: 'elapsed', title: `started ${clock(a.created_at)}`, text: ago(a.created_at) }),
    a.headline ? h('div', { class: 'prompt', title: `Prompt: ${a.title}`, text: a.title }) : null,
    wheel(h, a), startFailure(h, a), stuckLines(h, a), resetWaitBlock(a),
    h('div', { class: 'meta' }, movable(a) ? queueBadge(a, () => el) : null, meta),
  );
  if (movable(a)) dragSource(el, a);
  return el;
}

// ---------- queue order: drag a queued card onto another, or Alt+↑/↓/Home on it (PRD "Queue priority") ----------
let drag = null; // { a, el, over: { id, side } | null } while a card is being dragged; the board isn't re-rendered then
/** Marks where the dragged card would land under this point: a line on the target card. */
function dragOver(x, y) {
  const el = document.elementFromPoint(x, y)?.closest('#board .card');
  const b = el && state.board.agents.find(a => a.id === el.dataset.id);
  clearDropLine();
  const columns = Boolean(el) && el.offsetWidth * 1.5 < el.parentElement.clientWidth;
  drag.over = b && canDrop(drag.a, b) ? { id: b.id, side: dropSide({ x, y }, el.getBoundingClientRect(), columns) } : null;
  if (drag.over) el.classList.add(`drop-${drag.over.side}`, ...(columns ? ['drop-side'] : []));
  return Boolean(drag.over);
}
const clearDropLine = () => document.querySelectorAll('.drop-before, .drop-after').forEach(el => el.classList.remove('drop-before', 'drop-after', 'drop-side'));
function dragStart(el, a) {
  drag = { a, el, over: null };
  el.classList.add('dragging');
}
function dragEnd(drop) {
  if (!drag) return;
  const { a, el, over } = drag;
  drag = null;
  el.classList.remove('dragging');
  clearDropLine();
  renderBoard(state.board); // updates that arrived during the drag
  if (drop && over) moveQueued(a.id, { [over.side]: over.id });
}
async function moveQueued(id, to) {
  try { await api.post(`/dash/agents/${encodeURIComponent(id)}/move`, to); }
  catch (e) { toast(`move: ${e.message}`, true); }
}
function dragSource(el, a) {
  el.classList.add('movable');
  el.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown Alt+Home');
  el.addEventListener('keydown', (e) => {
    const key = e.altKey && { ArrowUp: 'up', ArrowDown: 'down', Home: 'top' }[e.key];
    if (!key) return;
    e.preventDefault(); // Alt+Home is the browser's home page
    const to = keyMove(state.board.agents, a.id, key);
    if (to) moveQueued(a.id, to);
  });
}
/** "#2": the card's place in its delegator's queue, and the handle for dragging it by touch or pen. */
function queueBadge(a, card) {
  return h('span', { class: 'qpos', draggable: 'true', title: `#${a.queue} in ${a.delegator}'s queue. Drag to reorder, or Alt+↑/↓/Home on the card.`, text: `⠿ #${a.queue}`,
    onclick: (e) => e.stopPropagation(),
    ondragstart: (e) => {
      if (drag) { e.preventDefault(); return; } // a touch drag owns it
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', a.id); // Firefox starts no drag without data
      dragStart(card(), a);
    },
    ondragend: () => dragEnd(false),
    onpointerdown: (e) => {
      if (e.pointerType === 'mouse' || drag) return; // the mouse uses native drag and drop
      e.preventDefault();
      const handle = e.currentTarget;
      handle.setPointerCapture(e.pointerId);
      dragStart(card(), a);
      const move = (ev) => { if (drag) dragOver(ev.clientX, ev.clientY); };
      const end = (ev) => {
        for (const [type, fn] of [['pointermove', move], ['pointerup', end], ['pointercancel', end]]) handle.removeEventListener(type, fn);
        dragEnd(ev.type === 'pointerup');
      };
      for (const [type, fn] of [['pointermove', move], ['pointerup', end], ['pointercancel', end]]) handle.addEventListener(type, fn);
    } });
}
$('#board').addEventListener('dragover', (e) => { if (drag && dragOver(e.clientX, e.clientY)) e.preventDefault(); });
$('#board').addEventListener('drop', (e) => { if (drag) { e.preventDefault(); dragEnd(true); } });

/** "gate", "GPU test", "host gate" (a host job: the repo's "host" suite run on the host, PRD "Host tests in the gate"). */
const testLabel = (t) => `${t.host ? 'host ' : t.gpu ? 'GPU ' : ''}${t.purpose === 'gate' ? 'gate' : 'test'}`;

function testChip(t) {
  if (!t) return null;
  const label = testLabel(t);
  if (t.state === 'running') return h('span', { class: 'chip run', title: testProgress(t).tip }, `${label} `, progressBar(t));
  if (!t.status) return h('span', { class: 'chip run', text: `${label} ${t.state}` });
  return h('span', { class: `chip ${t.status}`, title: `${t.id} ${clock(t.at)}${t.timing ? `\n${t.timing}` : ''}`, text: `${label} ${t.status} ${t.passed ?? 0}/${(t.passed ?? 0) + (t.failed ?? 0)}` });
}

/** Agent detail: the running test job's bar and its latest output line. */
function testRunning(t) {
  const p = testProgress(t);
  return h('div', { class: 'testrun' },
    h('div', {}, h('b', { text: `${testLabel(t)} ${p.step || 'running'} ` }), progressBar(t)),
    p.line ? h('div', { class: 'mono tline', title: p.line, text: p.line }) : null);
}

const money = (usd, estimated) => fmtMoney(usd, estimated) ?? '$?';
function usageChips(u) {
  if (!u) return null;
  const cost = fmtMoney(u.cost_usd, u.cost_estimated);
  const hasTok = u.tokens_in != null || u.tokens_out != null;
  if (u.context_pct == null && !cost && !hasTok) return null;
  return h('span', { class: 'usagechips', title: `${kfmt(u.tokens_in)} in / ${kfmt(u.tokens_out)} out tokens${u.cost_estimated ? ' · cost estimated' : ''}` },
    u.context_pct != null ? h('span', { text: `ctx ${Math.round(u.context_pct)}%` }) : null,
    cost ? h('span', { text: cost }) : null,
    hasTok ? h('span', { text: `${kfmt(u.tokens_in)}/${kfmt(u.tokens_out)} tok` }) : null);
}

/** Board groups (delegator · repo) collapsed to status dots, remembered per browser. */
const shutGroups = new Set((() => { try { return JSON.parse(localStorage.getItem('hl-groups-shut') || '[]'); } catch { return []; } })());
function toggleGroup(key) {
  if (!shutGroups.delete(key)) shutGroups.add(key);
  localStorage.setItem('hl-groups-shut', JSON.stringify([...shutGroups]));
  renderBoard(state.board);
  [...document.querySelectorAll('#board .gtoggle')].find(b => b.closest('.group').dataset.key === key)?.focus();
}
/** Group-heading icon toggles for a delegator's merge gate, review and auto-merge: original 16 px glyphs, a slash through them when off. */
const ICONS = {
  gate: ['M8 1.5 2.8 3.4v4.2c0 3.2 2.2 5.6 5.2 6.9 3-1.3 5.2-3.7 5.2-6.9V3.4z', 'M5.6 8.1l1.7 1.7 3.2-3.4'],
  review: ['M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z', 'M8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 1 0 0-3.6z'],
  automerge: ['M3.5 2.5 8 7v6.5', 'M12.5 2.5 8 7', 'M5.8 11.5 8 13.7l2.2-2.2'],
  rules: ['M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z'],
};
const SETTING_NAMES = { gate: 'Merge gate', review: 'Review', automerge: 'Auto-merge', rules: 'Rules' };
function mergeToggle(d, delegator, kind) {
  const gate = kind === 'gate', on = !!delegator?.[kind];
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(k, v);
  const path = (dd, cls) => { const p = document.createElementNS(ns, 'path'); p.setAttribute('d', dd); if (cls) p.setAttribute('class', cls); svg.append(p); };
  for (const dd of ICONS[kind]) path(dd);
  if (!on) path('M2 14 14 2', 'slash');
  const title = gate
    ? (on ? 'Merge gate on: click to merge without tests' : 'Merge gate off: click to run tests before merging')
    : kind === 'review'
      ? (on ? `Review on (${delegator.review_order}, ${delegator.fix_rounds} fix rounds): another vendor's worker reviews each PR before it merges; click to merge without review` : 'Review off: click to have another vendor\'s worker review each PR before it merges')
      : kind === 'rules'
        ? (on ? 'Rules on: the broker handles routine events (exited, stuck, failed starts, local merges); click to wake the delegator for them instead' : 'Rules off: every routine event wakes the delegator; click to let the broker handle them')
        : (on ? 'Auto-merge on: click to stop at [ready] and merge yourself' : 'Auto-merge off: click to merge automatically');
  return h('button', { type: 'button', class: `gset${on ? ' on' : ''}`, 'aria-pressed': String(on), 'aria-label': SETTING_NAMES[kind], title,
    onclick: () => {
      if (gate && on && !confirm(`Turn the merge gate off for ${d}? Reports will merge without a test job.`)) return;
      if (kind === 'review' && on && !confirm(`Turn review off for ${d}? Reports waiting only on their review will merge.`)) return;
      act('delegator.set', { delegator: d, [kind]: !on }, `${SETTING_NAMES[kind]} ${on ? 'off' : 'on'} for ${d}`);
    } }, svg);
}
/** Local-down banner: shown when all worker endpoints are down/paused. */
function renderLocalDown(localDown) {
  const el = $('#local-down-banner');
  if (localDown) {
    if (!el) {
      const banner = h('div', { id: 'local-down-banner', class: 'banner local-down', role: 'alert' },
        h('span', { text: `⚠ All local worker endpoints down: ${localDown.map(e => e.name + (e.paused ? ' (paused)' : ' (down)')).join(', ')}` }));
      put($('#header'), banner);
    } else {
      el.querySelector('span').textContent = `⚠ All local worker endpoints down: ${localDown.map(e => e.name + (e.paused ? ' (paused)' : ' (down)')).join(', ')}`;
    }
  } else if (el) {
    el.remove();
  }
}
function renderBoard(b) {
  if (drag) return; // replacing the cards would end the drag
  const focused = document.activeElement?.matches?.('#board .card, #board .mini-icon, #board .mini-dot, #board .mini-over') ? document.activeElement : null;
  const focusId = focused?.dataset.id;
  const focusClass = ['card', 'mini-icon', 'mini-dot', 'mini-over'].find(c => focused?.classList.contains(c));
  const miniAt = $('#board .mini-scroll');
  const [miniTop, miniLeft] = [miniAt?.scrollTop ?? 0, miniAt?.scrollLeft ?? 0];
  const active = new Map(b.delegators.map(d => [d.id, d]));
  const live = b.agents.filter(a => !a.ended && active.has(a.delegator));
  // `plan_only`: old agents sent along only so their plan panel can open them.
  const recent = b.agents.filter(a => a.ended && !a.plan_only).sort((x, y) => (x.updated_at < y.updated_at ? 1 : -1));
  const groups = new Map();
  for (const a of live) {
    const key = `${a.delegator}|${a.repo}`; // delegator ids have no |
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const withAgents = new Set(live.map(a => a.delegator));
  for (const d of active.values()) {
    if (!withAgents.has(d.id)) groups.set(`${d.id}|${d.repo ?? ''}`, []);
  }
  const out = [h('div', { class: 'board-actions' }, h('button', { type: 'button', class: 'newdlg', title: 'Start a delegator CLI here, in Hauptling\'s tmux', onclick: openNewDelegator }, '+ New delegator'))];
  const loose = b.sessions || [];
  if (!groups.size && !loose.length) out.push(h('p', { class: 'empty', text: 'No active delegators. Press “New delegator”, or start Claude, Codex or agy and run /delegator.' }));
  // Sessions whose CLI has not run `delegator start` yet (or whose delegator ended).
  for (const s of loose) {
    out.push(h('div', { class: 'group', 'data-key': `${DLG}${s.sid}` },
      h('h2', {}, h('span', { class: 'mono', text: s.repo || 'No repo' }), ' · ', h('span', { text: s.alive ? `${s.cli || 'CLI'} starting` : `${s.cli || 'CLI'} exited` }),
        terminalButton(h, { session: s }, { selected: state.selected === `${DLG}${s.sid}`, onclick: () => select(`${DLG}${s.sid}`) }))));
  }
  const planned = new Set(); // delegators whose plan panels have had their place: their first group
  for (const [key, list] of groups) {
    const d = key.slice(0, key.indexOf('|')), repo = key.slice(key.indexOf('|') + 1);
    const idle = list.length === 0;
    const delegator = active.get(d);
    // Queued cards (paused ones too) go in queue order.
    const rank = (a) => a.rank ?? 9; // computed by the broker (src/agents.mjs rank)
    list.sort((x, y) => rank(x) - rank(y) || (x.queue ?? 0) - (y.queue ?? 0) || (x.created_at < y.created_at ? -1 : 1));
    const shut = shutGroups.has(key);
    const plans = delegator?.kind === 'goal' || planned.has(d) ? [] : (b.plans || []).filter(p => p.delegator === d && p.state === 'active');
    planned.add(d);
    const toggleTitle = idle
      ? (shut ? 'Show delegator status' : 'Hide delegator status')
      : (shut ? 'Show the cards' : 'Hide the cards (keep the status dots)');
    out.push(h('div', { class: `group${shut ? ' shut' : ''}`, 'data-key': key },
      h('h2', {}, h('button', { class: 'gtoggle', type: 'button', 'aria-expanded': String(!shut), title: toggleTitle, onclick: () => toggleGroup(key) },
        h('span', { class: 'caret', 'aria-hidden': 'true', text: '▾' }), h('span', { class: 'mono', text: delegator?.kind === 'improve' ? 'Improve' : repo || 'No repo' }), delegator?.kind === 'improve' ? null : [' · ', h('span', { class: 'mono', text: d })], shut && !idle ? h('span', { class: 'count', text: ` (${list.length})` }) : null),
      delegator?.kind === 'improve' ? null : delegator ? h('span', { class: 'count', title: delegator.auto_max_agents ? '3 workers per joined host' : 'Fixed worker cap', text: `max ${delegator.effective_max_agents}${delegator.auto_max_agents ? ' (3 per host)' : ''}` }) : null,
      delegator?.kind === 'improve' ? null : mergeToggle(d, delegator, 'gate'),
      delegator?.kind === 'improve' ? null : mergeToggle(d, delegator, 'review'),
      delegator?.kind === 'improve' ? null : mergeToggle(d, delegator, 'automerge'),
      delegator?.kind === 'improve' ? null : mergeToggle(d, delegator, 'rules'),
      delegator?.kind === 'goal' || delegator?.kind === 'improve' ? null : terminalButton(h, delegator, { selected: delegatorView(state.board, state.selected)?.d?.id === d, onclick: () => select(`${DLG}${d}`) })),
      // A goal's panel: state, blocks, budget, planner, task graph and controls (PRD "Software Factory" part 4).
      delegator?.kind === 'goal' && b.goals?.find(x => x.id === d) && !shut ? goalPanel(h, b.goals.find(x => x.id === d), { act, select, selected: state.selected }) : null,
      // An interactive delegator's unfinished plans: task graph, tasks and controls.
      shut ? null : plans.map(p => planPanel(h, p, { act, select, selected: state.selected })),
      idle
        ? (shut ? null : h('p', { class: 'empty', text: `No agents running · started ${ago(delegator.created_at)} ago${delegator.handoff_waiting ? ' · handoff waiting' : ''}` }))
        : shut
          ? h('div', { class: 'dots' }, list.map(a => h('button', { type: 'button', class: `dotbtn${state.selected === a.id ? ' selected' : ''}`, title: `${a.id} · ${a.host_state ? `host ${a.host_state}` : a.shown}`, 'aria-label': `${a.id}, ${a.host_state ? `host ${a.host_state}` : a.shown}`, onclick: () => select(a.id) }, starting(a) ? spinner(h) : h('span', { class: `dot ${dotState(a)}` }))))
          : h('div', { class: 'cards' }, list.map(card))));
  }
  // Recent: completed plans, ended goals (their delegator is gone from the groups above), then ended agents.
  const donePlans = endedPlans(b.plans || []);
  const goneGoals = endedGoals(b.goals || [], active);
  const recentCount = donePlans.length + goneGoals.length + recent.length;
  if (recentCount) {
    const det = h('details', { class: 'recent', open: localStorage.getItem('hl-recent') === '1' }, h('summary', { text: `Recent, last 24 h (${recentCount})` }),
      donePlans.map(p => planPanel(h, p, { act, select, selected: state.selected })),
      goneGoals.map(g => goalPanel(h, g, { act, select, selected: state.selected })),
      recent.length ? h('div', { class: 'cards' }, recent.map(card)) : null);
    det.addEventListener('toggle', () => {
      const v = det.open ? '1' : '0';
      if (localStorage.getItem('hl-recent') === v) return; // the event also fires for a re-rendered open list
      localStorage.setItem('hl-recent', v);
    });
    out.push(det);
  }
  put($('#board'), ...out, miniBoard(byDelegator(groups), active));
  $('#board .mini-scroll').scrollTo(miniLeft, miniTop);
  miniMore();
  if (focused) $(`#board .${focusClass}[data-id="${CSS.escape(focusId)}"]`)?.focus({ preventScroll: true });
}

// ---------- board strip: the collapsed board, a delegator's icon and its agents' dots (shown by CSS while .split.in-strip) ----------
/** Restores the collapsed Board, scrolled to a group. */
function showGroup(key) {
  splitters.board.expand();
  const board = $('#board'), group = [...board.querySelectorAll('.group')].find(g => g.dataset.key === key);
  if (!group) return;
  board.scrollTop += group.getBoundingClientRect().top - board.getBoundingClientRect().top;
  group.querySelector('.gtoggle').focus({ preventScroll: true }); // the icon is hidden now
}
function miniBoard(delegators, active) {
  const scroll = h('div', { class: 'mini-scroll', onscroll: () => miniMore() },
    delegators.map(d => stripGroup(h, d, { cli: active.get(d.id)?.cli, selected: state.selected, onGroup: showGroup, onAgent: select })));
  const more = h('button', { type: 'button', class: 'mini-more', title: 'Scroll to more delegators', onclick: () => scroll.scrollBy(stacked.matches ? { left: scroll.clientWidth } : { top: scroll.clientHeight }) });
  return h('nav', { class: 'mini-list', 'aria-label': 'Delegators and their agents' }, scroll, more);
}
/** Updates the strip's “+N”: the delegators further down (stacked: further right). */
function miniMore() {
  const scroll = $('#board .mini-scroll');
  if (!scroll?.clientHeight) return; // not shown
  const st = stacked.matches, box = scroll.getBoundingClientRect();
  const ends = [...scroll.querySelectorAll('.mini-group')].map(b => { const r = b.getBoundingClientRect(); return st ? r.right - box.left + scroll.scrollLeft : r.bottom - box.top + scroll.scrollTop; });
  const n = hiddenAfter(ends, st ? scroll.scrollLeft + scroll.clientWidth : scroll.scrollTop + scroll.clientHeight);
  const more = $('#board .mini-more');
  more.textContent = `+${n}`;
  more.style.visibility = n ? 'visible' : 'hidden'; // keeps its room, so the count doesn't change what fits
}
new ResizeObserver(() => miniMore()).observe($('#board'));

// ---------- detail ----------
/** The id now of a renamed agent's old one (a queued agent that changed vendor), else undefined. */
const renamedTo = (id) => state.board?.agents.find(x => x.aliases?.includes(id))?.id;

function select(wanted) {
  if (isDelegatorSel(wanted)) return selectDelegator(wanted);
  const id = renamedTo(wanted) || wanted;
  closeTerm();
  state.selected = id;
  const nextHash = `agent=${id}${state.sub !== 'terminal' ? `/${state.sub}` : ''}`;
  if (location.hash !== `#${nextHash}`) history.pushState({ board: true }, '', `#${nextHash}`);
  syncPhoneBoard();
  const a = state.board?.agents.find(x => x.id === id);
  if (!a) return;
  renderBoard(state.board);
  const el = detailContent;
  put(el, h('div', { class: 'dhead' }), localStatsLine(a), h('nav', { class: 'subtabs' }), h('div', { class: 'body' }));
  renderDetailHead(a, el);
  renderSub(el, a);
}

function selectFromHistory(id) {
  const a = state.board?.agents.find(x => x.id === id);
  if (!a) return;
  closeTerm();
  const el = detailContent;
  put(el, h('div', { class: 'dhead' }), localStatsLine(a), h('nav', { class: 'subtabs' }), h('div', { class: 'body' }));
  renderDetailHead(a, el);
  renderSub(el, a);
}

function selectDelegatorFromHistory(sel) {
  closeTerm();
  state.dlgTerm = null;
  put(detailContent, h('div', { class: 'dhead' }), h('div', { class: 'body' }));
  renderDelegator();
}

async function refreshLocalStats(line) {
  if (!line) return;
  try {
    const data = await api.get(`/dash/agent/${encodeURIComponent(line.dataset.agent)}/local-stats`);
    line.textContent = data.line ?? '';
    line.hidden = !data.line;
  } catch (e) {
    line.textContent = `Local stats unavailable (${e.message})`;
    line.hidden = false;
  }
}

function localStatsLine(a) {
  if (a.vendor !== 'local') return null;
  const line = h('p', { class: 'resets local-stats', 'data-agent': a.id, hidden: true });
  refreshLocalStats(line);
  return line;
}

function renderDetailHead(a, el) {
  const head = el.querySelector('.dhead');
  if (!head) return;
  const reply = h('form', { class: 'reply', onsubmit: (e) => {
    e.preventDefault();
    const text = e.target.text.value.trim();
    if (text) act('reply', { agent: a.id, text }, a.ask ? 'Answer sent' : 'Message sent').then(() => { e.target.text.value = ''; });
  } }, h('input', { name: 'text', maxlength: '300', placeholder: a.ask ? 'Answer in your own words…' : `Message ${a.id}…`, 'aria-label': 'Reply' }), h('button', {}, a.ask ? 'Answer' : 'Send'));
  // Keep a half-typed reply across live refreshes.
  const old = head.querySelector('.reply input');
  if (old && old.value) reply.text.value = old.value;
  const hadFocus = old && document.activeElement === old;
  const dg = state.board?.delegators.find(x => x.id === a.delegator);
  const me = modelEffort(a), br = branchLabel(a), bill = billingLabel(a), cost = costLine(a);
  const wh = waitHeading(a.reset_wait);
  put(head,
    wh ? h('h2', {}, wh.prefix, wh.resets_at ? cdSpan(wh.resets_at) : null) : h('h2', { text: a.headline || a.title }),
    a.headline ? h('p', { class: 'prompt', title: 'Prompt (spawn title)', text: a.title }) : null,
    a.reset_wait?.waiting && a.reset_wait.reason ? h('p', { class: 'reset-reason', text: a.reset_wait.reason }) : null,
    wheel(h, a), startFailure(h, a), stuckLines(h, a),
    h('div', { class: 'meta' },
      h('span', { class: 'aid', title: a.id }, vbadge(a.vendor), h('span', { class: 'mono', text: shortId(a.id) })),
      copyIdButton(a.id),
      hostChip(a),
      h('span', { text: a.host_state ? `host ${a.host_state}` : a.shown }),
      me ? h('span', { text: me }) : null,
      bill ? h('span', { title: 'Billed via API key', text: bill }) : null,
      br ? h('span', { class: 'mono', text: br }) : null,
      a.pr_url ? h('a', { href: a.pr_url, target: '_blank', rel: 'noopener', text: `PR #${a.pr_number}` }) : null,
      a.created_at ? h('span', { title: `started ${clock(a.created_at)}`, text: ago(a.created_at) }) : null),
    cost ? h('div', { class: 'resets costline', title: 'Context, cost, tokens, usage-window points and test rounds', text: cost }) : null,
    a.ask ? h('div', { class: 'ask' }, h('p', { text: a.ask.question }),
      h('div', { class: 'choices' }, a.ask.choices.map((c, i) => h('button', { class: 'primary', onclick: () => act('answer', { ask: a.ask.id, choice: i }, `Answered: ${c}`) }, c)))) : null,
    a.report ? h('div', { class: 'report' }, h('b', { text: 'Report: ' }), a.report) : null,
    a.blocked ? h('div', { class: 'report blocked', text: a.blocked }) : null,
    mapBlock(h, a.map, { select }),
    a.test?.state === 'running' ? testRunning(a.test) : null,
    a.host_test?.state === 'running' ? testRunning(a.host_test) : null,
    a.ended ? null : reply,
    a.ended ? null : h('div', { class: 'actions' },
      canMergeAgent(a, dg) ? h('button', { class: 'primary', onclick: () => act('merge', { agent: a.id }, r => r?.message || `${a.id} merged into ${a.base}`) }, `Merge into ${a.base}`) : null,
      // Held for protected paths or its size (PRD "Software Factory" part 3): your OK merges this head.
      a.is.reported && a.status?.startsWith('held:') ? h('button', { class: 'primary', title: a.status, onclick: () => act('allow', { agent: a.id }, `${a.id} allowed`) }, 'Allow merge') : null,
      ...resetWaitButtons(a),
      a.is.paused || a.is.restarting ? null : runNow(a.test),
      a.is.paused
        ? h('button', { onclick: () => act('unpause', { agent: a.id }, `${a.id} resumed`) }, 'Resume')
        : a.is.pausable
          ? h('button', { onclick: () => act('pause', { agent: a.id }, `${a.id} paused`) }, 'Pause') : null,
      a.is.restartable && a.slot
        ? h('button', { onclick: () => confirm(`Restart ${a.id}? Its branch and working tree will be kept.`) && act('restart', { agent: a.id }, `${a.id} restarted`) }, 'Restart') : null,
      a.is.blocked || a.is.starting || a.stuck?.length
        ? h('button', { title: 'Check this agent (start, fields, CLI, screen) and repair what can be repaired', onclick: () => act('unstick', { agent: a.id }, r => `${a.id}: ${[...(r?.found || []), ...(r?.did || [])].join('; ')}`) }, 'Unstick') : null,
      h('button', { class: 'danger', onclick: () => confirm(`Kill ${a.id}? Its container and clone are removed.`) && act('kill', { agent: a.id }, `${a.id} killed`) }, 'Kill'),
      h('span', { class: 'mono empty', text: `hauptling attach ${a.id}` })),
    a.host_state && !a.ended ? h('p', { class: 'resets hosthint', text: `${a.host} is ${a.host_state}: kill, pause, restart, run now and replies will run when ${a.host} reconnects.` }) : null,
  );
  if (hadFocus) reply.text.focus();
}

// ---------- delegators (PRD "Delegators on the dashboard") ----------
/** Shows a delegator's CLI in the detail pane: head, then its terminal (also the last screen of an exited CLI). */
function selectDelegator(sel) {
  closeTerm();
  state.selected = sel;
  state.dlgTerm = null;
  if (location.hash !== `#agent=${sel}`) history.pushState({ board: true }, '', `#agent=${sel}`);
  syncPhoneBoard();
  renderBoard(state.board);
  put(detailContent, h('div', { class: 'dhead' }), h('div', { class: 'body' }));
  renderDelegator();
}
/** Re-renders the selected delegator on each board update; the terminal only when its session or state changed. */
function renderDelegator() {
  const el = detailContent;
  const v = delegatorView(state.board, state.selected);
  if (!v) { closeTerm(); state.dlgTerm = null; put(el, h('p', { class: 'empty', text: 'That delegator is not on the board: it ended, or its session was closed.' })); return; }
  if (!el.querySelector('.dhead')) put(el, h('div', { class: 'dhead' }), h('div', { class: 'body' }));
  const sid = v.session?.sid;
  const onRestart = () => sessionAction(sid, 'restart', `${v.cli || 'CLI'} started again`);
  const onClose = () => confirm(`Close ${sid}? Its tmux session and last screen go.`) && sessionAction(sid, 'close', `${sid} closed`);
  put(el.querySelector('.dhead'), ...delegatorHead(h, v, { onRestart, onClose }));
  const key = terminalKey(v);
  if (key === state.dlgTerm) return;
  state.dlgTerm = key;
  closeTerm();
  const body = el.querySelector('.body');
  if (v.state === 'outside') put(body);
  else state.term = openTerminal(body, sid);
}
async function sessionAction(sid, what, done) {
  try { await api.post(`/dash/delegators/${encodeURIComponent(sid)}/${what}`); toast(done); }
  catch (e) { toast(e.message, true); }
}
/** "New delegator": the form in the detail pane, then the launch's steps, then the new session's terminal. */
async function openNewDelegator() {
  closeTerm();
  state.selected = null; state.dlgTerm = null;
  location.hash = '';
  renderBoard(state.board);
  const el = detailContent;
  const draw = (opts) => {
    const typed = el.querySelector('input[name=repo]')?.value;
    put(el, ...newDelegatorForm(h, opts, { onSubmit: launchDelegator, onCancel: () => put(el, h('p', { class: 'empty', text: 'Pick an agent.' })) }));
    const input = el.querySelector('input[name=repo]');
    if (typed) input.value = typed;
    input.focus();
  };
  draw(null);
  try { draw(await api.get('/dash/delegators/options')); } catch (e) { toast(e.message, true); }
}
async function launchDelegator({ repo, cli }) {
  const el = detailContent;
  let launch;
  try { ({ launch } = await api.post('/dash/delegators/new', { repo, cli })); } catch (e) { return toast(e.message, true); }
  const box = h('div');
  put(el, h('h2', { text: `Starting ${cli} for ${repo}` }), box);
  for (;;) {
    let p;
    try { p = await api.get(`/dash/delegators/launch/${encodeURIComponent(launch)}`); } catch (e) { put(box, h('p', { class: 'empty', text: e.message })); return; }
    if (state.selected) return; // the user moved on
    put(box, launchSteps(h, p, spinner));
    if (p.error) return toast(p.error, true);
    if (p.done) {
      try { state.board = await api.get('/dash/board'); } catch {} // the new session, without waiting for the next tick
      return selectDelegator(`${DLG}${p.sid}`);
    }
    await new Promise(r => setTimeout(r, 500));
  }
}


function renderSub(el, a) {
  const tabs = el.querySelector('.subtabs');
  closeTerm();
  const subs = [['terminal', 'Terminal'], ['diff', 'Diff'], ['events', 'Events']];
  put(tabs, ...subs.map(([k, label]) => h('button', { 'aria-selected': String(state.sub === k), onclick: () => { state.sub = k; history.replaceState(history.state, '', `#agent=${a.id}${k !== 'terminal' ? `/${k}` : ''}`); renderSub(el, a); } }, label)));
  const body = el.querySelector('.body');
  put(body, h('p', { class: 'empty', text: 'Loading…' }));
  if (state.sub === 'diff') loadDiff(a.id, body);
  if (state.sub === 'events') loadEvents(a.id, body);
  if (state.sub === 'terminal') {
    // Same live states as the server's terminal (src/terminal.mjs); otherwise the stream would retry forever.
    if (starting(a)) put(body, wheel(h, a, { centred: true }));
    else if (a.slot && a.is.active) state.term = openTerminal(body, a.id);
    else if (a.is.parked || (a.is.held && !a.is.pausedQueued)) loadParkedScreen(a, body);
    else put(body, startFailure(h, a), h('p', { class: 'empty', text: `No live session (${a.shown})` }));
  }
}

function patchView(text) {
  const pre = h('pre', { class: 'patch' });
  for (const line of text.split('\n')) {
    const cls = line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : line.startsWith('@@') ? 'hunk' : null;
    pre.append(cls ? h('span', { class: cls, text: line }) : line, '\n');
  }
  return pre;
}

/** A parked worker has no container: the screen saved when it was parked (or paused) (PRD "Parking"). */
async function loadParkedScreen(a, body) {
  const note = h('p', { class: 'empty', text: a.is.gaveWay ? 'Paused and parked: its container was removed to free its slot. Resume brings it back.'
    : 'Parked: its container was removed after it reported. Mail, a failed gate or CI, or Restart bring it back.' });
  try {
    const s = await api.get(`/dash/agent/${encodeURIComponent(a.id)}/screen`);
    put(body, note, s.text ? h('pre', { class: 'term' }, ansiFragment(s.text.replace(/\s+$/, ''))) : h('p', { class: 'empty', text: 'No screen was saved.' }));
  } catch (e) { put(body, note, h('p', { class: 'empty', text: e.message })); }
}

async function loadDiff(id, body) {
  try {
    const d = await api.get(`/dash/agent/${encodeURIComponent(id)}/diff`);
    if (d.note) { put(body, h('p', { class: 'empty', text: d.note })); return; }
    put(body, 
      h('p', { class: 'empty', text: `Against ${d.base} (merge base), committed and uncommitted.` }),
      d.stat ? h('pre', { class: 'patch', text: d.stat }) : h('p', { class: 'empty', text: 'No changes yet.' }),
      d.files.map(f => h('details', { class: 'file' }, h('summary', { text: f.path }), patchView(f.patch))),
      d.untracked.length ? h('p', {}, h('b', { text: 'Untracked: ' }), h('span', { class: 'mono', text: d.untracked.join('  ') })) : null,
    );
  } catch (e) { put(body, h('p', { class: 'empty', text: e.message })); }
}

function timelineView(t) {
  return [
    h('ol', { class: 'timeline' }, t.items.map(i => h('li', {}, h('time', { datetime: i.at, text: clock(i.at) }), h('span', { class: 'kind', text: i.kind }), h('span', { text: i.text })))),
    t.brief ? h('details', {}, h('summary', { text: 'Brief' }), h('pre', { class: 'patch', text: t.brief })) : null,
  ];
}

async function loadEvents(id, body) {
  try { put(body, ...timelineView(await api.get(`/dash/agent/${encodeURIComponent(id)}/events`)).filter(Boolean)); }
  catch (e) { put(body, h('p', { class: 'empty', text: e.message })); }
}

// ---------- web terminal ----------

/**
 * Watches the terminal's size and sends it (debounced 150 ms) as character cells: the width of `pre`, and the rows
 * that fit under its max height and inside the detail pane.
 */
function fitTerminal(pre, post) {
  let id = null; let on = false; let sent; let timer = null;
  const pane = () => pre.closest('.detail');
  const measure = () => {
    if (!pre.clientWidth) return null; // hidden
    const css = getComputedStyle(pre);
    const probe = h('span', { text: 'x'.repeat(100) });
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
    pre.append(probe);
    const cellW = probe.getBoundingClientRect().width / 100;
    probe.remove();
    const cellH = parseFloat(css.lineHeight);
    const px = (...keys) => keys.reduce((n, k) => n + (parseFloat(css[k]) || 0), 0);
    const bar = (pre.previousElementSibling?.offsetHeight || 0) + (pre.parentElement?.querySelector('.termkeys')?.offsetHeight || 0);
    const tall = Math.min(parseFloat(css.maxHeight) || innerHeight * .65, pane() ? pane().clientHeight - bar - 24 : Infinity);
    const cols = Math.floor((pre.clientWidth - px('paddingLeft', 'paddingRight')) / cellW);
    const rows = Math.floor((tall - px('paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth')) / cellH);
    return Number.isFinite(cols) && Number.isFinite(rows) ? { cols, rows: Math.max(rows, 1) } : null;
  };
  const send = () => {
    timer = null;
    if (!id) return;
    const size = on ? measure() : null;
    const key = JSON.stringify(size);
    if (key === sent) return;
    sent = key;
    post(size, id).catch(() => { sent = undefined; });
  };
  const soon = () => { clearTimeout(timer); timer = setTimeout(send, 150); };
  const watch = new ResizeObserver(soon);
  watch.observe(pre);
  if (pane()) watch.observe(pane());
  addEventListener('resize', soon);
  return {
    viewer(v) { id = v; sent = undefined; if (pane()) watch.observe(pane()); },
    update(want) { on = want; soon(); },
    close() { id = null; clearTimeout(timer); watch.disconnect(); removeEventListener('resize', soon); },
  };
}

/** A live terminal for an agent or login session inside `container`. Returns { close }. */
function openTerminal(container, sid, { autoInput = false, onEnd } = {}) {
  let inputOn = false; let queue = []; let sending = false; let ended = false;
  const box = h('input', { type: 'checkbox' });
  const note = h('span');
  const wrapBox = h('input', { type: 'checkbox' });
  const pre = h('pre', { class: 'term', tabindex: '0', 'aria-label': `Terminal ${sid}` }, 'connecting…');
  // iOS opens its keyboard only for a text field, so taps on the screen focus this (invisible) one.
  const kb = h('textarea', { class: 'term-kb', rows: '1', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-label': `Type into terminal ${sid}` });
  const keyRow = h('div', { class: 'termkeys' });
  const setInput = (st) => {
    const allowed = st.inputAllowed !== false;
    box.closest('.switch').hidden = !allowed;
    kb.hidden = !allowed;
    keyRow.hidden = !allowed;
    inputOn = st.input; box.checked = st.input; box.disabled = Boolean(st.state);
    pre.classList.toggle('live', st.input);
    note.textContent = st.paused ? 'Paused by you' : st.state ? 'Restarting session…' : st.input ? `Input on until ${new Date(st.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (extends while you type). Click or tap the screen, then type or paste.` : '';
  };
  wrapBox.checked = localStorage.getItem('hl-term-wrap') !== '0';
  box.addEventListener('change', async () => {
    try { setInput(await api.post(`/dash/term/${encodeURIComponent(sid)}/input`, { on: box.checked })); if (box.checked) kb.focus({ preventScroll: true }); }
    catch (e) { toast(e.message, true); box.checked = inputOn; }
  });
  put(container, h('div', { class: 'termbar' }, h('label', { class: 'switch' }, box, 'Enable input'), h('label', { class: 'switch' }, wrapBox, 'Word wrap'), note), pre, kb, keyRow);
  // The first key of a burst goes at once; keys typed while a request is in flight go together in the next, in order.
  const flush = () => {
    if (sending || ended || !queue.length) return;
    const keys = queue.splice(0, 200); sending = true;
    api.post(`/dash/term/${encodeURIComponent(sid)}/keys`, { keys }).then(setInput, (e) => toast(e.message, true))
      .finally(() => { sending = false; flush(); });
  };
  const send = (k) => {
    const prev = queue[queue.length - 1];
    if (k.t === 'lit' && prev?.t === 'lit' && prev.v.length + k.v.length <= 4000) prev.v += k.v; else queue.push(k);
    flush();
  };
  const onKey = (e) => {
    if (!inputOn) return;
    const k = keyFor(e);
    if (!k) return;
    e.preventDefault();
    send(k);
  };
  const pasteText = (t) => { if (t) send({ t: 'lit', v: t.slice(0, 4000) }); };
  const onPaste = (e) => { if (!inputOn) return; e.preventDefault(); pasteText(e.clipboardData.getData('text')); };
  // Text a phone keyboard inserts without a usable keydown (predictive text, dictation, IME): send it, clear the field.
  const onText = () => { const v = kb.value; kb.value = ''; if (v && inputOn) send({ t: 'lit', v }); };
  for (const el of [pre, kb]) { el.addEventListener('keydown', onKey); el.addEventListener('paste', onPaste); }
  kb.addEventListener('input', (e) => { if (!e.isComposing) onText(); });
  kb.addEventListener('compositionend', onText);
  pre.addEventListener('click', () => { if (inputOn && !getSelection()?.toString()) kb.focus({ preventScroll: true }); });
  for (const [label, v] of TOUCH_KEYS) {
    const b = h('button', { type: 'button', text: label, 'aria-label': `Send ${v}` });
    b.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the phone keyboard up
    b.addEventListener('click', () => { if (inputOn) send({ t: 'key', v }); });
    keyRow.append(b);
  }
  // A button too: phones have no Ctrl+V, and the screen is not a text field to right-click or long-press.
  const pasteBtn = h('button', { type: 'button', text: 'Paste', title: 'Paste the clipboard into the terminal (or press Ctrl+V)' });
  pasteBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  pasteBtn.addEventListener('click', () => {
    if (!inputOn) return toast('Enable input first', true);
    if (!navigator.clipboard?.readText) return toast('This browser has no clipboard access here: click the terminal and press Ctrl+V', true);
    navigator.clipboard.readText().then(pasteText, () => toast('Clipboard access was refused: click the terminal and press Ctrl+V', true));
  });
  note.after(pasteBtn); // in the bar: the key row only shows on touch screens
  const es = new EventSource(`/dash/term/${encodeURIComponent(sid)}/stream`);
  // "Word wrap" on: the worker's tmux window takes this pane's size in cells. Off (or hidden): this viewer has none.
  const fit = fitTerminal(pre, (size, viewer) => api.post(`/dash/term/${encodeURIComponent(sid)}/size`, { viewer, size }));
  const wanted = () => fit.update(wrapBox.checked);
  wrapBox.addEventListener('change', () => { localStorage.setItem('hl-term-wrap', wrapBox.checked ? '1' : '0'); wanted(); });
  es.addEventListener('viewer', (e) => { fit.viewer(JSON.parse(e.data).id); wanted(); }); // again after every reconnect
  // Scrollback (`history`, sent when lines scroll off) sits above the screen (`frame`, sent when it changes).
  const histEl = h('span', { class: 'term-history' }), screenEl = h('span');
  const paint = (el, text) => {
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    if (!pre.contains(screenEl)) pre.replaceChildren(histEl, screenEl);
    el.replaceChildren(text);
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  es.addEventListener('history', (e) => { const t = JSON.parse(e.data).text.replace(/\s+$/, ''); paint(histEl, t ? ansiFragment(`${t}\n`) : ''); });
  es.addEventListener('frame', (e) => paint(screenEl, ansiFragment(JSON.parse(e.data).text.replace(/\s+$/, ''))));
  // A satellite agent's terminal relayed by the hub: "<host> is offline; waiting…", cleared ('') when it is back.
  es.addEventListener('note', (e) => { note.textContent = JSON.parse(e.data).text; });
  es.addEventListener('input', async (e) => {
    const st = JSON.parse(e.data);
    setInput(st);
    if (autoInput && !st.input && !ended) { autoInput = false; box.checked = true; box.dispatchEvent(new Event('change')); }
  });
  es.addEventListener('end', (e) => {
    ended = true; es.close(); fit.close();
    const d = JSON.parse(e.data);
    note.textContent = `Ended: ${d.reason}${d.signed_in === true ? ' — signed in ✓' : d.signed_in === false ? ' — still not signed in' : ''}`;
    pre.classList.remove('live'); box.disabled = true;
    onEnd?.(d);
  });
  es.onerror = () => { if (!ended) note.textContent = 'Reconnecting…'; };
  return { sid, get ended() { return ended; }, close() { ended = true; es.close(); fit.close(); } };
}
function closeTerm() { state.term?.close(); state.term = null; }

// ---------- usage ----------
let usageTimer = null;
let refreshing = false;
async function refreshUsageNow() {
  if (refreshing) return;
  refreshing = true;
  setRefreshButton();
  try { await api.post('/dash/usage/refresh'); }
  catch (e) { toast(`Refresh: ${e.message}`, true); }
  finally { refreshing = false; setRefreshButton(); loadUsage(); }
}
function setRefreshButton() {
  const b = $('#usage-refresh');
  b.disabled = refreshing;
  b.classList.toggle('busy', refreshing);
  b.setAttribute('aria-busy', String(refreshing));
}
$('#usage-refresh').addEventListener('click', refreshUsageNow);
/** Under a card's meters: how old its newest reading is, and what the last Refresh could not do. */
function freshness(v) {
  const at = v.limits.map(l => l.at).filter(Boolean).sort().at(-1);
  const r = v.refresh;
  return [
    at ? h('span', { class: 'resets', title: clock(at), text: `updated ${ago(at)} ago` }) : null,
    r && r.status !== 'ok' ? h('span', { class: r.status === 'failed' ? 'refresh-note no' : 'refresh-note resets', text: r.status === 'failed' ? `✗ refresh failed: ${r.note}` : r.note }) : null,
  ];
}
const readingSource = (l) => l.host ? `read on ${l.host}, ${ago(l.at, ' min')} ago` : null;

function meter(l, vendor) {
  const cls = l.used_pct >= 100 ? 'full' : l.used_pct >= 90 ? 'warn' : '';
  const label = windowLabel(l.window, vendor);
  const future = l.resets_at && Date.parse(l.resets_at) > Date.now();
  return h('div', { class: 'acct', title: readingSource(l) },
    h('div', { class: `meter ${cls}${vendor === 'agy' ? ' wide' : ''}`, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(l.used_pct), 'aria-label': `${label} window used` },
      h('span', { text: label }), h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${Math.min(100, l.used_pct)}%` })), h('span', { class: 'val', text: `${Math.round(l.used_pct)}%` })),
    future
      ? h('span', { class: 'resets', title: `resets ${clock(l.resets_at)}` }, 'resets in ', cdSpan(l.resets_at), ` · ${clock(l.resets_at)}`)
      : h('span', { class: 'resets', text: l.resets_at ? `resets ${clock(l.resets_at)}` : l.used_pct === 0 ? 'not started' : 'no reset time' }));
}
/** One account's meters in display order; from 4 windows on (agy's two pools), two per row. */
function meters(limits, vendor) {
  const els = sortWindows(limits).map(l => meter(l, vendor));
  return els.length >= 4 ? h('div', { class: 'metergrid' }, els) : els;
}
async function loadUsage() {
  clearTimeout(usageTimer);
  try {
    const u = await api.get('/dash/usage');
    renderUsageBar(u);
    if (state.view !== 'usage') return;
    const prefer = h('select', { 'aria-label': 'Cheaper-model preference', onchange: (e) => act('models.prefer', { value: e.target.value }, `New workers: ${e.target.value}`) },
      [['cheap', 'cheap (tier 1)'], ['balanced', 'balanced (up to tier 2)'], ['best', 'best (any tier)'], ['local', 'local (tier ≤ 1 → local, queues; tier 2+ → paid capped at 1)']].map(([v, t]) => h('option', { value: v, selected: v === u.prefer, text: t })));
    put($('#vendors'), h('label', { class: 'prefer', title: 'Highest model tier new workers may use; the delegator can still pass --allow-tier' }, 'Model preference ', prefer), h('div', { class: 'vendors' }, u.vendors.map(v => {
      const signed = v.slots.filter(s => s.signed_in).length;
      const on = v.enabled !== false, last = on && u.vendors.filter(x => x.enabled !== false).length === 1;
      const cap = h('select', { 'aria-label': `${v.vendor} model tier cap`, onchange: (e) => {
        const value = e.target.value;
        return act('models.prefer', { vendor: v.vendor, ...(value ? { value } : { clear: true }) }, `${v.vendor} cap: ${value || 'global preference'}`);
      } }, [['', 'Global preference'], ['cheap', 'Cheap (tier 1)'], ['balanced', 'Balanced (tier 2)'], ['best', 'Best (tier 3)']]
        .map(([value, text]) => h('option', { value, selected: value === (v.vendorPrefer ?? ''), text })));
      return h('section', { class: 'vendor' },
        h('h3', { text: v.vendor }),
        h('div', { class: 'vstate' },
          on ? null : h('span', { class: 'no', text: `Disabled: new workers skip ${v.vendor}` }),
          h('label', {}, 'Tier cap ', cap),
          h('button', { 'aria-label': `${on ? 'Disable' : 'Enable'} ${v.vendor}`, disabled: last,
            title: last ? 'The last enabled vendor stays on.' : on ? `No new ${v.vendor} workers; running ones and those queued for it by name keep going.` : `New workers may use ${v.vendor} again.`,
            onclick: () => setVendor(v.vendor, !on) }, on ? 'Disable' : 'Enable')),
        v.budget ? budgetLine(v) : null,
        v.up_to ? h('div', { class: 'resets', title: `Models above it run on the slots' sign-ins. Change: hauptling key up-to ${v.vendor} <tier|model|off>`, text: `API ${upTo(v)}; above it: your plan` }) : null,
        v.out_of_credit && !v.budget ? h('div', { class: 'no', title: `Add funds, then: hauptling key set ${v.vendor} (or give it a budget: hauptling key budget ${v.vendor} USD)`, text: `✗ API key ${v.key}: credit ran out (${clock(v.out_of_credit.at)}) · new ${v.vendor} spawns ${v.up_to ? `${upTo(v)} ` : ''}are refused` })
        : v.key && !v.budget ? h('div', { class: 'ok', title: `${v.up_to ? `Billed per token for models ${upTo(v)}.` : 'Every slot uses this key; billed per token.'} hauptling key rm ${v.vendor} switches back to sign-ins.`, text: `✓ API key ${v.key}` }) : null,
        v.key && !v.budget && !v.up_to ? null
          : h('div', { class: signed === v.slots.length ? 'ok' : 'no', text: `${signinText(signed, v.slots.length)}${v.budget ? ' (after the API budget)' : ''}` }),
        v.limits.length ? meters(v.limits, v.vendor) : h('p', { class: 'resets', text: 'No usage reported yet; workers report it while they run.' }),
        (v.waiting > 0 || v.unused?.length) ? h('div', { class: 'vbadges' },
          v.waiting > 0 ? h('span', { class: 'chip vwait', text: `waiting: ${v.waiting}` }) : null,
          ...(v.unused || []).map(u => h('span', { class: 'chip vunused', title: `Unused headroom above reserve resets soon (${u.pts} pts)` }, `unused ${u.pts} · `, cdSpan(u.resets_at)))) : null,
        freshness(v),
        v.key && !v.budget && !v.up_to ? null : h('details', { class: 'slots', open: signed < v.slots.length },
          h('summary', { text: 'Sign-ins' }),
          v.signins?.adjustable ? h('div', { class: 'slotrow', title: `How many separate ${v.vendor} sign-ins the ${v.signins.max} worker slots use. 1: sign in once, every worker shares it. More: workers are spread over them, so fewer share one. Applies to workers started from now on.` },
            h('span', { text: 'Sign-ins' }),
            h('button', { 'aria-label': `Fewer ${v.vendor} sign-ins`, disabled: v.signins.count <= 1, onclick: () => setSignins(v.vendor, v.signins.count - 1) }, '−'),
            h('span', { class: 'mono', text: `${v.signins.count} of ${v.signins.max}` }),
            h('button', { 'aria-label': `More ${v.vendor} sign-ins`, disabled: v.signins.count >= v.signins.max, onclick: () => setSignins(v.vendor, v.signins.count + 1) }, '+')) : null,
          v.slots.map(s => h('div', { class: 'slotrow' },
            h('span', { class: 'mono', title: s.serves?.length > 1 ? `Used by ${s.serves.join(', ')}` : null, text: s.slot }),
            s.signed_in ? h('span', { class: 'ok', text: '✓' }) : h('span', { class: 'no', text: '✗' }),
            h('button', { disabled: Boolean(s.busy), title: s.busy ? `Locked while ${s.busy} runs: refresh tokens rotate, so a second sign-in could sign it out mid-task.` : s.login, onclick: () => startLogin(s.slot, v.vendor) }, s.signed_in ? 'Sign in again' : 'Sign in'),
            s.signed_in ? h('button', { disabled: Boolean(s.busy), title: s.busy ? `Locked while ${s.busy} runs.` : `Removes ${s.slot}'s ${v.vendor} sign-in, so "Sign in" asks for an account. To switch accounts, do it for every sign-in listed here.`, onclick: () => signOut(s.slot, v.vendor) }, 'Sign out') : null,
            s.busy ? h('span', { class: 'resets', text: `locked: ${s.busy} running` }) : null))));
    }), u.localVendor ? localVendorCard(u.localVendor) : null));
    renderSpend(u.spend);
    renderMessages(u.messages);
    renderHosts(u.hosts);
    renderEndpoints(u.localEndpoints);
  } catch (e) { if (state.view === 'usage') toast(e.message, true); }
  finally { usageTimer = setTimeout(loadUsage, state.view === 'usage' ? 15e3 : 30e3); }
}
/** Vendor `local`: pi workers on the local endpoints; no sign-ins, no usage windows. */
function localVendorCard(v) {
  const on = v.enabled !== false;
  return h('section', { class: 'vendor' },
    h('h3', { text: 'local' }),
    h('div', { class: 'vstate' },
      on ? null : h('span', { class: 'no', text: 'Disabled: no new local workers' }),
      h('button', { 'aria-label': `${on ? 'Disable' : 'Enable'} local`,
        title: on ? 'No new local workers; running ones and those queued for it by name keep going.' : 'Easy tasks may go to a local worker again.',
        onclick: () => setVendor('local', !on) }, on ? 'Disable' : 'Enable')),
    h('p', { class: 'resets', text: 'Local workers have no usage windows or token charges. Pause with hauptling local pause.' }),
    v.endpoints.length ? v.endpoints.map(e => h('div', { class: 'slotrow' },
      h('span', { class: 'mono', text: e.name }),
      h('span', { class: e.state === 'up' ? 'ok' : 'no', title: e.error || null, text: e.state }),
      h('span', { class: 'resets', title: e.worker_ids?.join(', ') || e.worker, text: `${e.workers_used ?? Number(Boolean(e.worker))}/${e.workers ?? 1} worker slots` })))
    : h('p', { class: 'resets', text: 'No local endpoints. Add one: hauptling local add NAME URL' }));
}
/** Endpoints panel (endpoints.js): hidden on a satellite, which has no local endpoints of its own. */
function renderEndpoints(list) {
  const panel = $('#endpoints-panel');
  panel.hidden = list == null;
  if (list != null) endpoints.render($('#endpoints-list'), list);
}
/** POST to a local endpoint route (`/dash/local/OP`); resolves true on success, toasts the result. */
async function localPost(op, body, done) {
  try { await api.post(`/dash/local/${op}`, body); if (done) toast(done); return true; }
  catch (e) { toast(`${op}: ${e.message}`, true); return false; }
}
const endpoints = createEndpoints(h, {
  post: localPost,
  async remove(ep) {
    if (!window.confirm(`Remove endpoint ${ep.name}? Its key is deleted too.`)) return;
    await localPost('rm', { name: ep.name }, `Removed ${ep.name}`);
    loadUsage();
  },
  reload: () => loadUsage(),
});
endpoints.addForm($('#endpoints-add'));
/** "up to sonnet (tier 2)" for a vendor whose API key has a ceiling. */
const upTo = (v) => `up to ${v.up_to.name} (tier ${v.up_to.tier})`;
/** Vendor card: API key with a monthly budget, used first. */
function budgetLine(v) {
  const b = v.budget, out = v.out_of_credit, over = Boolean(out) || b.spent >= b.stop_at;
  return h('div', { class: over ? 'no' : 'ok', title: `API key ${v.key}. New ${v.vendor} workers use the API while spend is under $${b.stop_at}, then the slots' sign-ins. Hauptling's own tally of its API workers' cost.` },
    `${over ? '✗' : '✓'} API first: $${b.spent.toFixed(2)} of $${b.usd} (${out ? `credit ran out ${clock(out.at)}: new spawns use the sign-ins` : `new API spawns stop at $${b.stop_at}`}) · resets ${new Date(b.until).toLocaleDateString()}`);
}

/** Header: one chip per vendor with tiny bars (5h on top, week below; agy: Gemini left, Claude/GPT right), an API budget chip where set, plus 30-day spend. */
function renderUsageBar(u) {
  const level = (p) => (p >= 100 ? 'full' : p >= 90 ? 'warn' : '');
  // 4 or more windows go in two columns, filled downwards, so sortWindows' order puts one pool in each.
  const minis = (ls) => h('span', { class: `minis${ls.length >= 4 ? ' grid' : ''}` }, ls.map(l => h('span', { class: `mini ${level(l.used_pct)}` }, h('span', { style: `width:${Math.min(100, l.used_pct)}%` }))));
  // A disabled vendor's chips are dimmed and say so.
  const off = (v) => (v.enabled === false ? ' off' : ''), disabled = (v) => (v.enabled === false ? ' (disabled)' : '');
  const chips = u.vendors.map(v => {
    const ls = sortWindows(v.limits);
    const nextAt = nextResetAt(ls);
    const u0 = v.unused?.[0] || null;
    const tipParts = ls.length ? ls.map(l => {
      const reset = l.resets_at ? `resets in ${countdown(l.resets_at)} · ${clock(l.resets_at)}` : null;
      const details = [reset, readingSource(l)].filter(Boolean).join(', ');
      return `${windowLabel(l.window, v.vendor)} ${Math.round(l.used_pct)}%${details ? ` (${details})` : ''}`;
    }) : ['no usage reported yet'];
    if (v.waiting > 0) tipParts.push(`waiting: ${v.waiting}`);
    if (u0) tipParts.push(`unused ${u0.pts} · ${countdown(u0.resets_at)}`);
    const worst = Math.max(0, ...ls.map(l => l.used_pct));
    return h('span', { class: `uchip phone-candidate ${level(worst)}${off(v)}`, 'data-usage': String(worst), title: `${v.vendor}${disabled(v)}${v.key ? ' (API key)' : ''}: ${tipParts.join(' · ')}` },
      h('span', { class: 'vname', text: v.vendor }),
      ls.length ? minis(ls)
        : h('span', { class: 'vnone', text: '–' }),
      nextAt && !u0 ? h('span', { class: 'vcd' }, cdSpan(nextAt)) : null,
      v.waiting > 0 ? h('span', { class: 'vwait', text: `waiting: ${v.waiting}` }) : null,
      u0 ? h('span', { class: 'vunused' }, `unused ${u0.pts} · `, cdSpan(u0.resets_at)) : null);
  });
  for (const v of u.vendors.filter(x => x.budget || x.out_of_credit || x.up_to)) {
    const b = v.budget;
    const cap = v.up_to ? `; the API pays ${upTo(v)}, models above it use your plan` : '';
    if (v.out_of_credit) {
      chips.push(h('span', { class: `uchip spend full${off(v)}`, title: `${v.vendor}${disabled(v)} API credit ran out; ${b ? `new workers use your plan until ${new Date(b.until).toLocaleDateString()}` : `new spawns are refused until hauptling key set ${v.vendor}`}${cap}` },
        h('span', { class: 'vname', text: 'API' }), `${v.vendor} out${b ? ` $${Math.round(b.spent)}/$${b.usd}` : ''}`));
      continue;
    }
    if (!b) {
      chips.push(h('span', { class: `uchip spend${off(v)}`, title: `${v.vendor}${disabled(v)} API key${cap}` }, h('span', { class: 'vname', text: 'API' }), `${v.vendor} ≤${v.up_to.name}`));
      continue;
    }
    chips.push(h('span', { class: `uchip spend ${b.spent >= b.usd ? 'full' : b.spent >= b.stop_at ? 'warn' : ''}${off(v)}`, title: `${v.vendor}${disabled(v)} API budget this month (resets ${new Date(b.until).toLocaleDateString()}); at $${b.stop_at} new workers move to your plan${cap}` },
      h('span', { class: 'vname', text: 'API' }), `$${Math.round(b.spent)}/$${b.usd}${v.up_to ? ` ≤${v.up_to.name}` : ''}`));
  }
  // Local model endpoints (PRD "Local models"): up, down or paused; local calls cost nothing, so no bars.
  // Decision model calls per question, last 24 h (PRD "Decision models"): advisory until calibrated, else the threshold.
  const decided = (u.decisions || []).map(d => `\n${d.question} v${d.version} (${d.model || '?'}): ${d.calls} call${d.calls === 1 ? '' : 's'}, ${d.advisory ? 'advisory' : d.threshold == null ? 'never sure' : `threshold ${d.threshold}`}`).join('');
  for (const e of u.local || []) {
    const tip = (e.state === 'up' ? `up; loaded: ${e.models.join(', ') || 'none'}${e.busy ? ` · busy, ${e.queued} queued` : ''}`
      : e.state === 'down' ? `down${e.error ? ` (${e.error})` : ''}: jobs take their fallback` : e.state === 'paused' ? 'paused: jobs take their fallback. Resume: hauptling local unpause' : 'not checked yet')
      + (decided ? `\nDecisions, last 24 h:${decided}` : '');
    chips.push(h('span', { class: `uchip local ${e.state === 'down' ? 'full' : ''}${e.state === 'paused' ? ' off' : ''}`, title: `local endpoint ${e.name}: ${tip}` },
      h('span', { class: 'vname', text: e.name }), h('span', { class: 'vnone', text: `${e.state} · ${e.workers_used ?? Number(Boolean(e.worker))}/${e.workers ?? 1}` })));
  }
  const t = u.spend.total;
  chips.push(h('span', { class: 'uchip spend', title: t ? `Spend, last 30 days: ${t.agents} agents · ${kfmt(t.tokens_in)} in / ${kfmt(t.tokens_out)} out tokens` : 'No spend recorded yet', text: t ? money(t.cost_usd, t.estimated > 0) : '$0' }));
  const candidates = chips.filter(c => c.classList?.contains('phone-candidate'));
  candidates.sort((a, b) => Number(b.dataset.usage) - Number(a.dataset.usage));
  (candidates[0] || chips.find(c => c.classList?.contains('spend')))?.classList.add('phone-worst');
  for (const chip of candidates) chip.classList.remove('phone-candidate');
  put($('#usagebar'), ...chips);
}
/** Usage page, only with satellites: each host's link, sign-ins, free slots, GPU and workers; revoke and "Add host". */
function renderHosts(hosts) {
  const panel = $('#hosts-panel');
  if (!hosts) { panel.hidden = true; return; }
  panel.hidden = false;
  const det = panel.querySelector('details');
  if (!det.dataset.wired) {
    det.dataset.wired = '1';
    det.open = localStorage.getItem('hl-hosts') !== '0';
    det.addEventListener('toggle', () => { try { localStorage.setItem('hl-hosts', det.open ? '1' : '0'); } catch {} });
  }
  const list = (o) => Object.entries(o || {}).map(([v, x]) => `${v} ${Array.isArray(x) ? x.join(', ') || '–' : x}`).join(' · ') || '–';
  put($('#hosts'),
    h('table', { class: 'grid hosts' },
      h('thead', {}, h('tr', {}, ['host', 'state', 'version', 'role', 'last seen', 'signed in', 'free slots', 'GPU', 'workers', 'CPU', 'GPU %', 'Mem', 'VRAM', ''].map(t => h('th', { text: t })))),
      h('tbody', {}, hosts.map(x => h('tr', {},
        h('td', { class: 'mono', text: x.name }),
        h('td', {
          class: x.revoked ? 'no' : !x.online ? 'no' : x.paused ? 'warn' : 'ok',
          text: x.revoked ? 'revoked' : !x.online ? (x.lost ? 'lost' : x.paused ? 'offline · paused' : 'offline') : x.paused ? 'paused' : 'online',
        }),
        h('td', { class: x.version?.status ? 'warn' : '', title: x.version?.status ?? '', text: versionLabel(x.version) }),
        h('td', { title: x.pin ? `Pinned ${x.pin}` : 'Automatic', text: x.revoked ? '–' : roleLabel(x.role) }),
        h('td', { title: x.lastSeen ? clock(x.lastSeen) : '', text: x.lastSeen ? `${ago(x.lastSeen)} ago` : 'never' }),
        h('td', { class: 'mono', text: list(x.vendors) }),
        h('td', { class: 'mono', text: list(x.free) }),
        h('td', { text: x.gpu == null ? '?' : x.gpu ? 'yes' : 'no' }),
        h('td', { class: 'num', title: x.pendingCommands ? `${x.pendingCommands} command(s) waiting for it` : '', text: `${x.workers}/${x.maxWorkers ?? '?'}${x.pendingCommands ? ` · ${x.pendingCommands} queued` : ''}` }),
        ...[['cpu', 'CPU'], ['gpu', 'GPU'], ['mem', 'Mem'], ['vram', 'VRAM']].map(([k, t]) => h('td', { class: 'num', title: `${t} now (last 5 s sample)`, text: pctText(x.stats?.[k]) })),
        h('td', {}, x.revoked ? null : [
          h('button', {
            title: x.paused ? `hauptling satellite resume ${x.name}` : `hauptling satellite pause ${x.name}`,
            onclick: () => act(x.paused ? 'satellite.resume' : 'satellite.pause', { host: x.name }, `${x.name} ${x.paused ? 'resumed' : 'paused'}`).then(loadUsage),
          }, x.paused ? 'Resume' : 'Pause'),
          ' ',
          h('button', { class: 'danger', title: x.revoke,
            onclick: () => confirm(`Revoke ${x.name}? Its key stops working at once; to come back it must join again with a new token.`) && act('satellite.revoke', { host: x.name }, `${x.name} revoked`).then(loadUsage) }, 'Revoke'),
        ]))))),
    h('div', { class: 'addhost' }, h('button', { onclick: addHost }, 'Add host'), h('div', { id: 'joinline' })));
}
async function addHost() {
  try {
    const t = await api.post('/dash/hosts/token', {});
    const code = h('code', { class: 'mono', text: t.line });
    put($('#joinline'), h('p', {}, 'Run this on the new host (expires ', h('time', { datetime: t.expiresAt, text: new Date(t.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }), ', 15 min):'),
      h('div', { class: 'joincmd' }, code, h('button', { onclick: () => navigator.clipboard.writeText(t.line).then(() => toast('Copied'), () => toast('Copy failed: select the line', true)) }, 'Copy')),
      t.hubUrl ? null : h('p', { class: 'resets', text: 'Replace <hub-url> with this hub\'s tailnet URL (the `tailscale serve` address): this page was opened on localhost.' }));
  } catch (e) { toast(e.message, true); }
}
function spendTable(title, rows) {
  if (!rows.length) return null;
  return [h('h3', { text: title, style: 'font-size:13px;margin:1rem 0 .3rem' }),
    h('table', { class: 'grid' }, h('thead', {}, h('tr', {}, h('th', { text: '' }), h('th', { class: 'num', text: 'agents' }), h('th', { class: 'num', text: 'cost' }), h('th', { class: 'num', text: 'tokens in' }), h('th', { class: 'num', text: 'tokens out' }))),
      h('tbody', {}, rows.map(r => h('tr', {}, h('td', { class: 'mono', text: r.key }), h('td', { class: 'num', text: r.agents }),
        h('td', { class: 'num', title: r.unknown ? `${r.unknown} agent(s) with unknown cost not included` : '', text: r.unknown === r.agents ? '$?' : `${money(r.cost_usd, r.estimated > 0)}${r.unknown ? ' +?' : ''}` }),
        h('td', { class: 'num', text: kfmt(r.tokens_in) }), h('td', { class: 'num', text: kfmt(r.tokens_out) })))))];
}
/** Message sizes card (PRD "Concise agent-to-agent text"): lengths only, no text. */
function renderMessages(m) {
  if (!m || !m.kinds.length) { put($('#messages'), h('p', { class: 'empty', text: `No messages in the last ${m?.days ?? 7} days.` })); return; }
  put($('#messages'),
    h('ul', { class: 'imp-list' }, ...m.kinds.map(k => h('li', { text: `${k.kind}: median ${k.median}, p90 ${k.p90} characters (${k.n} in ${m.days} days)` }))),
    m.models.length ? h('p', { class: 'empty', text: 'Top models by median:' }) : null,
    m.models.length ? h('ul', { class: 'imp-list' }, ...m.models.map(x => h('li', { text: `${x.vendor ? `${x.vendor} ` : ''}${x.model}: median ${x.median} (${x.n})` }))) : null);
}
function renderSpend(sp) {
  if (!sp.total) { put($('#spend'), h('p', { class: 'empty', text: 'No usage recorded yet. Workers report it while they run.' })); return; }
  const t = sp.total;
  put($('#spend'),
    h('div', { class: 'figure' }, money(t.cost_usd, t.estimated > 0), ' ', h('small', { text: `${t.agents} agents · ${kfmt(t.tokens_in)} in / ${kfmt(t.tokens_out)} out tokens${t.unknown ? ` · ${t.unknown} with unknown cost` : ''}` })),
    spendTable('By vendor', sp.byVendor), spendTable('By repo', sp.byRepo), spendTable('By day', sp.byDay));
}
async function setVendor(vendor, enabled) {
  try { await api.post('/dash/vendor', { vendor, enabled }); toast(`${vendor} ${enabled ? 'enabled' : 'disabled'}`); }
  catch (e) { toast(e.message, true); }
  loadUsage();
}
async function setSignins(vendor, n) {
  try { const r = await api.post('/dash/signins', { vendor, n }); toast(`${vendor}: ${r.signins} sign-in${r.signins === 1 ? '' : 's'} for ${r.slots} slots`); }
  catch (e) { toast(e.message, true); }
  loadUsage();
}
async function signOut(slot, vendor) {
  if (!confirm(`Sign ${slot} out of ${vendor}? Its saved sign-in is removed; new ${vendor} workers skip this slot until you sign in again.`)) return;
  try { await api.post('/dash/signout', { slot, vendor }); toast(`${slot} signed out of ${vendor}`); }
  catch (e) { toast(e.message, true); }
  loadUsage();
}
async function startLogin(slot, vendor) {
  try {
    const { sid } = await api.post('/dash/term/login', { slot, vendor });
    const panel = $('#login-term');
    panel.hidden = false;
    const body = h('div');
    const close = h('button', { onclick: async () => { state.loginTerm?.close(); await api.post(`/dash/term/${sid}/stop`).catch(() => {}); panel.hidden = true; loadUsage(); } }, 'Close');
    put(panel, h('div', { class: 'termbar' }, h('b', { text: `Signing ${slot} in to ${vendor}` }), h('span', { text: 'Open the link it prints, approve, and paste the code back here if asked. It closes when the CLI exits.' }), close), body);
    state.loginTerm?.close();
    state.loginTerm = openTerminal(body, sid, { autoInput: true, onEnd: (d) => { toast(d.signed_in ? `${slot} signed in to ${vendor}` : `${slot} ${vendor}: still not signed in`, !d.signed_in); loadUsage(); } });
    panel.scrollIntoView({ behavior: 'smooth' });
  } catch (e) { toast(e.message, true); }
}

// ---------- history ----------
let histTimer;
$('#history-q').addEventListener('input', () => { clearTimeout(histTimer); histTimer = setTimeout(loadHistory, 250); });
async function loadHistory() {
  try {
    const rows = await api.get(`/dash/history?q=${encodeURIComponent($('#history-q').value)}`);
    put($('#history'), ...(rows.length ? rows.map(a => {
      const el = card({ ...a, ended: true });
      el.onclick = async () => {
        const det = $('#history-detail');
        const me = modelEffort(a), br = branchLabel(a), bill = billingLabel(a);
        put(det, h('div', { class: 'dhead' }, h('h2', { text: a.headline || a.title }), h('p', { class: 'prompt', text: a.title }),
          h('div', { class: 'meta' },
            h('span', { class: 'aid', title: a.id }, vbadge(a.vendor), h('span', { class: 'mono', text: shortId(a.id) })),
            copyIdButton(a.id),
            h('span', { text: a.shown }),
            me ? h('span', { text: me }) : null,
            bill ? h('span', { title: 'Billed via API key', text: bill }) : null,
            br ? h('span', { class: 'mono', text: br }) : null,
            h('span', { class: 'mono', text: a.repo }),
            a.pr_url ? h('a', { href: a.pr_url, target: '_blank', rel: 'noopener', text: `PR #${a.pr_number}` }) : null,
            h('span', { text: `ended ${clock(a.updated_at)}` })),
          a.report ? h('div', { class: 'report' }, h('b', { text: 'Report: ' }), a.report) : null,
          a.blocked ? h('div', { class: 'report blocked', text: a.blocked }) : null), localStatsLine(a));
        try { det.append(...timelineView(await api.get(`/dash/agent/${encodeURIComponent(a.id)}/events`)).filter(Boolean)); } catch (e) { det.append(h('p', { class: 'empty', text: e.message })); }
      };
      return el;
    }) : [h('p', { class: 'empty', text: 'No ended agents match.' })]));
    const wanted = state.openHistory;
    if (wanted) { state.openHistory = null; $(`#history .card[data-id="${CSS.escape(wanted)}"]`)?.click(); }
  } catch (e) { toast(e.message, true); }
}

// ---------- improve (PRD "Self-improvement loop", part C) ----------
const imp = { data: null, filter: 'active', open: null, detail: null, trends: null, filters: {}, timer: null, drawn: {} };
/** Redraws a part only when its data changed: a poll mustn't close an open select or move the focus. */
function drawIf(key, data, draw) {
  const sig = JSON.stringify(data);
  if (imp.drawn[key] === sig) return;
  imp.drawn[key] = sig;
  draw();
}
/** An agent named by a proposal or a worker row: on the board while it is there, else in the history. */
function openAgent(id) {
  const a = state.board?.agents.find(x => x.id === id);
  if (a && !a.plan_only) { show('board'); select(id); return; }
  state.openHistory = id;
  $('#history-q').value = id;
  show('history');
}
function renderImproveWorkers() {
  const workers = improveWorkers(state.board);
  const events = imp.data?.events || [];
  $('#imp-workers-panel').hidden = !workers.length && !events.length;
  drawIf('workers', workers.map(a => [a.id, a.shown, a.headline, a.ask, a.report_status, a.stuck]), () => {
    const inputs = [...document.querySelectorAll('#imp-workers input')];
    const drafts = new Map(inputs.map(i => [i.dataset.agent, i.value]));
    const focused = inputs.find(i => i === document.activeElement)?.dataset.agent;
    put($('#imp-workers'), workers.length ? workers.map(a => workerRow(h, a, { act, open: openAgent, draft: drafts.get(a.id) })) : h('li', { class: 'empty', text: 'None running.' }));
    if (focused) $(`#imp-workers input[data-agent="${CSS.escape(focused)}"]`)?.focus();
  });
}
function renderProposals() {
  const list = imp.data.proposals;
  drawIf('proposals', [list, imp.filter, imp.open, imp.detail], () => {
    put($('#imp-chips'), stateCounts(list).map(c => h('button', { type: 'button', class: `imp-chip s-${c.key}`, 'aria-pressed': String(imp.filter === c.key), onclick: () => { imp.filter = c.key; renderProposals(); } }, `${c.key} ${c.n}`)));
    const shown = inbox(list, imp.filter);
    put($('#imp-proposals'), shown.length ? shown.map(p => h('li', { class: 'imp-proposal' },
      h('button', { type: 'button', class: 'imp-row', 'aria-expanded': String(imp.open === p.id), onclick: () => { imp.open = imp.open === p.id ? null : p.id; imp.detail = null; renderProposals(); loadImprove(); } },
        h('b', { title: 'Times seen', text: countLabel(p) }),
        h('span', { class: `chip imp-state s-${p.state}`, text: p.state === 'approved' && !p.worker ? 'approved · worker lost' : p.state }),
        h('span', { class: 'imp-title', text: p.title })),
      imp.open === p.id && imp.detail?.id === p.id ? proposalDetail(h, imp.detail, { act: async (...x) => { await act(...x); loadImprove(); }, open: openAgent }) : null))
      : h('li', { class: 'empty', text: list.length ? 'No proposals in this state.' : 'No proposals yet: they come from judged transcripts.' }));
  });
}
async function loadImprove() {
  clearTimeout(imp.timer);
  try {
    const q = new URLSearchParams(Object.entries(imp.filters).filter(([, v]) => v));
    const [data, trends] = await Promise.all([api.get('/dash/improve'), api.get(`/dash/improve/trends?${q}`)]);
    const open = imp.open;
    const detail = open ? await api.get(`/dash/improve/proposal/${encodeURIComponent(open)}`) : null;
    imp.data = data;
    if (imp.open === open) imp.detail = detail;
    renderProposals();
    renderImproveWorkers();
    drawIf('events', data.events, () => put($('#imp-events'), data.events.map(e => h('li', {}, h('span', { class: 'imp-sub', text: `${clock(e.at)} ` }), h('b', { text: `[${e.kind}] ` }), e.text))));
    drawIf('triage', data.triage, () => put($('#imp-triage'), triageView(h, data.triage)));
    drawIf('trends', trends, () => put($('#imp-trends'), trendsView(h, trends, imp.filters, (key, value) => { imp.filters[key] = value; loadImprove(); })));
  } catch (e) { if (state.view === 'improve') toast(e.message, true); }
  clearTimeout(imp.timer);
  if (state.view === 'improve') imp.timer = setTimeout(loadImprove, 15e3);
}

// ---------- database ----------
const dbState = { table: null, offset: 0, sort: null, dir: 'asc', filter: '' };
async function loadTables() {
  try {
    const ts = await api.get('/dash/db/tables');
    put($('#db-tables'), ...ts.map(t => h('button', { class: dbState.table === t.name ? 'on' : null, onclick: () => { Object.assign(dbState, { table: t.name, offset: 0, sort: null, filter: '' }); loadTables(); loadTable(); } }, h('span', { class: 'mono', text: t.name }), h('small', { text: t.rows }))));
  } catch (e) { toast(e.message, true); }
}

function grid(columns, rows, { sortable = false } = {}) {
  return h('table', { class: 'grid' },
    h('thead', {}, h('tr', {}, columns.map(c => h('th', { onclick: sortable ? () => { dbState.dir = dbState.sort === c && dbState.dir === 'asc' ? 'desc' : 'asc'; dbState.sort = c; dbState.offset = 0; loadTable(); } : null },
      c, sortable && dbState.sort === c ? (dbState.dir === 'asc' ? ' ▲' : ' ▼') : '')))),
    h('tbody', {}, rows.map(r => h('tr', {}, r.map(v => (v === null ? h('td', { class: 'null', text: 'null' }) : h('td', { title: String(v), text: String(v) })))))));
}

async function loadTable() {
  const s = dbState;
  if (!s.table) return;
  try {
    const q = new URLSearchParams({ name: s.table, offset: s.offset, limit: 100, dir: s.dir, filter: s.filter, ...(s.sort ? { sort: s.sort } : {}) });
    const t = await api.get(`/dash/db/table?${q}`);
    const filter = h('input', { type: 'search', placeholder: 'Filter rows', value: s.filter });
    filter.addEventListener('change', () => { s.filter = filter.value; s.offset = 0; loadTable(); });
    put($('#db-grid'), 
      h('div', { class: 'db-bar' }, h('b', { class: 'mono', text: t.name }), filter,
        h('span', { text: `${t.total ? t.offset + 1 : 0}–${Math.min(t.offset + 100, t.total)} of ${t.total}` }),
        h('button', { disabled: t.offset === 0, onclick: () => { s.offset = Math.max(0, s.offset - 100); loadTable(); } }, '‹ Prev'),
        h('button', { disabled: t.offset + 100 >= t.total, onclick: () => { s.offset += 100; loadTable(); } }, 'Next ›')),
      grid(t.columns, t.rows, { sortable: true }));
  } catch (e) { toast(e.message, true); }
}

$('#db-query').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sql = e.target.sql.value.trim();
  if (!sql) return;
  try {
    const t0 = performance.now();
    const r = await api.post('/dash/db/query', { sql });
    put($('#db-grid'), 
      h('div', { class: 'db-bar' }, h('span', { text: `${r.rows.length} row${r.rows.length === 1 ? '' : 's'}${r.truncated ? ' (stopped at 1000)' : ''} in ${Math.round(performance.now() - t0)} ms` })),
      grid(r.columns, r.rows));
  } catch (err) { put($('#db-grid'), h('p', { class: 'toast err', style: 'position:static', text: err.message })); }
});
$('#db-query textarea').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#db-query').requestSubmit(); });

// ---------- start ----------
renderUpdate();
if (!state.board) renderGpu(); // ⋯ holds theme and report: there before the first board arrives
setInterval(() => {
  if (state.board && state.view === 'board') {
    renderBoard(state.board);
    refreshLocalStats($('#detail-content > .local-stats'));
  }
}, 30e3); // elapsed times
setInterval(() => { tickWheels(document); tickCountdowns(document); tickTaskGraph(document); }, 1000); // seconds in a start step & live reset countdowns
const hash = location.hash.slice(1);
connect();
loadUsage();
if (['usage', 'history', 'db', 'improve'].includes(hash)) show(hash);
else if (hash.startsWith('agent=')) {
  const [id, sub] = decodeURIComponent(hash.slice(6)).split('/');
  state.pending = id;
  if (['terminal', 'diff', 'events'].includes(sub)) state.sub = sub;
}

// ---------- F2: report an issue ----------
let reporting = null;
function report() {
  if (reporting) return;
  const context = () => {
    const a = state.view === 'board' ? state.board?.agents.find(x => x.id === state.selected) : state.view === 'history' ? state.board?.agents.find(x => x.id === state.histSelected) : null;
    return {
      view: state.view, tab: state.view === 'board' && a ? state.sub : null,
      agent: a ? { id: a.id, vendor: a.vendor, state: a.shown } : null,
      viewport: `${innerWidth}x${innerHeight}`, theme: document.documentElement.dataset.theme,
    };
  };
  reporting = openReport({ h, api, toast, context, onClose: () => { reporting = null; } });
}
document.addEventListener('keydown', (e) => {
  if (!shouldOpenReport(e, { open: Boolean(reporting), terminalInput: terminalInputFocused() })) return;
  e.preventDefault();
  report();
});
