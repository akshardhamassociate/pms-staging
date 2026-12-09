// Internal panel: "Send a document" (1.2). One short form (Title, File, Send to, Note, Needs approval) that calls
// data.sendDocument, which creates the item, takes it to stage 6 and shares the file (or sends it for review).
// Success: toast "Sent to {first name}." and the new item's editor. If a step after the item was created fails, the
// form stays as it is and says so with a link to the item. Send needs a connection (a transaction). Returns
// cleanup(); cleanup.setProfile(profile) applies a live profile change in place.
import { h, setUnsaved, trackUnsaved } from '../../ui/dom.js';
import { createDriveUpload, attachLivePreview } from '../../ui/driveUpload.js';
import { showToast } from '../../ui/toast.js';
import { validateAssignee, validateItem, validateShare } from '../../domain/validate.js';
import { friendlyMessage } from '../../core/errors.js';
import { codeOf, createTeamGuard, reviewCtx } from '../reviewActions.js';
import { firstNameOf, roleLabel } from '../labels.js';
import {
  fieldRow, formatCount, navLink, nextId, offlineNote, selectEl, showErrors, subNav, textArea, textInput, watchOnline,
} from './shared.js';

const PARTIAL = 'Saved, but not sent yet. ';
const NOTE_MAX = 500;
const ACTION = 'send the document';
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
const alertEl = (text, cls = 'ov-err') => h('p', { class: cls, role: 'alert' }, text);

/** [email, 'Name · Role'] for every active user except `me`, sorted by name. */
function recipients(users, me) {
  return (users || [])
    .filter((u) => u && u.active === true && lower(u.email) && lower(u.email) !== lower(me))
    .map((u) => [lower(u.email), `${String(u.name || u.email)} · ${roleLabel(u.role)}`])
    .sort((a, b) => a[1].localeCompare(b[1]));
}

