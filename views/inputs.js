// Inputs: every input request with its status. The approver can remind on open inputs; the owner (any client role)
// submits their own open inputs (Google Drive link and an optional note) in a form under the row (desktop) or in a
// bottom sheet (mobile). #/inputs?submit=<id> opens that form. Data comes in through deps.data. Returns cleanup();
// cleanup.setProfile(profile) applies a live profile change in place.
import { h, placeChildren, trackUnsaved } from '../ui/dom.js';
import { createDriveUpload, attachLivePreview } from '../ui/driveUpload.js';
import { skeleton } from '../ui/skeleton.js';
import { showToast } from '../ui/toast.js';
import { openBottomSheet } from '../ui/bottomSheet.js';
import { normalizeDriveUrl, validateInputSubmission } from '../domain/validate.js';
import { OFFLINE_ACTION, friendlyMessage } from '../core/errors.js';
import { watchOnline } from '../core/connection.js';
import { codeOf, createTeamGuard, reviewCtx } from './reviewActions.js';
import { canSubmitInput, firstNameOf, inputMessage, inputStatus, orderInputs } from './labels.js';
import { createDocSlot } from '../ui/docPreview.js';

const SLOW_MS = 10000; // spec 12.4
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // IST has no daylight saving
const SUBMIT_ACTION = 'submit the input';

const alertEl = (text, cls = 'ov-err') => h('p', { class: cls, role: 'alert' }, text);

