// Item page: title, client stage, type, due date and current version; the review card for the current version when
// this user can act on it (same actions as the Overview, from reviewActions.js); every version, newest first; and
// the item's activity. Data comes in through deps.data. Returns cleanup(); cleanup.setProfile(profile) applies a
// live profile change in place.
import { h, placeChildren } from '../ui/dom.js';
import { prefersReducedMotion } from '../ui/motion.js';
import { skeleton } from '../ui/skeleton.js';
import { emptyState } from '../ui/empty.js';
import { createReviewSheet } from '../ui/reviewSheet.js';
import { createTimeline } from '../ui/timeline.js';
import { createDocSlot } from '../ui/docPreview.js';
import { createComments } from '../ui/comments.js';
import { createSentTo } from '../ui/sentTo.js';
import { CLIENT_STAGES } from '../domain/stages.js';
import { asDate, formatShortDate } from '../domain/format.js';
import { normalizeDriveUrl } from '../domain/validate.js';
import { friendlyMessage } from '../core/errors.js';
import { watchOnline } from '../core/connection.js';
import {
  ANNOUNCE, canAct, codeOf, createTeamGuard, reviewCalls, reviewCtx, seenAfterReview, undoDecision, verifiedByName,
} from './reviewActions.js';
import { safeDue, typeLabel } from './labels.js';

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

const REMOVE_AT_MS = 1950; // a decided review card removes itself then (ui/reviewSheet.js, spec 9.2)
const ANNOUNCE_DELAY_MS = 50; // the live region is cleared, then set a moment later, so a repeat is announced again
const SLOW_MS = 10000; // spec 12.4
const ACTIVITY_LIMIT = 50;
const NOT_FOUND = "This item doesn't exist or was archived.";

const isId = (id) => typeof id === 'string' && id.length > 0 && !id.includes('/');
const alertEl = (text) => h('p', { class: 'ov-err', role: 'alert' }, text);
const loadError = (err, what) => alertEl(friendlyMessage(codeOf(err), `load ${what}`));
const plainClick = (e) => !(e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);
const stageLabel = (key) => (CLIENT_STAGES.find((s) => s.key === key) || { label: '' }).label;

