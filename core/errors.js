// App-level error codes, friendly copy, and best-effort error reporting to Firestore.
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { isOnline as connectionIsOnline } from './connection.js';

export const ERROR_CODES = ['offline', 'already_decided', 'item_changed', 'no_access', 'invalid', 'not_found', 'undo_expired', 'reminder_too_soon', 'loading', 'unknown'];

export class AppError extends Error {
  constructor(code, message, options) {
    super(message || code, options);
    this.name = 'AppError';
    this.code = ERROR_CODES.includes(code) ? code : 'unknown';
  }
}

// Spec 11 keeps the approvals wording for Approve, Verify and Request changes; every other action that needs a
// connection (submit input, move, create, accept, send for review, remind, undo) says the general one.
export const OFFLINE_APPROVALS = "You're offline. Approvals need a connection.";
export const OFFLINE_ACTION = "You're offline. This needs a connection.";

const COPY = {
  offline: OFFLINE_ACTION,
  already_decided: 'This was already decided. Refresh to see the latest.',
  item_changed: 'This item just changed. Refresh to see the latest.',
  no_access: "This account doesn't have access. Ask Akshardham Associates to add you.",
  invalid: 'Please check the highlighted fields.',
  not_found: "This item doesn't exist or was archived.",
  undo_expired: "It's too late to undo this.",
  reminder_too_soon: 'Reminder already sent in the last hour.',
  loading: 'Still loading. Try again in a moment.',
};

/** The friendly copy for `code`. approval: true for Approve, Verify and Request changes (their offline wording). */
export function friendlyMessage(code, action, { approval = false } = {}) {
  if (code === 'offline' && approval) return OFFLINE_APPROVALS;
  if (Object.hasOwn(COPY, code)) return COPY[code];
  if (action) return `Couldn't ${action}. Check your connection and try again.`;
  return 'Something went wrong. Please try again.';
}

/**
 * Maps any thrown value to an AppError. profileActive === false means the user's profile is gone or inactive.
 * listener: true for a live listener's error. There failed-precondition means a missing or still-building index (not a
 * changed item, which only a transaction can see), so it is 'unknown': "Couldn't load ...", and reported.
 */
export function toAppError(err, { profileActive, listener = false } = {}) {
  if (err instanceof AppError) return err;
  const raw = err && typeof err === 'object' ? String(err.code || '') : '';
  const code = raw.replace(/^firestore\//, '');
  let mapped = 'unknown';
  if (code === 'permission-denied' && profileActive === false) mapped = 'no_access';
  else if (code === 'failed-precondition' && listener) mapped = 'unknown';
  else if (code === 'failed-precondition' || code === 'aborted') mapped = 'item_changed';
  else if (code === 'unavailable') mapped = 'offline';
  return new AppError(mapped, err && err.message ? String(err.message) : undefined, { cause: err });
}

// ---------------------------------------------------------------- reporting
const MAX_PER_SESSION = 20;
let sent = 0;
let config = null;

export function configureErrorReporting({ db, sink, getUserEmail, appVersion, getView, isOnline } = {}) {
  const write = sink || (db
    ? (rec) => addDoc(collection(db, 'clientErrors'), { ...rec, createdAt: serverTimestamp() })
    : null);
  config = write ? { write, getUserEmail, appVersion, getView, isOnline } : null;
}

export function __resetErrorReportingForTests() {
  sent = 0;
  config = null;
}

const cut = (v, n) => String(v == null ? '' : v).slice(0, n);

/** Never throws. Silently skipped when not configured, rate limited, or nobody is signed in. */
export async function reportError(err, context = {}) {
  try {
    if (!config || sent >= MAX_PER_SESSION) return;
    const email = config.getUserEmail ? config.getUserEmail() : null;
    if (!email || typeof email !== 'string') return;
    sent += 1;
    const isErr = err && typeof err === 'object';
    // The online field comes from the connection module unless configureErrorReporting is given isOnline.
    const online = !!(config.isOnline || connectionIsOnline)();
    const record = {
      message: cut(isErr ? err.message || err.name || 'Error' : err === undefined ? 'Unknown error' : err, 2000),
      stack: cut(isErr ? err.stack : '', 1500),
      view: cut(context.view || (config.getView ? config.getView() : ''), 100),
      appVersion: cut(config.appVersion, 30),
      userEmail: email.toLowerCase(),
      userAgent: cut(typeof navigator !== 'undefined' ? navigator.userAgent : '', 500),
      online,
    };
    await config.write(record);
  } catch {
    // Reporting must never cause or show another error.
  }
}

export function installGlobalHandlers(target = typeof window !== 'undefined' ? window : null) {
  if (!target) return () => {};
  const onError = (e) => { reportError((e && (e.error || e.message)) || new Error('Script error')); };
  const onRejection = (e) => { reportError(e && e.reason); };
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
