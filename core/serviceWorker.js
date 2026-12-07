// Service worker registration and the Refresh step of the new-version bar. Never blocks the app: every failure here
// is ignored (it only means the app is not cached, or a plain reload is used).

const SKIP_WAITING_FALLBACK_MS = 3000;
export const FORCE_WAIT_MS = 10000; // a forced update waits this long for the new service worker

const swOf = (nav) => (nav && nav.serviceWorker ? nav.serviceWorker : null);

/**
 * Registers <basePath>sw.js with scope basePath after the page has loaded. Local runs (dev, emulators) stay uncached
 * unless the URL has ?sw=1; a worker left behind by such a run is removed. Returns true when registration is set up.
 */
export function registerServiceWorker(env, {
  navigator: nav = globalThis.navigator,
  location: loc = globalThis.location,
  window: win = globalThis.window,
  document: doc = globalThis.document,
} = {}) {
  const sw = swOf(nav);
  if (!sw || typeof sw.register !== 'function') return false;

  let wanted = true;
  if (env.name === 'local') {
    try { wanted = new URLSearchParams((loc && loc.search) || '').get('sw') === '1'; } catch { wanted = false; }
  }
  if (!wanted) {
    try {
      Promise.resolve(sw.getRegistrations ? sw.getRegistrations() : [])
        .then((list) => Promise.all((list || []).map((r) => r.unregister())))
        .catch(() => {});
    } catch { /* ignore */ }
    return false;
  }

  const register = () => {
    try {
      Promise.resolve(sw.register(`${env.basePath}sw.js`, { scope: env.basePath })).catch(() => {});
    } catch { /* ignore */ }
  };
  if (!doc || doc.readyState === 'complete' || !win) register();
  else win.addEventListener('load', register, { once: true });
  return true;
}

async function registrationOf(sw) {
  if (!sw || typeof sw.getRegistration !== 'function') return null;
  try { return (await sw.getRegistration()) || null; } catch { return null; }
}

/** Asks the browser to look for a new sw.js now, so the new version is usually waiting by the time Refresh is used. */
export async function prepareUpdate({ serviceWorker = swOf(globalThis.navigator) } = {}) {
  const reg = await registrationOf(serviceWorker);
  if (!reg || typeof reg.update !== 'function') return;
  try { await reg.update(); } catch { /* offline or not allowed: Refresh still reloads */ }
}

// Moves the page to the waiting worker: tell it to take over, then reload when it does (or after 3 s at most).
function switchTo(serviceWorker, waiting, reload, setT) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    serviceWorker.removeEventListener('controllerchange', finish);
    reload();
  };
  serviceWorker.addEventListener('controllerchange', finish);
  setT(finish, SKIP_WAITING_FALLBACK_MS);
  try { waiting.postMessage('skipWaiting'); } catch { finish(); }
}

/**
 * The Refresh button. With a waiting service worker: tell it to take over, then reload when it does (or after 3 s at
 * most). Otherwise: reload now.
 */
export async function applyUpdate({
  serviceWorker = swOf(globalThis.navigator),
  reload = () => globalThis.location.reload(),
  setTimeout: setT = (fn, ms) => globalThis.setTimeout(fn, ms),
} = {}) {
  const reg = await registrationOf(serviceWorker);
  const waiting = reg && reg.waiting;
  if (!waiting) {
    reload();
    return;
  }
  switchTo(serviceWorker, waiting, reload, setT);
}

const on = (target, type, fn) => { if (target && typeof target.addEventListener === 'function') target.addEventListener(type, fn); };
const off = (target, type, fn) => { if (target && typeof target.removeEventListener === 'function') target.removeEventListener(type, fn); };

// Asks the browser for the new sw.js and resolves once it is installed and waiting (true), or when no new worker is
// coming (false: nothing new, the update failed, or the install failed), or after `ms` at most (true only if one is
// waiting by then). Listeners and the timer are always removed.
function waitForNewWorker(reg, ms, setT, clearT) {
  return new Promise((resolve) => {
    if (reg.waiting) {
      resolve(true);
      return;
    }
    let done = false;
    let timer = null;
    const watched = new Set();
    const finish = (found) => {
      if (done) return;
      done = true;
      if (timer !== null) clearT(timer);
      off(reg, 'updatefound', onFound);
      for (const w of watched) off(w, 'statechange', onState);
      resolve(found);
    };
    function onState() {
      if (reg.waiting) finish(true);
      else if (!reg.installing) finish(false); // the install failed (redundant): nothing will be waiting
    }
    const watch = (w) => {
      if (!w || watched.has(w)) return;
      watched.add(w);
      on(w, 'statechange', onState);
    };
    function onFound() { watch(reg.installing); }

    on(reg, 'updatefound', onFound);
    watch(reg.installing);
    timer = setT(() => finish(!!reg.waiting), ms);
    let asked;
    try { asked = Promise.resolve(reg.update()); } catch (e) { asked = Promise.reject(e); }
    const settled = () => {
      if (reg.waiting) finish(true);
      else if (reg.installing) watch(reg.installing); // installing now: wait for it (bounded by the timer)
      else finish(false);
    };
    asked.then(settled, settled);
  });
}

/**
 * The forced update (the app is below minAppVersion). A plain reload would usually be wasted: the old worker would
 * serve the old cached modules again. So: ask for the new sw.js and wait (10 s at most) until it is installed and
 * waiting; then, unless canProceed() now says no (unsaved work: 'deferred', nothing written), switch to it like
 * Refresh does. commit() runs immediately before the actual reload (it writes the reload guard); when it returns false
 * (or throws) there is no reload, onBlocked() is called instead. No registration, no new worker or the 10 s passed:
 * the same guarded reload without switching. -> 'started' | 'deferred'.
 */
export async function forceUpdate({
  canProceed = () => true,
  commit = () => true,
  onBlocked = () => {},
  serviceWorker = swOf(globalThis.navigator),
  reload = () => globalThis.location.reload(),
  setTimeout: setT = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearT = (id) => globalThis.clearTimeout(id),
  waitMs = FORCE_WAIT_MS,
} = {}) {
  const reg = await registrationOf(serviceWorker);
  if (reg) await waitForNewWorker(reg, waitMs, setT, clearT);
  if (!canProceed()) return 'deferred';
  const guarded = () => {
    let ok = false;
    try { ok = commit() === true; } catch { ok = false; }
    if (ok) reload();
    else onBlocked();
  };
  const waiting = reg && reg.waiting;
  if (waiting) switchTo(serviceWorker, waiting, guarded, setT);
  else guarded();
  return 'started';
}
