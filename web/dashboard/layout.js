// Pure layout logic for the dashboard: split sizes, the header's degrade steps and its collapse handle.
// No DOM access here, so node:test can cover it (test/layout.test.mjs).

/** Media query under which split views stack (list above, detail below). */
export const STACKED_QUERY = '(max-width: 640px), (pointer: coarse) and (max-width: 800px)';

/** Thickness of the header handle (a horizontal splitter; same as the 1rem pane splitter), px. */
export const HANDLE_PX = 16;

/**
 * Clamps the first pane's share of a split so both panes keep their minimum size.
 * @param {number} ratio  wanted share of the first pane, 0..1
 * @param {number} total  px available to both panes (splitter excluded)
 * @param {number} minA   minimum px of the first pane
 * @param {number} minB   minimum px of the second pane
 * @returns {number} the clamped share; when both minimums don't fit, they share the room proportionally
 */
export function clampRatio(ratio, total, minA, minB) {
  if (!(total > 0)) return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0.5;
  if (minA + minB >= total) return minA / (minA + minB || 1);
  const r = Number.isFinite(ratio) ? ratio : 0.5;
  return Math.min(1 - minB / total, Math.max(minA / total, r));
}

/**
 * A stored split value: a finite share strictly between 0 and 1, else null.
 * @param {string|null} raw  what localStorage returned
 */
export function parseRatio(raw) {
  if (raw == null || raw === '') return null;
  const r = Number(raw);
  return Number.isFinite(r) && r > 0 && r < 1 ? r : null;
}

/**
 * The default share of a split: a fraction, or `{ px }` for a pane with a natural width.
 * @param {number|{px:number}} def
 * @param {number} total
 */
export function defaultRatio(def, total) {
  if (typeof def === 'number') return def;
  return total > 0 ? def.px / total : 0.25;
}

/** localStorage key of a split's size, per orientation. */
export const splitKey = (id, stacked) => `hl-split-${id}-${stacked ? 'v' : 'h'}`;

/**
 * The share after a key press on a splitter, or null if the key doesn't move it.
 * Left/Up shrink the first pane, Right/Down grow it; Shift moves 5x; Home/End go to the limits.
 * @param {string} key  KeyboardEvent.key
 * @param {boolean} shift
 * @param {number} ratio  current share
 * @param {number} total  px available to both panes
 * @param {number} minA
 * @param {number} minB
 */
export function keyRatio(key, shift, ratio, total, minA, minB) {
  const step = (shift ? 0.1 : 0.02);
  let r;
  if (key === 'ArrowLeft' || key === 'ArrowUp') r = ratio - step;
  else if (key === 'ArrowRight' || key === 'ArrowDown') r = ratio + step;
  else if (key === 'PageUp') r = ratio - 0.1;
  else if (key === 'PageDown') r = ratio + 0.1;
  else if (key === 'Home') r = 0;
  else if (key === 'End') r = 1;
  else return null;
  return clampRatio(r, total, minA, minB);
}

/** Size of a first pane collapsed to its strip, px. */
export const STRIP_PX = 44;

/**
 * Class of a split view whose first pane is collapsed. Style it only as `.split.in-strip`, and keep the name
 * unused elsewhere: it was once `mini`, which the usage bars style, and that shrank the whole view to 28px.
 */
export const STRIP_CLASS = 'in-strip';

/** A pane dragged narrower than this (px), i.e. to within 24 px of its strip, snaps to it. */
export const SNAP_PX = STRIP_PX + 24;

/**
 * Where a drag of a collapsible split puts the first pane. It follows the pointer below the pane's
 * minimum too; releasing there falls back to the minimum (`clampRatio`).
 * @param {number} px  wanted size of the first pane
 * @param {number} total
 * @param {number} minB
 * @returns {{strip: true} | {strip: false, ratio: number}}
 */
export function dragSplit(px, total, minB) {
  if (px < SNAP_PX) return { strip: true };
  return { strip: false, ratio: clampRatio(px / total, total, 0, minB) };
}

/**
 * `keyRatio` for a collapsible split: shrinking at the minimum (or Home) collapses to the strip,
 * growing from the strip restores. No `ratio` in a restore means the last stored width.
 * @param {string} key
 * @param {boolean} shift
 * @param {{strip: boolean, ratio: number}} cur
 * @param {number} total
 * @param {number} minA
 * @param {number} minB
 * @returns {{strip: boolean, ratio?: number} | null}
 */
export function keySplit(key, shift, cur, total, minA, minB) {
  const ratio = keyRatio(key, shift, cur.ratio, total, minA, minB);
  if (ratio == null) return null;
  const shrink = key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp';
  if (cur.strip) {
    if (shrink || key === 'Home') return { strip: true };
    return key === 'End' ? { strip: false, ratio } : { strip: false };
  }
  if (key === 'Home' || (shrink && cur.ratio <= clampRatio(0, total, minA, minB) + 1e-4)) return { strip: true };
  return { strip: false, ratio };
}

