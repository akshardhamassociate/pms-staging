// Internal panel: the input request manager. Create a request (title, description, owner chosen from the active
// client users, due date), accept submitted ones, and edit open ones in a form under the row (D24, a plain edit
// saved optimistically). Create and Accept need a connection; Edit works offline (spec 11). Returns cleanup();
// cleanup.setProfile(profile) applies a live profile change in place.
import { h, placeChildren, setUnsaved, trackUnsaved } from '../../ui/dom.js';
import { skeleton } from '../../ui/skeleton.js';
import { showToast } from '../../ui/toast.js';
import { normalizeDriveUrl, validateInputRequest } from '../../domain/validate.js';
import { friendlyMessage } from '../../core/errors.js';
import { codeOf, createTeamGuard, reviewCtx } from '../reviewActions.js';
import { INPUT_OWNER_ROLES, firstNameOf, inputMessage, inputStatus, orderInputs } from '../labels.js';
import {
  SAVED, SAVED_OFFLINE, SLOW_MS, fieldRow, offlineNote, selectEl, showErrors, subNav, textArea, textInput,
  watchOnline,
} from './shared.js';
import { createDocSlot } from '../../ui/docPreview.js';

// The owner list offers exactly the roles that can own and submit an input (views/labels.js INPUT_OWNER_ROLES, which
// a test checks against firestore.rules inputOwnerOk).
const ROLE_LABEL = { approver: 'Approver', bridge: 'Bridge', coordinator: 'Coordinator' };
const DESCRIPTION_MSG = 'Keep the description under 2,000 characters';
const INACTIVE_MSG = 'The current owner is no longer active. Choose a new owner to save changes.';
const KEYS = ['title', 'description', 'dueDate', 'ownerEmail'];

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
const str = (v) => (typeof v === 'string' ? v : '');
const alertEl = (text, cls = 'ov-err') => h('p', { class: cls, role: 'alert' }, text);

/** [email, 'Pranjal (Coordinator)'] for every active client user, by label. */
function ownerOptions(users) {
  return (users || [])
    .filter((u) => u && u.active === true && INPUT_OWNER_ROLES.includes(u.role) && lower(u.email))
    .map((u) => [lower(u.email), `${firstNameOf([u], u.email)} (${ROLE_LABEL[u.role]})`])
    .sort((a, b) => a[1].localeCompare(b[1]));
}

/** Keeps `select`'s options in step with the team; the chosen value stays when it is still offered. */
function fillOwners(select, users, value) {
  const opts = [['', 'Choose a person'], ...ownerOptions(users)];
  const key = JSON.stringify(opts);
  if (select.dataset.key !== key) {
    select.dataset.key = key;
    select.replaceChildren(...opts.map(([v, l]) => h('option', { value: v }, l)));
  }
  select.value = opts.some(([v]) => v === value) ? value : '';
}

/** Field errors for the keys present in `fields` (validateInputRequest plus the description length). */
function requestErrors(fields) {
  const v = validateInputRequest({ title: fields.title, ownerEmail: fields.ownerEmail, dueDate: fields.dueDate });
  const errors = Object.fromEntries(Object.entries(v).filter(([k]) => k in fields));
  if ('description' in fields && str(fields.description).trim().length > 2000) errors.description = DESCRIPTION_MSG;
  return errors;
}

/** The four request fields as labelled rows: { title, description, ownerEmail, dueDate }. */
function requestFields() {
  return {
    title: fieldRow('Title', textInput('title')),
    description: fieldRow('Description (optional)', textArea('description', 2)),
    ownerEmail: fieldRow('Who should send it', selectEl('ownerEmail', [['', 'Choose a person']])),
    dueDate: fieldRow('Due date', textInput('dueDate', 'date')),
  };
}

