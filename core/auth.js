// Sign-in, email link, session watching. Every email this layer uses is lower-cased (profile doc id, stored
// email for the link, session email).
import {
  GoogleAuthProvider, createUserWithEmailAndPassword, isSignInWithEmailLink, onAuthStateChanged, sendSignInLinkToEmail,
  signInWithEmailAndPassword, signInWithEmailLink, signInWithPopup, signOut,
} from 'firebase/auth';
import { clearIndexedDbPersistence, doc, onSnapshot, terminate } from 'firebase/firestore';
import { reportError } from './errors.js';

// The email a sign-in link was sent to, kept for when the link is opened. Live (/pms/) and staging (/pms-staging/)
// share one origin, so each app has its own key (final review item 11). EMAIL_STORAGE_KEY is the old shared key: it
// is read once as a fallback, for a link requested before 1.0.1, and cleared with the app's own key.
export const EMAIL_STORAGE_KEY = 'pms.emailForSignIn';
export const emailStorageKey = (basePath) => `${EMAIL_STORAGE_KEY}:${basePath}`;

const GENERIC = "Couldn't sign in. Check your connection and try again.";
const EXPIRED = 'This sign-in link has expired or was already used. Request a new one.';
const MISMATCH = "That email doesn't match the sign-in link. Enter the email you used to request it.";
const BLOCKED = 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.';

const lower = (email) => String(email == null ? '' : email).trim().toLowerCase();

/** User-facing message for an auth error, or null when nothing should be shown (the user closed the popup). */
export function authErrorMessage(err) {
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return null;
  if (code === 'auth/popup-blocked') return BLOCKED;
  if (code === 'auth/invalid-action-code' || code === 'auth/expired-action-code') return EXPIRED;
  return GENERIC;
}

/** Error whose message is already user-facing copy. options.reason: 'email_mismatch' for a link opened with the wrong email. */
export class AuthMessageError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'AuthMessageError';
    this.reason = (options && options.reason) || null;
  }
}

/** True when an email-link sign-in failed because the email does not match the link (ask for the email again). */
export function isEmailMismatch(err) {
  return err instanceof AuthMessageError && err.reason === 'email_mismatch';
}

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}
function readStored(storage, basePath) {
  try {
    if (!storage) return null;
    return storage.getItem(emailStorageKey(basePath)) || storage.getItem(EMAIL_STORAGE_KEY);
  } catch { return null; }
}
function writeStored(storage, basePath, email) {
  try { if (storage) storage.setItem(emailStorageKey(basePath), email); } catch { /* storage unavailable: the app will ask for the email */ }
}
function clearStored(storage, basePath) {
  for (const key of [emailStorageKey(basePath), EMAIL_STORAGE_KEY]) {
    try { if (storage) storage.removeItem(key); } catch { /* ignore */ }
  }
}

/** Popup sign-in on every device. Resolves quietly when the user closes the popup. */
export async function signInWithGoogle(auth) {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    await signInWithPopup(auth, provider);
  } catch (err) {
    const message = authErrorMessage(err);
    if (message) throw new AuthMessageError(message, { cause: err });
  }
}

export async function sendEmailLink(auth, email, basePath, options = {}) {
  const normalized = lower(email);
  const location = options.location || globalThis.location;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  try {
    await sendSignInLinkToEmail(auth, normalized, { url: location.origin + basePath, handleCodeInApp: true });
  } catch (err) {
    throw new AuthMessageError(authErrorMessage(err) || GENERIC, { cause: err });
  }
  writeStored(storage, basePath, normalized);
}

function stripLinkParams(options) {
  const history = options.history || globalThis.history;
  const location = options.location || globalThis.location;
  try { history.replaceState(null, '', location.pathname + (location.hash || '')); } catch { /* ignore */ }
}

/**
 * Finishes an email-link sign-in when href is a sign-in link. Uses the email stored for options.basePath (the app's
 * base path; '/' when not given, as locally), otherwise asks through options.askEmail() (a promise of the email).
 * Returns true when it signed in, false when href is not a link.
 */
export async function completeEmailLinkSignIn(auth, href, options = {}) {
  if (!isSignInWithEmailLink(auth, href)) return false;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const basePath = options.basePath || '/';
  let email = lower(readStored(storage, basePath));
  if (!email) {
    if (!options.askEmail) return false;
    email = lower(await options.askEmail());
  }
  try {
    await signInWithEmailLink(auth, email, href);
  } catch (err) {
    const code = err && err.code;
    if (code === 'auth/invalid-email') {
      // D28: forget the wrong email so the next attempt (or a reload) asks for it; the link stays in the URL.
      clearStored(storage, basePath);
      throw new AuthMessageError(MISMATCH, { cause: err, reason: 'email_mismatch' });
    }
    if (code === 'auth/invalid-action-code' || code === 'auth/expired-action-code') {
      clearStored(storage, basePath);
      stripLinkParams(options);
    }
    throw new AuthMessageError(authErrorMessage(err), { cause: err });
  }
  clearStored(storage, basePath);
  stripLinkParams(options);
  return true;
}

