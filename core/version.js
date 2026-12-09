// App version and the new-version check (spec 12.8). meta/app holds latestAppVersion and minAppVersion; the deploy
// steps (spec 16) bump APP_VERSION here and in sw.js, then raise meta/app.latestAppVersion after the deploy.
import { doc as firestoreDoc, getDoc as firestoreGetDoc } from 'firebase/firestore';

export const APP_VERSION = '1.2.0';
export const VERSION_CHECK_GAP_MS = 60000;
export const FORCED_RELOAD_KEY = 'pms.forcedReload';

/** The sessionStorage key of the forced-reload guard for one app (live and staging share an origin). */
export const forcedReloadKey = (basePath) => `${FORCED_RELOAD_KEY}:${basePath}`;

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

const isVersion = (v) => typeof v === 'string' && VERSION_RE.test(v);
const parse = (v) => (isVersion(v) ? VERSION_RE.exec(v).slice(1).map(Number) : [0, 0, 0]);

/** Numeric MAJOR.MINOR.PATCH comparison: -1, 0 or 1. A malformed version compares as 0.0.0. */
export function compareVersions(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (x[i] > y[i]) return 1;
    if (x[i] < y[i]) return -1;
  }
  return 0;
}

/**
 * Reads meta/app and compares it with this app's version.
 * -> { status: 'ok' | 'update_available' | 'force', latestAppVersion, minAppVersion } (malformed values are null).
 * A missing doc, missing or malformed fields and any read error give 'ok': the check never blocks the app.
 */
export async function readVersion(db, { getDoc = firestoreGetDoc, doc = firestoreDoc, appVersion = APP_VERSION } = {}) {
  let data = null;
  try {
    const snap = await getDoc(doc(db, 'meta', 'app'));
    data = snap && snap.exists() ? snap.data() : null;
  } catch {
    data = null; // offline, denied or anything else: never in the user's way
  }
  const latest = data && isVersion(data.latestAppVersion) ? data.latestAppVersion : null;
  const min = data && isVersion(data.minAppVersion) ? data.minAppVersion : null;
  let status = 'ok';
  if (min && compareVersions(appVersion, min) < 0) status = 'force';
  else if (latest && compareVersions(appVersion, latest) < 0) status = 'update_available';
  return { status, latestAppVersion: latest, minAppVersion: min };
}

/** 'ok' | 'update_available' | 'force' (see readVersion). */
export async function checkVersion(db, options) {
  return (await readVersion(db, options)).status;
}

function readKey(storage, key) {
  try { return { ok: true, value: storage.getItem(key) }; } catch { return { ok: false }; }
}

function writeKey(storage, key, value) {
  try { storage.setItem(key, value); return true; } catch { return false; }
}

/**
 * Runs the check now and again whenever the page becomes visible, at most once per 60 s.
 * read() -> Promise<readVersion result>. onUpdate({ required }): show the new-version bar (required: the forced
 * update is waiting for unsaved work). onNewVersion(): optional, called whenever a newer version is seen (lets the
 * service worker fetch it early).
 * onForce({ canProceed(), commit(), onBlocked() }) -> 'started' | 'deferred' (normally serviceWorker.forceUpdate):
 * it waits for the new worker, asks canProceed() (false when unsaved work appeared or the watcher stopped), and calls
 * commit() immediately before the reload; commit() writes the guard (`key` in storage = the minAppVersion) and
 * returns false when it cannot, and then onBlocked() shows the bar instead of reloading.
 * A forced reload happens once per minAppVersion; if the app is still too old after it, or storage cannot be used,
 * the bar is shown instead, so it can never loop. While a form holds unsaved work (hasUnsavedWork()), there is no
 * forced reload: the bar says to save first, and the next check tries again.
 * Returns { stop() }.
 */
export function createVersionWatcher({
  read, document: doc, storage = null, key = FORCED_RELOAD_KEY, now = () => Date.now(), onUpdate = () => {},
  onForce = () => {}, onNewVersion = () => {}, hasUnsavedWork = () => false,
}) {
  let stopped = false;
  let inFlight = false;
  let forcing = false;
  let lastCheck = -Infinity;

  const busy = () => {
    try { return !!hasUnsavedWork(); } catch { return false; }
  };
  const show = (required) => { if (!stopped) onUpdate({ required }); };

  function force(min) {
    if (busy()) {
      show(true);
      return;
    }
    forcing = true;
    let outcome;
    try {
      outcome = Promise.resolve(onForce({
        canProceed: () => !stopped && !busy(),
        commit: () => writeKey(storage, key, min),
        onBlocked: () => show(false),
      }));
    } catch {
      outcome = Promise.resolve('blocked');
    }
    outcome.then((r) => {
      if (r === 'deferred') {
        forcing = false; // nothing was written: the next check tries again
        show(true);
      } else if (r === 'blocked') show(false);
    }, () => show(false));
  }

  const handle = (result) => {
    const status = result && result.status;
    if (status !== 'update_available' && status !== 'force') return;
    try { onNewVersion(); } catch { /* optional */ }
    if (status === 'force' && storage) {
      if (forcing) return; // a forced update is already under way
      const before = readKey(storage, key);
      const min = String(result.minAppVersion);
      if (before.ok && before.value !== min) {
        force(min);
        return;
      }
    }
    show(false);
  };

  const check = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    lastCheck = now();
    let result = null;
    try { result = await read(); } catch { result = null; }
    inFlight = false;
    if (!stopped) handle(result);
  };

  const onVisibility = () => {
    if (!doc || doc.visibilityState !== 'visible') return;
    if (now() - lastCheck < VERSION_CHECK_GAP_MS) return;
    check();
  };

  if (doc) doc.addEventListener('visibilitychange', onVisibility);
  check();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (doc) doc.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