/**
 * A split's stored state: the last full size (null: the default) and whether it is collapsed.
 * @param {Pick<Storage, 'getItem'>} store
 */
export function readSplit(store, id, stacked) {
  const key = splitKey(id, stacked);
  return { ratio: parseRatio(store.getItem(key)), strip: store.getItem(`${key}-strip`) === '1' };
}

/**
 * Stores a split's state. Collapsing leaves the last full size alone, so it can be restored.
 * @param {Pick<Storage, 'setItem'|'removeItem'>} store
 * @param {{strip: boolean, ratio?: number}} s
 */
export function writeSplit(store, id, stacked, { strip, ratio }) {
  const key = splitKey(id, stacked);
  if (strip) { store.setItem(`${key}-strip`, '1'); return; }
  store.removeItem(`${key}-strip`);
  if (ratio != null) store.setItem(key, ratio.toFixed(4));
}

/**
 * How many strip items lie (partly) past the visible end: the “+N”.
 * @param {number[]} ends  each item's far edge, px from the start of the scrolled content
 * @param {number} visibleEnd  scroll offset plus visible size
 */
export const hiddenAfter = (ends, visibleEnd) => ends.filter(e => e > visibleEnd + 1).length;

/**
 * Whether a vertical drag on the header (or on its handle) ends collapsed.
 * Collapses when dragged up past a third of the header's height (at least 24 px) or flicked up;
 * expands when dragged down past 24 px, flicked down, or merely clicked.
 * @param {{collapsed:boolean, dy:number, vy:number, height:number}} g
 *   collapsed: state when the drag started; dy: px moved (negative = up);
 *   vy: px/ms over the last moments (negative = up); height: the header's full height
 * @returns {boolean} collapsed after the gesture
 */
export function collapseAfterDrag({ collapsed, dy, vy, height }) {
  const FLICK = 0.5; // px/ms
  if (!collapsed) {
    const far = -dy >= Math.max(24, height / 3);
    const flick = vy <= -FLICK && dy <= -8;
    return far || flick;
  }
  const click = Math.abs(dy) < 4;
  const far = dy >= 24;
  const flick = vy >= FLICK && dy >= 8;
  return !(click || far || flick);
}

/** Whether a pointerdown target should start a header drag (not on interactive children). */
export const DRAG_IGNORE = 'button, a, input, textarea, select, label, [role=tab], [contenteditable]';

/**
 * How the one-row header degrades as the window narrows, one step at a time; each step keeps the ones before it:
 * no host name; no sparklines; short labels (live as a dot); usage chips as bare bars; tight spacing without
 * Mem and spend; last (`min`), the usage chips are clipped to the room left.
 * The title, the CPU number and the ⋯ button stay at every step. Tests, GPU, theme and Report are always in the ⋯ popover.
 */
export const HEADER_STEPS = ['full', 'no-host', 'no-spark', 'short', 'minis', 'tight', 'min'];

/** The header's classes for a step: every degrade up to and including it (`h-no-spark`, `h-short`, …). */
export function stepClasses(step) {
  return HEADER_STEPS.slice(1, step + 1).map(s => `h-${s}`);
}

/**
 * The least degraded step whose row fits, else the last (it shrinks to the window).
 * Going back to a less degraded step than the current one needs `margin` px to spare, so a
 * number ticking from 9% to 10% can't make the header flip between two steps.
 * @param {(step:number) => number} slack  px left over on the row at a step (negative: it overflows)
 * @param {number} current  the step in use now
 * @param {number} [margin]
 * @returns {number}
 */
export function pickStep(slack, current, margin = 12) {
  const last = HEADER_STEPS.length - 1;
  for (let s = 0; s < last; s++) if (slack(s) >= (s < current ? margin : 0)) return s;
  return last;
}

/** The popover's theme toggle for the theme in use: what it says and what it does. */
export function themeToggle(theme) {
  const next = theme === 'dark' ? 'light' : 'dark';
  return { next, text: `${theme === 'dark' ? '☾' : '☀'} Theme: ${theme} · switch to ${next}` };
}

/**
 * The header's collapsed state after a key press on its handle, or null if the key doesn't act.
 * Enter/Space toggle; Up/PageUp/Home collapse; Down/PageDown/End expand.
 * @param {string} key  KeyboardEvent.key
 * @param {boolean} collapsed
 */
export function handleKey(key, collapsed) {
  if (key === 'Enter' || key === ' ') return !collapsed;
  if (key === 'ArrowUp' || key === 'PageUp' || key === 'Home') return true;
  if (key === 'ArrowDown' || key === 'PageDown' || key === 'End') return false;
  return null;
}
