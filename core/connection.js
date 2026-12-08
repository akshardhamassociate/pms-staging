// Live / offline / syncing state from a lightweight meta/app listener, browser online events and tracked writes.
import { doc, onSnapshot } from 'firebase/firestore';

const CACHE_GRACE_MS = 5000;
const RETRY_MS = 10000;

function browserOnlineEvents() {
  if (typeof window === 'undefined' || !window.addEventListener) return null;
  return {
    add: (name, fn) => window.addEventListener(name, fn),
    remove: (name, fn) => window.removeEventListener(name, fn),
    isOnline: () => (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine),
  };
}

/**
 * Pure state machine. subscribe(onMeta, onError) -> unsubscribe, where onMeta gets { fromCache, hasPendingWrites }.
 * Returns { isOnline(), trackWrite(promise), stop() }. cb fires only when the state changes.
 * Precedence: offline (navigator offline, or cache-only for more than 5 s) beats syncing, which beats live.
 * A listener error keeps the current state and re-subscribes once after 10 s.
 */
export function createConnectionTracker({
  subscribe, cb = () => {}, setTimeout: setT, clearTimeout: clearT, onlineEvents,
} = {}) {
  const setTimer = setT || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = clearT || ((id) => globalThis.clearTimeout(id));
  const events = onlineEvents === undefined ? browserOnlineEvents() : onlineEvents;
  const navOnline = () => (events ? events.isOnline() : true);

  let state = null;
  let lastMeta = null;
  let expired = false;
  let timer = null;
  let retryTimer = null;
  let unsubscribe = () => {};
  let pending = 0;
  let stopped = false;
  let lastKnownOnline = navOnline();

  const compute = () => {
    if (!navOnline()) return 'offline';
    if (!lastMeta) return expired ? 'offline' : (pending > 0 ? 'syncing' : null);
    if (lastMeta.fromCache && expired) return 'offline';
    if (pending > 0 || lastMeta.hasPendingWrites) return 'syncing';
    return 'live';
  };
  const update = () => {
    if (stopped) return;
    const next = compute();
    if (next && next !== state) {
      state = next;
      lastKnownOnline = next !== 'offline';
      cb(next);
    }
  };
  const clearGrace = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const startTimer = () => {
    clearGrace();
    expired = false;
    timer = setTimer(() => { timer = null; expired = true; update(); }, CACHE_GRACE_MS);
  };

  const onMeta = (meta) => {
    lastMeta = { fromCache: !!meta.fromCache, hasPendingWrites: !!meta.hasPendingWrites };
    if (!lastMeta.fromCache) { clearGrace(); expired = false; }
    else if (timer === null && !expired) startTimer(); // live -> cache: start the offline countdown
    update();
  };
  const connect = () => {
    retryTimer = null;
    unsubscribe = subscribe(onMeta, onError);
  };
  const onError = () => {
    if (stopped) return;
    try { unsubscribe(); } catch { /* ignore */ }
    unsubscribe = () => {};
    clearGrace(); // keep the current state: a dead listener says nothing about the connection
    expired = false;
    if (retryTimer === null) {
      retryTimer = setTimer(() => {
        if (stopped) return;
        startTimer();
        try { connect(); } catch { /* retried on the next error */ }
      }, RETRY_MS);
    }
  };
  const onOffline = () => update();
  const onOnline = () => { lastMeta = null; startTimer(); update(); };

  const stop = () => {
    stopped = true;
    clearGrace();
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
    if (events) { events.remove('online', onOnline); events.remove('offline', onOffline); }
    try { unsubscribe(); } catch { /* ignore */ }
  };

  startTimer();
  if (events) { events.add('online', onOnline); events.add('offline', onOffline); }
  if (subscribe) {
    try { connect(); } catch (err) { stop(); throw err; }
  }
  update(); // navigator already offline at start

  return {
    isOnline: () => lastKnownOnline,
    stop,
    trackWrite(promise) {
      pending += 1;
      let done = false;
      const settle = () => { if (!done) { done = true; pending -= 1; update(); } };
      Promise.resolve(promise).then(settle, settle);
      update();
      return promise;
    },
  };
}

let current = null;

/**
 * Starts watching the connection through the meta/app doc. Start it only after the signed-in user's profile is
 * active: meta/app is readable by active users only, and a denied listener is dead until it is retried.
 * options.subscribe / options.onlineEvents exist for tests.
 */
export function watchConnection(db, cb, options = {}) {
  if (current) { current.stop(); current = null; }
  const subscribe = options.subscribe || ((onMeta, onError) => onSnapshot(
    doc(db, 'meta', 'app'),
    { includeMetadataChanges: true },
    (snap) => onMeta(snap.metadata),
    onError,
  ));
  const tracker = createConnectionTracker({ cb, subscribe, onlineEvents: options.onlineEvents });
  current = tracker;
  return () => {
    tracker.stop();
    if (current === tracker) current = null;
  };
}

/** Wrap a Firestore write promise so the state shows 'syncing' until it settles. Returns the same promise. */
export function trackWrite(promise) {
  return current ? current.trackWrite(promise) : promise;
}

export function isOnline() {
  if (current) return current.isOnline();
  return typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true;
}

const ONLINE_POLL_MS = 3000;

/**
 * Watches whether transactions can run (spec 11): deps.isOnline (tests) or isOnline() above, re-checked on the
 * browser's online/offline events (at once and again right after, as the connection tracker may handle the same event
 * after this watch) and every 3 s (the connection state can change without a browser event, for example when the
 * server answers again). cb(online) runs on a change. Returns { online(), stop() }. Used by the internal panel and the
 * client pages (review actions, submit input).
 */
export function watchOnline(deps, cb) {
  const check = (deps && deps.isOnline) || isOnline;
  let online = !!check();
  let stopped = false;
  const update = () => {
    if (stopped) return;
    const next = !!check();
    if (next === online) return;
    online = next;
    cb(online);
  };
  const recheck = new Set();
  const onEvent = () => {
    update();
    const t = setTimeout(() => { recheck.delete(t); update(); }, 0);
    recheck.add(t);
  };
  const win = typeof window !== 'undefined' ? window : null;
  if (win) {
    win.addEventListener('online', onEvent);
    win.addEventListener('offline', onEvent);
  }
  const timer = setInterval(update, ONLINE_POLL_MS);
  return {
    online: () => online,
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const t of recheck) clearTimeout(t);
      recheck.clear();
      if (win) {
        win.removeEventListener('online', onEvent);
        win.removeEventListener('offline', onEvent);
      }
    },
  };
}