export function signOutUser(auth) {
  return signOut(auth);
}

/**
 * Final review item 5: after a sign-out, the next person on this device must not find the last user's data in the
 * local Firestore cache. Terminates Firestore, then clears its IndexedDB persistence. Never throws: a failure (another
 * tab still holds the cache, no IndexedDB) is ignored. The caller reloads afterwards, as `db` is no longer usable.
 */
export async function clearLocalCache(db, {
  terminate: stop = terminate, clearPersistence = clearIndexedDbPersistence,
} = {}) {
  try { await stop(db); } catch { /* ignore */ }
  try { await clearPersistence(db); } catch { /* ignore */ }
}

/**
 * Emits { state: 'loading' | 'signed_out' | 'no_access' | 'ready', user?, profile? }.
 * 'loading' comes first. A signed-in user needs an active users/<email> doc; a missing or inactive profile, or a
 * permission-denied profile read, emits 'no_access' once and signs the user out (the sign-out is not reported as 'signed_out').
 * Any other profile read error emits { state: 'error', retry } (retry re-attaches the listener).
 * While ready, live profile changes re-emit 'ready'; deactivation emits 'no_access'. Returns unsubscribe.
 */
export function watchSession(auth, db, cb, options = {}) {
  const listen = options.onSnapshot || onSnapshot;
  let stopped = false;
  let detachProfile = () => {};
  let swallowSignedOut = false;
  let lastProfileJson = null;

  const emit = (s) => { if (!stopped) cb(s); };
  const detach = () => { detachProfile(); detachProfile = () => {}; lastProfileJson = null; };

  const deny = () => {
    if (stopped) return;
    detach();
    swallowSignedOut = true;
    emit({ state: 'no_access' });
    Promise.resolve().then(() => signOut(auth)).catch((err) => {
      swallowSignedOut = false;
      reportError(err, { view: 'sign-out after no access' });
    });
  };

  emit({ state: 'loading' });
  const unsubAuth = onAuthStateChanged(auth, (user) => {
    detach();
    if (!user) {
      if (swallowSignedOut) { swallowSignedOut = false; return; }
      emit({ state: 'signed_out' });
      return;
    }
    swallowSignedOut = false;
    const email = lower(user.email);
    if (!email) { deny(); return; }
    const session = { uid: user.uid, email, displayName: user.displayName || null };
    const attach = () => {
      detach();
      detachProfile = listen(
        doc(db, 'users', email),
        { includeMetadataChanges: true },
        (snap) => {
          if (!snap.exists()) {
            if (snap.metadata.fromCache) return; // not known yet: wait for the server's answer
            deny();
            return;
          }
          const data = snap.data();
          if (data.active !== true) { deny(); return; }
          const json = JSON.stringify(data);
          if (json === lastProfileJson) return; // metadata-only change
          lastProfileJson = json;
          emit({ state: 'ready', user: session, profile: { ...data, email } });
        },
        (err) => {
          if (err && err.code === 'permission-denied') { deny(); return; }
          detach();
          emit({ state: 'error', retry: () => { emit({ state: 'loading' }); attach(); } });
        },
      );
    };
    attach();
  });

  return () => {
    stopped = true;
    detach();
    unsubAuth();
  };
}

const TEST_PASSWORD = 'test-password';
const EMULATOR = 'http://localhost:9099/identitytoolkit.googleapis.com/v1';

async function emulatorPost(path, body, headers = {}) {
  const res = await fetch(`${EMULATOR}/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Auth emulator ${path} failed`);
  return json;
}

/**
 * Returns signInForTests(auth, email) for the local environment (Auth emulator, password 'test-password',
 * account created and marked verified first). For any other environment the returned function throws.
 */
export function createSignInForTests(env) {
  if (!env || env.name !== 'local') {
    return () => { throw new Error('signInForTests is only available locally'); };
  }
  return async function signInForTests(auth, email) {
    const address = lower(email);
    let localId;
    try {
      ({ localId } = await emulatorPost('accounts:signUp?key=demo-key', { email: address, password: TEST_PASSWORD }));
    } catch {
      ({ localId } = await emulatorPost('accounts:signInWithPassword?key=demo-key', { email: address, password: TEST_PASSWORD, returnSecureToken: true }));
    }
    // Verified before the SDK signs in, so the first token already carries email_verified.
    await emulatorPost('accounts:update', { localId, emailVerified: true }, { authorization: 'Bearer owner' });
    const cred = await signInWithEmailAndPassword(auth, address, TEST_PASSWORD);
    return cred.user;
  };
}
