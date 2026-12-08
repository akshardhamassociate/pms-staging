// Shared pieces of the workflow data layer (data/items.js, data/inputs.js, data/feeds.js).
//
// runWorkflowTx runs ONE Firestore transaction for a workflow action: the caller's body reads, checks and writes the
// target doc, the activity record (at the pre-generated activityRef) and its notifications. Every attempt goes through
// trackWrite() so the connection indicator shows "Syncing" until it settles.
import { collection, doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { AppError, reportError, toAppError } from '../core/errors.js';
import { isOnline, trackWrite } from '../core/connection.js';

export const lower = (email) => String(email == null ? '' : email).trim().toLowerCase();
export const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
export const isId = (id) => typeof id === 'string' && id.length > 0 && !id.includes('/');

/** AppError('invalid'), with err.fields when there are field errors. */
export function invalid(fields) {
  const err = new AppError('invalid');
  if (fields && Object.keys(fields).length) err.fields = fields;
  return err;
}

/** The signed-in user's email, lower-cased. */
export function me(ctx) {
  return lower(ctx && ctx.user && ctx.user.email);
}

export const stamps = (email) => ({ updatedAt: serverTimestamp(), updatedBy: email });
export const createStamps = (email) => ({ createdAt: serverTimestamp(), createdBy: email, ...stamps(email) });

/** True for a Firestore security-rules denial. */
export function isPermissionDenied(err) {
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  return code === 'permission-denied' || code === 'firestore/permission-denied';
}

/** Transactions cannot run offline: throw before anything is attempted. */
export function ensureOnline() {
  if (!isOnline()) throw new AppError('offline');
}

/** Maps a failure to an AppError; unexpected ones (code 'unknown') are reported with `view`. */
export function fail(err, view) {
  const appErr = toAppError(err);
  if (appErr.code === 'unknown') reportError(err, { view });
  return appErr;
}

/**
 * The error callback of every live listener (items, inputs, feeds). Every error reaches onError as an AppError
 * (toAppError with listener: true, so a missing or still-building index is 'unknown', never item_changed). Unexpected
 * ones (code 'unknown') are reported with `view`; offline is not. A permission-denied while signing out is not
 * reported either: reportError skips the write once nobody is signed in.
 */
export function listenerError(onError, view) {
  return (err) => {
    const appErr = toAppError(err, { listener: true });
    if (appErr.code === 'unknown') reportError(err, { view });
    if (onError) onError(appErr);
  };
}

/**
 * The activity record for a workflow action. Actor name and team are copied from the signed-in user's profile (the
 * rules check them against users/{email}). `target` is { itemId } or { inputId }.
 */
export function activityData(ctx, { verb, target, text, clientVisible = true, extra = {} }) {
  const email = me(ctx);
  return clean({
    actorEmail: email,
    actorName: ctx.user.name,
    team: ctx.user.team,
    verb,
    ...target,
    text,
    clientVisible,
    createdAt: serverTimestamp(),
    createdBy: email,
    updatedAt: serverTimestamp(),
    updatedBy: email,
    ...extra,
  });
}

/** Buffers one unread notification per recipient, with the activity's text. */
export function writeNotifications(tx, ctx, activityRef, recipients, text) {
  const email = me(ctx);
  for (const toEmail of recipients) {
    tx.set(doc(collection(ctx.db, 'notifications')), {
      toEmail, activityId: activityRef.id, text, read: false, ...createStamps(email),
    });
  }
}

/**
 * Runs one workflow transaction: `body(tx, activityRef)` reads, checks and buffers its writes, or throws to abort
 * with nothing written. Resolves { activityId }. Failures reject with an AppError (unexpected ones reported as `view`).
 * Optional `recover(err)` sees the final raw failure first: when it returns an AppError, that is thrown instead and
 * nothing is reported (for a failure the caller can explain from what its last read saw).
 */
export async function runWorkflowTx(ctx, view, body, recover) {
  const { db } = ctx;
  const activityRef = doc(collection(db, 'activity'));
  const attempt = () => trackWrite(runTransaction(db, (tx) => body(tx, activityRef)));
  try {
    try {
      await attempt();
    } catch (err) {
      // When another user's action commits between our read and our commit, the rules judge our write against the
      // new state and deny it (permission-denied) before Firestore's own contention check, and the SDK never retries
      // a denial. Nothing was written, so run once more: the fresh read then fails the state check (already_decided
      // or item_changed), or a genuine denial simply repeats and is reported.
      if (!isPermissionDenied(err)) throw err;
      await attempt();
    }
  } catch (err) {
    const explained = recover ? recover(err) : null;
    if (explained instanceof AppError) throw explained;
    throw fail(err, view);
  }
  return { activityId: activityRef.id };
}

/** For a bad id: report invalid through onError (asynchronously, like a listener error) and return a no-op. */
export function badIdListener(onError) {
  if (onError) Promise.resolve().then(() => onError(new AppError('invalid')));
  return () => {};
}
