// Review actions shared by the Overview and the item page: who can act on an item, the team-list guard every
// action goes through, the data-layer calls, undo with its toasts, and the verifier name (D22).
//
// Data contract for every view: call the data layer directly as `data.X(...)` (deps.data), never through an alias,
// destructuring or `data[name]()`. tests/unit/app-wiring.test.js finds those calls by text to check that app.js
// wires each one; an indirect call would hide a missing wiring until the real app fails.
import { showToast } from '../ui/toast.js';
import { AppError, friendlyMessage } from '../core/errors.js';

// Which items wait for a role, and what it can do with them. Other roles never act on a review.
const TURN = {
  approver: { state: 'awaiting_approval', actions: ['approve', 'requestChanges'] },
  bridge: { state: 'awaiting_verification', actions: ['verify', 'requestChanges'] },
};

/** What the screen reader hears after a decision (from the page's own live region, D36). */
export const ANNOUNCE = { approve: 'Approved.', requestChanges: 'Changes requested.', verify: 'Verified.' };

/** The AppError code of a failure; anything else is 'unknown' (never shown raw). */
export const codeOf = (err) => (err instanceof AppError ? err.code : 'unknown');

/** The review state that waits for `role`, or null when the role never reviews. */
export function turnStateFor(role) {
  return Object.hasOwn(TURN, role) ? TURN[role].state : null;
}

/** The review actions `role` can take on `item` right now: [] when none (archived items included). */
export function canAct(role, item) {
  if (!Object.hasOwn(TURN, role) || !item || item.archived) return [];
  return item.reviewState === TURN[role].state ? [...TURN[role].actions] : [];
}

/** D22: who verified `versionNumber`, from the item's activity (newest first), or null. */
export function verifiedByName(activities, versionNumber) {
  const hit = (activities || []).find((a) => a && a.verb === 'verified' && a.version === versionNumber);
  return hit && hit.actorName ? hit.actorName : null;
}

/**
 * After my own verify, approve or request changes on an item that was sent to me and that I have not marked seen: mark
 * it seen (a plain write, offline-safe, fire and forget) so it does not come back under "For you". Never throws and
 * never shows anything: the decision itself already succeeded.
 */
export function seenAfterReview(data, ctx, item, myEmail) {
  const a = String((item && item.assigneeEmail) || '').trim().toLowerCase();
  if (!item || !a || a !== String(myEmail || '').trim().toLowerCase() || item.seenAt != null) return;
  try {
    Promise.resolve(data.markSeen(ctx, item.id)).catch(() => {});
  } catch {
    // a failed mark-as-seen must never disturb the decision
  }
}

/** The ctx every workflow call takes. */
export const reviewCtx = (db, profile, users) => ({ db, user: profile, users });

/**
 * The team list (watchUsers). Actions notify people from it, so none runs before it has loaded, while it is empty,
 * or after it failed to load. initial: users already known (they count as loaded when there are any).
 */
export function createTeamGuard(initial) {
  let users = Array.isArray(initial) ? initial : [];
  let loaded = users.length > 0;
  let error = null;
  return {
    get users() { return users; },
    get error() { return error; },
    set(list) {
      users = Array.isArray(list) ? list : [];
      loaded = true;
      error = null;
    },
    fail(err) { error = err; },
    /** An AppError that blocks actions ('loading' says "Still loading. Try again in a moment."), or null. */
    blocked() {
      if (loaded && users.length > 0) return null;
      return error ? new AppError('unknown') : new AppError('loading');
    },
    /** The friendly team-list error, or '' when there is none. */
    errorText() {
      return error ? friendlyMessage(codeOf(error), 'load the team list') : '';
    },
  };
}

/** The data-layer call behind each review action. ctx is a function so a live profile change applies. */
export function reviewCalls(data, ctx, itemId) {
  return {
    approve: () => data.approve(ctx(), itemId),
    requestChanges: (note) => data.requestChanges(ctx(), itemId, note),
    verify: () => data.verify(ctx(), itemId),
  };
}

/**
 * Undo of an approve or request changes, from the card's Undo toast. Shows the result as a toast and resolves true
 * when the undo went through.
 */
export async function undoDecision(data, ctx, result, title) {
  try {
    await data.undo(ctx, result.activityId);
  } catch (err) {
    showToast(friendlyMessage(codeOf(err), 'undo'));
    return false;
  }
  showToast(`${title} is back in your turn.`);
  return true;
}
