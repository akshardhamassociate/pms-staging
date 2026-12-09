// App start-up wiring. All collaborators come in through deps so the order and the screens can be unit-tested.
import { isPlaceholderConfig } from './env.js';
import { APP_VERSION, createVersionWatcher, forcedReloadKey } from './version.js';
import { hasUnsavedWork } from '../ui/dom.js';
import { renderSignIn } from '../views/signin.js';
import { renderNoAccess } from '../views/noAccess.js';
import { renderSetupNotFinished } from '../views/setup.js';
import { renderAccountError } from '../views/accountError.js';
import { AuthMessageError, isEmailMismatch } from './auth.js';
import { reportError } from './errors.js';
import { createRouter } from './router.js';
import { h } from '../ui/dom.js';
import { prefersReducedMotion } from '../ui/motion.js';
import { renderShell } from '../ui/nav.js';
import { renderOverview } from '../views/overview.js';
import { renderWork } from '../views/work.js';
import { renderItem } from '../views/item.js';
import { renderInputs } from '../views/inputs.js';
import { renderActivity } from '../views/activity.js';
import { renderInternalItems } from '../views/internal/items.js';
import { renderItemEditor } from '../views/internal/itemEditor.js';
import { renderSendDocument } from '../views/internal/send.js';
import { renderInternalInputs } from '../views/internal/inputs.js';
import { renderPlaceholder } from '../views/placeholder.js';

const LOADING_HINT_MS = 10000;
// Mobile Login -> Overview (spec 9.2): sign-in fades out and moves up 16 px; the Overview fades in from 16 px below
// starting 250 ms later; 0.4 s each.
const LEAVE_MS = 400;
const ENTER_DONE_MS = 250 + 400;

// The signed-in views by route name. Each is render(main, deps) -> cleanup (cleanup.setProfile optional).
const VIEWS = {
  overview: renderOverview,
  work: renderWork,
  item: (main, deps) => renderItem(main, deps, deps.route.params.id),
  inputs: renderInputs,
  activity: renderActivity,
  // Internal panel (admin and internal roles only: the router never shows these routes to anyone else).
  internalItems: renderInternalItems,
  internalItem: (main, deps) => renderItemEditor(main, deps, deps.route.params.id === 'new' ? null : deps.route.params.id),
  internalInputs: renderInternalInputs,
  internalSend: renderSendDocument,
};

/**
 * The signed-in app: shell + router + the current view. Returns { shell, setProfile(profile), destroy() }.
 * A live profile change updates in place; a role change re-renders the current view (its data depends on the role).
 */
function mountApp(root, deps, { db, profile, onSignOut, drive }) {
  let current = profile;
  let route = null;
  let cleanupView = null;
  let router = null;

  const shell = renderShell(root, {
    profile,
    onNavigate: (hash) => router.navigate(hash),
    onSignOut,
    window: deps.win,
  });

  function renderRoute() {
    if (cleanupView) cleanupView();
    cleanupView = null;
    shell.setActive(route.name);
    if (Object.hasOwn(VIEWS, route.name)) {
      cleanupView = VIEWS[route.name](shell.main, {
        db,
        profile: current,
        drive,
        userEmail: String(current.email || '').toLowerCase(), // read at render time, so a profile change is picked up
        navigate: (hash) => router.navigate(hash),
        isMobile: shell.isMobile,
        onLayoutChange: shell.onLayoutChange,
        data: deps.data,
        now: deps.now,
        route,
      });
    } else {
      cleanupView = renderPlaceholder(shell.main, { title: 'Overview' }); // a route without a view (none today)
    }
  }

  let first = true;
  router = createRouter({
    window: deps.win,
    role: profile.role,
    onRoute: (next) => {
      route = next;
      renderRoute();
      // After a navigation (not the first render), move focus to the new page for keyboard and screen reader users.
      if (!first) shell.main.focus({ preventScroll: true });
      first = false;
    },
  });
  router.start();

  return {
    shell,
    setProfile(next) {
      const roleChanged = next.role !== current.role;
      current = next;
      shell.setProfile(next);
      if (roleChanged) {
        const before = route;
        router.setRole(next.role); // leaves an internal route for the overview when the new role may not see it
        if (route === before) renderRoute(); // same route: render it again for the new role
      } else if (cleanupView && cleanupView.setProfile) {
        cleanupView.setProfile(next);
      }
    },
    destroy() {
      router.stop();
      if (cleanupView) cleanupView();
      cleanupView = null;
      shell.destroy();
    },
  };
}

