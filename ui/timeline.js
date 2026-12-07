// Live activity timeline: newest first, a capped number of rows; entries that are new since the last
// update slide in (.fi). Presentational only: plain data in. Optional linkFor(activity) -> href | null makes that
// row's text a link (the activity page links rows to their item).
import { h, placeChildren } from './dom.js';
import { asDate, timeAgo } from '../domain/format.js';

const FI_MS = 450; // spec 9.2 new list entry

function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((w) => w[0].toUpperCase()).join('');
}

// Pending server timestamps (null) are the newest of all.
const sortKey = (a) => {
  const d = asDate(a.createdAt, null);
  return d ? d.getTime() : Infinity;
};

export function createTimeline(container, { limit = 5, now = () => new Date(), linkFor = null } = {}) {
  const listEl = h('div', { class: 'tl' });
  const emptyEl = h('p', { class: 'mu tl-empty' }, 'No activity yet.');
  container.appendChild(listEl);

  let rows = new Map(); // id -> row record, keyed so a running .fi is not cut short by the next snapshot
  let shown = null; // ids shown by the previous update; null before the first update
  let destroyed = false;

  function createRow(id, animate) {
    const av = h('span', { class: 'tl-av', 'aria-hidden': 'true' });
    const name = h('span', { class: 'tl-name' });
    const text = h('span', { class: 'tl-said' });
    const meta = h('p', { class: 'tl-meta mu' });
    const el = h('div', { class: animate ? 'tl-row fi' : 'tl-row', 'data-id': id },
      av, h('div', { class: 'tl-body' }, h('p', { class: 'tl-text' }, name, ' ', text), meta));
    // The entry animation runs once; drop the class when it ends so it never replays.
    el.addEventListener('animationend', (e) => { if (e.target === el) el.classList.remove('fi'); });
    return { el, av, name, text, meta, link: null, fiAt: animate ? Date.now() : 0 };
  }

  // The text, as a link when linkFor gives an href. The link node is reused so keyboard focus on it survives updates.
  function fillText(row, a) {
    const said = String(a.text || '');
    const href = linkFor ? linkFor(a) : null;
    if (typeof href !== 'string' || !href) {
      row.text.textContent = said;
      return;
    }
    if (!row.link) row.link = h('a', { class: 'tl-link' });
    row.link.setAttribute('href', href);
    row.link.textContent = said;
    placeChildren(row.text, [row.link]);
  }

  // opts.animate false: rows new to the list come in without the entry animation (older rows loaded on request).
  function update(activities, { animate = true } = {}) {
    if (destroyed) return;
    const nowDate = now();
    const sorted = (activities || [])
      .filter(Boolean)
      .map((a, i) => ({ a, i, k: sortKey(a) }))
      .sort((x, y) => (y.k - x.k) || (x.i - y.i))
      .map((x) => x.a)
      .filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i)
      .slice(0, limit);

    const next = new Map();
    for (const a of sorted) {
      let row = rows.get(a.id);
      if (!row) {
        row = createRow(a.id, animate && shown !== null && !shown.has(a.id));
      } else if (row.el.classList.contains('fi') && Date.now() - row.fiAt >= FI_MS) {
        row.el.classList.remove('fi');
      }
      row.av.textContent = initials(a.actorName);
      row.name.textContent = String(a.actorName || '');
      fillText(row, a);
      row.meta.textContent = timeAgo(asDate(a.createdAt, nowDate), nowDate);
      next.set(a.id, row);
    }
    rows = next;
    shown = new Set(next.keys());
    placeChildren(listEl, next.size ? [...next.values()].map((r) => r.el) : [emptyEl]);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    rows.clear();
    listEl.remove();
  }

  return { update, destroy };
}
