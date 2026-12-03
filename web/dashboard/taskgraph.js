// Shared task graph (PRD "Software Factory"): dependency layout and SVG graph for goal and plan panels.
// Pure DOM building; `h` is app.js's element helper, `svg` defaults to document.createElementNS (injectable for tests).
import { kfmt, money, shortId } from './facts.js';
import { mapLine, mapShort } from './maps.js';
import { vendorBadge } from './vendors.js';

const SVG = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const k of kids.flat(Infinity)) if (k != null) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};

const trunc = (s, max) => (s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s);

/** Compact duration without spaces ("45s", "6m", "3h58m", "2d3h"). */
export function compactDuration(ms, { ceil = false } = {}) {
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return ceil ? '0m' : null;
  if (ms < 60e3) {
    const s = ceil ? Math.max(1, Math.ceil(ms / 1000)) : Math.floor(ms / 1000);
    return s > 0 ? `${s}s` : null;
  }
  const mins = ceil ? Math.round(ms / 60e3) : Math.floor(ms / 60e3);
  if (mins < 60) return `${mins}m`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}h${m}m` : `${h}h`;
  }
  const d = Math.floor(mins / (24 * 60));
  const h = Math.floor((mins % (24 * 60)) / 60);
  return h ? `${d}d${h}h` : `${d}d`;
}

/** Compact countdown to `resetsAt` ISO timestamp ("3h58m", "6m", "30s", "0m"). */
export function compactCountdown(resetsAt, now = Date.now()) {
  const at = typeof resetsAt === 'number' ? resetsAt : Date.parse(resetsAt);
  if (!Number.isFinite(at)) return null;
  return compactDuration(Math.max(0, at - now), { ceil: true });
}

/** Compact elapsed time since `since` ISO timestamp ("6m", "1h12m", "45s"), or null if < 1 s. */
export function compactElapsed(since, now = Date.now()) {
  const at = typeof since === 'number' ? since : Date.parse(since);
  if (!Number.isFinite(at)) return null;
  return compactDuration(Math.max(0, now - at), { ceil: false });
}

/** Task graph layout: columns by dependency depth, rows in plan order. [{task, x, y}] and the size. */
export function graphLayout(tasks, { w = 176, hgt = 50, gx = 36, gy = 12 } = {}) {
  const depth = new Map();
  const of = (name, seen = new Set()) => {
    if (depth.has(name)) return depth.get(name);
    if (seen.has(name)) return 0;
    seen.add(name);
    const t = tasks.find(x => x.task === name);
    const d = t && t.dependsOn?.length ? 1 + Math.max(...t.dependsOn.map(n => of(n, seen))) : 0;
    depth.set(name, d);
    return d;
  };
  const rows = new Map();
  const nodes = tasks.map(t => {
    const col = of(t.task);
    const row = rows.get(col) || 0;
    rows.set(col, row + 1);
    return { ...t, col, row, x: col * (w + gx), y: row * (hgt + gy) };
  });
  const cols = Math.max(1, ...nodes.map(n => n.col + 1));
  const maxRows = Math.max(1, ...rows.values());
  return { nodes, w, h: hgt, width: cols * w + (cols - 1) * gx, height: maxRows * hgt + (maxRows - 1) * gy };
}

/** Review indicator metadata for a task's current head, or null when no review applies. */
export function reviewBadge(review) {
  if (!review) return null;
  const kind = review.verdict === 'approve' || review.state === 'approved' ? 'approve'
    : review.verdict === 'changes' || review.state === 'changes' || review.state === 'stuck' ? 'changes'
      : 'progress';
  const who = shortId(review.reviewer) || 'reviewer';
  const round = review.round ? `round ${review.round}` : 'review';
  const sum = review.summary ? String(review.summary).replace(/\s+/g, ' ').trim() : '';
  if (kind === 'progress') {
    const state = review.state || 'reviewing';
    return { kind, icon: null, tooltip: `${who} · ${round} · ${state}`, reviewer: review.reviewer || null };
  }
  const label = kind === 'approve' ? 'approved' : 'changes requested';
  return {
    kind,
    icon: kind === 'approve' ? '👍' : '👎',
    tooltip: `${round} · ${who} · ${label}${sum ? ` — ${sum}` : ''}`,
    reviewer: review.reviewer || null,
  };
}

/** Small magnifier inside a spinning ring (respects prefers-reduced-motion in CSS). */
function reviewSpinnerIcon(svg) {
  return svg('svg', { class: 'review-ico', width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svg('circle', { class: 'review-ring', cx: 8, cy: 8, r: 6.5 }),
    svg('circle', { class: 'review-lens', cx: 7.2, cy: 7.2, r: 2.5 }),
    svg('path', { class: 'review-handle', d: 'M9.1 9.1 L11.5 11.5' }));
}

/** Crisp 16×16 SVG icon for any of the 10 task-graph activities (spinning rings stop under prefers-reduced-motion). */
export function activityIcon(svg, kind) {
  const wrap = (cls, ...kids) => svg('svg', { class: `act-ico ${cls}`, width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' }, ...kids);
  const ring = () => svg('circle', { class: 'act-ring', cx: 8, cy: 8, r: 6.5 });
  switch (kind) {
    case 'building':
      return wrap('ico-building', ring(),
        svg('path', { class: 'act-glyph', d: 'M6.6 5.8 L4.6 8 L6.6 10.2 M9.4 5.8 L11.4 8 L9.4 10.2' }));
    case 'tests':
      return wrap('ico-tests', ring(),
        svg('path', { class: 'act-glyph', d: 'M6.7 4.8 H9.3 M7.2 4.8 V7.1 L5.4 10.3 A0.6 0.6 0 0 0 5.9 11.1 H10.1 A0.6 0.6 0 0 0 10.6 10.3 L8.8 7.1 V4.8' }));
    case 'gate':
      return wrap('ico-gate', ring(),
        svg('path', { class: 'act-glyph', d: 'M8 4.4 L10.9 5.5 V7.8 C10.9 9.5 9.6 10.7 8 11.4 C6.4 10.7 5.1 9.5 5.1 7.8 V5.5 Z' }),
        svg('path', { class: 'act-glyph', d: 'M6.7 7.9 L7.7 8.9 L9.5 6.9' }));
    case 'review':
      return reviewSpinnerIcon(svg);
    case 'quota':
      return wrap('ico-quota',
        svg('circle', { class: 'act-glyph', cx: 8, cy: 8, r: 5.5 }),
        svg('path', { class: 'act-glyph', d: 'M8 5 V8 L10.4 9.4' }));
    case 'dep':
      return wrap('ico-dep',
        svg('circle', { class: 'act-glyph', cx: 4.5, cy: 8, r: 1.8 }),
        svg('circle', { class: 'act-glyph', cx: 11.5, cy: 8, r: 1.8 }),
        svg('path', { class: 'act-glyph', d: 'M6.5 8 H9.5' }));
    case 'blocked':
      return wrap('ico-blocked',
        svg('path', { class: 'act-glyph', d: 'M8 3.2 L13.1 12.2 H2.9 Z' }),
        svg('path', { class: 'act-glyph', d: 'M8 6.5 V9.2' }),
        svg('circle', { class: 'act-dot', cx: 8, cy: 10.8, r: 0.7 }));
    case 'merging':
      return wrap('ico-merging', ring(),
        svg('circle', { class: 'act-dot', cx: 6, cy: 5.5, r: 1 }),
        svg('circle', { class: 'act-dot', cx: 10, cy: 5.5, r: 1 }),
        svg('circle', { class: 'act-dot', cx: 8, cy: 10.8, r: 1 }),
        svg('path', { class: 'act-glyph', d: 'M6 6.5 C6 8.3 8 8.3 8 9.8 M10 6.5 C10 8.3 8 8.3 8 9.8' }));
    case 'merged':
      return wrap('ico-merged',
        svg('path', { class: 'act-glyph', d: 'M4.2 8.2 L6.9 10.9 L12 5.4' }));
    case 'failed':
      return wrap('ico-failed',
        svg('path', { class: 'act-glyph', d: 'M5 5 L11 11 M11 5 L5 11' }));
    default:
      return null;
  }
}

/**
 * Formats a task node's subtitle from its server-derived `activity` (plus fallback for minimal payloads):
 * e.g. `gate · 3/7`, `review r2`, `quota · 3h58m`, `gate · 6m`.
 */
export function activitySubtitle(n, now = Date.now()) {
  const act = n.activity || null;
  const covers = n.covers || [];
  if (!act) {
    const text = `${n.state || '—'}${n.map ? ` · ${mapShort(n.map)}` : covers.length ? ` · ${covers.join(',')}` : ''}`;
    return { text, prefix: '', timeKind: null, timeAt: null };
  }
  const base = act.kind === 'review'
    ? (act.round ? `review r${act.round}` : 'review')
    : (act.label || act.kind);
  let prog = null;
  if (act.progress?.done != null && act.progress?.total != null) prog = `${act.progress.done}/${act.progress.total}`;
  else if (act.progress?.done != null) prog = `${act.progress.done} done`;
  else if (act.progress?.step) prog = act.progress.step;
  else if (n.map) prog = mapShort(n.map);

  let timeKind = null;
  let timeAt = null;
  let timeStr = null;
  if ((act.kind === 'quota' || (act.kind === 'review' && !act.verdict)) && act.resets_at) {
    timeKind = 'countdown';
    timeAt = act.resets_at;
    timeStr = compactCountdown(act.resets_at, now);
  } else if (!['merged', 'failed'].includes(act.kind) && !(act.kind === 'review' && act.verdict) && act.since) {
    timeKind = 'elapsed';
    timeAt = act.since;
    timeStr = compactElapsed(act.since, now);
  }

  const head = [base, prog].filter(Boolean).join(' · ');
  const text = [head, timeStr].filter(Boolean).join(' · ');
  return {
    text: text || base,
    prefix: head ? `${head} · ` : '',
    head,
    timeKind,
    timeAt,
  };
}

/** Extracts a PR number from explicit `prNumber` or a GitHub PR URL. */
export function prNumberOf(n) {
  if (n?.prNumber != null && Number.isFinite(Number(n.prNumber))) return Number(n.prNumber);
  if (typeof n?.pr === 'string') {
    const m = /\/pull\/(\d+)/.exec(n.pr);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Formats cost so far for tooltips (`~$0.31`, `$1.20`, `90k tok`), or null when zero/absent. */
function costPart(spent) {
  if (!spent) return null;
  if (spent.usd > 0) return money(spent.usd, Boolean(spent.estimated));
  if (spent.tokens > 0) return `${kfmt(spent.tokens)} tok`;
  return null;
}

/** Full accessible tooltip / aria-label for a task node (untruncated subtitle, detail, vendor·host, cost, retries, test rounds, PR). */
export function taskTooltip(n, { subText = null } = {}) {
  const act = n.activity || null;
  const primary = subText || (act ? activitySubtitle(n).text : (n.state || 'not started'));
  const chip = [n.vendor, n.host].filter(Boolean).join(' · ');
  const prNum = prNumberOf(n);
  const prTag = prNum ? `PR #${prNum}` : (n.pr ? 'PR' : null);
  const statusDupPr = prTag && n.status && String(n.status).includes(prTag);
  const parts = [`${n.task}: ${primary}`];
  if (act?.detail && !primary.includes(act.detail)) parts.push(act.detail);
  if (chip) parts.push(chip);
  if (n.map) parts.push(mapLine(n.map));
  if (n.status && n.status !== act?.detail) parts.push(n.status);
  const cost = costPart(n.spent);
  if (cost) parts.push(cost);
  if (n.retries) parts.push(`retried ${n.retries}×`);
  if (n.testRounds) parts.push(`${n.testRounds} test round${n.testRounds === 1 ? '' : 's'}`);
  if (prTag && !statusDupPr) parts.push(prTag);
  return parts.join(' · ');
}

