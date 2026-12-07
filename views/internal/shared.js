// Shared parts of the internal panel views: the sub-navigation, stage and state labels, the online watch that
// disables transaction actions offline (spec 11), labelled form fields with inline errors, and the list editor.
import { h, placeChildren, setUnsaved, trackUnsaved } from '../../ui/dom.js';
import { showToast } from '../../ui/toast.js';
import { friendlyMessage } from '../../core/errors.js';
import { codeOf } from '../reviewActions.js';
import { isOnline as connectionIsOnline } from '../../core/connection.js';
import { CLIENT_STAGES, INTERNAL_STAGES } from '../../domain/stages.js';

export const OFFLINE_NOTE = "You're offline. Approvals need a connection.";
export const SAVED = 'Saved.';
export const SAVED_OFFLINE = "Saved. It will sync when you're back online.";
export const SLOW_MS = 10000; // spec 12.4
const ONLINE_POLL_MS = 3000;

const REVIEW_LABEL = {
  none: 'Not sent',
  awaiting_verification: 'Waiting for verification',
  awaiting_approval: 'Waiting for approval',
  approved: 'Approved',
  changes_requested: 'Changes requested',
};
const DIFFICULTY_LABEL = { easy: 'Easy', moderate: 'Moderate', tough: 'Tough' };
export const DIFFICULTIES = Object.keys(DIFFICULTY_LABEL);
const DASH = '—';

/** '6 Proposed work plan', or a dash for an unknown stage. */
export function stageText(n) {
  const s = INTERNAL_STAGES.find((x) => x.n === n);
  return s ? `${s.n} ${s.label}` : DASH;
}

/** 'Proposed work plan', or a dash. */
export function stageName(n) {
  const s = INTERNAL_STAGES.find((x) => x.n === n);
  return s ? s.label : DASH;
}

export const clientStageText = (key) => (CLIENT_STAGES.find((s) => s.key === key) || { label: DASH }).label;
export const reviewText = (state) => (Object.hasOwn(REVIEW_LABEL, state) ? REVIEW_LABEL[state] : DASH);
export const difficultyText = (d) => (Object.hasOwn(DIFFICULTY_LABEL, d) ? DIFFICULTY_LABEL[d] : DASH);

const plainClick = (e) => !(e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);

/** An in-app link: a plain click navigates through the router; other clicks (new tab) keep the browser default. */
export function navLink(text, hash, navigate, attrs = {}) {
  return h('a', {
    ...attrs,
    href: hash,
    onclick: (e) => {
      if (!plainClick(e)) return;
      e.preventDefault();
      navigate(hash);
    },
  }, text);
}

/** The internal panel's sub-navigation; `active` is 'items' or 'inputs'. */
export function subNav(active, navigate) {
  const tabs = [['items', 'Items', '#/internal/items'], ['inputs', 'Input requests', '#/internal/inputs']];
  return h('nav', { class: 'ip-nav', 'aria-label': 'Internal panel' },
    tabs.map(([key, label, hash]) => navLink(label, hash, navigate, {
      class: 'ip-tab', 'aria-current': key === active ? 'page' : null,
    })));
}

/** The note shown next to a control that is disabled offline. */
export const offlineNote = () => h('p', { class: 'ip-offline', role: 'status' }, OFFLINE_NOTE);

/**
 * Watches whether transactions can run: deps.isOnline (tests) or the connection module, re-checked on the browser's
 * online/offline events and every 3 s (the connection state can change without a browser event, for example when
 * the server answers again). cb(online) runs on a change. Returns { online(), stop() }.
 */
export function watchOnline(deps, cb) {
  const check = deps.isOnline || connectionIsOnline;
  let online = !!check();
  const update = () => {
    const next = !!check();
    if (next === online) return;
    online = next;
    cb(online);
  };
  const win = typeof window !== 'undefined' ? window : null;
  if (win) {
    win.addEventListener('online', update);
    win.addEventListener('offline', update);
  }
  const timer = setInterval(update, ONLINE_POLL_MS);
  return {
    online: () => online,
    stop() {
      clearInterval(timer);
      if (win) {
        win.removeEventListener('online', update);
        win.removeEventListener('offline', update);
      }
    },
  };
}

let uid = 0;
export const nextId = (prefix) => `${prefix}-${++uid}`;

/**
 * A labelled control with its inline error (and an optional hint). The control gets an id, and aria-describedby
 * lists the error first. Returns { wrap, el, err, setError(msg) }.
 */
