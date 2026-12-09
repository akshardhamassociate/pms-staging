// Internal panel: the item editor. With itemId null it is the "New item" form (createItem, then the new item's
// editor). Otherwise (1.2): the item's header, who it was sent to, the latest version's preview, the new-version form
// with its two simple actions (Upload new version: shares it; Send new version for approval: moves the item to stage
// 6 if needed, then sends it for review), Comments, the versions list, and a collapsed "Internal details" section
// with the client-visible fields (plain edits, saved optimistically, D32) and the internal fields.
// Transactions (create, new version, send) need a connection; plain edits, comments and Mark as seen work offline
// (spec 11). Returns cleanup(); cleanup.setProfile(profile) applies a live profile change in place.
import { h, placeChildren, trackUnsaved } from '../../ui/dom.js';
import { createDriveUpload, attachLivePreview } from '../../ui/driveUpload.js';
import { createDocSlot } from '../../ui/docPreview.js';
import { createComments } from '../../ui/comments.js';
import { createSentTo } from '../../ui/sentTo.js';
import { skeleton } from '../../ui/skeleton.js';
import { emptyState } from '../../ui/empty.js';
import { showToast } from '../../ui/toast.js';
import { openBottomSheet } from '../../ui/bottomSheet.js';
import { asDate, formatShortDate } from '../../domain/format.js';
import {
  ITEM_TYPES, validateAssignee, validateInternalFields, validateItem, validateShare,
} from '../../domain/validate.js';
import { friendlyMessage } from '../../core/errors.js';
import { codeOf, createTeamGuard, reviewCtx } from '../reviewActions.js';
import { roleLabel, typeLabel } from '../labels.js';
import {
  DIFFICULTIES, SLOW_MS, clientStageText, difficultyText, fieldRow, formatCount, navLink, nextId,
  offlineNote, plainForm, reviewText, selectEl, showErrors, stageText, subNav, textArea, textInput, watchOnline,
} from './shared.js';

const NOT_FOUND = "This item doesn't exist or was archived.";
const OWNER_MSG = 'Keep the owner name under 80 characters';
const NOTES_MAX = 5000;
const SEND_STATES = ['none', 'changes_requested'];
const SKIP_HINT = 'Use only when Himanshu is unavailable. This is recorded in the activity.';
const IN_REVIEW = 'This version is in review. You can send a new version after the review.';
const APPROVED = 'This version is approved. Send a new version for approval to change it.';
const MOVED_NOT_SENT = 'Moved back, but not sent yet. Try Send again.';
const REVIEW_STAGE = 6; // a version goes for review from stage 6 (stage 7 is "awaiting review")
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

const alertEl = (text, cls = 'ov-err') => h('p', { class: cls, role: 'alert' }, text);
const str = (v) => (typeof v === 'string' ? v : '');
const typeOptions = () => [['', 'Choose a type'], ...ITEM_TYPES.map((t) => [t, typeLabel(t)])];
const ownerNameError = (v) => (str(v).trim().length > 80 ? OWNER_MSG : null);

