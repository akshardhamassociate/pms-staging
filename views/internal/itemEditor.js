// Internal panel: the item editor. With itemId null it is the "New item" form (createItem, then the new item's
// editor). Otherwise: the item's header, its client-visible fields and its internal fields (plain edits, saved
// optimistically, D32), the new-version form with "Send for review" (stage 6 only), and the versions list.
// Transactions (create, send for review) need a connection; plain edits work offline (spec 11). Returns cleanup();
// cleanup.setProfile(profile) applies a live profile change in place.
import { h, placeChildren, trackUnsaved } from '../../ui/dom.js';
import { createDriveUpload, attachLivePreview } from '../../ui/driveUpload.js';
import { createDocSlot } from '../../ui/docPreview.js';
import { skeleton } from '../../ui/skeleton.js';
import { emptyState } from '../../ui/empty.js';
import { showToast } from '../../ui/toast.js';
import { asDate, formatShortDate } from '../../domain/format.js';
import {
  ITEM_TYPES, normalizeDriveUrl, validateInternalFields, validateItem, validateVersion,
} from '../../domain/validate.js';
import { friendlyMessage } from '../../core/errors.js';
import { codeOf, createTeamGuard, reviewCtx } from '../reviewActions.js';
import { typeLabel } from '../labels.js';
import {
  DIFFICULTIES, SLOW_MS, clientStageText, difficultyText, fieldRow, formatCount, listEditor, navLink, nextId,
  offlineNote, plainForm, reviewText, selectEl, showErrors, stageText, subNav, textArea, textInput, watchOnline,
} from './shared.js';