export function fieldRow(label, el, { hint, extra } = {}) {
  const id = nextId('ip-f');
  el.id = id;
  const err = h('p', { class: 'in-ferr', id: `${id}-err` });
  const hintEl = hint ? h('p', { class: 'mu ip-hint', id: `${id}-hint` }, hint) : null;
  el.setAttribute('aria-describedby', [err.id, hintEl && hintEl.id, extra && extra.id].filter(Boolean).join(' '));
  const wrap = h('div', { class: 'ip-field' }, h('label', { class: 'lbl', for: id }, label), el, extra || null, hintEl, err);
  return {
    wrap,
    el,
    err,
    setError(msg) {
      err.textContent = msg || '';
      if (msg) el.setAttribute('aria-invalid', 'true');
      else el.removeAttribute('aria-invalid');
    },
  };
}

export const textInput = (name, type = 'text') => h('input', { name, type, class: 'in-field', autocomplete: 'off' });
export const textArea = (name, rows = 3) => h('textarea', { name, class: 'in-field', rows: String(rows) });

/** A <select> with [value, label] options. */
export function selectEl(name, options) {
  return h('select', { name, class: 'in-field' }, options.map(([v, l]) => h('option', { value: v }, l)));
}

/** '5,000' */
export const formatCount = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * List editor: one text input per entry with Move up, Move down and Remove, plus an Add button.
 * name: 'steps' | 'changes'; noun: 'Step' | 'Change'. Returns { el, values(), set(list), setError(msg), focus() }.
 */
export function listEditor({ name, label, noun, addLabel, hint, initial = 0, onChange = () => {} }) {
  const labelId = nextId('le-l');
  const err = h('p', { class: 'in-ferr', id: nextId('le-e') });
  const listEl = h('ol', { class: 'le-list' });
  const addBtn = h('button', { type: 'button', class: 'btn bs le-add' }, addLabel);
  const hintEl = hint ? h('p', { class: 'mu ip-hint' }, hint) : null;
  const el = h('div', {
    class: 'le', 'data-list': name, role: 'group', 'aria-labelledby': labelId, 'aria-describedby': err.id,
  }, h('p', { class: 'lbl', id: labelId }, label), hintEl, listEl, err, addBtn);
  let rows = [];
  const lowerNoun = noun.toLowerCase();

  function changed() {
    err.textContent = '';
    onChange();
  }

  function layout() {
    placeChildren(listEl, rows.map((r) => r.el));
    rows.forEach((r, i) => {
      const n = i + 1;
      r.input.setAttribute('aria-label', `${noun} ${n}`);
      r.up.setAttribute('aria-label', `Move up, ${lowerNoun} ${n}`);
      r.down.setAttribute('aria-label', `Move down, ${lowerNoun} ${n}`);
      r.remove.setAttribute('aria-label', `Remove, ${lowerNoun} ${n}`);
      r.up.disabled = i === 0;
      r.down.disabled = i === rows.length - 1;
    });
  }

  function move(r, delta, which) {
    const i = rows.indexOf(r);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= rows.length) return;
    [rows[i], rows[j]] = [rows[j], rows[i]];
    layout();
    const target = which === 'up' ? r.up : r.down;
    (target.disabled ? r.input : target).focus(); // a button at the end of the list is disabled
    changed();
  }

  function removeRow(r) {
    const i = rows.indexOf(r);
    if (i < 0) return;
    rows.splice(i, 1);
    layout();
    const next = rows[i] || rows[i - 1];
    (next ? next.input : addBtn).focus();
    changed();
  }

  function makeRow(value) {
    const input = h('input', { type: 'text', class: 'in-field le-input', autocomplete: 'off', oninput: changed });
    input.value = value;
    const r = { input };
    r.up = h('button', { type: 'button', class: 'btn bg', onclick: () => move(r, -1, 'up') }, 'Move up');
    r.down = h('button', { type: 'button', class: 'btn bg', onclick: () => move(r, 1, 'down') }, 'Move down');
    r.remove = h('button', { type: 'button', class: 'btn bg', onclick: () => removeRow(r) }, 'Remove');
    r.el = h('li', { class: 'le-row' }, input, h('span', { class: 'le-act' }, r.up, r.down, r.remove));
    return r;
  }

  addBtn.addEventListener('click', () => {
    rows.push(makeRow(''));
    layout();
    rows[rows.length - 1].input.focus();
    changed();
  });

  function set(list) {
    rows = list.map((v) => makeRow(v));
    layout();
    err.textContent = '';
  }
  set(Array.from({ length: initial }, () => ''));

  return {
    el,
    values: () => rows.map((r) => r.input.value),
    set,
    setError(msg) { err.textContent = msg || ''; },
    focus() { (rows[0] ? rows[0].input : addBtn).focus(); },
  };
}

/** Shows each field's error (or clears it); returns the first field with one, or null. */
export function showErrors(rows, errors) {
  let first = null;
  for (const [key, row] of Object.entries(rows)) {
    const msg = errors[key] || null;
    row.setError(msg);
    if (msg && !first) first = row;
  }
  return first;
}

