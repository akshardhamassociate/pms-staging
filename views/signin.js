// Sign-in screen. Handlers: onGoogle() and onEmail(email) return promises; a rejection's message is shown to the
// user (only an AuthMessageError's message is shown; a quiet resolve means "nothing to show", for example a closed popup).
import { h } from '../ui/dom.js';
import { AuthMessageError } from '../core/auth.js';
import { authFrame } from './authShell.js';

const GENERIC = "Couldn't sign in. Check your connection and try again.";
// Only curated messages reach the screen; any other error gets the generic copy.
const messageOf = (err) => (err instanceof AuthMessageError ? err.message : GENERIC);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Final review item 12: a popup that never opened leaves "Signing you in" forever (spec 12.4: no spinner longer than
// 10 seconds without a message), so after 10 s a hint says what to do, with a way back to the sign-in buttons.
const GOOGLE_HINT_MS = 10000;
const GOOGLE_HINT = 'Still waiting for Google. If no window opened, allow pop-ups for this site and try again.';
const IOS_RE = /iPhone|iPad|iPod/;

/**
 * True when running as an app installed to the home screen of an iPhone or iPad (spec 14, D30): there an email link
 * opens in Safari, not in the app, so Google sign-in is the way in.
 */
export function isInstalledIosApp(win) {
  const nav = (win && win.navigator) || {};
  if (nav.standalone === true) return true; // Safari-only flag, set only for a home-screen app
  const ios = IOS_RE.test(String(nav.userAgent || ''));
  if (!ios || !win || typeof win.matchMedia !== 'function') return false;
  try { return !!win.matchMedia('(display-mode: standalone)').matches; } catch { return false; }
}
const INVALID = 'Enter a valid email address';

/** Returns { showError(message), askEmail() -> Promise<string> }. `window` is optional (the installed-iPhone hint). */
export function renderSignIn(root, { onGoogle, onEmail, window: win = globalThis.window }) {
  const iosApp = isInstalledIosApp(win);
  let googleBusy = false;
  let emailBusy = false;

  const errorEl = h('p', { class: 'auth-msg auth-error', role: 'alert', 'data-testid': 'error' });
  const showError = (message) => { errorEl.textContent = message || ''; };

  const googleIcon = () => h('i', { class: 'ti ti-brand-google', 'aria-hidden': 'true' });
  const googleLabel = h('span', null, 'Continue with Google');
  const googleBtn = h('button', { type: 'button', class: 'auth-btn auth-btn-white', 'data-testid': 'google' }, googleIcon(), googleLabel);
  let attempt = 0; // the current Google attempt; an older one that ends later leaves the screen alone
  let hintTimer = null;
  const backBtn = h('button', { type: 'button', class: 'auth-link' }, 'Back to sign-in');
  const googleHint = h('div', { class: 'auth-msg auth-hint mu', role: 'status', 'data-testid': 'google-hint' },
    h('p', null, GOOGLE_HINT), backBtn);
  const stopHint = () => {
    if (hintTimer !== null) { clearTimeout(hintTimer); hintTimer = null; }
    googleHint.remove();
  };
  const resetGoogle = () => {
    stopHint();
    googleBusy = false;
    googleBtn.removeAttribute('aria-busy');
    googleBtn.replaceChildren(googleIcon(), h('span', null, 'Continue with Google'));
  };
  backBtn.addEventListener('click', () => {
    attempt += 1; // the waiting attempt no longer owns the button (a late success still signs the user in)
    resetGoogle();
    googleBtn.focus();
  });
  googleBtn.addEventListener('click', async () => {
    if (googleBusy) return;
    googleBusy = true;
    const mine = ++attempt;
    showError('');
    googleBtn.setAttribute('aria-busy', 'true');
    googleBtn.replaceChildren(h('i', { class: 'ti ti-loader-2 spin', 'aria-hidden': 'true' }), h('span', null, 'Signing you in'));
    hintTimer = setTimeout(() => {
      hintTimer = null;
      if (mine === attempt && googleBusy && googleBtn.isConnected) googleBtn.after(googleHint);
    }, GOOGLE_HINT_MS);
    try {
      await onGoogle();
    } catch (err) {
      if (mine === attempt) showError(messageOf(err));
    } finally {
      if (mine === attempt) resetGoogle();
    }
  });

  const body = h('div', { class: 'auth-body' });

  // One email form: used for the sign-in link and for confirming the email when a link is opened on a new device.
  function emailForm({ label, onValid }) {
    const input = h('input', { type: 'email', 'aria-label': 'Email', placeholder: 'name@company.com', autocomplete: 'email', class: 'auth-input' });
    const button = h('button', { type: 'submit', class: 'auth-btn auth-btn-line' }, label);
    const form = h('form', { novalidate: true, class: 'auth-form' }, input, errorEl, button);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (emailBusy) return;
      const value = input.value.trim();
      if (!EMAIL_RE.test(value)) { showError(INVALID); return; }
      showError('');
      emailBusy = true;
      button.textContent = 'Sending';
      Promise.resolve(onValid(value)).finally(() => { emailBusy = false; button.textContent = label; });
    });
    return form;
  }

  function showMain() {
    body.replaceChildren(...[
      googleBtn,
      iosApp ? h('p', { class: 'auth-msg auth-hint mu' }, 'On this home-screen app, use Continue with Google. Email links open in Safari.') : null,
      h('div', { class: 'auth-or mu', 'aria-hidden': 'true' }, h('span'), 'or', h('span')),
      emailForm({
        label: 'Email me a sign-in link',
        onValid: async (email) => {
          try {
            await onEmail(email);
            showSent(email);
          } catch (err) {
            showError(messageOf(err));
          }
        },
      }),
    ].filter(Boolean));
  }

  function showSent(email) {
    showError('');
    body.replaceChildren(
      h('p', { class: 'auth-msg auth-sent', role: 'status' }, `Check your inbox. We sent a sign-in link to ${email}.`),
      h('button', { type: 'button', class: 'auth-link', onClick: showMain }, 'Use a different email'),
    );
  }

  function askEmail() {
    return new Promise((resolve) => {
      body.replaceChildren(
        h('h2', { class: 'auth-confirm' }, 'Confirm your email to finish signing in'),
        emailForm({ label: 'Finish signing in', onValid: async (email) => { resolve(email); } }),
      );
    });
  }

  showMain();
  root.replaceChildren(authFrame(
    h('h1', null, 'AI-Enabled Office'),
    h('p', { class: 'mu auth-sub' }, "Project updates for Arun's team and Akshardham Associates, in one place."),
    body,
    h('p', { class: 'mu auth-foot' }, 'Only invited people can sign in.'),
  ));
  return { showError, askEmail };
}
