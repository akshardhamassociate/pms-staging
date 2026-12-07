// Activity: the full timeline for this role, 50 at a time with "Show more" (up to 500). A row links to its item when
// the item is known. Data comes in through deps.data. Returns cleanup().
import { h, placeChildren } from '../ui/dom.js';
import { skeleton } from '../ui/skeleton.js';
import { createTimeline } from '../ui/timeline.js';
import { friendlyMessage } from '../core/errors.js';
import { codeOf } from './reviewActions.js';

const SLOW_MS = 10000; // spec 12.4
const STEP = 50;
const MAX = 500; // the most data/feeds.js watchActivity allows

export function renderActivity(main, deps) {
  const { db, data } = deps;
  const now = deps.now || (() => new Date());
  const role = (deps.profile || {}).role;

  let destroyed = false;
  const unsubs = [];
  let slowTimer = null;

  let limit = STEP; // what the current listener asks for
  let stopFeed = null;
  let feedFailed = false;
  let waiting = false; // a bigger listener has not delivered yet
  let lastActs = [];
  let timeline = null;
  let knownItems = new Set();

  const linkFor = (a) => (a && typeof a.itemId === 'string' && knownItems.has(a.itemId)
    ? `#/item/${encodeURIComponent(a.itemId)}` : null);

  // ------------------------------------------------------------ page
  const more = h('button', { type: 'button', class: 'btn bs ac-more', onclick: () => showMore() }, 'Show more');
  const listSlot = h('div', { class: 'ac-list', tabindex: '-1' }); // focus target when Show more goes away
  const body = h('div', { class: 'ac-body' }, skeleton(5));
  const page = h('div', { class: 'ac' }, h('h1', { class: 'pg-title' }, 'Activity'), body);
  main.replaceChildren(page);

  function placeBody() {
    const err = feedFailed ? body.querySelector(':scope > .ov-err') : null;
    const canMore = !feedFailed
      ? lastActs.length >= limit && limit < MAX
      : limit <= MAX && lastActs.length > 0; // after a failure, Show more tries again
    const moreFocused = document.activeElement === more;
    placeChildren(body, [listSlot, err, canMore || waiting ? more : null].filter(Boolean));
    // aria-disabled, not disabled: a focused button that becomes disabled drops keyboard focus in browsers.
    for (const attr of ['aria-disabled', 'aria-busy']) {
      if (waiting) more.setAttribute(attr, 'true');
      else more.removeAttribute(attr);
    }
    return moreFocused && !more.isConnected;
  }

  // Show more went away while focused: focus the first row it brought (its link), or the list.
  function focusAfterMore(before) {
    const fresh = [...listSlot.querySelectorAll('.tl-row')].find((r) => !before.has(r.dataset.id));
    const link = fresh && fresh.querySelector('a[href]');
    (link || listSlot).focus();
  }

  function onFeed(list) {
    if (destroyed) return;
    const paging = waiting; // the first snapshot of a bigger page: its older rows come in without animation
    const before = new Set(lastActs.map((a) => a && a.id));
    lastActs = Array.isArray(list) ? list : [];
    feedFailed = false;
    waiting = false;
    if (!timeline) {
      timeline = createTimeline(listSlot, { limit: MAX, now, linkFor });
    }
    timeline.update(lastActs, { animate: !paging });
    const err = body.querySelector(':scope > .ov-err');
    if (err) err.remove();
    if (placeBody()) focusAfterMore(before);
  }

  function onFeedError(err) {
    if (destroyed) return;
    feedFailed = true;
    waiting = false;
    const el = h('p', { class: 'ov-err', role: 'alert' }, friendlyMessage(codeOf(err), 'load the activity'));
    if (body.querySelector(':scope > .skeleton')) {
      body.replaceChildren(el);
      return;
    }
    if (!body.querySelector(':scope > .ov-err')) body.appendChild(el);
    placeBody();
  }

  function subscribe() {
    if (stopFeed) stopFeed(); // the old listener stops before the bigger one starts
    stopFeed = data.watchActivity(db, { role, limit }, onFeed, onFeedError);
  }

  // Rows already shown stay while the bigger snapshot loads (no skeleton).
  function showMore() {
    if (destroyed || waiting) return;
    if (!feedFailed) {
      if (limit >= MAX) return;
      limit = Math.min(limit + STEP, MAX);
    }
    waiting = true;
    placeBody();
    subscribe();
  }

  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (!destroyed && body.querySelector(':scope > .skeleton')) {
      body.appendChild(h('p', { class: 'mu ov-slow', role: 'status' }, 'Still loading. Check your internet connection.'));
    }
  }, SLOW_MS);

  subscribe();
  // Items only decide which rows link to their item; if they fail to load, rows stay plain text.
  unsubs.push(data.watchItems(db, (list) => {
    if (destroyed) return;
    knownItems = new Set((Array.isArray(list) ? list : []).filter((x) => x && !x.archived).map((x) => x.id));
    if (timeline) timeline.update(lastActs);
  }, () => {}));

  return function cleanup() {
    if (destroyed) return;
    destroyed = true;
    if (stopFeed) stopFeed();
    stopFeed = null;
    for (const u of unsubs) u();
    if (slowTimer !== null) clearTimeout(slowTimer);
    slowTimer = null;
    if (timeline) timeline.destroy();
    page.remove();
  };
}