/** Milliseconds from `date` to the next midnight in IST. Always > 0. */
function msToIstMidnight(date) {
  const since = (((date.getTime() + IST_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
  return DAY_MS - since;
}

let uid = 0;

export function renderInputs(main, deps) {
  const { db, data } = deps;
  const now = deps.now || (() => new Date());
  const isMobile = deps.isMobile || (() => false);
  let profile = deps.profile || {};
  const role = profile.role;
  const team = createTeamGuard(deps.users);
  const ctx = () => reviewCtx(db, profile, team.users);
  const query = (deps.route && deps.route.query) || {};
  const submitId = typeof query.submit === 'string' && query.submit ? query.submit : null;

  let destroyed = false;
  const unsubs = [];
  const timers = new Set();
  const later = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!destroyed) fn();
    }, ms);
    timers.add(t);
    return t;
  };

  // Spec 11: submitting is a transaction, so the form's Submit is disabled offline with the note (deps.isOnline in
  // tests). Typing and Cancel still work.
  const onlineWatch = watchOnline(deps, () => { for (const rec of forms.values()) refreshSend(rec); });
  unsubs.push(() => onlineWatch.stop());

  // ------------------------------------------------------------ rules for this user
  const canRemind = (input) => role === 'approver' && input.status === 'open';
  const canSubmit = (input) => canSubmitInput(profile, input); // the owner, whatever their client role

  const ownerName = (email) => firstNameOf(team.users, email);
  // Status labels by the IST calendar (views/labels.js).
  const statusFor = (input) => inputStatus(input, { now: now(), ownerName });

  // ------------------------------------------------------------ rows
  const rows = new Map(); // id -> row record, reused so focus and an open form survive snapshots
  const reminding = new Set();
  const reminded = new Set();
  let inputs = null; // latest snapshot (not archived), null before the first one

  function createRow(id) {
    const title = h('p', { class: 'in-title', tabindex: '-1' });
    const desc = h('p', { class: 'mu in-desc' });
    const status = h('span', { class: 'in-status' });
    const doc = createDocSlot({ cls: 'in-doc' });
    const statusLine = h('p', { class: 'in-statusline' }, status);
    const act = h('div', { class: 'in-act' });
    const main_ = h('div', { class: 'in-main' }, title, statusLine);
    const formSlot = h('div', { class: 'in-formslot' });
    const el = h('div', { class: 'in-row', 'data-id': id }, h('div', { class: 'in-line' }, main_, act), formSlot);
    return {
      id, el, main: main_, title, desc, status, statusLine, doc, act, formSlot, remindBtn: null, submitBtn: null, input: null,
    };
  }

  function fillRow(row, input) {
    row.input = input;
    row.title.textContent = String(input.title || '');
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    row.desc.textContent = description;
    placeChildren(row.main, [row.title, description ? row.desc : null, row.statusLine].filter(Boolean));
    const st = statusFor(input);
    row.status.textContent = st.text;
    const done = input.status === 'submitted' || input.status === 'accepted';
    row.status.className = `in-status${st.overdue ? ' in-overdue' : ''}${done ? ' in-done' : ''}`;
    const url = input.status !== 'open' ? normalizeDriveUrl(input.driveUrl) : null;
    const docEl = row.doc.set(url);
    placeChildren(row.statusLine, docEl ? [row.status, docEl] : [row.status]);

    if (canRemind(input) && !row.remindBtn) {
      row.remindBtn = h('button', { type: 'button', class: 'btn bg', onclick: () => remind(row.id) });
    }
    if (!canRemind(input)) row.remindBtn = null;
    if (row.remindBtn) setRemindState(row.remindBtn, row.id);
    if (canSubmit(input) && !row.submitBtn) {
      row.submitBtn = h('button', {
        type: 'button', class: 'btn bs', onclick: () => openForm(row.id),
      }, 'Submit');
    }
    if (!canSubmit(input)) row.submitBtn = null;
    if (row.submitBtn) setExpanded(row);
    placeChildren(row.act, [row.remindBtn, row.submitBtn].filter(Boolean));
  }

  // Desktop: Submit opens the form under the row (aria-expanded); mobile: it opens a dialog (the bottom sheet).
  // While a form is open, the form's own mode decides (it keeps its mode across a resize).
  function setExpanded(row) {
    if (!row.submitBtn) return;
    const open = forms.get(row.id);
    const inline = !!open && !open.sheet;
    if (open ? !inline : isMobile()) {
      row.submitBtn.removeAttribute('aria-expanded');
      row.submitBtn.setAttribute('aria-haspopup', 'dialog');
    } else {
      row.submitBtn.removeAttribute('aria-haspopup');
      row.submitBtn.setAttribute('aria-expanded', inline ? 'true' : 'false');
    }
  }

  function renderRows() {
    if (!inputs) return;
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
    // A focused node that had to move loses focus in browsers; put it back.
    if (active && active !== document.activeElement && active.isConnected && listEl.contains(active)) active.focus();
  }

  // ------------------------------------------------------------ remind (as in the Overview checklist)
  function setRemindState(btn, id) {
    const done = reminded.has(id);
    btn.textContent = done ? 'Reminded' : 'Remind';
    btn.disabled = done || reminding.has(id);
  }

  function refreshRemind(id) {
    const row = rows.get(id);
    if (row && row.remindBtn) setRemindState(row.remindBtn, id);
  }

  async function remind(id) {
    const row = rows.get(id);
    if (destroyed || !row || reminding.has(id) || reminded.has(id)) return;
    const blocked = team.blocked();
    if (blocked) {
      showToast(friendlyMessage(blocked.code, 'send the reminder')); // "Still loading. Try again in a moment."
      return;
    }
    const who = ownerName(row.input.ownerEmail);
    reminding.add(id);
    refreshRemind(id);
    try {
      await data.remindInput(ctx(), id);
    } catch (err) {
      reminding.delete(id);
      if (!destroyed) refreshRemind(id);
      showToast(inputMessage(codeOf(err), 'send the reminder'));
      return;
    }
    reminding.delete(id);
    reminded.add(id);
    if (!destroyed) refreshRemind(id);
    showToast(`Reminder sent to ${who}.`);
  }

  // ------------------------------------------------------------ submit form
  // One record per open form: { id, el (form), content (what is shown), sheet | null, url, note, urlErr, noteErr,
  // err, controls, busy }.
  const forms = new Map();

  function buildForm(row) {
    const n = ++uid;
    const urlId = `in-url-${n}`;
    const noteId = `in-note-${n}`;
    const url = h('input', {
      id: urlId, name: 'driveUrl', type: 'url', class: 'in-field', required: true, autocomplete: 'off',
      inputmode: 'url', placeholder: 'https://drive.google.com/...', 'aria-describedby': `${urlId}-err`,
    });
    const note = h('textarea', { id: noteId, name: 'note', class: 'in-field', rows: '3', 'aria-describedby': `${noteId}-err` });
    const urlErr = h('p', { class: 'in-ferr', id: `${urlId}-err` });
    const upload = createDriveUpload({ drive: deps.drive, email: deps.userEmail || '', input: url, online: () => onlineWatch.online(), onFilled: () => live.refresh() });
    if (upload) url.setAttribute('aria-describedby', `${url.getAttribute('aria-describedby')} ${upload.captionId} ${upload.statusId}`);
    const previewHost = h('div', { class: 'du-preview' });
    const live = attachLivePreview(url, previewHost);
    const noteErr = h('p', { class: 'in-ferr', id: `${noteId}-err` });
    const err = alertEl('', 'ov-err in-err');
    const mobile = isMobile();
    const send = h('button', { type: 'submit', class: mobile ? 'btn bp btn-block' : 'btn bp' }, 'Submit');
    const cancelBtn = h('button', { type: 'button', class: mobile ? 'btn bs btn-block' : 'btn bs' }, 'Cancel');
    const rec = {
      id: row.id, el: null, content: null, sheet: null, url, note, urlErr, noteErr, err, send, busy: false,
      controls: [url, note, send, cancelBtn], upload, live, offNote: h('p', { class: 'ip-offline', role: 'status' }, OFFLINE_ACTION),
    };
    url.addEventListener('input', () => setFieldError(rec, 'driveUrl', null));
    note.addEventListener('input', () => setFieldError(rec, 'note', null));
    cancelBtn.addEventListener('click', () => { if (!rec.busy) closeForm(rec, 'submit'); });
    rec.el = h('form', {
      class: 'in-form',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        send_(rec);
      },
    },
    h('label', { class: 'lbl', for: urlId }, 'Google Drive link'), url, upload, previewHost, urlErr,
    h('label', { class: 'lbl', for: noteId }, 'Note (optional)'), note, noteErr,
    err,
    h('div', { class: 'in-fact' }, send, cancelBtn));
    refreshSend(rec);
    trackUnsaved(rec.el); // Task 15: a typed link or note is unsaved work until it is submitted (the form then closes)
    rec.content = mobile
      ? h('div', { class: 'in-msheet' }, h('p', { class: 'disp in-mtitle' }, String(row.input.title || '')), rec.el)
      : rec.el;
    return rec;
  }

  function disposeForm(rec) {
    if (rec.upload) rec.upload.destroy();
    rec.live.destroy();
  }

  function setFieldError(rec, field, msg) {
    const [input, el] = field === 'driveUrl' ? [rec.url, rec.urlErr] : [rec.note, rec.noteErr];
    el.textContent = msg || '';
    if (msg) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function setBusy(rec, busy) {
    rec.busy = busy;
    for (const c of rec.controls) c.disabled = busy;
    rec.el.setAttribute('aria-busy', busy ? 'true' : 'false');
    refreshSend(rec);
  }

  // Submit is disabled while sending or offline; the offline note sits under the form's message line.
  function refreshSend(rec) {
    const offline = !onlineWatch.online();
    rec.send.disabled = rec.busy || offline;
    if (offline && !rec.offNote.isConnected) rec.err.after(rec.offNote);
    if (!offline) rec.offNote.remove();
    if (rec.upload) { rec.upload.setOnline(!offline); rec.upload.setLocked(rec.busy); }
  }

  function openForm(id) {
    const row = rows.get(id);
    if (destroyed || !row || !row.input || !canSubmit(row.input)) return;
    const existing = forms.get(id);
    if (existing) {
      if (!existing.busy) existing.url.focus();
      return;
    }
    const rec = buildForm(row);
    forms.set(id, rec);
    if (isMobile()) {
      rec.sheet = openBottomSheet(rec.content, {
        onClose: () => { // Escape, the scrim, or closeForm()
          if (forms.get(id) !== rec) return;
          forms.delete(id);
          disposeForm(rec);
        },
      });
    } else {
      row.formSlot.replaceChildren(rec.content);
    }
    setExpanded(row);
    rec.url.focus();
  }

  // focusTo: 'submit' (back to the row's Submit button), 'row' (the row title) or null (only if focus was inside).
  function closeForm(rec, focusTo) {
    if (forms.get(rec.id) !== rec) return;
    const hadFocus = rec.content.contains(document.activeElement);
    forms.delete(rec.id);
    disposeForm(rec);
    if (rec.sheet) rec.sheet.close(); // returns focus to where it was before the sheet opened
    rec.content.remove();
    const row = rows.get(rec.id);
    if (row) setExpanded(row);
    if (!focusTo && !hadFocus) return;
    const target = focusTo === 'submit' && row && row.submitBtn && row.submitBtn.isConnected ? row.submitBtn
      : row && row.el.isConnected ? row.title : pageTitle;
    target.focus();
  }

  async function send_(rec) {
    if (rec.busy || destroyed || !onlineWatch.online()) return; // disabled offline: nothing is sent
    const driveUrl = rec.url.value;
    const note = rec.note.value;
    const errors = validateInputSubmission({ driveUrl, note });
    setFieldError(rec, 'driveUrl', errors.driveUrl);
    setFieldError(rec, 'note', errors.note);
    rec.err.textContent = '';
    if (errors.driveUrl || errors.note) {
      (errors.driveUrl ? rec.url : rec.note).focus();
      return;
    }
    const blocked = team.blocked();
    if (blocked) {
      rec.err.textContent = friendlyMessage(blocked.code, SUBMIT_ACTION); // nothing was sent
      return;
    }
    setBusy(rec, true);
    try {
      await data.submitInput(ctx(), rec.id, { driveUrl, note });
    } catch (err) {
      const msg = inputMessage(codeOf(err), SUBMIT_ACTION);
      // The form is gone (page left, sheet closed): say it in a toast; a failure is never silent.
      if (destroyed || forms.get(rec.id) !== rec) {
        showToast(msg);
        return;
      }
      setBusy(rec, false);
      const fields = err && err.fields ? err.fields : {};
      if (fields.driveUrl) setFieldError(rec, 'driveUrl', fields.driveUrl);
      if (fields.note) setFieldError(rec, 'note', fields.note);
      rec.err.textContent = msg;
      // The controls were disabled while sending, which drops keyboard focus in browsers: put it back.
      (fields.driveUrl ? rec.url : rec.send).focus();
      return;
    }
    if (!destroyed && forms.get(rec.id) === rec) closeForm(rec, 'row');
    showToast('Submitted.');
  }

  // After a snapshot: a form whose input is gone or no longer open closes (one being sent finishes first).
  function reconcileForms() {
    for (const rec of [...forms.values()]) {
      const row = rows.get(rec.id);
      if (rec.busy || (row && row.input && canSubmit(row.input))) continue;
      closeForm(rec, null);
    }
  }

  // ------------------------------------------------------------ page
  const pageTitle = h('h1', { class: 'pg-title', tabindex: '-1' }, 'Inputs');
  const teamErr = alertEl('', 'ov-err ov-team-err');
  const listEl = h('div', { class: 'in-list' });
  const emptyEl = h('p', { class: 'mu ov-empty' }, 'No input requests yet.');
  const body = h('div', { class: 'in-body' }, skeleton(4));
  const page = h('div', { class: 'in' }, pageTitle, body);
  main.replaceChildren(page);
  let firstSnapshot = true;

  later(() => {
    if (body.querySelector(':scope > .skeleton')) {
      body.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
    }
  }, SLOW_MS);

  // Labels depend on the IST date: refresh them just after each IST midnight.
  const refreshAtMidnight = () => {
    later(() => {
      renderRows();
      refreshAtMidnight();
    }, msToIstMidnight(now()) + 1000);
  };
  refreshAtMidnight();

  function onInputs(list) {
    if (destroyed) return;
    inputs = (Array.isArray(list) ? list : []).filter((x) => x && !x.archived && typeof x.id === 'string');
    renderRows();
    const err = body.querySelector(':scope > .ov-err');
    placeChildren(body, [inputs.length ? listEl : emptyEl, err].filter(Boolean));
    reconcileForms();
    if (firstSnapshot) {
      firstSnapshot = false;
      if (submitId && rows.has(submitId)) openForm(submitId); // ignored unless it is her own open input
    }
  }

  function onInputsError(err) {
    if (destroyed) return;
    const el = alertEl(inputMessage(codeOf(err), 'load the inputs'));
    if (body.querySelector(':scope > .skeleton')) body.replaceChildren(el);
    else if (!body.querySelector(':scope > .ov-err')) body.appendChild(el);
  }

  function showTeamError() {
    const msg = team.errorText();
    teamErr.textContent = msg;
    if (msg && !teamErr.isConnected) pageTitle.after(teamErr);
    if (!msg) teamErr.remove();
  }

  unsubs.push(data.watchInputs(db, onInputs, onInputsError));
  unsubs.push(data.watchUsers(db, (list) => {
    if (destroyed) return;
    team.set(list);
    showTeamError();
    renderRows(); // owner names
  }, (err) => {
    if (destroyed) return;
    team.fail(err);
    showTeamError();
  }));

  // A layout switch updates what Submit opens; a form already open stays where it is until it closes.
  const offLayout = deps.onLayoutChange ? deps.onLayoutChange(() => { if (!destroyed) renderRows(); }) : () => {};

  function cleanup() {
    if (destroyed) return;
    destroyed = true;
    offLayout();
    for (const u of unsubs) u();
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const rec of forms.values()) {
      disposeForm(rec);
      if (rec.sheet) rec.sheet.close();
    }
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
