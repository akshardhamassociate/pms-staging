// Internal panel: every item as a table row (title, internal stage, client stage, review state, difficulty, due) with
// a "Move to" menu that offers only the manual moves the stage model allows. Under 720 px each row stacks its cells
// (CSS). Each row has its own itemsInternal listener. Moves need a connection (spec 11). Returns cleanup();
// cleanup.setProfile(profile) applies a live profile change in place.
import { h, placeChildren } from '../../ui/dom.js';
import { skeleton } from '../../ui/skeleton.js';
import { emptyState } from '../../ui/empty.js';
import { showToast } from '../../ui/toast.js';
import { INTERNAL_STAGES, canManualMove, reviewStateAfterManualMove } from '../../domain/stages.js';
import { asDate } from '../../domain/format.js';
import { friendlyMessage } from '../../core/errors.js';
import { codeOf, createTeamGuard, reviewCtx } from '../reviewActions.js';
import { safeDue } from '../labels.js';
import {
  SLOW_MS, clientStageText, difficultyText, navLink, nextId, offlineNote, reviewText, stageName, stageText, subNav,
  watchOnline,
} from './shared.js';

const MOVE_ACTION = 'move the item';
// Review states a move back to 7 or earlier clears: ask first.
const CLEARABLE = ['approved', 'awaiting_verification', 'awaiting_approval'];
const COLUMNS = ['Title', 'Internal stage', 'Client stage', 'Review', 'Difficulty', 'Due', 'Actions'];

const alertEl = (text, cls = 'ov-err') => h('p', { class: cls, role: 'alert' }, text);
const lineSkeleton = () => h('span', { class: 'skeleton-line ip-sk', 'aria-hidden': 'true' });

