// Work: every item, grouped by client stage (five groups in stage order). A row opens the item page; "Needs you"
// marks items waiting for this user. Data comes in through deps.data. Returns cleanup().
import { h, placeChildren } from '../ui/dom.js';
import { skeleton } from '../ui/skeleton.js';
import { CLIENT_STAGES } from '../domain/stages.js';
import { friendlyMessage } from '../core/errors.js';
import { canAct, codeOf } from './reviewActions.js';
import { safeDue, typeLabel } from './labels.js';

const SLOW_MS = 10000; // spec 12.4: no skeleton longer than 10 s without a message

const plainClick = (e) => !(e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);

export function renderWork(main, deps) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  const role = (deps.profile || {}).role;

  let destroyed = false;
  const unsubs = [];
  let slowTimer = null;
  let listed = false; // the groups replaced the skeleton

  // ------------------------------------------------------------ groups
  const groups = CLIENT_STAGES.map((s) => {
    const count = h('span', { class: 'wk-count mu' });
    const list = h('div', { class: 'wk-list' });
    const empty = h('p', { class: 'mu ov-empty' }, `Nothing in ${s.label.toLowerCase()} yet.`);
    const el = h('section', { class: 'wk-group', 'data-stage': s.key },
      h('h2', { class: 'ov-h' }, h('span', { class: 'wk-label' }, s.label), ' ', count),
      list);
    return { key: s.key, el, count, list, empty };
  });
  const rows = new Map(); // item id -> row record, reused so focus stays on a row that moves

  function createRow(id) {
    const href = `#/item/${encodeURIComponent(id)}`;
    const title = h('span', { class: 'wk-title' });
    const type = h('span', { class: 'wk-type' });
    const due = h('span', { class: 'wk-due' });
    const needs = h('span', { class: 'wk-needs' }, 'Needs you');
    const meta = h('span', { class: 'wk-meta mu' });
    const el = h('a', {
      class: 'wk-row',
      href,
      'data-id': id,
      onclick: (e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        navigate(href);
      },
    }, h('span', { class: 'wk-main' }, title, meta));
    return { el, title, type, due, needs, meta, sep: document.createTextNode(' · ') };
  }

  function fillRow(row, it, needsYou) {
    row.title.textContent = String(it.title || '');
    row.type.textContent = typeLabel(it.type);
    const due = safeDue(it.dueDate);
    row.due.textContent = due || '';
    placeChildren(row.meta, due ? [row.type, row.sep, row.due] : [row.type]);
    placeChildren(row.el, needsYou ? [row.el.firstChild, row.needs] : [row.el.firstChild]);
  }

  function onItems(list) {
    if (destroyed) return;
    const active = document.activeElement;
    const items = (Array.isArray(list) ? list : []).filter((it) => it && !it.archived);
    const byStage = new Map(groups.map((g) => [g.key, []]));
    for (const it of items) {
      if (byStage.has(it.clientStage)) byStage.get(it.clientStage).push({ it, needs: canAct(role, it).length > 0 });
    }
    const next = new Map();
    for (const g of groups) {
      // Needs-you first, then the delivered order (updatedAt, newest first). sort() is stable.
      const entries = byStage.get(g.key).sort((a, b) => Number(b.needs) - Number(a.needs));
      const nodes = [];
      for (const { it, needs } of entries) {
        if (next.has(it.id)) continue; // one node per id
        const row = rows.get(it.id) || createRow(it.id);
        fillRow(row, it, needs);
        next.set(it.id, row);
        nodes.push(row.el);
      }
      g.count.textContent = String(nodes.length);
      placeChildren(g.list, nodes.length ? nodes : [g.empty]);
    }
    rows.clear();
    for (const [k, v] of next) rows.set(k, v);
    // A focused row that moved to another group loses focus in browsers; put it back on the same item's link.
    if (active && active !== document.activeElement && active.isConnected && body.contains(active)) active.focus();
    if (!listed) {
      listed = true;
      const err = body.querySelector('.ov-err');
      body.replaceChildren(...groups.map((g) => g.el), ...(err ? [err] : []));
    }
  }

  function onItemsError(err) {
    if (destroyed) return;
    const alert = h('p', { class: 'ov-err', role: 'alert' }, friendlyMessage(codeOf(err), 'load the work list'));
    if (body.querySelector(':scope > .skeleton')) body.replaceChildren(alert);
    else if (!body.querySelector('.ov-err')) body.appendChild(alert);
  }

  // ------------------------------------------------------------ page
  const body = h('div', { class: 'wk-body' }, skeleton(4));
  const page = h('div', { class: 'wk' }, h('h1', { class: 'pg-title' }, 'Work'), body);
  main.replaceChildren(page);
  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (!destroyed && body.querySelector(':scope > .skeleton')) {
      body.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
    }
  }, SLOW_MS);

  unsubs.push(data.watchItems(db, onItems, onItemsError));

  return function cleanup() {
    if (destroyed) return;
    destroyed = true;
    for (const u of unsubs) u();
    if (slowTimer !== null) clearTimeout(slowTimer);
    slowTimer = null;
    rows.clear();
    page.remove();
  };
}
