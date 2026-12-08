// Inputs checklist: one row per input request, ticked when submitted or accepted, with Remind and Submit
// where the caller allows them. Presentational only: plain data in, callbacks out.
import { h, placeChildren } from './dom.js';
import { prefersReducedMotion } from './motion.js';
import { showToast } from './toast.js';
import { formatDue } from '../domain/format.js';
import { AppError } from '../core/errors.js';
import { inputMessage } from '../views/labels.js';

const STATUS_LABEL = { submitted: 'Submitted', accepted: 'Accepted' };
const TICK_MS = 300; // spec 9.2 checklist tick


function safeDue(ymd) {
  if (!ymd) return null;
  try {
    return formatDue(ymd);
  } catch {
    return null;
  }
}

export function createChecklist(container, {
  canRemind = () => false,
  canSubmit = () => false,
  onRemind,
  onSubmit,
  users = [],
} = {}) {
  const listEl = h('div', { class: 'ckl' });
  const emptyEl = h('p', { class: 'mu ckl-empty' }, 'No inputs requested yet.');
  container.appendChild(listEl);

  const prevStatus = new Map(); // id -> status at the previous update
  const reminding = new Set(); // ids with a reminder in flight
  const reminded = new Set(); // ids reminded in this session
  const rows = new Map(); // id -> row record (see createRow), in display order
  let first = true;
  let destroyed = false;

  function ownerName(email) {
    const e = String(email || '').toLowerCase();
    const u = users.find((x) => String(x.email || '').toLowerCase() === e);
    const name = u && typeof u.name === 'string' ? u.name.trim().split(/\s+/)[0] : '';
    return name || String(email || '');
  }

  async function remind(id) {
    const row = rows.get(id);
    if (destroyed || !row || reminding.has(id) || reminded.has(id)) return;
    const { input } = row;
    reminding.add(input.id);
    refreshRemind(input.id);
    const who = ownerName(input.ownerEmail);
    try {
      await onRemind(input);
    } catch (err) {
      reminding.delete(input.id);
      if (destroyed) return;
      refreshRemind(input.id);
      showToast(inputMessage(err instanceof AppError ? err.code : 'unknown', 'send the reminder')); // D33
      return;
    }
    reminding.delete(input.id);
    reminded.add(input.id);
    if (destroyed) return;
    refreshRemind(input.id);
    showToast(`Reminder sent to ${who}.`);
  }

  function metaFor(input) {
    const owner = ownerName(input.ownerEmail);
    if (input.status === 'open') {
      const due = safeDue(input.dueDate);
      return due ? `${due}, with ${owner}` : `With ${owner}`;
    }
    const label = STATUS_LABEL[input.status] || 'Received';
    return input.status === 'submitted' ? `${label} by ${owner}` : `${label}, from ${owner}`;
  }

  function createRow(id) {
    const box = h('span', { class: 'ck', 'aria-hidden': 'true' }, h('i', { class: 'ti ti-check' }));
    // The tick runs once; drop the class when it ends so it never replays.
    box.addEventListener('animationend', (e) => { if (e.target === box) box.classList.remove('tick'); });
    const title = h('p', { class: 'ckl-title' });
    const meta = h('p', { class: 'ckl-meta' });
    const act = h('div', { class: 'ckl-act' });
    const el = h('div', { class: 'ckl-row', 'data-id': id }, box, h('div', { class: 'ckl-main' }, title, meta), act);
    return { el, box, title, meta, act, input: null, remindBtn: null, submitBtn: null, tickAt: 0 };
  }

  // Updates a row in place. A tick that is still running is left alone.
  function fillRow(row, input, animateTick) {
    row.input = input;
    const open = input.status === 'open';
    row.title.textContent = String(input.title || '');
    row.meta.textContent = metaFor(input);
    row.meta.className = open ? 'ckl-meta due' : 'ckl-meta done';
    const ticking = row.box.classList.contains('tick') && Date.now() - row.tickAt < TICK_MS;
    if (animateTick) row.tickAt = Date.now();
    row.box.className = `ck${open ? '' : ' on'}${!open && (animateTick || ticking) ? ' tick' : ''}`;

    const wantRemind = open && canRemind(input);
    const wantSubmit = open && canSubmit(input);
    if (wantRemind && !row.remindBtn) {
      row.remindBtn = h('button', { type: 'button', class: 'btn bg', onclick: () => remind(input.id) });
    }
    if (!wantRemind) row.remindBtn = null;
    if (row.remindBtn) setRemindState(row.remindBtn, input.id);
    if (wantSubmit && !row.submitBtn) {
      row.submitBtn = h('button', {
        type: 'button', class: 'btn bs', onclick: () => { if (onSubmit) onSubmit(row.input); },
      }, 'Submit');
    }
    if (!wantSubmit) row.submitBtn = null;
    placeChildren(row.act, [row.remindBtn, row.submitBtn].filter(Boolean));
  }

  function setRemindState(btn, id) {
    const done = reminded.has(id);
    btn.textContent = done ? 'Reminded' : 'Remind';
    btn.disabled = done || reminding.has(id);
  }

  // Updated in place so keyboard focus stays where it was.
  function refreshRemind(id) {
    const row = rows.get(id);
    if (row && row.remindBtn) setRemindState(row.remindBtn, id);
  }

  // Rows are keyed by input id and reused, so a running tick is not cut short by the next snapshot.
  function update(inputs) {
    if (destroyed) return;
    const reduced = prefersReducedMotion();
    const active = document.activeElement;
    const list = (inputs || []).filter((x) => x && !x.archived);
    const nextStatus = new Map();
    const nextRows = new Map();
    for (const input of list) {
      if (nextRows.has(input.id)) continue; // a duplicate id would need two nodes with one key
      const was = prevStatus.get(input.id);
      const animate = !first && !reduced && was === 'open' && input.status !== 'open'
        && Object.hasOwn(STATUS_LABEL, input.status);
      const row = rows.get(input.id) || createRow(input.id);
      fillRow(row, input, animate);
      nextRows.set(input.id, row);
      nextStatus.set(input.id, input.status);
    }
    rows.clear();
    for (const [k, v] of nextRows) rows.set(k, v);
    prevStatus.clear();
    for (const [k, v] of nextStatus) prevStatus.set(k, v);
    first = false;
    placeChildren(listEl, rows.size ? [...rows.values()].map((r) => r.el) : [emptyEl]);
    // A focused node that had to move loses focus in browsers; put it back.
    if (active && active !== document.activeElement && active.isConnected && listEl.contains(active)) active.focus();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    rows.clear();
    listEl.remove();
  }

  return { update, destroy };
}