export function renderItem(main, deps, itemId) {
  const { db, data } = deps;
  const navigate = deps.navigate || (() => {});
  const now = deps.now || (() => new Date());
  const isMobile = deps.isMobile || (() => false);
  let profile = deps.profile || {};
  const role = profile.role;
  const team = createTeamGuard(deps.users);
  const ctx = () => reviewCtx(db, profile, team.users);

  let destroyed = false;
  const unsubs = [];
  let detailUnsubs = [];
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

  const liveEl = h('p', { class: 'sr-only ov-live', 'aria-live': 'polite' });
  let announceTimer = null;
  function announce(text) {
    cancel(announceTimer);
    liveEl.textContent = '';
    announceTimer = later(() => { announceTimer = null; liveEl.textContent = text; }, ANNOUNCE_DELAY_MS);
  }

  // ------------------------------------------------------------ state
  let item = null; // the latest snapshot of this item
  let notFound = !isId(itemId);
  let versions = null; // newest first
  let versionsError = null;
  let acts = null;
  let actsFailed = false;

  // ------------------------------------------------------------ header
  const back = h('a', {
    class: 'ov-link it-back',
    href: '#/work',
    onclick: (e) => {
      if (!plainClick(e)) return;
      e.preventDefault();
      navigate('#/work');
    },
  }, h('i', { class: 'ti ti-arrow-left', 'aria-hidden': 'true' }), 'Work');
  // The page always has a heading: a skeleton line inside it while the item loads ("Item" for screen readers).
  const titleEl = h('h1', { class: 'pg-title', tabindex: '-1' },
    h('span', { class: 'skeleton-line it-tload', 'aria-hidden': 'true' }), h('span', { class: 'sr-only' }, 'Item'));
  let titleLoading = true;
  const metaEl = h('p', { class: 'mu it-meta' });
  const badgeEl = h('span', { class: 'badge' });
  const headContent = h('div', { class: 'it-metarow' }, metaEl, badgeEl);
  const headBody = h('div', null, skeleton(1));
  const headSection = h('section', { class: 'it-headsec', 'data-section': 'head' }, back, titleEl, headBody);

  function renderHead() {
    titleLoading = false;
    titleEl.textContent = String(item.title || '');
    metaEl.textContent = [stageLabel(item.clientStage), typeLabel(item.type), safeDue(item.dueDate)]
      .filter(Boolean).join(' · ');
    badgeEl.textContent = `v${item.currentVersion}`;
    badgeEl.hidden = !(Number.isInteger(item.currentVersion) && item.currentVersion >= 1); // 0: nothing sent yet
    if (headContent.parentNode !== headBody) {
      const err = headBody.querySelector('.ov-err');
      headBody.replaceChildren(headContent, ...(err ? [err] : []));
    }
  }

  // ------------------------------------------------------------ sent to, latest version, comments (1.2)
  const myEmail = () => lower(deps.userEmail || profile.email);
  const sentTo = createSentTo({ onMarkSeen: () => data.markSeen(ctx(), itemId) });
  const latestSlot = createDocSlot({ cls: 'it-latest', expanded: true });
  let comments = null;

  function nameOfAssignee() {
    const e = lower(item && item.assigneeEmail);
    const u = team.users.find((x) => x && lower(x.email) === e);
    return u && typeof u.name === 'string' && u.name.trim() ? u.name.trim() : '';
  }

  function renderSent() {
    if (!item) return;
    sentTo.update({
      item, name: nameOfAssignee(), isAssignee: !!lower(item.assigneeEmail) && lower(item.assigneeEmail) === myEmail(),
    });
  }

  // The latest version's preview is open on this page; it follows the current version number.
  function renderLatest() {
    const v = item && (versions || []).find((x) => x && x.number === item.currentVersion);
    latestSlot.set(v ? v.docUrl : null);
  }

  // ------------------------------------------------------------ review card
  // One record while this user has a review to do here: { el (card) | null, slot (skeleton or error) | null,
  // state: 'idle' | 'busy' | 'decided', built (what the card shows), item }.
  let card = null;
  let decided = null; // { reviewState, currentVersion } the user decided in; a snapshot still showing it is stale
  const reviewSlot = h('div', { class: 'it-reviewslot' });
  const teamErr = h('p', { class: 'ov-err ov-team-err', role: 'alert' });
  const reviewHead = h('h2', { class: 'ov-h' }, 'Your turn');
  const reviewSection = h('section', { class: 'it-review', 'data-section': 'review' }, reviewHead, reviewSlot);

  function showTeamError() {
    const msg = team.errorText();
    teamErr.textContent = msg;
    if (msg && !teamErr.isConnected) reviewHead.after(teamErr);
    if (!msg) teamErr.remove();
  }

  function wantedActions() {
    if (!item || notFound) return [];
    if (decided && (item.reviewState !== decided.reviewState || item.currentVersion !== decided.currentVersion)) {
      decided = null;
    }
    return decided ? [] : canAct(role, item);
  }

  async function act(rec, kind, call) {
    const blocked = team.blocked();
    if (blocked) throw blocked; // the card shows "Still loading. Try again in a moment." (nothing was sent)
    rec.state = 'busy';
    let result;
    try {
      result = await call();
    } catch (err) {
      if (!destroyed && card === rec && rec.state === 'busy') {
        rec.state = 'idle';
        renderReview(); // if the item stopped being actionable meanwhile, this destroys the card (error as a toast)
      }
      throw err;
    }
    if (destroyed || card !== rec) return result;
    rec.state = 'decided';
    seenAfterReview(data, ctx(), rec.item, myEmail());
    decided = { reviewState: rec.item.reviewState, currentVersion: rec.item.currentVersion };
    announce(ANNOUNCE[kind]);
    later(() => finalize(rec), prefersReducedMotion() ? 0 : REMOVE_AT_MS);
    return result;
  }

  // The decided card has removed itself: forget it, show what the snapshot says, keep keyboard focus on the page.
  function finalize(rec) {
    if (card !== rec) return;
    const a = document.activeElement;
    const lost = !a || a === document.body || !a.isConnected || (rec.el && rec.el.contains(a));
    if (rec.el) rec.el.destroy(); // never just drop the node (D35)
    card = null;
    renderReview();
    if (lost && titleEl.isConnected) titleEl.focus();
  }

  function buildCard(rec, want, version) {
    const title = String(rec.item.title || '');
    const calls = reviewCalls(data, ctx, itemId);
    const el = createReviewSheet(rec.item, version, {
      mode: want.mode,
      actions: want.actions,
      announce: false, // announced once from liveEl
      now,
      verifiedByName: want.verifier,
      online: onlineWatch.online(), // spec 11: Approve, Verify and Send are disabled offline
      onApprove: () => act(rec, 'approve', calls.approve),
      onRequestChanges: (note) => act(rec, 'requestChanges', () => calls.requestChanges(note)),
      onVerify: () => act(rec, 'verify', calls.verify),
      onUndo: async (result) => {
        if (!(await undoDecision(data, ctx(), result, title)) || destroyed) return;
        decided = null; // back even if the snapshot has not changed yet
        renderReview();
      },
      onClosed: () => { if (!destroyed && card === rec) renderReview(); }, // a postponed rebuild
    });
    rec.built = want;
    return el;
  }

  // Replaces an idle card (or its skeleton) with `fresh`; keyboard focus follows.
  function swapCard(rec, fresh) {
    const old = rec.el;
    const hadFocus = !!old && old.contains(document.activeElement);
    rec.el = fresh;
    if (old) old.destroy();
    placeChildren(reviewSlot, [fresh || rec.slot].filter(Boolean));
    if (hadFocus) {
      const target = fresh && fresh.querySelector('.rv-act button');
      (target || titleEl).focus();
    }
  }

  function dropCard() {
    const rec = card;
    const hadFocus = !!rec.el && rec.el.contains(document.activeElement);
    if (rec.el) rec.el.destroy();
    card = null;
    reviewSlot.replaceChildren();
    if (hadFocus && titleEl.isConnected) titleEl.focus();
  }

  // Shows what the review can show now. A busy or decided card is never touched by a snapshot; an open card is
  // never rebuilt (the rebuild waits for onClosed).
  function renderReview() {
    if (destroyed) return;
    if (card && card.state !== 'idle') {
      layoutPage();
      return;
    }
    const actions = wantedActions();
    if (!actions.length) {
      if (card) dropCard();
      layoutPage();
      return;
    }
    if (!card) card = { el: null, slot: null, state: 'idle', built: null, item };
    const rec = card;
    rec.item = item;
    const v = (versions || []).find((x) => x && x.number === item.currentVersion);
    const ready = !versionsError && v && (acts !== null || actsFailed);
    const want = ready ? {
      number: v.number, title: item.title, verifier: verifiedByName(acts, v.number),
      mode: isMobile() ? 'mobile' : 'desktop', actions,
    } : null;
    const b = rec.el ? rec.built : null;
    const same = want && b && b.number === want.number && b.title === want.title && b.verifier === want.verifier
      && b.mode === want.mode && b.actions.join() === want.actions.join();
    if (!same && !(rec.el && rec.el.isOpen())) {
      if (versionsError) {
        rec.slot = loadError(versionsError, 'this review');
        swapCard(rec, null);
      } else if (!ready) {
        if (!rec.slot || !rec.slot.querySelector('.skeleton')) {
          rec.slot = h('div', { class: 'ov-cardload' }, skeleton(2));
          slowHint(rec.slot); // spec 12.4; the hint goes with the row when the card renders
        }
        swapCard(rec, null);
      } else {
        rec.slot = null;
        swapCard(rec, buildCard(rec, want, v));
      }
    }
    layoutPage();
  }

  function onLayout() {
    if (!destroyed && card && card.el && card.state === 'idle') renderReview();
  }

  // ------------------------------------------------------------ versions
  const versionsList = h('div', { class: 'it-vers' });
  const versionsEmpty = h('p', { class: 'mu ov-empty' }, 'No versions yet.');
  const versionsBody = h('div', null, skeleton(3));
  const versionsSection = h('section', { class: 'it-card', 'data-section': 'versions' },
    h('h2', { class: 'ov-h' }, 'Versions'), versionsBody);
  const versionRows = new Map(); // number -> row, reused so focus on a link survives a snapshot

  function versionStatus(v) {
    const sentAt = asDate(v.sentForReviewAt, null);
    if (sentAt) return `Sent for approval ${formatShortDate(sentAt)}`;
    const made = asDate(v.createdAt, null);
    return made ? `Shared ${formatShortDate(made)}` : 'Shared';
  }

  function versionRow(v) {
    let row = versionRows.get(v.number);
    if (!row) {
      const num = h('span', { class: 'it-vnum' });
      const sent = h('span', { class: 'mu it-vsent' });
      const purpose = h('p', { class: 'it-vpurpose' });
      const doc = createDocSlot({ cls: 'it-vdoc' });
      const el = h('div', { class: 'it-ver' }, h('p', { class: 'it-vhead' }, num, ' ', sent), purpose);
      row = { el, num, sent, purpose, doc };
    }
    row.num.textContent = `Version ${v.number}`;
    row.sent.textContent = versionStatus(v);
    row.purpose.textContent = String(v.purpose || '');
    const url = normalizeDriveUrl(v.docUrl);
    const docEl = row.doc.set(url);
    placeChildren(row.el, [row.el.firstChild, row.purpose, docEl].filter(Boolean));
    return row;
  }

  function onVersions(list) {
    if (destroyed) return;
    versions = (Array.isArray(list) ? list : []).filter((v) => v && Number.isInteger(v.number))
      .sort((a, b) => b.number - a.number);
    versionsError = null;
    const next = new Map();
    for (const v of versions) if (!next.has(v.number)) next.set(v.number, versionRow(v));
    for (const [k, r] of versionRows) if (next.get(k) !== r) r.doc.destroy();
    versionRows.clear();
    for (const [k, r] of next) versionRows.set(k, r);
    placeChildren(versionsList, [...next.values()].map((r) => r.el));
    const err = versionsBody.querySelector(':scope > .ov-err');
    placeChildren(versionsBody, [next.size ? versionsList : versionsEmpty, err].filter(Boolean));
    renderLatest();
    renderReview();
  }

  function onVersionsError(err) {
    if (destroyed) return;
    versionsError = err;
    showSectionError(versionsBody, loadError(err, 'the versions'));
    renderReview();
  }

  // ------------------------------------------------------------ activity
  const activityBody = h('div', null, skeleton(3));
  const activitySection = h('section', { class: 'it-card', 'data-section': 'activity' },
    h('h2', { class: 'ov-h' }, 'Activity'), activityBody);
  let timeline = null;

  function onActs(list) {
    if (destroyed) return;
    acts = Array.isArray(list) ? list : [];
    if (!timeline) {
      activityBody.replaceChildren();
      timeline = createTimeline(activityBody, { limit: ACTIVITY_LIMIT, now });
    }
    timeline.update(acts);
    renderReview();
  }

  function onActsError(err) {
    if (destroyed) return;
    actsFailed = true;
    showSectionError(activityBody, loadError(err, 'the activity'));
    renderReview();
  }

  function startDetail() {
    if (!comments) {
      comments = createComments({ watch: (cb, onError) => data.watchComments(db, itemId, cb, onError), add: (text) => data.addComment(ctx(), itemId, text), now });
      layoutPage();
    }
    detailUnsubs.push(data.watchItemVersions(db, itemId, onVersions, onVersionsError));
    detailUnsubs.push(data.watchActivity(db, { role, itemId, limit: ACTIVITY_LIMIT }, onActs, onActsError));
  }

  function stopDetail() {
    for (const u of detailUnsubs) u();
    detailUnsubs = [];
    if (comments) comments.destroy();
    comments = null;
  }

  // ------------------------------------------------------------ page
  const emptyEl = emptyState({ title: NOT_FOUND, actionLabel: 'Back to overview', onAction: () => navigate('#/overview') });
  const page = h('div', { class: 'it' });

  // Not found: the empty state (a busy or decided review card finishes its exit under it). Otherwise every section,
  // the review only while there is one.
  function layoutPage() {
    if (destroyed) return;
    const review = card ? reviewSection : null;
    placeChildren(page, notFound
      ? [emptyEl, card && card.state !== 'idle' ? reviewSection : null, liveEl].filter(Boolean)
      : [headSection, item && lower(item.assigneeEmail) ? sentTo.el : null, latestSlot.el.firstChild && !card ? latestSlot.el : null, review, comments && comments.el,
        versionsSection, activitySection, liveEl].filter(Boolean));
  }

  function onItems(list) {
    if (destroyed) return;
    const it = (Array.isArray(list) ? list : []).find((x) => x && x.id === itemId && !x.archived) || null;
    if (!it) {
      if (!notFound) {
        notFound = true;
        stopDetail();
      }
      item = null;
      renderReview();
      return;
    }
    if (notFound) { // back again (for example un-archived): start over with fresh sections
      notFound = false;
      versions = null;
      versionsError = null;
      acts = null;
      actsFailed = false;
      versionsBody.replaceChildren(skeleton(3));
      if (timeline) timeline.destroy();
      timeline = null;
      activityBody.replaceChildren(skeleton(3));
      startDetail();
    }
    item = it;
    renderHead();
    renderSent();
    renderLatest();
    renderReview();
  }

  function onItemsError(err) {
    if (destroyed) return;
    if (titleLoading) {
      titleLoading = false;
      titleEl.textContent = 'Item';
    }
    showSectionError(headBody, loadError(err, 'this item'));
  }

  function onUsers(list) {
    if (destroyed) return;
    team.set(list);
    showTeamError();
    renderSent();
  }

  function onUsersError(err) {
    if (destroyed) return;
    team.fail(err);
    showTeamError();
  }

  main.replaceChildren(page);
  layoutPage();
  let offLayout = () => {};
  // Spec 11: the review card's transaction actions follow the connection (deps.isOnline in tests).
  const onlineWatch = watchOnline(deps, (online) => { if (card && card.el) card.el.setOnline(online); });
  unsubs.push(() => onlineWatch.stop());
  if (!notFound) {
    for (const body of [headBody, versionsBody, activityBody]) slowHint(body);
    unsubs.push(data.watchItems(db, onItems, onItemsError));
    startDetail();
    unsubs.push(data.watchUsers(db, onUsers, onUsersError));
    if (deps.onLayoutChange) offLayout = deps.onLayoutChange(onLayout);
  }

  function cleanup() {
    if (destroyed) return;
    destroyed = true;
    offLayout();
    for (const u of unsubs) u();
    stopDetail();
    if (card && card.el) card.el.destroy();
    card = null;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    if (timeline) timeline.destroy();
    sentTo.destroy();
    latestSlot.destroy();
    for (const r of versionRows.values()) r.doc.destroy();
    versionRows.clear();
    page.remove();
  }

  cleanup.setProfile = (next) => {
    if (destroyed || !next) return;
    profile = next;
  };

  return cleanup;
}
