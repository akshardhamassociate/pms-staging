// A "Your turn" document sheet: collapsed card, Review (expand on desktop, bottom sheet on mobile),
// Approve / Request changes / Verify, then the stamp and exit sequence. Presentational only.
import { h, trackUnsaved } from './dom.js';
import { prefersReducedMotion } from './motion.js';
import { showToast } from './toast.js';
import { openBottomSheet } from './bottomSheet.js';
import { asDate, formatShortDate, waitingFor } from '../domain/format.js';
import { validateNote, normalizeDriveUrl } from '../domain/validate.js';
import { AppError, friendlyMessage } from '../core/errors.js';

const FADE_AT_MS = 1100;
const COLLAPSE_AT_MS = 1400;
const REMOVE_AT_MS = 1950;

const KINDS = {
  approve: { stamp: 'Approved', cls: 'stamp-approved', action: 'approve' },
  requestChanges: { stamp: 'Changes requested', cls: 'stamp-changes', action: 'request changes' },
  verify: { stamp: 'Verified', cls: 'stamp-approved', action: 'verify' },
};

let uid = 0;


const firstWord = (name) => (typeof name === 'string' ? name.trim().split(/\s+/)[0] : '');

export function createReviewSheet(item, version, opts = {}) {
  const {
    mode = 'desktop',
    actions = [],
    onApprove,
    onRequestChanges,
    onVerify,
    onUndo,
    verifiedByName = null,
    now = () => new Date(),
    announce = true, // false: the caller announces the result from its own live region (no in-card status)
    onClosed, // called when the user collapses the desktop review or closes the mobile sheet (not on a decision)
  } = opts;
  const mobile = mode === 'mobile';
  const title = String(item.title || '');
  const id = `rv${++uid}`;

  // ------------------------------------------------------------ collapsed card
  const nowDate = now();
  const sentAt = asDate(version.sentForReviewAt, nowDate);
  const verifier = firstWord(verifiedByName);
  const sent = formatShortDate(sentAt);
  const wait = waitingFor(sentAt, nowDate);
  const metaText = verifier
    ? `Verified by ${verifier}, sent ${sent}. Waiting ${wait}.`
    : `Sent ${sent}. Waiting ${wait}.`;

  const stamp = h('span', { class: 'stamp', 'aria-hidden': 'true' });
  const live = announce ? h('span', { class: 'sr-only', role: 'status' }) : null;
  const titleEl = h('p', { class: 'rv-title', tabindex: '-1' }, title, ' ', h('span', { class: 'badge' }, `v${version.number}`));
  const cardErr = h('p', { class: 'rv-err', role: 'alert' });
  const pv = h('div', { class: 'rv-pv', id: `${id}-pv`, inert: true });
  const act = h('div', { class: 'rv-act' });
  const rc = h('div', { class: 'rv-rc' });
  const card = h('div', { class: 'sheet rv' },
    h('div', { class: 'rv-row' },
      h('i', { class: 'ti ti-file-text rv-icon', 'aria-hidden': 'true' }),
      h('div', { class: 'rv-body' },
        titleEl,
        h('p', { class: 'rv-meta mu' }, metaText),
        mobile ? null : pv,
        act,
        mobile ? null : rc,
        cardErr)),
    stamp, live);

  // ------------------------------------------------------------ state
  let busy = false;
  let done = false;
  const noteSyncs = new Set(); // data-unsaved sync of each note opened (card and sheet)
  let expanded = false; // desktop
  let sheet = null; // mobile bottom sheet handle
  let view = null; // { rc, err, buttons: [] } for the place the actions currently live
  const timers = new Set();
  let frame = null;
  let toastShown = false;
  let destroyed = false;

  // ------------------------------------------------------------ preview content
  function preview() {
    const changes = Array.isArray(version.changes) ? version.changes : [];
    const steps = Array.isArray(version.steps) ? version.steps : [];
    const firstVersion = version.number === 1;
    const url = normalizeDriveUrl(version.docUrl);
    return h('div', { class: 'rv-preview' },
      h('p', { class: 'lbl' }, 'Purpose'),
      h('p', { class: 'rv-text' }, String(version.purpose || '')),
      h('p', { class: 'lbl' }, 'Steps'),
      h('ol', { class: 'rv-list' }, steps.map((s) => h('li', null, String(s)))),
      h('p', { class: 'lbl' }, 'What changed'),
      changes.length && !firstVersion
        ? h('ul', { class: 'rv-list' }, changes.map((c) => h('li', null, String(c))))
        : h('p', { class: 'rv-text' }, firstVersion ? 'This is the first version.' : 'No changes listed for this version.'),
      url
        ? h('a', { class: 'rv-doc', href: url, target: '_blank', rel: 'noopener' },
          h('i', { class: 'ti ti-paperclip', 'aria-hidden': 'true' }),
          h('span', null, 'Open full document'))
        : null);
  }

  // ------------------------------------------------------------ actions
  function actionButtons(target) {
    const buttons = [];
    const add = (label, cls, onclick) => {
      const b = h('button', { type: 'button', class: cls, onclick }, label);
      b.disabled = busy || done;
      buttons.push(b);
      return b;
    };
    const out = [];
    if (actions.includes('approve')) out.push(add('Approve', 'btn bp', () => run('approve', () => onApprove())));
    if (actions.includes('verify')) out.push(add('Verify', 'btn bp', () => run('verify', () => onVerify())));
    if (actions.includes('requestChanges')) out.push(add('Request changes', 'btn bs', () => openNote(target)));
    target.buttons = buttons;
    return out;
  }

  function openNote(target) {
    if (busy || done || target.rc.childElementCount) return;
    const taId = `${id}-note-${++uid}`;
    const errId = `${taId}-err`;
    const ta = h('textarea', {
      id: taId, class: 'rv-note', rows: '2', 'aria-describedby': errId,
      placeholder: 'Shorten step 3 and add a follow-up call',
    });
    const err = h('p', { class: 'rv-note-err', id: errId });
    ta.addEventListener('input', () => { err.textContent = ''; });
    // Unsaved work (Task 15): a typed note that is not sent yet is never reloaded over by a forced update.
    noteSyncs.add(trackUnsaved(ta, () => !done && ta.value.trim() !== ''));
    const send = h('button', {
      type: 'button',
      class: 'btn bp',
      onclick: () => {
        if (busy || done) return;
        const msg = validateNote(ta.value);
        if (msg) {
          err.textContent = msg;
          ta.focus();
          return;
        }
        const note = ta.value.trim();
        run('requestChanges', () => onRequestChanges(note));
      },
    }, 'Send to team');
    const cancel = h('button', { type: 'button', class: 'btn bs', onclick: () => target.rc.replaceChildren() }, 'Cancel');
    send.disabled = busy || done;
    cancel.disabled = busy || done;
    target.buttons.push(send, cancel);
    target.rc.replaceChildren(
      h('label', { class: 'lbl', for: taId }, 'What should change?'),
      ta, err,
      h('div', { class: 'rv-rc-act' }, send, cancel));
    ta.focus();
  }

  function setDisabled(value) {
    if (!view) return;
    for (const b of view.buttons) b.disabled = value;
  }

  // One alert at a time, so the message is announced once: the open sheet's, otherwise the card's (which also
  // covers the desktop preview being hidden while the call ran).
  function showError(msg) {
    const target = view ? view.err : cardErr;
    if (target !== cardErr) cardErr.textContent = '';
    target.textContent = msg;
  }

  function clearError() {
    if (view) view.err.textContent = '';
    cardErr.textContent = '';
  }

  async function run(kind, call) {
    if (busy || done) return;
    busy = true;
    setDisabled(true);
    clearError();
    let result;
    try {
      result = await call();
    } catch (err) {
      busy = false;
      const msg = friendlyMessage(err instanceof AppError ? err.code : 'unknown', KINDS[kind].action);
      // Destroyed: the card is gone, so say it in a toast; a failure is never silent.
      if (destroyed) showToast(msg);
      if (destroyed || !card.isConnected) return;
      setDisabled(false);
      showError(msg);
      return;
    }
    busy = false;
    done = true;
    for (const sync of noteSyncs) sync(); // the note was sent: no longer unsaved
    if (destroyed) {
      undoToast(kind, result); // committed after the card was destroyed: Undo is still offered, card untouched
      return;
    }
    succeed(kind, result);
  }

  // ------------------------------------------------------------ success: stamp, exit, toast
  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!card.isConnected) {
        abort();
        return;
      }
      fn();
    }, ms);
    timers.add(t);
  }

  function clearTimers() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  function undoToast(kind, result) {
    if (toastShown) return;
    toastShown = true;
    if (!onUndo || kind === 'verify') return;
    const text = kind === 'approve'
      ? `${title} approved.`
      : `Sent to team. ${title} goes back to discussion.`;
    showToast(text, { actionLabel: 'Undo', onAction: () => onUndo(result) });
  }

  let finishToast = () => {};
  // The caller removed the card without destroy(): stop the sequence but still offer Undo (the action did happen).
  function abort() {
    clearTimers();
    finishToast();
  }

  function succeed(kind, result) {
    finishToast = () => undoToast(kind, result);
    if (sheet) sheet.close();
    const k = KINDS[kind];
    card.classList.add('rv-done'); // no more clicks on the card while it stamps and leaves
    if (live) live.textContent = `${k.stamp}.`;
    if (!card.isConnected || prefersReducedMotion()) {
      card.remove();
      finishToast();
      return;
    }
    stamp.textContent = k.stamp;
    stamp.classList.add(k.cls);
    frame = requestAnimationFrame(() => {
      frame = null;
      if (card.isConnected) stamp.classList.add('on');
    });
    later(() => card.classList.add('rv-out'), FADE_AT_MS);
    later(() => {
      card.style.maxHeight = `${card.scrollHeight}px`;
      void card.offsetHeight; // start the collapse from the current height
      card.style.maxHeight = '0px';
      card.classList.add('rv-collapse');
    }, COLLAPSE_AT_MS);
    later(() => {
      card.remove();
      finishToast();
    }, REMOVE_AT_MS);
  }

  // ------------------------------------------------------------ desktop expand / mobile sheet
  function renderCollapsedActions() {
    const review = h('button', {
      type: 'button',
      class: 'btn bp',
      'aria-expanded': mobile ? null : 'false',
      'aria-controls': mobile ? null : pv.id,
      'aria-haspopup': mobile ? 'dialog' : null,
      onclick: mobile ? openSheet : expand,
    }, 'Review');
    act.replaceChildren(review);
  }

  function expand() {
    if (expanded) return;
    expanded = true;
    if (!pv.childElementCount) pv.appendChild(preview());
    pv.removeAttribute('inert');
    pv.style.maxHeight = `${pv.scrollHeight}px`;
    if (prefersReducedMotion()) pv.style.maxHeight = 'none';
    view = { rc, err: cardErr, buttons: [] };
    const hide = h('button', {
      type: 'button', class: 'btn bg', 'aria-expanded': 'true', 'aria-controls': pv.id, onclick: collapse,
    }, 'Hide');
    act.replaceChildren(...actionButtons(view), hide);
  }

  function collapse() {
    if (!expanded) return;
    expanded = false;
    const hadFocus = act.contains(document.activeElement); // Hide is about to be replaced by Review
    if (pv.style.maxHeight === 'none') {
      pv.style.maxHeight = `${pv.scrollHeight}px`;
      void pv.offsetHeight; // collapse from the real height, not from "none"
    }
    pv.style.maxHeight = '0px';
    pv.setAttribute('inert', '');
    rc.replaceChildren();
    view = null;
    renderCollapsedActions();
    if (hadFocus) act.querySelector('button').focus();
    if (onClosed && !done && !destroyed) onClosed();
  }

  function openSheet() {
    if (sheet || done) return;
    const sheetRc = h('div', { class: 'rv-rc' });
    const sheetErr = h('p', { class: 'rv-err', role: 'alert' });
    const target = { rc: sheetRc, err: sheetErr, buttons: [] };
    const subtitle = verifier ? `Version ${version.number}, verified by ${verifier}` : `Version ${version.number}`;
    const close = h('button', { type: 'button', class: 'btn bs', onclick: () => { if (sheet) sheet.close(); } }, 'Close');
    const content = h('div', { class: 'rv-msheet' },
      h('div', { class: 'rv-mscroll' },
        h('p', { class: 'disp rv-mtitle' }, title),
        h('p', { class: 'rv-meta mu' }, subtitle),
        preview(),
        sheetRc,
        sheetErr),
      h('div', { class: 'rv-mact' }, close, ...actionButtons(target)));
    view = target;
    sheet = openBottomSheet(content, {
      onClose: () => {
        sheet = null;
        if (view === target) view = null;
        if (onClosed && !done && !destroyed) onClosed();
      },
    });
  }

  // Once expanded, let the preview grow with its content (fonts loading, window resizing).
  pv.addEventListener('transitionend', (e) => {
    if (e.target === pv && expanded) pv.style.maxHeight = 'none';
  });

  // Teardown by the caller: closes an open bottom sheet, stops the stamp/exit sequence and removes the card.
  // Idempotent; the card's DOM is never touched afterwards. A committed approve / request changes keeps its Undo:
  // if it already succeeded, its toast shows now (once); if it settles later, run() shows the toast instead.
  card.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    clearTimers();
    if (sheet) sheet.close();
    card.remove();
    finishToast(); // no-op unless succeed() ran; undoToast shows at most once
  };

  // True while the user is using the card: desktop review expanded, mobile sheet open, or a note typed. The caller
  // must not rebuild an open card (wait for onClosed).
  card.isOpen = () => {
    if (destroyed || done) return false;
    if (expanded || sheet) return true;
    return [...card.querySelectorAll('textarea')].some((t) => t.value.trim() !== '');
  };

  // Opens the review from outside (a bead click): desktop expands and moves focus to the title, mobile opens the
  // bottom sheet (which takes focus). Nothing happens once decided or destroyed.
  card.openReview = () => {
    if (destroyed || done || busy) return;
    if (mobile) {
      openSheet();
      return;
    }
    expand();
    titleEl.focus({ preventScroll: true });
  };

  renderCollapsedActions();
  return card;
}
