// Overview: greeting, "For you" (documents sent to me that I have not marked seen, plus the review cards for the items
// waiting for my verify/approve action, an item in both shown once as a review card), project track with the next
// milestone, inputs checklist and live activity. Everything comes in through deps (the data layer as deps.data) so the view can be tested with fakes.
// Returns cleanup(); cleanup.setProfile(profile) applies a live profile change (name) in place.
import { h, placeChildren } from '../ui/dom.js';
import { prefersReducedMotion } from '../ui/motion.js';
import { skeleton } from '../ui/skeleton.js';
import { createTrack } from '../ui/track.js';
import { createReviewSheet } from '../ui/reviewSheet.js';
import { createChecklist } from '../ui/checklist.js';
import { createTimeline } from '../ui/timeline.js';
import { createDocSlot } from '../ui/docPreview.js';
import { asDate, formatYmdShort, greetingWord, msToNextGreeting, timeAgo } from '../domain/format.js';
import { nextMilestone } from '../data/feeds.js';
import { friendlyMessage } from '../core/errors.js';
import { watchOnline } from '../core/connection.js';
import { canSubmitInput, firstNameOf } from './labels.js';
import {
  ANNOUNCE, canAct, codeOf, createTeamGuard, reviewCalls, reviewCtx, seenAfterReview, undoDecision, verifiedByName,
} from './reviewActions.js';

const REMOVE_AT_MS = 1950; // a decided review card removes itself then (ui/reviewSheet.js, spec 9.2)
const ANNOUNCE_DELAY_MS = 50; // the live region is cleared, then set a moment later, so a repeat is announced again
const SLOW_MS = 10000; // spec 12.4: no skeleton longer than 10 s without a message
const FEED_LIMIT = 20;
const ITEM_ACTIVITY_LIMIT = 20;

const alertEl = (text, cls = 'ov-err') => h('p', { class: cls, role: 'alert' }, text);
const loadError = (err, what) => alertEl(friendlyMessage(codeOf(err), `load ${what}`));
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
const plainClick = (e) => !(e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);

function greetingFor(date, name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  return first ? `${greetingWord(date)}, ${first}.` : `${greetingWord(date)}.`;
}

function milestoneText(m) {
  let when = '';
  try {
    when = ` on ${formatYmdShort(m.dueDate)}`;
  } catch {
    when = ''; // a bad date: name the milestone without one
  }
  return `Next milestone: ${String(m.title || '')}${when}`;
}