/** Whether a dependency task is merged (edges from unmerged dependencies are dashed amber). */
const isDepMerged = (s) => Boolean(s?.is?.merged || s?.activity?.kind === 'merged' || s?.state === 'merged');

/** Updates live task-graph countdowns and elapsed durations in-place without a full DOM rebuild. */
export function tickTaskGraph(root = document, now = Date.now()) {
  if (!root?.querySelectorAll) return;
  for (const el of root.querySelectorAll('[data-tg-at]')) {
    const at = el.getAttribute('data-tg-at');
    const kind = el.getAttribute('data-tg-time');
    const head = el.getAttribute('data-tg-head') || '';
    const limit = Number(el.getAttribute('data-tg-limit')) || 22;
    const t = kind === 'countdown' ? compactCountdown(at, now) : compactElapsed(at, now);
    const full = [head, t].filter(Boolean).join(' · ');
    el.textContent = trunc(full, limit);
  }
}

/** Tasks as an SVG graph: a box per task colored by its agent's state; click/Enter opens the agent. */
export function taskGraph(h, tasks, { select = () => {}, selected = null, label = 'Task graph', svg = svgEl, now = Date.now() } = {}) {
  const L = graphLayout(tasks);
  const pad = 4;
  const at = new Map(L.nodes.map(n => [n.task, n]));
  const edges = [];
  for (const n of L.nodes) for (const d of n.dependsOn || []) {
    const s = at.get(d);
    if (!s) continue;
    const x1 = s.x + L.w, y1 = s.y + L.h / 2, x2 = n.x, y2 = n.y + L.h / 2, mx = (x1 + x2) / 2;
    const blocking = !isDepMerged(s);
    edges.push(svg('path', {
      class: blocking ? 'edge edge-blocking' : 'edge',
      d: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`,
    }));
  }
  const overlays = [];
  const nodes = L.nodes.map(n => {
    const act = n.activity || null;
    const rb = reviewBadge(n.review);
    const useReviewBtn = Boolean((act?.kind === 'review' && rb) || (!act && rb) || (act?.kind === 'merged' && rb?.kind === 'approve'));
    const hasBadge = useReviewBtn || Boolean(act);
    const nameLimit = hasBadge ? 20 : 24;
    const subLimit = hasBadge ? 22 : 27;
    const sub = activitySubtitle(n, now);
    const tip = taskTooltip(n, { subText: act ? sub.text : null });
    const handlers = n.agent ? {
      onclick: () => select(n.agent),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(n.agent); } },
    } : {};

    // Single activity icon slot (extending #165's review badge, never a row).
    const badgeLeft = pad + n.x + L.w - 26;
    const badgeTop = pad + n.y + 5;
    if (useReviewBtn) {
      overlays.push(h('button', {
        type: 'button',
        class: `review-btn r-${rb.kind}${selected && rb.reviewer && selected === rb.reviewer ? ' selected' : ''}`,
        style: `left:${badgeLeft}px;top:${badgeTop}px`,
        title: rb.tooltip,
        'aria-label': `${n.task} review: ${rb.tooltip}`,
        disabled: !rb.reviewer || null,
        onclick: rb.reviewer ? () => select(rb.reviewer) : null,
      }, rb.kind === 'progress' ? reviewSpinnerIcon(svg) : rb.icon));
    } else if (act) {
      const icon = act.kind === 'review' && act.verdict === 'approve' ? '👍'
        : act.kind === 'review' && act.verdict === 'changes' ? '👎'
          : activityIcon(svg, act.kind);
      if (icon != null) {
        overlays.push(h('span', {
          class: `act-badge a-${act.kind}${act.kind === 'review' && act.verdict ? ` r-${act.verdict}` : ''}`,
          style: `left:${badgeLeft}px;top:${badgeTop}px`,
          'aria-hidden': 'true',
        }, icon));
      }
    }

    // PR link (sibling <a>, keyboard reachable, never steals node click-to-focus).
    const prNum = prNumberOf(n);
    if (n.pr) {
      const prText = prNum ? `#${prNum}` : 'PR';
      overlays.push(h('a', {
        class: 'tg-pr',
        href: n.pr,
        target: '_blank',
        rel: 'noopener noreferrer',
        style: `left:${pad + n.x + L.w - 6}px;top:${pad + n.y + L.h - 17}px`,
        title: prNum ? `Open PR #${prNum} on GitHub` : 'Open PR on GitHub',
        'aria-label': `${n.task}: open ${prNum ? `PR #${prNum}` : 'PR'} on GitHub`,
      }, prText));
    }

    // Vendor + host chip inside the node (bottom-left; flat SVG children so `<g>` stays 1:1 with tasks).
    const chipFull = [n.vendor, n.host].filter(Boolean).join(' · ');
    const chipEls = [];
    if (chipFull) {
      const chipLimit = n.pr ? 16 : 24;
      const chipText = trunc(chipFull, chipLimit);
      const maxW = n.pr ? L.w - 58 : L.w - 16;
      const pillW = Math.min(maxW, Math.max(28, Math.round(chipText.length * 5.4 + 16)));
      const vKey = n.vendor ? vendorBadge(n.vendor).key : 'unknown';
      chipEls.push(
        svg('rect', { class: 'chip-bg', x: 8, y: 33, width: pillW, height: 12, rx: 3, 'aria-hidden': 'true' }),
        svg('circle', { class: `vdot v-${vKey}`, cx: 13.5, cy: 39, r: 2.4, 'aria-hidden': 'true' }),
        svg('text', { class: 'chip-text', x: 19, y: 42, 'aria-hidden': 'true' }, chipText));
    }

    const subAttrs = {
      x: 8,
      y: 26,
      class: 'sub',
      ...(sub.timeAt ? { 'data-tg-at': sub.timeAt, 'data-tg-time': sub.timeKind, 'data-tg-head': sub.head, 'data-tg-limit': String(subLimit) } : {}),
    };

    return svg('g', {
      class: `node s-${n.state || 'none'}${act ? ` a-${act.kind}` : ''}${selected && selected === n.agent ? ' selected' : ''}`,
      transform: `translate(${n.x} ${n.y})`,
      tabindex: n.agent ? '0' : null,
      role: n.agent ? 'button' : null,
      'aria-label': tip,
      ...handlers,
    },
      svg('title', {}, tip),
      svg('rect', { width: L.w, height: L.h, rx: 6 }),
      svg('text', { x: 8, y: 14 }, trunc(n.task, nameLimit)),
      svg('text', subAttrs, trunc(sub.text, subLimit)),
      ...chipEls);
  });
  const el = svg('svg', {
    class: 'goal-graph',
    width: L.width + pad * 2,
    height: L.height + pad * 2,
    viewBox: `${-pad} ${-pad} ${L.width + pad * 2} ${L.height + pad * 2}`,
    role: 'img',
    'aria-label': label,
  }, ...edges, ...nodes);
  return h('div', { class: 'goal-graph-wrap' }, el, ...overlays);
}