const NOT_FOUND = "This item doesn't exist or was archived.";
const OWNER_MSG = 'Keep the owner name under 80 characters';
const NOTES_MAX = 5000;
const SEND_STATES = ['none', 'changes_requested'];
const SKIP_HINT = 'Use only when Himanshu is unavailable. This is recorded in the activity.';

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

  function watchTeam(anchor) {
    unsubs.push(data.watchUsers(db, (list) => {
      if (destroyed) return;
      team.set(list);
      showTeamError(anchor);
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
    },
    validate: (patch) => {
      const errors = pick(patch, validateItem({ title: patch.title, type: patch.type, dueDate: patch.dueDate }));
      if ('ownerName' in patch && ownerNameError(patch.ownerName)) errors.ownerName = OWNER_MSG;
      return errors;
    },
    write: (patch) => data.updateItemFields(ctx(), itemId, patch),
  });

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

  // ------------------------------------------------------------ new version
  const isAdmin = () => profile.role === 'admin';
  const purpose = fieldRow('Purpose', textArea('purpose', 3));
  const docUrlInput = h('input', {
    name: 'docUrl', type: 'url', class: 'in-field', autocomplete: 'off', inputmode: 'url', placeholder: 'https://docs.google.com/...',
  });
  docUpload = createDriveUpload({
    drive: deps.drive, email: deps.userEmail || '', input: docUrlInput, online: () => online.online(),
    onFilled: () => { if (docLive) docLive.refresh(); },
  });
  const docPreviewHost = h('div', { class: 'du-preview' });
  const docUrl = fieldRow('Google Drive link', docUrlInput, { extra: h('div', null, docUpload, docPreviewHost) });
  if (docUpload) {
    docUrlInput.setAttribute('aria-describedby', `${docUrlInput.getAttribute('aria-describedby')} ${docUpload.captionId} ${docUpload.statusId}`);
  }
  docLive = attachLivePreview(docUrlInput, docPreviewHost);
  const vErr = alertEl('', 'ov-err in-err');
  let syncVersionUnsaved = () => {};
  const steps = listEditor({
    name: 'steps', label: 'Steps', noun: 'Step', addLabel: 'Add step', initial: 1,
    onChange: () => { vErr.textContent = ''; syncVersionUnsaved(); },
  });
  const changes = listEditor({
    name: 'changes', label: 'Changes', noun: 'Change', addLabel: 'Add change', hint: 'Leave empty for the first version.',
    onChange: () => { vErr.textContent = ''; syncVersionUnsaved(); },
  });
  const skipBox = h('input', { type: 'checkbox', name: 'skipVerification', id: nextId('ie-skip') });
  const skipRow = h('div', { class: 'ie-skip' },
    h('label', { class: 'ie-check', for: skipBox.id }, skipBox, ' Skip verification'),
    h('p', { class: 'mu ip-hint' }, SKIP_HINT));
  const sendBtn = h('button', { type: 'submit', class: 'btn bp' }, 'Send for review');
  const sendNote = offlineNote();
  const sendActions = h('div', { class: 'in-fact' }, sendBtn);
  let sending = false;
  for (const row of [purpose, docUrl]) row.el.addEventListener('input', () => { row.setError(null); vErr.textContent = ''; });

  function refreshSend() {
    if (docUpload) { docUpload.setOnline(online.online()); docUpload.setLocked(sending); }
    sendBtn.disabled = sending || !online.online();
    if (online.online()) sendNote.remove();
    else if (!sendNote.isConnected) sendActions.after(sendNote);
  }

  function clearVersion() {
    purpose.el.value = '';
    docUrl.el.value = '';
    if (docLive) docLive.refresh();
    steps.set(['']);
    changes.set([]);
    skipBox.checked = false;
  }

  async function send() {
    if (sending || destroyed) return;
    const fields = {
      purpose: purpose.el.value,
      steps: steps.values(),
      changes: changes.values().filter((c) => c.trim() !== ''), // empty changes are left out (they are optional)
      docUrl: docUrl.el.value,
    };
    const errors = validateVersion(fields);
    vErr.textContent = '';
    const first = showErrors({ purpose, docUrl }, errors);
    steps.setError(errors.steps);
    changes.setError(errors.changes);
    if (first || errors.steps || errors.changes) {
      if (first === purpose || !(errors.steps || errors.changes)) first.el.focus();
      else (errors.steps ? steps : changes).focus();
      return;
    }
    const blocked = txBlocked('send for review');
    if (blocked) {
      vErr.textContent = blocked;
      return;
    }
    sending = true;
    refreshSend();
    try {
      await data.sendForReview(ctx(), itemId, fields, { skipVerification: isAdmin() && skipBox.checked });
    } catch (e) {
      const msg = friendlyMessage(codeOf(e), 'send for review');
      sending = false;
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
      showErrors({ purpose, docUrl }, f);
      if (f.steps) steps.setError(f.steps);
      if (f.changes) changes.setError(f.changes);
      vErr.textContent = msg;
      sendBtn.focus();
      return;
    }
    sending = false;
    showToast('Sent for review.');
    if (destroyed) return;
    clearVersion();
    syncVersionUnsaved();
    refreshSend();
  }

  const vform = h('form', {
    class: 'ie-form ie-vform',
    novalidate: true,
    onsubmit: (e) => {
      e.preventDefault();
      send();
    },
  }, purpose.wrap, steps.el, changes.el, docUrl.wrap, vErr, sendActions);
  // Task 15: typed text is unsaved work until the version is sent (list rows added or removed sync too).
  syncVersionUnsaved = trackUnsaved(vform);
  const vnote = h('p', { class: 'mu ie-vnote' }, 'Versions are sent from stage 6 (Proposed work plan).');
  const versionSection = h('section', { class: 'it-card ie-version' }, h('h2', { class: 'ov-h' }, 'New version'));

  function renderVersionSection() {
    if (isAdmin() && !skipRow.isConnected) vErr.before(skipRow);
    if (!isAdmin()) skipRow.remove();
    if (!item || internal === undefined) return null;
    const stage = internal && internal.internalStage;
    if (stage !== 6) {
      placeChildren(versionSection, [versionSection.firstChild, vnote]);
      return versionSection;
    }
    if (!SEND_STATES.includes(item.reviewState)) return null; // in review: nothing to send
    placeChildren(versionSection, [versionSection.firstChild, vform]);
    return versionSection;
  }

  // ------------------------------------------------------------ versions list
  const versionsList = h('div', { class: 'it-vers' });
  const versionsEmpty = h('p', { class: 'mu ov-empty' }, 'No versions yet.');
  const versionsBody = h('div', null, skeleton(3));
  const versionsSection = h('section', { class: 'it-card' }, h('h2', { class: 'ov-h' }, 'Versions'), versionsBody);

  function versionRow(v) {
    const at = asDate(v.sentForReviewAt, null);
    let slot = docSlots.get(v.number);
    if (!slot) {
      slot = createDocSlot({ cls: 'it-vdoc' });
      docSlots.set(v.number, slot);
    }
    const docEl = slot.set(v.docUrl);
    return h('div', { class: 'it-ver' },
      h('p', { class: 'it-vhead' }, h('span', { class: 'it-vnum' }, `Version ${v.number}`), ' ',
        h('span', { class: 'mu it-vsent' }, at ? `Sent ${formatShortDate(at)}` : 'Not sent yet')),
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
    const nodes = [nav, headSection, teamErr.isConnected ? teamErr : null, detailsSection, internalSection,
      renderVersionSection(), versionsSection];
    placeChildren(page, nodes.filter(Boolean));
  }

  function onItems(list) {
    if (destroyed) return;
    const it = (Array.isArray(list) ? list : []).find((x) => x && x.id === itemId && !x.archived) || null;
    notFound = !it;
    item = it;
    if (item) {
      renderHead();
      itemForm.sync(item);
      if (!detailsBody.contains(itemForm.form)) detailsBody.replaceChildren(itemForm.form);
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
  unsubs.push(data.watchItems(db, onItems, onItemsError));
  unsubs.push(data.watchItemInternal(db, itemId, onInternal, onInternalError));
  unsubs.push(data.watchItemVersions(db, itemId, onVersions, (err) => {
    if (!destroyed) sectionError(versionsBody, err, 'the versions');
  }));
  watchTeam(headSection);
  return finish();

  // ------------------------------------------------------------ cleanup
  function finish() {
    function cleanup() {
      if (destroyed) return;
      destroyed = true;
      online.stop();
      for (const s of docSlots.values()) s.destroy();
      docSlots.clear();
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
