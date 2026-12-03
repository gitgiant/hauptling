/**
 * Usage page, "Endpoints" panel (PRD "Local endpoints and local-priority mode", build step 5): each local endpoint with its
 * state, worker slots and key status; its discovered models with context, loaded state, tier, load and job toggles; and
 * forms to add, edit and remove endpoints. Keys go in a password field and are only ever shown as "key set".
 */

export const JOBS = ['triage', 'summary', 'decide', 'decision', 'digest', 'worker'];
export const TYPES = ['llama.cpp', 'ollama', 'lmstudio', 'openai'];

/** "up", "down", "paused" or "unknown" for an endpoint from the broker's list. */
export const stateOf = (ep) => (ep.paused ? 'paused' : ep.up ? 'up' : ep.up === false ? 'down' : 'unknown');
/** Worker slots in use over the endpoint's slots: "1/3 slots". */
export const slotsText = (ep) => `${ep.workers_used ?? 0}/${ep.workers ?? 1} slots`;
/** The key line: only ever "key set" or "no key", never the key. */
export const keyText = (ep) => (ep.key_set ? 'key set' : 'no key');
/** A model's jobs after toggling one job: the current list with `job` on or off, in JOBS order. */
export const jobsAfter = (current, job, on) => JOBS.filter(j => (j === job ? Boolean(on) : (current || []).includes(j)));
/** Context in the panel: 32768 → "32k"; unknown → "?". */
export const ctxText = (ctx) => (Number.isFinite(ctx) && ctx > 0 ? `${Math.round(ctx / 1024)}k` : '?');

/**
 * The request body for add or edit from form values. An empty key or workers field is left out, so the stored key and
 * the endpoint's workers stay as they are; `removeKey` on an edit sends noKey.
 */
export function endpointBody(values, { edit = false } = {}) {
  const body = { name: String(values.name ?? '').trim(), url: String(values.url ?? '').trim(), type: values.type || 'llama.cpp' };
  if (values.workers !== '' && values.workers != null) body.workers = Number(values.workers);
  if (values.key) body.key = values.key;
  if (edit && values.removeKey) body.noKey = true;
  return body;
}

/**
 * The panel. `h` is the dashboard's element builder; `ctl` wraps the POST routes and toasts:
 * `ctl.post(op, body)` resolves when the broker has written and re-read the endpoint.
 */
