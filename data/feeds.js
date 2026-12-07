// Live feeds: activity, milestones and users.
//
// Activity: client roles (approver, bridge, coordinator) may only read client-visible records, and the rules deny a
// client list query that does not filter on clientVisible. So every activity watch adds
// where('clientVisible', '==', true) unless the role is internal (admin, internal); a missing or unknown role is
// treated as a client role.
import { collection, limit as limitTo, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { reportError, toAppError } from '../core/errors.js';
import { badIdListener, isId } from './workflow.js';

const INTERNAL_ROLES = ['admin', 'internal'];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/** Listener errors: unexpected ones (code 'unknown') are reported; every error reaches onError as an AppError. */
function listenerError(onError, view) {
  return (err) => {
    const appErr = toAppError(err);
    if (appErr.code === 'unknown') reportError(err, { view });
    if (onError) onError(appErr);
  };
}

const rows = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));

/**
 * Live activity feed, newest first. opts: { role, itemId?, limit = 50 }. Client roles get client-visible records
 * only. cb(list) with { id, ...data }. A bad itemId or limit gives onError(invalid) and a no-op unsubscribe.
 * Returns unsubscribe.
 */
export function watchActivity(db, { role, itemId, limit = DEFAULT_LIMIT } = {}, cb, onError) {
  if (itemId !== undefined && !isId(itemId)) return badIdListener(onError);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return badIdListener(onError);
  const constraints = [];
  if (!INTERNAL_ROLES.includes(role)) constraints.push(where('clientVisible', '==', true));
  if (itemId !== undefined) constraints.push(where('itemId', '==', itemId));
  constraints.push(orderBy('createdAt', 'desc'), limitTo(limit));
  return onSnapshot(
    query(collection(db, 'activity'), ...constraints),
    (snap) => cb(rows(snap)),
    listenerError(onError, 'feeds: activity'),
  );
}

/** Live milestones ordered by `order`. Returns unsubscribe. */
export function watchMilestones(db, cb, onError) {
  return onSnapshot(
    query(collection(db, 'milestones'), orderBy('order', 'asc')),
    (snap) => cb(rows(snap)),
    listenerError(onError, 'feeds: milestones'),
  );
}

/** The next milestone: the first by `order` whose status is not 'done', or null. Does not change the list. */
export function nextMilestone(milestones) {
  if (!Array.isArray(milestones)) return null;
  const rank = (m) => (Number.isFinite(m.order) ? m.order : Infinity);
  const sorted = [...milestones].filter(Boolean).sort((a, b) => {
    const x = rank(a);
    const y = rank(b);
    return x === y ? 0 : x < y ? -1 : 1;
  });
  return sorted.find((m) => m.status !== 'done') || null;
}

/**
 * Live list of active users. Document ids are the lower-cased emails; each entry has { id, email, ...data } with
 * email = id. Returns unsubscribe.
 */
export function watchUsers(db, cb, onError) {
  return onSnapshot(
    query(collection(db, 'users'), where('active', '==', true)),
    (snap) => cb(snap.docs.map((d) => ({ ...d.data({ serverTimestamps: 'estimate' }), id: d.id, email: d.id }))),
    listenerError(onError, 'feeds: users'),
  );
}