export function renderOverview(main, deps) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  const now = deps.now || (() => new Date());
  const isMobile = deps.isMobile || (() => false);
  let profile = deps.profile || {};
  const team = createTeamGuard(deps.users);
  const ownerUsers = [...team.users]; // the checklist keeps this array; refreshed in place when users load
  const role = profile.role;
  const me = () => lower(deps.userEmail || profile.email);
  const ctx = () => reviewCtx(db, profile, team.users);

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
  const cancel = (t) => { if (t !== null && timers.delete(t)) clearTimeout(t); };

  // A section's skeleton (and its slow hint) is replaced by the error; content already shown stays, error under it.
  function showSectionError(body, el) {
    if (body.querySelector('.skeleton')) body.replaceChildren(el);
    else if (!body.querySelector('.ov-err')) body.appendChild(el);
  }

  // Spec 12.4: a section still on its skeleton after 10 s says so (removed with the skeleton when data arrives).
  function slowHint(body) {
    later(() => {
      if (body.querySelector(':scope > .skeleton') && !body.querySelector('.ov-slow')) {
        body.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
      }
    }, SLOW_MS);
  }

  // A review card's loading row, with the same 10 s hint (it goes with the row when the card renders).
  function cardLoading() {
    const slot = h('div', { class: 'ov-cardload' }, skeleton(2));
    slowHint(slot);
    return slot;
  }

  // ------------------------------------------------------------ greeting and announcements
  const internal = role === 'admin' || role === 'internal';
  const sendDocBtn = h('button', { type: 'button', class: 'btn bp ov-send', onclick: () => navigate('#/internal/send') }, 'Send a document');
  const greetEl = h('h1', { class: 'ov-greet' }, greetingFor(now(), profile.name));
  const refreshGreeting = () => {
    greetEl.textContent = greetingFor(now(), profile.name);
    later(refreshGreeting, msToNextGreeting(now()) + 1000); // re-evaluated just after 05:00, 12:00 and 17:00 IST
  };
  later(refreshGreeting, msToNextGreeting(now()) + 1000);

  const liveEl = h('p', { class: 'sr-only ov-live', 'aria-live': 'polite' });
  let announceTimer = null;
  function announce(text) {
    cancel(announceTimer);
    liveEl.textContent = '';
    announceTimer = later(() => { announceTimer = null; liveEl.textContent = text; }, ANNOUNCE_DELAY_MS);
  }

  // ------------------------------------------------------------ track card
  const milestoneEl = h('p', { class: 'mu ov-ms', hidden: true });
  const trackSlot = h('div', { class: 'ov-trackslot' }, skeleton(3));
  const trackSection = h('section', { class: 'ov-card ov-track', 'data-section': 'track' }, trackSlot);
  let track = null;
  let items = null; // latest items snapshot; null until the first one

  function onMilestones(list) {
    if (destroyed) return;
    const m = nextMilestone(list);
    milestoneEl.textContent = m ? milestoneText(m) : '';
    milestoneEl.hidden = !m;
  }

  // Items this user decided, with the state they were decided in: a later snapshot that still shows that state is
  // stale and must not bring the card back (forgotten once the item's state or version changes, or on undo).
  const decided = new Map();
  const isTurn = (it) => canAct(role, it).length > 0 && !decided.has(it.id);

  // D35: while a card's action is in flight or decided, the track shows that item as it was before the decision.
  function updateTrack() {
    if (!track || !items) return;
    const frozen = new Map();
    for (const rec of cards.values()) if (rec.frozen) frozen.set(rec.id, rec.frozen);
    const list = items.map((it) => frozen.get(it.id) || it);
    for (const [id, it] of frozen) if (!items.some((x) => x.id === id)) list.push(it);
    track.update(list, { needsYou: (it) => (frozen.get(it.id) === it ? true : isTurn(it)) });
  }

  // D36: a bead of an item in For you (a review card) opens its review; any other bead opens the item page.
  function onItemClick(it) {
    const rec = cards.get(it.id);
    if (rec && rec.el && rec.state === 'idle' && rec.el.isConnected) {
      if (typeof rec.el.scrollIntoView === 'function') {
        rec.el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      }
      rec.el.openReview();
      return;
    }
    navigate(`#/item/${encodeURIComponent(it.id)}`);
  }

  // ------------------------------------------------------------ For you
  // Review cards (items waiting for my verify/approve action) and rows (documents sent to me that I have not marked
  // seen), deduped by item id: an item in both is a review card only. One record per review card, keyed by item id:
  // { id, item, state: 'idle' | 'busy' | 'decided', el (review card) | null, slot (skeleton or error), version,
  //   versions, acts, actsFailed, versionsError, built (what the card shows), frozen, unsubs }
  const cards = new Map();
  let order = []; // card ids in display order
  const turnHead = h('h2', { class: 'ov-h', tabindex: '-1' }, 'For you');
  const countEl = h('span', { class: 'ov-count', 'aria-hidden': 'true' });
  const countSr = h('span', { class: 'sr-only' });
  const cardsEl = h('div', { class: 'ov-cards' });
  const rowsEl = h('div', { class: 'fy-rows' });
  const turnEmpty = h('p', { class: 'mu ov-empty' }, 'Nothing for you right now.');
  const turnBody = h('div', null, skeleton(2));
  const turnTeamErr = alertEl('', 'ov-err ov-team-err');
  const turnSection = h('section', { class: 'ov-turn', 'data-section': 'turn' }, turnHead, turnBody);

  // Rows: assigned to me, not seen, not archived, and not already a review card. Newest first. A row is kept while
  // its signature (id, title, sender, creation time, version) is unchanged, so focus on its buttons survives an
  // unrelated snapshot. Its Preview toggle starts a versions listener only while it is open.
  const rowRecs = new Map(); // item id -> { sig, el, destroy }
  let rowIds = [];
  const createdAt = (it) => asDate(it.createdAt, null);
  const senderOf = (it) => lower(it.createdBy);
  const sigOf = (it) => [it.id, it.title, senderOf(it) ? firstNameOf(team.users, senderOf(it)) : '', createdAt(it) ? createdAt(it).getTime() : '',
    it.currentVersion].join('|');

  function rowFor(it) {
    const href = `#/item/${encodeURIComponent(it.id)}`;
    const sender = senderOf(it);
    const at = createdAt(it) || now(); // a pending server timestamp is "now"
    const hasVersion = Number.isInteger(it.currentVersion) && it.currentVersion >= 1;
    let unsub = null;
    let open = false;
    const slot = createDocSlot({ cls: 'fy-doc', expanded: true });
    const box = h('div', { class: 'fy-prev' });
    const toggle = hasVersion ? h('button', {
      type: 'button', class: 'btn bg fy-toggle', 'aria-expanded': 'false',
      onclick: () => (open ? collapse() : expand()),
    }, 'Preview') : null;

    function expand() {
      open = true;
      toggle.setAttribute('aria-expanded', 'true');
      toggle.textContent = 'Hide preview';
      unsub = data.watchItemVersions(db, it.id, (list) => {
        if (destroyedRow() || !open) return;
        const v = (Array.isArray(list) ? list : []).find((x) => x && x.number === it.currentVersion);
        const el = slot.set(v ? v.docUrl : null);
        placeChildren(box, el ? [el] : []);
      }, (err) => {
        if (!destroyedRow() && open) placeChildren(box, [loadError(err, 'the preview')]);
      });
    }

    function stop() {
      if (unsub) unsub();
      unsub = null;
    }

    function collapse() {
      open = false;
      stop();
      slot.destroy();
      box.replaceChildren();
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = 'Preview';
    }

    let gone = false;
    const destroyedRow = () => gone;
    const el = h('div', { class: 'fy-row', 'data-id': it.id },
      h('div', { class: 'fy-body' },
        h('p', { class: 'fy-title' }, String(it.title || '')),
        h('p', { class: 'mu fy-meta' }, `${sender ? firstNameOf(team.users, sender) : 'Someone'} · ${timeAgo(at, now())}`)),
      h('div', { class: 'fy-act' }, toggle, h('a', {
        class: 'btn bg fy-open',
        href,
        'aria-label': `Open ${String(it.title || '')}`,
        onclick: (e) => {
          if (!plainClick(e)) return;
          e.preventDefault();
          navigate(href);
        },
      }, 'Open')),
      box);
    return {
      el,
      destroy() {
        gone = true;
        stop();
        slot.destroy();
      },
    };
  }

  function renderRows() {
    const mine = me();
    const wanted = !mine ? [] : (items || []).filter((it) => it && !it.archived && lower(it.assigneeEmail) === mine
      && it.seenAt == null && !cards.has(it.id) && !isTurn(it));
    const time = (it) => (createdAt(it) ? createdAt(it).getTime() : Infinity);
    wanted.sort((a, b) => time(b) - time(a));
    const next = new Map();
    for (const it of wanted) {
      const old = rowRecs.get(it.id);
      const sig = sigOf(it);
      if (old && old.sig === sig) {
        next.set(it.id, old);
      } else {
        if (old) old.destroy();
        next.set(it.id, { sig, ...rowFor(it) });
      }
    }
    for (const [id, rec] of rowRecs) if (next.get(id) !== rec) rec.destroy();
    rowRecs.clear();
    for (const [id, rec] of next) rowRecs.set(id, rec);
    rowIds = wanted.map((it) => it.id);
    placeChildren(rowsEl, rowIds.map((id) => rowRecs.get(id).el));
  }

  function renderTurnMeta() {
    const n = [...cards.values()].filter((r) => r.state !== 'decided').length + rowIds.length;
    countEl.textContent = String(n);
    countSr.textContent = ` (${n} waiting)`;
    placeChildren(turnHead, n ? [turnHead.firstChild, countEl, countSr] : [turnHead.firstChild]);
    placeChildren(turnBody, cards.size || rowIds.length ? [cardsEl, rowsEl] : [cardsEl, rowsEl, turnEmpty]);
  }

  function placeCards() {
    const nodes = [];
    for (const id of order) {
      const rec = cards.get(id);
      if (!rec) continue;
      if (rec.el) {
        // A decided card that already removed itself is not put back.
        if (rec.state === 'idle' || rec.el.isConnected) nodes.push(rec.el);
      } else if (rec.slot) {
        nodes.push(rec.slot);
      }
    }
    placeChildren(cardsEl, nodes);
  }

  async function act(rec, kind, call) {
    const blocked = team.blocked();
    if (blocked) throw blocked; // the card shows "Still loading. Try again in a moment." (nothing was sent)
    rec.state = 'busy';
    rec.frozen = rec.item;
    let result;
    try {
      result = await call();
    } catch (err) {
      if (!destroyed && cards.get(rec.id) === rec && rec.state === 'busy') {
        rec.state = 'idle';
        rec.frozen = null;
        // If the item has left For you meanwhile, this removes the card (destroy()); the card then shows the
        // friendly message as a toast instead of inline.
        reconcileTurn();
        updateTrack();
      }
      throw err;
    }
    if (destroyed || cards.get(rec.id) !== rec) return result;
    rec.state = 'decided';
    seenAfterReview(data, ctx(), rec.frozen, me());
    decided.set(rec.id, { reviewState: rec.frozen.reviewState, currentVersion: rec.frozen.currentVersion });
    announce(ANNOUNCE[kind]);
    renderTurnMeta();
    later(() => finalize(rec), prefersReducedMotion() ? 0 : REMOVE_AT_MS);
    return result;
  }

  async function undo(id, title, result) {
    if (!(await undoDecision(data, ctx(), result, title))) return;
    if (destroyed) return;
    decided.delete(id); // back in For you even if the snapshot has not changed yet
    reconcileTurn();
    updateTrack();
  }

  const modeNow = () => (isMobile() ? 'mobile' : 'desktop');

  function buildCard(rec, want) {
    const { id } = rec;
    const title = String(rec.item.title || '');
    const calls = reviewCalls(data, ctx, id);
    const el = createReviewSheet(rec.item, rec.version, {
      mode: want.mode,
      actions: canAct(role, rec.item),
      announce: false, // announced once from liveEl (D36)
      now,
      verifiedByName: want.verifier,
      online: onlineWatch.online(), // spec 11: Approve, Verify and Send are disabled offline
      onApprove: () => act(rec, 'approve', calls.approve),
      onRequestChanges: (note) => act(rec, 'requestChanges', () => calls.requestChanges(note)),
      onVerify: () => act(rec, 'verify', calls.verify),
      onUndo: (result) => undo(id, title, result),
      onClosed: () => { if (!destroyed && cards.get(id) === rec) renderRec(rec); }, // a postponed rebuild
    });
    rec.built = want;
    return el;
  }

  // Replaces an idle record's card (or its skeleton) with `fresh`, in place; keyboard focus follows.
  function swapCard(rec, fresh) {
    const old = rec.el;
    const hadFocus = !!old && old.contains(document.activeElement);
    if (old && fresh && old.parentNode) old.parentNode.insertBefore(fresh, old);
    rec.el = fresh;
    if (old) old.destroy();
    if (hadFocus && fresh) {
      const target = fresh.querySelector('.rv-act button');
      if (target) target.focus();
    }
  }

  // Shows what an idle record can show now: a card once its current version (and the item's activity) has loaded,
  // otherwise a skeleton row, or the error. A card the user is using (isOpen) is never rebuilt: the rebuild waits
  // for onClosed and then uses the current mode and data.
  function renderRec(rec) {
    if (rec.state !== 'idle') return;
    const v = (rec.versions || []).find((x) => x && x.number === rec.item.currentVersion);
    const ready = !rec.versionsError && v && (rec.acts !== null || rec.actsFailed);
    const want = ready ? {
      number: v.number, title: rec.item.title, verifier: verifiedByName(rec.acts, v.number), mode: modeNow(),
    } : null;
    const b = rec.el ? rec.built : null;
    const same = want && b && b.number === want.number && b.title === want.title && b.verifier === want.verifier
      && b.mode === want.mode;
    if (same) return;
    if (rec.el && rec.el.isOpen()) return; // postponed until the user closes it
    if (rec.versionsError) {
      swapCard(rec, null);
      rec.slot = loadError(rec.versionsError, 'this review');
    } else if (!ready) {
      swapCard(rec, null);
      if (!rec.slot || !rec.slot.querySelector('.skeleton')) rec.slot = cardLoading();
    } else {
      rec.version = v;
      swapCard(rec, buildCard(rec, want));
      rec.slot = null;
    }
    placeCards();
  }

  function addRec(it) {
    const rec = {
      id: it.id, item: it, state: 'idle', el: null, slot: cardLoading(),
      version: null, versions: null, acts: null, actsFailed: false, versionsError: null, built: null,
      frozen: null, unsubs: [],
    };
    cards.set(it.id, rec);
    order.push(it.id);
    const alive = () => !destroyed && cards.get(rec.id) === rec;
    rec.unsubs.push(data.watchItemVersions(db, it.id,
      (list) => { if (alive()) { rec.versions = list; renderRec(rec); } },
      (err) => { if (alive()) { rec.versionsError = err; renderRec(rec); } }));
    rec.unsubs.push(data.watchActivity(db, { role, itemId: it.id, limit: ITEM_ACTIVITY_LIMIT },
      (list) => { if (alive()) { rec.acts = list; renderRec(rec); } },
      () => { if (alive()) { rec.actsFailed = true; renderRec(rec); } }));
    return rec;
  }

  function moveFocus(candidates) {
    for (const id of candidates) {
      const rec = cards.get(id);
      const target = rec && rec.el && rec.el.isConnected && rec.el.querySelector('.rv-act button');
      if (target) {
        target.focus();
        return;
      }
    }
    turnHead.focus();
  }

  // byUser: the user's own decision (focus fell from the card when it removed itself). Otherwise (someone else
  // decided, the item was archived, or a failed action found it gone) focus moves only if it was inside the card.
  function removeRec(rec, { byUser = false } = {}) {
    const i = order.indexOf(rec.id);
    const candidates = [...order.slice(i + 1), ...order.slice(0, i).reverse()];
    const a = document.activeElement;
    const inside = !!(rec.el && a && rec.el.contains(a));
    const lost = inside || (byUser && (!a || a === document.body || !a.isConnected));
    if (rec.el) rec.el.destroy(); // never just drop the node (D35)
    for (const u of rec.unsubs) u();
    rec.unsubs = [];
    cards.delete(rec.id);
    order = order.filter((x) => x !== rec.id);
    return { lost, candidates };
  }

  // A decided card is done: it has removed itself (or is removed now), then the bead moves (D35).
  function finalize(rec) {
    if (cards.get(rec.id) !== rec) return;
    const { lost, candidates } = removeRec(rec, { byUser: true });
    updateTrack();
    reconcileTurn();
    if (lost) moveFocus(candidates);
  }

  function reconcileTurn() {
    if (!items) return;
    for (const [id, was] of decided) {
      const it = items.find((x) => x.id === id);
      if (!it || it.reviewState !== was.reviewState || it.currentVersion !== was.currentVersion) decided.delete(id);
    }
    const wanted = items.filter(isTurn);
    const wantedIds = new Set(wanted.map((it) => it.id));
    let refocus = null;
    for (const rec of [...cards.values()]) {
      // Busy or decided cards are never removed by a snapshot; they finish their own exit.
      if (wantedIds.has(rec.id) || rec.state !== 'idle') continue;
      const out = removeRec(rec);
      if (out.lost && !refocus) refocus = out.candidates;
    }
    for (const it of wanted) {
      const rec = cards.get(it.id);
      if (!rec) {
        addRec(it);
      } else if (rec.state === 'idle') {
        rec.item = it;
        renderRec(rec);
      }
    }
    placeCards();
    renderRows();
    renderTurnMeta();
    if (refocus) moveFocus(refocus);
  }

  // Layout change: idle cards are rebuilt in the new mode (open ones after they close); busy or decided cards keep
  // their mode.
  function onLayout() {
    if (destroyed) return;
    for (const rec of cards.values()) if (rec.el) renderRec(rec);
  }

  function onItems(list) {
    if (destroyed) return;
    items = Array.isArray(list) ? list.filter(Boolean) : [];
    if (!track) {
      trackSlot.replaceChildren();
      track = createTrack(trackSlot, { onItemClick, headPrefix: 'Phase 1 is ', headAside: milestoneEl });
    }
    reconcileTurn();
    updateTrack();
  }

  function onItemsError(err) {
    if (destroyed) return;
    showSectionError(trackSlot, loadError(err, 'the items'));
    showSectionError(turnBody, loadError(err, 'the items'));
  }

  // ------------------------------------------------------------ Inputs we need
  const ibadge = h('span', { class: 'mu ov-ibadge' });
  const inputsHead = h('h2', { class: 'ov-h' }, 'Inputs we need');
  const cklSlot = h('div');
  const inputsEmpty = h('p', { class: 'mu ov-empty' }, 'No input requests yet.');
  const inputsBody = h('div', null, skeleton(3));
  const inputsTeamErr = alertEl('', 'ov-err ov-team-err');
  const inputsSection = h('section', { class: 'ov-inputs', 'data-section': 'inputs' }, inputsHead, inputsBody);
  let checklist = null;
  let lastInputs = null;

  function onInputs(list) {
    if (destroyed) return;
    lastInputs = (Array.isArray(list) ? list : []).filter((x) => x && !x.archived);
    if (!checklist) {
      inputsBody.replaceChildren();
      checklist = createChecklist(cklSlot, {
        canRemind: () => role === 'approver',
        canSubmit: (input) => canSubmitInput(profile, input), // the owner, whatever their client role
        onRemind: (input) => {
          const blocked = team.blocked();
          if (blocked) return Promise.reject(blocked); // toast: "Still loading. Try again in a moment."
          return data.remindInput(ctx(), input.id);
        },
        onSubmit: (input) => navigate(`#/inputs?submit=${encodeURIComponent(input.id)}`),
        users: ownerUsers,
      });
    }
    checklist.update(lastInputs);
    const open = lastInputs.filter((x) => x.status === 'open').length;
    ibadge.textContent = open ? `${open} open` : 'all received';
    placeChildren(inputsHead, lastInputs.length ? [inputsHead.firstChild, ibadge] : [inputsHead.firstChild]);
    const err = inputsBody.querySelector('.ov-err');
    placeChildren(inputsBody, [lastInputs.length ? cklSlot : inputsEmpty, err].filter(Boolean));
  }

  // ------------------------------------------------------------ team list
  // The team list (watchUsers) feeds the notifications every action writes and the owner names in the checklist.
  function showTeamError() {
    const msg = team.errorText();
    for (const [section, head, el] of [[turnSection, turnHead, turnTeamErr], [inputsSection, inputsHead, inputsTeamErr]]) {
      if (!section) continue;
      el.textContent = msg;
      if (msg && !el.isConnected) head.after(el);
      if (!msg) el.remove();
    }
  }

  function onUsers(list) {
    if (destroyed) return;
    team.set(list);
    ownerUsers.splice(0, ownerUsers.length, ...team.users);
    showTeamError();
    if (items) { // sender names in the rows
      renderRows();
      renderTurnMeta();
    }
    if (checklist && lastInputs) checklist.update(lastInputs);
  }

  function onUsersError(err) {
    if (destroyed) return;
    team.fail(err);
    showTeamError();
  }

  // ------------------------------------------------------------ Live activity
  const seeAll = h('a', {
    class: 'ov-link',
    href: '#/activity',
    onclick: (e) => {
      if (!plainClick(e)) return;
      e.preventDefault();
      navigate('#/activity');
    },
  }, 'See all');
  const activityBody = h('div', null, skeleton(3));
  const activitySection = h('section', { class: 'ov-activity', 'data-section': 'activity' },
    h('div', { class: 'ov-headrow' }, h('h2', { class: 'ov-h' }, 'Live activity'), seeAll),
    activityBody);
  let timeline = null;

  function onFeed(list) {
    if (destroyed) return;
    if (!timeline) {
      activityBody.replaceChildren();
      timeline = createTimeline(activityBody, { limit: 5, now });
    }
    timeline.update(list);
  }

  // ------------------------------------------------------------ page
  const page = h('div', { class: 'ov' },
    h('div', { class: 'ov-top' }, greetEl, internal ? sendDocBtn : null),
    turnSection,
    trackSection,
    h('div', { class: 'ov-cols ov-cols-1' }, inputsSection),
    activitySection,
    liveEl);
  main.replaceChildren(page);
  for (const body of [trackSlot, turnBody, inputsBody, activityBody]) slowHint(body);

  // Spec 11: the review cards' transaction actions follow the connection (deps.isOnline in tests).
  const onlineWatch = watchOnline(deps, (online) => {
    for (const rec of cards.values()) if (rec.el) rec.el.setOnline(online);
  });
  unsubs.push(() => onlineWatch.stop());
  unsubs.push(data.watchItems(db, onItems, onItemsError));
  unsubs.push(data.watchMilestones(db, onMilestones, (err) => {
    if (!destroyed && !trackSection.querySelector(':scope > .ov-err')) trackSection.appendChild(loadError(err, 'the next milestone'));
  }));
  unsubs.push(data.watchInputs(db, onInputs, (err) => {
    if (!destroyed) showSectionError(inputsBody, loadError(err, 'the inputs'));
  }));
  unsubs.push(data.watchActivity(db, { role, limit: FEED_LIMIT }, onFeed, (err) => {
    if (!destroyed) showSectionError(activityBody, loadError(err, 'the activity'));
  }));
  unsubs.push(data.watchUsers(db, onUsers, onUsersError));
  const offLayout = deps.onLayoutChange ? deps.onLayoutChange(onLayout) : () => {};

  function cleanup() {
    if (destroyed) return;
    destroyed = true;
    offLayout();
    for (const u of unsubs) u();
    for (const rec of cards.values()) {
      for (const u of rec.unsubs) u();
      if (rec.el) rec.el.destroy();
    }
    cards.clear();
    order = [];
    for (const rec of rowRecs.values()) rec.destroy();
    rowRecs.clear();
    for (const t of timers) clearTimeout(t);
    timers.clear();
    if (track) track.destroy();
    if (checklist) checklist.destroy();
    if (timeline) timeline.destroy();
    page.remove();
  }

  cleanup.setProfile = (next) => {
    if (destroyed || !next) return;
    profile = next;
    greetEl.textContent = greetingFor(now(), profile.name);
  };

  return cleanup;
}