export function renderInternalInputs(main, deps) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  const now = deps.now || (() => new Date());
  let profile = deps.profile || {};
  const team = createTeamGuard(deps.users);
  const ctx = () => reviewCtx(db, profile, team.users);

  let destroyed = false;
  const unsubs = [];
  let slowTimer = null;

  const online = watchOnline(deps, () => {
    if (destroyed) return;
    refreshCreate();
    refreshListNote();
    for (const row of rows.values()) fillActions(row);
  });

  // ============================================================ create
  const cf = requestFields();
  const createErr = alertEl('', 'ov-err in-err');
  const createBtn = h('button', { type: 'submit', class: 'btn bp' }, 'Create request');
  const createActions = h('div', { class: 'in-fact' }, createBtn);
  const createNote = offlineNote();
  let creating = false;
  for (const row of Object.values(cf)) {
    const clear = () => { row.setError(null); createErr.textContent = ''; };
    row.el.addEventListener('input', clear);
    row.el.addEventListener('change', clear);
  }

  function refreshCreate() {
    createBtn.disabled = creating || !online.online();
    if (online.online()) createNote.remove();
    else if (!createNote.isConnected) createActions.after(createNote);
  }

  async function create() {
    if (creating || destroyed) return;
    const fields = {
      title: cf.title.el.value, description: cf.description.el.value, ownerEmail: cf.ownerEmail.el.value, dueDate: cf.dueDate.el.value,
    };
    createErr.textContent = '';
    const first = showErrors(cf, requestErrors(fields));
    if (first) {
      first.el.focus();
      return;
    }
    const blocked = team.blocked();
    if (blocked || !online.online()) {
      createErr.textContent = blocked ? friendlyMessage(blocked.code, 'create the request') : friendlyMessage('offline');
      return;
    }
    creating = true;
    refreshCreate();
    try {
      await data.createInput(ctx(), fields);
    } catch (e) {
      creating = false;
      const msg = inputMessage(codeOf(e), 'create the request');
      if (destroyed) {
        showToast(msg);
        return;
      }
      refreshCreate();
      showErrors(cf, (e && e.fields) || {});
      createErr.textContent = msg;
      createBtn.focus();
      return;
    }
    creating = false;
    showToast('Request created.');
    if (destroyed) return;
    for (const row of Object.values(cf)) row.el.value = '';
    syncCreateUnsaved();
    refreshCreate();
  }

  const createForm = h('form', {
    class: 'ie-form ii-create',
    novalidate: true,
    onsubmit: (e) => {
      e.preventDefault();
      create();
    },
  }, cf.title.wrap, cf.description.wrap, cf.ownerEmail.wrap, cf.dueDate.wrap, createErr, createActions);
  // Task 15: typed text is unsaved work until the request is created.
  const syncCreateUnsaved = trackUnsaved(createForm);

  // ============================================================ list
  // id -> { id, el, title, desc, status, statusLine, doc, act, formSlot, acceptBtn, editBtn, input, main }
  const rows = new Map();
  const accepting = new Set();
  const forms = new Map(); // id -> open edit form record
  let inputs = null;

  const canEdit = (input) => input.status === 'open';
  const canAccept = (input) => input.status === 'submitted';

  function createRow(id) {
    const title = h('p', { class: 'in-title', tabindex: '-1' });
    const desc = h('p', { class: 'mu in-desc' });
    const status = h('span', { class: 'in-status' });
    const doc = createDocSlot({ cls: 'in-doc' });
    const statusLine = h('p', { class: 'in-statusline' }, status);
    const act = h('div', { class: 'in-act' });
    const mainEl = h('div', { class: 'in-main' }, title, statusLine);
    const formSlot = h('div', { class: 'in-formslot' });
    const row = { id, title, desc, status, statusLine, doc, act, main: mainEl, formSlot, input: null };
    row.acceptBtn = h('button', { type: 'button', class: 'btn bs', onclick: () => accept(row.id) }, 'Accept');
    row.editBtn = h('button', {
      type: 'button', class: 'btn bg', 'aria-expanded': 'false', onclick: () => toggleEdit(row.id),
    }, 'Edit');
    row.el = h('div', { class: 'in-row', 'data-id': id }, h('div', { class: 'in-line' }, mainEl, act), formSlot);
    return row;
  }

  function fillActions(row) {
    row.acceptBtn.disabled = accepting.has(row.id) || !online.online();
    row.editBtn.setAttribute('aria-expanded', forms.has(row.id) ? 'true' : 'false');
    const input = row.input;
    placeChildren(row.act, [canAccept(input) ? row.acceptBtn : null, canEdit(input) ? row.editBtn : null].filter(Boolean));
  }

  function fillRow(row, input) {
    row.input = input;
    row.title.textContent = String(input.title || '');
    const description = str(input.description).trim();
    row.desc.textContent = description;
    placeChildren(row.main, [row.title, description ? row.desc : null, row.statusLine].filter(Boolean));
    const st = inputStatus(input, { now: now(), ownerName: (email) => firstNameOf(team.users, email) });
    row.status.textContent = st.text;
    const done = input.status === 'submitted' || input.status === 'accepted';
    row.status.className = `in-status${st.overdue ? ' in-overdue' : ''}${done ? ' in-done' : ''}`;
    const url = input.status !== 'open' ? normalizeDriveUrl(input.driveUrl) : null;
    const docEl = row.doc.set(url);
    placeChildren(row.statusLine, docEl ? [row.status, docEl] : [row.status]);
    fillActions(row);
  }

  function renderRows() {
    if (destroyed || !inputs) return;
    const active = document.activeElement;
    const next = new Map();
    for (const input of orderInputs(inputs)) {
      if (next.has(input.id)) continue; // one node per id
      const row = rows.get(input.id) || createRow(input.id);
      fillRow(row, input);
      next.set(input.id, row);
    }
    for (const [k, r] of rows) if (next.get(k) !== r) r.doc.destroy();
    rows.clear();
    for (const [k, v] of next) rows.set(k, v);
    placeChildren(listEl, [...next.values()].map((r) => r.el));
    if (active && active !== document.activeElement && active.isConnected && listEl.contains(active)) active.focus();
    // An edit form whose input is gone or no longer open closes. An open one takes the snapshot as its base; the
    // fields the user has not edited also show it (as plainForm does), the edited ones keep what was typed.
    for (const rec of [...forms.values()]) {
      const row = rows.get(rec.id);
      if (!row || !canEdit(row.input)) {
        closeEdit(rec, { focus: false });
        continue;
      }
      rec.base = baseOf(row.input);
      for (const k of KEYS) if (!rec.edited.has(k)) showValue(rec, k, rec.base[k]);
      refreshEdit(rec);
    }
  }

  // ------------------------------------------------------------ accept
  async function accept(id) {
    const row = rows.get(id);
    if (destroyed || !row || accepting.has(id) || !canAccept(row.input)) return;
    const blocked = team.blocked();
    if (blocked || !online.online()) {
      showToast(blocked ? friendlyMessage(blocked.code, 'accept the input') : friendlyMessage('offline'));
      return;
    }
    accepting.add(id);
    fillActions(row);
    let failure = null;
    try {
      await data.acceptInput(ctx(), id);
    } catch (e) {
      failure = e;
    }
    accepting.delete(id);
    const current = rows.get(id);
    if (!destroyed && current) {
      fillActions(current);
      // The button was disabled while accepting, which drops keyboard focus: put it back on the row.
      const a = document.activeElement;
      if (!a || a === document.body) (current.acceptBtn.isConnected ? current.acceptBtn : current.title).focus();
    }
    showToast(failure ? inputMessage(codeOf(failure), 'accept the input') : 'Accepted.');
  }

  // ------------------------------------------------------------ edit (D24)
  const baseOf = (input) => ({
    title: str(input.title), description: str(input.description), dueDate: str(input.dueDate), ownerEmail: lower(input.ownerEmail),
  });

  // rec: { id, el, rows (fields), base (the stored values), edited (keys the user has edited), err, saveBtn, ownerMsg }
  // Only edited keys whose value differs from the base are sent, so a change someone else made to a field this user
  // did not touch is never written back.
  const saveSeq = new Map(); // request id -> number of the latest save dispatched for it

  function showValue(rec, k, v) {
    if (k === 'ownerEmail') fillOwners(rec.rows.ownerEmail.el, team.users, v);
    else rec.rows[k].el.value = v;
  }

  function ownerInactive(rec) {
    return !ownerOptions(team.users).some(([v]) => v === rec.base.ownerEmail);
  }

  function changedKeys(rec) {
    return KEYS.filter((k) => {
      if (!rec.edited.has(k)) return false;
      const v = rec.rows[k].el.value;
      if (k === 'ownerEmail' && v === '') return false; // no owner chosen is not a change
      return v !== rec.base[k];
    });
  }

  function refreshEdit(rec) {
    const inactive = !team.blocked() && ownerInactive(rec);
    if (inactive && !rec.ownerMsg.isConnected) rec.rows.ownerEmail.wrap.after(rec.ownerMsg);
    if (!inactive) rec.ownerMsg.remove();
    const needsOwner = inactive && rec.rows.ownerEmail.el.value === '';
    const changed = changedKeys(rec).length > 0;
    rec.saveBtn.disabled = !changed || needsOwner;
    if (rec.el) setUnsaved(rec.el, changed); // Task 15: a changed, unsaved field is never reloaded over
  }

  function toggleEdit(id) {
    const open = forms.get(id);
    if (open) closeEdit(open, { focus: true });
    else openEdit(id);
  }

  // rejected: { patch, base } when the form reopens after a rejected save. The row then still shows the local
  // optimistic snapshot (the user's own values), so for the patch keys the base is the value from before the save
  // (or nothing would count as changed); those keys show the sent value and count as edited. The reverted snapshot
  // that follows updates the base (renderRows).
  function openEdit(id, rejected = null) {
    const row = rows.get(id);
    if (destroyed || !row || !canEdit(row.input) || forms.has(id)) return;
    const base = baseOf(row.input);
    const fields = requestFields();
    const err = alertEl('', 'ov-err in-err');
    const saveBtn = h('button', { type: 'submit', class: 'btn bp', disabled: true }, 'Save');
    const cancelBtn = h('button', { type: 'button', class: 'btn bs' }, 'Cancel');
    const ownerMsg = h('p', { class: 'ov-err ii-owner-msg' }, INACTIVE_MSG);
    const rec = { id, rows: fields, base, edited: new Set(), err, saveBtn, ownerMsg, el: null };
    for (const k of KEYS) showValue(rec, k, base[k]);
    if (rejected) mergeRejected(rec, rejected);
    for (const k of KEYS) {
      const onEdit = () => {
        rec.edited.add(k);
        fields[k].setError(null);
        err.textContent = '';
        refreshEdit(rec);
      };
      fields[k].el.addEventListener('input', onEdit);
      fields[k].el.addEventListener('change', onEdit);
    }
    cancelBtn.addEventListener('click', () => closeEdit(rec, { focus: true }));
    rec.el = h('form', {
      class: 'in-form ii-edit',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        saveEdit(rec);
      },
    }, fields.title.wrap, fields.description.wrap, fields.ownerEmail.wrap, fields.dueDate.wrap, err,
    h('div', { class: 'in-fact' }, saveBtn, cancelBtn));
    forms.set(id, rec);
    row.formSlot.replaceChildren(rec.el);
    refreshEdit(rec);
    fillActions(row);
    if (!rejected) fields.title.el.focus(); // reopened after a failed save: the toast says so, focus stays put
  }

  // A rejected save's values come back as edits: each patch key the form has not been edited in since shows the
  // sent value and is compared with the value from before the save.
  function mergeRejected(rec, { patch, base }) {
    for (const [k, v] of Object.entries(patch)) {
      if (rec.edited.has(k)) continue; // edited again since: the newer typing wins
      rec.edited.add(k);
      rec.base[k] = base[k];
      showValue(rec, k, v);
    }
  }

  function closeEdit(rec, { focus }) {
    if (forms.get(rec.id) !== rec) return;
    const hadFocus = rec.el.contains(document.activeElement);
    forms.delete(rec.id);
    rec.el.remove();
    const row = rows.get(rec.id);
    if (row) fillActions(row);
    if (!focus && !hadFocus) return;
    const target = row && row.editBtn.isConnected ? row.editBtn : row && row.el.isConnected ? row.title : pageTitle;
    target.focus();
  }

  function saveEdit(rec) {
    if (destroyed || forms.get(rec.id) !== rec || rec.saveBtn.disabled) return;
    const keys = changedKeys(rec);
    const patch = Object.fromEntries(keys.map((k) => [k, rec.rows[k].el.value]));
    rec.err.textContent = '';
    const first = showErrors(rec.rows, requestErrors(patch));
    if (first) {
      first.el.focus();
      return;
    }
    const blocked = team.blocked();
    if (blocked) {
      rec.err.textContent = friendlyMessage(blocked.code, 'save the changes'); // the owner check needs the team list
      return;
    }
    const seq = (saveSeq.get(rec.id) || 0) + 1;
    saveSeq.set(rec.id, seq);
    const before = { ...rec.base };
    // D32: dispatch and confirm at once; the promise resolves only on the server's ack (pending while offline).
    let p;
    try {
      p = Promise.resolve(data.updateInputFields(ctx(), rec.id, patch));
    } catch (e) {
      p = Promise.reject(e);
    }
    closeEdit(rec, { focus: true });
    showToast(online.online() ? SAVED : SAVED_OFFLINE);
    p.catch((e) => {
      showToast(inputMessage(codeOf(e), 'save the changes'));
      // A later save of this request was dispatched since: its values are newer, so nothing comes back.
      if (destroyed || saveSeq.get(rec.id) !== seq) return;
      // The user's values come back, unsaved (if the request is still open): into the form if it is open again,
      // otherwise in a reopened form.
      const rejected = { patch, base: before };
      const open = forms.get(rec.id);
      if (open) {
        mergeRejected(open, rejected);
        refreshEdit(open);
      } else openEdit(rec.id, rejected);
      const again = forms.get(rec.id);
      if (again) showErrors(again.rows, (e && e.fields) || {});
    });
  }

  // ============================================================ page
  const pageTitle = h('h1', { class: 'pg-title', tabindex: '-1' }, 'Internal');
  const teamErr = alertEl('', 'ov-err ov-team-err');
  const listEl = h('div', { class: 'in-list' });
  const emptyEl = h('p', { class: 'mu ov-empty' }, 'No input requests yet.');
  const listBody = h('div', { class: 'ip-body' }, skeleton(4));
  const listHead = h('h2', { class: 'ov-h' }, 'Input requests');
  const listNote = offlineNote();
  const createSection = h('section', { class: 'it-card ii-create-sec' }, h('h2', { class: 'ov-h' }, 'New input request'), createForm);
  const listSection = h('section', { class: 'ii-list-sec' }, listHead, listBody);
  const page = h('div', { class: 'ip' }, pageTitle, subNav('inputs', navigate), createSection, listSection);
  main.replaceChildren(page);

  function refreshListNote() {
    if (online.online()) listNote.remove();
    else if (!listNote.isConnected) listHead.after(listNote);
  }
  refreshCreate();
  refreshListNote();

  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (!destroyed && listBody.querySelector(':scope > .skeleton')) {
      listBody.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
    }
  }, SLOW_MS);

  function onInputs(list) {
    if (destroyed) return;
    inputs = (Array.isArray(list) ? list : []).filter((x) => x && !x.archived && typeof x.id === 'string');
    renderRows();
    const err = listBody.querySelector(':scope > .ov-err');
    placeChildren(listBody, [inputs.length ? listEl : emptyEl, err].filter(Boolean));
  }

  function onInputsError(err) {
    if (destroyed) return;
    const el = alertEl(inputMessage(codeOf(err), 'load the input requests'));
    if (listBody.querySelector(':scope > .skeleton')) listBody.replaceChildren(el);
    else if (!listBody.querySelector(':scope > .ov-err')) listBody.appendChild(el);
  }

  function showTeamError() {
    const msg = team.errorText();
    teamErr.textContent = msg;
    if (msg && !teamErr.isConnected) createSection.before(teamErr);
    if (!msg) teamErr.remove();
  }

  function onUsers(list) {
    if (destroyed) return;
    team.set(list);
    showTeamError();
    fillOwners(cf.ownerEmail.el, team.users, cf.ownerEmail.el.value);
    for (const rec of forms.values()) {
      fillOwners(rec.rows.ownerEmail.el, team.users, rec.rows.ownerEmail.el.value || rec.base.ownerEmail);
      refreshEdit(rec);
    }
    renderRows(); // owner names
  }

  fillOwners(cf.ownerEmail.el, team.users, '');
  unsubs.push(data.watchInputs(db, onInputs, onInputsError));
  unsubs.push(data.watchUsers(db, onUsers, (err) => {
    if (destroyed) return;
    team.fail(err);
    showTeamError();
  }));

  function cleanup() {
    if (destroyed) return;
    destroyed = true;
    online.stop();
    for (const u of unsubs) u();
    if (slowTimer !== null) clearTimeout(slowTimer);
    slowTimer = null;
    forms.clear();
    for (const r of rows.values()) r.doc.destroy();
    rows.clear();
    page.remove();
  }

  cleanup.setProfile = (next) => {
    if (destroyed || !next) return;
    profile = next;
  };

  return cleanup;
}