export function renderInternalItems(main, deps) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  let profile = deps.profile || {};
  const team = createTeamGuard(deps.users);
  const ctx = () => reviewCtx(db, profile, team.users);

  let destroyed = false;
  const unsubs = [];
  let slowTimer = null;

  // ------------------------------------------------------------ rows
  // id -> { id, el, item, internal (undefined while loading, null when missing), internalError, unsub, cells,
  //          moveBtn, mwrap, menu, busy }
  const rows = new Map();
  let items = null; // latest snapshot (not archived), null before the first one
  let openRow = null; // the row whose menu is open
  let confirm = null; // { row, to, from, el, cancel }

  function cell(name, label) {
    const v = h('span', { class: 'ip-v' });
    const td = h('td', { class: `ip-c-${name}`, role: 'cell' }, h('span', { class: 'ip-cl' }, `${label}: `), v);
    return { td, v };
  }

  function createRow(id) {
    const href = `#/internal/items/${encodeURIComponent(id)}`;
    const titleLink = navLink('', href, navigate, { class: 'ip-tlink' });
    const cells = {
      stage: cell('stage', 'Internal stage'),
      client: cell('client', 'Client stage'),
      review: cell('review', 'Review'),
      diff: cell('diff', 'Difficulty'),
      due: cell('due', 'Due'),
    };
    const row = { id, item: null, internal: undefined, internalError: null, busy: false, menu: null, cells, titleLink };
    row.moveBtn = h('button', {
      type: 'button', class: 'btn bs ip-move', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
      onclick: () => { if (openRow === row) closeMenu({ focus: true }); else openMenu(row); },
    }, 'Move to');
    row.mwrap = h('div', { class: 'ip-mwrap' });
    row.moveCell = h('td', { class: 'ip-c-move', role: 'cell' }, row.mwrap);
    // Explicit roles: the stacked mobile layout (display: block) would otherwise drop the table semantics.
    row.el = h('tr', { class: 'ip-row', role: 'row', 'data-id': id },
      h('th', { scope: 'row', role: 'rowheader', class: 'ip-c-title' }, titleLink),
      cells.stage.td, cells.client.td, cells.review.td, cells.diff.td, cells.due.td, row.moveCell);
    row.unsub = data.watchItemInternal(db, id, (doc) => onInternal(row, doc), (err) => onInternalError(row, err));
    return row;
  }

  const isStage = (n) => Number.isInteger(n) && n >= 1 && n <= 12;
  const canOffer = (row) => !!row.internal && isStage(row.internal.internalStage) && !row.internalError;

  function fillMove(row) {
    row.moveBtn.disabled = row.busy || !online.online();
    if (canOffer(row)) {
      if (row.moveBtn.parentNode !== row.mwrap) row.mwrap.prepend(row.moveBtn);
    } else {
      if (openRow === row) closeMenu({ focus: false });
      row.moveBtn.remove();
    }
  }

  function fillRow(row) {
    const it = row.item;
    row.titleLink.textContent = String(it.title || '');
    const { stage, client, review, diff, due } = row.cells;
    if (row.internalError) {
      stage.v.replaceChildren(h('span', { class: 'ov-err ip-cerr' }, friendlyMessage(codeOf(row.internalError), 'load the stage')));
      diff.v.replaceChildren('—');
    } else if (row.internal === undefined) {
      stage.v.replaceChildren(lineSkeleton());
      diff.v.replaceChildren(lineSkeleton());
    } else {
      stage.v.replaceChildren(stageText(row.internal && row.internal.internalStage));
      diff.v.replaceChildren(difficultyText(row.internal && row.internal.difficulty));
    }
    client.v.replaceChildren(clientStageText(it.clientStage));
    review.v.replaceChildren(reviewText(it.reviewState));
    due.v.replaceChildren(safeDue(it.dueDate) || '—');
    fillMove(row);
  }

  // Internal stage ascending (rows still loading last), then the most recently updated first.
  function ordered(list) {
    const stageOf = (it) => {
      const r = rows.get(it.id);
      return r && canOffer(r) ? r.internal.internalStage : 99;
    };
    const updated = (it) => {
      const d = asDate(it.updatedAt, null);
      return d ? d.getTime() : Infinity; // a pending server timestamp means "now"
    };
    return [...list].sort((a, b) => (stageOf(a) - stageOf(b)) || (updated(b) - updated(a)));
  }

  function dropRow(row) {
    if (openRow === row) closeMenu({ focus: false });
    if (confirm && confirm.row === row) closeConfirm({ focus: false });
    row.unsub();
    row.unsub = () => {};
  }

  function renderRows() {
    if (destroyed || !items) return;
    const active = document.activeElement;
    const next = new Map();
    for (const it of items) {
      if (next.has(it.id)) continue; // one node per id
      const row = rows.get(it.id) || createRow(it.id);
      row.item = it;
      next.set(it.id, row);
    }
    for (const [id, row] of rows) if (!next.has(id)) dropRow(row);
    rows.clear();
    for (const [k, v] of next) rows.set(k, v);
    const nodes = [];
    for (const it of ordered(items)) {
      const row = rows.get(it.id);
      if (nodes.includes(row.el)) continue;
      fillRow(row);
      nodes.push(row.el);
      if (confirm && confirm.row === row) nodes.push(confirm.el);
    }
    placeChildren(tbody, nodes);
    // A focused node that had to move loses focus in browsers; put it back.
    if (active && active !== document.activeElement && active.isConnected && tbody.contains(active)) active.focus();
    placeChildren(body, [items.length ? table : emptyEl, body.querySelector(':scope > .ov-err')].filter(Boolean));
  }

  function onInternal(row, doc) {
    if (destroyed || rows.get(row.id) !== row) return;
    const before = row.internal ? row.internal.internalStage : undefined;
    row.internal = doc || null;
    row.internalError = null;
    const after = row.internal ? row.internal.internalStage : undefined;
    if (openRow === row && before !== after) closeMenu({ focus: true }); // its choices were for the old stage
    renderRows();
  }

  function onInternalError(row, err) {
    if (destroyed || rows.get(row.id) !== row) return;
    row.internalError = err;
    renderRows();
  }

  // ------------------------------------------------------------ Move to menu
  function onMenuKey(e) {
    const menuItems = openRow ? [...openRow.menu.querySelectorAll('[role="menuitem"]')] : [];
    const i = menuItems.indexOf(document.activeElement);
    const focusAt = (j) => { e.preventDefault(); menuItems[(j + menuItems.length) % menuItems.length].focus(); };
    if (e.key === 'Escape') { e.preventDefault(); closeMenu({ focus: true }); }
    else if (e.key === 'ArrowDown') focusAt(i + 1);
    else if (e.key === 'ArrowUp') focusAt(i - 1);
    else if (e.key === 'Home') focusAt(0);
    else if (e.key === 'End') focusAt(menuItems.length - 1);
    else if (e.key === 'Tab') closeMenu({ focus: false });
  }

  function onOutsideClick(e) {
    if (!openRow || openRow.mwrap.contains(e.target)) return;
    // Focus goes back to the button unless the click put it somewhere else.
    const a = document.activeElement;
    const lost = !a || a === document.body || openRow.menu.contains(a);
    closeMenu({ focus: lost });
  }

  function openMenu(row) {
    if (destroyed || row.busy || !canOffer(row) || !online.online()) return;
    closeMenu({ focus: false });
    const from = row.internal.internalStage;
    const id = nextId('ip-menu');
    row.menu = h('div', { class: 'ip-menu fi', role: 'menu', id, 'aria-label': 'Move to' },
      INTERNAL_STAGES.filter((s) => canManualMove(from, s.n)).map((s) => h('button', {
        type: 'button', role: 'menuitem', class: 'ip-mi', tabindex: '-1', onclick: () => pick(row, s.n, from),
      }, `${s.n} ${s.label}`)));
    row.menu.addEventListener('keydown', onMenuKey);
    row.mwrap.appendChild(row.menu);
    row.moveBtn.setAttribute('aria-expanded', 'true');
    row.moveBtn.setAttribute('aria-controls', id);
    openRow = row;
    document.addEventListener('click', onOutsideClick, true);
    const first = row.menu.querySelector('[role="menuitem"]');
    if (first) first.focus();
  }

  function closeMenu({ focus }) {
    const row = openRow;
    if (!row) return;
    openRow = null;
    row.menu.remove();
    row.menu = null;
    row.moveBtn.setAttribute('aria-expanded', 'false');
    row.moveBtn.removeAttribute('aria-controls');
    document.removeEventListener('click', onOutsideClick, true);
    if (focus && row.moveBtn.isConnected) row.moveBtn.focus();
  }

  function pick(row, to, from) {
    closeMenu({ focus: true });
    const state = row.item.reviewState;
    if (CLEARABLE.includes(state) && reviewStateAfterManualMove(from, to, state) === 'none') {
      showConfirm(row, to, from);
      return;
    }
    move(row, to, from);
  }

  // ------------------------------------------------------------ confirm a move that clears the approval
  function showConfirm(row, to, from) {
    closeConfirm({ focus: false });
    const cancel = h('button', { type: 'button', class: 'btn bs', onclick: () => closeConfirm({ focus: true }) }, 'Cancel');
    const go = h('button', {
      type: 'button',
      class: 'btn bp',
      onclick: () => {
        const c = confirm;
        if (!c || !online.online()) return; // disabled offline (a transaction)
        closeConfirm({ focus: true });
        move(c.row, c.to, c.from);
      },
    }, 'Move back');
    const act = h('div', { class: 'ip-cact' }, go, cancel);
    const box = h('div', { class: 'ip-cbox', role: 'group', 'aria-label': 'Confirm the move' },
      h('p', { class: 'ip-ctext' },
        `Moving back to ${stageText(to)} clears the client approval. A new version and approval will be needed.`),
      act);
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeConfirm({ focus: true }); }
    });
    confirm = {
      row, to, from, go, act, note: offlineNote(),
      el: h('tr', { class: 'ip-confirm', role: 'row' }, h('td', { role: 'cell', colspan: String(COLUMNS.length) }, box)),
    };
    fillConfirm();
    renderRows();
    cancel.focus();
  }

  // Move back is a transaction: disabled offline, with the note under it.
  function fillConfirm() {
    if (!confirm) return;
    const on = online.online();
    confirm.go.disabled = !on;
    if (on) confirm.note.remove();
    else if (!confirm.note.isConnected) confirm.act.after(confirm.note);
  }

  function closeConfirm({ focus }) {
    const c = confirm;
    if (!c) return;
    confirm = null;
    c.el.remove();
    if (focus && c.row.moveBtn.isConnected) c.row.moveBtn.focus();
  }

  // ------------------------------------------------------------ move
  async function move(row, to, from) {
    if (destroyed || row.busy) return;
    const blocked = team.blocked();
    if (blocked) {
      showToast(friendlyMessage(blocked.code, MOVE_ACTION)); // "Still loading. Try again in a moment." (nothing sent)
      return;
    }
    if (!online.online()) {
      showToast(friendlyMessage('offline'));
      return;
    }
    row.busy = true;
    fillMove(row);
    let failure = null;
    try {
      await data.moveStage(ctx(), row.id, to, { fromStage: from }); // D31: the stage this row showed
    } catch (err) {
      failure = err;
    }
    row.busy = false;
    if (!destroyed && rows.get(row.id) === row) {
      fillMove(row);
      // The button was disabled while moving, which drops keyboard focus: put it back.
      const a = document.activeElement;
      if ((!a || a === document.body) && row.moveBtn.isConnected) row.moveBtn.focus();
    }
    showToast(failure ? friendlyMessage(codeOf(failure), MOVE_ACTION) : `Moved to ${stageName(to)}.`);
  }

  // ------------------------------------------------------------ page
  const pageTitle = h('h1', { class: 'pg-title', tabindex: '-1' }, 'Internal');
  const teamErr = alertEl('', 'ov-err ov-team-err');
  const sendDocBtn = h('button', { type: 'button', class: 'btn bp', onclick: () => navigate('#/internal/send') }, 'Send a document');
  const newBtn = h('button', { type: 'button', class: 'btn bs', onclick: () => navigate('#/internal/items/new') }, 'New item');
  const note = offlineNote();
  const toolbar = h('div', { class: 'ip-toolbar' }, h('h2', { class: 'ov-h' }, 'Items'),
    h('div', { class: 'ip-tact' }, sendDocBtn, newBtn));
  const tbody = h('tbody', { role: 'rowgroup' });
  const table = h('table', { class: 'ip-table', role: 'table' },
    h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, COLUMNS.map((c) => h('th', { scope: 'col', role: 'columnheader' },
      c === 'Actions' ? h('span', { class: 'sr-only' }, c) : c)))),
    tbody);
  const emptyEl = emptyState({
    title: 'No items yet.', actionLabel: 'Send a document', onAction: () => navigate('#/internal/send'),
    secondaryLabel: 'New item', onSecondary: () => navigate('#/internal/items/new'),
  });
  const body = h('div', { class: 'ip-body' }, skeleton(4));
  const section = h('section', { class: 'ip-sec' }, toolbar, body);
  const page = h('div', { class: 'ip' }, pageTitle, subNav('items', navigate), section);
  main.replaceChildren(page);

  function showOffline() {
    if (online.online()) note.remove();
    else if (!note.isConnected) toolbar.after(note);
  }

  const online = watchOnline(deps, () => {
    if (destroyed) return;
    showOffline();
    if (!online.online() && openRow) closeMenu({ focus: true });
    for (const row of rows.values()) fillMove(row);
    fillConfirm();
  });
  showOffline();

  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (!destroyed && body.querySelector(':scope > .skeleton')) {
      body.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
    }
  }, SLOW_MS);

  function onItems(list) {
    if (destroyed) return;
    items = (Array.isArray(list) ? list : []).filter((x) => x && !x.archived && typeof x.id === 'string');
    renderRows();
  }

  function onItemsError(err) {
    if (destroyed) return;
    const el = alertEl(friendlyMessage(codeOf(err), 'load the items'));
    if (body.querySelector(':scope > .skeleton')) body.replaceChildren(el);
    else if (!body.querySelector(':scope > .ov-err')) body.appendChild(el);
  }

  function showTeamError() {
    const msg = team.errorText();
    teamErr.textContent = msg;
    if (msg && !teamErr.isConnected) section.before(teamErr);
    if (!msg) teamErr.remove();
  }

  unsubs.push(data.watchItems(db, onItems, onItemsError));
  unsubs.push(data.watchUsers(db, (list) => {
    if (destroyed) return;
    team.set(list);
    showTeamError();
  }, (err) => {
    if (destroyed) return;
    team.fail(err);
    showTeamError();
  }));

  function cleanup() {
    if (destroyed) return;
    closeMenu({ focus: false });
    closeConfirm({ focus: false });
    destroyed = true;
    online.stop();
    for (const u of unsubs) u();
    for (const row of rows.values()) row.unsub();
    rows.clear();
    if (slowTimer !== null) clearTimeout(slowTimer);
    slowTimer = null;
    page.remove();
  }

  cleanup.setProfile = (next) => {
    if (destroyed || !next) return;
    profile = next;
  };

  return cleanup;
}