export function renderItemEditor(main, deps, itemId) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  let profile = deps.profile || {};
  const team = createTeamGuard(deps.users);
  const ctx = () => reviewCtx(db, profile, team.users);

  let destroyed = false;
  let comments = null;
  let sentTo = null; // set with the existing item's page (cleanup may run before)
  let latestSlot = null;
  const docSlots = new Map(); // version number -> preview slot, kept across rebuilds so an open preview stays open
  let docUpload = null; // Upload document button and live preview of the new-version link (set below; cleanup may run before)
  let docLive = null;
  const unsubs = [];
  const timers = new Set();
  const later = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!destroyed) fn();
    }, ms);
    timers.add(t);
  };

  const page = h('div', { class: 'ip ie' });
  const teamErr = alertEl('', 'ov-err ov-team-err');
  let onlineChanged = () => {}; // set below to the form's refresh (Create item or Send for review)
  const online = watchOnline(deps, () => { if (!destroyed) onlineChanged(); });

  function showTeamError(anchor) {
    const msg = team.errorText();
    teamErr.textContent = msg;
    if (msg && !teamErr.isConnected) anchor.after(teamErr);
    if (!msg) teamErr.remove();
  }

  function watchTeam(anchor, onTeam = () => {}) {
    unsubs.push(data.watchUsers(db, (list) => {
      if (destroyed) return;
      team.set(list);
      showTeamError(anchor);
      onTeam();
    }, (err) => {
      if (destroyed) return;
      team.fail(err);
      showTeamError(anchor);
    }));
  }

  // A transaction's guard: the team list must be loaded and the device online. Returns the message, or ''.
  function txBlocked(action) {
    const blocked = team.blocked();
    if (blocked) return friendlyMessage(blocked.code, action);
    if (!online.online()) return friendlyMessage('offline');
    return '';
  }

  const nav = subNav('items', navigate);

  // ============================================================ new item
  if (itemId === null || itemId === undefined) {
    const title = fieldRow('Title', textInput('title'));
    const type = fieldRow('Type', selectEl('type', typeOptions()));
    const dueDate = fieldRow('Due date (optional)', textInput('dueDate', 'date'));
    const ownerName = fieldRow('Owner name (optional)', textInput('ownerName'));
    const rows = { title, type, dueDate, ownerName };
    const err = alertEl('', 'ov-err in-err');
    const createBtn = h('button', { type: 'submit', class: 'btn bp' }, 'Create item');
    const note = offlineNote();
    const actions = h('div', { class: 'in-fact' }, createBtn);
    let busy = false;

    for (const row of Object.values(rows)) {
      const clear = () => { row.setError(null); };
      row.el.addEventListener('input', clear);
      row.el.addEventListener('change', clear);
    }

    function refresh() {
      createBtn.disabled = busy || !online.online();
      if (online.online()) note.remove();
      else if (!note.isConnected) actions.after(note);
    }

    async function create() {
      if (busy || destroyed) return;
      const values = {
        title: title.el.value, type: type.el.value, dueDate: dueDate.el.value, ownerName: ownerName.el.value,
      };
      const errors = validateItem(values);
      const ownerErr = ownerNameError(values.ownerName);
      if (ownerErr) errors.ownerName = ownerErr;
      err.textContent = '';
      const first = showErrors(rows, errors);
      if (first) {
        first.el.focus();
        return;
      }
      const blocked = txBlocked('create the item');
      if (blocked) {
        err.textContent = blocked; // nothing was sent
        return;
      }
      const fields = { title: values.title, type: values.type };
      if (values.dueDate) fields.dueDate = values.dueDate;
      if (values.ownerName.trim()) fields.ownerName = values.ownerName;
      busy = true;
      refresh();
      let result;
      try {
        result = await data.createItem(ctx(), fields);
      } catch (e) {
        const msg = friendlyMessage(codeOf(e), 'create the item');
        if (destroyed) {
          showToast(msg);
          return;
        }
        busy = false;
        refresh();
        showErrors(rows, (e && e.fields) || {});
        err.textContent = msg;
        createBtn.focus();
        return;
      }
      busy = false;
      showToast('Item created.');
      if (!destroyed) navigate(`#/internal/items/${encodeURIComponent(result.itemId)}`);
    }

    const form = h('form', {
      class: 'ie-form ie-create',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        create();
      },
    }, title.wrap, type.wrap, dueDate.wrap, ownerName.wrap, err, actions);
    trackUnsaved(form); // Task 15: typed text is unsaved work until the item is created (the page then changes)
    const heading = h('h1', { class: 'pg-title', tabindex: '-1' }, 'New item');
    page.replaceChildren(nav, heading, h('section', { class: 'it-card' }, form));
    main.replaceChildren(page);
    onlineChanged = refresh;
    refresh();
    watchTeam(heading);
    return finish();
  }

  // ============================================================ existing item
  let item = null;
  let internal; // undefined while loading, null when missing
  let notFound = false;

  // ------------------------------------------------------------ header
  const heading = h('h1', { class: 'pg-title', tabindex: '-1' },
    h('span', { class: 'skeleton-line it-tload', 'aria-hidden': 'true' }), h('span', { class: 'sr-only' }, 'Item'));
  const meta = h('p', { class: 'mu it-meta ie-meta' });
  const clientLink = navLink('Open client view', `#/item/${encodeURIComponent(itemId)}`, navigate, { class: 'ov-link' });
  const headBody = h('div', null, skeleton(1));
  const headSection = h('section', { class: 'it-headsec' }, heading, headBody);

  // Sent to, the latest version's preview and Comments (1.2)
  const myEmail = () => lower(deps.userEmail || profile.email);
  sentTo = createSentTo({ onMarkSeen: () => data.markSeen(ctx(), itemId) });
  latestSlot = createDocSlot({ cls: 'it-latest' });
  let versionList = []; // the latest snapshot of the versions, newest first

  function renderSent() {
    if (!item) return;
    const e = lower(item.assigneeEmail);
    const u = team.users.find((x) => x && lower(x.email) === e);
    sentTo.update({
      item, name: u && typeof u.name === 'string' ? u.name.trim() : '', isAssignee: !!e && e === myEmail(),
    });
  }

  function renderLatest() {
    const v = item && versionList.find((x) => x.number === item.currentVersion);
    latestSlot.set(v ? v.docUrl : null);
  }

  function renderHead() {
    heading.textContent = String(item.title || '');
    const parts = [];
    if (internal !== undefined) parts.push(stageText(internal && internal.internalStage));
    parts.push(clientStageText(item.clientStage), reviewText(item.reviewState));
    if (Number.isInteger(item.currentVersion) && item.currentVersion >= 1) parts.push(`v${item.currentVersion}`);
    meta.textContent = parts.join(' · ');
    if (!meta.isConnected) {
      const e = headBody.querySelector('.ov-err');
      headBody.replaceChildren(h('div', { class: 'it-metarow' }, meta, clientLink), ...(e ? [e] : []));
    }
  }

  // ------------------------------------------------------------ plain edits (D32, shared.js plainForm)
  const formEnv = { isDestroyed: () => destroyed, isOnline: () => online.online() };

  const pick = (patch, errors) => Object.fromEntries(Object.entries(errors).filter(([k]) => k in patch));

  const itemForm = plainForm(formEnv, {
    cls: 'ie-fields',
    fields: {
      title: { row: fieldRow('Title', textInput('title')), norm: str },
      type: { row: fieldRow('Type', selectEl('type', typeOptions())), norm: str },
      dueDate: { row: fieldRow('Due date', textInput('dueDate', 'date')), norm: str },
      ownerName: { row: fieldRow('Owner name', textInput('ownerName')), norm: str },
      // "Send to": only a changed value is ever sent (plainForm sends changed keys only), so saving the title or the
      // due date never clears "seen" (D60).
      assigneeEmail: { row: fieldRow('Send to', selectEl('assigneeEmail', [['', 'Not set']])), norm: lower },
    },
    validate: (patch) => {
      const errors = pick(patch, validateItem({ title: patch.title, type: patch.type, dueDate: patch.dueDate }));
      if ('ownerName' in patch && ownerNameError(patch.ownerName)) errors.ownerName = OWNER_MSG;
      if ('assigneeEmail' in patch) {
        const a = validateAssignee(patch.assigneeEmail);
        if (a) errors.assigneeEmail = a;
      }
      return errors;
    },
    write: (patch) => data.updateItemFields(ctx(), itemId, patch),
  });

  // The "Send to" list: every active user except you, sorted by name. A stored assignee who is not in it (inactive, or the team
  // list has not arrived) stays selectable so the form never shows a wrong value; "Not set" only while none is stored.
  const assigneeSelect = itemForm.form.querySelector('[name="assigneeEmail"]');
  function setAssigneeOptions(stored) {
    const have = lower(stored);
    const people = (team.users || [])
      .filter((u) => u && u.active === true && lower(u.email) && lower(u.email) !== myEmail()) // not yourself, as on the send screen
      .map((u) => [lower(u.email), `${String(u.name || u.email)} \u00b7 ${roleLabel(u.role)}`])
      .sort((a, b) => a[1].localeCompare(b[1]));
    const opts = [...(have ? [] : [['', 'Not set']]), ...people];
    if (have && !opts.some(([v]) => v === have)) opts.push([have, have]);
    const keep = assigneeSelect.value;
    const key = JSON.stringify(opts);
    if (assigneeSelect.dataset.opts !== key) {
      assigneeSelect.dataset.opts = key;
      assigneeSelect.replaceChildren(...opts.map(([v, l]) => h('option', { value: v }, l)));
    }
    assigneeSelect.value = opts.some(([v]) => v === keep) ? keep : have;
  }

  function onTeamChanged() {
    setAssigneeOptions(item && item.assigneeEmail);
    renderSent();
  }

  // "Not set" is offered only while no difficulty is stored (it cannot be saved back once one is).
  const difficultySelect = selectEl('difficulty', []);
  function setDifficultyOptions(stored) {
    const known = DIFFICULTIES.includes(stored);
    const opts = [...(known ? [] : [['', 'Not set']]), ...DIFFICULTIES.map((d) => [d, difficultyText(d)])];
    if (difficultySelect.options.length === opts.length) return;
    const current = difficultySelect.value;
    difficultySelect.replaceChildren(...opts.map(([v, l]) => h('option', { value: v }, l)));
    difficultySelect.value = opts.some(([v]) => v === current) ? current : (known ? stored : '');
  }
  setDifficultyOptions(undefined);

  function notesField(name, label) {
    const count = h('p', { class: 'mu ie-count', id: nextId(`ie-${name}-count`) });
    const row = fieldRow(label, textArea(name, 4), { extra: count });
    const onEdit = () => { count.textContent = `${formatCount(row.el.value.length)} / ${formatCount(NOTES_MAX)}`; };
    onEdit();
    return { row, norm: str, onEdit };
  }

  const internalForm = plainForm(formEnv, {
    cls: 'ie-internal',
    fields: {
      difficulty: {
        row: fieldRow('Difficulty', difficultySelect),
        norm: str,
      },
      researchNotes: notesField('researchNotes', 'Research notes'),
      feasibilityNotes: notesField('feasibilityNotes', 'Feasibility notes'),
    },
    validate: (patch) => validateInternalFields(patch),
    write: (patch) => data.updateInternalFields(ctx(), itemId, patch),
  });

  // Each form replaces its section's skeleton when its first snapshot arrives.
  const detailsBody = h('div', null, skeleton(3));
  const detailsSection = h('section', { class: 'it-card' }, h('h2', { class: 'ov-h' }, 'Details'), detailsBody);
  const internalBody = h('div', null, skeleton(3));
  const internalSection = h('section', { class: 'it-card' }, h('h2', { class: 'ov-h' }, 'Internal notes'), internalBody);
  // Everything that is not part of sending a document is tucked away, closed by default (nothing is deleted).
  const internalDetails = h('details', { class: 'ie-idetails' }, h('summary', null, 'Internal details'), internalSection);

  // ------------------------------------------------------------ new version (two simple actions)
  const isAdmin = () => profile.role === 'admin';
  const note = fieldRow('Note (optional)', textArea('note', 3));
  const docUrlInput = h('input', {
    name: 'docUrl', type: 'url', class: 'in-field', autocomplete: 'off', inputmode: 'url', placeholder: 'https://docs.google.com/...',
  });
  docUpload = createDriveUpload({
    drive: deps.drive, email: deps.userEmail || '', input: docUrlInput, online: () => online.online(),
    onFilled: () => { if (docLive) docLive.refresh(); },
  });
  const docPreviewHost = h('div', { class: 'du-preview' });
  const docUrl = fieldRow('File', docUrlInput, { extra: h('div', null, docUpload, docPreviewHost) });
  if (docUpload) {
    docUrlInput.setAttribute('aria-describedby', `${docUrlInput.getAttribute('aria-describedby')} ${docUpload.captionId} ${docUpload.statusId}`);
  }
  docLive = attachLivePreview(docUrlInput, docPreviewHost);
  const vErr = alertEl('', 'ov-err in-err');
  let syncVersionUnsaved = () => {};
  const skipBox = h('input', { type: 'checkbox', name: 'skipVerification', id: nextId('ie-skip') });
  const skipRow = h('div', { class: 'ie-skip' },
    h('label', { class: 'ie-check', for: skipBox.id }, skipBox, ' Skip verification'),
    h('p', { class: 'mu ip-hint' }, SKIP_HINT));
  const uploadBtn = h('button', { type: 'button', class: 'btn bp' }, 'Upload new version');
  const approvalBtn = h('button', { type: 'button', class: 'btn bp' }, 'Send new version for approval');
  const sendNote = offlineNote();
  const sendActions = h('div', { class: 'in-fact' });
  let running = false; // either action is running: both buttons and the upload are locked
  for (const row of [note, docUrl]) row.el.addEventListener('input', () => { row.setError(null); vErr.textContent = ''; });

  function refreshSend() {
    if (docUpload) { docUpload.setOnline(online.online()); docUpload.setLocked(running); }
    for (const b of [uploadBtn, approvalBtn]) b.disabled = running || !online.online();
    if (online.online()) sendNote.remove();
    else if (!sendNote.isConnected) sendActions.after(sendNote);
  }

  function clearVersion() {
    note.el.value = '';
    docUrl.el.value = '';
    if (docLive) docLive.refresh();
    skipBox.checked = false;
  }

  // What the item's review state allows: Upload new version only before review or after changes were requested; Send
  // new version for approval unless a review is already pending (stage 7); the stage is read from the snapshot.
  const reviewState = () => (item ? item.reviewState : null);
  const inReview = () => ['awaiting_verification', 'awaiting_approval'].includes(reviewState());
  const stateNote = () => {
    if (inReview()) return IN_REVIEW;
    return reviewState() === 'approved' ? APPROVED : '';
  };
  const stageNow = () => (internal ? internal.internalStage : undefined);
  const withdrawsApproval = () => reviewState() === 'approved'
    || ['building', 'testing', 'live'].includes(item ? item.clientStage : null);
  function askWithdraw() {
    let sheet = null;
    const go = h('button', { type: 'button', class: 'btn bp', onclick: () => { sheet.close(); run('send', true); } }, 'Send for approval');
    const cancel = h('button', { type: 'button', class: 'btn bs', onclick: () => sheet.close() }, 'Cancel');
    sheet = openBottomSheet(h('div', { class: 'ie-confirm' },
      h('p', { class: 'rv-text' }, 'This item is approved. Sending a new version withdraws the approval until it is approved again.'),
      h('div', { class: 'rv-mact' }, cancel, go)));
  }

  async function run(kind, confirmed = false) {
    if (running || destroyed) return;
    const trimmed = note.el.value.trim();
    const link = docUrlInput.value;
    const errors = validateShare({ note: note.el.value, docUrl: link });
    vErr.textContent = '';
    const first = showErrors({ note, docUrl }, errors);
    if (first) {
      first.el.focus();
      return;
    }
    const action = kind === 'upload' ? 'upload the new version' : 'send for review';
    const blocked = txBlocked(action);
    if (blocked) {
      vErr.textContent = blocked;
      return;
    }
    if (kind === 'send' && !confirmed && withdrawsApproval()) {
      askWithdraw();
      return;
    }
    const button = kind === 'upload' ? uploadBtn : approvalBtn;
    running = true;
    refreshSend();
    let moved = false;
    try {
      if (kind === 'upload') {
        await data.addVersion(ctx(), itemId, { note: trimmed, docUrl: link });
      } else {
        const stage = stageNow();
        if (stage !== REVIEW_STAGE) {
          // From stage 5 or lower this is the jump to 6; from 8 or higher it takes the item back to 6, which
          // withdraws an approval (the data layer allows both).
          await data.moveStage(ctx(), itemId, REVIEW_STAGE, { fromStage: stage });
          moved = true;
        }
        await data.sendForReview(ctx(), itemId, { purpose: trimmed, steps: [], changes: [], docUrl: link },
          { skipVerification: isAdmin() && skipBox.checked });
      }
    } catch (e) {
      const code = codeOf(e);
      let msg = friendlyMessage(code, action);
      if (moved) msg = MOVED_NOT_SENT;
      else if (kind === 'upload' && code === 'item_changed') msg = stateNote() || IN_REVIEW;
      running = false;
      if (destroyed) {
        showToast(msg);
        return;
      }
      refreshSend();
      if (!vform.isConnected) {
        showToast(msg); // a snapshot took the form off the page meanwhile: the failure is never silent
        return;
      }
      const f = (e && e.fields) || {};
      showErrors({ note, docUrl }, { note: f.purpose || f.note, docUrl: f.docUrl });
      vErr.textContent = msg;
      button.focus();
      return;
    }
    running = false;
    showToast(kind === 'upload' ? 'New version uploaded.' : 'Sent for review.');
    if (destroyed) return;
    clearVersion();
    syncVersionUnsaved();
    refreshSend();
  }

  uploadBtn.addEventListener('click', () => run('upload'));
  approvalBtn.addEventListener('click', () => run('send'));
  const vform = h('form', {
    class: 'ie-form ie-vform',
    novalidate: true,
    onsubmit: (e) => e.preventDefault(), // Enter in a field does nothing; the two buttons are the actions
  }, docUrl.wrap, note.wrap, vErr, sendActions);
  // Task 15: typed text is unsaved work until the version is sent (the file link and note are cleared then).
  syncVersionUnsaved = trackUnsaved(vform);
  const vnote = h('p', { class: 'mu ie-vnote' });
  const versionSection = h('section', { class: 'it-card ie-version' }, h('h2', { class: 'ov-h' }, 'New version'));

  function renderVersionSection() {
    if (isAdmin() && !skipRow.isConnected) vErr.before(skipRow);
    if (!isAdmin()) skipRow.remove();
    if (!item || internal === undefined) return null;
    const canUpload = SEND_STATES.includes(item.reviewState);
    const stage = stageNow();
    const canSend = !inReview() && stage !== 7 && Number.isInteger(stage);
    const text = stateNote();
    vnote.textContent = text;
    placeChildren(sendActions, [canUpload ? uploadBtn : null, canSend ? approvalBtn : null].filter(Boolean));
    skipRow.hidden = !canSend;
    refreshSend();
    placeChildren(versionSection, [versionSection.firstChild, text ? vnote : null, canUpload || canSend ? vform : null]
      .filter(Boolean));
    return versionSection;
  }

  // ------------------------------------------------------------ versions list
  const versionsList = h('div', { class: 'it-vers' });
  const versionsEmpty = h('p', { class: 'mu ov-empty' }, 'No versions yet.');
  const versionsBody = h('div', null, skeleton(3));
  const versionsSection = h('section', { class: 'it-card' }, h('h2', { class: 'ov-h' }, 'Versions'), versionsBody);

  function versionRow(v) {
    const sentAt = asDate(v.sentForReviewAt, null);
    const made = asDate(v.createdAt, null);
    const status = sentAt ? `Sent for approval ${formatShortDate(sentAt)}` : (made ? `Shared ${formatShortDate(made)}` : 'Shared');
    let slot = docSlots.get(v.number);
    if (!slot) {
      slot = createDocSlot({ cls: 'it-vdoc' });
      docSlots.set(v.number, slot);
    }
    const docEl = slot.set(v.docUrl);
    return h('div', { class: 'it-ver' },
      h('p', { class: 'it-vhead' }, h('span', { class: 'it-vnum' }, `Version ${v.number}`), ' ',
        h('span', { class: 'mu it-vsent' }, status)),
      h('p', { class: 'it-vpurpose' }, String(v.purpose || '')),
      docEl);
  }

  function onVersions(list) {
    if (destroyed) return;
    const seen = new Set();
    const vs = (Array.isArray(list) ? list : []).filter((v) => v && Number.isInteger(v.number))
      .sort((a, b) => b.number - a.number)
      .filter((v) => (seen.has(v.number) ? false : seen.add(v.number)));
    // Rebuilt only when something changed, so focus on a link survives an identical snapshot.
    const key = JSON.stringify(vs.map((v) => [v.number, v.purpose, v.docUrl, String(asDate(v.sentForReviewAt, ''))]));
    if (key !== versionsList.dataset.key) {
      versionsList.dataset.key = key;
      versionsList.replaceChildren(...vs.map(versionRow));
      const live = new Set(vs.map((v) => v.number));
      for (const [n, s] of docSlots) {
        if (!live.has(n)) { s.destroy(); docSlots.delete(n); }
      }
    }
    const e = versionsBody.querySelector(':scope > .ov-err');
    placeChildren(versionsBody, [vs.length ? versionsList : versionsEmpty, e].filter(Boolean));
    versionList = vs;
    renderLatest();
    layout();
  }

  // ------------------------------------------------------------ page
  const notFoundTitle = h('h1', { class: 'pg-title', tabindex: '-1' }, 'Item');
  const emptyEl = emptyState({ title: NOT_FOUND, actionLabel: 'Back to items', onAction: () => navigate('#/internal/items') });

  function sectionError(body, err, what) {
    const el = alertEl(friendlyMessage(codeOf(err), `load ${what}`));
    if (body.querySelector(':scope > .skeleton')) body.replaceChildren(el);
    else if (!body.querySelector(':scope > .ov-err')) body.appendChild(el);
  }

  function slowHint(body) {
    later(() => {
      if (body.querySelector(':scope > .skeleton') && !body.querySelector('.ov-slow')) {
        body.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
      }
    }, SLOW_MS);
  }

  function layout() {
    if (destroyed) return;
    if (notFound) {
      placeChildren(page, [nav, notFoundTitle, emptyEl]); // the page keeps a heading, as on the item page
      return;
    }
    const nodes = [nav, headSection, teamErr.isConnected ? teamErr : null,
      item && lower(item.assigneeEmail) ? sentTo.el : null, latestSlot.el.firstChild ? latestSlot.el : null,
      renderVersionSection(), comments && comments.el, versionsSection, detailsSection, internalDetails];
    placeChildren(page, nodes.filter(Boolean));
  }

  function onItems(list) {
    if (destroyed) return;
    const it = (Array.isArray(list) ? list : []).find((x) => x && x.id === itemId && !x.archived) || null;
    notFound = !it;
    item = it;
    if (item) {
      renderHead();
      setAssigneeOptions(item.assigneeEmail);
      itemForm.sync(item);
      if (!detailsBody.contains(itemForm.form)) detailsBody.replaceChildren(itemForm.form);
      renderSent();
      renderLatest();
    }
    layout();
  }

  function onItemsError(err) {
    if (destroyed) return;
    if (!item) heading.textContent = 'Item';
    sectionError(headBody, err, 'this item');
  }

  function onInternal(doc) {
    if (destroyed) return;
    internal = doc || null;
    setDifficultyOptions(internal && internal.difficulty);
    internalForm.sync(internal || {});
    if (!internalBody.contains(internalForm.form)) internalBody.replaceChildren(internalForm.form);
    if (item) renderHead();
    layout();
  }

  function onInternalError(err) {
    if (destroyed) return;
    sectionError(internalBody, err, 'the internal notes');
  }

  main.replaceChildren(page);
  layout();
  onlineChanged = refreshSend;
  refreshSend();
  for (const body of [headBody, detailsBody, internalBody, versionsBody]) slowHint(body);
  comments = createComments({
    watch: (cb, onError) => data.watchComments(db, itemId, cb, onError),
    add: (text) => data.addComment(ctx(), itemId, text),
    now: deps.now,
  });
  comments.el.querySelector('h2').after(h('p', { class: 'mu cm-hint' }, 'Everyone on the project can see comments.'));
  layout();
  unsubs.push(data.watchItems(db, onItems, onItemsError));
  unsubs.push(data.watchItemInternal(db, itemId, onInternal, onInternalError));
  unsubs.push(data.watchItemVersions(db, itemId, onVersions, (err) => {
    if (!destroyed) sectionError(versionsBody, err, 'the versions');
  }));
  watchTeam(headSection, onTeamChanged);
  return finish();

  // ------------------------------------------------------------ cleanup
  function finish() {
    function cleanup() {
      if (destroyed) return;
      destroyed = true;
      online.stop();
      for (const s of docSlots.values()) s.destroy();
      docSlots.clear();
      if (comments) comments.destroy();
      if (sentTo) sentTo.destroy();
      if (latestSlot) latestSlot.destroy();
      if (docUpload) docUpload.destroy();
      if (docLive) docLive.destroy();
      for (const u of unsubs) u();
      for (const t of timers) clearTimeout(t);
      timers.clear();
      page.remove();
    }
    cleanup.setProfile = (next) => {
      if (destroyed || !next) return;
      profile = next;
      if (itemId) layout();
    };
    return cleanup;
  }
}
