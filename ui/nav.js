// Signed-in app shell: espresso top bar with the nav on desktop; under 720 px a compact header and a bottom tab bar.
// Holds the connection pill, the account menu and the toast container. Views render into `main`.
import { h, placeChildren } from './dom.js';
import { initToasts } from './toast.js';

const MOBILE_MAX = 720; // window.innerWidth below this is mobile
const OFFLINE_BANNER_MS = 3000; // the offline banner waits this long, so a short blip shows only in the pill

const TABS = [
  { key: 'overview', label: 'Overview', hash: '#/overview', icon: 'ti-home' },
  { key: 'work', label: 'Work', hash: '#/work', icon: 'ti-layout-kanban' },
  { key: 'inputs', label: 'Inputs', hash: '#/inputs', icon: 'ti-inbox' },
  { key: 'activity', label: 'Activity', hash: '#/activity', icon: 'ti-activity' },
];
const INTERNAL_TAB = { key: 'internal', label: 'Internal', hash: '#/internal/items' };

// Route name -> the tab that owns it.
const TAB_OF = {
  overview: 'overview',
  work: 'work',
  item: 'work',
  inputs: 'inputs',
  activity: 'activity',
  internalItems: 'internal',
  internalItem: 'internal',
  internalInputs: 'internal',
  internalSend: 'internal',
};

const CONNECTION = {
  connecting: { text: 'Connecting', cls: 'conn-connecting' },
  live: { text: 'Live', cls: 'conn-live', dot: true },
  offline: { text: 'Offline, changes will sync', cls: 'conn-offline' },
  syncing: { text: 'Syncing', cls: 'conn-syncing' },
};

const isInternal = (profile) => !!profile && (profile.role === 'admin' || profile.role === 'internal');

function initialsOf(profile) {
  if (profile && typeof profile.initials === 'string' && profile.initials.trim()) return profile.initials.trim().slice(0, 3);
  const words = String((profile && profile.name) || '').trim().split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((w) => w[0].toUpperCase()).join('');
}

const logo = () => h('div', { class: 'tb-logo', 'aria-hidden': 'true' }, h('i', { class: 'ti ti-building' }));

/**
 * renderShell(root, { profile, onNavigate(hash), onSignOut(), window })
 *   -> { main, setConnection(state), setActive(routeName), setProfile(profile), showUpdate({ onRefresh, required }), isMobile(),
 *        onLayoutChange(cb), destroy() }
 */