export function createEndpoints(h, ctl) {
  /** Which endpoint's edit form is open, and whether the add form is. Kept across polls, so a poll doesn't close them. */
  const ui = { editing: null };

  function modelRow(ep, m) {
    const body = (extra) => ({ name: ep.name, model: m.id, ...extra });
    return h('tr', { 'data-model': m.id },
      h('td', { class: 'mono', text: m.id }),
      h('td', { text: ctxText(m.ctx) }),
      h('td', { class: m.loaded ? 'ok' : 'resets', text: m.loaded ? 'loaded' : 'not loaded' }),
      h('td', {}, h('input', {
        type: 'number', min: '0', max: '9', value: String(m.tier ?? 0), 'aria-label': `Tier of ${m.id}`, class: 'ep-tier',
        onchange: (e) => ctl.post('model', body({ tier: Number(e.target.value) })),
      })),
      h('td', {}, h('input', {
        type: 'checkbox', 'aria-label': `Load ${m.id} on demand`, title: 'Load this model when a job needs it', checked: m.load || null,
        onchange: (e) => ctl.post('model', body({ load: e.target.checked })),
      })),
      h('td', { class: 'ep-jobs' }, JOBS.map(j => h('label', { class: 'ep-job' },
        h('input', {
          type: 'checkbox', 'aria-label': `${j} on ${m.id}`, checked: (m.jobs || []).includes(j) || null,
          onchange: (e) => ctl.post('model', body({ jobs: jobsAfter(m.jobs, j, e.target.checked) })),
        }), j))));
  }

  function editForm(ep) {
    const form = h('form', { class: 'ep-edit', 'aria-label': `Edit ${ep.name}`, onsubmit: (e) => e.preventDefault() },
      h('label', {}, 'URL ', h('input', { name: 'url', value: ep.url, required: true, size: 32 })),
      h('label', {}, 'Type ', h('select', { name: 'type' }, TYPES.map(t => h('option', { value: t, selected: t === ep.type || null, text: t })))),
      h('label', {}, 'Workers ', h('input', { name: 'workers', type: 'number', min: '1', value: String(ep.workers ?? 1), size: 3 })),
      h('label', {}, 'Key ', h('input', { name: 'key', type: 'password', autocomplete: 'off', placeholder: ep.key_set ? 'key set: type to replace' : 'none' })),
      ep.key_set ? h('label', {}, h('input', { name: 'removeKey', type: 'checkbox' }), ' remove key') : null,
      h('button', { type: 'button', onclick: () => save(ep, form) }, 'Save'),
      h('button', { type: 'button', onclick: () => { ui.editing = null; ctl.reload(); } }, 'Cancel'));
    return form;
  }

  async function save(ep, form) {
    if (!form.reportValidity()) return;
    const v = Object.fromEntries(new FormData(form));
    const body = endpointBody({ ...v, name: ep.name, removeKey: form.elements.removeKey?.checked }, { edit: true });
    const ok = await ctl.post('set', body, `Updated ${ep.name}`);
    if (ok) ui.editing = null;
    ctl.reload();
  }

  function endpointCard(ep) {
    const st = stateOf(ep);
    const open = ui.editing === ep.name;
    return h('article', { class: 'ep', 'data-endpoint': ep.name },
      h('div', { class: 'ep-head' },
        h('span', { class: 'mono ep-name', text: ep.name }),
        h('span', { class: 'chip', text: ep.type || 'llama.cpp' }),
        h('span', { class: st === 'up' ? 'ok' : 'no', title: ep.error || null, text: st }),
        h('span', { class: 'resets', text: slotsText(ep) }),
        h('span', { class: 'resets', text: keyText(ep) }),
        h('button', { type: 'button', 'aria-expanded': String(open), onclick: () => { ui.editing = open ? null : ep.name; ctl.reload(); } }, open ? 'Close' : 'Edit'),
        h('button', { type: 'button', onclick: () => ctl.remove(ep) }, 'Remove')),
      h('div', { class: 'mono resets', text: ep.url }),
      ep.error ? h('p', { class: 'no', text: ep.error }) : null,
      open ? editForm(ep) : null,
      (ep.models || []).length
        ? h('table', { class: 'grid ep-models' },
          h('thead', {}, h('tr', {}, ['model', 'ctx', 'state', 'tier', 'load', 'jobs'].map(t => h('th', { text: t })))),
          h('tbody', {}, ep.models.map(m => modelRow(ep, m))))
        : h('p', { class: 'resets', text: st === 'up' ? 'No models reported.' : 'No models until the endpoint is up.' }));
  }

  /** Re-renders the list. Skipped while an edit form is open or a field in the list has focus, so typing isn't lost. */
  function render(root, endpoints) {
    const typing = root.contains(document.activeElement) && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (typing || ui.editing) return;
    const list = endpoints || [];
    root.replaceChildren(...(list.length ? list.map(endpointCard) : [h('p', { class: 'resets', text: 'No local endpoints yet. Add one below.' })]));
  }

  /** The add form. Rendered once, so polls never clear what's typed in it. */
  function addForm(root) {
    const form = h('form', { class: 'ep-add', 'aria-label': 'Add an endpoint', onsubmit: (e) => e.preventDefault() },
      h('label', {}, 'Name ', h('input', { name: 'name', required: true, pattern: '[\\w.\\-]+', size: 12 })),
      h('label', {}, 'URL ', h('input', { name: 'url', required: true, placeholder: 'http://desktop:9931', size: 26 })),
      h('label', {}, 'Type ', h('select', { name: 'type' }, TYPES.map(t => h('option', { value: t, text: t })))),
      h('label', {}, 'Workers ', h('input', { name: 'workers', type: 'number', min: '1', value: '1', size: 3 })),
      h('label', {}, 'Key ', h('input', { name: 'key', type: 'password', autocomplete: 'off' })),
      h('button', { type: 'button', onclick: async () => {
        if (!form.reportValidity()) return;
        const body = endpointBody(Object.fromEntries(new FormData(form)));
        if (await ctl.post('add', body, `Added ${body.name}`)) form.reset();
        ctl.reload();
      } }, 'Add endpoint'));
    root.replaceChildren(form);
  }

  return { render, addForm, ui };
}