export async function boot(deps) {
  const { root } = deps;
  deps = { ...deps, win: deps.window || globalThis.window };
  const env = deps.getEnv(deps.location);
  const noop = { stop() {} };

  if (env.name !== 'local' && isPlaceholderConfig(env.firebaseConfig)) {
    renderSetupNotFinished(root, env.name);
    return noop;
  }

  // Google Drive upload: one wrapper per boot. Unavailable (null or placeholder config) means no Upload button.
  const drive = deps.createDrive(env.drive);
  const { db, auth } = deps.initFirebase(env);
  deps.configureErrorReporting({
    db,
    getUserEmail: () => {
      const email = auth.currentUser && auth.currentUser.email;
      return email ? String(email).toLowerCase() : null;
    },
    appVersion: APP_VERSION,
    getView: () => deps.location.hash || '#/',
  });
  const removeHandlers = deps.installGlobalHandlers();
  // The service worker never blocks the app: any failure only means the app is not cached.
  if (deps.registerServiceWorker) {
    try { deps.registerServiceWorker(env); } catch { /* ignore */ }
  }

  const setT = deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT = deps.clearTimeout || ((id) => globalThis.clearTimeout(id));
  let loadingTimer = null;
  const clearLoading = () => { if (loadingTimer !== null) { clearT(loadingTimer); loadingTimer = null; } };
  // No spinner longer than 10 seconds without a message (spec 12.4): keep waiting, but say so.
  let screen = 'loading'; // what root shows: loading, signin, no_access, error, app
  const showLoading = () => {
    screen = 'loading';
    clearLoading();
    root.textContent = 'Loading';
    loadingTimer = setT(() => {
      loadingTimer = null;
      root.replaceChildren(h('p', null, 'Loading'), h('p', { class: 'mu', role: 'status' }, 'Still connecting. Check your internet connection.'));
    }, LOADING_HINT_MS);
  };

  let pendingMessage = '';
  let signInView = null;
  const showSignIn = () => {
    screen = 'signin';
    clearLoading();
    signInView = renderSignIn(root, {
      onGoogle: () => deps.signInWithGoogle(auth),
      onEmail: (email) => deps.sendEmailLink(auth, email, env.basePath),
      window: deps.win,
    });
    if (pendingMessage) { signInView.showError(pendingMessage); pendingMessage = ''; }
    return signInView;
  };

  showLoading();
  // D28: a link opened with the wrong email shows the confirm-email field again, with the message, until the right
  // email is entered (auth.js forgets the wrong stored email, so the next attempt asks). An attempt that did not ask
  // (other than the first, which may have used a stored email) ends the loop, so it can never spin.
  let message = '';
  for (let attempt = 0; ; attempt += 1) {
    let asked = false;
    const askEmail = () => {
      asked = true;
      const view = showSignIn();
      const answer = view.askEmail();
      if (message) view.showError(message);
      return answer;
    };
    try {
      // basePath: live and staging share one origin, so each keeps its own stored email.
      await deps.completeEmailLinkSignIn(auth, deps.location.href, { askEmail, basePath: env.basePath });
      break;
    } catch (err) {
      if (isEmailMismatch(err) && (attempt === 0 || asked)) {
        message = err.message;
        continue;
      }
      pendingMessage = err instanceof AuthMessageError ? err.message : 'Something went wrong. Please try again.';
      break;
    }
  }

  let stopConnection = null;
  const stopConnectionWatch = () => { if (stopConnection) { stopConnection(); stopConnection = null; } };
  // Sign out, then (final review item 5) clear this device's Firestore cache and reload, so a fresh app instance starts
  // with nothing of the last user's data. A failed sign-out changes nothing; it is reported, as before (it used to reach
  // the global unhandled-rejection handler).
  const signOut = async () => {
    try {
      await deps.signOutUser(auth);
    } catch (err) {
      reportError(err, { view: 'sign out' });
      return;
    }
    if (!deps.clearLocalCache) return;
    await deps.clearLocalCache(db);
    if (deps.reload) deps.reload();
    else deps.win.location.reload();
  };

  // New-version check (spec 12.8): meta/app is readable by active users only, so it runs while the session is ready.
  let versionWatcher = null;
  const stopVersionWatch = () => { if (versionWatcher) { versionWatcher.stop(); versionWatcher = null; } };
  const sessionStore = () => {
    if (deps.sessionStorage !== undefined) return deps.sessionStorage;
    try { return deps.win.sessionStorage || null; } catch { return null; } // can throw when storage is blocked
  };
  const startVersionWatch = () => {
    if (versionWatcher || !deps.readVersion) return;
    const update = () => (deps.applyUpdate ? deps.applyUpdate() : deps.win.location.reload());
    // Without forceUpdate (no service worker module): the same contract with a plain reload.
    const plainForce = ({ canProceed, commit, onBlocked }) => {
      if (!canProceed()) return 'deferred';
      if (commit()) deps.win.location.reload();
      else onBlocked();
      return 'started';
    };
    const page = () => (deps.win && deps.win.document) || globalThis.document;
    versionWatcher = createVersionWatcher({
      read: () => deps.readVersion(db),
      document: deps.document || deps.win.document,
      storage: sessionStore(),
      key: forcedReloadKey(env.basePath), // live and staging share one origin, so one key each
      // A form holding unsaved text (data-unsaved="true") is never reloaded over: the bar asks to save first.
      hasUnsavedWork: () => hasUnsavedWork(page()),
      onUpdate: ({ required } = {}) => { if (app) app.shell.showUpdate({ onRefresh: update, required }); },
      onForce: (ctl) => (deps.forceUpdate ? deps.forceUpdate(ctl) : plainForce(ctl)),
      onNewVersion: () => { if (deps.prepareUpdate) deps.prepareUpdate(); },
    });
  };

  let app = null;
  let transition = null; // { leave, appEl, timers }
  const endTransition = () => {
    if (!transition) return;
    for (const t of transition.timers) clearT(t);
    transition.leave.remove();
    transition.appEl.classList.remove('app-enter');
    transition = null;
  };
  // Only right after the sign-in screen, on mobile, without reduced motion; otherwise the swap is instant.
  const startTransition = (leavingNodes) => {
    const appEl = root.querySelector('.app');
    if (!appEl || !leavingNodes.length || !app.shell.isMobile() || prefersReducedMotion()) return;
    const leave = h('div', { class: 'auth-leave', 'aria-hidden': 'true', inert: true }, leavingNodes);
    root.appendChild(leave);
    appEl.classList.add('app-enter');
    transition = { leave, appEl, timers: [] };
    transition.timers.push(setT(() => leave.remove(), LEAVE_MS));
    transition.timers.push(setT(() => { appEl.classList.remove('app-enter'); transition = null; }, ENTER_DONE_MS));
  };
  const unmountApp = () => {
    endTransition();
    if (app) { app.destroy(); app = null; }
  };

  const unsubscribeSession = deps.watchSession(auth, db, (s) => {
    if (s.state !== 'ready') {
      stopVersionWatch();
      stopConnectionWatch();
      unmountApp(); // view cleanup and router stop before anything else is drawn
    }
    if (s.state !== 'loading') clearLoading();
    if (s.state === 'loading') showLoading();
    else if (s.state === 'signed_out') showSignIn();
    else if (s.state === 'no_access') { screen = 'no_access'; renderNoAccess(root, { onSignOut: showSignIn }); }
    else if (s.state === 'error') { screen = 'error'; renderAccountError(root, { onRetry: s.retry }); }
    else if (s.state === 'ready') {
      const profile = { ...(s.profile || {}) };
      if (!profile.email && s.user && s.user.email) profile.email = s.user.email;
      if (app) app.setProfile(profile);
      else {
        const leavingNodes = screen === 'signin' ? [...root.childNodes] : [];
        app = mountApp(root, deps, { db, profile, onSignOut: signOut, drive });
        screen = 'app';
        startTransition(leavingNodes);
      }
      // meta/app is readable by active users only, so the connection listener starts here (after the shell exists,
      // so the first state reaches the pill).
      if (!stopConnection) stopConnection = deps.watchConnection(db, (state) => { if (app) app.shell.setConnection(state); });
      startVersionWatch();
    }
  });

  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribeSession();
      clearLoading();
      stopVersionWatch();
      stopConnectionWatch();
      unmountApp();
      removeHandlers();
    },
  };
}