export function renderShell(root, { profile, onNavigate, onSignOut, window: win = globalThis.window } = {}) {
  let current = profile;
  let active = null; // tab key
  let connection = 'connecting';
  let mobile = win.innerWidth < MOBILE_MAX;
  let destroyed = false;
  const layoutListeners = new Set();

  // A plain click goes through onNavigate (the router); modified clicks keep the browser default (new tab).
  const navClick = (hash, after) => (e) => {
    if (e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (after) after();
    if (onNavigate) onNavigate(hash);
  };

  // ------------------------------------------------------------ connection pill
  const pill = h('span', { class: 'conn', role: 'status' });
  function renderPill() {
    const c = CONNECTION[connection] || CONNECTION.connecting;
    pill.className = `conn ${c.cls}`;
    pill.replaceChildren(...(c.dot ? [h('span', { class: 'ld', 'aria-hidden': 'true' })] : []), c.text);
  }

  // ------------------------------------------------------------ bars under the top bar / header
  // The new-version bar (persistent, not dismissible) and the offline banner (after 3 s offline). Both sit in the
  // page flow under the header, so they never cover the mobile tab bar or the toasts.
  // A persistent polite live region, present from the start, so a bar inserted into it is announced reliably.
  const bars = h('div', { class: 'app-bars', 'aria-live': 'polite' });
  let updateBar = null;
  let offlineBar = null;
  let offlineTimer = null;
  const clearOfflineTimer = () => { if (offlineTimer !== null) { clearTimeout(offlineTimer); offlineTimer = null; } };
  const renderBars = () => placeChildren(bars, [updateBar, offlineBar].filter(Boolean));

  function syncOfflineBanner() {
    if (connection !== 'offline') {
      clearOfflineTimer();
      if (offlineBar) { offlineBar = null; renderBars(); }
      return;
    }
    if (offlineBar || offlineTimer !== null) return;
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      if (destroyed || connection !== 'offline') return;
      offlineBar = h('p', { class: 'bar bar-offline', role: 'status' },
        "You're offline. You can keep reading; changes will sync when you're back.");
      renderBars();
    }, OFFLINE_BANNER_MS);
  }

  const UPDATE_TEXT = 'A new version is ready.';
  const REQUIRED_TEXT = 'A required update is ready. Save your work, then refresh.';
  let updateText = null;

  // required: the app is below the minimum version but a form holds unsaved work, so it was not reloaded. Once
  // required, the bar stays required.
  function showUpdate({ onRefresh, required = false } = {}) {
    if (destroyed) return;
    if (updateBar) {
      if (required) updateText.textContent = REQUIRED_TEXT;
      return;
    }
    let used = false;
    const refresh = h('button', { type: 'button', class: 'btn bp' }, 'Refresh');
    refresh.addEventListener('click', () => {
      if (used) return; // one reload is enough; a second click must not start another
      used = true;
      refresh.setAttribute('aria-disabled', 'true');
      if (onRefresh) onRefresh();
    });
    updateText = h('span', null, required ? REQUIRED_TEXT : UPDATE_TEXT);
    updateBar = h('div', { class: 'bar bar-update', role: 'status' }, updateText, refresh);
    renderBars();
  }

  // ------------------------------------------------------------ account menu
  const menuId = `acct-menu-${Math.random().toString(36).slice(2, 8)}`;
  const accountBtn = h('button', {
    type: 'button', class: 'acct-btn', 'aria-label': 'Account menu', 'aria-expanded': 'false',
  });
  const account = h('div', { class: 'acct' }, accountBtn);
  let menu = null;
  // The menu's parts are kept, so an open menu can be refreshed in place (setProfile).
  const menuName = h('p', { class: 'acct-name' });
  const menuEmail = h('p', { class: 'acct-email mu' });
  const menuInternal = h('a', {
    class: 'acct-item', href: INTERNAL_TAB.hash, onclick: navClick(INTERNAL_TAB.hash, () => closeMenu()),
  }, 'Internal panel');
  const menuSignOut = h('button', {
    type: 'button', class: 'acct-item', onclick: () => { closeMenu(); if (onSignOut) onSignOut(); },
  }, 'Sign out');

  function fillMenu() {
    if (!menu) return;
    menuName.textContent = String((current && current.name) || '');
    menuEmail.textContent = String((current && current.email) || '');
    const internal = mobile && isInternal(current) ? menuInternal : null;
    placeChildren(menu, [menuName, menuEmail, internal, menuSignOut].filter(Boolean));
  }

  function closeMenu({ focus = false } = {}) {
    if (!menu) return;
    menu.remove();
    menu = null;
    accountBtn.setAttribute('aria-expanded', 'false');
    accountBtn.removeAttribute('aria-controls'); // only while the menu is in the DOM
    document.removeEventListener('keydown', onMenuKey);
    document.removeEventListener('click', onOutsideClick, true);
    if (focus) accountBtn.focus();
  }

  function onMenuKey(e) {
    if (e.key === 'Escape') closeMenu({ focus: true });
  }

  function onOutsideClick(e) {
    if (account.contains(e.target)) return;
    // Focus goes back to the button unless the click put it somewhere else.
    const a = document.activeElement;
    const lost = !a || a === document.body || (menu && menu.contains(a));
    closeMenu({ focus: lost });
  }

  // Tabbing out of the menu closes it. A focusout with no new target (a click on plain text) is left to the
  // outside-click handler.
  function onMenuFocusOut(e) {
    if (e.relatedTarget && !account.contains(e.relatedTarget)) closeMenu();
  }

  function openMenu() {
    menu = h('div', { class: 'acct-menu fi', id: menuId });
    menu.addEventListener('focusout', onMenuFocusOut);
    fillMenu();
    account.appendChild(menu);
    accountBtn.setAttribute('aria-expanded', 'true');
    accountBtn.setAttribute('aria-controls', menuId);
    document.addEventListener('keydown', onMenuKey);
    document.addEventListener('click', onOutsideClick, true);
  }

  accountBtn.addEventListener('click', () => { if (menu) closeMenu(); else openMenu(); });

  function renderAccount() {
    accountBtn.textContent = initialsOf(current);
  }

  // ------------------------------------------------------------ nav
  const tabsFor = () => (isInternal(current) ? [...TABS, INTERNAL_TAB] : TABS);
  let navLinks = []; // { key, el }

  function link(tab, cls, content) {
    const el = h('a', { class: cls, href: tab.hash, onclick: navClick(tab.hash) }, content);
    navLinks.push({ key: tab.key, el });
    return el;
  }

  function markActive() {
    for (const { key, el } of navLinks) {
      if (key === active) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    }
  }

  // ------------------------------------------------------------ layout
  const toasts = h('div', { class: 'toasts' });
  const main = h('main', { class: 'app-main', id: 'main', tabindex: '-1' });
  const app = h('div', { class: 'app' });

  function build() {
    // Nodes that move or are rebuilt lose keyboard focus: remember where it was and put it back afterwards.
    const a = document.activeElement;
    const focusAccount = !!a && account.contains(a);
    const focusedLink = navLinks.find((l) => l.el === a);
    closeMenu();
    navLinks = [];
    let header;
    let tabbar = null;
    if (mobile) {
      header = h('header', { class: 'mh' }, logo(), h('div', { class: 'mh-right' }, pill, account));
      tabbar = h('nav', { class: 'tabbar', 'aria-label': 'Main' },
        TABS.map((t) => link(t, 'tab', [
          h('i', { class: `ti ${t.icon}`, 'aria-hidden': 'true' }),
          h('span', { class: 'tab-l' }, t.label)])));
    } else {
      header = h('header', { class: 'tb' },
        h('div', { class: 'tb-brand' }, logo(),
          h('div', null,
            h('p', { class: 'disp tb-name' }, 'AI-Enabled Office'),
            h('p', { class: 'tb-phase' }, 'Phase 1: Marketing'))),
        h('nav', { class: 'tb-nav', 'aria-label': 'Main' }, tabsFor().map((t) => link(t, 'tb-link', t.label))),
        h('div', { class: 'tb-right' }, pill, account));
    }
    app.className = mobile ? 'app app-m' : 'app';
    // main and the toast container stay where they are, so a focused element inside main keeps its focus.
    placeChildren(app, [header, bars, toasts, main, tabbar].filter(Boolean));
    markActive();
    if (focusAccount) {
      accountBtn.focus();
    } else if (focusedLink) {
      const again = navLinks.find((l) => l.key === focusedLink.key);
      if (again) again.el.focus();
      else accountBtn.focus();
    }
  }

  function onResize() {
    const next = win.innerWidth < MOBILE_MAX;
    if (next === mobile) return;
    mobile = next;
    build();
    for (const cb of [...layoutListeners]) cb(mobile);
  }

  renderPill();
  renderAccount();
  build();
  root.replaceChildren(app);
  initToasts(toasts);
  win.addEventListener('resize', onResize);

  return {
    main,
    setConnection(state) {
      connection = Object.hasOwn(CONNECTION, state) ? state : 'connecting';
      renderPill();
      syncOfflineBanner();
    },
    setActive(routeName) {
      active = TAB_OF[routeName] || null;
      markActive();
    },
    setProfile(next) {
      const navChanged = isInternal(next) !== isInternal(current);
      current = next;
      renderAccount();
      if (navChanged && !mobile) build(); // the desktop nav gains or loses Internal
      fillMenu(); // an open menu shows the new name, email and Internal panel entry
    },
    showUpdate,
    isMobile: () => mobile,
    onLayoutChange(cb) {
      layoutListeners.add(cb);
      return () => layoutListeners.delete(cb);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearOfflineTimer();
      closeMenu();
      layoutListeners.clear();
      win.removeEventListener('resize', onResize);
      app.remove();
    },
  };
}
