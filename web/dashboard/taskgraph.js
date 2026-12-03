// Shared task graph (PRD "Software Factory"): dependency layout and SVG graph for goal and plan panels.
// Pure DOM building; `h` is app.js's element helper, `svg` defaults to document.createElementNS (injectable for tests).
import { shortId } from './facts.js';
import { mapLine, mapShort } from './maps.js';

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

/** Task graph layout: columns by dependency depth, rows in plan order. [{task, x, y}] and the size. */
export function graphLayout(tasks, { w = 132, hgt = 34, gx = 36, gy = 12 } = {}) {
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

/** Tasks as an SVG graph: a box per task colored by its agent's state; click/Enter opens the agent. */
export function taskGraph(h, tasks, { select = () => {}, selected = null, label = 'Task graph', svg = svgEl } = {}) {
  const L = graphLayout(tasks);
  const pad = 4;
  const at = new Map(L.nodes.map(n => [n.task, n]));
  const edges = [];
  for (const n of L.nodes) for (const d of n.dependsOn || []) {
    const s = at.get(d);
    if (!s) continue;
    const x1 = s.x + L.w, y1 = s.y + L.h / 2, x2 = n.x, y2 = n.y + L.h / 2, mx = (x1 + x2) / 2;
    edges.push(svg('path', { class: 'edge', d: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}` }));
  }
  const badges = [];
  const nodes = L.nodes.map(n => {
    const covers = n.covers || [];
    const rb = reviewBadge(n.review);
    const nameLimit = rb ? 14 : 18;
    const subLimit = rb ? 17 : 22;
    const tip = `${n.task}: ${n.state || 'not started'}${n.map ? ` · ${mapLine(n.map)}` : ''}${n.status ? ` · ${n.status}` : ''}${n.retries ? ` · retried ${n.retries}×` : ''}`;
    const handlers = n.agent ? {
      onclick: () => select(n.agent),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(n.agent); } },
    } : {};
    if (rb) {
      badges.push(h('button', {
        type: 'button',
        class: `review-btn r-${rb.kind}${selected && rb.reviewer && selected === rb.reviewer ? ' selected' : ''}`,
        style: `left:${pad + n.x + L.w - 26}px;top:${pad + n.y + 6}px`,
        title: rb.tooltip,
        'aria-label': `${n.task} review: ${rb.tooltip}`,
        disabled: !rb.reviewer || null,
        onclick: rb.reviewer ? () => select(rb.reviewer) : null,
      }, rb.kind === 'progress' ? reviewSpinnerIcon(svg) : rb.icon));
    }
    return svg('g', {
      class: `node s-${n.state || 'none'}${selected && selected === n.agent ? ' selected' : ''}`,
      transform: `translate(${n.x} ${n.y})`,
      tabindex: n.agent ? '0' : null,
      role: n.agent ? 'button' : null,
      'aria-label': tip,
      ...handlers,
    },
      svg('title', {}, tip),
      svg('rect', { width: L.w, height: L.h, rx: 6 }),
      svg('text', { x: 8, y: 14 }, n.task.length > nameLimit ? `${n.task.slice(0, nameLimit - 1)}…` : n.task),
      svg('text', { x: 8, y: 27, class: 'sub' }, `${n.state || '—'}${n.map ? ` · ${mapShort(n.map)}` : covers.length ? ` · ${covers.join(',')}` : ''}`.slice(0, subLimit)));
  });
  const el = svg('svg', {
    class: 'goal-graph',
    width: L.width + pad * 2,
    height: L.height + pad * 2,
    viewBox: `${-pad} ${-pad} ${L.width + pad * 2} ${L.height + pad * 2}`,
    role: 'img',
    'aria-label': label,
  }, ...edges, ...nodes);
  return h('div', { class: 'goal-graph-wrap' }, el, ...badges);
}