/**
 * D32 plain-edit form. env: { isDestroyed(), isOnline() }. fields: { key: { row (fieldRow), norm(v) -> string,
 * onEdit? } }. Save is disabled while nothing changed; it validates (inline errors, nothing sent), dispatches
 * write(changedKeysOnly) and at once shows "Saved." without awaiting it (the promise resolves only on the server's
 * ack, so it stays pending offline). A later rejection shows a friendly toast and the user's values are dirty again.
 * A field the user is editing (dirty) or whose save is pending keeps its value when a snapshot arrives; the others
 * follow the snapshot. Returns { form, sync(values) }.
 *
 * Firestore order on a rejected write: a local optimistic snapshot with the user's value arrives first (so server[k]
 * already equals it), then the write rejects, then the reverted snapshot arrives. So a rejected key is marked dirty
 * by what the field holds, not by comparing with server[k], and stays dirty ("rejected") until the user edits it or
 * saves again: the reverted snapshot only updates server[k].
 */
export function plainForm(env, { cls, fields, validate, write, extra = [] }) {
  const server = {};
  const pending = new Map();
  const dirty = new Set();
  const rejected = new Set(); // keys whose last save failed: dirty until edited or saved again
  const base = (k) => (pending.has(k) ? pending.get(k) : (server[k] ?? ''));
  const read = (k) => fields[k].row.el.value;
  const saveBtn = h('button', { type: 'submit', class: 'btn bp', disabled: true }, 'Save');
  const saved = h('p', { class: 'mu ie-saved', role: 'status' });
  const rows = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.row]));

  let form = null;
  const refresh = () => {
    saveBtn.disabled = dirty.size === 0;
    if (form) setUnsaved(form, dirty.size > 0); // Task 15: a changed, unsaved field is never reloaded over
  };
  const mark = (k) => {
    if (read(k) !== base(k)) dirty.add(k);
    else dirty.delete(k);
  };

  for (const k of Object.keys(fields)) {
    const onEdit = () => {
      rejected.delete(k);
      mark(k);
      fields[k].row.setError(null);
      saved.textContent = '';
      if (fields[k].onEdit) fields[k].onEdit();
      refresh();
    };
    fields[k].row.el.addEventListener('input', onEdit);
    fields[k].row.el.addEventListener('change', onEdit);
  }

  function sync(values) {
    for (const [k, f] of Object.entries(fields)) {
      server[k] = f.norm(values[k]);
      if (!dirty.has(k) && !pending.has(k)) {
        f.row.el.value = server[k];
        if (f.onEdit) f.onEdit();
      } else if (dirty.has(k) && !rejected.has(k)) mark(k); // the snapshot caught up with the user's value
    }
    refresh();
  }

  function save() {
    if (env.isDestroyed() || dirty.size === 0) return;
    const patch = {};
    for (const k of dirty) patch[k] = read(k);
    const errors = validate(patch);
    const first = showErrors(rows, errors);
    if (first) {
      first.el.focus();
      return;
    }
    for (const [k, v] of Object.entries(patch)) {
      pending.set(k, v);
      rejected.delete(k);
    }
    dirty.clear();
    refresh();
    saved.textContent = env.isOnline() ? SAVED : SAVED_OFFLINE;
    let p;
    try {
      p = Promise.resolve(write(patch));
    } catch (e) {
      p = Promise.reject(e);
    }
    const settle = () => {
      for (const [k, v] of Object.entries(patch)) if (pending.get(k) === v) pending.delete(k);
    };
    p.then(settle, (e) => {
      // Keys a later save of the same field took over are left to that save.
      const mine = Object.keys(patch).filter((k) => pending.get(k) === patch[k]);
      settle();
      showToast(friendlyMessage(codeOf(e), 'save the changes'));
      if (env.isDestroyed()) return;
      for (const k of mine) {
        if (read(k) === patch[k]) { // still the value that was sent: unsaved, whatever server[k] says now
          dirty.add(k);
          rejected.add(k);
        } else mark(k); // edited again since: compare as usual
      }
      // When a later save took over every key and is still pending, its "Saved." stays.
      if (mine.length) saved.textContent = '';
      showErrors(Object.fromEntries(mine.map((k) => [k, rows[k]])), (e && e.fields) || {});
      refresh();
    });
  }

  form = h('form', {
    class: `ie-form ${cls}`,
    novalidate: true,
    onsubmit: (e) => {
      e.preventDefault();
      save();
    },
  }, Object.values(fields).map((f) => f.row.wrap), ...extra, h('div', { class: 'in-fact' }, saveBtn, saved));
  return { form, sync };
}