export function renderSendDocument(main, deps) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  let profile = deps.profile || {};
  const team = createTeamGuard(deps.users);
  const ctx = () => reviewCtx(db, profile, team.users);
  const me = () => deps.userEmail || profile.email;

  let destroyed = false;
  let busy = false;
  let sentPartially = false; // the item exists: Send stays off until something is edited (no duplicate)
  const unsubs = [];

  let upload = null; // the Upload document button (null without a usable drive)
  const online = watchOnline(deps, (on) => {
    if (destroyed) return;
    if (upload) upload.setOnline(on);
    refresh();
  });

  const title = fieldRow('Title', textInput('title'));
  const docUrlInput = h('input', {
    name: 'docUrl', type: 'url', class: 'in-field', autocomplete: 'off', inputmode: 'url', placeholder: 'https://docs.google.com/...',
  });
  upload = createDriveUpload({
    drive: deps.drive, email: deps.userEmail || '', input: docUrlInput, online: () => online.online(),
    onFilled: () => live.refresh(),
  });
  const previewHost = h('div', { class: 'du-preview' });
  const file = fieldRow('File', docUrlInput, { extra: h('div', null, upload, previewHost) });
  if (upload) {
    docUrlInput.setAttribute('aria-describedby', `${docUrlInput.getAttribute('aria-describedby')} ${upload.captionId} ${upload.statusId}`);
  }
  const live = attachLivePreview(docUrlInput, previewHost);
  const assignee = fieldRow('Send to', selectEl('assignee', [['', 'Choose a person']]));
  const note = fieldRow('Note (optional)', textArea('note', 3));
  const approvalBox = h('input', { type: 'checkbox', name: 'needsApproval', id: nextId('sd-appr') });
  const approvalRow = h('div', { class: 'sd-check' },
    approvalBox, h('label', { class: 'lbl', for: approvalBox.id }, 'Needs approval (Himanshu → Arun)'));
  const rows = { title, docUrl: file, assignee, note };
  const controls = [title.el, docUrlInput, assignee.el, note.el, approvalBox];

  const noteCount = h('p', { class: 'mu', id: nextId('sd-count') }, `0 / ${formatCount(NOTE_MAX)}`);
  note.el.setAttribute('aria-describedby', `${note.el.getAttribute('aria-describedby')} ${noteCount.id}`);
  note.el.addEventListener('input', () => { noteCount.textContent = `${formatCount(note.el.value.length)} / ${formatCount(NOTE_MAX)}`; });
  const err = alertEl('', 'ov-err in-err');
  const partial = h('p', { class: 'ov-err sd-partial', role: 'alert' });
  const sendBtn = h('button', { type: 'submit', class: 'btn bp' }, 'Send');
  const offNote = offlineNote();
  const actions = h('div', { class: 'in-fact' }, sendBtn);
  const edited = () => { if (sentPartially) { sentPartially = false; refresh(); } };

  for (const row of Object.values(rows)) {
    const clear = () => { row.setError(null); err.textContent = ''; };
    row.el.addEventListener('input', clear);
    row.el.addEventListener('change', clear);
  }

  function refresh() {
    if (destroyed) return;
    sendBtn.disabled = busy || sentPartially || !online.online();
    if (online.online()) {
      offNote.remove();
      if (err.textContent === friendlyMessage('offline')) err.textContent = '';
    } else if (!offNote.isConnected) actions.after(offNote);
  }

  function lock(on) {
    busy = on;
    for (const c of controls) c.disabled = on;
    if (upload) upload.setLocked(on);
    refresh();
  }

  function fillRecipients() {
    const keep = assignee.el.value;
    const opts = [['', 'Choose a person'], ...recipients(team.users, me())];
    assignee.el.replaceChildren(...opts.map(([v, l]) => h('option', { value: v }, l)));
    assignee.el.value = opts.some(([v]) => v === keep) ? keep : '';
  }

  const validate = (v) => {
    const errors = {};
    const t = validateItem({ title: v.title, type: 'other' }).title;
    if (t) errors.title = t;
    const share = validateShare({ note: v.note, docUrl: v.docUrl });
    if (share.docUrl) errors.docUrl = share.docUrl;
    if (share.note) errors.note = share.note;
    const a = validateAssignee(v.assigneeEmail)
      || (recipients(team.users, me()).some(([e]) => e === v.assigneeEmail) ? null : 'Choose who to send this to');
    if (a) errors.assignee = a;
    return errors;
  };

  async function send() {
    if (busy || sentPartially || destroyed) return;
    const values = {
      title: title.el.value.trim(),
      docUrl: docUrlInput.value.trim(),
      assigneeEmail: lower(assignee.el.value),
      note: note.el.value.trim(),
      needsApproval: approvalBox.checked,
    };
    err.textContent = '';
    partial.remove();
    const first = showErrors(rows, validate(values));
    if (first) {
      first.el.focus();
      return;
    }
    const blocked = team.blocked();
    if (blocked) {
      err.textContent = friendlyMessage(blocked.code, ACTION);
      return;
    }
    if (!online.online()) {
      err.textContent = friendlyMessage('offline');
      return;
    }
    lock(true);
    let result;
    try {
      result = await data.sendDocument(ctx(), values);
    } catch (e) {
      const msg = friendlyMessage(codeOf(e), ACTION);
      if (destroyed) {
        showToast(msg);
        return;
      }
      lock(false);
      const f = (e && e.fields) || {};
      showErrors(rows, { title: f.title, docUrl: f.docUrl, assignee: f.assigneeEmail, note: f.note });
      err.textContent = msg;
      sendBtn.focus();
      return;
    }
    if (destroyed) {
      if (result && result.sent) showToast(`Sent to ${firstNameOf(team.users, values.assigneeEmail)}.`);
      return;
    }
    const href = `#/internal/items/${encodeURIComponent(result.itemId)}`;
    if (result && result.sent === false) {
      sentPartially = true;
      lock(false);
      partial.replaceChildren(PARTIAL, navLink('Open the item', href, navigate), ' to send it.');
      err.before(partial);
      sendBtn.focus();
      return;
    }
    setUnsaved(form, false);
    showToast(`Sent to ${firstNameOf(team.users, values.assigneeEmail)}.`);
    navigate(href);
  }

  const form = h('form', {
    class: 'ie-form sd-form',
    novalidate: true,
    onsubmit: (e) => {
      e.preventDefault();
      send();
    },
  }, title.wrap, file.wrap, assignee.wrap, note.wrap, noteCount, approvalRow, err, actions);
  form.addEventListener('input', edited);
  form.addEventListener('change', edited);
  trackUnsaved(form); // typed text is unsaved work until the document is sent (the page then changes)

  const heading = h('h1', { class: 'pg-title', tabindex: '-1' }, 'Send a document');
  const teamErr = alertEl('', 'ov-err ov-team-err');
  const page = h('div', { class: 'ip ie' }, subNav('items', navigate), heading, h('section', { class: 'it-card' }, form));
  main.replaceChildren(page);

  refresh();

  function showTeamError() {
    const msg = team.errorText();
    teamErr.textContent = msg;
    if (msg && !teamErr.isConnected) heading.after(teamErr);
    if (!msg) teamErr.remove();
  }
  unsubs.push(data.watchUsers(db, (list) => {
    if (destroyed) return;
    team.set(list);
    fillRecipients();
    showTeamError();
  }, (e) => {
    if (destroyed) return;
    team.fail(e);
    showTeamError();
  }));

  function cleanup() {
    if (destroyed) return;
    destroyed = true;
    online.stop();
    live.destroy();
    if (upload) upload.destroy();
    for (const u of unsubs) u();
    page.remove();
  }
  cleanup.setProfile = (next) => {
    if (destroyed || !next) return;
    profile = next;
    fillRecipients();
  };
  return cleanup;
}
